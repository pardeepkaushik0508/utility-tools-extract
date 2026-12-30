import { ADAPTERS } from '../adapters/index.ts';
import {
  BACKLOG_PRIORITY,
  CATEGORIES,
  CATEGORY_PRIORITY,
  DEADLINE_WINDOW_DAYS,
  DETAIL_TTL_MS,
  LISTING_PRIORITY,
  MAX_LISTING_ITEMS,
  MAX_NOTICE_AGE_DAYS,
  MAX_STALE_MS,
  PARSER_VERSION,
  SIGNAL_SPACING_MS,
  type Category,
} from '../config/constants.ts';
import type { Env } from '../config/env.ts';
import { isEnabled, SOURCES, type SourceConfig } from '../config/sources.ts';
import { applyFacts, pageText } from '../extractors/facts.extractor.ts';
import { finalize, todayInIndia } from '../extractors/finalize.ts';
import { parseMarkup } from '../extractors/html.ts';
import { applyPdf, pdfText, type PdfText } from '../extractors/pdf.extractor.ts';
import { createRecord, sha256, type Draft } from '../extractors/record.ts';
import { assertAllowedUrl } from '../security/url-guard.ts';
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
import { AiUnavailable, type AiService } from './ai.service.ts';
import { coverage, deadlines } from './coverage.ts';
import {
  classifyListing,
  compareWithKnown,
  reconcile,
  type ChangeType,
  recruitmentKey,
  type Known,
  type ListingKind,
} from './deduplication.service.ts';
import { HealthService } from './health.service.ts';
import { MAX_LOOKUP, type Lookup } from './delivery.service.ts';
import type { FetchResult, HttpService, Validators } from './http.service.ts';
import type { Worker } from './scheduler.service.ts';
import {
  DAY_MS,
  URGENT_REASONS,
  type Job,
  type NewJob,
  type PageType,
  type Reason,
  type RelatedRecord,
  type Store,
  type StoredRecord,
} from './store.service.ts';

interface CachedPage extends Validators {
  value: unknown;
  fetchedAt: number;
  outdated: boolean;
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
type Parser<T> = (body: string) => T | Promise<T>;
interface FetchOptions {
  /** Defaults to whichever cache reason applies. */
  reason?: Reason | undefined;
  /** Ask the source even though the saved copy is still fresh. */
  force?: boolean;
  /** An operator's explicit test; may contact a source that refused access. */
  probe?: boolean;
  pdf?: boolean;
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
const HOUR_MS = 60 * 60_000;
const JOB_LEASE_MS = 10 * 60_000;
const MAX_AI_ATTEMPTS = 3;

const iso = (ms: number) => new Date(ms).toISOString();
const pdfKey = (url: string) => `pdf|${url}`;
const detailKey = (url: string) => `detail|${url}`;
/** A download no parser could read. Kept beside the last good copy, which it must not replace. */
const failedKey = (key: string) => `failed|${key}`;
/** Documents of these list people by name; that is nothing an AI provider needs to see. */
const CANDIDATE_LISTS: readonly Category[] = ['results', 'merit_lists', 'document_verification'];
/** Whole days from today in India to the nearest open deadline; null when there is none ahead. */
function daysToDeadline(r: Notification, now: number): number | null {
  const today = Date.parse(todayInIndia(now));
  const days = deadlines(r)
    .map((d) => (Date.parse(d) - today) / DAY_MS)
    .filter((n) => n >= 0);
  return days.length ? Math.min(...days) : null;
}

const parserFailed = () =>
  new AppError('SOURCE_PARSER_CHANGED', 502, 'Rows were present but none could be read.');

/** False for closed notices, and for old ones that name no open deadline. */
function worthReading(r: Notification, now: number, historical: boolean): boolean {
  if (r.verification.status === 'EXPIRED') return false;
  if (historical) return true;
  // Results of last year's recruitments still appear; those of the years before are an archive.
  const years = (r.title.match(/\b20\d\d\b/g) ?? []).map(Number);
  const thisYear = Number(todayInIndia(now).slice(0, 4));
  if (years.length && Math.max(...years) < thisYear - 1 && daysToDeadline(r, now) === null)
    return false;
  const published = r.source.publishedAt?.date;
  const age = published ? now - Date.parse(published) : 0;
  return age <= MAX_NOTICE_AGE_DAYS * DAY_MS || daysToDeadline(r, now) !== null;
}

export class ExtractionService {
  readonly health: HealthService;
  /** Queued work in two lanes, each for a scheduler of its own. */
  readonly sourceWork: Worker = {
    onWork: undefined,
    runNextJob: () => this.runNextJob('SOURCES'),
    nextWorkAt: () => this.nextWorkAt('SOURCES'),
  };
  readonly aiWork: Worker = {
    onWork: undefined,
    runNextJob: () => this.runNextJob('AI'),
    nextWorkAt: () => this.nextWorkAt('AI'),
  };
  /** Called after records were saved, which may have queued deliveries. */
  onSaved: (() => void) | undefined;
  /** Asks UtilityTools which pages it has read; null when it does not answer. */
  askReceiver: ((pages: Lookup[]) => Promise<Set<string> | null>) | undefined;
  readonly #env: Env;
  readonly #http: HttpService;
  readonly #store: Store;
  readonly #ai: AiService;
  readonly #log: Logger;
  readonly #pages: LruMap<CachedPage>;
  readonly #inFlight = new Map<string, { view: string; page: Promise<Page<unknown>> }>();
  /** Listings being compared with the database; other callers wait, so each entry is judged once. */
  readonly #ingesting = new Map<string, Promise<void>>();
  /** Answers that could not be saved because the database was away. */
  readonly #unsaved = new Map<string, { result: FetchResult; fetchedAt: number }>();
  readonly #global: Limiter;
  readonly #startedAt = Date.now();
  /** Until then no AI provider takes any text, so no queued one is tried. */
  #aiPausedUntil = 0;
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

  #wake(): void {
    this.sourceWork.onWork?.();
    this.aiWork.onWork?.();
  }

  // ---- source registry -------------------------------------------------------------------------

  async describeSource(source: SourceConfig) {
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
      health: await this.health.report(source, enabled),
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
  async #load<T>(key: string, parse: Parser<T>, view = key): Promise<CachedPage | undefined> {
    const state = (await this.#store.pageStates([key])).get(key);
    if (!state) return undefined;
    const { fetchedAt, outdated } = state;
    const parsed = this.#pages.get(view);
    if (parsed?.fetchedAt === fetchedAt) return { ...parsed, outdated };
    const saved = await this.#store.page(key);
    if (!saved) return undefined;
    try {
      const { body, ...rest } = saved;
      const entry: CachedPage = { ...rest, outdated, value: await this.#parse(parse, body) };
      this.#pages.set(view, entry);
      return entry;
    } catch (err) {
      if (err instanceof AppError && err.code === 'STORAGE_UNAVAILABLE') throw err;
      return undefined; // Saved by a version whose parser accepted it; treat as never fetched.
    }
  }

  #parse<T>(parse: Parser<T>, body: string): Promise<T> {
    return this.#store.timings.time('parsing', () => parse(body));
  }

  /**
   * Saved page, or one shared fetch. A failed refresh falls back to the previous copy.
   * `view` names what `parse` makes of the page: one page can hold several categories.
   */
  async #page<T>(
    source: SourceConfig,
    url: string,
    parse: Parser<T>,
    options: FetchOptions,
    key = url,
    view = key,
  ): Promise<Page<T>> {
    const isListing = key === url;
    // Taken first, so a copy saved while this call was looking is recognised as new.
    const since = Date.now();
    const entry = this.#env.CACHE_ENABLED ? await this.#load(key, parse, view) : undefined;
    const age = entry ? Date.now() - entry.fetchedAt : Infinity;
    const ttl = isListing ? this.#env.CACHE_TTL_SECONDS * 1000 : DETAIL_TTL_MS;
    if (entry && !options.force && !entry.outdated && age < ttl) {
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
      await this.#store.count('duplicateRequestsPrevented');
      const page = await running.page;
      if (running.view === view) return page as Page<T>;
      const own = await this.#load(key, parse, view);
      if (own) return { ...page, value: own.value as T, cached: true };
      throw page.staleBecause ?? parserFailed();
    }

    // Nothing may be awaited between the check above and the entry below, or two callers would fetch.
    const usable = age < (isListing ? 0 : DETAIL_TTL_MS) + MAX_STALE_MS ? entry : undefined;
    const reason = options.reason ?? (entry ? 'CACHE_REFRESH' : 'FIRST_FETCH');
    const work = async (): Promise<Page<T>> => {
      if (!options.force) {
        try {
          const reread = await this.#reread(key, url, parse, view, ttl);
          if (reread) return reread;
        } catch (err) {
          if (!entry) throw err;
          const { value, fetchedAt } = entry;
          return { value: value as T, fetchedAt, cached: true, staleBecause: toAppError(err) };
        }
      }
      this.#stats.cacheMisses++;
      return this.#refresh(source, url, key, view, parse, usable, { ...options, reason, since });
    };
    const page = work().finally(() => this.#inFlight.delete(key));
    this.#inFlight.set(key, { view, page });
    return page;
  }

  /**
   * A page that could not be read when it was fetched. The parser may have learned to since; if not,
   * asking the source for the same page again would not help.
   */
  async #reread<T>(
    key: string,
    url: string,
    parse: Parser<T>,
    view: string,
    ttl: number,
  ): Promise<Page<T> | null> {
    const failed = await this.#store.page(failedKey(key));
    if (!failed || Date.now() - failed.fetchedAt >= ttl) return null;
    const value = await this.#parse(parse, failed.body);
    await this.#store.batch(async () => {
      await this.#store.savePage(key, url, failed);
      await this.#store.deletePage(failedKey(key));
    });
    this.#pages.set(view, { ...failed, value, outdated: false });
    return { value, fetchedAt: failed.fetchedAt, cached: false, staleBecause: null };
  }

  async #refresh<T>(
    source: SourceConfig,
    url: string,
    key: string,
    view: string,
    parse: Parser<T>,
    entry: CachedPage | undefined,
    { reason, since, probe, pdf }: FetchOptions & { reason: Reason; since: number },
  ): Promise<Page<T>> {
    const started = Date.now();
    const log = async (status: string, errorCode?: string) => {
      const { pathname: path } = new URL(url);
      const durationMs = Date.now() - started;
      this.#log.info(
        { operation: 'fetch', sourceId: source.id, path, reason, status, durationMs, errorCode },
        'source fetch',
      );
      await this.#store.log({
        operation: pdf ? 'PDF' : 'FETCH',
        sourceId: source.id,
        subject: path,
        outcome: status,
        errorCode,
        durationMs,
      });
    };
    try {
      const pageType: PageType = pdf
        ? 'DOCUMENT'
        : key !== url
          ? 'DETAIL'
          : new URL(url).pathname === '/'
            ? 'HOMEPAGE'
            : 'CATEGORY';
      const fetch = async () => {
        // Checked when the slot is granted, so queued work stops as soon as a source refuses.
        await this.health.assertCanFetch(source, probe);
        this.#stats.upstreamFetches++;
        return this.#http.fetchPage(
          source,
          url,
          entry,
          { reason, key, since, pageType },
          pdf ? 'pdf' : 'markup',
        );
      };
      const answer = this.#unsaved.get(key) ?? {
        result: await this.#global.run(fetch),
        fetchedAt: Date.now(),
      };
      this.#unsaved.set(key, answer);
      const { result, fetchedAt } = answer;
      if (result.notModified) {
        this.#stats.upstreamNotModified++;
        await this.#store.touchPage(key, fetchedAt);
        this.#unsaved.delete(key);
        this.#pages.set(view, { ...entry!, fetchedAt, outdated: false });
        await this.health.success(source.id);
        await log('not_modified');
        return { value: entry!.value as T, fetchedAt, cached: true, staleBecause: null };
      }
      const { etag, lastModified } = result;
      const page = { body: result.body, fetchedAt, etag, lastModified };
      let value: T;
      try {
        value = await this.#parse(parse, result.body);
      } catch (err) {
        await this.#store.savePage(failedKey(key), failedKey(url), { ...page, parsed: false });
        this.#unsaved.delete(key);
        throw err;
      }
      if (process.memoryUsage().rss > this.#env.MEMORY_SOFT_LIMIT_MB * 1048576) {
        this.#log.warn({ operation: 'memory' }, 'soft memory limit reached; page cache cleared');
        this.#pages.clear();
      }
      await this.#store.savePage(key, url, page);
      this.#unsaved.delete(key);
      this.#pages.set(view, { value, fetchedAt, etag, lastModified, outdated: false });
      await this.health.success(source.id);
      await log('ok');
      return { value, fetchedAt, cached: false, staleBecause: null };
    } catch (raw) {
      const err = toAppError(raw);
      const saved = err.code === 'ALREADY_SAVED' && (await this.#load(key, parse, view));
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
        await this.health.failure(source.id, err);
      }
      // Without the database there is nowhere to record it; the log line has to do.
      if (err.code !== 'STORAGE_UNAVAILABLE') await log('failed', err.code);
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
        throw parserFailed();
      }
      return { drafts: drafts.slice(0, MAX_LISTING_ITEMS), skipped };
    };
    return { url, parse, view: `${url}|${category}` };
  }

  /** A fresh response is mined completely, whatever part of it the caller asked for. */
  async #listing(
    source: SourceConfig,
    category: Category,
    options: FetchOptions = {},
  ): Promise<Page<ParsedListing>> {
    const { url, parse, view } = this.#listingPage(source, category);
    const page = await this.#page(source, url, parse, options, url, view);
    // After "not modified" too: an earlier process may have stopped before comparing the entries.
    if (page.staleBecause || (page.cached && !options.force)) {
      await this.#ingesting.get(url);
      return page;
    }
    const work = (async () => {
      const drafts = [...page.value.drafts];
      for (const other of Object.keys(source.listings) as Category[]) {
        if (other === category || source.listings[other] !== source.listings[category]) continue;
        const sibling = this.#listingPage(source, other);
        const saved = await this.#load(url, sibling.parse, sibling.view);
        if (saved) drafts.push(...(saved.value as ParsedListing).drafts);
      }
      await this.#ingest(source, url, page.fetchedAt, drafts);
    })().finally(() => this.#ingesting.delete(url));
    this.#ingesting.set(url, work);
    await work;
    return page;
  }

  /**
   * Compares every entry of a listing with the whole database, in a handful of queries, and queues
   * the detail pages and documents that are really missing. An unchanged listing ends here.
   */
  async #ingest(
    source: SourceConfig,
    url: string,
    fetchedAt: number,
    drafts: Draft[],
  ): Promise<void> {
    const hasDetailPages = !!ADAPTERS[source.id]!.parseDetail;
    const listings = drafts.flatMap((draft) => {
      const listing = finalize(draft.record, fetchedAt);
      const detailUrl = hasDetailPages ? draft.detailUrl : null;
      return listing ? [{ detailUrl, listing }] : [];
    });
    const ids = listings.map((l) => l.listing.id);
    // The day is part of it, because deadlines pass without the listing changing.
    const hash = sha256(
      [
        PARSER_VERSION,
        todayInIndia(fetchedAt),
        ...listings.map((l) => l.listing.id + l.listing.listingFingerprint).sort(),
      ].join('|'),
    );
    await this.#store.batch(async () => {
      const kinds: Partial<Record<ListingKind, number>> = {};
      const lastHash = await this.#store.listingHash(url);
      if (lastHash === hash) {
        await this.#store.touchRecords(ids, fetchedAt);
        kinds.UNCHANGED_RECORD = ids.length;
      } else {
        const urls = [...new Set(listings.flatMap((l) => l.detailUrl ?? []))];
        const keys = listings.map((l) => recruitmentKey(l.listing));
        const known = await this.#store.recordsById(ids);
        const pages = await this.#store.pageStates(urls.map(detailKey));
        const byUrl = new Map<string, RelatedRecord[]>();
        const byKey = new Map<string, RelatedRecord[]>();
        for (const r of await this.#store.relatedRecords(
          urls,
          keys.filter((k) => k !== null),
        )) {
          if (r.detailUrl) byUrl.set(r.detailUrl, [...(byUrl.get(r.detailUrl) ?? []), r]);
          if (r.matchKey) byKey.set(r.matchKey, [...(byKey.get(r.matchKey) ?? []), r]);
        }
        const jobs: NewJob[] = [];
        const outdated = new Map<string, string>();
        for (const [i, { detailUrl, listing }] of listings.entries()) {
          const previous = known.get(listing.id)?.record;
          const page = detailUrl ? pages.get(detailKey(detailUrl)) : undefined;
          const samePage = detailUrl ? (byUrl.get(detailUrl) ?? []) : [];
          const kind = classifyListing(
            listing,
            detailUrl,
            previous,
            [...samePage, ...(byKey.get(keys[i] ?? '') ?? [])],
            !!page && !page.outdated && fetchedAt - page.fetchedAt < DETAIL_TTL_MS,
          );
          kinds[kind] = (kinds[kind] ?? 0) + 1;
          const hasDetails = kind === 'UNCHANGED_RECORD' && previous?.extraction.level === 'DETAIL';
          const work = detailUrl ? 'DETAIL' : this.#pdfUrl(source, listing) ? 'PDF' : null;
          if (
            !work ||
            hasDetails ||
            kind === 'CROSS_SOURCE_DUPLICATE' ||
            !worthReading(listing, fetchedAt, this.#env.HISTORICAL_DISCOVERY)
          )
            continue;
          const isChange = kind === 'POSSIBLY_UPDATED' && previous?.extraction.level === 'DETAIL';
          const isStage = kind === 'NEW_RECRUITMENT_STAGE' && samePage.length > 0;
          if (detailUrl && (isChange || isStage))
            outdated.set(`DETAIL|${listing.id}`, detailKey(detailUrl));
          // Not news: it was there at the first look, or has been waiting since an earlier one.
          const backlog = lastHash === null || kind === 'UNCHANGED_RECORD';
          jobs.push({
            kind: work,
            sourceId: source.id,
            category: listing.category,
            recordId: listing.id,
            reason: isChange ? 'LISTING_CHANGED' : isStage ? 'NEW_STAGE' : 'MISSING_DETAILS',
            priority: this.#detailPriority(listing, previous, backlog),
          });
        }
        // The other entries of a page that is fetched again are read from the same new copy.
        const again = new Set(outdated.values());
        const queued = new Set(jobs.map((j) => j.recordId));
        for (const { detailUrl, listing } of listings)
          if (detailUrl && again.has(detailKey(detailUrl)) && !queued.has(listing.id))
            jobs.push({
              kind: 'DETAIL',
              sourceId: source.id,
              category: listing.category,
              recordId: listing.id,
              reason: 'LISTING_CHANGED',
              priority: this.#detailPriority(listing, known.get(listing.id)?.record),
            });
        const added = await this.#store.enqueueAll(jobs);
        // Work that was queued before has marked its page already, or has had it read since.
        const stale = [...outdated].filter(([job]) => added.has(job)).map(([, key]) => key);
        await this.#store.markOutdated([...new Set(stale)]);
        await this.#remember(
          listings.map((l) => l.listing),
          known,
          new Map(listings.map((l) => [l.listing.id, l.detailUrl])),
        );
        await this.#store.setListingHash(url, hash);
        if (hasDetailPages) await this.#queueUnread(source, new Set(ids), fetchedAt);
      }
      for (const [kind, n] of Object.entries(kinds))
        await this.#store.count(`discovery.${kind}`, n);
    });
    this.onSaved?.();
    this.#wake();
  }

  /** A headline that left the list before its page was read is still incomplete: it waits with the backlog. */
  async #queueUnread(source: SourceConfig, listed: Set<string>, now: number): Promise<void> {
    const unread = (await this.#store.unreadRecords(source.id)).filter(
      ({ record: r }) => !listed.has(r.id) && worthReading(r, now, this.#env.HISTORICAL_DISCOVERY),
    );
    if (!unread.length) return;
    const related = await this.#store.relatedRecords(
      unread.map((u) => u.detailUrl!),
      unread.flatMap((u) => recruitmentKey(u.record) ?? []),
    );
    await this.#store.enqueueAll(
      unread
        .filter(({ record: r, detailUrl }) => {
          const key = recruitmentKey(r);
          const others = related.filter(
            (o) =>
              o.record.id !== r.id && (o.detailUrl === detailUrl || (key && o.matchKey === key)),
          );
          return (
            classifyListing(r, detailUrl, undefined, others, false) !== 'CROSS_SOURCE_DUPLICATE'
          );
        })
        .map(({ record: r }) => ({
          kind: 'DETAIL' as const,
          sourceId: source.id,
          category: r.category,
          recordId: r.id,
          reason: 'MISSING_DETAILS' as const,
          priority: this.#detailPriority(r, undefined, true),
        })),
    );
  }

  /**
   * Once after a parser learned to read more: reads the saved pages of incomplete and doubtful records again. What
   * comes out differently is delivered as a new revision. No source and no AI provider is asked.
   */
  async rereadSaved(): Promise<number> {
    const done = await this.#store.counter('parserVersion');
    if (done >= PARSER_VERSION) return 0;
    let read = 0;
    for (const { record } of await this.#store.unsettledRecords()) {
      const source = SOURCES.find((s) => s.id === record.source.id);
      if (!source || !ADAPTERS[source.id]) continue;
      try {
        const found = await this.#savedDraft(source, record.category, record.id);
        if (!found) continue;
        await this.#rebuild(source, found);
        read++;
      } catch (err) {
        if (toAppError(err).code === 'STORAGE_UNAVAILABLE') throw err;
        this.#log.warn({ err, recordId: record.id }, 'saved page could not be read again');
      }
    }
    await this.#store.count('parserVersion', PARSER_VERSION - done);
    this.#log.info({ operation: 'reread', records: read }, 'saved pages read again');
    this.onSaved?.();
    return read;
  }

  // ---- official documents ----------------------------------------------------------------------

  /** The record's official document, if this source's rules allow fetching it. */
  #pdfUrl(source: SourceConfig, record: Notification): string | null {
    const url = record.importantLinks.notificationPdf;
    if (!url || !this.#env.PDF_EXTRACTION) return null;
    try {
      return assertAllowedUrl(source, url).href;
    } catch {
      return null;
    }
  }

  async #savedPdf(source: SourceConfig, record: Notification) {
    const url = this.#pdfUrl(source, record);
    const saved = url && (await this.#store.page(pdfKey(url)));
    return saved ? { url, pdf: JSON.parse(saved.body) as PdfText } : null;
  }

  /** Adds what the saved document says. Never fetches: that is a queued job of its own. */
  async #applySavedPdf(source: SourceConfig, record: Notification): Promise<void> {
    const saved = await this.#savedPdf(source, record);
    if (!saved) return;
    const text = this.#ai.state === 'OFF' ? '' : pdfText(saved.pdf);
    applyPdf(record, saved.url, saved.pdf, (text && (await this.#ai.known(text))) || null);
  }

  /** For sources without detail pages: the listing entry plus its document, once that was read. */
  async #fromDocument(
    source: SourceConfig,
    draft: Draft,
    listing: Notification,
    fetchedAt: number,
  ): Promise<Notification | null> {
    const record = structuredClone(draft.record);
    await this.#applySavedPdf(source, record);
    if (record.extraction.pdf === 'NONE') return null;
    record.extraction.level = 'DETAIL';
    record.listingFingerprint = listing.listingFingerprint;
    return finalize(record, fetchedAt);
  }

  #detailPriority(
    listing: Notification,
    previous: Notification | undefined,
    backlog = false,
  ): number {
    const days = daysToDeadline(listing, Date.now());
    if (days !== null && days <= DEADLINE_WINDOW_DAYS) return 1;
    // A changed entry whose details were known is a correction.
    if (previous?.extraction.level === 'DETAIL')
      return Math.min(CATEGORY_PRIORITY[listing.category], CATEGORY_PRIORITY.corrections);
    return CATEGORY_PRIORITY[listing.category] + (backlog ? BACKLOG_PRIORITY : 0);
  }

  // The page is saved once for all entries that lead to it; what is read from it depends on the entry.
  #detailPage(source: SourceConfig, draft: Draft, listing: Notification) {
    const url = draft.detailUrl!;
    const parse = async (markup: string): Promise<Notification> => {
      const $ = parseMarkup(markup);
      const text = this.#ai.state === 'OFF' ? '' : pageText($, url);
      const record = structuredClone(draft.record);
      record.extraction.level = 'DETAIL';
      record.source.url = url;
      record.listingFingerprint = listing.listingFingerprint;
      ADAPTERS[source.id]!.parseDetail!($, record);
      const facts = text && (await this.#ai.known(text));
      if (facts) applyFacts(record, facts, text);
      await this.#applySavedPdf(source, record);
      return record;
    };
    const view = `${url}|${listing.id}|${listing.listingFingerprint}`;
    return { url, parse, key: detailKey(url), view };
  }

  async #detail(
    source: SourceConfig,
    draft: Draft,
    listing: Notification,
    options: FetchOptions = {},
  ): Promise<Page<Notification>> {
    const { url, parse, key, view } = this.#detailPage(source, draft, listing);
    const page = await this.#page(
      source,
      url,
      parse,
      { reason: 'MISSING_DETAILS', ...options },
      key,
      view,
    );
    // Another entry may have fetched the page; this one still needs its own reading.
    if (page.cached) {
      const stored = (await this.#store.record(listing.id))?.record;
      if (page.staleBecause || stored?.extraction.level === 'DETAIL') return page;
    }
    const job = {
      sourceId: source.id,
      category: listing.category,
      recordId: listing.id,
      reason: 'MISSING_DETAILS',
    } as const;
    if (this.#ai.state !== 'OFF')
      await this.#store.enqueue({
        ...job,
        kind: 'AI',
        priority: CATEGORY_PRIORITY[listing.category],
      });
    // A page read again only to confirm a deadline is no reason to fetch its document again.
    if (this.#pdfUrl(source, page.value) && options.reason !== 'DEADLINE_VERIFICATION')
      await this.#store.enqueue({
        ...job,
        kind: 'PDF',
        priority: this.#detailPriority(listing, undefined),
      });
    this.#wake();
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
    const hasDetailPages = !!ADAPTERS[source.id]!.parseDetail;

    const records: Notification[] = [];
    const hitsBefore = this.#stats.cacheHits - (page.cached && !page.staleBecause ? 1 : 0);
    let rejected = 0;
    let stopDetails: AppError | null = null;
    for (const draft of selected) {
      const listing = finalize(draft.record, page.fetchedAt);
      let record = listing;
      if (listing && req.includeDetails && !(hasDetailPages && draft.detailUrl)) {
        record = (await this.#fromDocument(source, draft, listing, page.fetchedAt)) ?? listing;
      } else if (listing && req.includeDetails && draft.detailUrl) {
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
    await this.#store.batch(async () => {
      await this.#remember(records);
      await this.#store.complete(
        ...records.filter((r) => r.extraction.level === 'DETAIL').map((r) => `DETAIL|${r.id}`),
      );
      const hits = this.#stats.cacheHits - hitsBefore;
      if (hits > 0) await this.#store.count('duplicateRequestsPrevented', hits);
    });
    this.onSaved?.();
    if (rejected) {
      this.#stats.recordsRejected += rejected;
      const err = new AppError(
        'SOURCE_VALIDATION_FAILED',
        502,
        `${rejected} record(s) failed validation and were left out.`,
      );
      errors.push(problem(err));
      if (!records.length) {
        await this.health.failure(source.id, err);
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

  /**
   * Keeps detail data when a later run sees the listing entry only. If that entry changed, the details
   * stay until its page was read again: a headline must not replace them.
   */
  async #remember(
    records: Notification[],
    loaded?: Map<string, StoredRecord>,
    detailUrls?: Map<string, string | null>,
  ): Promise<void> {
    const known = loaded ?? (await this.#store.recordsById(records.map((r) => r.id)));
    const entries = new Map<string, Parameters<Store['saveRecords']>[0][number]>();
    for (const record of records) {
      const previous = known.get(record.id);
      const same = previous && compareWithKnown(record, previous.record) === 'UNCHANGED';
      const ownPage = previous && previous.record.source.url !== previous.record.source.listingUrl;
      if (
        (same || ownPage) &&
        previous.record.extraction.level === 'DETAIL' &&
        record.extraction.level !== 'DETAIL'
      )
        continue;
      // An unchanged record is saved again for its newer retrieval time, but keeps its change time.
      const changedAt = same
        ? previous.changedAt
        : Math.max(Date.now(), (previous?.changedAt ?? 0) + 1);
      entries.set(record.id, { record, changedAt, detailUrl: detailUrls?.get(record.id) });
    }
    await this.#store.saveRecords([...entries.values()]);
  }

  // ---- queued work -----------------------------------------------------------------------------

  /** Queues a refresh of a source's listings because someone authorised says there is news. */
  async signal(req: SignalRequest) {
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
    const queued = [];
    for (const category of categories) {
      const { url } = this.#listingPage(source, category);
      const spaced = ((await this.#store.pageFetchedAt(url)) ?? 0) + SIGNAL_SPACING_MS;
      const notBefore = Math.max(Date.now(), spaced);
      const added = await this.#store.enqueue({
        kind: 'LISTING',
        sourceId: source.id,
        category,
        recordId: null,
        reason: req.type,
        priority: LISTING_PRIORITY,
        notBefore,
      });
      queued.push({ category, alreadyQueued: !added, notBefore: iso(notBefore) });
    }
    this.#wake();
    return queued;
  }

  /** Queues records whose deadline is close and unchecked for a day; returns when one is next due. */
  async #queueDeadlineChecks(): Promise<number | null> {
    const now = Date.now();
    let next: number | null = null;
    for (const { record: r, checkedAt } of await this.#store.openRecords(todayInIndia(now))) {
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
      // Without a page of its own, the listing is where a new date would appear.
      const isDetail = r.extraction.level === 'DETAIL' && r.source.url !== r.source.listingUrl;
      await this.#store.enqueue({
        kind: isDetail ? 'DETAIL' : 'LISTING',
        sourceId: source.id,
        category: r.category,
        recordId: isDetail ? r.id : null,
        reason: 'DEADLINE_VERIFICATION',
        priority: 1,
      });
      // Marked now, not on success: the queued job keeps retrying, and this must not queue it twice.
      await this.#store.markChecked(r.id);
    }
    return next;
  }

  /**
   * Queues every listing of the enabled sources that was not fetched for the planned interval, so
   * news is found even if no signal arrives; returns when the next one is due. What was fetched, and
   * when, is in the database: a restart neither repeats nor forgets a refresh.
   */
  async #queueRefreshes(): Promise<number | null> {
    if (!this.#env.AUTO_REFRESH) return null;
    const pages = SOURCES.filter((s) => ADAPTERS[s.id] && isEnabled(s, this.#env)).flatMap(
      (source) => {
        const categories = Object.keys(source.listings) as Category[];
        // One job per page, for the most important category on it.
        const first = new Map<string, Category>();
        for (const c of categories.sort((a, b) => CATEGORY_PRIORITY[a] - CATEGORY_PRIORITY[b]))
          if (!first.has(source.listings[c]!)) first.set(source.listings[c]!, c);
        return [...first.values()].map((category) => ({ source, category }));
      },
    );
    if (!pages.length) return null;
    // Listings may take half of their source's budget at most; the rest is for details and documents.
    const perDay = Math.max(1, Math.floor(this.#env.MAX_REQUESTS_PER_24_HOURS / 2));
    const now = Date.now();
    const queued = new Set((await this.#store.jobs()).map((j) => j.key));
    let next: number | null = null;
    for (const { source, category } of pages) {
      const { url } = this.#listingPage(source, category);
      const interval = Math.max(
        this.#env.REFRESH_INTERVAL_HOURS * HOUR_MS,
        (pages.filter((p) => p.source === source).length * DAY_MS) / perDay,
      );
      const due = ((await this.#store.pageFetchedAt(url)) ?? 0) + interval;
      if (due > now) next = Math.min(next ?? due, due);
      else if (!queued.has(`LISTING|${source.id}|${category}`))
        await this.#store.enqueue({
          kind: 'LISTING',
          sourceId: source.id,
          category,
          recordId: null,
          reason: 'SCHEDULED_REFRESH',
          priority: LISTING_PRIORITY,
        });
    }
    return next;
  }

  /** Now during operating hours, otherwise when they next begin. India has no daylight saving. */
  #opensAt(now: number): number {
    const [from, to] = this.#env.OPERATING_HOURS;
    const midnight = Date.parse(`${todayInIndia(now)}T00:00:00+05:30`);
    if (now < midnight + from * HOUR_MS) return midnight + from * HOUR_MS;
    return now < midnight + to * HOUR_MS ? now : midnight + DAY_MS + from * HOUR_MS;
  }

  /**
   * When a source may next be asked for old gaps. Its budget for them opens evenly over the operating hours, or one
   * morning's backlog would take all of it and nothing new could be looked for until the next day. Time asleep is caught up.
   */
  #backlogAt(budget: { indiaDay: { consumed: number } } | undefined, now: number): number {
    if (!this.#env.BACKLOG_PACING) return now;
    const [from, to] = this.#env.OPERATING_HOURS;
    const midnight = Date.parse(`${todayInIndia(now)}T00:00:00+05:30`);
    const share =
      (budget?.indiaDay.consumed ?? 0) /
      (this.#env.MAX_REQUESTS_PER_24_HOURS - this.#env.RESERVED_REQUESTS);
    return midnight + (from + (to - from) * share) * HOUR_MS;
  }

  /** Runs the most urgent eligible job. False when nothing may run now. */
  async runNextJob(lane: 'SOURCES' | 'AI' | 'ALL' = 'ALL'): Promise<boolean> {
    if (lane !== 'AI') {
      await this.#queueDeadlineChecks();
      await this.#queueRefreshes();
    }
    const now = Date.now();
    const mayFetch = lane !== 'AI' && this.#opensAt(now) <= now;
    const budgets = await this.#store.budgets(mayFetch ? SOURCES.map((s) => s.id) : []);
    const job = await this.#store.claim(
      JOB_LEASE_MS,
      lane !== 'SOURCES' && this.#ai.state === 'READY' && this.#aiPausedUntil <= now,
      mayFetch,
      [...budgets].filter(([, b]) => this.#backlogAt(b, now) > now).map(([id]) => id),
    );
    if (!job) return false;
    try {
      await (job.kind === 'AI' ? this.#readWithAi(job) : this.#fetchFor(job));
      // shortcut: a signal arriving during this very fetch is dropped, use a job version if it matters.
      await this.#store.complete(job.key);
    } catch (raw) {
      await this.#postpone(job, raw);
    }
    this.onSaved?.();
    return true;
  }

  async #savedDraft(source: SourceConfig, category: Category, recordId: string) {
    const { url, parse, view } = this.#listingPage(source, category);
    const saved = await this.#load(url, parse, view);
    const draft = (saved?.value as ParsedListing | undefined)?.drafts.find(
      (d) => d.record.id === recordId,
    );
    const listing = draft ? finalize(draft.record, saved!.fetchedAt) : null;
    if (draft && listing) return { draft, listing, fetchedAt: saved!.fetchedAt };
    return this.#storedDraft(source, category, recordId);
  }

  /** The same for an entry that has left the list, from what was stored of it. */
  async #storedDraft(source: SourceConfig, category: Category, recordId: string) {
    const stored = await this.#store.record(recordId);
    if (!stored?.detailUrl || !ADAPTERS[source.id]?.parseDetail) return null;
    const { record: known, detailUrl } = stored;
    const record = createRecord(source, category, known.source.listingUrl, detailUrl, known.title);
    record.id = known.id;
    if (known.extraction.level === 'LISTING') {
      record.importantDates = structuredClone(known.importantDates);
      record.advertisementNumber = known.advertisementNumber;
      record.recruitmentYear = known.recruitmentYear;
    }
    const fetchedAt = Date.parse(known.source.fetchedAt);
    const listing = finalize(record, fetchedAt);
    if (!listing) return null;
    listing.listingFingerprint = known.listingFingerprint;
    return { draft: { record, detailUrl }, listing, fetchedAt };
  }

  /** The best record saved content gives. Parsed again, because a document or AI answer is new. */
  async #rebuild(
    source: SourceConfig,
    { draft, listing, fetchedAt }: { draft: Draft; listing: Notification; fetchedAt: number },
  ): Promise<void> {
    let record: Notification | null | undefined;
    if (draft.detailUrl && ADAPTERS[source.id]!.parseDetail) {
      const { parse, key, view } = this.#detailPage(source, draft, listing);
      this.#pages.delete(view);
      const entry = await this.#load(key, parse, view);
      record = entry && finalize(entry.value as Notification, entry.fetchedAt);
    } else record = await this.#fromDocument(source, draft, listing, fetchedAt);
    if (record) await this.#remember([record]);
  }

  async #fetchPdf(
    source: SourceConfig,
    job: Job,
    found: { draft: Draft; listing: Notification; fetchedAt: number },
  ): Promise<void> {
    const { draft, listing } = found;
    let record = draft.record;
    if (draft.detailUrl && ADAPTERS[source.id]!.parseDetail) {
      const { parse, key, view } = this.#detailPage(source, draft, listing);
      record = ((await this.#load(key, parse, view))?.value as Notification | undefined) ?? record;
    }
    const url = this.#pdfUrl(source, record);
    if (!url) return;
    const key = pdfKey(url);
    // Queued because something changed: ask whether a copy older than a day is still current.
    const force = ((await this.#store.pageFetchedAt(key)) ?? 0) < Date.now() - DAY_MS;
    const page = await this.#page(
      source,
      url,
      (body) => body,
      { reason: job.reason, force, pdf: true },
      key,
    );
    if (page.staleBecause) throw page.staleBecause;
    await this.#rebuild(source, found);
    if (this.#ai.state !== 'OFF' && !page.cached)
      await this.#store.enqueue({ ...job, kind: 'AI', priority: CATEGORY_PRIORITY[job.category] });
    this.#wake();
  }

  async #fetchFor(job: Job): Promise<void> {
    const source = this.#requireEnabled(job.sourceId);
    const { reason } = job;
    const alreadyDone = async (key: string) =>
      ((await this.#store.pageFetchedAt(key)) ?? 0) > job.enqueuedAt;
    if (job.kind === 'LISTING') {
      if (await alreadyDone(this.#listingPage(source, job.category).url)) {
        await this.#store.count('duplicateRequestsPrevented');
        return;
      }
      const page = await this.#listing(source, job.category, { reason, force: true });
      if (page.staleBecause) throw page.staleBecause;
      return;
    }
    // Closed since it was queued: no longer worth a request.
    const found = await this.#savedDraft(source, job.category, job.recordId!);
    if (!found || found.listing.verification.status === 'EXPIRED') return;
    if (await this.#heldElsewhere(source, job, found)) return;
    if (job.kind === 'PDF') return this.#fetchPdf(source, job, found);
    const { draft, listing } = found;
    if (!draft.detailUrl) return;
    const started = Date.now();
    const page = await this.#detail(source, draft, listing, {
      reason,
      force:
        reason === 'DEADLINE_VERIFICATION' &&
        !(await alreadyDone(this.#detailPage(source, draft, listing).key)),
    });
    if (page.staleBecause) throw page.staleBecause;
    // "Not modified" was a request as well, so what counts is whether the copy is older than this job's turn.
    if (page.fetchedAt < started) await this.#store.count('duplicateRequestsPrevented');
    const record = finalize(page.value, page.fetchedAt);
    if (record) await this.#remember([record]);
  }

  /** The page or document this job would download. */
  #target(source: SourceConfig, job: Job, record: Notification, detailUrl: string | null) {
    return job.kind === 'PDF' ? this.#pdfUrl(source, record) : detailUrl;
  }

  /**
   * True if UtilityTools has the details of a record that has none here, so nothing is downloaded.
   * One question covers the queue; whatever it settles leaves the queue without a request.
   */
  async #heldElsewhere(
    source: SourceConfig,
    job: Job,
    { draft, listing }: { draft: Draft; listing: Notification },
  ): Promise<boolean> {
    if (!this.askReceiver) return false;
    const queued = (await this.#store.jobs()).filter(
      (j) => (j.kind === 'DETAIL' || j.kind === 'PDF') && j.recordId && j.key !== job.key,
    );
    const records = await this.#store.recordsById([job, ...queued].map((j) => j.recordId!));
    if (records.get(job.recordId!)?.record.extraction.level === 'DETAIL') return false;
    const url = this.#target(source, job, draft.record, draft.detailUrl);
    if (
      !url ||
      (await this.#store.pageFetchedAt(job.kind === 'PDF' ? pdfKey(url) : detailKey(url)))
    )
      return false;
    const keys = new Map([[job.recordId!, job.key]]);
    const pages: Lookup[] = [{ id: job.recordId!, url, category: listing.category }];
    for (const j of queued) {
      const stored = records.get(j.recordId!);
      const from = SOURCES.find((s) => s.id === j.sourceId);
      if (!stored || !from || stored.record.extraction.level === 'DETAIL') continue;
      const other = this.#target(from, j, stored.record, stored.detailUrl);
      if (!other || pages.length >= MAX_LOOKUP || keys.has(j.recordId!)) continue;
      keys.set(j.recordId!, j.key);
      pages.push({ id: j.recordId!, url: other, category: j.category });
    }
    const known = await this.askReceiver(pages);
    if (!known) {
      // News is worth a request that may turn out to be unnecessary; what is old can wait.
      if (job.priority < BACKLOG_PRIORITY) return false;
      throw new AppError('RECEIVER_UNAVAILABLE', 503, 'UtilityTools did not answer.', 3600);
    }
    const settled = pages.filter((p) => known.has(p.id)).map((p) => keys.get(p.id)!);
    await this.#store.complete(...settled);
    if (settled.length) await this.#store.count('detailsHeldByUtilityTools', settled.length);
    return known.has(job.recordId!);
  }

  /** Works on saved text only. The answers are stored, then the saved content is read with them. */
  async #readWithAi(job: Job): Promise<void> {
    const source = this.getSource(job.sourceId);
    const found = await this.#savedDraft(source, job.category, job.recordId!);
    if (!found) return;
    const { draft, listing } = found;
    const texts: string[] = [];
    let record = draft.record;
    if (draft.detailUrl && ADAPTERS[source.id]!.parseDetail) {
      const { url, parse, key, view } = this.#detailPage(source, draft, listing);
      const saved = await this.#store.page(key);
      if (saved) texts.push(pageText(parseMarkup(saved.body), url));
      record = ((await this.#load(key, parse, view))?.value as Notification | undefined) ?? record;
    }
    const document = await this.#savedPdf(source, record);
    if (document && !document.pdf.problem && !CANDIDATE_LISTS.includes(job.category))
      texts.push(pdfText(document.pdf));
    if (!texts.length) return;
    const started = Date.now();
    for (const text of texts) {
      try {
        await this.#ai.read(text);
      } catch (err) {
        // Outages and key problems are not the page's fault, so they do not use up its attempts.
        if (err instanceof AiUnavailable || job.attempts + 1 < MAX_AI_ATTEMPTS) throw err;
        await this.#ai.giveUp(text);
      }
    }
    await this.#rebuild(source, found);
    await this.#store.log({
      operation: 'AI',
      sourceId: source.id,
      subject: listing.id,
      outcome: 'ok',
      durationMs: Date.now() - started,
    });
  }

  async #postpone(job: Job, raw: unknown): Promise<void> {
    const err = toAppError(raw);
    const minutes = (n: number) => n * 60_000;
    let attempts = job.attempts;
    let wait: number;
    if (raw instanceof AiUnavailable) {
      wait = Math.max(raw.retryAt - Date.now(), 5000);
      if (raw.anyText) this.#aiPausedUntil = Date.now() + wait;
    } else if (['SOURCE_ACCESS_DENIED', 'SOURCE_DISABLED'].includes(err.code))
      wait = DAY_MS; // Only looks at local state then; a suspended source is not contacted.
    else if (
      [
        'REQUEST_BUDGET_EXHAUSTED',
        'SOURCE_RATE_LIMITED',
        'SOURCE_CIRCUIT_OPEN',
        'SERVICE_BUSY',
        'SHUTTING_DOWN',
        'RECEIVER_UNAVAILABLE',
      ].includes(err.code)
    )
      wait = (err.retryAfterSeconds ?? 300) * 1000;
    else if (
      ['SOURCE_BAD_RESPONSE', 'SOURCE_PARSER_CHANGED', 'BLOCKED_DESTINATION'].includes(err.code)
    )
      wait = job.kind === 'LISTING' ? DAY_MS : DETAIL_TTL_MS; // Repeating soon would not help.
    else wait = Math.min(minutes(15) * 4 ** attempts++, DAY_MS);
    await this.#store.reschedule(job.key, Date.now() + wait, attempts);
    const errorCode = raw instanceof AiUnavailable ? 'AI_UNAVAILABLE' : err.code;
    await this.#store.log({
      operation: 'JOB',
      sourceId: job.sourceId,
      subject: job.key,
      outcome: 'postponed',
      errorCode,
      durationMs: 0,
    });
    this.#log.warn(
      {
        operation: 'job',
        job: job.kind,
        sourceId: job.sourceId,
        errorCode,
        retryInSeconds: Math.round(wait / 1000),
      },
      'queued work postponed',
    );
  }

  /** The earliest time any queued work or deadline check may run; null when there is none. */
  async nextWorkAt(lane: 'SOURCES' | 'AI' | 'ALL' = 'ALL'): Promise<number | null> {
    // First, because they can add jobs.
    const deadline = lane === 'AI' ? null : await this.#queueDeadlineChecks();
    const refresh = lane === 'AI' ? null : await this.#queueRefreshes();
    const now = Date.now();
    const opens = this.#opensAt(now);
    const jobs = await this.#store.jobs();
    const budgets = await this.#store.budgets(jobs.map((j) => j.sourceId));
    const times = jobs
      .filter((j) =>
        j.kind === 'AI' ? lane !== 'SOURCES' && this.#ai.state === 'READY' : lane !== 'AI',
      )
      .map((j) => {
        if (j.kind === 'AI') return Math.max(j.notBefore, this.#aiPausedUntil);
        const budget = budgets.get(j.sourceId)!;
        const urgent = URGENT_REASONS.includes(j.reason);
        const free = urgent ? budget.nextUrgentRequestAt : budget.nextRequestAt;
        const paced = j.priority >= BACKLOG_PRIORITY ? this.#backlogAt(budget, now) : 0;
        return Math.max(j.notBefore, free, opens, paced);
      });
    if (deadline !== null) times.push(deadline);
    if (refresh !== null) times.push(refresh);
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
    if (!req.known.length) for (const k of await this.#store.known()) known.set(k.id, k);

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
    await this.#store.releaseSource(id);
    this.#wake();
    return {
      sourceId: id,
      category,
      itemsFound: page.value.drafts.length,
      skippedRows: page.value.skipped,
      health: await this.health.report(source, true),
    };
  }

  /** Reads what is already stored; never contacts a source. */
  async list(query: ListQuery, statuses?: string[]) {
    const matches = await this.#store.listRecords({
      sourceId: query.sourceId,
      category: query.category,
      cursor: query.cursor,
      statuses,
      changedAfter: query.updatedAfter ? Date.parse(query.updatedAfter) : 0,
      limit: query.limit + 1,
    });
    const records = matches.slice(0, query.limit);
    return { records, nextCursor: matches.length > records.length ? records.at(-1)!.id : null };
  }

  async find(id: string): Promise<Notification> {
    const stored = await this.#store.record(id);
    if (!stored)
      throw new AppError('RECORD_NOT_FOUND', 404, 'This record is not stored; extract it again.');
    return stored.record;
  }

  isExpired = (r: Notification) =>
    Date.now() - Date.parse(r.source.fetchedAt) > this.#env.CACHE_TTL_SECONDS * 1000;

  /** Runs queued work now instead of waiting for the scheduler; the budget and pauses still apply. */
  async processPending(maxJobs: number) {
    const deadline = Date.now() + this.#env.OPERATION_TIMEOUT_MS;
    let processed = 0;
    while (processed < maxJobs && Date.now() < deadline) {
      const ran = await this.#before(deadline, this.runNextJob());
      if (ran === TIMED_OUT || !ran) break;
      processed++;
    }
    const next = await this.nextWorkAt();
    return {
      processed,
      queued: (await this.#store.jobs()).length,
      nextEligibleAt: next === null ? null : iso(next),
    };
  }

  startedAt = () => iso(this.#startedAt);
  ready = () => this.#store.ping();

  // ---- reports ---------------------------------------------------------------------------------

  /** Each source's own budget, and sums for monitoring only: no request is refused because of a sum. */
  async budget() {
    const budgets = await this.#store.budgets(SOURCES.map((s) => s.id));
    const health = await this.#healthReports();
    const now = Date.now(); // After the store took its own, or a free source would seem to wait.
    const sources = SOURCES.map((source, i) => {
      const b = budgets.get(source.id)!;
      const { status, consecutiveFailures, pausedUntil } = health[i]!;
      const enabled = isEnabled(source, this.#env);
      const paused = pausedUntil ? Date.parse(pausedUntil) : 0;
      const usable = enabled && status !== 'ACCESS_DENIED';
      // Null when it may be contacted now, or, with `eligible` false, when no time is known.
      const next = (at: number) =>
        usable && Math.max(at, paused) > now ? iso(Math.max(at, paused)) : null;
      const nextAvailableAt = next(b.nextRequestAt);
      return {
        id: source.id,
        enabled,
        status,
        consecutiveFailures,
        pausedUntil,
        maximum: b.maximumPer24Hours,
        used: b.consumed,
        remaining: b.remaining,
        reserved: b.reservedForUrgent,
        available: Math.max(0, b.remaining - b.reservedForUrgent),
        indiaDay: b.indiaDay,
        eligible: usable && !nextAvailableAt,
        nextAvailableAt,
        nextUrgentAt: next(b.nextUrgentRequestAt),
      };
    });
    type Row = (typeof sources)[number];
    const active = sources.filter((s) => s.enabled);
    const sum = (rows: Row[], of: (s: Row) => number) => rows.reduce((n, s) => n + of(s), 0);
    const maximum = sum(active, (s) => s.maximum);
    const usable = active.filter((s) => s.status !== 'ACCESS_DENIED');
    const earliest = (times: (string | null)[]) =>
      times.includes(null) ? null : (times.sort()[0] ?? null);
    return {
      maximum,
      // Includes sources that were switched off after they were contacted.
      used: sum(sources, (s) => s.used),
      remaining: sum(active, (s) => s.remaining),
      reserved: sum(active, (s) => s.reserved),
      available: sum(active, (s) => s.available),
      windowHours: 24,
      indiaDay: {
        date: todayInIndia(now),
        consumed: sum(sources, (s) => s.indiaDay.consumed),
        maximum,
      },
      nextAvailableAt: earliest(usable.map((s) => s.nextAvailableAt)),
      nextUrgentAt: earliest(usable.map((s) => s.nextUrgentAt)),
      sources: Object.fromEntries(sources.map(({ id, ...s }) => [id, s])),
    };
  }

  async queue() {
    const jobs = await this.#store.jobs();
    const byKind = { LISTING: 0, DETAIL: 0, PDF: 0, AI: 0 };
    for (const j of jobs) byKind[j.kind]++;
    return {
      total: jobs.length,
      byKind,
      next: jobs.slice(0, 50).map((j) => ({
        ...j,
        enqueuedAt: iso(j.enqueuedAt),
        notBefore: iso(j.notBefore),
      })),
    };
  }

  /** What exists per category, next to what this service holds. Totals at the sources are unknown. */
  async coverage() {
    const [{ byCategory, ...totals }, jobs] = await Promise.all([
      this.#store.coverageRows().then(coverage),
      this.#store.jobs(),
    ]);
    const sources = await Promise.all(SOURCES.map((s) => this.describeSource(s)));
    const categories = CATEGORIES.map((id) => {
      const offering = sources.filter((s) => s.categories.includes(id));
      const working = offering.filter((s) => s.enabled && s.health.lastSuccessAt);
      return {
        id,
        officialSources: offering.filter((s) => s.type === 'official').map((s) => s.id),
        implementedSources: offering.map((s) => s.id),
        approvedSources: offering.filter((s) => s.enabled).map((s) => s.id),
        workingSources: working.map((s) => s.id),
        lastSuccessfulSyncAt:
          working
            .map((s) => s.health.lastSuccessAt)
            .sort()
            .at(-1) ?? null,
        ...byCategory[id],
        incomplete: byCategory[id].records - byCategory[id].complete,
        pendingJobs: jobs.filter((j) => j.category === id).length,
      };
    });
    return {
      supported: CATEGORIES.length,
      covered: categories.filter((c) => c.records > 0).length,
      denominator: 'Records stored here. How many exist at the sources is not known.',
      ...totals,
      categories,
    };
  }

  async #synchronization(queued: Job[], lastSuccessAt: (string | null)[]) {
    const next = await this.nextWorkAt();
    // What waits for a source that is switched off is kept, but is no work to come.
    const jobs = queued.filter((j) => isEnabled(this.getSource(j.sourceId), this.#env));
    const count = (test: (j: Job) => boolean) => jobs.filter(test).length;
    return {
      nextEligibleAt: next === null ? null : iso(next),
      // Sources never contacted have none; sorted as text, "null" would come out as the latest.
      lastSuccessfulAt:
        lastSuccessAt
          .filter((at) => at !== null)
          .sort()
          .at(-1) ?? null,
      queuedListings: count((j) => j.kind === 'LISTING'),
      missingDetailPages: count((j) => j.kind === 'DETAIL' && j.reason === 'MISSING_DETAILS'),
      pendingDocuments: count((j) => j.kind === 'PDF'),
      queuedDeadlineChecks: count((j) => j.reason === 'DEADLINE_VERIFICATION'),
    };
  }

  #healthReports = () =>
    Promise.all(SOURCES.map((s) => this.health.report(s, isEnabled(s, this.#env))));

  async syncStatus() {
    const health = await this.#healthReports();
    return {
      ...(await this.#synchronization(
        await this.#store.jobs(),
        health.map((h) => h.lastSuccessAt),
      )),
      sources: Object.fromEntries(SOURCES.map((s, i) => [s.id, health[i]])),
    };
  }

  errors = (limit: number) => this.#store.history(true, limit);
  history = (limit: number) => this.#store.history(false, limit);

  async deliveries() {
    const enabled = !!this.#env.DELIVERY_URL;
    return {
      enabled,
      disabledReason: enabled
        ? null
        : 'DELIVERY_URL, DELIVERY_API_KEY and DELIVERY_SIGNING_SECRET are not set. Records wait in the queue.',
      ...(await this.#store.deliveryReport()),
    };
  }

  /** Sends rejected and given-up records again, after the cause was fixed. */
  async retryDeliveries() {
    const requeued = await this.#store.requeueDeliveries();
    this.onSaved?.();
    return { requeued };
  }

  async statistics() {
    const jobs = await this.#store.jobs();
    const budget = await this.budget();
    const health = await this.#healthReports();
    const rows = await this.#store.coverageRows();
    const notifications = coverage(rows);
    const enabled = SOURCES.filter((s) => isEnabled(s, this.#env)).length;
    const { problems, ...delivery } = await this.deliveries();
    void problems; // At /deliveries.
    return {
      startedAt: this.startedAt(),
      uptimeSeconds: Math.round((Date.now() - this.#startedAt) / 1000),
      ...this.#stats,
      cachedPages: await this.#store.pageCount(),
      storedRecords: notifications.total,
      memoryRssMb: Math.round(process.memoryUsage().rss / 1048576),
      externalRequests: await this.#store.externalRequests(),
      // Entries seen in listings since the database was created, by what they turned out to be.
      discovery: await this.#store.counters('discovery.'),
      duplicateRequestsPrevented: await this.#store.counter('duplicateRequestsPrevented'),
      detailsHeldByUtilityTools: await this.#store.counter('detailsHeldByUtilityTools'),
      requestBudget: {
        maximumPer24Hours: budget.maximum,
        consumed: budget.used,
        remaining: budget.remaining,
        reservedForUrgent: budget.reserved,
        indiaDay: budget.indiaDay,
        nextRequestAt: budget.nextAvailableAt ?? iso(Date.now()),
        nextUrgentRequestAt: budget.nextUrgentAt ?? iso(Date.now()),
        sources: budget.sources,
      },
      synchronization: await this.#synchronization(
        jobs,
        health.map((h) => h.lastSuccessAt),
      ),
      notifications,
      sources: {
        active: enabled,
        disabled: SOURCES.length - enabled,
        blocked: health.filter((h) => h.status === 'ACCESS_DENIED').length,
      },
      categories: {
        supported: CATEGORIES.length,
        covered: Object.values(notifications.byCategory).filter((c) => c.records > 0).length,
      },
      ai: {
        state: this.#ai.state,
        providers: await this.#ai.report(),
        calls: await this.#store.counter('aiCalls'),
        resultsReused: await this.#store.counter('aiResultsReused'),
        processedRecords: rows.reduce((sum, r) => sum + r.ai, 0),
        queued: jobs.filter((j) => j.kind === 'AI').length,
      },
      delivery,
      performance: {
        sinceStart: this.#store.timings.report(),
        last24Hours: await this.#store.throughput(),
      },
      sourceHealth: Object.fromEntries(SOURCES.map((s, i) => [s.id, health[i]])),
      recentRequests: await this.#store.recentRequests(),
    };
  }
}
