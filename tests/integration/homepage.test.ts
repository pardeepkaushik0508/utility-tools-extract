import { afterEach, describe, expect, it, vi } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import { PARSER_VERSION } from '../../src/config/constants.ts';
import { DAY_MS, type NewJob } from '../../src/services/store.service.ts';
import { createPool } from '../../src/services/database.ts';
import { DeliveryService } from '../../src/services/delivery.service.ts';
import { body, fixture, HTML, newDatabase, newKey, setup } from '../helpers.ts';

const ORIGIN = 'https://www.sarkariresult.com';
const HEADINGS = {
  results: 'Result',
  admit_cards: 'Admit Card',
  latest_jobs: 'Latest Job',
  answer_keys: 'Answer Key',
  syllabus: 'Syllabus',
  admissions: 'Admission',
};
type Section = keyof typeof HEADINGS;
type Entries = Partial<Record<Section, [slug: string, title: string][]>>;
const HOUR = 3_600_000;

/** The markup of the real homepage, with adverts and a clock that change on every request. */
const home = (entries: Entries, noise = '') =>
  `<html><body><header>${noise}</header><div class="ad">${noise}</div>${Object.entries(HEADINGS)
    .map(
      ([id, heading]) =>
        `<div><p>${heading}</p><ul class="sarkari-quick-list">${(entries[id as Section] ?? [])
          .map(
            ([slug, title]) =>
              `<li><a href="${ORIGIN}/2099/${slug}/${noise && `?utm=${noise}`}">${title}</a></li>`,
          )
          .join('')}</ul></div>`,
    )
    .join('')}</body></html>`;
const many = (n: number, from = 0): Entries => {
  const entries: Entries = {};
  const sections = Object.keys(HEADINGS) as Section[];
  for (let i = from; i < from + n; i++) {
    const section = sections[i % sections.length]!;
    (entries[section] ??= []).push([
      `fixture-${i}`,
      `Fixture Board${i} Clerk ${HEADINGS[section]} 2099`,
    ]);
  }
  return entries;
};
const merge = (a: Entries, b: Entries): Entries =>
  Object.fromEntries(
    Object.keys(HEADINGS).map((k) => [k, [...(b[k as Section] ?? []), ...(a[k as Section] ?? [])]]),
  );

const open: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of open.splice(0)) await close().catch(() => {});
});
const at = (ms: number) => vi.useFakeTimers({ now: ms, toFake: ['Date'] });
const T0 = Date.parse('2098-12-25T08:00:00+05:30');

/** Requests the site received, by path; `site` answers them and can be changed between runs. */
function start(env: Record<string, string> = {}, DATABASE_URL = newDatabase(), ai?: Anthropic) {
  const t = setup(
    {
      DATABASE_URL,
      ENABLE_OFFICIAL_SOURCES: 'false',
      ENABLE_SECONDARY_SOURCES: 'true',
      PERMISSION_CONFIRMED_SOURCES: 'sarkariresult-com',
      AI_EXTRACTION: 'false',
      ...env,
    },
    ai,
  );
  const received: string[] = [];
  const site = { status: 200, home: '', detail: fixture('sarkariresult-detail.html') };
  t.agent
    .get(ORIGIN)
    .intercept({ path: () => true, method: 'GET' })
    .reply(({ path }) => {
      received.push(path);
      return {
        statusCode: site.status,
        data: path === '/' ? site.home : site.detail,
        responseOptions: HTML,
      };
    })
    .persist();
  open.push(() => t.store.close());
  const discover = async () => {
    await t.store.enqueue({
      kind: 'LISTING',
      sourceId: 'sarkariresult-com',
      category: 'results',
      recordId: null,
      reason: 'ADMIN_SYNC',
      priority: 1,
    });
    received.length = 0;
    await t.drain();
    return [...received];
  };
  const stats = async () => body(await t.get('/api/v1/statistics')).data;
  return { ...t, site, received, discover, stats };
}
type Service = ReturnType<typeof start>;

/** Stores these listings with details, without spending requests: their pages are already saved. */
async function seed(t: Service, entries: Entries) {
  await savePages(t, entries);
  t.site.home = home(entries);
  await t.discover();
  const db = createPool(t.env.DATABASE_URL, { error: () => {} });
  await db.query('DELETE FROM requests');
  await db.end();
}
async function savePages(t: Service, entries: Entries) {
  await t.store.ping();
  await t.store.batch(async () => {
    for (const [slug] of Object.values(entries).flat()) {
      const url = `${ORIGIN}/2099/${slug}/`;
      await t.store.savePage(`detail|${url}`, url, {
        body: t.site.detail,
        fetchedAt: Date.now(),
        etag: null,
        lastModified: null,
      });
    }
  });
}

describe('external requests of one discovery', () => {
  it('A: 200 unchanged listings cost one request, whatever adverts and clocks show', async () => {
    at(T0);
    const t = start();
    await seed(t, many(200));
    at(T0 + 6 * HOUR);
    t.site.home = home(many(200), 'clock-1234');
    expect(await t.discover()).toEqual(['/']);
    const { discovery, externalRequests } = await t.stats();
    expect(discovery).toEqual({ CACHED_DETAIL_AVAILABLE: 200, UNCHANGED_RECORD: 200 });
    expect(externalRequests).toMatchObject({ total: 1, homepage: 1, category: 0, detail: 0 });
  });

  it('B: five new listings among 200 cost six requests', async () => {
    at(T0);
    const t = start();
    await seed(t, many(195));
    at(T0 + 6 * HOUR);
    t.site.home = home(many(200));
    const paths = await t.discover();
    expect(paths).toHaveLength(6);
    expect(paths.slice(1).sort()).toEqual(
      [195, 196, 197, 198, 199].map((i) => `/2099/fixture-${i}/`),
    );
    expect((await t.stats()).discovery).toMatchObject({ NEW_RECORD: 5, UNCHANGED_RECORD: 195 });
  });

  it('C: one page listed in five categories is requested once and serves five records', async () => {
    const t = start();
    const entry: [string, string][] = [['fixture-clerk', 'Fixture Clerk 2099']];
    t.site.home = home({
      results: entry,
      admit_cards: entry,
      latest_jobs: entry,
      answer_keys: entry,
      syllabus: entry,
    });
    expect(await t.discover()).toEqual(['/', '/2099/fixture-clerk/']);
    const { data } = body(await t.get('/api/v1/notifications?limit=100'));
    expect(data).toHaveLength(5);
    expect(new Set(data.map((r: any) => r.category)).size).toBe(5);
    expect(data.every((r: any) => r.extraction.level === 'DETAIL')).toBe(true);
    expect((await t.stats()).duplicateRequestsPrevented).toBe(4);
  });

  it('D: new listings whose pages are saved cost no request of their own', async () => {
    const t = start();
    await savePages(t, many(5));
    t.site.home = home(many(5));
    expect(await t.discover()).toEqual(['/']);
    const { discovery, notifications } = await t.stats();
    expect(discovery).toEqual({ CACHED_DETAIL_AVAILABLE: 5 });
    expect(
      Object.values(notifications.byCategory as Record<string, any>).reduce(
        (n, c) => n + c.withDetails,
        0,
      ),
    ).toBe(5);
  });

  it('E: a failing AI provider causes no request to the source', async () => {
    const parse = vi.fn().mockRejectedValue(new Error('provider down'));
    const ai = { beta: { messages: { parse } } } as unknown as Anthropic;
    const t = start({ AI_EXTRACTION: 'true' }, newDatabase(), ai);
    t.site.home = home(many(1));
    expect(await t.discover()).toHaveLength(2);
    expect(parse).toHaveBeenCalled();
    expect((await t.store.jobs()).map((j) => j.kind)).toEqual(['AI']);
    t.received.length = 0;
    await t.store.releaseSource('sarkariresult-com');
    await t.drain();
    expect(t.received).toEqual([]);
  });

  it('F: a restarted container finishes the queue without repeating a request', async () => {
    at(T0);
    const DATABASE_URL = newDatabase();
    const first = start({}, DATABASE_URL);
    first.site.home = home(many(4));
    await first.store.enqueue({
      kind: 'LISTING',
      sourceId: 'sarkariresult-com',
      category: 'results',
      recordId: null,
      reason: 'ADMIN_SYNC',
      priority: 1,
    });
    await first.service.runNextJob(); // The homepage
    await first.service.runNextJob(); // One of four details
    // The process dies after a page was saved, but before its record was.
    const lost = (await first.store.claim(10 * 60_000, false))!;
    const { rows } = await query(DATABASE_URL, 'SELECT detail_url FROM records WHERE id = $1', [
      lost.recordId,
    ]);
    const url = (rows[0] as { detail_url: string }).detail_url;
    const page = { body: first.site.detail, fetchedAt: Date.now(), etag: null, lastModified: null };
    await first.store.savePage(`detail|${url}`, url, page);
    await first.store.close();

    at(T0 + 11 * 60_000);
    const second = start({}, DATABASE_URL);
    await second.drain();
    expect(second.received).toHaveLength(2);
    expect(new Set([...first.received, ...second.received, new URL(url).pathname]).size).toBe(5);
    expect(await second.store.jobs()).toEqual([]);
  });

  it('G: after HTTP 403 the source is left alone and nothing is lost', async () => {
    at(T0);
    const t = start();
    await seed(t, many(3));
    t.site.status = 403;
    at(T0 + 6 * HOUR);
    expect(await t.discover()).toEqual(['/']);
    at(T0 + 40 * HOUR);
    expect(await t.discover()).toEqual([]);
    const { sourceHealth, storedRecords } = await t.stats();
    expect(sourceHealth['sarkariresult-com'].status).toBe('ACCESS_DENIED');
    expect(storedRecords).toBe(3);
  });

  it('H: the limit stops requests and keeps the rest of the queue for later', async () => {
    at(T0);
    const t = start();
    t.site.home = home(many(60));
    expect(await t.discover()).toHaveLength(38); // Two are kept for urgent work.
    expect(await t.store.jobs()).toHaveLength(60 - 37);
    const urgent = { reason: 'ADMIN_SYNC', key: 'x', since: Infinity } as const;
    for (const state of ['GRANTED', 'GRANTED', 'EXHAUSTED']) {
      const r = await t.store.reserve('sarkariresult-com', '/', 'INITIAL', urgent, 0);
      expect(r.state).toBe(state);
      if (r.state === 'GRANTED') await t.store.finish(r.id, 'HTTP 200');
    }
    expect(await t.discover()).toEqual([]);
    at(T0 + DAY_MS);
    t.received.length = 0;
    await t.drain();
    expect(t.received.length).toBeGreaterThan(20);
  });
});

const query = async (url: string, sql: string, args: unknown[] = []) => {
  const db = createPool(url, { error: () => {} });
  try {
    return await db.query(sql, args);
  } finally {
    await db.end();
  }
};
const record = async (t: Service, category: string) =>
  body(await t.get(`/api/v1/notifications?category=${category}`)).data[0];

describe('changes', () => {
  it('reads a page again when a known recruitment reaches a new stage, for all its records', async () => {
    at(T0);
    const t = start();
    const job: Entries = { latest_jobs: [['clerk', 'Fixture Clerk Online Form 2099']] };
    t.site.home = home(job);
    await t.discover();
    at(T0 + 6 * HOUR);
    t.site.home = home(merge(job, { admit_cards: [['clerk', 'Fixture Clerk Admit Card 2099']] }));
    t.site.detail = t.site.detail.replace('09/09/2099', '10/09/2099');
    expect(await t.discover()).toEqual(['/', '/2099/clerk/']);
    expect((await t.stats()).discovery).toMatchObject({ NEW_RECRUITMENT_STAGE: 1 });
    expect((await t.store.recentRequests())[0]).toMatchObject({
      reason: 'NEW_STAGE',
      pageType: 'DETAIL',
    });
    for (const category of ['latest_jobs', 'admit_cards'])
      expect((await record(t, category)).importantDates.examDate.date).toBe('2099-09-10');
  });

  it('keeps the details of a changed entry until its page was read again', async () => {
    at(T0);
    const t = start();
    t.site.home = home({ latest_jobs: [['clerk', 'Fixture Clerk Online Form 2099']] });
    await t.discover();
    at(T0 + 6 * HOUR);
    t.site.home = home({ latest_jobs: [['clerk', 'Fixture Clerk Date Extended 2099']] });
    await t.store.enqueue({
      kind: 'LISTING',
      sourceId: 'sarkariresult-com',
      category: 'results',
      recordId: null,
      reason: 'ADMIN_SYNC',
      priority: 1,
    });
    await t.service.runNextJob();
    expect(await record(t, 'latest_jobs')).toMatchObject({
      totalVacancies: 1170,
      extraction: { level: 'DETAIL' },
    });
    await t.drain();
    expect(await record(t, 'latest_jobs')).toMatchObject({
      title: 'Fixture Clerk Date Extended 2099',
      totalVacancies: 1170,
    });
    expect(t.received).toHaveLength(4);
  });

  it('does not fetch what another source has completely, but keeps the entry', async () => {
    const t = start({
      PERMISSION_CONFIRMED_SOURCES: 'sarkariresult-com,sarkariresult-com-cm',
    });
    const OTHER = 'https://sarkariresult.com.cm';
    const jobs = `<ul class="wp-block-latest-posts"><li><a href="${OTHER}/clerk/">Fixture Clerk Online Form 2099</a></li></ul>`;
    t.mock('/latest-jobs/', 200, jobs, HTML, OTHER);
    t.mock(
      '/clerk/',
      200,
      fixture('secondary-detail.html')
        .replace(
          '</table>\n<script>',
          '<tr><td>Download Notification</td><td><a href="https://fixture.gov.in/n.pdf">x</a></td></tr></table>\n<script>',
        )
        .replace('<div><h5>Total Post</h5><div>1275 Posts</div></div>', '')
        .replace('<td>100</td><td>20</td>', '<td>100</td><td>30</td>'),
      HTML,
      OTHER,
    );
    const request = { sourceId: 'sarkariresult-com-cm', category: 'latest_jobs' };
    const res = body(await t.post('/api/v1/extract', { ...request, includeDetails: true }));
    expect(res.data[0].extraction.level).toBe('DETAIL');
    t.site.home = home({ latest_jobs: [['clerk', 'Fixture Clerk Recruitment 2099 Apply Online']] });
    expect(await t.discover()).toEqual(['/']);
    expect((await t.stats()).discovery).toMatchObject({ CROSS_SOURCE_DUPLICATE: 1 });
    expect((await t.stats()).storedRecords).toBe(2);
  });

  it('news of every main section goes before all that was there at the first look', async () => {
    at(T0);
    const t = start({ MAX_REQUESTS_PER_24_HOURS: '12', RESERVED_REQUESTS: '0' });
    t.site.home = home(many(30));
    await t.discover();
    // Ten days of waiting must not lift the backlog above news either.
    at(T0 + 10 * DAY_MS);
    t.site.home = home(merge(many(30), many(4, 100)));
    const news = [100, 101, 102, 103].map((n) => `/2099/fixture-${n}/`);
    const paths = await t.discover();
    expect(paths.slice(1, 5).sort()).toEqual(news);
    expect(paths).toHaveLength(12);
  });

  it('downloads nothing that UtilityTools has read, and asks about the whole queue at once', async () => {
    const t = start();
    const asked: string[][] = [];
    t.service.askReceiver = (pages) => {
      asked.push(pages.map((p) => p.url));
      return Promise.resolve(
        new Set(pages.filter((p) => !p.url.includes('fixture-3')).map((p) => p.id)),
      );
    };
    t.site.home = home(many(30));
    const paths = await t.discover();
    expect(paths).toEqual(['/', '/2099/fixture-3/']);
    expect(asked[0]).toHaveLength(30);
    expect((await t.stats()).detailsHeldByUtilityTools).toBe(29);
    expect(await t.store.jobs()).toEqual([]);
    // The entries themselves are kept.
    expect((await t.stats()).notifications.total).toBe(30);
  });

  it('while UtilityTools does not answer, the backlog waits and news does not', async () => {
    at(T0);
    const t = start();
    t.service.askReceiver = () => Promise.resolve(null);
    t.site.home = home(many(5));
    expect(await t.discover()).toEqual(['/']);
    expect(await t.store.jobs()).toHaveLength(5);
    at(T0 + 30 * 60_000);
    t.site.home = home(merge(many(5), many(1, 100)));
    expect(await t.discover()).toEqual(['/', '/2099/fixture-100/']);
    // Once it answers, the backlog goes on.
    t.service.askReceiver = () => Promise.resolve(new Set());
    at(T0 + 2 * HOUR);
    t.received.length = 0;
    await t.drain();
    expect(t.received).toHaveLength(5);
  });

  it('spends nothing on notices of past years unless asked to', async () => {
    const old: Entries = { syllabus: [['old', 'Fixture Moharir 2020 Syllabus']] };
    for (const [HISTORICAL_DISCOVERY, requests] of [
      ['false', 1],
      ['true', 2],
    ] as const) {
      const t = start({ HISTORICAL_DISCOVERY });
      t.site.home = home(old);
      expect(await t.discover()).toHaveLength(requests);
      expect((await t.stats()).storedRecords).toBe(1);
    }
  });
});

describe('failures after a download', () => {
  it('an unreadable page is kept, and not requested again while it is', async () => {
    at(T0);
    const t = start();
    t.site.detail = '<article><p>new layout</p></article>';
    t.site.home = home(many(1));
    expect(await t.discover()).toHaveLength(2);
    const saved = await query(
      t.env.DATABASE_URL,
      'SELECT status, parser_version FROM pages ORDER BY status',
    );
    expect(saved.rows).toEqual([
      { status: 'PARSED', parser_version: PARSER_VERSION },
      { status: 'PARSER_FAILED', parser_version: PARSER_VERSION },
    ]);
    t.received.length = 0;
    await t.store.releaseSource('sarkariresult-com');
    await t.drain();
    expect(t.received).toEqual([]);

    // A later version can read it.
    const { gzipSync } = await import('node:zlib');
    await query(t.env.DATABASE_URL, "UPDATE pages SET body = $1 WHERE status = 'PARSER_FAILED'", [
      gzipSync(fixture('sarkariresult-detail.html')),
    ]);
    await t.store.releaseSource('sarkariresult-com');
    await t.drain();
    expect(t.received).toEqual([]);
    expect(await t.store.jobs()).toEqual([]);
    expect((await record(t, 'results')).extraction.level).toBe('DETAIL');
  });

  it('a homepage nobody can read leaves the last good copy in place', async () => {
    at(T0);
    const t = start();
    await seed(t, many(3));
    at(T0 + 6 * HOUR);
    t.site.home = '<html><body><p>maintenance</p></body></html>';
    expect(await t.discover()).toEqual(['/']);
    expect((await t.store.page(`${ORIGIN}/`))!.body).toContain('fixture-0');
    expect((await t.stats()).storedRecords).toBe(3);
  });

  it('an answer the database could not take is saved later, not requested again', async () => {
    const t = start();
    t.site.home = home(many(1));
    const save = vi
      .spyOn(t.store, 'savePage')
      .mockRejectedValueOnce(Object.assign(new Error('gone'), { code: '08006' }));
    expect(await t.discover()).toEqual(['/']);
    save.mockRestore();
    t.received.length = 0;
    await t.store.releaseSource('sarkariresult-com');
    await t.drain();
    expect(t.received).toEqual(['/2099/fixture-0/']);
  });
});

describe('completing what is incomplete', () => {
  it('a headline that left the homepage is still read, also after a restart, within the limit', async () => {
    at(T0);
    const url = newDatabase();
    const first = start({}, url);
    first.site.home = home(many(45));
    expect(await first.discover()).toHaveLength(38); // The homepage and 37 pages.
    // The next day the site shows other entries, and some of the queue was lost on the way.
    at(T0 + 25 * HOUR);
    const second = start({}, url);
    const waiting = (await second.store.jobs()).filter((j) => j.kind === 'DETAIL');
    expect(waiting).toHaveLength(8);
    await second.store.complete(...waiting.slice(0, 3).map((j) => j.key));
    second.site.home = home(many(5, 100));
    const paths = await second.discover();
    expect(paths).toHaveLength(1 + 5 + 8);
    expect(new Set([...first.received, ...paths]).size).toBe(38 + 13); // No page twice.
    // News first.
    expect(paths.slice(1, 6).every((p) => /fixture-10\d/.test(p))).toBe(true);
    const { data } = body(await second.get('/api/v1/notifications?limit=100'));
    expect(data).toHaveLength(50);
    expect(data.every((r: any) => r.extraction.level === 'DETAIL')).toBe(true);
    expect((await second.stats()).requestBudget.sources['sarkariresult-com'].used).toBe(14);
  });

  it('a newer parser reads the saved pages of doubtful records again, once and without a request', async () => {
    at(T0);
    const t = start();
    t.site.detail = fixture('sarkariresult-detail.html').replace('1,170 Post', '1,171 Post');
    t.site.home = home(many(2));
    await t.discover();
    const before = await record(t, 'results');
    expect(before.verification.status).toBe('NEEDS_REVIEW');
    const delivered = () =>
      query(t.env.DATABASE_URL, "SELECT id FROM deliveries WHERE status = 'PENDING'");
    await query(t.env.DATABASE_URL, 'DELETE FROM deliveries');

    // Nothing learned: nothing is sent again.
    t.received.length = 0;
    expect(await t.service.rereadSaved()).toBe(2);
    expect((await delivered()).rows).toHaveLength(0);

    const { gzipSync } = await import('node:zlib');
    await query(t.env.DATABASE_URL, "UPDATE pages SET body = $1 WHERE key LIKE 'detail|%'", [
      gzipSync(fixture('sarkariresult-detail.html')),
    ]);
    await query(t.env.DATABASE_URL, "DELETE FROM counters WHERE name = 'parserVersion'");
    const restarted = start({}, t.env.DATABASE_URL);
    expect(await restarted.service.rereadSaved()).toBe(2);
    expect(await restarted.service.rereadSaved()).toBe(0);
    const after = await record(restarted, 'results');
    expect(after.id).toBe(before.id);
    expect(after.verification.conflicts).toEqual([]);
    expect((await delivered()).rows).toHaveLength(2);
    expect([...t.received, ...restarted.received]).toEqual([]);
  });
});

describe('a receiver that files records better', () => {
  it('gets the records read in detail once more, once, and an older one gets nothing new', async () => {
    at(T0);
    const t = start({
      DELIVERY_URL: 'https://receiver.example/in',
      DELIVERY_API_KEY: newKey(),
      DELIVERY_SIGNING_SECRET: newKey(),
      MAX_REQUESTS_PER_24_HOURS: '3',
      RESERVED_REQUESTS: '0',
    });
    let version = '';
    const sent: string[] = [];
    t.agent
      .get('https://receiver.example')
      .intercept({ path: '/in', method: 'POST' })
      .reply(({ body }) => {
        const { deliveryId, record } = JSON.parse(body as string);
        sent.push(record.extraction.level);
        return {
          statusCode: 200,
          data: { success: true, deliveryId, result: 'UPDATED' },
          responseOptions: { headers: version ? { 'x-extract-receiver': version } : {} },
        };
      })
      .persist();
    const deliver = async () => {
      sent.length = 0;
      const d = new DeliveryService(t.env, t.store, t.log, new AbortController().signal, t.agent);
      while (await d.runNextJob());
      return [...sent].sort();
    };
    t.site.home = home(many(5));
    await t.discover(); // The homepage and two of five pages.
    expect(await deliver()).toEqual(['DETAIL', 'DETAIL', 'LISTING', 'LISTING', 'LISTING']);
    expect(await deliver()).toEqual([]);

    version = '2';
    at(T0 + 25 * HOUR);
    await t.drain();
    expect(t.received).toHaveLength(6);
    // The three pages read now, and the two that the older version got.
    expect(await deliver()).toEqual(Array(5).fill('DETAIL'));
    expect(await deliver()).toEqual([]);
    expect(t.received).toHaveLength(6);
  });
});

describe('a day in production', () => {
  const FOUR = Date.parse('2098-12-25T04:00:00+05:30');
  const DAY = { BACKLOG_PACING: 'true', AUTO_REFRESH: 'true', OPERATING_HOURS: '4-23' };

  it('finds and reads news all day while the backlog takes what is left, across restarts', async () => {
    const database = newDatabase();
    let t = start(DAY, database);
    let listed = many(90);
    t.site.home = home(listed);
    const all: { hour: number; path: string }[] = [];
    // Woken every half hour, as UtilityTools does; every fourth time in a new process.
    const run = async (from: number, hours: number) => {
      for (let i = 0; i <= hours * 2; i++) {
        at(from + (i * HOUR) / 2);
        if (i % 4 === 3) {
          const { home: page } = t.site;
          await t.store.close();
          t = start(DAY, database);
          t.site.home = page;
        }
        t.received.length = 0;
        await t.drain();
        all.push(...t.received.map((path) => ({ hour: i / 2, path })));
      }
    };
    const news = (n: number) => {
      listed = merge(listed, many(3, n));
      t.site.home = home(listed);
    };
    await run(FOUR, 5);
    expect(all[0]!.path).toBe('/');
    // Not the whole day's budget in the first minutes.
    expect(all.length).toBeLessThan(15);
    news(1000);
    await run(FOUR + 5.5 * HOUR, 5);
    news(2000);
    await run(FOUR + 11 * HOUR, 7.5);

    const paths = all.map((r) => r.path);
    expect(paths.filter((path) => path === '/')).toHaveLength(4);
    for (const n of [1000, 1001, 1002, 2000, 2001, 2002])
      expect(paths).toContain(`/2099/fixture-${n}/`);
    // Everything is used, nothing beyond it, and no page twice.
    expect(all).toHaveLength(38);
    const details = paths.filter((path) => path !== '/');
    expect(new Set(details).size).toBe(details.length);

    // At night nothing is sent, and the next morning begins with the homepage again.
    t.received.length = 0;
    at(FOUR + 21 * HOUR);
    await t.drain();
    expect(t.received).toEqual([]);
    expect(await t.service.nextWorkAt('SOURCES')).toBeGreaterThanOrEqual(FOUR + 24 * HOUR);
    at(FOUR + 24.5 * HOUR);
    await t.drain();
    expect(t.received[0]).toBe('/');
  });

  it('catches up after sleeping, and says when the backlog may go on', async () => {
    at(FOUR + 9.5 * HOUR); // Half of the operating hours have passed.
    const t = start(DAY);
    t.site.home = home(many(60));
    await t.drain();
    expect(t.received).toHaveLength(20);
    const next = (await t.service.nextWorkAt('SOURCES'))!;
    expect(next).toBe(FOUR + 10 * HOUR);
    at(next);
    await t.drain();
    expect(t.received).toHaveLength(21);
  });

  it('reports the last success although other sources were never contacted', async () => {
    at(FOUR);
    const t = start();
    t.site.home = home(many(1));
    await t.discover();
    await t.store.enqueue({
      kind: 'LISTING',
      sourceId: 'gssc',
      category: 'results',
      recordId: null,
      reason: 'SCHEDULED_REFRESH',
      priority: 2,
    });
    const { data } = body(await t.get('/api/v1/sync/status'));
    expect(data.lastSuccessfulAt).toBe(new Date(FOUR).toISOString());
    // Kept, but not work to come: that source is switched off.
    expect(data.queuedListings).toBe(0);
    expect((await t.store.jobs()).map((j) => j.sourceId)).toEqual(['gssc']);
  });

  it('asks a rate-limited AI provider once, not for every queued text', async () => {
    at(FOUR);
    const parse = vi.fn(() =>
      Promise.reject(
        new Anthropic.RateLimitError(429, {}, 'slow down', new Headers({ 'retry-after': '20' })),
      ),
    );
    const client = { beta: { messages: { parse } } } as unknown as Anthropic;
    const t = start({ AI_EXTRACTION: 'true' }, newDatabase(), client);
    t.site.home = home(many(6));
    await t.discover();
    expect((await t.store.jobs()).filter((j) => j.kind === 'AI')).toHaveLength(6);
    const postponed = async () =>
      (await t.store.history(true, 200)).filter((h) => h.errorCode === 'AI_UNAVAILABLE').length;
    expect(parse).toHaveBeenCalledTimes(1);
    expect(await postponed()).toBe(1);
    // Not before the provider allows it, and not a minute later either.
    expect(await t.service.nextWorkAt('AI')).toBe(FOUR + 21_000);
    at(FOUR + 21_000);
    await t.drain();
    expect(parse).toHaveBeenCalledTimes(2);
  });
});

describe('claiming work', () => {
  const detail = (sourceId: string, n: number): NewJob => ({
    kind: 'DETAIL',
    sourceId,
    category: 'results',
    recordId: `${sourceId}-${n}`,
    reason: 'MISSING_DETAILS',
    priority: n,
  });

  it('passes over a source without budget, and keeps its reserve for urgent work', async () => {
    const { store } = start({ MAX_REQUESTS_PER_24_HOURS: '3', RESERVED_REQUESTS: '1' });
    const spend = async (reason: 'MISSING_DETAILS' | 'ADMIN_SYNC') => {
      const r = await store.reserve('a', '/', 'INITIAL', { reason, key: 'x', since: Infinity }, 0);
      if (r.state === 'GRANTED') await store.finish(r.id, 'HTTP 200');
    };
    await spend('MISSING_DETAILS');
    await spend('MISSING_DETAILS');
    for (const job of [detail('a', 1), detail('b', 5)]) await store.enqueue(job);
    expect((await store.claim(HOUR, false))!.sourceId).toBe('b');
    expect(await store.claim(HOUR, false)).toBeUndefined();
    await store.enqueue({ ...detail('a', 2), reason: 'DEADLINE_VERIFICATION' });
    expect((await store.claim(HOUR, false))!.recordId).toBe('a-2');
    await spend('ADMIN_SYNC');
    await store.enqueue({ ...detail('a', 3), reason: 'DEADLINE_VERIFICATION' });
    expect(await store.claim(HOUR, false)).toBeUndefined();
  });
});

describe('upgrading', () => {
  it('makes records of an earlier version comparable', async () => {
    const t = start();
    t.site.home = home(many(2));
    await t.discover();
    const read = () =>
      query(t.env.DATABASE_URL, 'SELECT match_key, detail_url FROM records ORDER BY id');
    const before = (await read()).rows;
    await query(t.env.DATABASE_URL, 'UPDATE records SET match_key = NULL, detail_url = NULL');
    await t.store.indexRecords();
    expect((await read()).rows).toEqual(before);
  });
});
