// One of several processes competing for the same budget file: node budget-worker.ts <file>
import { Store } from '../../src/services/store.service.ts';

const store = new Store({
  STATE_FILE: process.argv[2]!,
  MAX_REQUESTS_PER_24_HOURS: 40,
  MAX_CONCURRENT_REQUESTS: 1,
  RESERVED_REQUESTS: 0,
  REQUEST_TIMEOUT_MS: 15000,
  CACHE_MAX_ENTRIES: 10,
});
let granted = 0;
for (;;) {
  const r = store.reserve(
    'upsc',
    '/x/',
    'INITIAL',
    { reason: 'FIRST_FETCH', key: 'x', since: Infinity },
    0,
  );
  if (r.state === 'EXHAUSTED') break;
  if (r.state === 'GRANTED') {
    granted++;
    store.finish(r.id, 'HTTP 200');
  } else await new Promise((resolve) => setTimeout(resolve, 2));
}
store.close();
process.stdout.write(String(granted));
