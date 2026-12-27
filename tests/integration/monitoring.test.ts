import { describe, expect, it } from 'vitest';
import { body, fixture, setup } from '../helpers.ts';

const RESULTS = '/recruitment-tests/results/';
async function working() {
  const t = setup();
  t.mock(RESULTS, 200, fixture('upsc-results.html'));
  await t.post('/api/v1/extract', { sourceId: 'upsc', category: 'results' });
  const read = async (path: string) => body(await t.get(`/api/v1/${path}`)).data;
  return { ...t, read };
}

describe('reports', () => {
  it('show budget, coverage, queue, synchronization, deliveries and history', async () => {
    const t = await working();
    const { sources, ...total } = await t.read('budget');
    expect(sources.upsc).toMatchObject({ enabled: true, status: 'ACTIVE', used: 1, available: 37 });
    expect(total).toEqual({
      maximum: 40,
      used: 1,
      remaining: 39,
      reserved: 2,
      available: 37,
      windowHours: 24,
      nextAvailableAt: null,
      nextUrgentAt: null,
      indiaDay: { date: expect.stringMatching(/^\d{4}-\d\d-\d\d$/), consumed: 1, maximum: 40 },
    });
    const coverage = await t.read('coverage');
    expect(coverage).toMatchObject({ supported: 17, covered: 1 });
    const of = (id: string) => coverage.categories.find((c: any) => c.id === id);
    expect(of('results')).toMatchObject({ workingSources: ['upsc'] });
    expect(of('results').records).toBe(coverage.total);
    expect(of('government_schemes')).toMatchObject({ implementedSources: [], records: 0 });
    expect(await t.read('queue')).toMatchObject({ byKind: { LISTING: 0 } });
    expect(await t.read('sync/status')).toMatchObject({ sources: { upsc: { status: 'ACTIVE' } } });
    const deliveries = await t.read('deliveries');
    expect(deliveries).toMatchObject({ enabled: false, pending: coverage.total, delivered: 0 });
    expect(await t.read('history?limit=1')).toMatchObject([
      { operation: 'FETCH', errorCode: null },
    ]);
    expect(await t.read('errors')).toEqual([]);
    const { performance } = await t.read('statistics');
    expect(performance.sinceStart).toHaveProperty('network');
    expect(performance.sinceStart).toHaveProperty('parsing');
    expect(performance.sinceStart).toHaveProperty('database');
  });

  it('list what waits for a person, without bare headlines', async () => {
    const t = await working();
    expect(await t.read('verification/pending')).toEqual([]);
    t.mock('/active-examinations/', 200, fixture('upsc-exams.html'));
    t.mock('/active-examinations/fixture-exam-one/', 200, fixture('upsc-exam-detail.html'));
    const request = { sourceId: 'upsc', category: 'exam_notifications', includeDetails: true };
    await t.post('/api/v1/extract', { ...request, limit: 1 });
    const first = body(await t.get('/api/v1/verification/pending?limit=1'));
    expect(first.data).toHaveLength(1);
    expect(first.meta.nextCursor).toBeNull();
    expect(first.data[0].verification.status).not.toMatch(/VERIFIED$|REJECTED/);
  });

  it('record failures with their cause', async () => {
    const t = setup();
    t.mock(RESULTS, 500);
    await t.post('/api/v1/extract', { sourceId: 'upsc', category: 'results' });
    const [error] = body(await t.get('/api/v1/errors')).data;
    expect(error).toMatchObject({ sourceId: 'upsc', errorCode: 'SOURCE_UNAVAILABLE' });
  });

  it('process queued work on request, up to the given number of jobs', async () => {
    const t = setup();
    for (const type of ['results', 'answer_keys'])
      await t.post('/api/v1/signals', { type: 'WEBHOOK', sourceId: 'upsc', categories: [type] });
    t.mock(RESULTS, 200, fixture('upsc-results.html'));
    const res = await t.post('/api/v1/process-pending', { maxJobs: 1 });
    expect(body(res).data).toMatchObject({ processed: 1, queued: 1 });
    expect((await t.post('/api/v1/process-pending', { maxJobs: 41 })).status).toBe(400);
  });

  it.each(['budget', 'coverage', 'queue', 'deliveries', 'errors', 'history'])(
    '%s takes no unknown parameters',
    async (path) => {
      expect((await setup().get(`/api/v1/${path}?x=1`)).status).toBe(400);
    },
  );
});
