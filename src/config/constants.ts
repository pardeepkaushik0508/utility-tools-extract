export const SERVICE_NAME = 'utilitytools-data-extract';
export const API_VERSION = 'v1';

export const CATEGORIES = [
  'latest_jobs',
  'recruitment',
  'results',
  'admit_cards',
  'answer_keys',
  'admissions',
  'exam_notifications',
  'exam_dates',
  'notifications',
  'syllabus',
  'corrections',
  'merit_lists',
  'counselling',
  'document_verification',
  'job_updates',
  'scholarships',
  'government_schemes',
] as const;
export type Category = (typeof CATEGORIES)[number];

/**
 * Raise it when a parser learns to read more: listings are then processed again even if unchanged, and saved pages
 * of records that were incomplete or in doubt are read again, without a request.
 */
export const PARSER_VERSION = 2;

export const MAX_MARKUP_DEPTH = 200;
export const MAX_MARKUP_NODES = 100_000;
export const MAX_LISTING_ITEMS = 500;
export const MAX_STORED_RECORDS = 20_000;
export const MAX_EVIDENCE_CHARS = 300;
/** A listing older than this is never served, not even labelled stale. */
export const MAX_STALE_MS = 24 * 60 * 60 * 1000;
/** Details are refetched when their listing entry changes or a deadline nears; this is the backstop. */
export const DETAIL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Repeated signals about one listing cause at most one request in this time. */
export const SIGNAL_SPACING_MS = 15 * 60 * 1000;
/** An old notice without an open deadline is stored, but not worth requests of its own. */
export const MAX_NOTICE_AGE_DAYS = 180;
/** Deadlines this close are checked again once a day. */
export const DEADLINE_WINDOW_DAYS = 3;

/**
 * Added to the priority of what was there before anyone looked: entries of the first look at a listing,
 * and gaps in records known for longer. A level is a day of waiting, so news always goes first.
 */
export const BACKLOG_PRIORITY = 100;
/** Before everything: a listing shows what is new, and which known pages changed and which did not. */
export const LISTING_PRIORITY = 0;
/** 1 is most urgent, and kept for close deadlines, whatever the category. */
export const CATEGORY_PRIORITY: Readonly<Record<Category, number>> = {
  results: 2,
  admit_cards: 2,
  latest_jobs: 3,
  recruitment: 3,
  corrections: 4,
  answer_keys: 5,
  admissions: 6,
  exam_notifications: 8,
  exam_dates: 8,
  notifications: 8,
  syllabus: 8,
  merit_lists: 8,
  counselling: 8,
  document_verification: 8,
  job_updates: 8,
  scholarships: 8,
  government_schemes: 8,
};
