import { addConflict } from '../extractors/record.ts';
import type { Notification } from '../validators/notification.schema.ts';

export type ChangeType = 'NEW' | 'UPDATED' | 'UNCHANGED' | 'DUPLICATE' | 'NEEDS_REVIEW';
export interface Known {
  fingerprint: string;
  listingFingerprint: string;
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
