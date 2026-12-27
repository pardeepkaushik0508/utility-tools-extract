import type { Category } from './constants.ts';
import type { Env } from './env.ts';

/**
 * NO_RESTRICTION_FOUND: public official pages, no prohibition found on review.
 * REQUIRES_PERMISSION: also needs the id in PERMISSION_CONFIRMED_SOURCES.
 * DENIED / NOT_REVIEWED: cannot be enabled by configuration.
 * Evidence for every entry is in docs/SOURCE_REVIEW.md.
 */
export type PermissionStatus =
  'NO_RESTRICTION_FOUND' | 'REQUIRES_PERMISSION' | 'DENIED' | 'NOT_REVIEWED';

export interface SourceConfig {
  id: string;
  name: string;
  type: 'official' | 'secondary';
  hostname: string;
  /** Exact path patterns the service may request; everything else on the host is refused. */
  allowedPaths: RegExp[];
  listings: Partial<Record<Category, string>>;
  permission: PermissionStatus;
  permissionNote: string;
  reviewedAt: string;
  minIntervalMs: number;
  /** Facts true of every record on this source because the source is the issuing body. */
  issuer: { organization: string; state: string | null; country: string } | null;
}

export const SOURCES: readonly SourceConfig[] = [
  {
    id: 'upsc',
    name: 'Union Public Service Commission',
    type: 'official',
    hostname: 'www.upsc.gov.in',
    allowedPaths: [
      /^\/rss-feed\/$/,
      /^\/active-examinations\/(?:[a-z0-9-]+\/)?$/,
      /^\/recruitment-tests\/(?:results|answer-keys)\/$/,
      /^\/uploads\/\d{4}\/\d{2}\/[\w-][\w.-]*\.pdf$/,
    ],
    listings: {
      latest_jobs: '/rss-feed/',
      exam_notifications: '/active-examinations/',
      results: '/recruitment-tests/results/',
      answer_keys: '/recruitment-tests/answer-keys/',
    },
    permission: 'REQUIRES_PERMISSION',
    permissionNote:
      'Publishes an RSS feed and a website policies page whose reuse terms have not been confirmed.',
    reviewedAt: '2026-12-27',
    minIntervalMs: 2000,
    issuer: { organization: 'Union Public Service Commission', state: null, country: 'India' },
  },
  {
    id: 'hssc',
    name: 'Haryana Staff Selection Commission',
    type: 'official',
    hostname: 'www.hssc.gov.in',
    allowedPaths: [/^\/(?:advertisement|result|publicNotice)$/, /^\/file\/[\w-]+\/[\w-]+$/],
    listings: {
      latest_jobs: '/advertisement',
      results: '/result',
      notifications: '/publicNotice',
    },
    permission: 'REQUIRES_PERMISSION',
    permissionNote:
      'The copyright policy allows free reproduction only after permission is obtained by mail.',
    reviewedAt: '2026-12-27',
    minIntervalMs: 2000,
    issuer: {
      organization: 'Haryana Staff Selection Commission',
      state: 'Haryana',
      country: 'India',
    },
  },
  {
    id: 'sarkariresult-com-cm',
    name: 'SarkariResult.com.cm',
    type: 'secondary',
    hostname: 'sarkariresult.com.cm',
    allowedPaths: [/^\/[a-z0-9-]+\/$/],
    listings: {
      latest_jobs: '/latest-jobs/',
      results: '/result/',
      admit_cards: '/admit-card/',
      answer_keys: '/answer-key/',
      admissions: '/admission/',
      syllabus: '/syllabus/',
    },
    permission: 'REQUIRES_PERMISSION',
    permissionNote:
      'Private aggregator. robots.txt does not disallow crawling, but no reuse licence is published.',
    reviewedAt: '2026-12-27',
    minIntervalMs: 3000,
    issuer: null,
  },
  {
    id: 'sarkariresult-com',
    name: 'SarkariResult.com',
    type: 'secondary',
    hostname: 'www.sarkariresult.com',
    allowedPaths: [],
    listings: {},
    permission: 'DENIED',
    permissionNote: 'Answered HTTP 403 in earlier tests. Not contacted; needs authorised access.',
    reviewedAt: '2026-12-27',
    minIntervalMs: 0,
    issuer: null,
  },
  {
    id: 'ssc',
    name: 'Staff Selection Commission',
    type: 'official',
    hostname: 'ssc.gov.in',
    allowedPaths: [],
    listings: {},
    permission: 'NOT_REVIEWED',
    permissionNote: 'Client-rendered application: its HTML holds no notices. No documented API.',
    reviewedAt: '2026-12-27',
    minIntervalMs: 0,
    issuer: null,
  },
  {
    id: 'nta',
    name: 'National Testing Agency',
    type: 'official',
    hostname: 'nta.ac.in',
    allowedPaths: [],
    listings: {},
    permission: 'NOT_REVIEWED',
    permissionNote: 'Reachable, but no reuse policy was found and no adapter is implemented.',
    reviewedAt: '2026-12-27',
    minIntervalMs: 0,
    issuer: null,
  },
];

export function isEnabled(source: SourceConfig, env: Env): boolean {
  const flag =
    source.type === 'official' ? env.ENABLE_OFFICIAL_SOURCES : env.ENABLE_SECONDARY_SOURCES;
  if (!flag) return false;
  if (source.permission === 'NO_RESTRICTION_FOUND') return true;
  return (
    source.permission === 'REQUIRES_PERMISSION' &&
    env.PERMISSION_CONFIRMED_SOURCES.includes(source.id)
  );
}
