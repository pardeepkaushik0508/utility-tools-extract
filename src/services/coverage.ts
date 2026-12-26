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
  exam_notifications: application,
  results: (r) => !!r.importantLinks.result,
  admit_cards: (r) => !!r.importantLinks.admitCard,
  answer_keys: (r) => !!r.importantLinks.answerKey,
  syllabus: (r) => !!r.importantLinks.syllabus,
  corrections: (r) => !!(r.importantDates.correctionEnd?.date ?? r.importantLinks.correction),
  exam_dates: (r) => !!r.importantDates.examDate?.date,
  counselling: (r) => !!r.importantDates.counsellingDate?.date,
};

export const isComplete = (r: Notification): boolean =>
  r.verification.conflicts.length === 0 &&
  (
    ESSENTIAL[r.category] ??
    (({ importantLinks: l }: Notification) => !!(l.notificationPdf ?? l.officialWebsite))
  )(r);

export function coverage(records: Notification[]) {
  const byCategory = Object.fromEntries(
    CATEGORIES.map((c) => [c, { records: 0, complete: 0, withDetails: 0 }]),
  ) as Record<Category, { records: number; complete: number; withDetails: number }>;
  const byStatus: Record<string, number> = {};
  let complete = 0;
  for (const r of records) {
    const entry = byCategory[r.category];
    entry.records++;
    if (r.extraction.level === 'DETAIL') entry.withDetails++;
    if (isComplete(r)) {
      entry.complete++;
      complete++;
    }
    byStatus[r.verification.status] = (byStatus[r.verification.status] ?? 0) + 1;
  }
  return {
    total: records.length,
    complete,
    pending: records.length - complete,
    byStatus,
    byCategory,
  };
}
