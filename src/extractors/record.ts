import { createHash } from 'node:crypto';
import type { Category } from '../config/constants.ts';
import type { SourceConfig } from '../config/sources.ts';
import {
  DATE_FIELDS,
  FEE_FIELDS,
  LINK_FIELDS,
  type DateField,
  type LinkField,
  type Notification,
} from '../validators/notification.schema.ts';
import { parseDate } from './date.extractor.ts';
import { english } from './hindi.ts';
import { clean, isOfficialUrl } from './html.ts';

export interface Draft {
  record: Notification;
  /** Approved detail page, when the source has one. */
  detailUrl: string | null;
}

export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

const nulls = <K extends string>(keys: readonly K[]) =>
  Object.fromEntries(keys.map((k) => [k, null])) as Record<K, null>;

/** `key` is the source's own stable identifier for the item (URL path, document or vacancy number). */
export function createRecord(
  source: SourceConfig,
  category: Category,
  listingUrl: string,
  key: string,
  title: string,
): Notification {
  const cleanTitle = clean(title);
  return {
    id: `${source.id}_${sha256([source.id, category, key].join('|')).slice(0, 24)}`,
    title: cleanTitle,
    category,
    detectedCategory: detectCategory(cleanTitle),
    description: null,
    organization: source.issuer?.organization ?? null,
    department: null,
    examinationName: null,
    recruitmentName: null,
    advertisementNumber: null,
    state: source.issuer?.state ?? null,
    country: source.issuer?.country ?? null,
    recruitmentYear: null,
    totalVacancies: null,
    importantDates: nulls(DATE_FIELDS),
    applicationFees: { ...nulls(FEE_FIELDS), other: [], paymentMethods: [], exemptions: [] },
    ageLimit: {
      minimum: null,
      maximum: null,
      calculationDate: null,
      relaxation: null,
      criteria: [],
    },
    qualification: [],
    vacancies: [],
    selectionProcess: [],
    salary: null,
    payLevel: null,
    jobLocation: null,
    requiredDocuments: [],
    importantLinks: { ...nulls(LINK_FIELDS), other: [] },
    source: {
      id: source.id,
      hostname: source.hostname,
      type: source.type,
      url: listingUrl,
      listingUrl,
      fetchedAt: '',
      publishedAt: null,
    },
    extraction: { level: 'LISTING', pdf: 'NONE', missingFields: [] },
    verification: {
      status: 'DISCOVERED',
      evidenceAuthority: source.type === 'official' ? 'OFFICIAL' : 'SECONDARY',
      lastVerifiedAt: null,
      warnings: [],
      conflicts: [],
      evidence: [],
    },
    listingFingerprint: '',
    fingerprint: '',
  };
}

export function addEvidence(record: Notification, field: string, raw: string): void {
  record.verification.evidence.push({ field, raw: clean(raw), url: record.source.url });
}

export function addWarning(
  record: Notification,
  code: string,
  field: string,
  message: string,
): void {
  if (!record.verification.warnings.some((w) => w.code === code && w.field === field)) {
    record.verification.warnings.push({ code, field, message: clean(message) });
  }
}

export function addConflict(record: Notification, field: string, raws: string[]): void {
  const { conflicts, evidence } = record.verification;
  let conflict = conflicts.find((c) => c.field === field);
  if (!conflict) conflicts.push((conflict = { field, values: [] }));
  for (const raw of raws) {
    const text = clean(raw);
    if (conflict.values.some((v) => v.raw === text)) continue;
    // A value read earlier may come from another page than the one being read now.
    const url = evidence.find((e) => e.raw === text)?.url ?? record.source.url;
    conflict.values.push({ raw: text, url });
  }
}

const hasConflict = (record: Notification, field: string) =>
  record.verification.conflicts.some((c) => c.field === field);

/** Two different statements for one date leave it null and keep both, rather than picking one. */
export function setDate(record: Notification, field: DateField, raw: string): void {
  const value = parseDate(raw);
  if (!value) return;
  const path = `importantDates.${field}`;
  addEvidence(record, path, raw);
  const current = record.importantDates[field];
  if (hasConflict(record, path)) return addConflict(record, path, [raw]);
  if (current && (current.date !== value.date || current.endDate !== value.endDate)) {
    addConflict(record, path, [current.raw, raw]);
    record.importantDates[field] = null;
    return;
  }
  record.importantDates[field] ??= value;
}

export function setFee(
  record: Notification,
  field: (typeof FEE_FIELDS)[number],
  raw: string,
): void {
  const text = english(raw);
  const amounts = [...text.matchAll(/\d[\d,]*/g)].map((m) => Number(m[0].replaceAll(',', '')));
  const value = {
    amount:
      amounts.length === 1
        ? amounts[0]!
        : /^\W*(nil|no fee|free|exempted)\W*$/i.test(text)
          ? 0
          : null,
    currency: 'INR' as const,
    raw: clean(raw),
  };
  const path = `applicationFees.${field}`;
  addEvidence(record, path, raw);
  const current = record.applicationFees[field];
  if (hasConflict(record, path)) return addConflict(record, path, [raw]);
  if (current && current.amount !== value.amount) {
    addConflict(record, path, [current.raw, raw]);
    record.applicationFees[field] = null;
    return;
  }
  record.applicationFees[field] ??= value;
}

/** Only hosts on restricted public-body domains fill an official slot; others are kept apart. */
export function addLink(
  record: Notification,
  field: LinkField | null,
  label: string,
  url: string,
): void {
  const official = isOfficialUrl(url);
  const links = record.importantLinks;
  if (field && official && !links[field]) {
    links[field] = url;
    addEvidence(record, `importantLinks.${field}`, `${label}: ${url}`);
    return;
  }
  if (field && links[field] === url) return;
  if (links.other.some((l) => l.url === url && l.label === clean(label))) return;
  links.other.push({ label: clean(label), url, official });
  if (field && official) {
    addWarning(
      record,
      'MULTIPLE_LINKS',
      `importantLinks.${field}`,
      'More than one link was published; the rest are in importantLinks.other.',
    );
  } else if (field) {
    addWarning(
      record,
      'UNVERIFIED_LINK_HOST',
      `importantLinks.${field}`,
      'The link is not on a recognised government domain; see importantLinks.other.',
    );
  }
}

/** Sets number and year only when the text names exactly one "NN/YYYY", "NN - YYYY" or "NN of Year YYYY" number. */
export function setAdvertisementNumber(record: Notification, raw: string): void {
  const found = new Set(
    [
      ...raw.matchAll(
        /(?<![\d/-])(\d{1,3})(?:\s*[-/]\s*|\s+of\s+(?:year\s+)?)(20\d{2})(?![\d/-])/gi,
      ),
    ].map((m) => `${m[1]!.padStart(2, '0')}/${m[2]}`),
  );
  if (found.size === 0) return;
  addEvidence(record, 'advertisementNumber', raw);
  if (found.size > 1) {
    addWarning(
      record,
      'MULTIPLE_ADVERTISEMENTS',
      'advertisementNumber',
      `Covers several advertisements: ${[...found].join(', ')}.`,
    );
    return;
  }
  const [number] = found;
  record.advertisementNumber = number!;
  record.recruitmentYear = Number(number!.slice(-4));
}

const CATEGORY_WORDS: [Category, RegExp][] = [
  ['answer_keys', /\banswer keys?\b/i],
  ['admit_cards', /\badmit cards?\b|\bhall tickets?\b/i],
  ['results', /\bresults?\b|\bscore ?cards?\b/i],
  ['syllabus', /\bsyllabus\b/i],
  ['corrections', /\b(?:application|form) correction\b|\bcorrection (?:form|window)\b/i],
  ['merit_lists', /\bmerit list\b/i],
  ['counselling', /\bcounsell?ing\b/i],
  ['document_verification', /\bdocuments? verification\b/i],
  ['scholarships', /\bscholarships?\b/i],
  ['government_schemes', /\b(?:yojana|government scheme)\b/i],
];

/** Null unless the title names exactly one kind of notification. */
export function detectCategory(title: string): Category | null {
  const hits = CATEGORY_WORDS.filter(([, re]) => re.test(title));
  return hits.length === 1 ? hits[0]![0] : null;
}
