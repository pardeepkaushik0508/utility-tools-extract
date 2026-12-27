import { describe, expect, it } from 'vitest';
import { readPdf } from '../../src/extractors/pdf.extractor.ts';
import { body, fixture, setup } from '../helpers.ts';
import { makePdf } from '../pdf.ts';

const limits = {
  maxPages: 60,
  timeoutMs: 20_000,
  memoryMb: 160,
  ocrPages: 0,
  ocrTimeoutMs: 60_000,
};
const FEED = '/rss-feed/';
const FILE = '/uploads/2099/01/Advt-16.pdf';
const PDF = { headers: { 'content-type': 'application/pdf' } };
const notice = () =>
  makePdf([
    [
      'Union Public Service Commission',
      'This page has no facts, only an introduction to the notice.',
    ],
    [
      'Closing date for submission of application: 15 March 2099',
      'Total number of posts: 30',
      'Minimum age: 21 years',
      'Maximum age: 32 years',
      'Pay Level: Level 10',
      'Essential qualification: Degree in Engineering',
      'Application Fee',
      'General: Rs. 100',
      'SC/ST: Nil',
      ['Name of Post', 'UR', 'SC', 'Total'],
      ['Fixture Engineer', '20', '5', '25'],
      ['Fixture Surveyor', '4', '1', '5'],
      'Candidates must apply before the last date 1 January 2098 without fail.',
    ],
  ]);

/** A listing entry that links to a document, and the queue job for it. */
async function feed(env: Record<string, string> = {}) {
  const t = setup({ PDF_EXTRACTION: 'true', ...env });
  t.mock(FEED, 200, fixture('upsc-feed.xml'), {
    headers: { 'content-type': 'application/rss+xml' },
  });
  const res = await t.post('/api/v1/extract', { sourceId: 'upsc', category: 'latest_jobs' });
  const [record] = body(res).data;
  const read = async () => body(await t.get(`/api/v1/notifications/${record.id}`)).data;
  return { ...t, record, read };
}

describe('reading a document', () => {
  it('keeps lines, columns and pages apart', async () => {
    const pdf = await readPdf(await notice(), limits);
    expect(pdf).toMatchObject({ truncated: false, problem: null });
    expect(pdf.pages).toHaveLength(2);
    expect(pdf.pages[1]!.split('\n')).toContain('Name of Post | UR | SC | Total');
  });

  it('stops at the page limit and says so', async () => {
    const pdf = await readPdf(await notice(), { ...limits, maxPages: 1 });
    expect(pdf.pages).toHaveLength(1);
    expect(pdf.truncated).toBe(true);
  });

  it.each([
    ['DAMAGED', () => Promise.resolve(Buffer.from('%PDF-1.7 and then nothing useful'))],
    ['NO_TEXT', () => makePdf([[], []])],
    ['ENCRYPTED', () => makePdf([['Secret']], true)],
  ])('reports %s instead of failing', async (problem, make) => {
    expect((await readPdf(await make(), limits)).problem).toBe(problem);
  });

  it.each([
    ['time', { timeoutMs: 1 }],
    ['memory', { memoryMb: 4 }],
  ])('ends a parser that uses too much %s', async (_name, limit) => {
    const pdf = await readPdf(await notice(), { ...limits, ...limit });
    expect(pdf).toEqual({ pages: [], truncated: false, problem: 'LIMIT_EXCEEDED' });
  });
});

describe('documents of notifications', () => {
  it('adds the stated facts, each with its page', async () => {
    const t = await feed();
    expect(t.record).toMatchObject({ extraction: { level: 'LISTING', pdf: 'NONE' } });
    expect(t.record.verification.status).toBe('DISCOVERED');
    t.mock(FILE, 200, await notice(), PDF);
    await t.drain();
    const record = await t.read();
    expect(record).toMatchObject({
      extraction: { pdf: 'READ' },
      totalVacancies: 30,
      ageLimit: { minimum: 21, maximum: 32 },
      importantDates: { applicationEnd: { date: '2099-03-15' } },
      applicationFees: { general: { amount: 100 } },
      vacancies: [
        { post: 'Fixture Engineer', general: 20, sc: 5, total: 25 },
        { post: 'Fixture Surveyor', general: 4, sc: 1, total: 5 },
      ],
    });
    const evidence = record.verification.evidence.filter((e: any) =>
      /#page=/.test(e.url ?? e.sourceUrl),
    );
    expect(evidence.length).toBeGreaterThan(4);
    for (const e of evidence) expect(e.url ?? e.sourceUrl).toMatch(/Advt-16\.pdf#page=2$/);
    expect(record.verification.conflicts).toEqual([]);
  });

  it('downloads a document once, and a second record version keeps its facts', async () => {
    const t = await feed();
    t.mock(FILE, 200, await notice(), PDF);
    await t.drain();
    await t.post('/api/v1/extract', { sourceId: 'upsc', category: 'latest_jobs' });
    await t.drain();
    expect((await t.read()).totalVacancies).toBe(30);
    expect((await t.store.budget()).consumed).toBe(2);
    t.agent.assertNoPendingInterceptors();
  });

  it('sends numbers that contradict each other to a person', async () => {
    const t = await feed();
    const table = [
      ['Name of Post', 'UR', 'SC', 'Total'],
      ['Fixture Engineer', '20', '5', '25'],
    ];
    t.mock(FILE, 200, await makePdf([['Total number of posts: 30', ...table]]), PDF);
    await t.drain();
    const record = await t.read();
    expect(record.verification.status).toBe('NEEDS_REVIEW');
    expect(record.verification.conflicts.map((c: any) => c.field)).toContain('totalVacancies');
  });

  it('marks a scanned document as unread and invents nothing', async () => {
    const t = await feed();
    t.mock(FILE, 200, await makePdf([[]]), PDF);
    await t.drain();
    const record = await t.read();
    expect(record.extraction.pdf).toBe('UNREADABLE');
    expect(record.verification.status).toBe('NEEDS_REVIEW');
    expect(record.totalVacancies).toBeNull();
    expect(record.ageLimit).toMatchObject({ minimum: null, maximum: null });
  });

  it.each([
    ['another type', Buffer.from('%PDF-1.7'), { headers: { 'content-type': 'text/html' } }],
    ['no PDF signature', Buffer.from('MZ not a document'), PDF],
    ['too many bytes', Buffer.concat([Buffer.from('%PDF-1.7'), Buffer.alloc(2000)]), PDF],
  ])('refuses %s', async (_name, bytes, options) => {
    const t = await feed({ MAX_PDF_BYTES: '1024' });
    t.mock(FILE, 200, bytes, options);
    await t.drain();
    expect((await t.read()).extraction.pdf).toBe('NONE');
    const errors = body(await t.get('/api/v1/errors')).data;
    expect(errors.map((e: any) => e.errorCode)).toContain('SOURCE_BAD_RESPONSE');
  });

  it('stops contacting a source that denies a document', async () => {
    const t = await feed();
    t.mock(FILE, 403);
    await t.drain();
    const used = (await t.store.budget()).consumed;
    await t.post('/api/v1/sync', { categories: ['results'] });
    await t.post('/api/v1/process-pending', {});
    expect((await t.store.budget()).consumed).toBe(used);
    const status = body(await t.get('/api/v1/sources/upsc/status')).data;
    expect(status.health.status).toBe('ACCESS_DENIED');
  });
});
