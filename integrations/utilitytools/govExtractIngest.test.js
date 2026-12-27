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
async function send(rec, { id = randomUUID(), rev = (revision += 1) } = {}) {
  const body = JSON.stringify({ schemaVersion: 1, deliveryId: id, revision: rev, record: rec });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', SECRET).update(['v1', timestamp, id, 'POST', PATH, hash(body)].join('\n')).digest('hex');
  const res = await fetch(base + PATH, {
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
