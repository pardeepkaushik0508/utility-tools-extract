import type { DateValue } from '../validators/notification.schema.ts';
import { english } from './hindi.ts';
import { clean } from './html.ts';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH =
  '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
const DAY = '(\\d{1,2})(?:st|nd|rd|th)?';

const iso = (y: string, m: number, d: string): string | null => {
  const value = `${y}-${String(m).padStart(2, '0')}-${d.padStart(2, '0')}`;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value) ? value : null;
};
const month = (name: string) => MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;

// Numeric dates are day-first, the Indian government convention.
const PATTERNS: [RegExp, (m: string[]) => string | null][] = [
  [
    new RegExp(`\\b${DAY}\\s+${MONTH},?\\s+(\\d{4})\\b`, 'gi'),
    (m) => iso(m[3]!, month(m[2]!), m[1]!),
  ],
  [
    new RegExp(`\\b${MONTH}\\s+${DAY},?\\s+(\\d{4})\\b`, 'gi'),
    (m) => iso(m[3]!, month(m[1]!), m[2]!),
  ],
  [/\b(\d{4})-(\d{2})-(\d{2})\b/g, (m) => iso(m[1]!, Number(m[2]), m[3]!)],
  [/\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})\b/g, (m) => iso(m[3]!, Number(m[2]), m[1]!)],
];

/**
 * Reads one date or one date range. Anything else (no date, several unrelated dates, an impossible
 * or reversed date) yields nulls with the original text kept, never a guess.
 */
export function parseDate(input: string): DateValue | null {
  const raw = clean(input);
  if (!raw) return null;
  const value: DateValue = {
    date: null,
    endDate: null,
    dateTime: null,
    raw,
    tentative: /tentative|expected|likely|proposed|provisional|approx|संभावित|सम्भावित/i.test(raw),
  };

  const text = english(raw)
    .replace(/[–—−]/g, '-')
    .replace(/\s+to\s+/gi, ' - ')
    // "09 - 15 September 2026" and "30 April - 2 May 2026": complete the first half.
    .replace(
      new RegExp(`\\b${DAY}\\s*-\\s*(?=${DAY}\\s+${MONTH},?\\s+(\\d{4}))`, 'gi'),
      '$1 $3 $4 - ',
    )
    .replace(
      new RegExp(`\\b${DAY}\\s+${MONTH}\\s*-\\s*(?=${DAY}\\s+${MONTH},?\\s+(\\d{4}))`, 'gi'),
      '$1 $2 $5 - ',
    );

  const found: { at: number; end: number; date: string | null }[] = [];
  for (const [pattern, build] of PATTERNS) {
    for (const m of text.matchAll(pattern)) {
      const at = m.index;
      const end = at + m[0].length;
      if (!found.some((f) => at < f.end && end > f.at)) found.push({ at, end, date: build(m) });
    }
  }
  found.sort((a, b) => a.at - b.at);
  const [first, second] = found;
  if (!first?.date || found.length > 2) return value;
  // "14, 16, 22 October 2026" is several days, not the last of them.
  if (/(?<![\d:.])\d{1,2}(?:st|nd|rd|th)?\s*(?:,|&|\band\b)\s*$/i.test(text.slice(0, first.at)))
    return value;

  if (!second) {
    value.date = first.date;
    const time = /\b(\d{1,2}):(\d{2})\s*(am|pm)?\b/i.exec(text.slice(first.end));
    if (time) {
      let hour = Number(time[1]);
      const half = time[3]?.toLowerCase();
      if (half) hour = (hour % 12) + (half === 'pm' ? 12 : 0);
      if (hour < 24 && Number(time[2]) < 60) {
        // Sources state Indian local time; India has one zone and no daylight saving.
        value.dateTime = `${first.date}T${String(hour).padStart(2, '0')}:${time[2]}:00+05:30`;
      }
    }
  } else if (
    second.date &&
    /^\s*-\s*$/.test(text.slice(first.end, second.at)) &&
    second.date >= first.date
  ) {
    value.date = first.date;
    value.endDate = second.date;
  }
  return value;
}
