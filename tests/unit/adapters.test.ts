import { describe, expect, it } from 'vitest';
import { ADAPTERS } from '../../src/adapters/index.ts';
import type { Category } from '../../src/config/constants.ts';
import { SOURCES } from '../../src/config/sources.ts';
import { finalize } from '../../src/extractors/finalize.ts';
import { parseMarkup } from '../../src/extractors/html.ts';
import { fixture } from '../helpers.ts';

const NOW = Date.parse('2099-01-01T00:00:00Z');

function listing(id: string, category: Category, markup: string) {
  const source = SOURCES.find((s) => s.id === id)!;
  const url = `https://${source.hostname}${source.listings[category]}`;
  const { drafts, skipped } = ADAPTERS[id]!.parseListing(markup, { source, category, url });
  return { drafts, skipped, records: drafts.map((d) => finalize(d.record, NOW, NOW)!) };
}
function detail(id: string, category: Category, listingFixture: string, detailFixture: string) {
  const { drafts, records } = listing(id, category, fixture(listingFixture));
  const record = structuredClone(drafts[0]!.record);
  record.extraction.level = 'DETAIL';
  record.source.url = drafts[0]!.detailUrl!;
  record.listingFingerprint = records[0]!.listingFingerprint;
  ADAPTERS[id]!.parseDetail!(parseMarkup(fixture(detailFixture)), record);
  return finalize(record, NOW, NOW)!;
}

describe('UPSC adapter', () => {
  it('reads examination cards, resolving relative links', () => {
    const { records, drafts } = listing('upsc', 'exam_notifications', fixture('upsc-exams.html'));
    expect(drafts[0]!.detailUrl).toBe(
      'https://www.upsc.gov.in/active-examinations/fixture-exam-one/',
    );
    expect(records[0]).toMatchObject({
      title: 'Fixture Exam One, 2099',
      advertisementNumber: '04/2099',
      recruitmentYear: 2099,
      organization: 'Union Public Service Commission',
      importantDates: {
        examDate: { date: '2099-04-11' },
        applicationEnd: { date: '2098-12-24', dateTime: '2098-12-24T18:00:00+05:30' },
        applicationStart: null,
      },
    });
    expect(records[1]).toMatchObject({
      advertisementNumber: null,
      verification: { status: 'EXPIRED' },
    });
    expect(records[2]!.verification.status).toBe('DISCOVERED');
    expect(records[2]!.extraction.missingFields).toContain('importantDates.examDate');
  });

  it('keeps both values when the detail page contradicts the listing', () => {
    const r = detail('upsc', 'exam_notifications', 'upsc-exams.html', 'upsc-exam-detail.html');
    expect(r.importantDates.notificationRelease?.date).toBe('2098-12-02');
    expect(r.importantDates.examDate).toBeNull();
    expect(r.verification.status).toBe('NEEDS_REVIEW');
    expect(r.verification.conflicts[0]).toMatchObject({
      field: 'importantDates.examDate',
      values: [{ raw: '11 Apr 2099' }, { raw: '12 Apr 2099' }],
    });
  });

  it('accepts a detail page that has documents but no date overview', () => {
    const r = detail(
      'upsc',
      'exam_notifications',
      'upsc-exams.html',
      'upsc-exam-detail-documents.html',
    );
    expect(r).toMatchObject({
      extraction: { level: 'DETAIL' },
      importantDates: { examDate: { date: '2099-04-11' }, resultDate: null },
      verification: { status: 'EXPIRED', conflicts: [] },
    });
  });

  it('reads the feed, skips its empty stubs and does not shift the printed day', () => {
    const { records, skipped } = listing('upsc', 'latest_jobs', fixture('upsc-feed.xml'));
    expect(skipped).toBe(1);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      advertisementNumber: '16/2099',
      importantLinks: { notificationPdf: 'https://www.upsc.gov.in/uploads/2099/01/Advt-16.pdf' },
      source: { publishedAt: { date: '2099-01-01', dateTime: null } },
    });
  });

  it('reads the results table and links only a document whose file name matches', () => {
    const { records } = listing('upsc', 'results', fixture('upsc-results.html'));
    expect(records[0]).toMatchObject({
      totalVacancies: 7,
      department: 'Ministry of Fixtures',
      importantLinks: { result: 'https://www.upsc.gov.in/uploads/2099/09/RT-WR-07-Fixture.pdf' },
      source: { publishedAt: { date: '2099-12-18' } },
    });
    // The upload date is not presented as an official result declaration date.
    expect(records[0]!.importantDates.resultDate).toBeNull();
    expect(records[1]).toMatchObject({ totalVacancies: null, importantLinks: { result: null } });
    expect(records[0]!.id).not.toBe(records[1]!.id);
  });

  it('tells an empty listing from a changed page', () => {
    expect(listing('upsc', 'answer_keys', fixture('upsc-empty.html')).records).toEqual([]);
    for (const markup of [
      '',
      '<html><body><p>New design</p></body></html>',
      '<div><<table>',
      'plain',
    ]) {
      for (const category of ['answer_keys', 'exam_notifications', 'latest_jobs'] as const) {
        expect(() => listing('upsc', category, markup)).toThrow(/structure changed/);
      }
    }
  });
});

describe('HSSC adapter', () => {
  it('does not present a test notice as a result', () => {
    const { records } = listing('hssc', 'results', fixture('hssc-results.html'));
    expect(records[0]).toMatchObject({
      state: 'Haryana',
      advertisementNumber: '08/2099',
      importantLinks: { result: 'https://www.hssc.gov.in/file/aaaa/result' },
      verification: { status: 'DISCOVERED' },
    });
    expect(records[1]).toMatchObject({
      importantLinks: { result: null, notificationPdf: 'https://www.hssc.gov.in/file/bbbb/result' },
      verification: { status: 'NEEDS_REVIEW' },
    });
    expect(records[2]!.advertisementNumber).toBeNull();
    expect(records[2]!.verification.warnings[0]!.message).toContain('09/2099, 11/2099');
    expect(records[2]!.importantLinks.result).toBe('https://www.hssc.gov.in/file/cccc/result');
  });
});

describe('secondary adapter', () => {
  it('drops offsite and repeated links and flags a category contradiction', () => {
    const { records, skipped } = listing(
      'sarkariresult-com-cm',
      'results',
      fixture('secondary-listing.html'),
    );
    expect(records).toHaveLength(2);
    expect(skipped).toBe(1);
    expect(records[1]).toMatchObject({
      category: 'results',
      detectedCategory: 'answer_keys',
      verification: { status: 'NEEDS_REVIEW', warnings: [{ code: 'CATEGORY_MISMATCH' }] },
    });
  });

  it('extracts labelled facts and leaves uncertain ones null', () => {
    const r = detail(
      'sarkariresult-com-cm',
      'results',
      'secondary-listing.html',
      'secondary-detail.html',
    );
    expect(r.organization).toBe('Fixture Selection Commission (FSC)');
    expect(r.examinationName).toBe('Fixture Clerk Examination 2099');
    expect(r.description).toBeNull();
    expect(r.importantDates).toMatchObject({
      applicationStart: { date: '2099-04-24' },
      applicationEnd: { date: '2099-05-15' },
      feeDeadline: { date: '2099-05-16' },
      correctionStart: { date: '2099-05-20' },
      correctionEnd: { date: '2099-05-21' },
      examDate: { date: '2099-09-09', endDate: '2099-09-15', tentative: true },
      resultDate: { date: null, raw: 'Notify Soon' },
      admitCardDate: null,
    });
    expect(r.applicationFees).toMatchObject({
      general: { amount: 1100 },
      obc: { amount: 1100 },
      ews: { amount: 1100 },
      sc: { amount: 0 },
      st: { amount: 0 },
      female: { amount: 0 },
      ph: null,
      other: [{ label: 'For Ex-Servicemen', raw: '₹ 50/-' }],
      paymentMethods: ['Debit Card', 'Net Banking'],
    });
    expect(r.ageLimit).toMatchObject({
      minimum: 18,
      maximum: null,
      calculationDate: { date: '2099-08-01' },
    });
    expect(r.ageLimit.criteria).toHaveLength(3);
    expect(r.vacancies).toHaveLength(2);
    expect(r.vacancies[0]).toMatchObject({
      post: 'Clerk Grade C',
      total: 1000,
      general: 400,
      st: 50,
    });
    expect(r.qualification).toEqual([
      { post: 'Clerk Grade C', requirement: '10+2 from a recognised board.' },
    ]);
    expect(r.selectionProcess).toEqual(['CBT', 'Skill Test']);
    expect(r.importantLinks).toMatchObject({
      result: 'https://fixture.gov.in/r1.pdf',
      answerKey: null,
      applyOnline: null,
      syllabus: null,
      officialWebsite: 'https://fixture.gov.in/',
    });
    expect(r.importantLinks.other.map((l) => [l.url, l.official])).toEqual([
      ['https://fixture.gov.in/r2.pdf', true],
      ['https://fixture.gov.in/n.pdf', true],
      ['https://fixture-portal.example/apply', false],
    ]);
  });

  it('reports contradictory vacancy numbers instead of choosing one', () => {
    const r = detail(
      'sarkariresult-com-cm',
      'results',
      'secondary-listing.html',
      'secondary-detail.html',
    );
    expect(r.totalVacancies).toBeNull();
    expect(r.verification.status).toBe('NEEDS_REVIEW');
    expect(r.verification.conflicts).toMatchObject([
      {
        field: 'totalVacancies',
        values: [{ raw: 'Stated total: 1275' }, { raw: 'Post-wise sum: 1170' }],
      },
      {
        field: 'vacancies',
        values: [{ raw: 'Clerk Grade D total: 170' }, { raw: 'Clerk Grade D category sum: 160' }],
      },
    ]);
  });

  it('copies no prose, script output or navigation', () => {
    const text = JSON.stringify(
      detail('sarkariresult-com-cm', 'results', 'secondary-listing.html', 'secondary-detail.html'),
    );
    for (const unwanted of ['must not be copied', '1999', 'whatsapp', 'javascript:']) {
      expect(text).not.toContain(unwanted);
    }
  });
});

describe('SarkariResult.com adapter', () => {
  const read = () =>
    detail(
      'sarkariresult-com',
      'latest_jobs',
      'sarkariresult-listing.html',
      'sarkariresult-detail.html',
    );

  it('reads only the newest list, with the deadline apart from the title', () => {
    const { drafts, skipped } = listing(
      'sarkariresult-com',
      'latest_jobs',
      fixture('sarkariresult-listing.html'),
    );
    expect(drafts.map((d) => [d.record.title, d.detailUrl])).toEqual([
      ['Fixture Clerk Online Form 2099', 'https://www.sarkariresult.com/2099/fixture-clerk-2099/'],
      [
        'Fixture Guard Edit / Correction Form 2099',
        'https://www.sarkariresult.com/ssc/fixture-guard-2099/',
      ],
    ]);
    expect(skipped).toBe(3);
    expect(drafts[0]!.record.importantDates.applicationEnd?.date).toBe('2099-05-15');
    // This date closes the correction window, not the application.
    expect(drafts[1]!.record.importantDates.applicationEnd).toBeNull();
  });

  it('may request every page it lists', () => {
    const source = SOURCES.find((s) => s.id === 'sarkariresult-com')!;
    const allowed = (path: string) => source.allowedPaths.some((re) => re.test(path));
    expect(Object.values(source.listings).every(allowed)).toBe(true);
    expect(allowed('/2099/fixture-clerk-2099/')).toBe(true);
    expect(allowed('/upload/copy.pdf')).toBe(false);
  });

  it('extracts labelled facts from the layout table', () => {
    const r = read();
    expect(r).toMatchObject({
      organization: 'Fixture Selection Commission (FSC)',
      advertisementNumber: '15/2099',
      totalVacancies: 1170,
      ageLimit: { minimum: 18, maximum: 27, calculationDate: { date: '2099-01-01' } },
      importantDates: {
        applicationStart: { date: '2099-04-24' },
        applicationEnd: { date: '2099-05-15' },
        feeDeadline: { date: '2099-05-16' },
        correctionStart: { date: '2099-05-20' },
        correctionEnd: { date: '2099-05-21' },
        examDate: { date: '2099-09-09' },
        admitCardDate: { date: null, raw: 'Before Exam' },
        resultDate: { date: '2099-10-12' },
      },
      applicationFees: {
        general: { amount: 100 },
        sc: { amount: 0 },
        other: [{ label: 'Late Fees', raw: '3000/-' }],
      },
    });
    expect(r.verification.conflicts).toEqual([]);
    expect(r.verification.evidenceAuthority).toBe('SECONDARY');
  });

  it('does not count posts twice when they are listed again by category', () => {
    const r = read();
    expect(r.vacancies).toMatchObject([
      { post: 'Clerk Grade C', total: 1000, general: 500 },
      { post: 'Clerk Grade D', total: 170, general: 100 },
    ]);
    expect(r.qualification).toHaveLength(2);
  });

  it("offers the issuer's links only, never the site's own copies or promotion", () => {
    const { importantLinks } = read();
    expect(importantLinks).toMatchObject({
      notificationPdf: 'https://fixture.gov.in/n.pdf',
      applyOnline: null,
      result: null,
      other: [{ label: 'Apply Online', url: 'https://fixture-portal.example/apply' }],
    });
    expect(importantLinks.other).toHaveLength(1);
    expect(JSON.stringify(importantLinks)).not.toMatch(/sarkari|t\.me|youtu|prose/);
  });

  it('reports a changed layout instead of an empty result', () => {
    expect(() => listing('sarkariresult-com', 'results', '<ul><li>x</li></ul>')).toThrow(
      /structure changed/,
    );
    const { drafts } = listing(
      'sarkariresult-com',
      'latest_jobs',
      fixture('sarkariresult-listing.html'),
    );
    expect(() =>
      ADAPTERS['sarkariresult-com']!.parseDetail!(
        parseMarkup('<article><p>x</p></article>'),
        drafts[0]!.record,
      ),
    ).toThrow(/structure changed/);
  });
});
