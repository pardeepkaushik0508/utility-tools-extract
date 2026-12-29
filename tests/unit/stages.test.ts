import { describe, expect, it } from 'vitest';
import { ADAPTERS } from '../../src/adapters/index.ts';
import type { Category } from '../../src/config/constants.ts';
import { SOURCES } from '../../src/config/sources.ts';
import { parseDate } from '../../src/extractors/date.extractor.ts';
import { applyFacts, type PageFacts } from '../../src/extractors/facts.extractor.ts';
import { finalize } from '../../src/extractors/finalize.ts';
import { parseMarkup } from '../../src/extractors/html.ts';
import { createRecord } from '../../src/extractors/record.ts';

const source = SOURCES.find((s) => s.id === 'sarkariresult-com')!;
const URL_ = 'https://www.sarkariresult.com/2099/x/';
const NOW = Date.parse('2099-01-01T00:00:00Z');
const make = (category: Category, title: string) => {
  const r = createRecord(source, category, URL_, 'k', title);
  r.extraction.level = 'DETAIL';
  r.listingFingerprint = 'a'.repeat(64);
  return r;
};
const read = (category: Category, title: string, dates: string[], rest = '') => {
  const r = make(category, title);
  ADAPTERS[source.id]!.parseDetail!(
    parseMarkup(
      `<article><table><tr><td><h3>Important Dates</h3><ul>${dates.map((d) => `<li>${d}</li>`).join('')}</ul></td></tr>${rest}</table></article>`,
    ),
    r,
  );
  return finalize(r, NOW, NOW)!;
};
const day = (r: ReturnType<typeof read>, f: 'examDate' | 'resultDate' | 'admitCardDate') =>
  r.importantDates[f]?.date ?? null;
const ask = (r: ReturnType<typeof make>, ...facts: PageFacts['facts']) => {
  applyFacts(r, { category: null, facts }, facts.map((f) => f.quote).join('\n'));
  return finalize(r, NOW, NOW)!;
};
const codes = (r: ReturnType<typeof read>) => r.verification.warnings.map((w) => w.code);

describe('the stages of one recruitment', () => {
  const dates = [
    'ABC Phase I Exam Date : 17/02/2099',
    'Pre Result Declared Date : 09/03/2099',
    'Mains Admit Card Available : 14/03/2099',
    'ABC Phase II Exam Date : 22/03/2099',
    'Mains Result Available : 25/04/2099',
  ];
  it('are separate events: a record takes the dates of its own', () => {
    const mains = read('admit_cards', 'ABC Officer Mains Admit Card 2099', dates);
    expect([day(mains, 'examDate'), day(mains, 'admitCardDate')]).toEqual([
      '2099-03-22',
      '2099-03-14',
    ]);
    expect(day(read('results', 'ABC Officer Pre Result 2099', dates), 'resultDate')).toBe(
      '2099-03-09',
    );
    for (const r of [mains]) expect([...r.verification.conflicts, ...codes(r)]).toEqual([]);
  });

  it('are not guessed when neither the headline nor the page says which one is meant', () => {
    const r = read('results', 'ABC Officer Result 2099', dates);
    expect([day(r, 'examDate'), day(r, 'resultDate')]).toEqual([null, null]);
    expect(r.verification.conflicts).toEqual([]);
    // The only result date on the page is the one the result is about.
    expect(
      day(
        read('results', 'ABC Result 2099', ['CBT I Result Available : 21/03/2099']),
        'resultDate',
      ),
    ).toBe('2099-03-21');
  });

  it('two different dates for the same stage stay a contradiction', () => {
    const r = read('results', 'ABC Mains Result 2099', [
      'Mains Result Available : 25/04/2099',
      'ABC Mains Result Date : 26/04/2099',
    ]);
    expect(r.importantDates.resultDate).toBeNull();
    expect(r.verification).toMatchObject({
      status: 'NEEDS_REVIEW',
      conflicts: [{ field: 'importantDates.resultDate' }],
    });
  });
});

describe('what the page prints beside a value decides about an AI answer', () => {
  it('confirms it, or shows that it is about something else', () => {
    const r = ask(
      make('results', 'ABC Eligibility Result 2099'),
      {
        field: 'date.resultDate',
        value: '17/03/2099',
        quote: 'Eligibility Result Available : 17/03/2099',
      },
      { field: 'fee.general', value: '25/-', quote: 'General (UR) / OBC / EWS : 25/-' },
      { field: 'fee.ph', value: '25/-', quote: 'PH (Divyang) : 25/-' },
      // Wrong fields, as answered in production.
      { field: 'fee.sc', value: '400/-', quote: 'SC / ST Fee Refund : 400/-' },
      {
        field: 'date.correctionStart',
        value: '18/03/2099',
        quote: 'Exam City Available : 18/03/2099',
      },
      {
        field: 'date.notificationRelease',
        value: '24 March 2099',
        quote: 'Post Date / Update : 24 March 2099',
      },
      {
        field: 'department',
        value: 'ABC Board Clerk Recruitment 2099',
        quote: 'Name: ABC Board Clerk Recruitment 2099',
      },
    );
    expect(r).toMatchObject({
      department: null,
      importantDates: {
        resultDate: { date: '2099-03-17' },
        correctionStart: null,
        notificationRelease: null,
      },
      applicationFees: { general: { amount: 25 }, ph: { amount: 25 }, sc: null },
    });
    expect(new Set(codes(r))).toEqual(new Set(['AI_LABELLED']));
    expect(r.verification.status).not.toBe('NEEDS_REVIEW');
  });

  it('still leaves a value without a known label to a person', () => {
    const r = ask(make('results', 'ABC Result 2099'), {
      field: 'date.correctionStart',
      value: '18/03/2099',
      quote: 'Window from 18/03/2099',
    });
    expect(codes(r)).toEqual(['AI_EXTRACTED']);
    expect(r.verification.status).toBe('NEEDS_REVIEW');
  });

  it('does not contradict a window with its own words', () => {
    const r = make('latest_jobs', 'ABC Form 2099');
    r.importantDates.correctionStart = { ...parseDate('20 May 2099')!, raw: '20-21 May 2099' };
    ask(r, {
      field: 'date.correctionStart',
      value: '20-21 May 2099',
      quote: 'Correction Date : 20-21 May 2099',
    });
    expect(r.verification.conflicts).toEqual([]);
  });
});

describe('several days', () => {
  it('are not taken for the last of them', () => {
    expect(parseDate('14, 16, 22, 26 October 2099')).toMatchObject({ date: null });
    expect(parseDate('09, 16 & 17 Jan 2099')).toMatchObject({ date: null });
    expect(parseDate('17/01/2099 upto 06:00 PM')).toMatchObject({ date: '2099-01-17' });
  });
});

describe('vacancy tables', () => {
  const head = '<tr><td><h2>Vacancy Details Total : 30 Post</h2></td></tr>';
  const table = (header: string[], ...rows: string[]) =>
    `${head}<tr>${header.map((h) => `<td>${h}</td>`).join('')}</tr>${rows.map((r) => `<tr>${r}</tr>`).join('')}`;
  const posts = (rest: string) =>
    read('results', 'ABC Result 2099', ['Result Date : 01/02/2099'], rest);

  it('do not count the row for the whole recruitment as a post', () => {
    const r = posts(
      table(
        ['Post Name', 'UR', 'Total'],
        '<td>All of ABC</td><td>30</td><td>30</td>',
        '<td>A</td><td>10</td><td>10</td>',
        '<td>B</td><td>20</td><td>20</td>',
      ),
    );
    expect(r).toMatchObject({ totalVacancies: 30, verification: { conflicts: [] } });
    expect(r.vacancies.map((v) => v.post)).toEqual(['A', 'B']);
  });

  it('keep posts whose row begins under a cell of the row above', () => {
    const r = posts(
      table(
        ['Post Name', 'Branch', 'Total'],
        '<td rowspan="2">Teacher</td><td>Boys</td><td>10</td>',
        '<td>Girls</td><td>20</td>',
      ),
    );
    expect(r.vacancies.map((v) => [v.post, v.total])).toEqual([
      ['Teacher', 10],
      ['Teacher', 20],
    ]);
    expect(r).toMatchObject({ totalVacancies: 30, verification: { conflicts: [] } });
  });

  it('that do not add up to the stated total stay a contradiction', () => {
    const r = posts(
      table(['Post Name', 'Total'], '<td>A</td><td>10</td>', '<td>B</td><td>21</td>'),
    );
    expect(r.verification).toMatchObject({
      status: 'NEEDS_REVIEW',
      conflicts: [{ field: 'totalVacancies' }],
    });
  });
});
