/**
 * Puts records received by extractIngest.cjs into the Government Jobs pipeline of UtilityTools.
 * With the portal's auto-publish on, a complete official record without contradictions goes live by itself, and so does
 * a job-news site's once an admin has switched that source on; anything else waits as "verified" or "needs_review". A bare headline from a job-news list is no record yet: it
 * is kept in GovExtracts only, until its page has been read.
 */
const { mongoose } = require('../../db/connection');
const GovPost = require('../../db/models/GovPost');
const GovSource = require('../../db/models/GovSource');
const GovSourceDoc = require('../../db/models/GovSourceDoc');
const pipeline = require('./pipeline');
const publicCache = require('./publicCache');
const rules = require('./rules');
const quality = require('./quality');
const aggregate = require('./aggregate');
const associate = require('./associate');
const { stageOf, stageKey, EVENT_KINDS } = require('../../../utils/govJobs/lifecycle.cjs');
const { formatIndianDate } = require('../../../utils/govJobs/taxonomy.cjs');

const INDIA_MS = 330 * 60000;
const BUSY_MS = 2 * 60000;

/** Answers already given, kept far longer than a signature is valid. */
const Delivery =
  mongoose.models.GovExtractDelivery ||
  mongoose.model('GovExtractDelivery', new mongoose.Schema(
    { _id: String, version: String, result: String, error: String, startedAt: Date, doneAt: Date, at: { type: Date, expires: 30 * 24 * 3600 } },
    { collection: 'GovExtractDeliveries', versionKey: false }
  ));
/** The last version received of each record: tells what the service said from what an admin changed. */
const Extract =
  mongoose.models.GovExtract ||
  mongoose.model('GovExtract', new mongoose.Schema(
    { _id: String, postId: { type: mongoose.Schema.Types.ObjectId, index: true }, revision: Number, fingerprint: String, record: mongoose.Schema.Types.Mixed, detailUrl: String, receivedAt: Date },
    { collection: 'GovExtracts', versionKey: false, minimize: false }
  ));

const KINDS = {
  latest_jobs: 'job', recruitment: 'job', exam_notifications: 'job', results: 'result', merit_lists: 'result',
  admit_cards: 'admit-card', answer_keys: 'answer-key', admissions: 'admission', counselling: 'admission',
  syllabus: 'syllabus', scholarships: 'scholarship', government_schemes: 'scheme',
};
const DATES = {
  notificationRelease: 'notification', applicationStart: 'applyStart', applicationEnd: 'applyEnd', feeDeadline: 'feeEnd',
  correctionStart: 'correctionStart', correctionEnd: 'correctionEnd', examDate: 'exam', admitCardDate: 'admitCard',
  answerKeyDate: 'answerKey', resultDate: 'result',
};
/** The last day of these counts: "02-08 December" closes on the 8th. */
const UNTIL = new Set(['applicationEnd', 'feeDeadline', 'correctionEnd']);
const LINKS = {
  applyOnline: 'apply', notificationPdf: 'notification', officialWebsite: 'website', result: 'result', admitCard: 'admit-card',
  answerKey: 'answer-key', syllabus: 'syllabus', correction: 'correction',
};
/** Wording and tables: another source's version of these is no contradiction, so they only fill what is empty. */
const FILL_ONLY = new Set(['tables', 'dateRows', 'documents', 'payment', 'eligibility', 'qualifications', 'links.website', 'links.notification', 'state']);
const FEES = { general: 'General', obc: 'OBC', ews: 'EWS', sc: 'SC', st: 'ST', female: 'Female', ph: 'PwD' };

/** The record in the portal's own fields. Unknown, tentative and contradicted values are left out. */
function fieldsOf(record) {
  const contested = new Set(record.verification.conflicts.map((c) => c.field));
  const fields = {};
  const set = (key, value, field = key) => {
    if (value !== null && value !== undefined && !contested.has(field)) fields[key] = value;
  };
  set('organization', record.organization);
  set('advtNo', record.advertisementNumber, 'advertisementNumber');
  set('year', record.recruitmentYear, 'recruitmentYear');
  set('totalVacancies', record.totalVacancies);
  set('salary', record.salary || record.payLevel, record.salary ? 'salary' : 'payLevel');
  set('state', stateOf(record));
  if (record.selectionProcess.length) set('selectionProcess', record.selectionProcess);
  // Each of these is optional: the service leaves out what it did not find, and an older version of it all of them.
  const asked = listOf(record.qualification).filter((q) => isText(q?.requirement));
  const askedFor = (post) => asked.find((q) => q.post === post)?.requirement;
  if (record.vacancies.length) {
    set('vacancies', record.vacancies.map((v) => ({ post: v.post, count: v.total ?? undefined, qualification: askedFor(v.post) })));
    const shares = SHARES.filter(([key]) => record.vacancies.some((v) => Number.isInteger(v[key])));
    if (shares.length) {
      const rows = record.vacancies.map((v) => [v.post, ...shares.map(([key]) => String(v[key] ?? '–')), String(v.total ?? '–')]);
      set('tables', [{ type: 'category', columns: ['Post', ...shares.map(([, name]) => name), 'Total'], rows }], 'vacancies');
    }
  }
  if (asked.length) {
    set('qualifications', rules.detectQualifications(asked.map((q) => q.requirement).join(' ')), 'qualification');
    const general = asked.filter((q) => !record.vacancies.some((v) => v.post === q.post)).map((q) => (q.post ? `${q.post}: ${q.requirement}` : q.requirement));
    if (general.length) set('eligibility', general.join(' ').slice(0, 1500), 'qualification');
  }
  const documents = listOf(record.requiredDocuments).filter(isText);
  if (documents.length) set('documents', documents, 'requiredDocuments');
  const ways = listOf(record.applicationFees.paymentMethods).filter(isText);
  if (ways.length) set('payment', ways.join(', '), 'applicationFees.paymentMethods');
  const { minimum, maximum, calculationDate, relaxation } = record.ageLimit;
  if (minimum !== null || maximum !== null) {
    set('age', { min: minimum ?? undefined, max: maximum ?? undefined, asOn: calculationDate?.raw, relaxation: relaxation ?? undefined }, 'ageLimit');
  }
  const fees = Object.entries(FEES).flatMap(([key, category]) => {
    const fee = record.applicationFees[key];
    return fee && !contested.has(`applicationFees.${key}`) ? [{ category, amount: fee.raw }] : [];
  });
  // Rows for several categories at once ("General / OBC / EWS") come under their own label.
  for (const fee of listOf(record.applicationFees.other)) if (isText(fee?.label) && isText(fee.raw)) fees.push({ category: fee.label, amount: fee.raw });
  if (fees.length) fields.fees = fees;
  for (const [from, to] of Object.entries(DATES)) {
    const value = record.importantDates[from];
    if (value?.date && !value.tentative) set(`dates.${to}`, (UNTIL.has(from) && value.endDate) || value.date, `importantDates.${from}`);
  }
  // "Before Exam", "10-11 October 2026": what one date cannot say is kept in the source's own words.
  const said = Object.entries(DATES).flatMap(([from, to]) => {
    const value = record.importantDates[from];
    if (!value || contested.has(`importantDates.${from}`) || (value.date && !value.tentative && (UNTIL.has(from) || !value.endDate))) return [];
    const until = value.endDate && value.endDate !== value.date ? ` to ${formatIndianDate(indiaDay(value.endDate))}` : '';
    const text = value.date && !value.tentative ? `${formatIndianDate(indiaDay(value.date))}${until}` : `${value.raw.slice(0, 150)}${value.tentative ? ' (tentative)' : ''}`;
    return [{ key: to, label: from, value: text, ...(value.date ? { order: indiaDay(value.date) } : {}) }];
  });
  if (said.length) fields.dateRows = said;
  const own = Object.entries(LINKS).flatMap(([from, type]) => {
    const url = record.importantLinks[from];
    return quality.isOfficialLink(url) && !contested.has(`importantLinks.${from}`) ? [{ type, url }] : [];
  });
  const first = (type) => own.find((l) => l.type === type && l.url.startsWith('https://'))?.url;
  set('links.apply', first('apply'), 'importantLinks.applyOnline');
  set('links.website', first('website'), 'importantLinks.officialWebsite');
  const document = documentOf(record);
  if (document?.startsWith('https://')) set('links.notification', document, 'importantLinks.notificationPdf');
  if (own.length) {
    const stage = stageOf(record.title);
    fields.actionLinks = own.map((l) => ({ ...l, stageLabel: ['apply', 'notification', 'website'].includes(l.type) ? undefined : stage?.label }));
  }
  return fields;
}
const SHARES = [['general', 'UR'], ['obc', 'OBC'], ['ews', 'EWS'], ['sc', 'SC'], ['st', 'ST']];
const isText = (v) => typeof v === 'string' && v.trim().length > 0;
const listOf = (v) => (Array.isArray(v) ? v : []);
const indiaDay = (day) => new Date(`${day}T00:00:00+05:30`);
/** The state it names, or that its title does; an unknown one is not "all India". */
const stateOf = ({ state, title, organization }) => rules.detectState(state || '') || rules.detectState(title, organization) || undefined;

const read = (post, path) => path.split('.').reduce((value, key) => value?.[key], post);
/** Also objects holding nothing, as mongoose returns for a nested field that was never set. */
const isEmpty = (v) =>
  v === undefined || v === null || v === '' ||
  (typeof v === 'object' && !(v instanceof Date) && Object.values(v).every(isEmpty));
/** Dates by day in India, as the portal stores them; objects without the keys a database leaves out or adds. */
const plain = (v) => {
  if (v instanceof Date) return new Date(v.getTime() + INDIA_MS).toISOString().slice(0, 10);
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v).filter((k) => k !== '_id' && !isEmpty(v[k])).sort().map((k) => [k, plain(v[k])]));
  }
  return v;
};
const equal = (a, b) => JSON.stringify(plain(a)) === JSON.stringify(plain(b));

const isOfficial = (record) => record.verification.evidenceAuthority === 'OFFICIAL';
/** What a job-news site files under its nearest list, by the title. The portal keeps these as the kind on the right. */
const KIND_BY_TITLE = [
  [/\b(?:correction|edit) form\b|\bedit \/ correction\b/i, 'notice'],
  [/\bscholarship\b/i, 'scholarship', ['admission', 'notice']],
  [/\byojana\b/i, 'scheme', ['notice']],
  [/\bexam (?:date|city|schedule)|\binterview (?:date|schedule)\b/i, 'notice', ['admit-card']]
];
function kindOf(record) {
  const kind = KINDS[record.category] || 'notice';
  if (isOfficial(record) || /admit card|hall ticket|call letter/i.test(record.title)) return kind;
  return KIND_BY_TITLE.find(([re, , from]) => re.test(record.title) && (!from || from.includes(kind)))?.[1] || kind;
}

/**
 * Complete and without contradictions: what the service itself has no more questions about. An update in an official
 * list is complete with its document, whichever link field carries that; a job is not, before its notice has been read.
 */
function isSound(record) {
  const { status, conflicts } = record.verification;
  if (conflicts.length) return false;
  if (!isOfficial(record)) return status === 'EXTRACTED';
  return status === 'PENDING_VERIFICATION' || (status === 'DISCOVERED' && EVENT_KINDS.includes(kindOf(record)) && Boolean(documentOf(record)));
}

/** An official source publishes unless an admin switched it off; a job-news site only once an admin switched it on. */
async function sourceAllows(record) {
  const state = await GovSource.findById(record.source.id, 'autoPublish').lean();
  return isOfficial(record) ? state?.autoPublish !== false : state?.autoPublish === true;
}

/** Many official lists only say "Advertisement No. 6 of 2026"; then the posts and the issuer make the title. */
function titleOf(record) {
  const { title, organization, vacancies, recruitmentYear, advertisementNumber } = record;
  if (!/^(?:advertisement|advt\.?|notification|recruitment)\b/i.test(title) || !organization || !vacancies.length) return title;
  if (!recruitmentYear || record.verification.conflicts.some((c) => c.field === 'vacancies')) return title;
  const names = [...new Set(vacancies.map((v) => v.post))];
  const posts = names.length > 3 ? `${names.slice(0, 3).join(', ')} and other posts` : names.join(', ');
  return `${organization} Recruitment ${recruitmentYear}: ${posts}${advertisementNumber ? ` (Advt. No. ${advertisementNumber})` : ''}`.slice(0, 300);
}

/**
 * Fills empty fields and follows the service where its earlier value is still shown. A value that
 * came from somewhere else, such as an admin's correction, stays; the difference is listed under
 * the portal's exceptions. So is every change to a post the public can already see, unless the record
 * may be published without a person. A post just created holds only guesses from its headline.
 */
async function applyFields(postId, record, previous, { automatic, created }) {
  const post = await GovPost.findById(postId).lean();
  // A public headline without details is there to be filled, unless the service itself doubts what it read.
  const bare = post.titleOnly || (post.primarySource === record.source.id && previous?.extraction.level === 'LISTING');
  const headline = bare && record.extraction.level === 'DETAIL' && record.verification.status !== 'NEEDS_REVIEW';
  const repaired = await dropFalseOrigin(post, record, headline);
  const before = previous ? fieldsOf(previous) : {};
  const patch = repaired ? { links: post.links } : {};
  const exceptions = [];
  for (const [path, reported] of Object.entries(fieldsOf(record))) {
    const current = read(post, path);
    let value = reported;
    if (path === 'actionLinks') {
      // New links join the known ones; those the service said before, or the record has, are no news.
      const known = new Set([...(current || []), ...(before.actionLinks || [])].map((l) => `${l.type} ${l.url}`));
      if (reported.every((l) => known.has(`${l.type} ${l.url}`))) continue;
      value = aggregate.mergeActionLinks(current, reported).filter((l) => !rules.linkProblem(l.url)).map(({ type, stageLabel, notice, note, url }) => ({ type, stageLabel, notice, note, url }));
    }
    if (equal(current, value)) continue;
    const ours = created || isEmpty(current) || path === 'actionLinks' || (path in before && equal(current, before[path]));
    if (!ours && FILL_ONLY.has(path)) continue;
    if (!ours || (post.status === 'published' && !automatic && !(headline && isEmpty(current)))) {
      // An admin has already seen this difference if the service said the same last time.
      if (!equal(value, before[path])) {
        exceptions.push({ field: path, current: (JSON.stringify(plain(current)) || '').slice(0, 500), proposed: value, sourceKey: record.source.id, reason: 'data-extract reports another value', at: new Date(), open: true });
      }
      continue;
    }
    const [group, key] = path.split('.');
    if (key) patch[group] = { ...(patch[group] || post[group] || {}), [key]: value };
    else patch[path] = value;
  }
  if (post.status === 'published' && Object.keys(patch).length) {
    // What would keep a new record off the site does not reach a public one either.
    const dates = Object.fromEntries(Object.entries(patch.dates || post.dates || {}).map(([k, v]) => [k, typeof v === 'string' ? indiaDay(v) : v]));
    const had = new Set(quality.contradictionsOf(post));
    const wrong = quality.contradictionsOf({ ...post, ...patch, dates }).filter((p) => !had.has(p));
    if (wrong.length) {
      for (const [field, value] of Object.entries(patch)) {
        exceptions.push({ field, current: (JSON.stringify(plain(post[field])) || '').slice(0, 500), proposed: value, sourceKey: record.source.id, reason: `cannot be right: ${wrong.join('; ')}`.slice(0, 300), at: new Date(), open: true });
        delete patch[field];
      }
    }
  }
  if (Object.keys(patch).length) await pipeline.adminUpdatePost(String(postId), patch, 'data-extract');
  if (Object.keys(patch).length) {
    // An earlier report of the same difference is settled by the value now shown.
    const paths = Object.entries(patch).flatMap(([group, value]) => [group, ...(['dates', 'links'].includes(group) ? Object.keys(value).map((key) => `${group}.${key}`) : [])]);
    const settled = post.exceptions.filter((e) => e.open && e.sourceKey === record.source.id && paths.includes(e.field) && equal(e.proposed, read(patch, e.field))).map((e) => e._id);
    if (settled.length) await GovPost.updateOne({ _id: postId }, { $set: { 'exceptions.$[e].open': false } }, { arrayFilters: [{ 'e._id': { $in: settled } }] });
  }
  if (headline && Object.keys(patch).length) {
    // Search engines get the page once it holds what its category needs, not with the first fact.
    const full = quality.missingOf(await GovPost.findById(postId).lean()).length === 0;
    await GovPost.updateOne({ _id: postId }, { $set: { updatedFromSourceAt: new Date() }, ...(full ? { $unset: { titleOnly: 1 } } : {}) });
  }
  if (exceptions.length) await GovPost.updateOne({ _id: postId }, { $push: { exceptions: { $each: exceptions } } });
  return Object.keys(patch).length + exceptions.length;
}

/**
 * Earlier versions gave a job-news site's records that site as their body and official links. Nothing replaced those, so
 * the record could never go live. Takes them off a record of this source that is not public, or whose public headline is
 * being completed; true when links changed.
 */
async function dropFalseOrigin(post, record, completing = false) {
  if (post.primarySource !== record.source.id || (post.status === 'published' && !completing)) return false;
  if (!isOfficial(record) && post.orgKey === record.source.id) {
    const orgKey = orgKeyOf(record);
    // An address that was public once stays.
    await GovPost.updateOne({ _id: post._id }, { $set: { orgKey, ...(post.publishedAt ? {} : { slug: rules.makeSlug(post.title, orgKey, post.dedupeKey) }) } });
  }
  const wrong = Object.keys(post.links || {}).filter((name) => post.links[name] && !quality.isOfficialLink(post.links[name]));
  for (const name of wrong) post.links[name] = undefined;
  return wrong.length > 0;
}

/**
 * The official document of this notice, or null. The list's own address, with or without a mark for this record,
 * is no document, and neither is a page or a copy on a job-news site. Such a site also links to a body's general
 * "Results" page, the same for every exam: from there only a file counts.
 */
function documentOf(record) {
  const { notificationPdf, result, answerKey, admitCard, syllabus } = record.importantLinks;
  const own = [result, answerKey, admitCard, syllabus].filter((url) => isOfficial(record) || /\.pdf($|[?#])/i.test(url || ''));
  return [notificationPdf, ...own].find(quality.isOfficialLink) || null;
}

/**
 * Some official lists give several notices one and the same headline. The portal would merge them, so the
 * name of the document, or else a part of the record's id, tells them apart.
 */
async function distinctTitle(record) {
  const { title, source, id } = record;
  const kind = kindOf(record);
  const document = documentOf(record);
  const twin = await GovPost.exists({
    dedupeKey: rules.dedupeKey({ orgKey: orgKeyOf(record), kind, advtNo: rules.extractAdvtNo(title), title: rules.cleanText(title).slice(0, 300) }),
    ...(document ? { 'links.notification': { $ne: document } } : {}),
    sources: { $elemMatch: { sourceKey: source.id, externalId: { $ne: id } }, $not: { $elemMatch: { sourceKey: source.id, externalId: id } } },
  });
  if (!twin) return title;
  const file = !document ? '' : fileName(document);
  const used = new Set(title.toLowerCase().split(/[^\p{L}\p{N}]+/u));
  const words = file.toLowerCase().split(/[^\p{L}]+/u).filter((w) => w.length > 1 && !used.has(w) && w !== 'compressed');
  return `${title.slice(0, 200)} (${words.join(' ').slice(0, 90) || id.slice(-6)})`;
}
/** The document's name without its folder and ending; as it stands when its % signs are no encoding. */
function fileName(url) {
  const name = url.split(/[?#]/)[0].split('/').pop().replace(/\.\w+$/, '');
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/** The body's own key, as the portal's other sources name it. A job-news site is not the recruiting body. */
const orgKeyOf = (record) => (isOfficial(record) ? record.source.id : rules.orgKeyOf(record.organization, record.title));

/** The stored record of this notice that another source reported first, by the same rules as for the portal's own sources. */
async function reportedBefore(record, not = null) {
  const title = rules.cleanText(record.title).slice(0, 300);
  const kind = kindOf(record);
  const { dates = {}, ...facts } = Object.entries(fieldsOf(record)).reduce((all, [path, value]) => {
    const [group, key] = path.split('.');
    return { ...all, [group]: key ? { ...all[group], [key]: group === 'dates' ? indiaDay(value) : value } : value };
  }, {});
  const advtNo = rules.extractAdvtNo(title) || facts.advtNo;
  const orgKey = rules.orgKeyOf(record.organization, title);
  const candidate = {
    ...facts, dates, title, kind, orgKey, advtNo, externalId: record.id, year: rules.extractYear(title) || facts.year,
    links: { ...facts.links, notification: documentOf(record) || undefined }, dedupeKey: rules.dedupeKey({ orgKey, kind, advtNo, title }),
    sourcePublishedAt: record.source.publishedAt?.date ? indiaDay(record.source.publishedAt.date) : undefined,
  };
  const hit = await aggregate.matchOf(candidate, { source: { key: record.source.id }, not, byDocument: isOfficial(record) });
  const own = (post) => (post && !listedApart(post, record) ? post : null);
  const sources = async (post) => post && { ...(post.toObject?.() || post), sources: (await GovPost.findById(post._id, 'sources').lean())?.sources };
  return { target: own(await sources(hit.target)), uncertain: own(await sources(hit.uncertain)) };
}
/** What one list gives as two entries is two items, unless both name the same document. */
const listedApart = (post, record) => (!documentOf(record) || post.links?.notification !== documentOf(record))
  && (post.sources || []).some((s) => s.sourceKey === record.source.id && s.externalId !== record.id);

const isRefOf = (record) => (s) => s.sourceKey === record.source.id && s.externalId === record.id;

/** The portal's own record of the very page a job-news record was read from: the same kind and stage of the same year. */
async function samePage(record, url) {
  if (isOfficial(record)) return null;
  const docs = await GovSourceDoc.find({ url: { $in: spellings(url) }, postId: { $ne: null } }, 'postId').lean();
  const posts = await GovPost.find({ _id: { $in: docs.map((d) => d.postId) }, kind: kindOf(record), primarySource: { $ne: record.source.id }, mergedInto: null, status: { $nin: ['rejected', 'withdrawn'] } }).lean();
  const same = posts.filter((p) => stageKey(p.title, p.kind) === stageKey(record.title, p.kind) && !aggregate.otherCycle(p, { title: record.title, year: record.recruitmentYear }));
  return same.find((p) => p.status === 'published') || same[0] || null;
}

/** The post of a record received before; null when there is none, or when it is another notice's. */
async function postOf(known, record, twin) {
  let post = known.postId && (await GovPost.findById(known.postId).lean());
  if (!post) return null;
  const merged = post.mergedInto;
  while (post?.mergedInto) post = await GovPost.findById(post.mergedInto).lean();
  if (merged) return post;
  if (isRefOf(record)(post.sources[0]) && isUntouched(post, record.source.id)) {
    // Its own post: the others leave first, or it would go live with their facts.
    for (const other of await Extract.find({ postId: post._id, _id: { $ne: record.id } }).lean()) {
      if (listedApart(post, other.record)) await part(await GovPost.findById(post._id).lean(), other.record);
    }
    await refile(post, record);
    return GovPost.findById(post._id).lean();
  }
  const right = !post.sources.some(isRefOf(record)) || isRefOf(record)(post.sources[0]) || String(twin?._id) === String(post._id);
  if (right || ([kindOf(record), KINDS[record.category] || 'notice'].includes(post.kind) && !listedApart(post, record))) return post;
  await part(post, known.record);
  return null;
}

/**
 * Earlier versions put different notices into one post because they lead to one general page of the body. Takes this one
 * out again, with the values that only it gave to a post no visitor has seen.
 */
async function part(post, record) {
  const others = (await Extract.find({ postId: post._id, _id: { $ne: record.id } }, 'record').lean()).map((e) => fieldsOf(e.record));
  const all = fieldsOf(record);
  const said = isUntouched(post, record.source.id) ? all : {};
  const asked = (post.exceptions || []).filter((e) => e.open && e.sourceKey === record.source.id && equal(e.proposed, all[e.field]) && !others.some((f) => equal(e.proposed, f[e.field]))).map((e) => e._id);
  const only = Object.keys(said).filter((path) => path !== 'actionLinks' && equal(read(post, path), said[path]) && !others.some((f) => equal(f[path], said[path])));
  const link = (l) => `${l.type} ${l.url}`;
  const kept = new Set(others.flatMap((f) => f.actionLinks || []).map(link));
  const gone = new Set((said.actionLinks || []).map(link).filter((l) => !kept.has(l)));
  await GovPost.updateOne({ _id: post._id }, {
    $pull: { sources: { sourceKey: record.source.id, externalId: record.id }, ...(gone.size ? { actionLinks: { $or: said.actionLinks.filter((l) => gone.has(link(l))).map(({ type, url }) => ({ type, url })) } } : {}) },
    ...(only.length ? { $unset: Object.fromEntries(only.map((path) => [path, 1])) } : {}),
    $push: { revisions: { at: new Date(), by: 'data-extract', note: `separated from "${record.title.slice(0, 120)}", another notice`, changes: Object.fromEntries(only.map((path) => [path.replace('.', ' '), read(post, path)])) } }
  });
  if (asked.length) await GovPost.updateOne({ _id: post._id }, { $set: { 'exceptions.$[e].open': false } }, { arrayFilters: [{ 'e._id': { $in: asked } }] });
  await Extract.updateOne({ _id: record.id }, { $set: { postId: null } });
}

/** An earlier version may have filed the record's own waiting post under another kind. Returns the kind it has now. */
async function refile(post, record) {
  const kind = kindOf(record);
  if (post.kind === kind) return kind;
  const dedupeKey = rules.dedupeKey({ orgKey: post.orgKey, kind, advtNo: rules.extractAdvtNo(post.title), title: post.title });
  if (await GovPost.exists({ dedupeKey })) return post.kind;
  await GovPost.updateOne({ _id: post._id }, { $set: { kind, dedupeKey } });
  return kind;
}

/** Made by this service, never public and never handled by an admin. */
const isUntouched = (post, sourceId) => post.primarySource === sourceId && !post.publishedAt && ['verified', 'needs_review'].includes(post.status) && !post.mergedInto
  && post.revisions.every((r) => ['automation', 'data-extract'].includes(r.by));

/** Puts the record's own waiting post into the one that has the same notice already. An admin can undo it. False when a person has to decide. */
async function join(post, target, record) {
  if (!isUntouched(post, record.source.id) || !isRefOf(record)(post.sources[0]) || (await refile(post, record)) !== kindOf(record)) return false;
  await associate.adminMerge(target._id, post._id, 'data-extract', { fill: false });
  return true;
}

async function review(postId, record, allowed) {
  const { status, warnings, conflicts } = record.verification;
  const problems = [
    ...conflicts.map((c) => `${c.field}: ${c.values.map((v) => v.raw).join(' / ')}`),
    ...warnings.map((w) => `${w.code}: ${w.message}`),
  ].map((p) => p.slice(0, 300)).slice(0, 20);
  const official = isOfficial(record);
  // A record of the portal's own sources keeps its state and its notes: this is one more report of it.
  if (!(await GovPost.exists({ _id: postId, primarySource: record.source.id }))) return;
  const waiting = { _id: postId, status: { $in: ['verified', 'extraction_pending', 'needs_review'] } };
  // The service has read the details already, so the portal does not fetch them once more.
  await GovPost.updateOne({ _id: postId }, { $set: { flags: problems }, ...(record.extraction.level === 'DETAIL' ? { $unset: { detailsPending: 1 } } : {}) });
  const missing = [
    ...(official || allowed ? [] : ['auto-publish is not switched on for this job-news source']),
    ...(status === 'PARTIAL' ? ['the official document does not state every important fact'] : []),
    ...(official ? [] : quality.missingOf(await GovPost.findById(postId).lean()).map((m) => `${quality.HELD}no ${m}`)),
  ];
  if (status === 'NEEDS_REVIEW' || status === 'PARTIAL' || !official) {
    const reasons = [...problems, ...missing];
    await GovPost.updateOne(waiting, { $set: { status: 'needs_review', problems: reasons.length ? reasons : ['needs an official document'] } });
  }
}

/** Public already, merged, or taken down by an admin, who has the last word. */
const isSettled = (post) => !['verified', 'needs_review'].includes(post.status) || Boolean(post.mergedInto) || post.revisions.some((r) => /^(?:unpublish|reject|withdraw):/.test(r.note));

/** What still keeps this post off the site, and the title it would go live with. Changes nothing. */
function gate(post, record) {
  const title = titleOf(record);
  const named = title === record.title || post.title !== rules.cleanText(record.title).slice(0, 300) ? {} : { title, slug: rules.makeSlug(title, post.orgKey, post.dedupeKey) };
  const problems = [
    ...new Set([...rules.publishProblems({ ...post, ...named }), ...quality.holdReasons({ ...post, ...named })]),
    ...(isOfficial(record) || quality.officialLinks(post).length ? [] : [`${quality.HELD}no official link`]),
    ...(post.exceptions || []).filter((e) => e.open).map((e) => `open exception: ${e.field}`),
  ];
  return { named, problems };
}

/** Publishes what is ready. */
async function publish(postId, record) {
  const post = await GovPost.findById(postId).lean();
  if (isSettled(post)) return;
  // Another source's record goes by that source's switch too.
  if (post.primarySource !== record.source.id && (await GovSource.findById(post.primarySource, 'autoPublish').lean())?.autoPublish === false) return;
  const { named, problems } = gate(post, record);
  if (problems.length) {
    await GovPost.updateOne({ _id: postId }, { $set: { status: 'needs_review', problems } });
    return;
  }
  if (named.title) await GovPost.updateOne({ _id: postId }, { $set: named });
  await pipeline.adminAction(String(postId), 'publish', 'data-extract');
}

/** The same page with and without "www." and the last slash: sites and feeds write it either way. */
function spellings(url) {
  const u = new URL(url);
  const host = u.hostname.replace(/^www\./, '');
  const path = u.pathname.replace(/\/$/, '');
  return [host, `www.${host}`].flatMap((h) => [path, `${path}/`].map((p) => `https://${h}${p}${u.search}`));
}

/**
 * Of these pages ({ id, url, category }), those whose details the portal has: delivered before, read from
 * the same address by its own sources, an official notice it has read, or a page it knows and filed with a record that
 * has everything its category needs. Returns Map(id -> post id).
 * Only an exact address counts, and only for the same kind of notice: one page serves a job and its result,
 * and a similar headline proves nothing.
 */
async function findHeld(pages) {
  const urls = [...new Set(pages.flatMap((p) => spellings(p.url)))];
  const [delivered, docs, notices] = await Promise.all([
    Extract.find({ _id: { $in: pages.map((p) => p.id) } }, 'postId record.source.id record.title record.category record.extraction.level record.verification.evidenceAuthority').lean(),
    GovSourceDoc.find({ url: { $in: urls }, status: { $in: ['extracted', 'attached'] }, postId: { $ne: null } }, 'url postId status').lean(),
    GovPost.find({ 'links.notification': { $in: urls }, docHash: { $exists: true } }, 'links.notification').lean(),
  ]);
  const found = [...docs.map((d) => [d.url, d.postId, d.status === 'attached']), ...notices.map((p) => [p.links.notification, p._id])];
  const ids = [...delivered.map((d) => d.postId), ...found.map(([, id]) => id)];
  const posts = new Map((await GovPost.find({ _id: { $in: ids }, titleOnly: { $ne: true }, detailsPending: { $ne: true }, status: { $ne: 'extraction_pending' } }).lean()).map((p) => [String(p._id), p]));
  const held = new Map();
  for (const { id, url, category } of pages) {
    const before = delivered.find((d) => d._id === id);
    const own = before?.record.extraction.level === 'DETAIL' && posts.has(String(before.postId)) && before;
    const kind = before ? kindOf(before.record) : KINDS[category] || 'notice';
    const isIt = (post, attached) => post?.kind === kind && (!attached || (!post.mergedInto && !['rejected', 'withdrawn'].includes(post.status) && post.primarySource !== before?.record.source.id && quality.missingOf(post).length === 0));
    const same = new Set(spellings(url));
    const read = found.find(([u, postId, attached]) => same.has(u) && isIt(posts.get(String(postId)), attached));
    if (own || read) held.set(id, own ? own.postId : read[1]);
  }
  return held;
}
/** The service will not read these pages, so a post that waits for the details of one joins the record that has them. */
async function held(pages) {
  const found = await findHeld(pages);
  for (const known of await Extract.find({ _id: { $in: [...found.keys()] }, postId: { $ne: null }, 'record.extraction.level': 'LISTING' }).lean()) {
    const target = found.get(known._id);
    if (String(target) === String(known.postId)) continue;
    await aggregate.oneAtATime('data-extract', async () => {
      const post = await GovPost.findById(known.postId).lean();
      if (post && (await join(post, { _id: target }, known.record))) await Extract.updateOne({ _id: known._id }, { $set: { postId: target } });
    }).catch((error) => console.error('[gov-jobs] a waiting headline was not joined:', error.message)); // the answer is right without it
  }
  return [...found.keys()];
}

/**
 * One delivery at a time, and none while the portal's own worker stores a page of the same body: both look for the
 * record first and create it second. The order of the two is always this one.
 */
const apply = (message) => aggregate.oneAtATime('data-extract', () => aggregate.oneAtATime(rules.orgKeyOf(message.record.organization, message.record.title), () => store(message)));

/**
 * `detailUrl`: the page of its own, which a record known only from a listing does not name itself. `again`: judge the
 * stored version anew, after a switch or a rule has changed (scripts/gov-extract-remediate.js).
 */
async function store({ revision, record, detailUrl }, { again = false } = {}) {
  const known = await Extract.findById(record.id).lean();
  const page = detailUrl || known?.detailUrl || record.source.url;
  if (known && !again) {
    // Without its page's address it was stored by an earlier version, which filed some records wrongly.
    if (known.fingerprint === record.fingerprint && (known.detailUrl || isOfficial(record) || record.extraction.level !== 'DETAIL')) return 'DUPLICATE';
    // Late, or only a headline where the details are known already.
    if (revision < known.revision) return 'IGNORED';
    if (known.record.extraction.level === 'DETAIL' && record.extraction.level === 'LISTING') return 'IGNORED';
  }
  const save = (postId) => Extract.updateOne({ _id: record.id }, { $set: { postId, revision, fingerprint: record.fingerprint, record, detailUrl: page, receivedAt: new Date() } }, { upsert: true });
  const twin = await samePage(record, page);
  let post = known && (await postOf(known, record, twin));
  let previous = post ? known.record : null; // what this service said in this very post
  // An unofficial copy of a page the portal has read itself: no second post, and nothing new to say.
  if (!post && !isOfficial(record)) {
    const postId = (await findHeld([{ id: record.id, url: page, category: record.category }])).get(record.id);
    if (postId) {
      await save(postId);
      return 'DUPLICATE';
    }
    // Discovered, not extracted: a headline on a job-news list. It becomes a record when its page is delivered.
    if (record.extraction.level === 'LISTING') {
      await save(null);
      return known ? 'UPDATED' : 'CREATED';
    }
  }
  let created = false;
  let doubt = null;
  if (!post) {
    const { target, uncertain } = twin ? { target: twin } : await reportedBefore(record);
    if (target) {
      const ref = { sourceKey: record.source.id, externalId: record.id, url: page, official: isOfficial(record), seenAt: new Date() };
      await GovPost.updateOne({ _id: target._id, sources: { $not: { $elemMatch: { sourceKey: ref.sourceKey, externalId: ref.externalId } } } }, { $push: { sources: ref }, $set: { lastCheckedAt: new Date() } });
      // Facts of a scholarship come from its official page only.
      if (target.scholarship) {
        await save(target._id);
        return 'DUPLICATE';
      }
      post = target;
    } else doubt = uncertain;
  }
  if (!post) {
    const { source } = record;
    const official = isOfficial(record);
    const outcome = await pipeline.ingest(
      { key: source.id, orgKey: orgKeyOf(record), official, name: source.hostname, organization: record.organization || undefined, state: stateOf(record), website: official ? `https://${source.hostname}` : undefined },
      {
        externalId: record.id,
        title: await distinctTitle(record),
        kind: kindOf(record),
        publishedAt: source.publishedAt?.date ? new Date(source.publishedAt.date) : undefined,
        documentUrl: documentOf(record) || undefined,
        pageUrl: page,
      },
      { autoPublish: false, byNotice: official } // reportedBefore has compared the notice, which several stages may share
    );
    const ref = { 'sources.sourceKey': source.id, 'sources.externalId': record.id };
    post = await GovPost.findOne(ref, 'status sources primarySource').lean();
    if (!post) throw new Error('the pipeline stored no post');
    // Also when an earlier attempt at this delivery broke off after storing the post: it holds only the headline.
    created = outcome === 'created' || (!known && post.status !== 'published' && post.primarySource === source.id && post.sources[0].externalId === record.id);
  } else if (record.extraction.level === 'DETAIL' && (known?.record.extraction.level === 'LISTING' || (!isOfficial(record) && isUntouched(post, record.source.id)))) {
    // Its headline alone could not be compared by facts. Now the record that has the same notice already is completed instead.
    const { target, uncertain } = twin ? { target: twin } : await reportedBefore(record, post._id);
    // An official record is never given up for another one, and while the service doubts what it read, a record waits in
    // a post of its own.
    if (target && !isOfficial(record) && !target.scholarship && record.verification.status !== 'NEEDS_REVIEW' && (await join(post, target, record))) {
      post = target;
      previous = null;
    } else if (known?.record.extraction.level === 'LISTING') doubt = target || uncertain;
  }
  // Similar, but nothing proves it: an admin decides, and until then it stays off the site. Asked once only.
  if (doubt) {
    const proposed = String(doubt._id);
    await GovPost.updateOne(
      { _id: post._id, status: { $ne: 'published' }, exceptions: { $not: { $elemMatch: { field: 'duplicate', proposed } } } },
      { $push: { exceptions: { field: 'duplicate', current: '', proposed, sourceKey: record.source.id, reason: `may be the same as "${doubt.title}"`, at: new Date(), open: true } } }
    );
  }
  const allowed = await sourceAllows(record);
  const automatic = allowed && isSound(record) && (await pipeline.getSettings()).autoPublish;
  const changes = await applyFields(post._id, record, previous, { automatic, created });
  await review(post._id, record, allowed);
  if (automatic) await publish(post._id, record);
  publicCache.expire();
  await save(post._id);
  if (created) return 'CREATED';
  return changes || known ? 'UPDATED' : 'DUPLICATE';
}

let indexed;
async function begin(id, version) {
  // Production connects with autoIndex off; without these, answers would never expire.
  indexed ||= Promise.all([Delivery.createIndexes(), Extract.createIndexes()]).catch((error) => { indexed = null; throw error; });
  await indexed;
  const now = new Date();
  try {
    await Delivery.create({ _id: id, version, startedAt: now, at: now });
    return { state: 'new' };
  } catch (error) {
    if (error?.code !== 11000) throw error;
  }
  const seen = await Delivery.findById(id).lean();
  if (!seen) return { state: 'busy' }; // just released by a failed attempt
  if (seen.version !== version) return { state: 'conflict' };
  if (seen.result) return { state: 'done', result: seen.result };
  // Left behind by a process that died: whoever moves the start time forward takes it over.
  const taken = await Delivery.updateOne({ _id: id, result: null, startedAt: { $lt: new Date(now - BUSY_MS) } }, { $set: { startedAt: now } });
  return { state: taken.modifiedCount ? 'new' : 'busy' };
}

const finish = (id, result) => Delivery.updateOne({ _id: id }, { $set: { result, doneAt: new Date() }, $unset: { error: 1 } });
/** Kept with its error for the admin panel, and free at once for the next attempt. */
const abort = (id, error) => Delivery.updateOne({ _id: id, result: null }, { $set: { startedAt: new Date(0), error: String(error || 'unknown').slice(0, 300) } });

module.exports = { sourceAllows, isSound, isOfficial, isSettled, dropFalseOrigin, gate, reportedBefore, store, Extract, Delivery, begin, apply, finish, abort, held, fieldsOf, titleOf, isEmpty };
