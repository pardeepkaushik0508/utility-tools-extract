/**
 * Runs ten simulated days of SarkariResult.com against the code of any checkout, without a network:
 *   node scripts/benchmark-discovery.ts <checkout> <database url>
 * The database must be empty. Every request is answered by a mock; nothing leaves this computer.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MockAgent } from 'undici';

const root = resolve(process.argv[2] ?? '.');
const from = <T>(file: string) => import(pathToFileURL(resolve(root, file)).href) as Promise<T>;
// The types of this checkout; both sides have these classes with the same constructors.
const { loadEnv } = await from<typeof import('../src/config/env.ts')>('src/config/env.ts');
const { AiService } = await from<typeof import('../src/services/ai.service.ts')>(
  'src/services/ai.service.ts',
);
const { createPool, migrate } = await from<typeof import('../src/services/database.ts')>(
  'src/services/database.ts',
);
const { ExtractionService } = await from<typeof import('../src/services/extraction.service.ts')>(
  'src/services/extraction.service.ts',
);
const { HttpService } = await from<typeof import('../src/services/http.service.ts')>(
  'src/services/http.service.ts',
);
const { Store } = await from<typeof import('../src/services/store.service.ts')>(
  'src/services/store.service.ts',
);
const { createLogger } = await from<typeof import('../src/utils/logger.ts')>('src/utils/logger.ts');

const HOUR = 3_600_000;
const DAYS = 10;
const ORIGIN = 'https://www.sarkariresult.com';
const SECTIONS = [
  ['result', 'Result'],
  ['admitcard', 'Admit Card'],
  ['latestjob', 'Latest Job'],
  ['answerkey', 'Answer Key'],
  ['syllabus', 'Syllabus'],
  ['admission', 'Admission'],
] as const;

// Like the real homepage: about 200 entries, some of which share an article.
const entries: { section: number; slug: string; title: string }[] = [];
const add = (n: number, section: number) =>
  entries.unshift({
    section,
    slug: `fixture-${n}`,
    title: `Fixture Board${n} Clerk ${SECTIONS[section]![1]} 2099`,
  });
let count = 0;
for (; count < 165; count++) add(count, count % 6);
for (let i = 0; i < 35; i++) add(i, (i + 1) % 6);

const list = (section: number) =>
  `<p>${SECTIONS[section]![1]}</p><ul class="sarkari-quick-list">${entries
    .filter((e) => e.section === section)
    .map((e) => `<li><a href="${ORIGIN}/2099/${e.slug}/">${e.title}</a></li>`)
    .join('')}</ul>`;
const detail = readFileSync(
  new URL('../tests/fixtures/sarkariresult-detail.html', import.meta.url),
  'utf8',
);
const requests = { homepage: 0, section: 0, detail: 0 };
const urls = new Map<string, number>();
const agent = new MockAgent();
agent.disableNetConnect();
agent
  .get(ORIGIN)
  .intercept({ path: () => true, method: 'GET' })
  .reply(({ path }) => {
    const section = SECTIONS.findIndex(([p]) => path === `/${p}/`);
    requests[path === '/' ? 'homepage' : section >= 0 ? 'section' : 'detail']++;
    urls.set(path, (urls.get(path) ?? 0) + 1);
    const body =
      path === '/'
        ? SECTIONS.map((_, i) => list(i)).join('')
        : section >= 0
          ? list(section)
          : detail;
    return {
      statusCode: 200,
      data: `<html><body>${body}</body></html>`,
      responseOptions: { headers: { 'content-type': 'text/html' } },
    };
  })
  .persist();

const env = loadEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DATABASE_URL: process.argv[3],
  API_KEY: 'benchmark-only-0123456789-abcdefghijklmnopqrstuv',
  ENABLE_SECONDARY_SOURCES: 'true',
  PERMISSION_CONFIRMED_SOURCES: 'sarkariresult-com',
  AI_EXTRACTION: 'false',
  OPERATING_HOURS: '0-24',
});
const log = createLogger(env);
const pool = createPool(env.DATABASE_URL, log);
let queries = 0;
const counted = <T extends { query: (sql: string, args?: unknown[]) => unknown }>(target: T): T =>
  new Proxy(target, {
    get(object, name) {
      const value: unknown = Reflect.get(object, name);
      if (typeof value !== 'function') return value;
      if (name === 'query') queries++;
      return value.bind(object) as unknown;
    },
  });
await migrate(pool);
const db = counted({
  query: (sql: string, args?: unknown[]) => pool.query(sql, args),
  connect: async () => counted(await pool.connect()),
  end: () => pool.end(),
});
const store = new Store(env, log, db);
const signal = new AbortController().signal;
const http = new HttpService(env, signal, store, agent);
const service = new ExtractionService(
  env,
  http,
  store,
  new AiService(env, store, log, signal),
  log,
);

const realNow = Date.now.bind(Date);
const start = Date.parse('2098-12-01T00:00:00+05:30');
let clock = start;
Date.now = () => clock;
let peakRss = 0;
let backlogGone: number | null = null;
const perDay: number[] = [];
const sent = () => requests.homepage + requests.section + requests.detail;
const news: number[] = [];
const waiting = new Map<string, number>();
const began = realNow();
for (let hour = 0; hour < DAYS * 24; hour += 2) {
  clock = start + hour * HOUR;
  if (hour && hour % 24 === 0) {
    // Every day four new recruitments, and one new stage of a known one.
    for (let i = 0; i < 4; i++, count++) {
      add(count, i % 3);
      waiting.set(`/2099/fixture-${count}/`, clock);
    }
    add(40 + hour / 24, (40 + hour / 24 + 2) % 6);
  }
  while (await service.runNextJob()) {
    clock += 1; // Time passes, so that a saved copy is newer than the job that asked for it.
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
  }
  for (const [path, since] of waiting) {
    if (!urls.has(path)) continue;
    news.push((clock - since) / HOUR);
    waiting.delete(path);
  }
  if (backlogGone === null && !(await store.jobs()).some((j) => j.kind === 'DETAIL'))
    backlogGone = hour;
  if (hour % 24 === 22) perDay.push(sent() - perDay.reduce((a, b) => a + b, 0));
}
const seconds = (realNow() - began) / 1000;
const { byCategory, total } = (await service.statistics()).notifications;
const details = Object.values(byCategory).reduce((n, c) => n + c.withDetails, 0);
const all = sent();
process.stdout.write(
  `${JSON.stringify({
    database: env.DATABASE_URL.split(':')[0],
    simulatedDays: DAYS,
    requests: { ...requests, total: all },
    requestsPerDay: perDay,
    articlesFetchedMoreThanOnce: [...urls].filter(([p, n]) => p.startsWith('/2099/') && n > 1)
      .length,
    recordsStored: total,
    recordsWithDetails: details,
    requestsPerDetailedRecord: Number((all / details).toFixed(2)),
    hoursUntilBacklogGone: backlogGone,
    newRecruitments: {
      read: news.length,
      unread: waiting.size,
      averageHoursToRead: news.length
        ? Math.round(news.reduce((a, b) => a + b, 0) / news.length)
        : null,
    },
    duplicateRequestsPrevented: await store.counter('duplicateRequestsPrevented'),
    databaseQueries: queries,
    processingSeconds: Number(seconds.toFixed(1)),
    peakRssMb: Math.round(peakRss / 1048576),
  })}\n`,
);
await store.close();
