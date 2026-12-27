// One of several processes competing for the same budget: node budget-worker.ts <database url> <source id>
import { Store } from '../../src/services/store.service.ts';

const store = new Store(
  {
    DATABASE_URL: process.argv[2]!,
    MAX_REQUESTS_PER_24_HOURS: 40,
    MAX_CONCURRENT_REQUESTS: 1,
    RESERVED_REQUESTS: 0,
    REQUEST_TIMEOUT_MS: 15000,
    CACHE_MAX_ENTRIES: 10,
  },
  { error: () => {} },
);
let granted = 0;
for (;;) {
  const r = await store.reserve(
    process.argv[3]!,
    '/x/',
    'INITIAL',
    { reason: 'FIRST_FETCH', key: 'x', since: Infinity },
    0,
  );
  if (r.state === 'EXHAUSTED') break;
  if (r.state === 'GRANTED') {
    granted++;
    await store.finish(r.id, 'HTTP 200');
  } else await new Promise((resolve) => setTimeout(resolve, 2));
}
await store.close();
process.stdout.write(String(granted));
