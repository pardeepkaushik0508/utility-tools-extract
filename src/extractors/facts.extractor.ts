import { load, type CheerioAPI } from 'cheerio';
import { z } from 'zod';
import { CATEGORIES } from '../config/constants.ts';
import {
  DATE_FIELDS,
  FEE_FIELDS,
  LINK_FIELDS,
  type Notification,
} from '../validators/notification.schema.ts';
import { parseDate } from './date.extractor.ts';
import { clean, isOfficialUrl, resolveUrl } from './html.ts';
import {
  addConflict,
  addEvidence,
  addLink,
  addWarning,
  setAdvertisementNumber,
  setDate,
  setFee,
} from './record.ts';

const TEXT_FIELDS = [
  'organization',
  'department',
  'examinationName',
  'salary',
  'payLevel',
  'jobLocation',
] as const;
const LIST_FIELDS = ['qualification', 'selectionProcess', 'requiredDocuments'] as const;
const NUMBER_FIELDS = ['totalVacancies', 'minimumAge', 'maximumAge'] as const;

export const FACT_FIELDS = [
  ...DATE_FIELDS.map((f) => `date.${f}` as const),
  ...FEE_FIELDS.map((f) => `fee.${f}` as const),
  ...LINK_FIELDS.map((f) => `link.${f}` as const),
  ...TEXT_FIELDS,
  ...LIST_FIELDS,
  ...NUMBER_FIELDS,
  'advertisementNumber',
] as const;

/** What the model may answer. It only points at text; code reads the value out of that text. */
export const pageFacts = z.object({
  category: z.enum(CATEGORIES).nullable(),
  facts: z.array(z.object({ field: z.enum(FACT_FIELDS), value: z.string(), quote: z.string() })),
});
export type PageFacts = z.infer<typeof pageFacts>;

/** Readable text of a page, one block per line, with link addresses. */
export function pageText($page: CheerioAPI, base: string): string {
  const $ = load($page.html());
  $('nav, header, footer').remove();
  for (const a of $('a[href]').toArray()) {
    const url = resolveUrl($(a).attr('href'), base);
    if (url) $(a).append(` [${url}]`);
  }
  $('td, th').append(' | ');
  $('p, li, tr, div, h1, h2, h3, h4, h5, h6, br').after('\n');
  const root = $('main').length ? $('main') : $('body');
  return root
    .text()
    .split('\n')
    .map((line) => clean(line, Infinity))
    .filter((line) => /[\p{L}\p{N}]/u.test(line))
    .join('\n');
}

const flat = (text: string) => clean(text, Infinity).toLowerCase();
const wholeNumber = (text: string) =>
  /^\d[\d,]*$/.test(text) ? Number(text.replaceAll(',', '')) : null;

/**
 * Adds facts a model pointed out. A fact counts only if its quote is on the page word for word, the
 * value is inside the quote, and the quote says more than the value (so its label can be reviewed).
 * It fills empty fields only; a disagreement with a value already read is recorded, not resolved.
 */
export function applyFacts(record: Notification, answer: PageFacts, text: string): void {
  const page = flat(text);
  const conflicted = new Set(record.verification.conflicts.map((c) => c.field));
  const hadList = new Set(LIST_FIELDS.filter((f) => record[f].length));
  if (answer.category) record.detectedCategory ??= answer.category;

  for (const { field, value: rawValue, quote } of answer.facts) {
    const value = clean(rawValue);
    const [q, v] = [flat(quote), flat(rawValue)];
    if (!v || !page.includes(q) || !q.includes(v)) continue;
    if (!/\p{L}{2,}/u.test(q.replace(v, ' '))) continue;

    const [group, name] = field.split('.') as [string, string | undefined];
    const path =
      { date: 'importantDates', fee: 'applicationFees', link: 'importantLinks' }[group] ?? field;
    const target = name ? `${path}.${name}` : path;
    if (conflicted.has(target)) continue;
    const disagree = (current: string) => addConflict(record, target, [current, quote]);
    const filled = () => {
      addEvidence(record, target, quote);
      addWarning(
        record,
        'AI_EXTRACTED',
        target,
        'Found by AI in the quoted text; confirm it against the official notice.',
      );
    };

    if (group === 'date') {
      const key = name as (typeof DATE_FIELDS)[number];
      const parsed = parseDate(value);
      const current = record.importantDates[key];
      if (!parsed?.date) continue;
      if (current?.date) {
        if (current.date !== parsed.date || current.endDate !== parsed.endDate)
          disagree(current.raw);
      } else if (!current) {
        setDate(record, key, value);
        record.importantDates[key]!.tentative ||= parseDate(quote)!.tentative;
        filled();
      }
    } else if (group === 'fee') {
      const key = name as (typeof FEE_FIELDS)[number];
      const current = record.applicationFees[key];
      if (current) {
        const amount = wholeNumber(value.replace(/[^\d,]/g, ''));
        if (current.amount !== null && amount !== null && current.amount !== amount)
          disagree(current.raw);
      } else if (/\d|nil|no fee|free|exempt/i.test(value)) {
        setFee(record, key, value);
        filled();
      }
    } else if (group === 'link') {
      const key = name as (typeof LINK_FIELDS)[number];
      const url = resolveUrl(value, record.source.url);
      if (!/^https?:/i.test(value) || !url || !isOfficialUrl(url)) continue;
      if (record.importantLinks[key]) continue;
      addLink(record, key, quote, url);
      filled();
    } else if (field === 'advertisementNumber') {
      if (record.advertisementNumber) continue;
      setAdvertisementNumber(record, value);
      if (record.advertisementNumber) filled();
    } else if ((NUMBER_FIELDS as readonly string[]).includes(field)) {
      const number = wholeNumber(value);
      if (number === null) continue;
      if (field === 'totalVacancies') {
        if (record.totalVacancies === null) {
          record.totalVacancies = number;
          filled();
        } else if (record.totalVacancies !== number) disagree(String(record.totalVacancies));
      } else {
        const key = field === 'minimumAge' ? 'minimum' : 'maximum';
        // Criteria without a number mean the limit differs between posts.
        if (number > 100 || record.ageLimit[key] !== null || record.ageLimit.criteria.length)
          continue;
        record.ageLimit[key] = number;
        filled();
      }
    } else if ((LIST_FIELDS as readonly string[]).includes(field)) {
      const key = field as (typeof LIST_FIELDS)[number];
      if (hadList.has(key)) continue;
      if (key === 'qualification') record.qualification.push({ post: null, requirement: value });
      else record[key].push(value);
      filled();
    } else {
      const key = field as (typeof TEXT_FIELDS)[number];
      if (record[key]) continue;
      record[key] = value;
      filled();
    }
  }
}
