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
import {
  dateFieldOf,
  feeFieldsOf,
  ISSUER_WORDS,
  linkFieldOf,
  ofThisStage,
} from './detail.extractor.ts';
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

const fact = z.object({ field: z.enum(FACT_FIELDS), value: z.string(), quote: z.string() });
/** What the model may answer. It only points at text; code reads the value out of that text. */
export const pageFacts = z.object({
  category: z.enum(CATEGORIES).nullable(),
  facts: z.array(fact),
});
/** What is stored: `confirmed` when two providers independently gave the same value for the field. */
export const storedFacts = pageFacts.extend({
  facts: z.array(fact.extend({ confirmed: z.boolean().optional() })),
});
export type PageFacts = z.infer<typeof storedFacts>;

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

const isStated = ({ value, quote }: { value: string; quote: string }, page: string) =>
  !!flat(value) && page.includes(flat(quote)) && flat(quote).includes(flat(value));

/** What the quoted line says beside the value, such as "Mains Exam Date :". */
const labelOf = ({ value, quote }: { value: string; quote: string }) => {
  const at = flat(quote).indexOf(flat(value));
  const line = clean(quote, Infinity);
  return `${line.slice(0, at)} ${line.slice(at + clean(value, Infinity).length)}`;
};
const NUMBER_LABELS: Record<string, RegExp> = {
  totalVacancies: /\btotal\b/i,
  minimumAge: /\bminimum age\b/i,
  maximumAge: /\bmaximum age\b/i,
};

/**
 * Whether the page itself names the field beside the value. NAMED: the words printed there are ones the parsers know
 * for this field, so the page confirms the model. OTHER: they name something else, so the model is wrong.
 */
function labelled(field: string, fact: { value: string; quote: string }): 'NAMED' | 'OTHER' | null {
  const label = labelOf(fact);
  const [group, name] = field.split('.') as [string, string | undefined];
  if (group === 'date' || group === 'link') {
    const read = group === 'date' ? dateFieldOf(label) : linkFieldOf(label);
    return read === name ? 'NAMED' : read ? 'OTHER' : null;
  }
  if (group === 'fee') {
    const read = feeFieldsOf(label);
    if (!read.length && /refund|correction|late|after/i.test(label)) return 'OTHER';
    return read.some((f) => f === name) ? 'NAMED' : null;
  }
  if (field in NUMBER_LABELS) return NUMBER_LABELS[field]!.test(label) ? 'NAMED' : null;
  // A headline names a recruitment, not the ministry or the body behind it.
  if (field === 'department' || field === 'organization') {
    const headline = /\b(?:recruitment|exam(?:ination)?|online form|cen|20\d\d)\b/i;
    if (headline.test(fact.value) || !ISSUER_WORDS.test(fact.value)) return 'OTHER';
  }
  if (field === 'examinationName') {
    if (parseDate(fact.value)?.date) return 'OTHER';
    return /name of (?:the )?(?:post|exam)/i.test(label) ? 'NAMED' : null;
  }
  return null;
}

/** False when the model gave facts and none of them is in the text: it made them up. */
export function isGrounded(answer: PageFacts, text: string): boolean {
  const page = flat(text);
  return !answer.facts.length || answer.facts.some((f) => isStated(f, page));
}

/** Joins the answers of two providers. Where they differ both stay, and become a conflict. */
export function combine(first: PageFacts, second: PageFacts): PageFacts {
  const same = (a: PageFacts['facts'][number], b: PageFacts['facts'][number]) =>
    a.field === b.field &&
    (flat(a.value) === flat(b.value) ||
      (a.field.startsWith('date.') &&
        parseDate(a.value)?.date != null &&
        parseDate(a.value)?.date === parseDate(b.value)?.date &&
        parseDate(a.value)?.endDate === parseDate(b.value)?.endDate));
  return {
    category: first.category === second.category ? first.category : null,
    facts: [
      ...first.facts.map((f) => ({ ...f, confirmed: second.facts.some((g) => same(f, g)) })),
      ...second.facts.filter((g) => !first.facts.some((f) => same(f, g))),
    ],
  };
}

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

  // The dates of another stage are no other version of this one's.
  const dated = answer.facts.flatMap((fact) =>
    fact.field.startsWith('date.')
      ? [
          {
            fact,
            field: fact.field.slice(5) as (typeof DATE_FIELDS)[number],
            label: labelOf(fact),
            value: fact.value,
          },
        ]
      : [],
  );
  const thisStage = new Set(ofThisStage(record, dated).map((d) => d.fact));

  for (const fact of answer.facts) {
    const { field, value: rawValue, quote, confirmed } = fact;
    const value = clean(rawValue);
    const [q, v] = [flat(quote), flat(rawValue)];
    if (!v || !page.includes(q) || !q.includes(v)) continue;
    if (!/\p{L}{2,}/u.test(q.replace(v, ' '))) continue;
    const named = labelled(field, fact);
    if (named === 'OTHER' || (field.startsWith('date.') && !thisStage.has(fact))) continue;

    const [group, name] = field.split('.') as [string, string | undefined];
    const path =
      { date: 'importantDates', fee: 'applicationFees', link: 'importantLinks' }[group] ?? field;
    const target = name ? `${path}.${name}` : path;
    if (conflicted.has(target)) continue;
    const disagree = (current: string) => addConflict(record, target, [current, quote]);
    const filled = () => {
      addEvidence(record, target, quote);
      if (confirmed)
        addWarning(
          record,
          'AI_CONFIRMED',
          target,
          'Two AI providers independently found this value in the quoted text.',
        );
      else if (named)
        addWarning(
          record,
          'AI_LABELLED',
          target,
          'Found by AI; the words printed beside the value name this field.',
        );
      else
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
        // "20-21 May" is stored as the first and last day of a window: the same words are no disagreement.
        if (flat(current.raw) === v) continue;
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
      // The page's own reader has seen this link and filed it under what its label says.
      if (record.importantLinks.other.some((l) => l.url === url)) continue;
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
