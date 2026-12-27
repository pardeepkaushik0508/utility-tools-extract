/**
 * Tells utilitytools-data-extract when to look at its sources: the scheduling signal.
 * Copy to server/services/govJobs/. The service decides itself what it may fetch: its request limit,
 * source permissions and spacing apply to every signal, and a repeated one starts nothing twice.
 */
const { mongoose } = require('../../db/connection');

const HOUR_MS = 60 * 60 * 1000;
const RETRY_MS = 15 * 60 * 1000;
const TIMEOUT_MS = 30 * 1000;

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

/** Called every minute by the portal's worker. Whoever moves `nextAt` forward sends the signal. */
async function signalWhenDue(now = new Date()) {
  const to = config();
  if (!to) return null;
  await State.updateOne({ _id: 'signal' }, { $setOnInsert: { nextAt: now } }, { upsert: true }).catch((error) => {
    if (error?.code !== 11000) throw error; // another server created it at the same moment
  });
  const due = await State.updateOne({ _id: 'signal', nextAt: { $lte: now } }, { $set: { nextAt: new Date(now.getTime() + to.everyMs) } });
  if (!due.modifiedCount) return null;
  try {
    const sources = await signal();
    await State.updateOne({ _id: 'signal' }, { $set: { lastAt: now, sources, error: null } });
    return sources;
  } catch (error) {
    await State.updateOne({ _id: 'signal' }, { $set: { nextAt: new Date(now.getTime() + RETRY_MS), error: String(error.message).slice(0, 300) } });
    throw error;
  }
}

module.exports = { signal, signalWhenDue, state: () => State.findById('signal').lean() };
