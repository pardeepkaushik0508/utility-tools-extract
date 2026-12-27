import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SOURCES } from '../../src/config/sources.ts';
import { finalize } from '../../src/extractors/finalize.ts';
import { applyPdf, readPdf, type PdfText } from '../../src/extractors/pdf.extractor.ts';
import { createRecord } from '../../src/extractors/record.ts';
import { fixture } from '../helpers.ts';
import { makePdf, makeScan } from '../pdf.ts';

const limits = {
  maxPages: 60,
  timeoutMs: 20_000,
  memoryMb: 160,
  ocrPages: 3,
  ocrTimeoutMs: 60_000,
};
const NOW = Date.parse('2099-01-10T00:00:00Z');

function apply(pdf: Partial<PdfText> & { pages: string[] }) {
  const source = SOURCES.find((s) => s.id === 'gssc')!;
  const record = createRecord(source, 'latest_jobs', 'https://gssc.goa.gov.in/', 'x', 'Advt');
  record.extraction.level = 'DETAIL';
  record.listingFingerprint = '0'.repeat(64);
  record.importantLinks.notificationPdf = 'https://gssc.goa.gov.in/a.pdf';
  applyPdf(
    record,
    'https://gssc.goa.gov.in/a.pdf',
    { truncated: false, problem: null, ...pdf },
    null,
  );
  return finalize(record, NOW, NOW)!;
}
const codes = (r: ReturnType<typeof apply>) => r.verification.warnings.map((w) => w.code);

describe('an advertisement with a block for each post', () => {
  // The layout of a real Goa SSC advertisement, with other contents.
  const record = apply({ pages: fixture('gssc-advertisement.txt').split('\f') });

  it('reads every kind of fact it states', () => {
    expect(record.verification.conflicts).toEqual([]);
    expect(record.verification.status).toBe('PENDING_VERIFICATION');
    expect(record.importantDates.applicationEnd?.date).toBe('2099-02-05');
    expect(record.totalVacancies).toBe(32);
    expect(record.vacancies).toMatchObject([
      { post: 'Fixture Officer', total: 5, general: 2, st: 1, obc: 2, sc: null },
      { post: 'Fixture Assistant', total: 27, general: 13, st: 4, sc: 1, obc: 7, ews: 2 },
    ]);
    expect(record.applicationFees).toMatchObject({
      general: { amount: 400 },
      sc: { amount: 100 },
      st: { amount: 100 },
      obc: { amount: 200 },
      ph: { amount: 0 },
      ews: { amount: 200 },
    });
    expect(record.ageLimit).toMatchObject({ minimum: null, maximum: 45 });
    expect(record.ageLimit.relaxation).toMatch(/5 years for SC\/ST.*\(PwD\)\.$/);
    expect(record.payLevel).toBe('Fixture Officer: Level - 5; Fixture Assistant: Level - 4');
    expect(record.qualification).toEqual([
      {
        post: 'Fixture Officer',
        requirement: 'A Degree in Fixtures from a recognized University.',
      },
      { post: 'Fixture Assistant', requirement: 'Higher Secondary School Certificate.' },
    ]);
    expect(record.importantLinks.applyOnline).toBe('https://gssc.goa.gov.in/');
  });

  it('credits each fact to its page', () => {
    const page = (field: string) =>
      record.verification.evidence.filter((e) => e.field === field).map((e) => e.url.slice(-1));
    expect(page('vacancies')).toEqual(['1', '2']);
    expect(page('applicationFees.general')).toEqual(['3']);
  });

  it('reads counts from the name and from the last row of a table by department', () => {
    const page = [
      '1. | Name of post: Fixture Driver– 5 posts',
      'Sr. No. | Name of Department | Number',
      'UR | ST | SC | OBC | EWS',
      '1. | Directorate of Fixtures | 3 | 2 | 0 | 0 | 1 | 0',
      '2. | Fixture Office | 2 | 1 | 1 | 0 | 0 | 0',
      'Total | 5 | 3 | 1 | 0 | 1 | 0',
      '2. Name of post: Cook – Helper – 1 post',
      'Number of posts: 1 post(OBC- 1).',
      '(5) | The application fee will be charged as below:',
      'UR | SC/ST | OBC | PwD | EWS',
      'Level 1 to 3 of the Pay Rules | 200 | 50 | 100 | Nil | 100',
    ].join('\n');
    const r = apply({ pages: [page] });
    expect(r.totalVacancies).toBe(6);
    expect(r.vacancies).toMatchObject([
      { post: 'Fixture Driver', total: 5, general: 3, st: 1, sc: 0, obc: 1, ews: 0 },
      { post: 'Cook – Helper', total: 1, obc: 1, general: null },
    ]);
    expect(r.applicationFees).toMatchObject({ general: { amount: 200 }, st: { amount: 50 } });
    expect(r.verification.conflicts).toEqual([]);
  });

  it('reports category numbers that do not add up', () => {
    const wrong = fixture('gssc-advertisement.txt').replace('UR-13', 'UR-12').split('\f');
    const r = apply({ pages: wrong });
    expect(r.verification.status).toBe('NEEDS_REVIEW');
    expect(r.verification.conflicts.map((c) => c.field)).toEqual(['vacancies']);
  });

  it('does not add up posts when pages are missing', () => {
    const pages = fixture('gssc-advertisement.txt').split('\f');
    expect(apply({ pages, truncated: true }).totalVacancies).toBeNull();
    expect(apply({ pages, unread: [4] }).totalVacancies).toBeNull();
  });
});

describe('dates in sentences', () => {
  const end = (text: string) => apply({ pages: [text] }).importantDates.applicationEnd?.date;

  it.each([
    ['The last date for submission of online\napplications is 5th February 2099.', '2099-02-05'],
    ['Online applications are invited from 01/01/2099 to 31/01/2099 only.', '2099-01-31'],
  ])('reads %j', (text, date) => expect(end(text)).toBe(date));

  it.each([
    'The last date for submission of hard copy of the application is 05/02/2099.',
    'The last date for submission of application fee is 05/02/2099.',
    'Age is counted on the last date for receipt of applications. The office is closed on 05/02/2099.',
  ])('leaves %j alone', (text) => expect(end(text)).toBeUndefined());
});

describe('vacancy tables', () => {
  const head = 'Sr. No. | Name of Post | UR | SC | PwD | Total';

  it('joins wrapped names and follows the table to the next page', () => {
    const r = apply({
      pages: [
        [
          head,
          '1 | Fixture Clerk | 20 | 5 | 1 | 25',
          'Senior Fixture',
          'Surveyor',
          '2 | 4 | 1 | 0 | 5',
          '1',
        ].join('\n'),
        [
          '2',
          head,
          '3 | Fixture Driver | 3 | 0 | 0 | 3',
          '(Heavy Vehicle)',
          '4 | Fixture Cook | 1 | 1 | 0 | 2',
          'Total | 28 | 7 | 1 | 35',
        ].join('\n'),
      ],
    });
    expect(r.vacancies.map((v) => [v.post, v.general, v.sc, v.total])).toEqual([
      ['Fixture Clerk', 20, 5, 25],
      ['Senior Fixture Surveyor', 4, 1, 5],
      ['Fixture Driver (Heavy Vehicle)', 3, 0, 3],
      ['Fixture Cook', 1, 1, 2],
    ]);
    expect(r.totalVacancies).toBe(35);
    expect(r.verification.conflicts).toEqual([]);
  });

  it('sends a table with missing rows to a person', () => {
    const rows = ['Name of Post | UR | SC | Total', 'Fixture Clerk | 20 | 5 | 25'];
    const odd = apply({ pages: [[...rows, 'Fixture Cook | 1 | 1'].join('\n')] });
    expect(codes(odd)).toContain('TABLE_INCOMPLETE');
    const sum = apply({ pages: [[...rows, 'Total | 21 | 6 | 27'].join('\n')] });
    expect(sum.verification.conflicts.map((c) => c.field)).toContain('totalVacancies');
    for (const r of [odd, sum]) expect(r.verification.status).toBe('NEEDS_REVIEW');
  });
});

const HINDI = [
  'विज्ञापन संख्या: 05/2099',
  'आवेदन की प्रारंभिक तिथि: ०१ फ़रवरी २०९९',
  'ऑनलाइन आवेदन करने की अन्तिम तिथि: 15 मार्च 2099',
  'न्यूनतम आयु: 21 वर्ष',
  'अधिकतम आयु: 40 वर्ष',
  'वेतनमान: ₹ 25,000',
  'आवेदन शुल्क',
  'सामान्य: ₹ 500',
  'अनुसूचित जाति: ₹ 250',
  'दिव्यांग: निःशुल्क',
  'पद का नाम | सामान्य | अनुसूचित जाति | कुल',
  'कनिष्ठ लिपिक | 20 | 5 | 25',
  'सर्वेक्षक | 4 | 1 | 5',
  'योग | 24 | 6 | 30',
];
const HINDI_FACTS = {
  advertisementNumber: '05/2099',
  totalVacancies: 30,
  importantDates: {
    applicationStart: { date: '2099-02-01' },
    applicationEnd: { date: '2099-03-15' },
  },
  ageLimit: { minimum: 21, maximum: 40 },
  applicationFees: { general: { amount: 500 }, sc: { amount: 250 } },
};

describe('Hindi documents', () => {
  it('reads labels, dates, digits and tables, and quotes them as published', () => {
    const r = apply({ pages: [HINDI.join('\n')] });
    expect(r).toMatchObject(HINDI_FACTS);
    expect(r.applicationFees.ph?.amount).toBe(0);
    expect(r.salary).toBe('₹ 25,000');
    expect(r.vacancies.map((v) => [v.post, v.general, v.sc, v.total])).toEqual([
      ['कनिष्ठ लिपिक', 20, 5, 25],
      ['सर्वेक्षक', 4, 1, 5],
    ]);
    expect(r.importantDates.applicationEnd?.raw).toBe('15 मार्च 2099');
    expect(r.verification.conflicts).toEqual([]);
  });
});

describe('text recognition', { timeout: 60_000 }, () => {
  const scan = readFileSync(new URL('../fixtures/scan-hindi.png', import.meta.url));

  it('reads a scanned Hindi notice, and leaves its numbers to a person', async () => {
    const pdf = await readPdf(await makeScan(scan), limits);
    expect(pdf).toMatchObject({ problem: null, ocr: [1], unread: [] });
    const r = apply(pdf);
    expect(r).toMatchObject(HINDI_FACTS);
    expect(codes(r)).toContain('PDF_OCR');
    expect(r.verification.status).toBe('NEEDS_REVIEW');
  });

  it('reads the picture of a page typed in an old Hindi font', async () => {
    const legacy = ['vkosnu dh vafre frfFk', 'dk ds gS esa ls vkSj dh ugha', 'in dk uke'];
    const pdf = await readPdf(
      await makePdf([legacy, ['An ordinary page with enough English text to be read.']]),
      limits,
    );
    expect(pdf.ocr).toEqual([1]);
    const off = await readPdf(
      await makePdf([legacy, ['An ordinary page with enough English text to be read.']]),
      {
        ...limits,
        ocrPages: 0,
      },
    );
    expect(off).toMatchObject({ ocr: [], unread: [1] });
    expect(off.pages[0]).toBe('');
  });

  it('keeps the text it has when recognition takes too long', async () => {
    const text = 'Closing date for submission of application: 15 March 2099';
    const pages = await makePdf([[text], []]);
    const pdf = await readPdf(pages, { ...limits, ocrTimeoutMs: 1 });
    expect(pdf).toMatchObject({ problem: null, ocr: [], unread: [2] });
    expect(pdf.pages[0]).toBe(text);
  });
});
