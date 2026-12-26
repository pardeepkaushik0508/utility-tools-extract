import Anthropic from '@anthropic-ai/sdk';
import { ADAPTERS } from '../adapters/index.ts';
import {
  CATEGORY_PRIORITY,
  DEADLINE_WINDOW_DAYS,
  DETAIL_TTL_MS,
  MAX_LISTING_ITEMS,
  MAX_STALE_MS,
  SIGNAL_SPACING_MS,
  type Category,
} from '../config/constants.ts';
import type { Env } from '../config/env.ts';
import { isEnabled, SOURCES, type SourceConfig } from '../config/sources.ts';
import { applyFacts, pageText } from '../extractors/facts.extractor.ts';
import { finalize, todayInIndia } from '../extractors/finalize.ts';
import { parseMarkup } from '../extractors/html.ts';
import type { Draft } from '../extractors/record.ts';
import { AppError, toAppError } from '../utils/errors.ts';
import { Limiter } from '../utils/limiter.ts';
import type { Logger } from '../utils/logger.ts';
import { LruMap } from '../utils/lru.ts';
import type { Notification } from '../validators/notification.schema.ts';
import type {
  ExtractRequest,
  ListQuery,
  SignalRequest,
  SyncRequest,
} from '../validators/request.schema.ts';
import type { AiService } from './ai.service.ts';
import { coverage } from './coverage.ts';
import {
  compareWithKnown,
  reconcile,
  type ChangeType,
  type Known,
} from './deduplication.service.ts';
import { HealthService } from './health.service.ts';
import type { HttpService, Validators } from './http.service.ts';
import { DAY_MS, URGENT_REASONS, type Job, type Reason, type Store } from './store.service.ts';

interface CachedPage extends Validators {
  value: unknown;
  fetchedAt: number;
}
interface Page<T> {
  value: T;
  fetchedAt: number;
  cached: boolean;
  /** Set when a refresh failed and the previous good copy is being served instead. */
  staleBecause: AppError | null;
}
interface ParsedListing {
  drafts: Draft[];
  skipped: number;
}
interface FetchOptions {
  /** Defaults to whichever cache reason applies. */
  reason?: Reason | undefined;
  /** Ask the source even though the saved copy is still fresh. */
  force?: boolean;
  /** An operator's explicit test; may contact a source that refused access. */
  probe?: boolean;
}
export interface SourceProblem {
  sourceId: string;
  category: Category;
  code: string;
  message: string;
}
interface ExtractResult {
  records: Notification[];
  available: number;
  nextCursor: string | null;
  cached: boolean;
  stale: boolean;
  partial: boolean;
  skippedRows: number;
  rejectedRecords: number;
  errors: SourceProblem[];
}

const TIMED_OUT = Symbol('timed out');
const JOB_LEASE_MS = 10 * 60_000;
const MAX_AI_ATTEMPTS = 3;

const lastDay = (d: { date: string | null; endDate: string | null } | null) =>
  d ? (d.endDate ?? d.date) : null;
/** Whole days from today in India to the nearest open deadline; null when there is none ahead. */
function daysToDeadline(r: Notification, now: number): number | null {
  const today = Date.parse(todayInIndia(now));
  const days = [r.importantDates.applicationEnd, r.importantDates.feeDeadline]
    .map(lastDay)
    .filter((d) => d !== null)
    .map((d) => (Date.parse(d) - today) / DAY_MS)
    .filter((n) => n >= 0);
  return days.length ? Math.min(...days) : null;
}

export class ExtractionService {
  readonly health: HealthService;
  /** Set by the scheduler; called whenever work is queued. */
  onWork: (() => void) | undefined;
  readonly #env: Env;
  readonly #http: HttpService;
  readonly #store: Store;
  readonly #ai: AiService;
  readonly #log: Logger;
  readonly #pages: LruMap<CachedPage>;
  readonly #inFlight = new Map<string, Promise<Page<unknown>>>();
  readonly #global: Limiter;
  readonly #startedAt = Date.now();
  readonly #stats = {
    cacheHits: 0,
    cacheMisses: 0,
    staleServed: 0,
    upstreamFetches: 0,
    upstreamNotModified: 0,
    upstreamFailures: 0,
    recordsExtracted: 0,
    recordsRejected: 0,
  };

  constructor(env: Env, http: HttpService, store: Store, ai: AiService, log: Logger) {
    this.#env = env;
    this.#http = http;
    this.#store = store;
    this.#ai = ai;
    this.health = new HealthService(store);
    this.#log = log;
    this.#pages = new LruMap(env.CACHE_MAX_ENTRIES);
    this.#global = new Limiter(env.MAX_CONCURRENT_REQUESTS, 50);
  }

  // ---- source registry -------------------------------------------------------------------------

  describeSource(source: SourceConfig) {
    const enabled = isEnabled(source, this.#env);
    return {
      id: source.id,
      name: source.name,
      type: source.type,
      hostname: source.hostname,
      enabled,
      permission: source.permission,
      permissionNote: source.permissionNote,
      reviewedAt: source.reviewedAt,
      categories: Object.keys(source.listings) as Category[],
      supportsDetails: !!ADAPTERS[source.id]?.parseDetail,
      minIntervalMs: source.minIntervalMs,
      health: this.health.report(source, enabled),
    };
  }

  getSource(id: string): SourceConfig {
    const source = SOURCES.find((s) => s.id === id);
    if (!source) throw new AppError('SOURCE_NOT_FOUND', 404, 'No source has this id.');
    return source;
  }

  #requireEnabled(id: string): SourceConfig {
    const source = this.getSource(id);
    if (!isEnabled(source, this.#env)) {
      throw new AppError('SOURCE_DISABLED', 403, 'This source is not enabled on this server.');
    }
    return source;
  }

  // ---- saved pages -----------------------------------------------------------------------------

  /** The saved copy, parsed. Memory only avoids parsing again; the store is what counts. */
  #load<T>(key: string, parse: (markup: string) => T): CachedPage | undefined {
    const fetchedAt = this.#store.pageFetchedAt(key);
    if (fetchedAt === undefined) return undefined;
    const parsed = this.#pages.get(key);
    if (parsed?.fetchedAt === fetchedAt) return parsed;
    const saved = this.#store.page(key);
    if (!saved) return undefined;
    try {
      const { body, ...rest } = saved;
      const entry: CachedPage = { ...rest, value: parse(body) };
      this.#pages.set(key, entry);
      return entry;
    } catch {
      return undefined; // Saved by a version whose parser accepted it; treat as never fetched.
    }
  }

  /** Saved page, or one shared fetch. A failed refresh falls back to the previous copy. */
  async #page<T>(
    source: SourceConfig,
    url: string,
    parse: (markup: string) => T,
    options: FetchOptions,
    key = url,
  ): Promise<Page<T>> {
    const isListing = key === url;
    const entry = this.#env.CACHE_ENABLED ? this.#load(key, parse) : undefined;
    const age = entry ? Date.now() - entry.fetchedAt : Infinity;
    const ttl = isListing ? this.#env.CACHE_TTL_SECONDS * 1000 : DETAIL_TTL_MS;
    if (entry && !options.force && age < ttl) {
      this.#stats.cacheHits++;
      return {
        value: entry.value as T,
        fetchedAt: entry.fetchedAt,
        cached: true,
        staleBecause: null,
      };
    }
    const running = this.#inFlight.get(key);
    if (running) {
      this.#store.count('duplicateRequestsPrevented');
      return (await running) as Page<T>;
    }

    this.#stats.cacheMisses++;
    const usable = age < (isListing ? 0 : DETAIL_TTL_MS) + MAX_STALE_MS ? entry : undefined;
    const reason = options.reason ?? (entry ? 'CACHE_REFRESH' : 'FIRST_FETCH');
    const job = this.#refresh(source, url, key, parse, usable, reason, !!options.probe).finally(
      () => this.#inFlight.delete(key),
    );
    this.#inFlight.set(key, job);
    return job;
  }

  async #refresh<T>(
    source: SourceConfig,
    url: string,
    key: string,
    parse: (m: string) => T,
    entry: CachedPage | undefined,
    reason: Reason,
    probe: boolean,
  ): Promise<Page<T>> {
    const started = Date.now();
    const log = (status: string, extra = {}) =>
      this.#log.info(
        {
          operation: 'fetch',
          sourceId: source.id,
          path: new URL(url).pathname,
          reason,
          status,
          durationMs: Date.now() - started,
          ...extra,
        },
        'source fetch',
      );
    try {
      const result = await this.#global.run(() => {
        // Checked when the slot is granted, so queued work stops as soon as a source refuses.
        this.health.assertCanFetch(source, probe);
        this.#stats.upstreamFetches++;
        return this.#http.fetchPage(source, url, entry, { reason, key, since: started });
      });
      const fetchedAt = Date.now();
      if (result.notModified) {
        this.#stats.upstreamNotModified++;
        this.#store.touchPage(key, fetchedAt);
        this.#pages.set(key, { ...entry!, fetchedAt });
        this.health.success(source.id);
        log('not_modified');
        return { value: entry!.value as T, fetchedAt, cached: true, staleBecause: null };
      }
      const value = parse(result.body);
      if (process.memoryUsage().rss > this.#env.MEMORY_SOFT_LIMIT_MB * 1048576) {
        this.#log.warn({ operation: 'memory' }, 'soft memory limit reached; page cache cleared');
        this.#pages.clear();
      }
      const { etag, lastModified } = result;
      this.#store.savePage(key, url, { body: result.body, fetchedAt, etag, lastModified });
      this.#pages.set(key, { value, fetchedAt, etag, lastModified });
      this.health.success(source.id);
      log('ok');
      return { value, fetchedAt, cached: false, staleBecause: null };
    } catch (raw) {
      const err = toAppError(raw);
      const saved = err.code === 'ALREADY_SAVED' && this.#load(key, parse);
      if (saved) {
        return {
          value: saved.value as T,
          fetchedAt: saved.fetchedAt,
          cached: true,
          staleBecause: null,
        };
      }
      if (err !== raw)
        this.#log.error({ err: raw, sourceId: source.id }, 'unexpected extraction error');
      this.#stats.upstreamFailures++;
      // One unusual or removed detail page says nothing about the source; callers still see the error.
      const isListing = key === url;
      if (isListing || !['SOURCE_PARSER_CHANGED', 'SOURCE_BAD_RESPONSE'].includes(err.code)) {
        this.health.failure(source.id, err);
      }
      log('failed', { errorCode: err.code });
      if (!entry) throw err;
      this.#stats.staleServed++;
      return {
        value: entry.value as T,
        fetchedAt: entry.fetchedAt,
        cached: true,
        staleBecause: err,
      };
    }
  }

  #listingPage(source: SourceConfig, category: Category) {
    const path = source.listings[category];
    if (!path) {
      throw new AppError(
        'CATEGORY_NOT_SUPPORTED',
        422,
        'This source does not provide this category.',
      );
    }
    const url = `https://${source.hostname}${path}`;
    const parse = (markup: string): ParsedListing => {
      const { drafts, skipped } = ADAPTERS[source.id]!.parseListing(markup, {
        source,
        category,
        url,
      });
      if (!drafts.length && skipped) {
        throw new AppError(
          'SOURCE_PARSER_CHANGED',
          502,
          'Rows were present but none could be read.',
        );
      }
      return { drafts: drafts.slice(0, MAX_LISTING_ITEMS), skipped };
    };
    return { url, parse };
  }

  /** A fresh response is mined completely, whatever part of it the caller asked for. */
  async #listing(
    source: SourceConfig,
    category: Category,
    options: FetchOptions = {},
  ): Promise<Page<ParsedListing>> {
    const { url, parse } = this.#listingPage(source, category);
    const page = await this.#page(source, url, parse, options);
    if (!page.cached) this.#ingest(source, page);
    return page;
  }

  /** Remembers every item of a listing and queues the detail pages that are missing. */
  #ingest(source: SourceConfig, page: Page<ParsedListing>): void {
    this.#store.batch(() => {
      for (const draft of page.value.drafts) {
        const listing = finalize(draft.record, page.fetchedAt);
        if (!listing) continue;
        const previous = this.#store.record(listing.id)?.record;
        const hasDetails =
          previous?.extraction.level === 'DETAIL' &&
          previous.listingFingerprint === listing.listingFingerprint;
        const wantsDetails =
          draft.detailUrl &&
          ADAPTERS[source.id]!.parseDetail &&
          listing.verification.status !== 'EXPIRED';
        if (wantsDetails && !hasDetails) {
          this.#store.enqueue({
            kind: 'DETAIL',
            sourceId: source.id,
            category: listing.category,
            recordId: listing.id,
            reason: 'MISSING_DETAILS',
            priority: this.#detailPriority(listing, previous),
          });
        }
        this.#remember(listing);
      }
    });
    this.onWork?.();
  }

  #detailPriority(listing: Notification, previous: Notification | undefined): number {
    const days = daysToDeadline(listing, Date.now());
    if (days !== null && days <= DEADLINE_WINDOW_DAYS) return 1;
    // A changed entry whose details were known is a correction; one long known is an older gap.
    if (previous?.extraction.level === 'DETAIL')
      return Math.min(CATEGORY_PRIORITY[listing.category], CATEGORY_PRIORITY.corrections);
    return previous ? 9 : CATEGORY_PRIORITY[listing.category];
  }

  // A detail record builds on its listing entry, so a changed entry must not reuse the old one.
  #detailPage(source: SourceConfig, draft: Draft, listing: Notification) {
    const url = draft.detailUrl!;
    const parse = (markup: string): Notification => {
      const $ = parseMarkup(markup);
      const text = this.#ai.state === 'OFF' ? '' : pageText($, url);
      const record = structuredClone(draft.record);
      record.extraction.level = 'DETAIL';
      record.source.url = url;
      record.listingFingerprint = listing.listingFingerprint;
      ADAPTERS[source.id]!.parseDetail!($, record);
      const facts = text && this.#ai.known(text);
      if (facts) applyFacts(record, facts, text);
      return record;
    };
    return { url, parse, key: `${url}|${listing.listingFingerprint}` };
  }

  async #detail(
    source: SourceConfig,
    draft: Draft,
    listing: Notification,
    options: FetchOptions = {},
  ): Promise<Page<Notification>> {
    const { url, parse, key } = this.#detailPage(source, draft, listing);
    const page = await this.#page(
      source,
      url,
      parse,
      { reason: 'MISSING_DETAILS', ...options },
      key,
    );
    if (!page.cached && this.#ai.state !== 'OFF') {
      this.#store.enqueue({
        kind: 'AI',
        sourceId: source.id,
        category: listing.category,
        recordId: listing.id,
        reason: 'MISSING_DETAILS',
        priority: CATEGORY_PRIORITY[listing.category],
      });
      this.onWork?.();
    }
    return page;
  }

  // ---- operations ------------------------------------------------------------------------------

  /** Resolves to TIMED_OUT at the deadline. The fetch itself continues, bounded, to fill the cache. */
  async #before<T>(deadline: number, work: Promise<T>): Promise<T | typeof TIMED_OUT> {
    let timer: NodeJS.Timeout | undefined;
    const expiry = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, deadline - Date.now()));
    });
    work.catch(() => {}); // Observed here in case the deadline wins the race.
    try {
      return await Promise.race([work, expiry]);
    } finally {
      clearTimeout(timer);
    }
  }

  async extract(
    req: ExtractRequest,
    deadline = Date.now() + this.#env.OPERATION_TIMEOUT_MS,
  ): Promise<ExtractResult> {
    const source = this.#requireEnabled(req.sourceId);
    const { category } = req;
    const problem = (e: AppError): SourceProblem => ({
      sourceId: source.id,
      category,
      code: e.code,
      message: e.message,
    });

    const page = await this.#before(deadline, this.#listing(source, category));
    if (page === TIMED_OUT) {
      throw new AppError(
        'OPERATION_TIMEOUT',
        504,
        'The source listing was not ready in time; try again shortly.',
        30,
      );
    }
    const errors = page.staleBecause ? [problem(page.staleBecause)] : [];
    let stale = !!page.staleBecause;
    let cached = page.cached;
    let partial = false;

    const { drafts, skipped } = page.value;
    let start = 0;
    if (req.cursor) {
      start = drafts.findIndex((d) => d.record.id === req.cursor) + 1;
      if (!start)
        throw new AppError('CURSOR_EXPIRED', 409, 'The listing changed; restart without a cursor.');
    }
    const selected = drafts.slice(start, start + req.limit);
    const wantDetails = req.includeDetails && !!ADAPTERS[source.id]!.parseDetail;

    const records: Notification[] = [];
    const hitsBefore = this.#stats.cacheHits - (page.cached && !page.staleBecause ? 1 : 0);
    let rejected = 0;
    let stopDetails: AppError | null = null;
    for (const draft of selected) {
      const listing = finalize(draft.record, page.fetchedAt);
      let record = listing;
      if (listing && wantDetails && draft.detailUrl) {
        let reason: string | null = null;
        if (stopDetails || Date.now() >= deadline) {
          reason = stopDetails ? stopDetails.code : 'OPERATION_TIMEOUT';
        } else {
          try {
            const detail = await this.#before(deadline, this.#detail(source, draft, listing));
            if (detail === TIMED_OUT) {
              reason = 'OPERATION_TIMEOUT';
            } else {
              record = finalize(detail.value, detail.fetchedAt);
              cached &&= detail.cached;
              if (detail.staleBecause) {
                stale = true;
                errors.push(problem(detail.staleBecause));
              }
            }
          } catch (raw) {
            const err = toAppError(raw);
            reason = err.code;
            if (
              [
                'SOURCE_ACCESS_DENIED',
                'SOURCE_RATE_LIMITED',
                'SOURCE_CIRCUIT_OPEN',
                'SERVICE_BUSY',
                'REQUEST_BUDGET_EXHAUSTED',
              ].includes(err.code)
            )
              stopDetails = err;
            errors.push(problem(err));
          }
        }
        if (reason && record) {
          partial = true;
          record.verification.warnings.push({
            code: 'DETAIL_UNAVAILABLE',
            field: 'extraction',
            message: `Only listing data is included (${reason}).`,
          });
        }
      }
      if (!record) {
        rejected++;
        continue;
      }
      records.push(record);
    }
    this.#store.batch(() => {
      for (const r of records) {
        this.#remember(r);
        if (r.extraction.level === 'DETAIL') this.#store.complete(`DETAIL|${r.id}`);
      }
      const hits = this.#stats.cacheHits - hitsBefore;
      if (hits > 0) this.#store.count('duplicateRequestsPrevented', hits);
    });
    if (rejected) {
      this.#stats.recordsRejected += rejected;
      const err = new AppError(
        'SOURCE_VALIDATION_FAILED',
        502,
        `${rejected} record(s) failed validation and were left out.`,
      );
      errors.push(problem(err));
      if (!records.length) {
        this.health.failure(source.id, err);
        throw err;
      }
    }
    this.#stats.recordsExtracted += records.length;
    const last = selected.at(-1);
    return {
      records,
      available: drafts.length,
      nextCursor: last && start + selected.length < drafts.length ? last.record.id : null,
      cached,
      stale,
      partial,
      skippedRows: skipped,
      rejectedRecords: rejected,
      errors,
    };
  }

  /** Keeps detail data when a later listing-only run sees the same, unchanged listing entry. */
  #remember(record: Notification): void {
    const previous = this.#store.record(record.id);
    const same = previous && compareWithKnown(record, previous.record) === 'UNCHANGED';
    if (
      same &&
      previous.record.extraction.level === 'DETAIL' &&
      record.extraction.level !== 'DETAIL'
    )
      return;
    // An unchanged record is saved again for its newer retrieval time, but keeps its change time.
    this.#store.saveRecord(record, same ? previous.changedAt : Date.now());
  }

  // ---- queued work -----------------------------------------------------------------------------

  /** Queues a refresh of a source's listings because someone authorised says there is news. */
  signal(req: SignalRequest) {
    const source = this.#requireEnabled(req.sourceId);
    const categories = (Object.keys(source.listings) as Category[]).filter(
      (c) => !req.categories || req.categories.includes(c),
    );
    if (!categories.length)
      throw new AppError(
        'CATEGORY_NOT_SUPPORTED',
        422,
        'This source does not provide these categories.',
      );
    const queued = categories.map((category) => {
      const { url } = this.#listingPage(source, category);
      const spaced = (this.#store.pageFetchedAt(url) ?? 0) + SIGNAL_SPACING_MS;
      const notBefore = Math.max(Date.now(), spaced);
      const added = this.#store.enqueue({
        kind: 'LISTING',
        sourceId: source.id,
        category,
        recordId: null,
        reason: req.type,
        priority: CATEGORY_PRIORITY[category],
        notBefore,
      });
      return { category, alreadyQueued: !added, notBefore: new Date(notBefore).toISOString() };
    });
    this.onWork?.();
    return queued;
  }

  /** Queues records whose deadline is close and unchecked for a day; returns when one is next due. */
  #queueDeadlineChecks(): number | null {
    const now = Date.now();
    let next: number | null = null;
    for (const { record: r, checkedAt } of this.#store.records()) {
      const source = SOURCES.find((s) => s.id === r.source.id);
      const days = daysToDeadline(r, now);
      if (days === null || !source || !isEnabled(source, this.#env)) continue;
      const windowOpens = now + (days - DEADLINE_WINDOW_DAYS) * DAY_MS;
      const due = Math.max(
        Date.parse(r.source.fetchedAt) + DAY_MS,
        checkedAt + DAY_MS,
        windowOpens,
      );
      if (due > now) {
        next = Math.min(next ?? due, due);
        continue;
      }
      const isDetail = r.extraction.level === 'DETAIL';
      this.#store.enqueue({
        kind: isDetail ? 'DETAIL' : 'LISTING',
        sourceId: source.id,
        category: r.category,
        recordId: isDetail ? r.id : null,
        reason: 'DEADLINE_VERIFICATION',
        priority: 1,
      });
      // Marked now, not on success: the queued job keeps retrying, and this must not queue it twice.
      this.#store.markChecked(r.id);
    }
    return next;
  }

  /** Runs the most urgent eligible job. False when nothing may run now. */
  async runNextJob(): Promise<boolean> {
    this.#queueDeadlineChecks();
    const job = this.#store.claim(JOB_LEASE_MS, this.#ai.state === 'READY');
    if (!job) return false;
    try {
      await (job.kind === 'AI' ? this.#readWithAi(job) : this.#fetchFor(job));
      // shortcut: a signal arriving during this very fetch is dropped, use a job version if it matters.
      this.#store.complete(job.key);
    } catch (raw) {
      this.#postpone(job, raw);
    }
    return true;
  }

  #savedDraft(source: SourceConfig, job: Job) {
    const { url, parse } = this.#listingPage(source, job.category);
    const saved = this.#load(url, parse);
    const draft = (saved?.value as ParsedListing | undefined)?.drafts.find(
      (d) => d.record.id === job.recordId,
    );
    const listing = draft?.detailUrl ? finalize(draft.record, saved!.fetchedAt) : null;
    return draft && listing ? { draft, listing } : null;
  }

  async #fetchFor(job: Job): Promise<void> {
    const source = this.#requireEnabled(job.sourceId);
    const { reason } = job;
    const alreadyDone = (key: string) => (this.#store.pageFetchedAt(key) ?? 0) > job.enqueuedAt;
    if (job.kind === 'LISTING') {
      if (alreadyDone(this.#listingPage(source, job.category).url)) {
        this.#store.count('duplicateRequestsPrevented');
        return;
      }
      const page = await this.#listing(source, job.category, { reason, force: true });
      if (page.staleBecause) throw page.staleBecause;
      return;
    }
    // Gone from the listing, or closed since it was queued: no longer worth a request.
    const found = this.#savedDraft(source, job);
    if (!found || found.listing.verification.status === 'EXPIRED') return;
    const { draft, listing } = found;
    const page = await this.#detail(source, draft, listing, {
      reason,
      force:
        reason === 'DEADLINE_VERIFICATION' &&
        !alreadyDone(this.#detailPage(source, draft, listing).key),
    });
    if (page.staleBecause) throw page.staleBecause;
    const record = finalize(page.value, page.fetchedAt);
    if (record) this.#remember(record);
  }

  /** Works on saved text only. The answer is stored, then the saved page is read again with it. */
  async #readWithAi(job: Job): Promise<void> {
    const source = this.getSource(job.sourceId);
    const found = this.#savedDraft(source, job);
    if (!found) return;
    const { url, parse, key } = this.#detailPage(source, found.draft, found.listing);
    const saved = this.#store.page(key);
    if (!saved) return;
    const text = pageText(parseMarkup(saved.body), url);
    try {
      await this.#ai.read(text);
    } catch (err) {
      // Outages and key problems are not the page's fault, so they do not use up its attempts.
      const outside =
        err instanceof Anthropic.APIError && !(err instanceof Anthropic.BadRequestError);
      if (outside || job.attempts + 1 < MAX_AI_ATTEMPTS) throw err;
      this.#ai.giveUp(text);
      return;
    }
    this.#pages.delete(key);
    const entry = this.#load(key, parse);
    const record = entry && finalize(entry.value as Notification, entry.fetchedAt);
    if (record) this.#remember(record);
  }

  #postpone(job: Job, raw: unknown): void {
    const outside =
      raw instanceof Anthropic.APIError && !(raw instanceof Anthropic.BadRequestError);
    const err = toAppError(raw);
    const minutes = (n: number) => n * 60_000;
    let attempts = job.attempts;
    let wait: number;
    if (outside) wait = minutes(60);
    else if (['SOURCE_ACCESS_DENIED', 'SOURCE_DISABLED'].includes(err.code))
      wait = DAY_MS; // Only looks at local state then; a suspended source is not contacted.
    else if (
      [
        'REQUEST_BUDGET_EXHAUSTED',
        'SOURCE_RATE_LIMITED',
        'SOURCE_CIRCUIT_OPEN',
        'SERVICE_BUSY',
        'SHUTTING_DOWN',
      ].includes(err.code)
    )
      wait = (err.retryAfterSeconds ?? 300) * 1000;
    else if (
      ['SOURCE_BAD_RESPONSE', 'SOURCE_PARSER_CHANGED', 'BLOCKED_DESTINATION'].includes(err.code)
    )
      wait = job.kind === 'DETAIL' ? DETAIL_TTL_MS : DAY_MS; // Repeating soon would not help.
    else wait = Math.min(minutes(15) * 4 ** attempts++, DAY_MS);
    this.#store.reschedule(job.key, Date.now() + wait, attempts);
    this.#log.warn(
      {
        operation: 'job',
        job: job.kind,
        sourceId: job.sourceId,
        errorCode: outside ? 'AI_UNAVAILABLE' : err.code,
        retryInSeconds: Math.round(wait / 1000),
      },
      'queued work postponed',
    );
  }

  /** The earliest time any queued work or deadline check may run; null when there is none. */
  nextWorkAt(): number | null {
    const { nextRequestAt, nextUrgentRequestAt } = this.#store.budget();
    const times = this.#store
      .jobs()
      .filter((j) => j.kind !== 'AI' || this.#ai.state === 'READY')
      .map((j) => {
        if (j.kind === 'AI') return j.notBefore;
        const free = URGENT_REASONS.includes(j.reason) ? nextUrgentRequestAt : nextRequestAt;
        return Math.max(j.notBefore, free);
      });
    const deadline = this.#queueDeadlineChecks();
    if (deadline !== null) times.push(deadline);
    return times.length ? Math.min(...times) : null;
  }

  async sync(req: SyncRequest) {
    const deadline = Date.now() + this.#env.OPERATION_TIMEOUT_MS;
    const sources = req.sourceIds
      ? [...new Set(req.sourceIds)].map((id) => this.#requireEnabled(id))
      : SOURCES.filter((s) => isEnabled(s, this.#env));
    if (!sources.length)
      throw new AppError('NO_ACTIVE_SOURCES', 503, 'No source is enabled on this server.');
    const targets = sources.flatMap((s) =>
      (Object.keys(s.listings) as Category[])
        .filter((c) => !req.categories || req.categories.includes(c))
        .map((category) => ({ sourceId: s.id, category })),
    );
    if (!targets.length)
      throw new AppError(
        'CATEGORY_NOT_SUPPORTED',
        422,
        'No selected source provides these categories.',
      );

    // Captured before extracting, which overwrites what this process remembers.
    const known = new Map<string, Known>(req.known.map((k) => [k.id, k]));
    if (!req.known.length)
      for (const { record } of this.#store.records()) known.set(record.id, record);

    const limit = Math.max(
      1,
      Math.min(
        req.limitPerCategory,
        Math.floor(this.#env.MAX_RECORDS_PER_REQUEST / targets.length),
      ),
    );
    const outcomes = await Promise.all(
      targets.map(async (target) => {
        try {
          return {
            target,
            result: await this.extract(
              { ...target, limit, includeDetails: req.includeDetails },
              deadline,
            ),
          };
        } catch (raw) {
          return { target, error: toAppError(raw) };
        }
      }),
    );

    const records = outcomes.flatMap((o) => o.result?.records ?? []).map((r) => structuredClone(r));
    const duplicateOf = reconcile(records);
    const summary: Record<ChangeType, number> = {
      NEW: 0,
      UPDATED: 0,
      UNCHANGED: 0,
      DUPLICATE: 0,
      NEEDS_REVIEW: 0,
    };
    const data = records.map((record) => {
      const original = duplicateOf.get(record.id) ?? null;
      const changeType: ChangeType = original
        ? 'DUPLICATE'
        : compareWithKnown(record, known.get(record.id));
      summary[changeType]++;
      return { changeType, duplicateOf: original, record };
    });
    const failed = outcomes.flatMap((o) => (o.error ? [o.error] : []));
    if (failed.length === outcomes.length) {
      throw new AppError(
        'ALL_SOURCES_FAILED',
        502,
        `Every source failed (${[...new Set(failed.map((e) => e.code))].join(', ')}).`,
      );
    }
    return {
      data,
      summary,
      targets: outcomes.map(({ target, result, error }) => ({
        ...target,
        ok: !error,
        returned: result?.records.length ?? 0,
        available: result?.available ?? null,
        nextCursor: result?.nextCursor ?? null,
        cached: result?.cached ?? false,
        stale: result?.stale ?? false,
        partial: result?.partial ?? false,
        errors: error
          ? [{ ...target, code: error.code, message: error.message }]
          : (result?.errors ?? []),
      })),
    };
  }

  /** One live request to the first listing, bypassing the cache. */
  async testSource(id: string) {
    const source = this.#requireEnabled(id);
    const category = Object.keys(source.listings)[0] as Category;
    const page = await this.#listing(source, category, {
      reason: 'ADMIN_TEST',
      force: true,
      probe: true,
    });
    if (page.staleBecause) throw page.staleBecause;
    this.#store.releaseSource(id);
    this.onWork?.();
    return {
      sourceId: id,
      category,
      itemsFound: page.value.drafts.length,
      skippedRows: page.value.skipped,
      health: this.health.report(source, true),
    };
  }

  /** Reads what is already stored; never contacts a source. */
  list(query: ListQuery) {
    const matches = this.#store.listRecords({
      sourceId: query.sourceId,
      category: query.category,
      cursor: query.cursor,
      changedAfter: query.updatedAfter ? Date.parse(query.updatedAfter) : 0,
      limit: query.limit + 1,
    });
    const records = matches.slice(0, query.limit);
    return { records, nextCursor: matches.length > records.length ? records.at(-1)!.id : null };
  }

  find(id: string): Notification {
    const stored = this.#store.record(id);
    if (!stored)
      throw new AppError('RECORD_NOT_FOUND', 404, 'This record is not stored; extract it again.');
    return stored.record;
  }

  isExpired = (r: Notification) =>
    Date.now() - Date.parse(r.source.fetchedAt) > this.#env.CACHE_TTL_SECONDS * 1000;

  statistics() {
    const iso = (ms: number) => new Date(ms).toISOString();
    const records = this.#store.records().map((r) => r.record);
    const next = this.nextWorkAt();
    const jobs = this.#store.jobs();
    const budget = this.#store.budget();
    const health = SOURCES.map((s) => this.health.report(s, isEnabled(s, this.#env)));
    return {
      startedAt: new Date(this.#startedAt).toISOString(),
      uptimeSeconds: Math.round((Date.now() - this.#startedAt) / 1000),
      ...this.#stats,
      cachedPages: this.#store.pageCount(),
      storedRecords: records.length,
      memoryRssMb: Math.round(process.memoryUsage().rss / 1048576),
      duplicateRequestsPrevented: this.#store.counter('duplicateRequestsPrevented'),
      requestBudget: {
        ...budget,
        nextRequestAt: iso(budget.nextRequestAt),
        nextUrgentRequestAt: iso(budget.nextUrgentRequestAt),
      },
      synchronization: {
        nextEligibleAt: next === null ? null : iso(next),
        lastSuccessfulAt:
          health
            .map((h) => h.lastSuccessAt)
            .sort()
            .at(-1) ?? null,
        queuedListings: jobs.filter((j) => j.kind === 'LISTING').length,
        missingDetailPages: jobs.filter(
          (j) => j.kind === 'DETAIL' && j.reason === 'MISSING_DETAILS',
        ).length,
        queuedDeadlineChecks: jobs.filter((j) => j.reason === 'DEADLINE_VERIFICATION').length,
      },
      notifications: coverage(records),
      ai: {
        state: this.#ai.state,
        model: this.#env.AI_MODEL,
        calls: this.#store.counter('aiCalls'),
        resultsReused: this.#store.counter('aiResultsReused'),
        processedRecords: records.filter((r) =>
          r.verification.warnings.some((w) => w.code === 'AI_EXTRACTED'),
        ).length,
        queued: jobs.filter((j) => j.kind === 'AI').length,
      },
      sourceHealth: Object.fromEntries(SOURCES.map((s, i) => [s.id, health[i]])),
      recentRequests: this.#store.recentRequests(),
    };
  }
}
