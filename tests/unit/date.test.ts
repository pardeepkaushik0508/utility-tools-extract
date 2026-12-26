import { describe, expect, it } from 'vitest';
import { parseDate } from '../../src/extractors/date.extractor.ts';

describe('parseDate', () => {
  it.each([
    ['24 April 2026', '2026-04-24', null],
    ['1st Sept 2026', '2026-09-01', null],
    ['December 23, 2026', '2026-12-23', null],
    ['18/12/2026', '2026-12-18', null],
    ['05-01-2027', '2027-01-05', null],
    ['2026-07-03', '2026-07-03', null],
    ['23 December 2026 Available Now', '2026-12-23', null],
    ['09 – 15 September 2026', '2026-09-09', '2026-09-15'],
    ['30 April - 2 May 2026', '2026-04-30', '2026-05-02'],
    ['30 December 2026 to 2 January 2027', '2026-12-30', '2027-01-02'],
  ])('reads %s', (raw, date, endDate) => {
    expect(parseDate(raw)).toMatchObject({ date, endDate });
  });

  it.each([
    'Notify Soon',
    'September 2026',
    '31 February 2026',
    '15 September - 9 September 2026',
    '15 May 2026 Extended 20 May 2026',
    '1 May 2026, 2 May 2026, 3 May 2026',
    '32/13/2026',
  ])('refuses to guess %s but keeps the text', (raw) => {
    expect(parseDate(raw)).toMatchObject({ date: null, endDate: null, raw });
  });

  it('applies the Indian time zone to a stated time', () => {
    expect(parseDate('5 Jan 2027, 06:00 PM')?.dateTime).toBe('2027-01-05T18:00:00+05:30');
    expect(parseDate('5 Jan 2027, 12:15 AM')?.dateTime).toBe('2027-01-05T00:15:00+05:30');
    expect(parseDate('5 Jan 2027')?.dateTime).toBeNull();
  });

  it('marks tentative dates and returns null for nothing', () => {
    expect(parseDate('10 May 2026 (Tentative)')).toMatchObject({
      date: '2026-05-10',
      tentative: true,
    });
    expect(parseDate('  ')).toBeNull();
  });
});
