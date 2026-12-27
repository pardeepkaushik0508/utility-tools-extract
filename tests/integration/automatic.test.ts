import { afterEach, describe, expect, it, vi } from 'vitest';
import { body, fixture, HTML, newDatabase, setup } from '../helpers.ts';

const GSSC = 'https://gssc.goa.gov.in';
const PAGES: Record<string, string> = {
  '/': 'gssc-home.html',
  '/recruitment/candidates/advertisements/': 'gssc-advertisements.html',
  '/recruitment/candidates/results/': 'gssc-results.html',
  '/recruitment/candidates/selection-list/': 'gssc-selection-list.html',
  '/recruitment/candidates/syllabus/': 'gssc-advertisements.html',
};
const HOUR = 3600_000;
const NOON = Date.parse('2098-12-25T12:00:00+05:30');
const at = (ms: number) => vi.useFakeTimers({ now: ms, toFake: ['Date'] });

const open: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of open.splice(0)) await close();
});

/** Only the Goa source, whose pages can be fetched any number of times. */
function start(env: Record<string, string> = {}, DATABASE_URL = newDatabase()) {
  const t = setup({
    DATABASE_URL,
    PERMISSION_CONFIRMED_SOURCES: '',
    DISABLED_SOURCES: '',
    AUTO_REFRESH: 'true',
    AI_EXTRACTION: 'false',
    ...env,
  });
  for (const [path, file] of Object.entries(PAGES))
    t.agent.get(GSSC).intercept({ path, method: 'GET' }).reply(200, fixture(file), HTML).persist();
  open.push(() => t.store.close());
  const requests = async () => (await t.store.recentRequests()).map((r) => r.path);
  return { ...t, requests };
}

describe('automatic scheduling', () => {
  it('finds the notices of every category on a page with one request, without any signal', async () => {
    at(NOON);
    const t = start();
    await t.drain();
    expect((await t.requests()).sort()).toEqual(Object.keys(PAGES).sort());
    const { data } = body(await t.get('/api/v1/notifications?limit=100'));
    expect([...new Set(data.map((r: any) => r.category))].sort()).toEqual([
      'corrections',
      'document_verification',
      'exam_dates',
      'job_updates',
      'latest_jobs',
      'merit_lists',
      'notifications',
      'recruitment',
      'results',
      'syllabus',
    ]);
    const reasons = (await t.store.recentRequests()).map((r) => r.reason);
    expect(new Set(reasons)).toEqual(new Set(['SCHEDULED_REFRESH']));
  });

  it('repeats a refresh after the interval only, also after a restart', async () => {
    at(NOON);
    const DATABASE_URL = newDatabase();
    const first = start({}, DATABASE_URL);
    await first.drain();
    expect(await first.service.nextWorkAt()).toBe(NOON + 6 * HOUR);

    at(NOON + 5 * HOUR);
    const second = start({}, DATABASE_URL);
    expect(await second.drain()).toBe(0);
    at(NOON + 6 * HOUR);
    await second.drain();
    expect(await second.requests()).toHaveLength(10);
    await second.drain();
    expect(await second.requests()).toHaveLength(10);
  });

  it('two processes sharing the database do not refresh the same page twice', async () => {
    at(NOON);
    const DATABASE_URL = newDatabase();
    const [a, b] = [start({}, DATABASE_URL), start({}, DATABASE_URL)];
    await a.store.ping();
    await Promise.all([a.drain(), b.drain()]);
    await a.drain();
    expect(await a.requests()).toHaveLength(5);
  });

  it('turns repeated and overlapping signals into one request per page', async () => {
    const t = start({ AUTO_REFRESH: 'false' });
    for (let i = 0; i < 3; i++)
      expect(
        (await t.post('/api/v1/signals', { type: 'WEBHOOK', sourceId: 'gssc' })).status,
      ).toBeLessThan(300);
    await t.drain();
    expect(await t.requests()).toHaveLength(5);
  });

  it('contacts no source outside operating hours and says when it will', async () => {
    const oneAm = Date.parse('2098-12-25T01:00:00+05:30');
    at(oneAm);
    const t = start({ OPERATING_HOURS: '4-23' });
    await t.post('/api/v1/signals', { type: 'WEBHOOK', sourceId: 'gssc' });
    expect(await t.drain()).toBe(0);
    expect(await t.service.nextWorkAt()).toBe(oneAm + 3 * HOUR);
    at(oneAm + 3 * HOUR);
    expect(await t.drain()).toBeGreaterThan(0);

    at(Date.parse('2098-12-25T23:30:00+05:30'));
    await t.post('/api/v1/signals', { type: 'WEBHOOK', sourceId: 'gssc' });
    expect(await t.drain()).toBe(0);
    expect(await t.service.nextWorkAt()).toBe(Date.parse('2098-12-26T04:00:00+05:30'));
  });

  it('contacts nothing that needs a permission nobody confirmed', async () => {
    at(NOON);
    const t = start({ DISABLED_SOURCES: 'gssc' });
    expect(await t.drain()).toBe(0);
    expect(await t.requests()).toEqual([]);
    expect(await t.service.nextWorkAt()).toBeNull();
  });

  it('leaves at least half of the budget to details, however many listings there are', async () => {
    at(NOON);
    const t = start({ MAX_REQUESTS_PER_24_HOURS: '8', RESERVED_REQUESTS: '0' });
    await t.drain();
    // Five pages at four listing requests a day.
    expect(await t.service.nextWorkAt()).toBe(NOON + 30 * HOUR);
  });

  it('spends no request on the document of an old notice', async () => {
    const documents = async (now: number) => {
      at(now);
      const t = start({ PDF_EXTRACTION: 'true', AUTO_REFRESH: 'false' });
      await t.post('/api/v1/signals', {
        type: 'WEBHOOK',
        sourceId: 'gssc',
        categories: ['latest_jobs'],
      });
      await t.service.runNextJob();
      const ids = (await t.store.jobs()).filter((j) => j.kind === 'PDF').map((j) => j.recordId!);
      return [...(await t.store.recordsById(ids)).values()].map((r) => r.record.source.publishedAt);
    };
    expect((await documents(NOON)).filter(Boolean)).toHaveLength(2);
    // Entries without a publication date are read once: how old they are, nobody knows.
    const later = await documents(NOON + 300 * 24 * HOUR);
    expect(later).toEqual([null, null]);
  });
});

describe('daily budget in India', () => {
  it('reports the calendar day in Asia/Kolkata, which can never exceed the maximum', async () => {
    const urgent = { reason: 'ADMIN_SYNC', key: 'x', since: Infinity } as const;
    const evening = Date.parse('2098-12-25T23:30:00+05:30');
    at(evening);
    const t = start();
    const spend = async (n: number) => {
      for (let i = 0; i < n; i++) {
        const r = await t.store.reserve('gssc', '/', 'INITIAL', urgent, 0);
        if (r.state === 'GRANTED') await t.store.finish(r.id, 'HTTP 200');
        else return r.state;
      }
      return 'OK';
    };
    expect(await spend(30)).toBe('OK');
    at(evening + HOUR); // 00:30 on the next day
    expect(await spend(11)).toBe('EXHAUSTED');
    expect((await t.service.budget()).sources.gssc).toMatchObject({
      used: 40,
      indiaDay: { date: '2098-12-26', consumed: 10, maximum: 40 },
    });
    at(evening + 24 * HOUR); // The first 30 are a day old; the 10 still count.
    expect(await spend(31)).toBe('EXHAUSTED');
    expect((await t.service.budget()).sources.gssc!.indiaDay).toMatchObject({
      date: '2098-12-26',
      consumed: 40,
    });
  });
});

describe('settings', () => {
  it.each([
    ['OPERATING_HOURS', '23-4'],
    ['OPERATING_HOURS', '4-25'],
    ['REFRESH_INTERVAL_HOURS', '0'],
    ['DISABLED_SOURCES', 'gsc'],
    ['AI_PROVIDER_ORDER', 'groq,openai'],
  ])('refuses %s=%s', (name, value) => {
    expect(() => setup({ [name]: value })).toThrow(name);
  });
});
