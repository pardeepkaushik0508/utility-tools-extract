import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { gunzipSync, gzipSync } from 'node:zlib';
import { MAX_STORED_RECORDS, type Category } from '../config/constants.ts';
import type { Env } from '../config/env.ts';
import type { Notification } from '../validators/notification.schema.ts';

export const DAY_MS = 24 * 60 * 60 * 1000;
const LEDGER_RETENTION_MS = 30 * DAY_MS;
/** Waiting this long is worth one priority level, so every job is eventually the most urgent. */
export const AGING_MS = 6 * 60 * 60 * 1000;

/** Why an external request was made. The text is what the statistics endpoint shows. */
export const REASONS = {
  FIRST_FETCH: 'No usable saved copy of this page existed when a caller needed it.',
  CACHE_REFRESH: 'The saved copy had expired when a caller needed it.',
  MISSING_DETAILS: 'A notification was missing details that only its detail page can supply.',
  DEADLINE_VERIFICATION: 'An application or fee deadline is close and was not checked for a day.',
  SOURCE_UPDATE: 'The source signalled an update.',
  WEBHOOK: 'An authorised webhook announced new information.',
  ADMIN_SYNC: 'An administrator asked for a synchronization.',
  ADMIN_TEST: 'An administrator tested the source.',
} as const;
export type Reason = keyof typeof REASONS;
/** Only these may spend the reserved part of the budget. */
export const URGENT_REASONS: readonly Reason[] = [
  'DEADLINE_VERIFICATION',
  'ADMIN_SYNC',
  'ADMIN_TEST',
];

export interface Intent {
  reason: Reason;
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
}
export interface Job {
  key: string;
  kind: 'LISTING' | 'DETAIL' | 'AI';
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
}

type StoreEnv = Pick<
  Env,
  | 'STATE_FILE'
  | 'MAX_REQUESTS_PER_24_HOURS'
  | 'MAX_CONCURRENT_REQUESTS'
  | 'RESERVED_REQUESTS'
  | 'REQUEST_TIMEOUT_MS'
  | 'CACHE_MAX_ENTRIES'
>;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS requests (
    id INTEGER PRIMARY KEY, at INTEGER NOT NULL, finished_at INTEGER, source_id TEXT NOT NULL,
    path TEXT NOT NULL, kind TEXT NOT NULL, reason TEXT NOT NULL, outcome TEXT);
  CREATE INDEX IF NOT EXISTS requests_at ON requests (at);
  CREATE TABLE IF NOT EXISTS pages (
    key TEXT PRIMARY KEY, url TEXT NOT NULL, body BLOB NOT NULL, fetched_at INTEGER NOT NULL,
    etag TEXT, last_modified TEXT);
  CREATE TABLE IF NOT EXISTS records (
    id TEXT PRIMARY KEY, source_id TEXT NOT NULL, category TEXT NOT NULL, json TEXT NOT NULL,
    changed_at INTEGER NOT NULL, seen_at INTEGER NOT NULL, checked_at INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS jobs (
    key TEXT PRIMARY KEY, kind TEXT NOT NULL, source_id TEXT NOT NULL, category TEXT NOT NULL,
    record_id TEXT, reason TEXT NOT NULL, priority INTEGER NOT NULL, enqueued_at INTEGER NOT NULL,
    not_before INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS ai_results (
    hash TEXT PRIMARY KEY, model TEXT NOT NULL, json TEXT, at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

/**
 * Everything that must survive a restart, in one SQLite file. Processes sharing the file share one
 * request budget: a request may only be sent after `reserve` has recorded it.
 */
export class Store {
  readonly #db: DatabaseSync;
  readonly #env: StoreEnv;

  constructor(env: StoreEnv) {
    this.#env = env;
    if (env.STATE_FILE !== ':memory:') mkdirSync(dirname(env.STATE_FILE), { recursive: true });
    this.#db = new DatabaseSync(env.STATE_FILE, { timeout: 10_000 });
    // FULL: a request is on disk before it is sent, so a power cut cannot return it to the budget.
    this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    this.#db.exec(SCHEMA);
  }

  #all<T>(sql: string, ...args: SQLInputValue[]): T[] {
    return this.#db.prepare(sql).all(...args) as T[];
  }
  #get<T>(sql: string, ...args: SQLInputValue[]): T | undefined {
    return this.#db.prepare(sql).get(...args) as T | undefined;
  }
  #run(sql: string, ...args: SQLInputValue[]): number {
    return Number(this.#db.prepare(sql).run(...args).changes);
  }
  /** IMMEDIATE takes the write lock first, so no other process can act between check and write. */
  #exclusive<T>(work: () => T): T {
    if (this.#db.isTransaction) return work();
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (err) {
      this.#db.exec('ROLLBACK');
      throw err;
    }
  }

  /** Many writes, one commit. */
  batch(work: () => void): void {
    this.#exclusive(work);
  }

  close(): void {
    this.#db.close();
  }

  // ---- request budget --------------------------------------------------------------------------

  /** When a request of this urgency could next start, judged by the budget alone. */
  #freeAt(urgent: boolean, now: number): number {
    const limit = this.#env.MAX_REQUESTS_PER_24_HOURS - (urgent ? 0 : this.#env.RESERVED_REQUESTS);
    if (limit <= 0) return now + DAY_MS;
    // The newest `limit` requests must include one that has already left the window.
    const row = this.#get<{ at: number }>(
      'SELECT at FROM requests WHERE at > ? ORDER BY at DESC LIMIT 1 OFFSET ?',
      now - DAY_MS,
      limit - 1,
    );
    return row ? row.at + DAY_MS : now;
  }

  reserve(
    sourceId: string,
    path: string,
    kind: RequestKind,
    intent: Intent,
    minIntervalMs: number,
  ): Reservation {
    return this.#exclusive((): Reservation => {
      const now = Date.now();
      if ((this.pageFetchedAt(intent.key) ?? 0) > intent.since) {
        this.count('duplicateRequestsPrevented');
        return { state: 'ALREADY_SAVED' };
      }
      const until = this.#freeAt(URGENT_REASONS.includes(intent.reason), now);
      if (until > now) return { state: 'EXHAUSTED', until };
      // A crashed worker never finishes its request; its slot is free once the timeout has passed.
      const active = this.#get<{ n: number }>(
        'SELECT count(*) AS n FROM requests WHERE finished_at IS NULL AND at > ?',
        now - this.#env.REQUEST_TIMEOUT_MS - 5000,
      )!.n;
      if (active >= this.#env.MAX_CONCURRENT_REQUESTS) return { state: 'WAIT', ms: 100 };
      const last = this.#get<{ at: number | null }>(
        'SELECT max(at) AS at FROM requests WHERE source_id = ?',
        sourceId,
      )!.at;
      const gap = (last ?? 0) + minIntervalMs - now;
      if (gap > 0) return { state: 'WAIT', ms: Math.min(gap, minIntervalMs) };

      this.#run('DELETE FROM requests WHERE at < ?', now - LEDGER_RETENTION_MS);
      const { lastInsertRowid } = this.#db
        .prepare('INSERT INTO requests (at, source_id, path, kind, reason) VALUES (?, ?, ?, ?, ?)')
        .run(now, sourceId, path, kind, intent.reason);
      return { state: 'GRANTED', id: Number(lastInsertRowid) };
    });
  }

  finish(id: number, outcome: string): void {
    this.#run(
      'UPDATE requests SET finished_at = ?, outcome = ? WHERE id = ?',
      Date.now(),
      outcome,
      id,
    );
  }

  budget() {
    const now = Date.now();
    const maximum = this.#env.MAX_REQUESTS_PER_24_HOURS;
    const consumed = this.#get<{ n: number }>(
      'SELECT count(*) AS n FROM requests WHERE at > ?',
      now - DAY_MS,
    )!.n;
    return {
      maximumPer24Hours: maximum,
      consumed,
      remaining: Math.max(0, maximum - consumed),
      reservedForUrgent: this.#env.RESERVED_REQUESTS,
      nextRequestAt: this.#freeAt(false, now),
      nextUrgentRequestAt: this.#freeAt(true, now),
    };
  }

  recentRequests() {
    return this.#all<{
      at: number;
      sourceId: string;
      path: string;
      kind: RequestKind;
      reason: Reason;
      outcome: string | null;
    }>(
      `SELECT at, source_id AS sourceId, path, kind, reason, outcome FROM requests
       WHERE at > ? ORDER BY id DESC`,
      Date.now() - DAY_MS,
    ).map((r) => ({
      ...r,
      at: new Date(r.at).toISOString(),
      outcome: r.outcome ?? 'IN_PROGRESS',
      explanation: REASONS[r.reason],
    }));
  }

  // ---- saved pages -----------------------------------------------------------------------------

  pageFetchedAt(key: string): number | undefined {
    return this.#get<{ at: number }>('SELECT fetched_at AS at FROM pages WHERE key = ?', key)?.at;
  }

  page(key: string): SavedPage | undefined {
    const row = this.#get<Omit<SavedPage, 'body'> & { body: Uint8Array }>(
      `SELECT body, fetched_at AS fetchedAt, etag, last_modified AS lastModified
       FROM pages WHERE key = ?`,
      key,
    );
    return row && { ...row, body: gunzipSync(row.body).toString() };
  }

  /** Replaces every older copy of the same URL, whatever listing entry it was read for. */
  savePage(key: string, url: string, page: SavedPage): void {
    const body = gzipSync(page.body);
    this.#exclusive(() => {
      this.#run('DELETE FROM pages WHERE url = ?', url);
      this.#run(
        'INSERT INTO pages (key, url, body, fetched_at, etag, last_modified) VALUES (?, ?, ?, ?, ?, ?)',
        key,
        url,
        body,
        page.fetchedAt,
        page.etag,
        page.lastModified,
      );
      this.#run(
        'DELETE FROM pages WHERE key NOT IN (SELECT key FROM pages ORDER BY fetched_at DESC LIMIT ?)',
        this.#env.CACHE_MAX_ENTRIES,
      );
    });
  }

  touchPage(key: string, fetchedAt: number): void {
    this.#run('UPDATE pages SET fetched_at = ? WHERE key = ?', fetchedAt, key);
  }

  pageCount(): number {
    return this.#get<{ n: number }>('SELECT count(*) AS n FROM pages')!.n;
  }

  // ---- records ---------------------------------------------------------------------------------

  #toRecord = (row: { json: string; changedAt: number; checkedAt: number }): StoredRecord => ({
    record: JSON.parse(row.json) as Notification,
    changedAt: row.changedAt,
    checkedAt: row.checkedAt,
  });

  record(id: string): StoredRecord | undefined {
    const row = this.#get<{ json: string; changedAt: number; checkedAt: number }>(
      'SELECT json, changed_at AS changedAt, checked_at AS checkedAt FROM records WHERE id = ?',
      id,
    );
    return row && this.#toRecord(row);
  }

  records(): StoredRecord[] {
    return this.#all<{ json: string; changedAt: number; checkedAt: number }>(
      'SELECT json, changed_at AS changedAt, checked_at AS checkedAt FROM records ORDER BY id',
    ).map(this.#toRecord);
  }

  listRecords(filter: {
    sourceId?: string | undefined;
    category?: string | undefined;
    cursor?: string | undefined;
    changedAfter: number;
    limit: number;
  }): Notification[] {
    return this.#all<{ json: string }>(
      `SELECT json FROM records WHERE (?1 IS NULL OR source_id = ?1) AND (?2 IS NULL OR category = ?2)
       AND changed_at > ?3 AND id > ?4 ORDER BY id LIMIT ?5`,
      filter.sourceId ?? null,
      filter.category ?? null,
      filter.changedAfter,
      filter.cursor ?? '',
      filter.limit,
    ).map((r) => JSON.parse(r.json) as Notification);
  }

  saveRecord(record: Notification, changedAt: number): void {
    const now = Date.now();
    this.#run(
      `INSERT INTO records (id, source_id, category, json, changed_at, seen_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET json = excluded.json, changed_at = excluded.changed_at,
         seen_at = excluded.seen_at`,
      record.id,
      record.source.id,
      record.category,
      JSON.stringify(record),
      changedAt,
      now,
    );
    this.#run(
      'DELETE FROM records WHERE id IN (SELECT id FROM records ORDER BY seen_at DESC, id LIMIT -1 OFFSET ?)',
      MAX_STORED_RECORDS,
    );
  }

  markChecked(id: string): void {
    this.#run('UPDATE records SET checked_at = ? WHERE id = ?', Date.now(), id);
  }

  // ---- job queue -------------------------------------------------------------------------------

  /** Returns false when the same work was already queued; the more urgent of the two wins. */
  enqueue(job: NewJob): boolean {
    const key = [job.kind, job.recordId ?? `${job.sourceId}|${job.category}`].join('|');
    const now = Date.now();
    return this.#exclusive(() => {
      const added = this.#run(
        `INSERT OR IGNORE INTO jobs
           (key, kind, source_id, category, record_id, reason, priority, enqueued_at, not_before)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        key,
        job.kind,
        job.sourceId,
        job.category,
        job.recordId,
        job.reason,
        job.priority,
        now,
        job.notBefore ?? now,
      );
      if (added) return true;
      this.#run(
        'UPDATE jobs SET priority = ?1, reason = ?2 WHERE key = ?3 AND priority > ?1',
        job.priority,
        job.reason,
        key,
      );
      if (job.kind === 'LISTING') this.count('duplicateRequestsPrevented');
      return false;
    });
  }

  /**
   * Takes the most urgent job that may run now and hides it for `leaseMs`. If this process dies,
   * the job becomes visible again by itself.
   */
  claim(leaseMs: number, aiReady: boolean): Job | undefined {
    return this.#exclusive(() => {
      const now = Date.now();
      const urgent = URGENT_REASONS.map((r) => `'${r}'`).join(', ');
      const job = this.#get<Job>(
        `SELECT key, kind, source_id AS sourceId, category, record_id AS recordId, reason, priority,
           enqueued_at AS enqueuedAt, not_before AS notBefore, attempts
         FROM jobs WHERE not_before <= ?1 AND (
           (kind = 'AI' AND ?2) OR (kind <> 'AI' AND (?3 OR (?4 AND reason IN (${urgent})))))
         ORDER BY priority * ${AGING_MS} + enqueued_at, key LIMIT 1`,
        now,
        aiReady ? 1 : 0,
        this.#freeAt(false, now) <= now ? 1 : 0,
        this.#freeAt(true, now) <= now ? 1 : 0,
      );
      if (job) this.#run('UPDATE jobs SET not_before = ? WHERE key = ?', now + leaseMs, job.key);
      return job;
    });
  }

  reschedule(key: string, notBefore: number, attempts: number): void {
    this.#run(
      'UPDATE jobs SET not_before = ?, attempts = ? WHERE key = ?',
      notBefore,
      attempts,
      key,
    );
  }

  complete(key: string): void {
    this.#run('DELETE FROM jobs WHERE key = ?', key);
  }

  /** Makes a source's postponed work eligible again, after an operator has confirmed access. */
  releaseSource(sourceId: string): void {
    this.#run('UPDATE jobs SET not_before = ? WHERE source_id = ?', Date.now(), sourceId);
  }

  jobs(): Job[] {
    return this.#all<Job>(
      `SELECT key, kind, source_id AS sourceId, category, record_id AS recordId, reason, priority,
         enqueued_at AS enqueuedAt, not_before AS notBefore, attempts
       FROM jobs ORDER BY priority * ${AGING_MS} + enqueued_at, key`,
    );
  }

  // ---- AI results, counters and small state ----------------------------------------------------

  /** `null` facts mean the content was tried and gave nothing usable. */
  aiResult(hash: string): { facts: unknown } | undefined {
    const row = this.#get<{ json: string | null }>(
      'SELECT json FROM ai_results WHERE hash = ?',
      hash,
    );
    return row && { facts: row.json === null ? null : (JSON.parse(row.json) as unknown) };
  }

  saveAiResult(hash: string, model: string, facts: unknown): void {
    this.#run(
      'INSERT OR REPLACE INTO ai_results (hash, model, json, at) VALUES (?, ?, ?, ?)',
      hash,
      model,
      facts === null ? null : JSON.stringify(facts),
      Date.now(),
    );
  }

  get(key: string): unknown {
    const row = this.#get<{ value: string }>('SELECT value FROM kv WHERE key = ?', key);
    return row && (JSON.parse(row.value) as unknown);
  }

  set(key: string, value: unknown): void {
    this.#run('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)', key, JSON.stringify(value));
  }

  count(name: string, by = 1): void {
    this.#run(
      `INSERT INTO kv (key, value) VALUES (?1, ?2)
       ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + ?2`,
      `count:${name}`,
      by,
    );
  }

  counter(name: string): number {
    return Number(this.get(`count:${name}`) ?? 0);
  }
}
