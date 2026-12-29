/** Copy to tests/api/ in UtilityTools. The extraction service is a local stand-in. */
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { scrubEnv, listen, close } = require('./helpers');

scrubEnv();
const { mongoose } = require('../../server/db/connection');
const signals = require('../../server/services/govJobs/extractSignals.cjs');

const KEY = 'service-key';
const HOUR = 3600000;
let mongo;
let server;
let received = [];
let broken = false;
let nextEligibleAt = null;
let looks = 0;

test.before(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json(), (req, res, next) => {
    if (broken) return res.status(503).json({ success: false, error: { code: 'STORAGE_UNAVAILABLE' } });
    return req.get('authorization') === `Bearer ${KEY}` ? next() : res.status(401).json({ success: false, error: { code: 'UNAUTHENTICATED' } });
  });
  app.get('/api/v1/sources', (_req, res) => res.json({ success: true, data: [{ id: 'gssc', enabled: true }, { id: 'upsc', enabled: false }] }));
  app.get('/api/v1/sync/status', (_req, res) => { looks += 1; res.json({ success: true, data: { nextEligibleAt } }); });
  app.post('/api/v1/signals', (req, res) => {
    received.push(req.body);
    res.json({ success: true, data: [] });
  });
  const listening = await listen(app);
  server = listening.server;
  process.env.DATA_EXTRACT_URL = listening.baseUrl;
});
test.after(async () => {
  scrubEnv();
  await close(server);
  await mongoose.disconnect();
  await mongo.stop();
});
test.beforeEach(async () => {
  received = [];
  broken = false;
  process.env.DATA_EXTRACT_SERVICE_KEY = KEY;
  await mongoose.connection.collection('GovExtractState').deleteMany({});
});

test('signals every enabled source once per interval, whichever server is first', async () => {
  const now = new Date();
  await Promise.all([1, 2, 3].map(() => signals.signalWhenDue(now)));
  assert.deepEqual(received, [{ type: 'WEBHOOK', sourceId: 'gssc' }]);
  await signals.signalWhenDue(new Date(now.getTime() + 5 * HOUR));
  assert.equal(received.length, 1);
  await signals.signalWhenDue(new Date(now.getTime() + 6 * HOUR));
  assert.equal(received.length, 2);
});

test('tries again a quarter of an hour after a failure and keeps the reason', async () => {
  const now = new Date();
  broken = true;
  await assert.rejects(signals.signalWhenDue(now), /503 STORAGE_UNAVAILABLE/);
  assert.match((await signals.state()).error, /503/);
  broken = false;
  assert.equal(await signals.signalWhenDue(new Date(now.getTime() + 60000)), null);
  assert.deepEqual(await signals.signalWhenDue(new Date(now.getTime() + 15 * 60000)), ['gssc']);
});

test('does nothing unless configured, and never sends the key without encryption', async () => {
  delete process.env.DATA_EXTRACT_SERVICE_KEY;
  assert.equal(await signals.signalWhenDue(), null);
  await assert.rejects(signals.signal(), /not set/);
  process.env.DATA_EXTRACT_SERVICE_KEY = KEY;
  const local = process.env.DATA_EXTRACT_URL;
  process.env.DATA_EXTRACT_URL = 'http://extract.example';
  await assert.rejects(signals.signal(), /https/);
  process.env.DATA_EXTRACT_URL = local;
  assert.deepEqual(received, []);
});

test('wakes the service when its next work is due, between ten minutes and an hour apart, and orders nothing', async () => {
  const now = new Date();
  const at = (minutes) => new Date(now.getTime() + minutes * 60000);
  const wake = async (when) => { const next = await signals.wakeWhenDue(when); return next && Math.round((next - when) / 60000); };
  looks = 0;
  nextEligibleAt = now.toISOString();
  assert.deepEqual((await Promise.all([1, 2, 3].map(() => wake(now)))).filter(Boolean), [10]);
  assert.equal(looks, 1);
  assert.equal(await wake(at(9)), null);
  nextEligibleAt = at(40).toISOString();
  assert.equal(await wake(at(10)), 30);
  nextEligibleAt = at(900).toISOString();
  assert.equal(await wake(at(40)), 60);
  nextEligibleAt = null;
  assert.equal(await wake(at(100)), 60);
  broken = true;
  await assert.rejects(wake(at(160)), /503/);
  assert.match((await signals.state()).error, /503/);
  broken = false;
  assert.equal(await wake(at(170)), null);
  assert.equal(await wake(at(175)), 60);
  assert.deepEqual(received, []);
  assert.equal((await signals.state()).configured, true);
  delete process.env.DATA_EXTRACT_SERVICE_KEY;
  assert.equal(await signals.wakeWhenDue(at(999)), null);
  assert.equal((await signals.state()).configured, false);
});
