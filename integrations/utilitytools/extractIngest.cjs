/**
 * POST endpoint that receives records from utilitytools-data-extract.
 * Copy to server/services/govJobs/ in UtilityTools; see README.md next to this file.
 *
 * Mount it before express.json(): the signature covers the exact bytes of the body.
 */
const { createHash, createHmac, timingSafeEqual } = require('node:crypto');
const express = require('express');

const MAX_AGE_SECONDS = 300;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CATEGORIES = new Set([
  'latest_jobs', 'recruitment', 'results', 'admit_cards', 'answer_keys', 'admissions',
  'exam_notifications', 'exam_dates', 'notifications', 'syllabus', 'corrections', 'merit_lists',
  'counselling', 'document_verification', 'job_updates', 'scholarships', 'government_schemes',
]);
const STATUSES = new Set([
  'DISCOVERED', 'PARTIAL', 'EXTRACTED', 'PENDING_VERIFICATION', 'NEEDS_REVIEW', 'EXPIRED',
]);

const sha256 = (data) => createHash('sha256').update(data).digest();
const same = (a, b) => timingSafeEqual(sha256(a), sha256(b));
/** Every configured value is compared, so timing does not tell which one matched. */
const matchesAny = (actual, expected) => expected.map((e) => same(actual, e)).includes(true);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v, max = 1000) => typeof v === 'string' && v.length > 0 && v.length <= max;
const isUrl = (v) => isText(v) && URL.canParse(v) && /^https?:$/.test(new URL(v).protocol);
const isCount = (v) => Number.isInteger(v) && v >= 0;
const orNull = (test) => (v) => v === null || test(v);
const isDate = (v) =>
  isObject(v) && isText(v.raw) && orNull((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d)))(v.date);
const isListOf = (test) => (v) => Array.isArray(v) && v.length <= 2000 && v.every((item) => test(item));
const everyValue = (o, test) => isObject(o) && Object.entries(o).every(([k, v]) => k === 'other' || test(v));

const RECORD_ID = /^[a-z0-9-]{1,40}_[0-9a-f]{24}$/;
const MAX_LOOKUP = 100;

/** The first problem of a lookup, or null. */
function problemOfLookup(message) {
  if (!isObject(message) || Object.keys(message).some((k) => !['schemaVersion', 'deliveryId', 'pages'].includes(k))) return 'body';
  if (message.schemaVersion !== 1) return 'schemaVersion';
  if (!UUID.test(message.deliveryId)) return 'deliveryId';
  const isPage = (p) => isObject(p) && RECORD_ID.test(p.id) && isUrl(p.url) && CATEGORIES.has(p.category);
  return Array.isArray(message.pages) && message.pages.length <= MAX_LOOKUP && message.pages.every(isPage) ? null : 'pages';
}

/** The first problem of a message, or null. Checks everything the store reads. */
function problemOf(message) {
  if (!isObject(message)) return 'body';
  const extra = Object.keys(message).find((k) => !['schemaVersion', 'deliveryId', 'revision', 'detailUrl', 'record'].includes(k));
  if (extra) return `unknown field ${extra.slice(0, 40)}`;
  if (message.schemaVersion !== 1) return 'schemaVersion';
  if (!UUID.test(message.deliveryId)) return 'deliveryId';
  if (!isCount(message.revision)) return 'revision';
  if (message.detailUrl !== undefined && !orNull(isUrl)(message.detailUrl)) return 'detailUrl';
  const r = message.record;
  if (!isObject(r)) return 'record';
  const checks = {
    id: RECORD_ID.test(r.id),
    title: isText(r.title, 500),
    category: CATEGORIES.has(r.category),
    fingerprint: /^[0-9a-f]{64}$/.test(r.fingerprint),
    organization: orNull(isText)(r.organization),
    advertisementNumber: orNull(isText)(r.advertisementNumber),
    recruitmentYear: orNull(isCount)(r.recruitmentYear),
    totalVacancies: orNull(isCount)(r.totalVacancies),
    salary: orNull(isText)(r.salary),
    importantDates: everyValue(r.importantDates, orNull(isDate)),
    importantLinks: everyValue(r.importantLinks, orNull(isUrl)),
    applicationFees: isObject(r.applicationFees),
    ageLimit: isObject(r.ageLimit) && orNull(isCount)(r.ageLimit.minimum) && orNull(isCount)(r.ageLimit.maximum),
    vacancies: isListOf((v) => isObject(v) && isText(v.post) && orNull(isCount)(v.total))(r.vacancies),
    selectionProcess: isListOf(isText)(r.selectionProcess),
    source: isObject(r.source) && /^[a-z0-9-]{1,40}$/.test(r.source.id) && isText(r.source.hostname, 253) && isUrl(r.source.url) && isUrl(r.source.listingUrl),
    extraction: isObject(r.extraction) && ['LISTING', 'DETAIL'].includes(r.extraction.level),
    verification:
      isObject(r.verification) && STATUSES.has(r.verification.status) &&
      ['OFFICIAL', 'SECONDARY'].includes(r.verification.evidenceAuthority) &&
      isListOf((w) => isObject(w) && isText(w.code) && isText(w.message))(r.verification.warnings) &&
      isListOf((c) => isObject(c) && isText(c.field) && isListOf((v) => isObject(v) && isText(v.raw))(c.values))(r.verification.conflicts),
  };
  return Object.keys(checks).find((k) => !checks[k]) || null;
}

/**
 * apiKeys, signingSecrets: the current value and, while a secret is being replaced, the previous one.
 * store: { begin(deliveryId, version), apply(message), finish(deliveryId, result), abort(deliveryId, error), held(pages) }.
 */
function createIngest({ apiKeys, signingSecrets, store, log = console }) {
  const keys = apiKeys.filter(Boolean);
  const secrets = signingSecrets.filter(Boolean);
  const router = express.Router();
  const refuse = (res, status, code) => res.status(status).json({ success: false, error: { code } });

  // The key is checked first, so strangers cannot make the server read bodies.
  const authenticate = (req, res, next) => {
    if (!keys.length || !secrets.length) return refuse(res, 404, 'NOT_CONFIGURED');
    const token = /^Bearer (\S{1,200})$/.exec(req.get('authorization') || '')?.[1] || '';
    return matchesAny(token, keys) ? next() : refuse(res, 401, 'UNAUTHENTICATED');
  };

  const verify = (problemOfMessage) => (req, res, next) => {
    const timestamp = req.get('x-extract-timestamp') || '';
    const deliveryId = req.get('idempotency-key') || '';
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const bodyHash = sha256(body).toString('hex');
    const text = ['v1', timestamp, deliveryId, 'POST', req.originalUrl.split('?')[0], bodyHash].join('\n');
    const expected = secrets.map((s) => `v1=${createHmac('sha256', s).update(text).digest('hex')}`);
    if (!matchesAny(req.get('x-extract-signature') || '', expected)) return refuse(res, 401, 'BAD_SIGNATURE');
    if (!/^\d{1,12}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > MAX_AGE_SECONDS) {
      return refuse(res, 401, 'STALE_REQUEST');
    }

    let message;
    try {
      message = JSON.parse(body.toString('utf8'));
    } catch {
      return refuse(res, 400, 'INVALID_JSON');
    }
    const problem = problemOfMessage(message);
    if (problem || message.deliveryId !== deliveryId) {
      return res.status(422).json({ success: false, error: { code: 'INVALID_RECORD', field: problem || 'deliveryId' } });
    }
    res.locals.message = message;
    return next();
  };
  const signed = (problemOfMessage) => [authenticate, express.raw({ type: 'application/json', limit: '1mb', inflate: false }), verify(problemOfMessage)];

  // Raised when stored records should be filed anew: the service then sends its job-news records once more. A header,
  // because an older service accepts no unknown field.
  router.use((_req, res, next) => { res.set('X-Extract-Receiver', '2'); next(); });

  // Which of these pages the portal has read already, so that the service need not download them. Changes nothing.
  router.post('/known', signed(problemOfLookup), async (_req, res) => {
    const { deliveryId, pages } = res.locals.message;
    try {
      return res.json({ success: true, deliveryId, known: await store.held(pages) });
    } catch (error) {
      log.error('[extract-ingest] lookup', error.message);
      return refuse(res, 500, 'INTERNAL_ERROR');
    }
  });

  router.post('/', signed(problemOf), async (_req, res) => {
    const { message } = res.locals;
    const { deliveryId } = message;
    try {
      // The same delivery again, a retry or a replay, gets the first answer and changes nothing.
      // Not the body: a retry may carry a newer retrieval time of the same version.
      const seen = await store.begin(deliveryId, `${message.record.id} ${message.record.fingerprint}`);
      if (seen.state === 'conflict') return refuse(res, 409, 'DELIVERY_ID_REUSED');
      if (seen.state === 'busy') return refuse(res.set('Retry-After', '60'), 503, 'IN_PROGRESS');
      if (seen.state === 'done') return res.json({ success: true, deliveryId, result: seen.result });
      try {
        const result = await store.apply(message);
        await store.finish(deliveryId, result);
        return res.json({ success: true, deliveryId, result });
      } catch (error) {
        await store.abort(deliveryId, error.message);
        throw error;
      }
    } catch (error) {
      log.error('[extract-ingest]', message.record.id, error.message);
      return refuse(res, 500, 'INTERNAL_ERROR');
    }
  });

  // Errors of the body parser: too large, or cut off.
  router.use((error, _req, res, _next) => refuse(res, error.status === 413 ? 413 : 400, 'BAD_BODY'));
  return router;
}

module.exports = { createIngest };
