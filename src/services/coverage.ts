import { CATEGORIES, type Category } from '../config/constants.ts';
import type { Notification } from '../validators/notification.schema.ts';

const hasDeadline = (r: Notification) => !!r.importantDates.applicationEnd?.date;
const hasDocument = ({ importantLinks: l }: Notification) => !!(l.notificationPdf ?? l.applyOnline);
const application = (r: Notification) => hasDeadline(r) && hasDocument(r);

/** What a reader needs at the very least. Other categories need an official document or page link. */
const ESSENTIAL: Partial<Record<Category, (r: Notification) => boolean>> = {
  latest_jobs: application,
  recruitment: application,
  admissions: application,
  scholarships: application,
  government_schemes: application,
  exam_notifications: application,
  results: (r) => !!r.importantLinks.result,
  // The card itself is often on the exam company's server; then the body's own notice about it counts. Job-news sites
  // also list "Exam Date" and "Exam City" here: no card is out yet, so the date or its notice is the news.
  admit_cards: (r) =>
    !!r.importantLinks.admitCard ||
    r.importantLinks.other.some(
      (l) => l.official && /\b(?:admit card|exam (?:date|city))\b/i.test(l.label),
    ) ||
    (/\bexam (?:date|city)\b/i.test(r.title) &&
      !!(r.importantDates.examDate?.date ?? r.importantLinks.notificationPdf)),
  answer_keys: (r) => !!r.importantLinks.answerKey,
  syllabus: (r) => !!r.importantLinks.syllabus,
  corrections: (r) => !!(r.importantDates.correctionEnd?.date ?? r.importantLinks.correction),
  exam_dates: (r) => !!r.importantDates.examDate?.date,
  counselling: (r) => !!r.importantDates.counsellingDate?.date,
  merit_lists: (r) => !!(r.importantLinks.result ?? r.importantLinks.notificationPdf),
};

export const isComplete = (r: Notification): boolean =>
  r.verification.conflicts.length === 0 &&
  (
    ESSENTIAL[r.category] ??
    (({ importantLinks: l }: Notification) => !!(l.notificationPdf ?? l.officialWebsite))
  )(r);

export interface CoverageRow {
  category: Category;
  status: string;
  level: string;
  complete: boolean;
  n: number;
  ai: number;
}

export function coverage(rows: CoverageRow[]) {
  const byCategory = Object.fromEntries(
    CATEGORIES.map((c) => [c, { records: 0, complete: 0, withDetails: 0 }]),
  ) as Record<Category, { records: number; complete: number; withDetails: number }>;
  const byStatus: Record<string, number> = {};
  let total = 0;
  let complete = 0;
  for (const { category, status, level, complete: isWhole, n } of rows) {
    const entry = byCategory[category];
    total += n;
    entry.records += n;
    if (level === 'DETAIL') entry.withDetails += n;
    if (isWhole) {
      entry.complete += n;
      complete += n;
    }
    byStatus[status] = (byStatus[status] ?? 0) + n;
  }
  return { total, complete, pending: total - complete, byStatus, byCategory };
}

const lastDay = (d: { date: string | null; endDate: string | null } | null) =>
  d ? (d.endDate ?? d.date) : null;
export const deadlines = (r: Notification): string[] =>
  [r.importantDates.applicationEnd, r.importantDates.feeDeadline]
    .map(lastDay)
    .filter((d) => d !== null);
export const lastDeadline = (r: Notification): string | null => deadlines(r).sort().at(-1) ?? null;
