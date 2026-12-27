/**
 * Puts records received by extractIngest.cjs into the Government Jobs pipeline of UtilityTools.
 * Copy to server/services/govJobs/. Nothing is published here: a new record waits as "verified" or
 * "needs_review" for an admin, exactly like one found by the portal's own sources with auto-publish off.
 */
const { mongoose } = require('../../db/connection');
const GovPost = require('../../db/models/GovPost');
const pipeline = require('./pipeline');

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

/**
 * Fills empty fields and follows the service where its earlier value is still shown. A value that
 * came from somewhere else, such as an admin's correction, stays; the difference is listed under
 * the portal's exceptions. So is every change to a post the public can already see.
 */
async function applyFields(postId, record, previous) {
  const post = await GovPost.findById(postId).lean();
  const before = previous ? fieldsOf(previous) : {};
  const patch = {};
  const exceptions = [];
  for (const [path, value] of Object.entries(fieldsOf(record))) {
    const current = read(post, path);
    if (equal(current, value)) continue;
    const ours = isEmpty(current) || (path in before && equal(current, before[path]));
    if (!ours || post.status === 'published') {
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
  if (status === 'NEEDS_REVIEW' || !official) {
    await GovPost.updateOne(waiting, { $set: { status: 'needs_review', problems: problems.length ? problems : ['needs an official document'] } });
  }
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
        title: record.title,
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
  const changes = await applyFields(post._id, record, known?.record);
  await review(post._id, record);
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

module.exports = { begin, apply, finish, abort, fieldsOf };
