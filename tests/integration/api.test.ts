import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { body, fixture, HTML, setup, UPSC } from '../helpers.ts';

const EXAMS = '/active-examinations/';
const DETAIL_ONE = '/active-examinations/fixture-exam-one/';
const extract = (extra: object = {}) => ({
  sourceId: 'upsc',
  category: 'exam_notifications',
  ...extra,
});

afterEach(() => vi.useRealTimers());

describe('read endpoints', () => {
  it('serves minimal public health', async () => {
    const res = await request(setup().app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('describes the service, sources, categories and statistics', async () => {
    const t = setup();
    const status = body(await t.get('/api/v1/status'));
    expect(status.data.sources).toEqual({ registered: 9, enabled: ['upsc'] });
    const sources = body(await t.get('/api/v1/sources'));
    expect(sources.meta.count).toBe(9);
    const statuses = Object.fromEntries(sources.data.map((s: any) => [s.id, s.health.status]));
    expect(statuses).toEqual({
      upsc: 'ACTIVE',
      hssc: 'PENDING_REVIEW',
      gssc: 'DISABLED',
      mcc: 'PENDING_REVIEW',
      nsp: 'PENDING_REVIEW',
      'sarkariresult-com-cm': 'PENDING_REVIEW',
      'sarkariresult-com': 'PENDING_REVIEW',
      ssc: 'PENDING_REVIEW',
      nta: 'PENDING_REVIEW',
    });
    expect(body(await t.get('/api/v1/sources/upsc/status')).data.enabled).toBe(true);
    const categories = body(await t.get('/api/v1/categories')).data;
    expect(categories).toHaveLength(17);
    expect(categories.find((c: any) => c.id === 'results').enabledSources).toEqual(['upsc']);
    expect(body(await t.get('/api/v1/statistics')).data).toMatchObject({
      upstreamFetches: 0,
      storedRecords: 0,
    });
  });

  it('echoes a well-formed request id and replaces others', async () => {
    const t = setup();
    expect(body(await t.get('/api/v1/status').set('x-request-id', 'caller-id-1')).requestId).toBe(
      'caller-id-1',
    );
    expect(body(await t.get('/api/v1/status').set('x-request-id', 'bad id!')).requestId).not.toBe(
      'bad id!',
    );
  });
});

describe('extraction', () => {
  it('extracts a listing, then serves it from cache and by id', async () => {
    const t = setup();
    t.mock(EXAMS, 200, fixture('upsc-exams.html')); // One interception: a second fetch would fail.
    const first = body(await t.post('/api/v1/extract', extract({ limit: 2 })));
    expect(first.meta).toMatchObject({
      count: 2,
      available: 3,
      cached: false,
      stale: false,
      partial: false,
    });
    expect(first.data[0].extraction.level).toBe('LISTING');

    const next = body(
      await t.post('/api/v1/extract', extract({ limit: 2, cursor: first.meta.nextCursor })),
    );
    expect(next.meta).toMatchObject({ count: 1, cached: true, nextCursor: null });
    expect(next.data[0].title).toBe('Fixture Exam Three, 2099');

    const one = body(await t.get(`/api/v1/notifications/${first.data[0].id}`));
    expect(one.data).toEqual(first.data[0]);
    expect(body(await t.get('/api/v1/statistics')).data).toMatchObject({
      upstreamFetches: 1,
      cacheHits: 1,
    });
  });

  it('adds details and keeps them after a later listing-only run', async () => {
    const t = setup();
    t.mock(EXAMS, 200, fixture('upsc-exams.html'));
    t.mock(DETAIL_ONE, 200, fixture('upsc-exam-detail.html'));
    const res = body(await t.post('/api/v1/extract', extract({ limit: 1, includeDetails: true })));
    expect(res.data[0]).toMatchObject({
      extraction: { level: 'DETAIL' },
      source: { url: UPSC + DETAIL_ONE },
    });
    await t.post('/api/v1/extract', extract({ limit: 1 }));
    expect(body(await t.get(`/api/v1/notifications/${res.data[0].id}`)).data.extraction.level).toBe(
      'DETAIL',
    );
  });

  it('falls back to listing data, labelled, when a detail page fails', async () => {
    const t = setup();
    t.mock(EXAMS, 200, fixture('upsc-exams.html'));
    t.mock(DETAIL_ONE, 500);
    const res = body(await t.post('/api/v1/extract', extract({ limit: 1, includeDetails: true })));
    expect(res.meta).toMatchObject({ partial: true, errors: [{ code: 'SOURCE_UNAVAILABLE' }] });
    expect(res.data[0].verification.warnings[0].code).toBe('DETAIL_UNAVAILABLE');
  });

  it('does not condemn a source for one unreadable or removed detail page', async () => {
    const t = setup();
    t.mock(EXAMS, 200, fixture('upsc-exams.html'));
    t.mock(DETAIL_ONE, 200, '<html><body>Unusual</body></html>');
    t.mock('/active-examinations/fixture-exam-two/', 404);
    const res = body(await t.post('/api/v1/extract', extract({ limit: 2, includeDetails: true })));
    expect(res.meta.errors.map((e: any) => e.code)).toEqual([
      'SOURCE_PARSER_CHANGED',
      'SOURCE_BAD_RESPONSE',
    ]);
    expect(res.meta.partial).toBe(true);
    expect(body(await t.get('/api/v1/sources/upsc/status')).data.health.status).toBe('ACTIVE');
  });

  it('shares one upstream request between parallel callers', async () => {
    const t = setup();
    t.mock(EXAMS, 200, fixture('upsc-exams.html')).delay(50);
    const all = await Promise.all([1, 2, 3, 4].map(() => t.post('/api/v1/extract', extract())));
    expect(all.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect((await t.service.statistics()).upstreamFetches).toBe(1);
  });

  it('filters and pages stored records', async () => {
    const t = setup();
    t.mock(EXAMS, 200, fixture('upsc-exams.html'));
    t.mock('/recruitment-tests/results/', 200, fixture('upsc-results.html'));
    await t.post('/api/v1/extract', extract());
    await t.post('/api/v1/extract', extract({ category: 'results' }));
    const seen: string[] = [];
    let cursor = '';
    do {
      const page = body(
        await t.get(`/api/v1/notifications?limit=2${cursor && `&cursor=${cursor}`}`),
      );
      seen.push(...page.data.map((r: any) => r.id));
      cursor = page.meta.nextCursor;
    } while (cursor);
    expect(new Set(seen).size).toBe(5);
    expect(seen).toHaveLength(5);
    const count = async (q: string) => body(await t.get(`/api/v1/notifications?${q}`)).meta.count;
    expect(await count('category=results')).toBe(2);
    expect(await count('sourceId=hssc')).toBe(0);
    expect(await count('updatedAfter=2098-01-01T00:00:00Z')).toBe(0);
    expect(await count('updatedAfter=2020-01-01T00:00:00Z')).toBe(5);
  });

  it('reports disabled, unknown and unsupported requests', async () => {
    const t = setup();
    const code = async (extra: object) => {
      const res = await t.post('/api/v1/extract', extract(extra));
      return [res.status, body(res).error.code];
    };
    expect(await code({ sourceId: 'hssc' })).toEqual([403, 'SOURCE_DISABLED']);
    expect(await code({ sourceId: 'nope' })).toEqual([404, 'SOURCE_NOT_FOUND']);
    expect(await code({ category: 'scholarships' })).toEqual([422, 'CATEGORY_NOT_SUPPORTED']);
    expect((await t.get('/api/v1/notifications/upsc_aaaaaaaaaaaaaaaaaaaaaaaa')).status).toBe(404);
    t.mock(EXAMS, 200, fixture('upsc-exams.html'));
    expect(await code({ cursor: 'upsc_aaaaaaaaaaaaaaaaaaaaaaaa' })).toEqual([
      409,
      'CURSOR_EXPIRED',
    ]);
  });
});

describe('upstream failures', () => {
  it.each([
    [500, {}, 502, 'SOURCE_UNAVAILABLE', 'UNAVAILABLE'],
    [404, {}, 502, 'SOURCE_BAD_RESPONSE', 'UNAVAILABLE'],
    [429, { 'retry-after': '120' }, 503, 'SOURCE_RATE_LIMITED', 'RATE_LIMITED'],
    [503, { 'retry-after': '120' }, 503, 'SOURCE_RATE_LIMITED', 'RATE_LIMITED'],
    [401, {}, 502, 'SOURCE_ACCESS_DENIED', 'ACCESS_DENIED'],
    [403, {}, 502, 'SOURCE_ACCESS_DENIED', 'ACCESS_DENIED'],
  ])('maps HTTP %i', async (upstream, headers, status, code, health) => {
    const t = setup();
    t.mock(EXAMS, upstream, 'x', { headers });
    const res = await t.post('/api/v1/extract', extract());
    expect([res.status, body(res).error.code]).toEqual([status, code]);
    if (code === 'SOURCE_RATE_LIMITED') expect(res.headers['retry-after']).toBe('120');
    expect(body(await t.get('/api/v1/sources/upsc/status')).data.health.status).toBe(health);
  });

  it('stops contacting a source after 403, never retrying, until a test succeeds', async () => {
    const t = setup({ MAX_RETRIES: '2' });
    t.mock(EXAMS, 403);
    await t.post('/api/v1/extract', extract());
    const again = await t.post('/api/v1/extract', extract({ category: 'results' }));
    expect(body(again).error.code).toBe('SOURCE_ACCESS_DENIED');
    expect((await t.service.statistics()).upstreamFetches).toBe(1);

    t.mock('/rss-feed/', 200, fixture('upsc-feed.xml'), {
      headers: { 'content-type': 'application/rss+xml' },
    });
    const test = await t.post('/api/v1/sources/upsc/test');
    expect(body(test).data).toMatchObject({ itemsFound: 1, health: { status: 'ACTIVE' } });
    t.mock(EXAMS, 200, fixture('upsc-exams.html'));
    expect((await t.post('/api/v1/extract', extract())).status).toBe(200);
  });

  it('retries a transient failure', async () => {
    const t = setup({ MAX_RETRIES: '1' });
    t.mock(EXAMS, 502);
    t.mock(EXAMS, 200, fixture('upsc-exams.html'));
    expect((await t.post('/api/v1/extract', extract())).status).toBe(200);
  });

  it('times out a slow source, and a slow operation', async () => {
    const slow = setup({ REQUEST_TIMEOUT_MS: '100' });
    slow.mock(EXAMS, 200, 'x').delay(2000);
    const a = await slow.post('/api/v1/extract', extract());
    expect([a.status, body(a).error.code]).toEqual([504, 'SOURCE_TIMEOUT']);

    const operation = setup({ OPERATION_TIMEOUT_MS: '100' });
    await operation.store.ping(); // The tables exist before the clock starts.
    operation.mock(EXAMS, 200, fixture('upsc-exams.html')).delay(300);
    const b = await operation.post('/api/v1/extract', extract());
    expect([b.status, body(b).error.code]).toEqual([504, 'OPERATION_TIMEOUT']);
    // The fetch finished in the background, so the retry is served from cache.
    await new Promise((r) => setTimeout(r, 400));
    expect(body(await operation.post('/api/v1/extract', extract())).meta.cached).toBe(true);
  });

  it('reports a redesigned page and keeps serving the previous data as stale', async () => {
    const t = setup({ CACHE_TTL_SECONDS: '1' });
    t.mock(EXAMS, 200, fixture('upsc-exams.html'));
    const before = body(await t.post('/api/v1/extract', extract()));
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 5000 });
    t.mock(EXAMS, 200, '<html><body>New design</body></html>');
    const after = body(await t.post('/api/v1/extract', extract()));
    expect(after.meta).toMatchObject({
      count: 3,
      cached: true,
      stale: true,
      errors: [{ code: 'SOURCE_PARSER_CHANGED' }],
    });
    expect(after.data[0].source.fetchedAt).toBe(before.data[0].source.fetchedAt);
    expect(body(await t.get('/api/v1/sources/upsc/status')).data.health.status).toBe(
      'PARSER_CHANGED',
    );

    const cold = setup();
    cold.mock(EXAMS, 200, '<html><body>New design</body></html>');
    expect(body(await cold.post('/api/v1/extract', extract())).error.code).toBe(
      'SOURCE_PARSER_CHANGED',
    );
  });

  it('revalidates an expired page with its ETag', async () => {
    const t = setup({ CACHE_TTL_SECONDS: '1' });
    t.mock(EXAMS, 200, fixture('upsc-exams.html'), { headers: { ...HTML.headers, etag: '"v1"' } });
    await t.post('/api/v1/extract', extract());
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 5000 });
    t.agent
      .get(UPSC)
      .intercept({ path: EXAMS, headers: { 'if-none-match': '"v1"' } })
      .reply(304);
    const res = body(await t.post('/api/v1/extract', extract()));
    expect(res.meta).toMatchObject({ count: 3, cached: true, stale: false });
    expect((await t.service.statistics()).upstreamNotModified).toBe(1);
  });
});

describe('sync', () => {
  const RESULTS = '/recruitment-tests/results/';

  it('reports changes against the fingerprints the caller holds, and survives a failing target', async () => {
    const t = setup();
    t.mock(EXAMS, 200, fixture('upsc-exams.html'));
    t.mock(RESULTS, 500);
    const req = { categories: ['exam_notifications', 'results'] };
    const res = body(await t.post('/api/v1/sync', req));
    expect(res.meta.summary).toMatchObject({ NEW: 3, UNCHANGED: 0 });
    expect(res.meta.partial).toBe(true);
    expect(res.meta.targets).toMatchObject([
      { category: 'exam_notifications', ok: true, returned: 3 },
      { category: 'results', ok: false, errors: [{ code: 'SOURCE_UNAVAILABLE' }] },
    ]);

    // A restarted instance knows nothing; the caller's fingerprints are enough.
    const restarted = setup();
    restarted.mock(
      EXAMS,
      200,
      fixture('upsc-exams.html').replace('Exam Two, 2020', 'Exam Two (Revised), 2020'),
    );
    const known = res.data.map(({ record: r }: any) => ({
      id: r.id,
      fingerprint: r.fingerprint,
      listingFingerprint: r.listingFingerprint,
    }));
    const second = body(
      await restarted.post('/api/v1/sync', { categories: ['exam_notifications'], known }),
    );
    expect(second.meta.summary).toMatchObject({ NEW: 0, UPDATED: 1, UNCHANGED: 2 });
  });

  it('fails clearly when nothing is enabled or everything fails', async () => {
    const off = setup({ ENABLE_OFFICIAL_SOURCES: 'false' });
    expect(body(await off.post('/api/v1/sync')).error.code).toBe('NO_ACTIVE_SOURCES');
    const t = setup();
    t.mock(EXAMS, 500);
    const res = await t.post('/api/v1/sync', { categories: ['exam_notifications'] });
    expect([res.status, body(res).error.code]).toEqual([502, 'ALL_SOURCES_FAILED']);
  });

  it('needs both the flag and confirmed permission for a restricted source', async () => {
    const { service } = setup({ ENABLE_SECONDARY_SOURCES: 'true' });
    const source = await service.describeSource(service.getSource('sarkariresult-com-cm'));
    expect(source.enabled).toBe(false);
    const t = setup({ PERMISSION_CONFIRMED_SOURCES: 'hssc' });
    t.mock('/result', 200, fixture('hssc-results.html'), HTML, 'https://www.hssc.gov.in');
    const res = body(await t.post('/api/v1/extract', { sourceId: 'hssc', category: 'results' }));
    expect(res.meta.count).toBe(3);
  });
});
