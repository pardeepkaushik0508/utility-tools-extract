/**
 * Copy to tests/api/ in UtilityTools. Runs the endpoint against the real pipeline and models, on an
 * in-memory MongoDB. Nothing here contacts a real service.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, createHmac, randomUUID } = require('node:crypto');
const express = require('express');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { scrubEnv, listen, close } = require('./helpers');

scrubEnv();
const { mongoose } = require('../../server/db/connection');
const GovPost = require('../../server/db/models/GovPost');
const { createIngest } = require('../../server/services/govJobs/extractIngest.cjs');
const store = require('../../server/services/govJobs/extractIngestStore.cjs');
const GovSourceDoc = require('../../server/db/models/GovSourceDoc');

const PATH = '/api/integrations/data-extract';
const KEY = 'test-key';
const SECRET = 'test-secret';
const hash = (text) => createHash('sha256').update(text).digest('hex');
const date = (day) => ({ date: day, endDate: null, dateTime: null, raw: day, tentative: false });

function record(patch = {}) {
  const r = {
    id: `upsc_${'a'.repeat(24)}`, title: 'Fixture Engineer Recruitment 2099', category: 'latest_jobs',
    organization: 'Union Public Service Commission', advertisementNumber: '16/2099', recruitmentYear: 2099, state: null,
    totalVacancies: 30, salary: null, selectionProcess: ['Interview'],
    importantDates: { applicationEnd: date('2099-05-06'), examDate: date('2099-08-09') },
    applicationFees: { general: { amount: 100, currency: 'INR', raw: 'Rs. 100' }, other: [] },
    ageLimit: { minimum: 21, maximum: 32, calculationDate: null, relaxation: null, criteria: [] },
    vacancies: [{ post: 'Engineer', total: 30 }],
    importantLinks: { notificationPdf: 'https://www.upsc.gov.in/uploads/2099/01/Advt-16.pdf', applyOnline: null, other: [] },
    source: { id: 'upsc', hostname: 'www.upsc.gov.in', type: 'official', url: 'https://www.upsc.gov.in/rss-feed/', listingUrl: 'https://www.upsc.gov.in/rss-feed/', publishedAt: null },
    extraction: { level: 'DETAIL', pdf: 'READ', missingFields: [] },
    verification: { status: 'PENDING_VERIFICATION', evidenceAuthority: 'OFFICIAL', warnings: [], conflicts: [], evidence: [] },
    ...patch,
  };
  return { ...r, fingerprint: hash(JSON.stringify(r)) };
}

let mongo;
let server;
let base;
let revision = 1;
const send = (rec, { id = randomUUID(), rev = (revision += 1), detailUrl } = {}) => post(PATH, { schemaVersion: 1, deliveryId: id, revision: rev, detailUrl, record: rec });
async function post(path, message, signedPath = path) {
  const id = message.deliveryId;
  const body = JSON.stringify(message);
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', SECRET).update(['v1', timestamp, id, 'POST', signedPath, hash(body)].join('\n')).digest('hex');
  const res = await fetch(base + path, {
    method: 'POST', body,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, 'idempotency-key': id, 'x-extract-timestamp': String(timestamp), 'x-extract-signature': `v1=${signature}` },
  });
  return { status: res.status, ...(await res.json()) };
}
const indiaDay = (d) => new Date(d.getTime() + 330 * 60000).toISOString().slice(0, 10);
const only = async () => {
  const posts = await GovPost.find().lean();
  assert.equal(posts.length, 1);
  return posts[0];
};

test.before(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await GovPost.init();
  const app = express();
  app.use(PATH, createIngest({ apiKeys: [KEY], signingSecrets: [SECRET], store }));
  ({ server, baseUrl: base } = await listen(app));
});
test.after(async () => {
  await close(server);
  await mongoose.disconnect();
  await mongo.stop();
});
test.beforeEach(async () => {
  for (const c of Object.values(mongoose.connection.collections)) await c.deleteMany({});
});

test('a new record becomes one unpublished post with its facts', async () => {
  assert.equal((await send(record())).result, 'CREATED');
  const post = await only();
  assert.equal(post.status, 'verified');
  assert.equal(post.publishedAt, undefined);
  assert.equal(post.kind, 'job');
  assert.equal(post.totalVacancies, 30);
  assert.equal(indiaDay(post.dates.applyEnd), '2099-05-06');
  assert.deepEqual([post.age.min, post.age.max, post.fees[0].amount], [21, 32, 'Rs. 100']);
  assert.equal(post.detailsPending, undefined);
});

test('the same delivery or the same version twice changes nothing', async () => {
  const id = randomUUID();
  const rec = record();
  assert.equal((await send(rec, { id, rev: 5 })).result, 'CREATED');
  assert.equal((await send(rec, { id, rev: 5 })).result, 'CREATED');
  const refetched = { ...rec, source: { ...rec.source, fetchedAt: '2099-01-02T00:00:00Z' } };
  assert.equal((await send(refetched, { id, rev: 5 })).result, 'CREATED');
  assert.equal((await send(rec)).result, 'DUPLICATE');
  assert.equal((await send(record({ salary: 'x' }), { id, rev: 5 })).status, 409);
  await only();
});

test('an update follows the service but never undoes an admin', async () => {
  await send(record());
  const { _id } = await only();
  await require('../../server/services/govJobs/pipeline').adminUpdatePost(String(_id), { totalVacancies: 31 });
  const next = record({ totalVacancies: 35, importantDates: { applicationEnd: date('2099-06-01'), examDate: date('2099-08-09') } });
  assert.equal((await send(next)).result, 'UPDATED');
  const post = await only();
  assert.equal(post.totalVacancies, 31);
  assert.equal(indiaDay(post.dates.exam), '2099-08-09');
  assert.equal(indiaDay(post.dates.applyEnd), '2099-06-01');
  assert.deepEqual(post.exceptions.map((e) => [e.field, e.proposed, e.open]), [['totalVacancies', 35, true]]);
});

test('a published post only changes when an admin accepts the difference', async () => {
  await send(record());
  const { _id } = await only();
  await require('../../server/services/govJobs/pipeline').adminAction(String(_id), 'publish');
  const next = record({ importantDates: { applicationEnd: date('2099-06-01'), examDate: date('2099-08-09') } });
  await send(next);
  await send({ ...next, title: 'Fixture Engineer Recruitment 2099 updated', fingerprint: hash('again') });
  let post = await only();
  assert.equal(post.status, 'published');
  assert.equal(indiaDay(post.dates.applyEnd), '2099-05-06');
  assert.equal(post.exceptions.length, 1);
  await require('../../server/services/govJobs/aggregate').resolveException(String(_id), String(post.exceptions[0]._id), 'accept');
  post = await only();
  assert.equal(indiaDay(post.dates.applyEnd), '2099-06-01');
});

test('late versions and bare headlines do not replace details', async () => {
  await send(record(), { rev: 1000 });
  assert.equal((await send(record({ totalVacancies: 5 }), { rev: 999 })).result, 'IGNORED');
  assert.equal((await send(record({ totalVacancies: 6, extraction: { level: 'LISTING' } }), { rev: 1001 })).result, 'IGNORED');
  assert.equal((await only()).totalVacancies, 30);
  revision = 2000;
});

test('conflicts and unofficial records wait for a person', async () => {
  const conflict = { field: 'totalVacancies', values: [{ raw: 'Stated total: 1275' }, { raw: 'Post-wise sum: 1170' }] };
  await send(record({ totalVacancies: 1275, verification: { status: 'NEEDS_REVIEW', evidenceAuthority: 'SECONDARY', warnings: [], conflicts: [conflict] } }));
  const post = await only();
  assert.equal(post.status, 'needs_review');
  assert.equal(post.totalVacancies, undefined);
  assert.match(post.problems[0], /1275 .*1170/);
  assert.equal(post.verification.level, 'source');
});

test('records without a document of their own stay separate', async () => {
  const links = { notificationPdf: null, applyOnline: null, other: [] };
  await send(record({ category: 'results', title: 'Final result of Fixture Ranger 2099', advertisementNumber: null, importantLinks: links }));
  await send(record({ category: 'results', title: 'Final result of Fixture Clerk 2098', advertisementNumber: null, importantLinks: links, id: `upsc_${'b'.repeat(24)}` }));
  assert.equal(await GovPost.countDocuments(), 2);
});

// ── Publishing without a person ──

const pipeline = require('../../server/services/govJobs/pipeline');
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
/** Dates the portal accepts: it refuses anything more than three years ahead. */
const current = (patch = {}) =>
  record({ importantDates: { applicationEnd: date(day(20)), examDate: date(day(90)) }, ...patch });
const withStatus = (status, patch = {}) => ({ ...record().verification, status, ...patch });

test('with auto-publish on, a complete official record goes live by itself', async () => {
  await pipeline.updateSettings({ autoPublish: true });
  await send(current());
  const post = await only();
  assert.equal(post.status, 'published');
  assert.ok(post.publishedAt);
  assert.equal(post.verification.level, 'official');
  assert.equal(post.links.notification, 'https://www.upsc.gov.in/uploads/2099/01/Advt-16.pdf');
  assert.equal(post.revisions.at(-1).by, 'data-extract');
  // Its Hindi article is written by the blog pipeline, which finds the post by itself.
  const queued = await require('../../server/services/govBlog/pipeline').scan({ settings: { autoGenerate: true, disabledCategories: [] } });
  assert.equal(queued.queued, 1);
});

test('anything incomplete, contradictory or unofficial waits for a person', async () => {
  await pipeline.updateSettings({ autoPublish: true });
  const conflict = { field: 'totalVacancies', values: [{ raw: '30' }, { raw: '40' }] };
  const cases = [
    { verification: withStatus('PARTIAL') },
    { verification: withStatus('NEEDS_REVIEW', { conflicts: [conflict] }) },
    { verification: withStatus('PENDING_VERIFICATION', { evidenceAuthority: 'SECONDARY' }) },
    { importantDates: { applicationEnd: null, examDate: null } },
  ];
  for (const patch of cases) {
    await GovPost.deleteMany({});
    await mongoose.connection.collection('GovExtracts').deleteMany({});
    await send(current(patch));
    const post = await only();
    assert.equal(post.status, 'needs_review', JSON.stringify(patch));
    assert.ok(post.problems.length);
  }
});

test('a record that becomes complete later is published then', async () => {
  await pipeline.updateSettings({ autoPublish: true });
  await send(current({ verification: withStatus('DISCOVERED'), extraction: { level: 'LISTING' }, importantDates: { applicationEnd: null }, vacancies: [], totalVacancies: null }));
  assert.equal((await only()).status, 'verified');
  await send(current());
  assert.equal((await only()).status, 'published');
});

test('an official result row is complete with its document, and waits without it', async () => {
  await pipeline.updateSettings({ autoPublish: true });
  const row = (result) => current({
    category: 'results', title: 'Final Result of the Fixture Engineer Examination', verification: withStatus('DISCOVERED'),
    extraction: { level: 'LISTING' }, importantDates: {}, vacancies: [], totalVacancies: null,
    importantLinks: { result, notificationPdf: null, applyOnline: null, other: [] },
  });
  await send(row(null));
  assert.equal((await only()).status, 'verified');
  await send(row('https://www.upsc.gov.in/uploads/2099/01/result.pdf'));
  assert.equal((await only()).status, 'published');
});

test('results with one headline but different documents stay apart, and a guessed year is no contradiction', async () => {
  await pipeline.updateSettings({ autoPublish: true });
  const row = (digit, file) => current({
    id: `upsc_${digit.repeat(24)}`, category: 'results', title: 'Provisional Result CBT-1 - 02.03.2026', recruitmentYear: 2025,
    verification: withStatus('DISCOVERED'), extraction: { level: 'LISTING' }, importantDates: {}, vacancies: [], totalVacancies: null,
    importantLinks: { result: `https://www.upsc.gov.in/uploads/${file}`, notificationPdf: null, applyOnline: null, other: [] },
  });
  await send(row('1', 'provisional-result-cbt-1-investigator.pdf'));
  await send(row('2', 'junior-geologist-provisional-result-cbt-1_compressed.pdf'));
  await send(row('3', 'provisional-result-cbt-1.pdf'));
  await send(row('2', 'junior-geologist-provisional-result-cbt-1_compressed.pdf'));
  const posts = await GovPost.find().sort({ _id: 1 }).lean();
  assert.deepEqual(posts.map((p) => p.title), [
    'Provisional Result CBT-1 - 02.03.2026',
    'Provisional Result CBT-1 - 02.03.2026 (junior geologist)',
    'Provisional Result CBT-1 - 02.03.2026 (333333)',
  ]);
  for (const p of posts) assert.deepEqual([p.status, p.year, p.exceptions.length], ['published', 2025, 0]);
});

test('a published post follows its official source, but not over an admin', async () => {
  await pipeline.updateSettings({ autoPublish: true });
  await send(current());
  const { _id } = await only();
  await pipeline.adminUpdatePost(String(_id), { salary: 'as the admin wrote it' });
  await send(current({ salary: 'Level 7', importantDates: { applicationEnd: date(day(30)), examDate: date(day(90)) } }));
  const post = await only();
  assert.equal(post.status, 'published');
  assert.equal(indiaDay(post.dates.applyEnd), day(30));
  assert.equal(post.salary, 'as the admin wrote it');
  assert.deepEqual(post.exceptions.map((e) => e.field), ['salary']);
});

test('what an admin took down stays down', async () => {
  await pipeline.updateSettings({ autoPublish: true });
  await send(current());
  const { _id } = await only();
  await pipeline.adminAction(String(_id), 'unpublish');
  await send(current({ salary: 'Level 7' }));
  assert.equal((await only()).status, 'verified');
});

test('a bare advertisement number gets a title from its facts', async () => {
  await pipeline.updateSettings({ autoPublish: true });
  const vacancies = [{ post: 'Clerk', total: 20 }, { post: 'Driver', total: 10 }];
  await send(current({ title: 'Advertisement No. 16 of Year 2099 dated 1.1.2099', vacancies }));
  const post = await only();
  assert.equal(post.title, 'Union Public Service Commission Recruitment 2099: Clerk, Driver (Advt. No. 16/2099)');
  assert.match(post.slug, /recruitment-2099-clerk-driver/);
});

test('accepting a date leaves the other dates as they were', async () => {
  await send(record());
  const { _id } = await only();
  await pipeline.adminAction(String(_id), 'publish');
  await send(record({ importantDates: { applicationEnd: date('2099-06-01'), examDate: date('2099-08-09') } }));
  const [exception] = (await only()).exceptions;
  await require('../../server/services/govJobs/aggregate').resolveException(String(_id), String(exception._id), 'accept');
  const { dates } = await only();
  assert.deepEqual([indiaDay(dates.applyEnd), indiaDay(dates.exam)], ['2099-06-01', '2099-08-09']);
});

// ── Asking before downloading ──

const known = (pages, signedPath) => post(`${PATH}/known`, { schemaVersion: 1, deliveryId: randomUUID(), pages }, signedPath);
const page = (digit, slug, category = 'latest_jobs') => ({ id: `sarkariresult-com_${digit.repeat(24)}`, url: `https://www.sarkariresult.com/2099/${slug}/`, category });
async function readByPortal(slug, { kind = 'job', status = 'extracted', ...patch } = {}) {
  const item = await GovPost.create({ slug, kind, title: `Fixture ${slug} 2099`, dedupeKey: slug, status: 'published', totalVacancies: 12, ...patch });
  await GovSourceDoc.create({ _id: `sarkariresult:${slug}`, sourceKey: 'sarkariresult', url: `https://sarkariresult.com/2099/${slug}`, status, postId: item._id });
  return item;
}

test('the lookup names only pages whose details the portal really has', async () => {
  await readByPortal('read');
  await readByPortal('waiting', { status: 'pending' });
  await readByPortal('headline', { titleOnly: true });
  await GovPost.create({ slug: 'n', kind: 'job', title: 'Fixture notice', dedupeKey: 'n', status: 'published', docHash: 'x', links: { notification: 'https://www.upsc.gov.in/uploads/a.pdf' } });
  await GovPost.create({ slug: 'm', kind: 'job', title: 'Fixture notice', dedupeKey: 'm', status: 'published', links: { notification: 'https://www.upsc.gov.in/uploads/b.pdf' } });
  await send(record());
  const before = await GovPost.find().sort({ _id: 1 }).lean();
  const answer = await known([
    page('1', 'read'),
    page('2', 'read', 'results'), // the same page, but its result is not known
    page('3', 'waiting'), page('4', 'headline'), page('5', 'never-seen'),
    { id: `upsc_${'6'.repeat(24)}`, url: 'https://www.upsc.gov.in/uploads/a.pdf', category: 'latest_jobs' },
    { id: `upsc_${'7'.repeat(24)}`, url: 'https://www.upsc.gov.in/uploads/b.pdf', category: 'latest_jobs' },
    { id: record().id, url: 'https://www.upsc.gov.in/elsewhere', category: 'latest_jobs' }, // delivered before
  ]);
  assert.deepEqual(answer.known, [page('1', 'read').id, `upsc_${'6'.repeat(24)}`, record().id]);
  assert.deepEqual(await GovPost.find().sort({ _id: 1 }).lean(), before);
});

test('the lookup needs the same key and signature, and refuses anything malformed', async () => {
  assert.equal((await known([page('1', 'a')], PATH)).status, 401);
  assert.equal((await fetch(`${base}${PATH}/known`, { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await known([{ ...page('1', 'a'), url: 'file:///etc/passwd' }])).status, 422);
  assert.equal((await known(Array.from({ length: 101 }, () => page('1', 'a')))).status, 422);
});

test('an unofficial copy of a page the portal has read makes no second post and changes nothing', async () => {
  const item = await readByPortal('read');
  const before = await GovPost.findById(item._id).lean();
  const { id, url } = page('1', 'read');
  const copy = (patch) => record({
    id, title: 'Another headline of it 2099', importantLinks: { notificationPdf: null, applyOnline: null, other: [] },
    source: { id: 'sarkariresult-com', hostname: 'www.sarkariresult.com', type: 'secondary', url: 'https://www.sarkariresult.com/', listingUrl: 'https://www.sarkariresult.com/', publishedAt: null },
    verification: { status: 'DISCOVERED', evidenceAuthority: 'SECONDARY', warnings: [], conflicts: [], evidence: [] },
    ...patch,
  });
  assert.equal((await send(copy(), { detailUrl: 'not a url' })).status, 422);
  assert.equal((await send(copy(), { detailUrl: url })).result, 'DUPLICATE');
  assert.deepEqual(await only(), before);
});
