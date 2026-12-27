import { addConflict } from '../extractors/record.ts';
import type { Notification } from '../validators/notification.schema.ts';
import { isComplete } from './coverage.ts';

export type ChangeType = 'NEW' | 'UPDATED' | 'UNCHANGED' | 'DUPLICATE' | 'NEEDS_REVIEW';
/** What a listing entry is, next to everything already stored. */
export type ListingKind =
  | 'NEW_RECORD'
  | 'UNCHANGED_RECORD'
  | 'POSSIBLY_UPDATED'
  | 'CACHED_DETAIL_AVAILABLE'
  | 'CROSS_SOURCE_DUPLICATE'
  | 'NEW_RECRUITMENT_STAGE';
export interface Known {
  fingerprint: string;
  listingFingerprint: string;
}

/** Words that name the kind of notice or fill up the headline, not the recruitment. */
const NOTICE_WORDS =
  /\b(?:admit cards?|hall tickets?|answer keys?|score ?cards?|results?|syllabus|notifications?|recruitments?|vacanc(?:y|ies)|online|offline|forms?|apply|application|admissions?|exam(?:ination)?s?|city|details?|dates?|download|link|out|released|declared|available|check|various|for|of|the|and|in|with|by|to|\d[\d,]* ?posts?|posts?)\b/g;

/**
 * The words and years by which a headline names its recruitment, in a fixed order; null when that is
 * too little to go by. Stage words such as Pre, Mains, Phase II, Final or Re-Open stay in, so notices
 * that may differ are never taken for the same.
 */
export function recruitmentKey(r: Notification): string | null {
  const words = r.title
    .toLowerCase()
    .replace(NOTICE_WORDS, ' ')
    .match(/[\p{L}\p{M}\p{N}]+/gu);
  const unique = [...new Set(words)].sort();
  const names = unique.filter((w) => /\p{L}/u.test(w));
  return names.length >= 2 && unique.some((w) => /^20\d\d$/.test(w)) ? unique.join(' ') : null;
}

const sameRecruitment = (a: Notification, b: Notification) =>
  !a.advertisementNumber ||
  !b.advertisementNumber ||
  a.advertisementNumber === b.advertisementNumber;

/**
 * Compares one entry with its own stored version and with the `related` records: those of the same
 * detail page, and those of the same recruitment from any source.
 */
export function classifyListing(
  listing: Notification,
  detailUrl: string | null,
  previous: Notification | undefined,
  related: { record: Notification; detailUrl: string | null }[],
  hasSavedPage: boolean,
): ListingKind {
  if (previous)
    return previous.listingFingerprint === listing.listingFingerprint
      ? 'UNCHANGED_RECORD'
      : 'POSSIBLY_UPDATED';
  const samePage = (r: (typeof related)[number]) => !!detailUrl && r.detailUrl === detailUrl;
  const others = related.filter((r) => samePage(r) || sameRecruitment(r.record, listing));
  const duplicate = others.some(
    ({ record: r }) =>
      r.source.id !== listing.source.id &&
      r.category === listing.category &&
      r.extraction.level === 'DETAIL' &&
      isComplete(r) &&
      // An official notice is worth reading even if an aggregator had it first.
      (r.source.type === 'official' || listing.source.type === 'secondary'),
  );
  if (duplicate) return 'CROSS_SOURCE_DUPLICATE';
  if (others.some((r) => r.record.category !== listing.category || samePage(r)))
    return 'NEW_RECRUITMENT_STAGE';
  return hasSavedPage ? 'CACHED_DETAIL_AVAILABLE' : 'NEW_RECORD';
}

/** A listing-only record is compared with the listing the known version came from, not its detail. */
export function compareWithKnown(r: Notification, known: Known | undefined): ChangeType {
  const same =
    known &&
    (r.extraction.level === 'DETAIL'
      ? known.fingerprint === r.fingerprint
      : known.listingFingerprint === r.listingFingerprint);
  if (same) return 'UNCHANGED';
  if (r.verification.status === 'NEEDS_REVIEW') return 'NEEDS_REVIEW';
  return known ? 'UPDATED' : 'NEW';
}

const organizationKey = (name: string) =>
  name
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .replace(/[^a-z0-9]/g, '');

function matchKeys(r: Notification): string[] {
  const keys: string[] = [];
  if (r.organization && r.advertisementNumber) {
    keys.push(`${r.category}|${organizationKey(r.organization)}|${r.advertisementNumber}`);
  }
  // A document (path beyond "/") identifies a notice; a bare portal address does not.
  for (const field of ['notificationPdf', 'result', 'answerKey'] as const) {
    const url = r.importantLinks[field];
    if (url && /\.pdf$|\/file\//i.test(new URL(url).pathname)) keys.push(`${r.category}|${url}`);
  }
  return keys;
}

const value = (v: unknown): string | null =>
  v === null ? null : typeof v === 'object' && 'date' in v ? String(v.date) : JSON.stringify(v);

/**
 * Pairs secondary records with the official record of the same notice. Both are kept: the secondary
 * is reported as a duplicate, and any disagreement is recorded on both. A key shared by several
 * records of one source (one advertisement, many posts) is ambiguous and never matched.
 */
export function reconcile(records: Notification[]): Map<string, string> {
  const index = new Map<string, Notification[]>();
  for (const r of records) {
    for (const k of matchKeys(r)) index.set(k, [...(index.get(k) ?? []), r]);
  }
  const duplicateOf = new Map<string, string>();
  for (const group of index.values()) {
    const official = group.filter((r) => r.source.type === 'official');
    const secondary = group.filter((r) => r.source.type === 'secondary');
    if (official.length !== 1 || secondary.length !== 1) continue;
    const [a, b] = [official[0]!, secondary[0]!];
    if (duplicateOf.has(b.id)) continue;
    duplicateOf.set(b.id, a.id);
    const pairs: [string, unknown, unknown][] = [
      ['totalVacancies', a.totalVacancies, b.totalVacancies],
      ...Object.entries(a.importantDates).map(([k, v]): [string, unknown, unknown] => [
        `importantDates.${k}`,
        v,
        b.importantDates[k as keyof typeof b.importantDates],
      ]),
    ];
    for (const [field, x, y] of pairs) {
      const [left, right] = [value(x), value(y)];
      if (left === null || right === null || left === right) continue;
      for (const r of [a, b]) {
        addConflict(r, field, []);
        r.verification.conflicts
          .find((c) => c.field === field)!
          .values.push(
            { raw: `${a.source.id}: ${left}`, url: a.source.url },
            { raw: `${b.source.id}: ${right}`, url: b.source.url },
          );
        r.verification.status = 'NEEDS_REVIEW';
      }
    }
  }
  return duplicateOf;
}
