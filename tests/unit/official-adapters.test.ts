import { describe, expect, it } from 'vitest';
import { ADAPTERS } from '../../src/adapters/index.ts';
import { CATEGORIES, type Category } from '../../src/config/constants.ts';
import { SOURCES } from '../../src/config/sources.ts';
import { finalize } from '../../src/extractors/finalize.ts';
import { assertAllowedUrl } from '../../src/security/url-guard.ts';
import { fixture } from '../helpers.ts';

const NOW = Date.parse('2099-01-01T00:00:00Z');

function listing(id: string, category: Category, markup: string) {
  const source = SOURCES.find((s) => s.id === id)!;
  const url = `https://${source.hostname}${source.listings[category]}`;
  const { drafts, skipped } = ADAPTERS[id]!.parseListing(markup, { source, category, url });
  return { skipped, records: drafts.map((d) => finalize(d.record, NOW, NOW)!) };
}
const titles = (id: string, category: Category, file: string) =>
  listing(id, category, fixture(file)).records.map((r) => r.title);

describe('Goa SSC adapter', () => {
  it('gives each home page notice to exactly one category', () => {
    const of = (c: Category) => titles('gssc', c, 'gssc-home.html');
    expect(of('document_verification')).toEqual([
      'Notice reg. Pre-verification of documents - Fixture Constable',
    ]);
    expect(of('recruitment')).toEqual(['Vacancy Circular - Fixture Clerk on deputation']);
    expect(of('exam_dates')).toEqual([
      'Notice reg. Venue & Time - CBT-II - 03.01.2099',
      'Notice reg. CBT-II on 03.01.2099 - Fixture Assistant',
    ]);
    expect(of('job_updates')).toEqual(['Notice reg. CBT-II - 20.12.2098 - Grievances']);
    expect(listing('gssc', 'job_updates', fixture('gssc-home.html')).skipped).toBe(1);
  });

  it('reads the examination day a notice names, and its publication day', () => {
    const [venue] = listing('gssc', 'exam_dates', fixture('gssc-home.html')).records;
    expect(venue).toMatchObject({
      importantDates: { examDate: { date: '2099-01-03' } },
      source: { publishedAt: { date: '2098-12-22' } },
      importantLinks: { notificationPdf: 'https://gssc.goa.gov.in/docs/whats-new/venue.pdf' },
    });
  });

  it('separates advertisements, corrections and other notices', () => {
    const of = (c: Category) => listing('gssc', c, fixture('gssc-advertisements.html')).records;
    // The brief version of No. 6 repeats the full one; No. 4 only has a brief version.
    expect(of('latest_jobs')).toMatchObject([
      { advertisementNumber: '06/2098', source: { publishedAt: { date: '2098-12-15' } } },
      { title: 'Advertisement No. 4 of Year 2098 (Brief Advertisement)' },
    ]);
    expect(of('latest_jobs')).toHaveLength(2);
    expect(of('corrections')).toMatchObject([{ advertisementNumber: '05/2098' }]);
    expect(of('notifications')).toMatchObject([
      { title: 'Notice with respect to Advertisement No. 4 of Year 2098' },
    ]);
  });

  it('does not present an eligibility list as a result', () => {
    const { records } = listing('gssc', 'results', fixture('gssc-results.html'));
    expect(records).toMatchObject([
      {
        advertisementNumber: '02/2098',
        importantLinks: {
          result: 'https://gssc.goa.gov.in/docs/recruitment/candidates/results/r1.pdf',
        },
        verification: { status: 'DISCOVERED' },
      },
      { importantLinks: { result: null }, verification: { status: 'NEEDS_REVIEW' } },
    ]);
    expect(titles('gssc', 'merit_lists', 'gssc-selection-list.html')).toEqual([
      'Final Selection list-Wait list - Fixture Assistant - 23.12.2098',
    ]);
  });

  it('may fetch its documents and nothing else on the host', () => {
    const source = SOURCES.find((s) => s.id === 'gssc')!;
    const allowed = (path: string) => () =>
      assertAllowedUrl(source, `https://gssc.goa.gov.in${path}`);
    expect(allowed('/docs/syllabus/syllabus%26scheme-examination-29122023.pdf')).not.toThrow();
    for (const path of ['/api/x.pdf', '/visit-archive/', '/docs/a/%2e%2e/x.exe', '/docs/x.pdf?a=1'])
      expect(allowed(path)).toThrow(/refused/);
  });
});

describe('MCC adapter', () => {
  it('reads each counselling document once', () => {
    const { records, skipped } = listing('mcc', 'counselling', fixture('mcc-ug.html'));
    expect(skipped).toBe(1);
    expect(records).toMatchObject([
      {
        importantLinks: { result: 'https://cdn.fixture.gov.in/uploads/2099/01/1.pdf' },
        verification: { status: 'DISCOVERED' },
      },
      { importantLinks: { notificationPdf: 'https://cdn.fixture.gov.in/uploads/2099/01/2.pdf' } },
    ]);
  });
});

describe('National Scholarship Portal adapter', () => {
  it('reads schemes with their application window, guidelines and application link', () => {
    const { records } = listing('nsp', 'scholarships', fixture('nsp-schemes.html'));
    expect(records).toMatchObject([
      {
        title: "Prime Minister's Fixture Scholarship (Merit Based Scheme)",
        organization: null,
        importantDates: {
          applicationStart: { date: '2099-06-01' },
          applicationEnd: { date: '2099-12-31' },
        },
        importantLinks: {
          applyOnline: 'https://scholarships.gov.in/ApplicationForm/',
          notificationPdf: 'https://scholarships.gov.in/public/schemeGuidelines/x/Fixture.pdf',
        },
      },
    ]);
  });
});

describe('every adapter', () => {
  const pairs = SOURCES.flatMap((s) =>
    ADAPTERS[s.id] ? Object.keys(s.listings).map((c) => [s.id, c as Category] as const) : [],
  );
  it.each(pairs)('%s %s reports a redesigned page instead of "no data"', (id, category) => {
    expect(() => listing(id, category, '<html><body><p>New design</p></body></html>')).toThrow(
      /structure changed/,
    );
  });

  it('covers every category except those without a known usable source', () => {
    const covered = new Set(SOURCES.flatMap((s) => Object.keys(s.listings)));
    const missing = CATEGORIES.filter(
      (c) => !covered.has(c) && c !== ('government_schemes' as string),
    );
    expect(missing).toEqual([]);
  });
});
