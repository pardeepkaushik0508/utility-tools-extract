/**
 * Checks a running server: npm run test:api [-- --live <sourceId>]
 * Uses BASE_URL (default http://localhost:PORT) and API_KEY. Without --live no source is contacted.
 */
const base = (process.env.BASE_URL || `http://localhost:${process.env.PORT || 10000}`).replace(
  /\/$/,
  '',
);
const key = process.env.API_KEY;
if (!key) {
  console.error('API_KEY is required.');
  process.exit(1);
}
const auth = { authorization: `Bearer ${key}` };
let failed = 0;

async function check(name: string, path: string, expected: number, init: RequestInit = {}) {
  try {
    // A sleeping free Render instance can take about a minute to answer.
    const res = await fetch(base + path, { ...init, signal: AbortSignal.timeout(90_000) });
    const body = (await res.json()) as { data?: unknown; error?: { code: string } };
    const ok = res.status === expected;
    if (!ok) failed++;
    console.log(
      `${ok ? 'PASS' : 'FAIL'}  ${name}: HTTP ${res.status}${body.error ? ` ${body.error.code}` : ''}`,
    );
    return ok ? body.data : undefined;
  } catch (err) {
    failed++;
    console.log(`FAIL  ${name}: ${(err as Error).message}`);
    return undefined;
  }
}
const post = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { ...auth, 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

await check('health is public', '/health', 200);
await check('database is reachable', '/ready', 200);
await check('missing credential refused', '/api/v1/status', 401);
await check('wrong credential refused', '/api/v1/status', 401, {
  headers: { authorization: `Bearer ${'x'.repeat(43)}` },
});
for (const path of [
  'status',
  'sources',
  'categories',
  'notifications',
  'statistics',
  'budget',
  'coverage',
  'queue',
  'sync/status',
  'verification/pending',
  'deliveries',
  'errors',
  'history',
]) {
  await check(path, `/api/v1/${path}`, 200, { headers: auth });
}
await check(
  'unknown field refused',
  '/api/v1/extract',
  400,
  post({ sourceId: 'upsc', category: 'results', url: 'https://example.com' }),
);
await check(
  'unknown source refused',
  '/api/v1/extract',
  404,
  post({ sourceId: 'no-such-source', category: 'results' }),
);

const live = process.argv.indexOf('--live');
if (live > 0) {
  const sourceId = process.argv[live + 1] ?? '';
  const result = await check(
    `live test of ${sourceId}`,
    `/api/v1/sources/${encodeURIComponent(sourceId)}/test`,
    200,
    post({}),
  );
  if (result) console.log(JSON.stringify(result, null, 2));
}
console.log(failed ? `${failed} check(s) failed.` : 'All checks passed.');
process.exitCode = failed ? 1 : 0;
