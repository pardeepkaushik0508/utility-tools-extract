/**
 * Tells utilitytools-data-extract when to look at its sources: the scheduling signal.
 * Copy to server/services/govJobs/. The service decides itself what it may fetch: its request limit,
 * source permissions and spacing apply to every signal, and a repeated one starts nothing twice.
 */
const { mongoose } = require('../../db/connection');

const HOUR_MS = 60 * 60 * 1000;
const RETRY_MS = 15 * 60 * 1000;
const TIMEOUT_MS = 55 * 1000; // a sleeping instance takes 15 to 50 seconds to start
const AWAKE_MS = 10 * 60 * 1000; // hosts put an idle instance to sleep after a quarter of an hour

/** When the next signal is due. In the database, so that servers and restarts share it. */
const State =
  mongoose.models.GovExtractState ||
  mongoose.model('GovExtractState', new mongoose.Schema(
    { _id: String, nextAt: Date, lastAt: Date, sources: [String], error: String },
    { collection: 'GovExtractState', versionKey: false }
  ));

function config() {
  const base = process.env.DATA_EXTRACT_URL;
  const key = process.env.DATA_EXTRACT_SERVICE_KEY;
  if (!base || !key) return null;
  const { protocol, hostname, origin } = new URL(base);
  // The key must not travel unprotected.
  if (protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(hostname)) throw new Error('DATA_EXTRACT_URL must be an https:// address');
  return { origin, key, everyMs: Math.min(168, Math.max(1, Number(process.env.DATA_EXTRACT_SIGNAL_HOURS) || 6)) * HOUR_MS };
}

async function call({ origin, key }, path, body) {
  const res = await fetch(`${origin}/api/v1${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body && JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const answer = await res.json().catch(() => null);
  if (!res.ok || !answer?.success) throw Object.assign(new Error(`data-extract answered ${res.status} ${answer?.error?.code || ''}`.trim()), { status: 502, expose: true });
  return answer.data;
}

/** Signals the given source, or every source that is switched on there. Returns their ids. */
async function signal({ type = 'WEBHOOK', sourceId } = {}) {
  const to = config();
  if (!to) throw Object.assign(new Error('DATA_EXTRACT_URL and DATA_EXTRACT_SERVICE_KEY are not set'), { status: 409, expose: true });
  const ids = sourceId ? [sourceId] : (await call(to, '/sources')).filter((s) => s.enabled).map((s) => s.id);
  for (const id of ids) await call(to, '/signals', { type, sourceId: id });
  return ids;
}

/** Whoever moves `nextAt` forward does the work: true for one caller only. */
async function claim(id, now, everyMs) {
  await State.updateOne({ _id: id }, { $setOnInsert: { nextAt: now } }, { upsert: true }).catch((error) => {
    if (error?.code !== 11000) throw error; // another server created it at the same moment
  });
  return Boolean((await State.updateOne({ _id: id, nextAt: { $lte: now } }, { $set: { nextAt: new Date(now.getTime() + everyMs) } })).modifiedCount);
}

/** Called every minute by the portal's worker. */
async function signalWhenDue(now = new Date()) {
  const to = config();
  if (!to || !(await claim('signal', now, to.everyMs))) return null;
  try {
    const sources = await signal();
    await State.updateOne({ _id: 'signal' }, { $set: { lastAt: now, sources, error: null } });
    return sources;
  } catch (error) {
    await State.updateOne({ _id: 'signal' }, { $set: { nextAt: new Date(now.getTime() + RETRY_MS), error: String(error.message).slice(0, 300) } });
    throw error;
  }
}

/**
 * Called every minute by the portal's worker. An instance that its host has put to sleep runs no timers, so its queue
 * stands still until someone calls. This reads its status, and again when it says that its next work is due. It orders
 * nothing: the service keeps its own hours, limits and pauses.
 */
async function wakeWhenDue(now = new Date()) {
  const to = config();
  if (!to || !(await claim('wake', now, RETRY_MS))) return null;
  try {
    const { nextEligibleAt } = await call(to, '/sync/status');
    const wait = nextEligibleAt ? new Date(nextEligibleAt) - now : HOUR_MS;
    const nextAt = new Date(now.getTime() + Math.min(HOUR_MS, Math.max(AWAKE_MS, wait)));
    await State.updateOne({ _id: 'wake' }, { $set: { lastAt: now, nextAt, error: null } });
    return nextAt;
  } catch (error) {
    await State.updateOne({ _id: 'wake' }, { $set: { error: String(error.message).slice(0, 300) } });
    throw error;
  }
}

/** For the admin panel. Without its address and key the service is never called: `configured` says so. */
async function state() {
  const [last, wake] = await Promise.all(['signal', 'wake'].map((id) => State.findById(id).lean()));
  return { ...last, error: last?.error || wake?.error || null, wokenAt: wake?.lastAt || null, configured: Boolean(process.env.DATA_EXTRACT_URL && process.env.DATA_EXTRACT_SERVICE_KEY) };
}

module.exports = { signal, signalWhenDue, wakeWhenDue, state };
