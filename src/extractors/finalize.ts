import { notificationSchema, type Notification } from '../validators/notification.schema.ts';
import type { Category } from '../config/constants.ts';
import { isComplete } from '../services/coverage.ts';
import { addConflict, addWarning, detectCategory, sha256 } from './record.ts';

/** Listings that legitimately mix every kind of notice, so a specific title is not a contradiction. */
const MIXED: readonly Category[] = ['notifications', 'job_updates', 'exam_notifications'];
/**
 * A job-news homepage has few sections and files these under the nearest one. There the title is the better witness;
 * in an official list, which is made for one kind of notice, it is a contradiction.
 */
const NEAREST: Partial<Record<Category, readonly Category[]>> = {
  admissions: ['counselling', 'scholarships'],
  latest_jobs: ['corrections'],
};
const EXPIRING: readonly Category[] = [
  'latest_jobs',
  'recruitment',
  'exam_notifications',
  'admissions',
  'corrections',
  'scholarships',
  'government_schemes',
];
/** Warnings that make a record unsafe to use without a person looking at it. */
const REVIEW_CODES = new Set([
  'CATEGORY_MISMATCH',
  'CHRONOLOGY',
  'CATEGORY_UNCONFIRMED',
  'AMBIGUOUS_LABEL',
  'DATE_UNPARSED',
  'AI_EXTRACTED',
  'PDF_UNREADABLE',
  'PDF_OCR',
  'TABLE_INCOMPLETE',
  'AGE_ORDER',
]);

/** "Before exam", "Notified soon": for these the wording is the news, and UtilityTools shows it as it stands. */
const ANNOUNCED = new Set(
  ['examDate', 'admitCardDate', 'answerKeyDate', 'resultDate'].map((d) => `importantDates.${d}`),
);
const needsReview = ({ code, field }: { code: string; field: string }) =>
  REVIEW_CODES.has(code) && !(code === 'DATE_UNPARSED' && ANNOUNCED.has(field));

export const todayInIndia = (now: number) =>
  new Date(now + 5.5 * 3600_000).toISOString().slice(0, 10);

function checkDates(r: Notification): void {
  const d = r.importantDates;
  for (const [field, value] of Object.entries(d)) {
    if (value && !value.date) {
      addWarning(
        r,
        'DATE_UNPARSED',
        `importantDates.${field}`,
        'The published text is not one clear date; see raw.',
      );
    } else if (value?.tentative) {
      addWarning(
        r,
        'DATE_TENTATIVE',
        `importantDates.${field}`,
        'The source marks this date as tentative.',
      );
    }
  }
  const order = [
    ['applicationStart', 'applicationEnd'],
    ['applicationStart', 'feeDeadline'],
    ['correctionStart', 'correctionEnd'],
    ['applicationEnd', 'examDate'],
    ['admitCardDate', 'examDate'],
    ['examDate', 'answerKeyDate'],
    ['examDate', 'resultDate'],
  ] as const;
  for (const [before, after] of order) {
    const a = d[before]?.date;
    const b = d[after]?.endDate ?? d[after]?.date;
    if (a && b && a > b) {
      addWarning(
        r,
        'CHRONOLOGY',
        `importantDates.${before}`,
        `${before} ${a} is later than ${after} ${b}.`,
      );
    }
  }
}

function checkVacancies(r: Notification): void {
  const totals = r.vacancies.map((v) => v.total);
  if (totals.length && totals.every((t) => t !== null)) {
    const sum = totals.reduce((a, b) => a + b, 0);
    if (r.totalVacancies !== null && sum !== r.totalVacancies) {
      addConflict(r, 'totalVacancies', [
        `Stated total: ${r.totalVacancies}`,
        `Post-wise sum: ${sum}`,
      ]);
      r.totalVacancies = null;
    }
  }
  for (const v of r.vacancies) {
    const parts = [v.general, v.obc, v.ews, v.sc, v.st];
    if (v.total === null || parts.some((p) => p === null)) continue;
    const sum = [...parts, ...v.other.map((o) => o.count)].reduce<number>(
      (a, b) => a + (b ?? 0),
      0,
    );
    if (sum !== v.total) {
      addConflict(r, 'vacancies', [
        `${v.post} total: ${v.total}`,
        `${v.post} category sum: ${sum}`,
      ]);
    }
  }
}

function missingFields(r: Notification): string[] {
  const missing: string[] = [];
  const visit = (value: unknown, path: string) => {
    if (value === null || (Array.isArray(value) && value.length === 0)) missing.push(path);
  };
  const { importantDates, applicationFees, ageLimit, importantLinks } = r;
  for (const key of [
    'description',
    'organization',
    'department',
    'examinationName',
    'recruitmentName',
    'advertisementNumber',
    'state',
    'country',
    'recruitmentYear',
    'totalVacancies',
    'qualification',
    'vacancies',
    'selectionProcess',
    'salary',
    'payLevel',
    'jobLocation',
    'requiredDocuments',
  ] as const) {
    visit(r[key], key);
  }
  for (const [name, group] of Object.entries({
    importantDates,
    applicationFees,
    ageLimit,
    importantLinks,
  })) {
    for (const [key, value] of Object.entries(group)) {
      if (!['other', 'exemptions', 'criteria'].includes(key)) visit(value, `${name}.${key}`);
    }
  }
  return missing;
}

/** Facts and open doubts only: retrieval time and expiry must not make an unchanged record look updated. */
function fingerprintOf(r: Notification): string {
  const { extraction, verification, source, listingFingerprint, fingerprint, ...facts } = r;
  void [listingFingerprint, fingerprint];
  const known: unknown[] = [facts, source.url, source.publishedAt, verification.conflicts];
  // A doubt that arose or was settled is news to the receiver, even if no fact changed.
  if (extraction.level === 'DETAIL')
    known.push(
      verification.warnings
        .filter(needsReview)
        .map((w) => `${w.code} ${w.field}`)
        .sort(),
    );
  return sha256(JSON.stringify(known));
}

/** Official and complete is as far as this service goes; confirming the facts is a person's job. */
function progress(r: Notification): Notification['verification']['status'] {
  if (r.extraction.level === 'LISTING') return 'DISCOVERED';
  if (!isComplete(r)) return 'PARTIAL';
  return r.verification.evidenceAuthority === 'OFFICIAL' ? 'PENDING_VERIFICATION' : 'EXTRACTED';
}

/** Validates a record and derives status and fingerprints. Returns null if it breaks the schema. */
export function finalize(
  input: Notification,
  fetchedAt: number,
  now = Date.now(),
): Notification | null {
  const r = structuredClone(input);
  r.source.fetchedAt = new Date(fetchedAt).toISOString();
  // Only what the title itself says: AI also guesses a category from the text, where a selection list reads as a recruitment.
  const titled = r.detectedCategory && detectCategory(r.title);
  const nearest = r.source.type === 'secondary' && NEAREST[r.category]?.includes(titled!);
  if (titled && titled !== r.category && nearest) {
    addWarning(
      r,
      'CATEGORY_BY_TITLE',
      'category',
      `Listed under ${r.category}; its title names ${titled}.`,
    );
  } else if (titled && titled !== r.category && !MIXED.includes(r.category)) {
    addWarning(
      r,
      'CATEGORY_MISMATCH',
      'category',
      `Listed under ${r.category}, but the title reads as ${titled}.`,
    );
  }
  checkDates(r);
  checkVacancies(r);
  const { minimum, maximum } = r.ageLimit;
  if (minimum !== null && maximum !== null && minimum > maximum)
    addWarning(r, 'AGE_ORDER', 'ageLimit', 'The minimum age is above the maximum age.');
  r.extraction.missingFields = missingFields(r);

  const end = r.importantDates.applicationEnd;
  const { warnings, conflicts } = r.verification;
  if (conflicts.length || warnings.some(needsReview)) {
    r.verification.status = 'NEEDS_REVIEW';
  } else if (
    EXPIRING.includes(r.category) &&
    end?.date &&
    (end.endDate ?? end.date) < todayInIndia(now)
  ) {
    r.verification.status = 'EXPIRED';
  } else {
    r.verification.status = progress(r);
  }

  r.fingerprint = fingerprintOf(r);
  if (r.extraction.level === 'LISTING') r.listingFingerprint = r.fingerprint;
  const result = notificationSchema.safeParse(r);
  return result.success ? result.data : null;
}
