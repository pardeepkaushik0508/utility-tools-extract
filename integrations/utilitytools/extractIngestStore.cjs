/**
 * Puts records received by extractIngest.cjs into the Government Jobs pipeline of UtilityTools.
 * Copy to server/services/govJobs/. With the portal's auto-publish on, a complete official record without
 * contradictions goes live by itself; anything else waits as "verified" or "needs_review" for an admin.
 */
const { mongoose } = require('../../db/connection');
const GovPost = require('../../db/models/GovPost');
const GovSource = require('../../db/models/GovSource');
const pipeline = require('./pipeline');
const publicCache = require('./publicCache');
const rules = require('./rules');

const INDIA_MS = 330 * 60000;
const BUSY_MS = 2 * 60000;

/** Answers already given, kept far longer than a signature is valid. */
const Delivery =
  mongoose.models.GovExtractDelivery ||
  mongoose.model('GovExtractDelivery', new mongoose.Schema(
    { _id: String, version: String, result: String, startedAt: Date, at: { type: Date, expires: 30 * 24 * 3600 } },
    { collection: 'GovExtractDeliveries', versionKey: false }
  ));
/** The last version received of each record: tells what the service said from what an admin changed. */
const Extract =
  mongoose.models.GovExtract ||
  mongoose.model('GovExtract', new mongoose.Schema(
    { _id: String, postId: { type: mongoose.Schema.Types.ObjectId, index: true }, revision: Number, fingerprint: String, record: mongoose.Schema.Types.Mixed, receivedAt: Date },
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
  set('salary', record.salary);
  if (record.selectionProcess.length) set('selectionProcess', record.selectionProcess);
  if (record.vacancies.length) set('vacancies', record.vacancies.map((v) => ({ post: v.post, count: v.total ?? undefined })));
  const { minimum, maximum, calculationDate, relaxation } = record.ageLimit;
  if (minimum !== null || maximum !== null) {
    set('age', { min: minimum ?? undefined, max: maximum ?? undefined, asOn: calculationDate?.raw, relaxation: relaxation ?? undefined }, 'ageLimit');
  }
  const fees = Object.entries(FEES).flatMap(([key, category]) => {
    const fee = record.applicationFees[key];
    return fee && !contested.has(`applicationFees.${key}`) ? [{ category, amount: fee.raw }] : [];
  });
  if (fees.length) fields.fees = fees;
  for (const [from, to] of Object.entries(DATES)) {
    const value = record.importantDates[from];
    if (value?.date && !value.tentative) set(`dates.${to}`, value.date, `importantDates.${from}`);
  }
  const https = (url) => (url?.startsWith('https://') ? url : null);
  set('links.apply', https(record.importantLinks.applyOnline), 'importantLinks.applyOnline');
  return fields;
}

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

/** For these the official document is the content, so its row in the official list is already complete. */
const DOCUMENT = { results: 'result', merit_lists: 'result', answer_keys: 'answerKey', admit_cards: 'admitCard', syllabus: 'syllabus' };

/** Complete, official and without contradictions: what the service itself has no more questions about. */
const isSound = ({ category, importantLinks, verification: v }) =>
  (v.status === 'PENDING_VERIFICATION' || (v.status === 'DISCOVERED' && !!importantLinks[DOCUMENT[category]])) &&
  v.evidenceAuthority === 'OFFICIAL' && !v.conflicts.length;

/** Whether this record may reach the public without a person, by the settings of the portal. */
async function mayPublish(record) {
  if (!isSound(record) || !(await pipeline.getSettings()).autoPublish) return false;
  return (await GovSource.findById(record.source.id, 'autoPublish').lean())?.autoPublish !== false;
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
  const before = previous ? fieldsOf(previous) : {};
  const patch = {};
  const exceptions = [];
  for (const [path, value] of Object.entries(fieldsOf(record))) {
    const current = read(post, path);
    if (equal(current, value)) continue;
    const ours = created || isEmpty(current) || (path in before && equal(current, before[path]));
    if (!ours || (post.status === 'published' && !automatic)) {
      // An admin has already seen this difference if the service said the same last time.
      if (!equal(value, before[path])) {
        exceptions.push({ field: path, current: JSON.stringify(plain(current)).slice(0, 500), proposed: value, sourceKey: record.source.id, reason: 'data-extract reports another value', at: new Date(), open: true });
      }
      continue;
    }
    const [group, key] = path.split('.');
    if (key) patch[group] = { ...(patch[group] || post[group] || {}), [key]: value };
    else patch[path] = value;
  }
  if (Object.keys(patch).length) await pipeline.adminUpdatePost(String(postId), patch, 'data-extract');
  if (exceptions.length) await GovPost.updateOne({ _id: postId }, { $push: { exceptions: { $each: exceptions } } });
  return Object.keys(patch).length + exceptions.length;
}

/** A document of this notice, or an address that only this record has: the pipeline merges by it. */
function documentOf({ id, importantLinks: l, source }) {
  const own = l.notificationPdf || l.result || l.answerKey || l.admitCard || l.syllabus;
  if (own) return own;
  return source.url === source.listingUrl ? `${source.listingUrl}#${id}` : source.url;
}

/**
 * Some official lists give several notices one and the same headline. The portal would merge them, so the
 * name of the document, or else a part of the record's id, tells them apart.
 */
async function distinctTitle(record) {
  const { title, source, id } = record;
  const kind = KINDS[record.category] || 'notice';
  const document = documentOf(record);
  const twin = await GovPost.exists({
    dedupeKey: rules.dedupeKey({ orgKey: source.id, kind, advtNo: rules.extractAdvtNo(title), title: rules.cleanText(title).slice(0, 300) }),
    'links.notification': { $ne: document },
    sources: { $elemMatch: { sourceKey: source.id, externalId: { $ne: id } }, $not: { $elemMatch: { sourceKey: source.id, externalId: id } } },
  });
  if (!twin) return title;
  const file = decodeURIComponent(document.split(/[?#]/)[0].split('/').pop()).replace(/\.\w+$/, '');
  const used = new Set(title.toLowerCase().split(/[^\p{L}\p{N}]+/u));
  const words = file.toLowerCase().split(/[^\p{L}]+/u).filter((w) => w.length > 1 && !used.has(w) && w !== 'compressed');
  return `${title.slice(0, 200)} (${words.join(' ').slice(0, 90) || id.slice(-6)})`;
}

async function review(postId, record) {
  const { status, evidenceAuthority, warnings, conflicts } = record.verification;
  const problems = [
    ...conflicts.map((c) => `${c.field}: ${c.values.map((v) => v.raw).join(' / ')}`),
    ...warnings.map((w) => `${w.code}: ${w.message}`),
  ].map((p) => p.slice(0, 300)).slice(0, 20);
  const official = evidenceAuthority === 'OFFICIAL';
  const waiting = { _id: postId, status: { $in: ['verified', 'extraction_pending', 'needs_review'] } };
  // The service has read the details already, so the portal does not fetch them once more.
  await GovPost.updateOne({ _id: postId }, { $set: { flags: problems }, ...(record.extraction.level === 'DETAIL' ? { $unset: { detailsPending: 1 } } : {}) });
  const missing = status === 'PARTIAL' ? ['the official document does not state every important fact'] : [];
  if (status === 'NEEDS_REVIEW' || status === 'PARTIAL' || !official) {
    const reasons = [...problems, ...missing];
    await GovPost.updateOne(waiting, { $set: { status: 'needs_review', problems: reasons.length ? reasons : ['needs an official document'] } });
  }
}

/** Publishes what is ready. An admin who rejected or withdrew the post has the last word. */
async function publish(postId, record) {
  const post = await GovPost.findById(postId).lean();
  if (!['verified', 'needs_review'].includes(post.status) || post.mergedInto) return;
  if (post.revisions.some((r) => /^(?:unpublish|reject|withdraw):/.test(r.note))) return;
  const title = titleOf(record);
  const named = title === record.title || post.title !== rules.cleanText(record.title).slice(0, 300) ? {} : { title, slug: rules.makeSlug(title, record.source.id, post.dedupeKey) };
  const problems = [
    ...rules.publishProblems({ ...post, ...named }),
    ...(post.exceptions || []).filter((e) => e.open).map((e) => `open exception: ${e.field}`),
  ];
  if (problems.length) {
    await GovPost.updateOne({ _id: postId }, { $set: { status: 'needs_review', problems } });
    return;
  }
  if (named.title) await GovPost.updateOne({ _id: postId }, { $set: named });
  await pipeline.adminAction(String(postId), 'publish', 'data-extract');
}

async function apply({ revision, record }) {
  const known = await Extract.findById(record.id).lean();
  if (known) {
    if (known.fingerprint === record.fingerprint) return 'DUPLICATE';
    // Late, or only a headline where the details are known already.
    if (revision < known.revision) return 'IGNORED';
    if (known.record.extraction.level === 'DETAIL' && record.extraction.level === 'LISTING') return 'IGNORED';
  }
  let post = known && (await GovPost.findById(known.postId, '_id').lean());
  let created = false;
  if (!post) {
    const { source } = record;
    const official = record.verification.evidenceAuthority === 'OFFICIAL';
    const outcome = await pipeline.ingest(
      { key: source.id, name: source.hostname, organization: record.organization || undefined, state: record.state?.toLowerCase().replace(/\s+/g, '-') || 'all-india', website: `https://${source.hostname}` },
      {
        externalId: record.id,
        title: await distinctTitle(record),
        kind: KINDS[record.category] || 'notice',
        publishedAt: source.publishedAt?.date ? new Date(source.publishedAt.date) : undefined,
        documentUrl: documentOf(record),
        pageUrl: source.url,
      },
      { autoPublish: false }
    );
    created = outcome === 'created';
    const ref = { 'sources.sourceKey': source.id, 'sources.externalId': record.id };
    post = await GovPost.findOne(ref, '_id').lean();
    if (!post) throw new Error('the pipeline stored no post');
    if (!official) {
      await GovPost.updateOne(ref, { $set: { 'sources.$.official': false, ...(created ? { verification: { level: 'source', method: `reported by ${source.hostname}`, checkedAt: new Date() } } : {}) } });
    }
  }
  const automatic = await mayPublish(record);
  const changes = await applyFields(post._id, record, known?.record, { automatic, created });
  await review(post._id, record);
  if (automatic) await publish(post._id, record);
  publicCache.expire();
  await Extract.updateOne({ _id: record.id }, { $set: { postId: post._id, revision, fingerprint: record.fingerprint, record, receivedAt: new Date() } }, { upsert: true });
  if (created) return 'CREATED';
  return changes || known ? 'UPDATED' : 'DUPLICATE';
}

async function begin(id, version) {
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

const finish = (id, result) => Delivery.updateOne({ _id: id }, { $set: { result } });
const abort = (id) => Delivery.deleteOne({ _id: id, result: null });

module.exports = { begin, apply, finish, abort, fieldsOf, titleOf };
