import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  BACKLOG_PRIORITY,
  MAX_STORED_RECORDS,
  PARSER_VERSION,
  type Category,
} from '../config/constants.ts';
import type { Env } from '../config/env.ts';
import { todayInIndia } from '../extractors/finalize.ts';
import { sha256 } from '../extractors/record.ts';
import type { Logger } from '../utils/logger.ts';
import { Timings } from '../utils/timings.ts';
import type { Notification } from '../validators/notification.schema.ts';
import { isComplete, lastDeadline, type CoverageRow } from './coverage.ts';
import { createPool, storageError, type Client, type Database } from './database.ts';
import { recruitmentKey, type Known } from './deduplication.service.ts';

export const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_MS = 30 * DAY_MS;
/**
 * Waiting this long is worth one priority level, so every job is eventually the most urgent. A day,
 * because a first look at a homepage queues more than one day's budget, and that backlog must not
 * overtake the results and admit cards that appear meanwhile.
 */
export const AGING_MS = DAY_MS;

/** Why an external request was made. The text is what the statistics endpoint shows. */
export const REASONS = {
  FIRST_FETCH: 'No usable saved copy of this page existed when a caller needed it.',
  CACHE_REFRESH: 'The saved copy had expired when a caller needed it.',
  MISSING_DETAILS: 'A notification was missing details that only its detail page can supply.',
  LISTING_CHANGED: 'The listing entry changed after the saved detail page was fetched.',
  NEW_STAGE: 'A new stage of a known recruitment was announced on an already saved page.',
  DEADLINE_VERIFICATION: 'An application or fee deadline is close and was not checked for a day.',
  SOURCE_UPDATE: 'The source signalled an update.',
  WEBHOOK: 'An authorised webhook announced new information.',
  ADMIN_SYNC: 'An administrator asked for a synchronization.',
  ADMIN_TEST: 'An administrator tested the source.',
  SCHEDULED_REFRESH: 'The listing had not been looked at for the planned interval.',
} as const;
export type Reason = keyof typeof REASONS;
/** Only these may spend the reserved part of a source's budget. */
export const URGENT_REASONS: readonly Reason[] = [
  'DEADLINE_VERIFICATION',
  'ADMIN_SYNC',
  'ADMIN_TEST',
];

export type PageType = 'HOMEPAGE' | 'CATEGORY' | 'DETAIL' | 'DOCUMENT';
export interface Intent {
  reason: Reason;
  pageType?: PageType;
  /** Page key; a copy saved after `since` by another worker makes the request unnecessary. */
  key: string;
  since: number;
}
export type RequestKind = 'INITIAL' | 'REDIRECT' | 'RETRY';
export type Reservation =
  | { state: 'GRANTED'; id: number }
  | { state: 'WAIT'; ms: number }
  | { state: 'EXHAUSTED'; until: number }
  | { state: 'ALREADY_SAVED' };

export interface SavedPage {
  body: string;
  fetchedAt: number;
  etag: string | null;
  lastModified: string | null;
  /** False: kept so that a later version can read it without another request. */
  parsed?: boolean;
}
export interface PageState {
  key: string;
  fetchedAt: number;
  outdated: boolean;
}
export interface Job {
  key: string;
  kind: 'LISTING' | 'DETAIL' | 'PDF' | 'AI';
  sourceId: string;
  category: Category;
  recordId: string | null;
  reason: Reason;
  priority: number;
  enqueuedAt: number;
  notBefore: number;
  attempts: number;
}
export type NewJob = Pick<
  Job,
  'kind' | 'sourceId' | 'category' | 'recordId' | 'reason' | 'priority'
> & {
  notBefore?: number;
};
export interface StoredRecord {
  record: Notification;
  changedAt: number;
  checkedAt: number;
  detailUrl: string | null;
}

export interface HistoryEntry {
  operation: 'FETCH' | 'PDF' | 'AI' | 'JOB' | 'DELIVERY';
  sourceId: string | null;
  subject: string;
  outcome: string;
  errorCode?: string | null;
  durationMs: number;
}
export interface Delivery {
  id: string;
  attempts: number;
  /** Grows with every change of the record, so a receiver can ignore a late older version. */
  revision: number;
  detailUrl: string | null;
  record: Notification;
}
export type DeliveryStatus = 'PENDING' | 'DELIVERED' | 'REJECTED' | 'DEAD' | 'SUPERSEDED';

type StoreEnv = Pick<
  Env,
  | 'DATABASE_URL'
  | 'MAX_REQUESTS_PER_24_HOURS'
  | 'MAX_CONCURRENT_REQUESTS'
  | 'RESERVED_REQUESTS'
  | 'REQUEST_TIMEOUT_MS'
  | 'CACHE_MAX_ENTRIES'
>;
interface RecordRow extends StoredRecord {
  listedAt: number | null;
}
export interface RelatedRecord {
  record: Notification;
  detailUrl: string | null;
  matchKey: string | null;
}

const RECORD =
  'record, changed_at AS "changedAt", checked_at AS "checkedAt", listed_at AS "listedAt", detail_url AS "detailUrl"';
/** An unchanged listing is not saved again; when it was last seen counts as its retrieval time. */
function current({ record, listedAt, ...rest }: RecordRow): StoredRecord {
  if (record.extraction.level === 'LISTING' && listedAt)
    record.source.fetchedAt = new Date(listedAt).toISOString();
  return { record, ...rest };
}
const JOB = `key, kind, source_id AS "sourceId", category, record_id AS "recordId", reason, priority,
  enqueued_at AS "enqueuedAt", not_before AS "notBefore", attempts`;

/**
 * Everything that must survive a restart, in PostgreSQL or one SQLite file (see sqlite.ts). All processes using the database share the
 * request budget of each source: a request may only be sent after `reserve` has recorded it.
 */
export class Store {
  readonly timings = new Timings();
  readonly #db: Database;
  readonly #env: StoreEnv;
  /** The transaction the current call runs in, if any. */
  readonly #tx = new AsyncLocalStorage<Client>();

  constructor(env: StoreEnv, log: Pick<Logger, 'error'>, db?: Database) {
    this.#env = env;
    this.#db = db ?? createPool(env.DATABASE_URL, log);
  }

  async #all<T>(sql: string, ...args: unknown[]): Promise<T[]> {
    return (await this.#query(sql, args)).rows as T[];
  }
  async #get<T>(sql: string, ...args: unknown[]): Promise<T | undefined> {
    return (await this.#all<T>(sql, ...args))[0];
  }
  async #run(sql: string, ...args: unknown[]): Promise<number> {
    return (await this.#query(sql, args)).rowCount ?? 0;
  }
  async #query(sql: string, args: unknown[]) {
    try {
      return await this.timings.time('database', () =>
        (this.#tx.getStore() ?? this.#db).query(sql, args),
      );
    } catch (err) {
      throw storageError(err);
    }
  }
  /** One transaction at a time across all processes, so nothing can change between check and write. */
  async #exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (this.#tx.getStore()) return work();
    const client = await this.#db.connect().catch((err: unknown) => {
      throw storageError(err);
    });
    try {
      const result = await this.#tx.run(client, async () => {
        await this.#run('BEGIN');
        await this.#run("SELECT pg_advisory_xact_lock(hashtext(current_schema() || ':store'))");
        const value = await work();
        await this.#run('COMMIT');
        return value;
      });
      client.release();
      return result;
    } catch (err) {
      // A connection that cannot roll back is closed, which rolls back too.
      await client.query('ROLLBACK').then(
        () => client.release(),
        () => client.release(true),
      );
      throw err;
    }
  }

  /** Many writes, one commit. */
  batch<T>(work: () => Promise<T>): Promise<T> {
    return this.#exclusive(work);
  }

  async ping(): Promise<void> {
    await this.#run('SELECT 1 FROM schema_migrations LIMIT 1');
  }

  async close(): Promise<void> {
    await this.#db.end();
  }

  /** Drops what is past its retention. Runs at start and once a day. */
  async prune(): Promise<void> {
    const old = Date.now() - RETENTION_MS;
    await this.#run('DELETE FROM requests WHERE at < $1', old);
    await this.#run('DELETE FROM history WHERE at < $1', old);
    await this.#run("DELETE FROM deliveries WHERE status <> 'PENDING' AND finished_at < $1", old);
    await this.#exclusive(async () => {
      await this.#run(
        'DELETE FROM records WHERE id IN (SELECT id FROM records ORDER BY seen_at DESC, id LIMIT 1000000 OFFSET $1)',
        MAX_STORED_RECORDS,
      );
      await this.#run(
        "DELETE FROM deliveries WHERE status = 'PENDING' AND record_id NOT IN (SELECT id FROM records)",
      );
    });
  }

  // ---- request budget --------------------------------------------------------------------------

  /** When each source was sent the requests that still count, newest first. */
  async #sent(now: number): Promise<Map<string, number[]>> {
    const rows = await this.#all<{ sourceId: string; at: number }>(
      'SELECT source_id AS "sourceId", at FROM requests WHERE at > $1 ORDER BY at DESC',
      now - DAY_MS,
    );
    const sent = new Map<string, number[]>();
    for (const { sourceId, at } of rows) {
      const times = sent.get(sourceId);
      if (times) times.push(at);
      else sent.set(sourceId, [at]);
    }
    return sent;
  }

  /** When a source sent these requests may get one of this urgency, judged by its budget alone. */
  #freeAt(sent: number[] | undefined, urgent: boolean, now: number): number {
    const limit = this.#env.MAX_REQUESTS_PER_24_HOURS - (urgent ? 0 : this.#env.RESERVED_REQUESTS);
    if (limit <= 0) return now + DAY_MS;
    // The newest `limit` requests must include one that has already left the window.
    const at = sent?.[limit - 1];
    return at === undefined ? now : at + DAY_MS;
  }

  reserve(
    sourceId: string,
    path: string,
    kind: RequestKind,
    intent: Intent,
    minIntervalMs: number,
  ): Promise<Reservation> {
    return this.#exclusive(async (): Promise<Reservation> => {
      const now = Date.now();
      if (((await this.pageFetchedAt(intent.key)) ?? 0) > intent.since) {
        await this.count('duplicateRequestsPrevented');
        return { state: 'ALREADY_SAVED' };
      }
      const sent = (await this.#sent(now)).get(sourceId);
      const until = this.#freeAt(sent, URGENT_REASONS.includes(intent.reason), now);
      if (until > now) return { state: 'EXHAUSTED', until };
      // A crashed worker never finishes its request; its slot is free once the timeout has passed.
      const { active, last } = (await this.#get<{ active: number; last: number | null }>(
        `SELECT count(*) FILTER (WHERE finished_at IS NULL AND at > $1) AS active,
           max(at) FILTER (WHERE source_id = $2) AS last FROM requests`,
        now - this.#env.REQUEST_TIMEOUT_MS - 5000,
        sourceId,
      ))!;
      if (active >= this.#env.MAX_CONCURRENT_REQUESTS) return { state: 'WAIT', ms: 100 };
      const gap = (last ?? 0) + minIntervalMs - now;
      if (gap > 0) return { state: 'WAIT', ms: Math.min(gap, minIntervalMs) };

      const row = await this.#get<{ id: number }>(
        `INSERT INTO requests (at, source_id, path, kind, reason, page_type)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        now,
        sourceId,
        path,
        kind,
        intent.reason,
        intent.pageType ?? null,
      );
      return { state: 'GRANTED', id: row!.id };
    });
  }

  async finish(id: number, outcome: string): Promise<void> {
    await this.#run(
      'UPDATE requests SET finished_at = $1, outcome = $2 WHERE id = $3',
      Date.now(),
      outcome,
      id,
    );
  }

  /** The budget of each of these sources. None of them takes from another. */
  async budgets(sourceIds: string[]) {
    const now = Date.now();
    const maximum = this.#env.MAX_REQUESTS_PER_24_HOURS;
    const today = todayInIndia(now);
    const midnight = Date.parse(`${today}T00:00:00+05:30`);
    const all = await this.#sent(now);
    return new Map(
      sourceIds.map((id) => {
        const sent = all.get(id) ?? [];
        return [
          id,
          {
            maximumPer24Hours: maximum,
            consumed: sent.length,
            remaining: Math.max(0, maximum - sent.length),
            // Any 24 hours hold at most `maximum` requests, so a calendar day in India never holds more.
            indiaDay: {
              date: today,
              consumed: sent.filter((at) => at >= midnight).length,
              maximum,
            },
            reservedForUrgent: this.#env.RESERVED_REQUESTS,
            nextRequestAt: this.#freeAt(sent, false, now),
            nextUrgentRequestAt: this.#freeAt(sent, true, now),
          },
        ];
      }),
    );
  }

  async recentRequests() {
    const rows = await this.#all<{
      at: number;
      sourceId: string;
      path: string;
      kind: RequestKind;
      reason: Reason;
      outcome: string | null;
      pageType: PageType | null;
    }>(
      `SELECT at, source_id AS "sourceId", path, kind, reason, outcome, page_type AS "pageType"
       FROM requests
       WHERE at > $1 ORDER BY id DESC`,
      Date.now() - DAY_MS,
    );
    return rows.map((r) => ({
      ...r,
      at: new Date(r.at).toISOString(),
      outcome: r.outcome ?? 'IN_PROGRESS',
      explanation: REASONS[r.reason],
    }));
  }

  /** The last 24 hours by kind of page. Redirects and retries are counted apart. */
  async externalRequests() {
    const rows = await this.#all<{ type: PageType | null; kind: RequestKind; n: number }>(
      'SELECT page_type AS type, kind, count(*) AS n FROM requests WHERE at > $1 GROUP BY page_type, kind',
      Date.now() - DAY_MS,
    );
    const sum = (test: (r: (typeof rows)[number]) => boolean) =>
      rows.filter(test).reduce((total, r) => total + r.n, 0);
    const first = (type: PageType) => sum((r) => r.kind === 'INITIAL' && r.type === type);
    return {
      total: sum(() => true),
      homepage: first('HOMEPAGE'),
      category: first('CATEGORY'),
      detail: first('DETAIL'),
      document: first('DOCUMENT'),
      redirects: sum((r) => r.kind === 'REDIRECT'),
      retries: sum((r) => r.kind === 'RETRY'),
    };
  }

  // ---- saved pages -----------------------------------------------------------------------------

  async pageFetchedAt(key: string): Promise<number | undefined> {
    return (
      await this.#get<{ at: number }>('SELECT fetched_at AS at FROM pages WHERE key = $1', key)
    )?.at;
  }

  async pageStates(keys: string[]): Promise<Map<string, PageState>> {
    const rows = await this.#all<PageState>(
      'SELECT key, fetched_at AS "fetchedAt", outdated FROM pages WHERE key = ANY($1)',
      keys,
    );
    return new Map(rows.map((r) => [r.key, r]));
  }

  /** The next reader of these pages asks the source again. */
  async markOutdated(keys: string[]): Promise<void> {
    if (!keys.length) return;
    await this.#run('UPDATE pages SET outdated = true WHERE key = ANY($1)', keys);
    // What could not be read of the older version no longer stands in for the newer one.
    await this.#run(
      'DELETE FROM pages WHERE key = ANY($1)',
      keys.map((k) => `failed|${k}`),
    );
  }

  async listingHash(key: string): Promise<string | null> {
    const row = await this.#get<{ hash: string | null }>(
      'SELECT listing_hash AS hash FROM pages WHERE key = $1',
      key,
    );
    return row?.hash ?? null;
  }

  async setListingHash(key: string, hash: string): Promise<void> {
    await this.#run('UPDATE pages SET listing_hash = $1 WHERE key = $2', hash, key);
  }

  async deletePage(key: string): Promise<void> {
    await this.#run('DELETE FROM pages WHERE key = $1', key);
  }

  async page(key: string): Promise<SavedPage | undefined> {
    const row = await this.#get<Omit<SavedPage, 'body'> & { body: Uint8Array }>(
      `SELECT body, fetched_at AS "fetchedAt", etag, last_modified AS "lastModified"
       FROM pages WHERE key = $1`,
      key,
    );
    return row && { ...row, body: gunzipSync(row.body).toString() };
  }

  /** Replaces every older copy of the same URL, whatever listing entry it was read for. */
  async savePage(key: string, url: string, page: SavedPage): Promise<void> {
    await this.#exclusive(async () => {
      const hash = await this.listingHash(key);
      await this.#run('DELETE FROM pages WHERE url = $1 OR key = $2', url, key);
      await this.#run(
        `INSERT INTO pages (key, url, body, content_hash, fetched_at, etag, last_modified,
           parser_version, status, listing_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        key,
        url,
        gzipSync(page.body),
        sha256(page.body),
        page.fetchedAt,
        page.etag,
        page.lastModified,
        PARSER_VERSION,
        page.parsed === false ? 'PARSER_FAILED' : 'PARSED',
        hash,
      );
      await this.#run(
        'DELETE FROM pages WHERE key IN (SELECT key FROM pages ORDER BY fetched_at DESC LIMIT 1000000 OFFSET $1)',
        this.#env.CACHE_MAX_ENTRIES,
      );
    });
  }

  async touchPage(key: string, fetchedAt: number): Promise<void> {
    await this.#run(
      'UPDATE pages SET fetched_at = $1, outdated = false WHERE key = $2',
      fetchedAt,
      key,
    );
  }

  async pageCount(): Promise<number> {
    return (await this.#get<{ n: number }>('SELECT count(*) AS n FROM pages'))!.n;
  }

  // ---- records ---------------------------------------------------------------------------------

  async record(id: string): Promise<StoredRecord | undefined> {
    const row = await this.#get<RecordRow>(`SELECT ${RECORD} FROM records WHERE id = $1`, id);
    return row && current(row);
  }

  async recordsById(ids: string[]): Promise<Map<string, StoredRecord>> {
    const rows = await this.#all<RecordRow>(
      `SELECT ${RECORD} FROM records WHERE id = ANY($1)`,
      ids,
    );
    return new Map(rows.map((r) => [r.record.id, current(r)]));
  }

  /** Everything stored about these pages or recruitments, from any source and category. */
  async relatedRecords(detailUrls: string[], matchKeys: string[]): Promise<RelatedRecord[]> {
    return this.#all<RelatedRecord>(
      `SELECT record, detail_url AS "detailUrl", match_key AS "matchKey" FROM records
       WHERE detail_url = ANY($1) OR match_key = ANY($2)`,
      detailUrls,
      matchKeys,
    );
  }

  /** Records whose saved pages may say more to a newer parser. */
  async unsettledRecords(): Promise<StoredRecord[]> {
    const rows = await this.#all<RecordRow>(
      `SELECT ${RECORD} FROM records
       WHERE level = 'DETAIL' AND status IN ('NEEDS_REVIEW', 'PARTIAL') ORDER BY id`,
    );
    return rows.map(current);
  }

  /** Headlines of a source whose detail page was never read and is not queued either. */
  async unreadRecords(sourceId: string): Promise<StoredRecord[]> {
    const rows = await this.#all<RecordRow>(
      `SELECT ${RECORD} FROM records WHERE source_id = $1 AND level = 'LISTING'
       AND detail_url IS NOT NULL AND 'DETAIL|' || id NOT IN (SELECT key FROM jobs) ORDER BY id`,
      sourceId,
    );
    return rows.map(current);
  }

  /** Records what an unchanged listing confirms, without writing the records again. */
  async touchRecords(ids: string[], fetchedAt: number): Promise<void> {
    await this.#run(
      'UPDATE records SET seen_at = $1, listed_at = $1 WHERE id = ANY($2)',
      fetchedAt,
      ids,
    );
  }

  /** Makes records of an earlier version comparable. Does nothing once all are. */
  async indexRecords(): Promise<void> {
    for (;;) {
      const rows = await this.#all<{ id: string; record: Notification }>(
        'SELECT id, record FROM records WHERE match_key IS NULL LIMIT 500',
      );
      if (!rows.length) return;
      await this.#exclusive(async () => {
        for (const { id, record: r } of rows)
          await this.#run(
            'UPDATE records SET match_key = $1, detail_url = $2 WHERE id = $3',
            recruitmentKey(r) ?? '',
            r.source.url === r.source.listingUrl ? null : r.source.url,
            id,
          );
      });
    }
  }

  /** Records whose application or fee date is `today` or later. */
  async openRecords(today: string): Promise<StoredRecord[]> {
    const rows = await this.#all<RecordRow>(
      `SELECT ${RECORD} FROM records WHERE deadline >= $1 ORDER BY id`,
      today,
    );
    return rows.map(current);
  }

  async known(): Promise<(Known & { id: string })[]> {
    return this.#all(
      'SELECT id, fingerprint, listing_fingerprint AS "listingFingerprint" FROM records',
    );
  }

  async coverageRows(): Promise<CoverageRow[]> {
    return this.#all(
      `SELECT category, status, level, complete, count(*) AS n, count(*) FILTER (WHERE ai) AS ai
       FROM records GROUP BY category, status, level, complete`,
    );
  }

  async listRecords(filter: {
    sourceId?: string | undefined;
    category?: string | undefined;
    cursor?: string | undefined;
    statuses?: string[] | undefined;
    changedAfter: number;
    limit: number;
  }): Promise<Notification[]> {
    const rows = await this.#all<RecordRow>(
      `SELECT ${RECORD} FROM records WHERE ($1::text IS NULL OR source_id = $1)
       AND ($2::text IS NULL OR category = $2) AND ($3::text[] IS NULL OR status = ANY($3))
       AND changed_at > $4 AND id > $5 COLLATE "C" ORDER BY id COLLATE "C" LIMIT $6`,
      filter.sourceId ?? null,
      filter.category ?? null,
      filter.statuses ?? null,
      filter.changedAfter,
      filter.cursor ?? '',
      filter.limit,
    );
    return rows.map((r) => current(r).record);
  }

  /**
   * Saves records and, in the same transaction, queues each version that differs from the stored one
   * for delivery. A version still waiting to be sent is replaced by the newer one.
   */
  async saveRecords(
    entries: { record: Notification; changedAt: number; detailUrl?: string | null | undefined }[],
  ): Promise<void> {
    if (!entries.length) return;
    await this.#exclusive(async () => {
      const now = Date.now();
      const records = entries.map((e) => e.record);
      const ids = records.map((r) => r.id);
      const before = new Map(
        (
          await this.#all<{ id: string; fingerprint: string }>(
            'SELECT id, fingerprint FROM records WHERE id = ANY($1)',
            ids,
          )
        ).map((r) => [r.id, r.fingerprint]),
      );
      await this.#run(
        `INSERT INTO records (id, source_id, category, status, level, complete, ai, deadline,
           fingerprint, listing_fingerprint, record, changed_at, match_key, detail_url, seen_at)
         SELECT *, $15::bigint FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[],
           $6::boolean[], $7::boolean[], $8::text[], $9::text[], $10::text[], $11::json[], $12::bigint[],
           $13::text[], $14::text[])
         WHERE true ON CONFLICT (id) DO UPDATE SET status = excluded.status, level = excluded.level,
           complete = excluded.complete, ai = excluded.ai, deadline = excluded.deadline,
           fingerprint = excluded.fingerprint, listing_fingerprint = excluded.listing_fingerprint,
           record = excluded.record, changed_at = excluded.changed_at, seen_at = excluded.seen_at,
           match_key = excluded.match_key, listed_at = NULL,
           detail_url = COALESCE(excluded.detail_url, records.detail_url)`,
        ids,
        records.map((r) => r.source.id),
        records.map((r) => r.category),
        records.map((r) => r.verification.status),
        records.map((r) => r.extraction.level),
        records.map(isComplete),
        records.map((r) => r.verification.warnings.some((w) => w.code === 'AI_EXTRACTED')),
        records.map(lastDeadline),
        records.map((r) => r.fingerprint),
        records.map((r) => r.listingFingerprint),
        records.map((r) => JSON.stringify(r)),
        entries.map((e) => e.changedAt),
        records.map((r) => recruitmentKey(r) ?? ''),
        entries.map(
          (e) =>
            e.detailUrl ??
            (e.record.source.url === e.record.source.listingUrl ? null : e.record.source.url),
        ),
        now,
      );
      const changed = records.filter((r) => before.get(r.id) !== r.fingerprint);
      if (!changed.length) return;
      const changedIds = changed.map((r) => r.id);
      await this.#run(
        `UPDATE deliveries SET status = 'SUPERSEDED', finished_at = $1
         WHERE status = 'PENDING' AND record_id = ANY($2)`,
        now,
        changedIds,
      );
      await this.#run(
        `INSERT INTO deliveries (id, record_id, fingerprint, status, created_at, next_attempt_at)
         SELECT *, 'PENDING', $4::bigint, $4::bigint
         FROM unnest($1::uuid[], $2::text[], $3::text[])`,
        changed.map(() => randomUUID()),
        changedIds,
        changed.map((r) => r.fingerprint),
        now,
      );
    });
  }

  saveRecord(record: Notification, changedAt: number): Promise<void> {
    return this.saveRecords([{ record, changedAt }]);
  }

  async markChecked(id: string): Promise<void> {
    await this.#run('UPDATE records SET checked_at = $1 WHERE id = $2', Date.now(), id);
  }

  // ---- job queue -------------------------------------------------------------------------------

  /** Returns false when the same work was already queued; the more urgent of the two wins. */
  async enqueue(job: NewJob): Promise<boolean> {
    return (await this.enqueueAll([job])).size === 1;
  }

  /** Returns the keys of the jobs that were not queued before. */
  async enqueueAll(jobs: NewJob[]): Promise<Set<string>> {
    if (!jobs.length) return new Set();
    // One row per key: a statement cannot update the same row twice.
    const unique = new Map<string, NewJob>();
    for (const job of jobs) {
      const key = [job.kind, job.recordId ?? `${job.sourceId}|${job.category}`].join('|');
      const other = unique.get(key);
      if (!other || other.priority > job.priority) unique.set(key, job);
    }
    const now = Date.now();
    const list = [...unique.values()];
    return this.#exclusive(async () => {
      const queued = await this.#all<{ key: string }>('SELECT key FROM jobs WHERE key = ANY($1)', [
        ...unique.keys(),
      ]);
      await this.#run(
        `INSERT INTO jobs
           (key, kind, source_id, category, record_id, reason, priority, not_before, enqueued_at)
         SELECT *, $9::bigint FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[],
           $6::text[], $7::integer[], $8::bigint[])
         WHERE true ON CONFLICT (key) DO UPDATE SET
           reason = CASE WHEN jobs.priority > excluded.priority THEN excluded.reason ELSE jobs.reason END,
           priority = CASE WHEN jobs.priority > excluded.priority THEN excluded.priority ELSE jobs.priority END`,
        [...unique.keys()],
        list.map((j) => j.kind),
        list.map((j) => j.sourceId),
        list.map((j) => j.category),
        list.map((j) => j.recordId),
        list.map((j) => j.reason),
        list.map((j) => j.priority),
        list.map((j) => j.notBefore ?? now),
        now,
      );
      const added = new Set(unique.keys());
      for (const { key } of queued) added.delete(key);
      const listings = list.filter((j) => j.kind === 'LISTING').length;
      // Only listing jobs are requested by callers, and they never share a call with other kinds.
      if (listings > added.size)
        await this.count('duplicateRequestsPrevented', listings - added.size);
      return added;
    });
  }

  /**
   * Takes the most urgent job that may run now and hides it for `leaseMs`. If this process dies,
   * the job becomes visible again by itself, later each time: a document that crashes the process
   * must not use up the request budget.
   */
  claim(
    leaseMs: number,
    aiReady: boolean,
    mayFetch = true,
    /** Sources that are not to be asked for old gaps now. */
    noBacklog: string[] = [],
  ): Promise<Job | undefined> {
    return this.#exclusive(async () => {
      const now = Date.now();
      const sent = [...(await this.#sent(now))];
      const usedUp = (urgent: boolean) =>
        sent.filter(([, times]) => this.#freeAt(times, urgent, now) > now).map(([id]) => id);
      const job = await this.#get<Job>(
        `SELECT ${JOB} FROM jobs WHERE not_before <= $1 AND (
           (kind = 'AI' AND $2) OR (kind <> 'AI' AND $3 AND NOT (source_id = ANY($4)) AND (
             reason = ANY($5) OR NOT (source_id = ANY($6)))
             AND (priority < $7 OR NOT (source_id = ANY($8)))))
         ORDER BY priority::bigint * ${AGING_MS} + enqueued_at, key COLLATE "C" LIMIT 1`,
        now,
        aiReady,
        mayFetch,
        usedUp(true),
        URGENT_REASONS,
        usedUp(false),
        BACKLOG_PRIORITY,
        noBacklog,
      );
      if (!job) return undefined;
      const hiddenFor = Math.min(leaseMs * 4 ** Math.min(job.attempts, 9), DAY_MS);
      await this.reschedule(job.key, now + hiddenFor, job.attempts + 1);
      return job;
    });
  }

  async reschedule(key: string, notBefore: number, attempts: number): Promise<void> {
    await this.#run(
      'UPDATE jobs SET not_before = $1, attempts = $2 WHERE key = $3',
      notBefore,
      attempts,
      key,
    );
  }

  async complete(...keys: string[]): Promise<void> {
    if (keys.length) await this.#run('DELETE FROM jobs WHERE key = ANY($1)', keys);
  }

  /** Makes a source's postponed work eligible again, after an operator has confirmed access. */
  async releaseSource(sourceId: string): Promise<void> {
    await this.#run('UPDATE jobs SET not_before = $1 WHERE source_id = $2', Date.now(), sourceId);
  }

  async jobs(): Promise<Job[]> {
    return this.#all<Job>(
      `SELECT ${JOB} FROM jobs
       ORDER BY priority::bigint * ${AGING_MS} + enqueued_at, key COLLATE "C"`,
    );
  }

  // ---- delivery --------------------------------------------------------------------------------

  /** Takes the next version to send. Counted as an attempt now, so a crash cannot repeat it forever. */
  /** Queues the records of these sources that were read in detail, as they are, unless they wait already. */
  async redeliver(sourceIds: string[]): Promise<number> {
    const rows = await this.#all<{ id: string; fingerprint: string }>(
      `SELECT id, fingerprint FROM records WHERE level = 'DETAIL' AND source_id = ANY($1)
       AND id NOT IN (SELECT record_id FROM deliveries WHERE status = 'PENDING') ORDER BY id`,
      sourceIds,
    );
    if (rows.length)
      await this.#run(
        `INSERT INTO deliveries (id, record_id, fingerprint, status, created_at, next_attempt_at)
         SELECT *, 'PENDING', $4::bigint, $4::bigint
         FROM unnest($1::uuid[], $2::text[], $3::text[])`,
        rows.map(() => randomUUID()),
        rows.map((r) => r.id),
        rows.map((r) => r.fingerprint),
        Date.now(),
      );
    return rows.length;
  }

  async claimDelivery(leaseMs: number): Promise<Delivery | undefined> {
    return this.#exclusive(async () => {
      const now = Date.now();
      const next = await this.#get<Delivery>(
        `SELECT d.id, d.attempts + 1 AS attempts, r.changed_at AS revision, r.record,
           r.detail_url AS "detailUrl"
         FROM deliveries d JOIN records r ON r.id = d.record_id
         WHERE d.status = 'PENDING' AND d.next_attempt_at <= $1
         ORDER BY d.next_attempt_at, d.created_at, d.id LIMIT 1`,
        now,
      );
      if (next) {
        await this.#run(
          'UPDATE deliveries SET attempts = $1, next_attempt_at = $2 WHERE id = $3',
          next.attempts,
          now + leaseMs,
          next.id,
        );
      }
      return next;
    });
  }

  async finishDelivery(id: string, status: DeliveryStatus, detail: string): Promise<void> {
    await this.#run(
      `UPDATE deliveries SET status = $2, finished_at = $3,
         result = CASE WHEN $2 = 'DELIVERED' THEN $4 END,
         last_error = CASE WHEN $2 = 'DELIVERED' THEN NULL ELSE $4 END
       WHERE id = $1 AND status = 'PENDING'`,
      id,
      status,
      Date.now(),
      detail,
    );
  }

  async retryDelivery(id: string, at: number, error: string): Promise<void> {
    await this.#run(
      `UPDATE deliveries SET next_attempt_at = $2, last_error = $3
       WHERE id = $1 AND status = 'PENDING'`,
      id,
      at,
      error,
    );
  }

  async nextDeliveryAt(): Promise<number | null> {
    return (await this.#get<{ at: number | null }>(
      "SELECT min(next_attempt_at) AS at FROM deliveries WHERE status = 'PENDING'",
    ))!.at;
  }

  /** Queues given-up deliveries again, unless a newer version of the record is already waiting. */
  async requeueDeliveries(): Promise<number> {
    return this.#exclusive(() =>
      this.#run(
        `UPDATE deliveries SET status = 'PENDING', attempts = 0, next_attempt_at = $1, finished_at = NULL
         WHERE id IN (
           SELECT d.id FROM deliveries d
           JOIN records r ON r.id = d.record_id AND r.fingerprint = d.fingerprint
           WHERE d.status IN ('DEAD', 'REJECTED') AND NOT EXISTS (
             SELECT 1 FROM deliveries n WHERE n.record_id = d.record_id AND (
               (n.status IN ('PENDING', 'DELIVERED') AND n.created_at >= d.created_at) OR
               (n.status IN ('DEAD', 'REJECTED') AND n.fingerprint = d.fingerprint
                 AND (n.created_at, n.id) > (d.created_at, d.id)))))`,
        Date.now(),
      ),
    );
  }

  async deliveryReport() {
    const counts = await this.#all<{ status: DeliveryStatus; n: number }>(
      'SELECT status, count(*) AS n FROM deliveries GROUP BY status',
    );
    const of = (status: DeliveryStatus) => counts.find((c) => c.status === status)?.n ?? 0;
    const last = await this.#get<{ at: number | null }>(
      "SELECT max(finished_at) AS at FROM deliveries WHERE status = 'DELIVERED'",
    );
    const next = await this.nextDeliveryAt();
    const problems = await this.#all(
      `SELECT id, record_id AS "recordId", status, attempts, last_error AS "lastError"
       FROM deliveries WHERE last_error IS NOT NULL AND status <> 'SUPERSEDED'
       ORDER BY created_at DESC, id LIMIT 20`,
    );
    return {
      pending: of('PENDING'),
      delivered: of('DELIVERED'),
      rejected: of('REJECTED'),
      dead: of('DEAD'),
      superseded: of('SUPERSEDED'),
      lastDeliveredAt: last?.at ? new Date(last.at).toISOString() : null,
      nextAttemptAt: next === null ? null : new Date(next).toISOString(),
      problems,
    };
  }

  // ---- history ---------------------------------------------------------------------------------

  async log(entry: HistoryEntry): Promise<void> {
    await this.#run(
      `INSERT INTO history (at, operation, source_id, subject, outcome, error_code, duration_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      Date.now(),
      entry.operation,
      entry.sourceId,
      entry.subject,
      entry.outcome,
      entry.errorCode ?? null,
      Math.round(entry.durationMs),
    );
  }

  async history(onlyErrors: boolean, limit: number) {
    const rows = await this.#all<HistoryEntry & { at: number }>(
      `SELECT at, operation, source_id AS "sourceId", subject, outcome, error_code AS "errorCode",
         duration_ms AS "durationMs"
       FROM history WHERE NOT $1 OR error_code IS NOT NULL ORDER BY id DESC LIMIT $2`,
      onlyErrors,
      limit,
    );
    return rows.map((r) => ({ ...r, at: new Date(r.at).toISOString() }));
  }

  /** Work done in the last 24 hours, by kind. */
  async throughput() {
    return this.#all<{ operation: string; done: number; failed: number; averageMs: number }>(
      `SELECT operation, count(*) FILTER (WHERE error_code IS NULL) AS done,
         count(error_code) AS failed, round(avg(duration_ms))::integer AS "averageMs"
       FROM history WHERE at > $1 GROUP BY operation ORDER BY operation`,
      Date.now() - DAY_MS,
    );
  }

  // ---- sources, AI results and counters --------------------------------------------------------

  /** A copy of the registry for monitoring. The code stays the authority on what may be fetched. */
  async saveSources(sources: { id: string; config: object; enabled: boolean }[]): Promise<void> {
    await this.#run(
      `INSERT INTO sources (id, config, enabled, updated_at)
       SELECT *, $4::bigint FROM unnest($1::text[], $2::json[], $3::boolean[])
       WHERE true ON CONFLICT (id) DO UPDATE SET config = excluded.config, enabled = excluded.enabled,
         updated_at = excluded.updated_at`,
      sources.map((s) => s.id),
      sources.map((s) => JSON.stringify(s.config)),
      sources.map((s) => s.enabled),
      Date.now(),
    );
  }

  async sourceHealth(id: string): Promise<unknown> {
    return (await this.#get<{ health: unknown }>('SELECT health FROM sources WHERE id = $1', id))
      ?.health;
  }

  async saveSourceHealth(id: string, health: object): Promise<void> {
    await this.#run(
      `INSERT INTO sources (id, health, updated_at) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET health = excluded.health, updated_at = excluded.updated_at`,
      id,
      JSON.stringify(health),
      Date.now(),
    );
  }

  /** `null` facts mean the content was tried and gave nothing usable. */
  async aiResult(hash: string): Promise<{ facts: unknown } | undefined> {
    return this.#get<{ facts: unknown }>('SELECT facts FROM ai_results WHERE hash = $1', hash);
  }

  async saveAiResult(hash: string, model: string, facts: unknown): Promise<void> {
    await this.#run(
      `INSERT INTO ai_results (hash, model, facts, at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (hash) DO UPDATE SET facts = excluded.facts, at = excluded.at`,
      hash,
      model,
      facts === null ? null : JSON.stringify(facts),
      Date.now(),
    );
  }

  /** When each provider or provider/model may be asked again; absent means now. */
  async aiBlocks(ids: string[]): Promise<Map<string, number>> {
    const rows = await this.#all<{ id: string; until: number }>(
      'SELECT id, blocked_until AS until FROM ai_providers WHERE id = ANY($1) AND blocked_until > $2',
      ids,
      Date.now(),
    );
    return new Map(rows.map((r) => [r.id, r.until]));
  }

  /** Counts a call before it is made. False when the provider's limit for the day is used up. */
  async reserveAiUse(
    provider: string,
    day: string,
    tokens: number,
    limits: { requests: number; tokens: number },
  ): Promise<boolean> {
    const added = await this.#run(
      `INSERT INTO ai_use (day, provider, requests, tokens) VALUES ($1, $2, 1, $3::bigint)
       ON CONFLICT (day, provider) DO UPDATE
         SET requests = ai_use.requests + 1, tokens = ai_use.tokens + excluded.tokens
         WHERE ai_use.requests < $4 AND ($5::bigint = 0 OR ai_use.tokens + excluded.tokens <= $5)`,
      day,
      provider,
      tokens,
      limits.requests,
      limits.tokens,
    );
    return added === 1;
  }

  /** Replaces the estimate made by `reserveAiUse`. */
  async correctAiUse(provider: string, day: string, difference: number): Promise<void> {
    await this.#run(
      'UPDATE ai_use SET tokens = CASE WHEN tokens + $3 > 0 THEN tokens + $3 ELSE 0 END WHERE day = $1 AND provider = $2',
      day,
      provider,
      difference,
    );
  }

  /** Returns how many times in a row it has now failed. */
  async aiFailed(id: string, error: string): Promise<number> {
    return (await this.#get<{ failures: number }>(
      `INSERT INTO ai_providers (id, failures, last_error) VALUES ($1, 1, $2)
       ON CONFLICT (id) DO UPDATE
         SET failures = ai_providers.failures + 1, last_error = excluded.last_error
       RETURNING failures`,
      id,
      error,
    ))!.failures;
  }

  async blockAi(id: string, until: number): Promise<void> {
    await this.#run('UPDATE ai_providers SET blocked_until = $2 WHERE id = $1', id, until);
  }

  async aiSucceeded(ids: string[]): Promise<void> {
    await this.#run('DELETE FROM ai_providers WHERE id = ANY($1)', ids);
  }

  async aiReport(day: string) {
    return {
      use: await this.#all<{ provider: string; requests: number; tokens: number }>(
        'SELECT provider, requests, tokens FROM ai_use WHERE day = $1',
        day,
      ),
      problems: await this.#all<{ id: string; blockedUntil: number; lastError: string }>(
        `SELECT id, blocked_until AS "blockedUntil", last_error AS "lastError"
         FROM ai_providers ORDER BY id`,
      ),
    };
  }

  async count(name: string, by = 1): Promise<void> {
    await this.#run(
      `INSERT INTO counters (name, value) VALUES ($1, $2)
       ON CONFLICT (name) DO UPDATE SET value = counters.value + excluded.value`,
      name,
      by,
    );
  }

  /** All counters that begin with `prefix`, without it. */
  async counters(prefix: string): Promise<Record<string, number>> {
    const rows = await this.#all<{ name: string; value: number }>(
      'SELECT name, value FROM counters WHERE name LIKE $1 ORDER BY name',
      `${prefix}%`,
    );
    return Object.fromEntries(rows.map((r) => [r.name.slice(prefix.length), r.value]));
  }

  async counter(name: string): Promise<number> {
    return (
      (await this.#get<{ value: number }>('SELECT value FROM counters WHERE name = $1', name))
        ?.value ?? 0
    );
  }
}
