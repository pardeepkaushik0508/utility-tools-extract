import { setTimeout as sleep } from 'node:timers/promises';
import { promisify, TextDecoder } from 'node:util';
import zlib from 'node:zlib';
import { Agent, request, type Dispatcher } from 'undici';
import type { Env } from '../config/env.ts';
import type { SourceConfig } from '../config/sources.ts';
import { createSafeLookup } from '../security/network-guard.ts';
import { assertAllowedUrl } from '../security/url-guard.ts';
import { AppError } from '../utils/errors.ts';
import type { Intent, RequestKind, Store } from './store.service.ts';

const CONTENT_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'application/rss+xml',
  'application/xml',
  'text/xml',
]);

const inflaters: Record<string, (b: Buffer, o: { maxOutputLength: number }) => Promise<Buffer>> = {
  gzip: promisify<Buffer, zlib.ZlibOptions, Buffer>(zlib.gunzip),
  deflate: promisify<Buffer, zlib.ZlibOptions, Buffer>(zlib.inflate),
  br: promisify<Buffer, zlib.BrotliOptions, Buffer>(zlib.brotliDecompress),
};

export interface Validators {
  etag: string | null;
  lastModified: string | null;
}
export type FetchResult =
  ({ notModified: false; body: string } & Validators) | { notModified: true };

const header = (h: Dispatcher.ResponseData['headers'], name: string): string | null => {
  const v = h[name];
  return (Array.isArray(v) ? v[0] : v) ?? null;
};

const MAX_RETRY_AFTER_SECONDS = 30 * 86400;

/** Seconds to wait; accepts both Retry-After forms and never returns less than a minute. */
export function parseRetryAfter(value: string | null, now = Date.now()): number {
  if (!value) return 60;
  const seconds = /^\d+$/.test(value) ? Number(value) : (Date.parse(value) - now) / 1000;
  return Number.isFinite(seconds)
    ? Math.min(Math.max(Math.ceil(seconds), 60), MAX_RETRY_AFTER_SECONDS)
    : 60;
}

export class HttpService {
  readonly #env: Env;
  readonly #dispatcher: Dispatcher;
  readonly #shutdown: AbortSignal;
  readonly #store: Store;

  constructor(env: Env, shutdown: AbortSignal, store: Store, dispatcher?: Dispatcher) {
    this.#env = env;
    this.#store = store;
    this.#shutdown = shutdown;
    this.#dispatcher =
      dispatcher ??
      new Agent({
        allowH2: false,
        connections: 2,
        connect: { lookup: createSafeLookup(), timeout: env.REQUEST_TIMEOUT_MS },
      });
  }

  /**
   * The only way to the network: waits for the shared slot and the source's own spacing, and records
   * the request against the 24-hour budget before it is sent.
   */
  async #reserve(
    source: SourceConfig,
    url: URL,
    kind: RequestKind,
    intent: Intent,
  ): Promise<number> {
    const spacing = this.#env.NODE_ENV === 'test' ? 0 : source.minIntervalMs;
    const giveUpAt = Date.now() + 2 * this.#env.REQUEST_TIMEOUT_MS;
    for (;;) {
      const r = this.#store.reserve(source.id, url.pathname, kind, intent, spacing);
      if (r.state === 'GRANTED') return r.id;
      if (r.state === 'ALREADY_SAVED') {
        throw new AppError('ALREADY_SAVED', 503, 'Another worker has just saved this page.', 1);
      }
      if (r.state === 'EXHAUSTED') {
        throw new AppError(
          'REQUEST_BUDGET_EXHAUSTED',
          503,
          'The rolling 24-hour limit on external requests is used up.',
          Math.max(1, Math.ceil((r.until - Date.now()) / 1000)),
        );
      }
      if (Date.now() + r.ms > giveUpAt) {
        throw new AppError('SERVICE_BUSY', 503, 'Another worker is using the request slot.', 30);
      }
      await sleep(r.ms, undefined, { signal: this.#shutdown });
    }
  }

  /** Fetches an approved page, retrying transient failures only while the time budget lasts. */
  async fetchPage(
    source: SourceConfig,
    url: string,
    known?: Validators,
    intent: Intent = { reason: 'FIRST_FETCH', key: url, since: Infinity },
  ): Promise<FetchResult> {
    const started = Date.now();
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#follow(source, url, known, intent, attempt > 0);
      } catch (err) {
        const failure = this.#classify(err);
        const delay = 500 * 2 ** attempt + Math.random() * 250;
        const spent = Date.now() - started + delay;
        const transient =
          failure.code === 'SOURCE_UNAVAILABLE' || failure.code === 'SOURCE_TIMEOUT';
        if (
          !transient ||
          attempt >= this.#env.MAX_RETRIES ||
          spent > this.#env.REQUEST_TIMEOUT_MS ||
          this.#shutdown.aborted
        ) {
          throw failure;
        }
        await sleep(delay);
      }
    }
  }

  /** Every hop is its own request, with its own ledger entry and timeout. */
  async #follow(
    source: SourceConfig,
    start: string,
    known: Validators | undefined,
    intent: Intent,
    isRetry: boolean,
  ): Promise<FetchResult> {
    let url = assertAllowedUrl(source, start);
    for (let hop = 0; ; hop++) {
      const kind = hop ? 'REDIRECT' : isRetry ? 'RETRY' : 'INITIAL';
      const id = await this.#reserve(source, url, kind, intent);
      let outcome = 'FAILED';
      let next: URL | FetchResult;
      try {
        next = await this.#send(source, url, known, hop, (status) => (outcome = `HTTP ${status}`));
      } finally {
        this.#store.finish(id, outcome);
      }
      if (!(next instanceof URL)) return next;
      url = next;
    }
  }

  /** One request: the page, or the approved address it redirects to. */
  async #send(
    source: SourceConfig,
    url: URL,
    known: Validators | undefined,
    hop: number,
    onStatus: (status: number) => void,
  ): Promise<URL | FetchResult> {
    const signal = AbortSignal.any([
      AbortSignal.timeout(this.#env.REQUEST_TIMEOUT_MS),
      this.#shutdown,
    ]);
    const res = await request(url.href, {
      dispatcher: this.#dispatcher,
      signal,
      headers: {
        'user-agent': this.#env.HTTP_USER_AGENT,
        accept: 'text/html,application/xhtml+xml,application/rss+xml,application/xml;q=0.9',
        'accept-encoding': 'gzip, br',
        ...(known?.etag && { 'if-none-match': known.etag }),
        ...(known?.lastModified && { 'if-modified-since': known.lastModified }),
      },
    });
    const status = res.statusCode;
    onStatus(status);
    if (status === 200) return await this.#readBody(res);

    await res.body.dump({ limit: 65536 });
    if (status === 304 && known) return { notModified: true };
    if ([301, 302, 303, 307, 308].includes(status)) {
      const location = header(res.headers, 'location');
      if (hop >= this.#env.MAX_REDIRECTS || !location || !URL.canParse(location, url.href)) {
        throw new AppError('BLOCKED_DESTINATION', 502, 'Redirect limit or target was invalid.');
      }
      return assertAllowedUrl(source, new URL(location, url).href);
    }
    return this.#throwForStatus(status, header(res.headers, 'retry-after'));
  }

  #throwForStatus(status: number, retryAfter: string | null): never {
    if (status === 401 || status === 403) {
      throw new AppError(
        'SOURCE_ACCESS_DENIED',
        502,
        `The source refused access (HTTP ${status}).`,
      );
    }
    if (status === 429 || (status === 503 && retryAfter)) {
      throw new AppError(
        'SOURCE_RATE_LIMITED',
        503,
        'The source asked for fewer requests.',
        parseRetryAfter(retryAfter),
      );
    }
    if (status >= 500) {
      throw new AppError('SOURCE_UNAVAILABLE', 502, `The source failed (HTTP ${status}).`);
    }
    throw new AppError('SOURCE_BAD_RESPONSE', 502, `Unexpected source status (HTTP ${status}).`);
  }

  async #readBody(res: Dispatcher.ResponseData): Promise<FetchResult> {
    const max = this.#env.MAX_HTML_BYTES;
    const reject = (message: string): never => {
      res.body.on('error', () => {}).destroy();
      throw new AppError('SOURCE_BAD_RESPONSE', 502, message);
    };

    const contentType = header(res.headers, 'content-type') ?? '';
    const mime = contentType.split(';')[0]!.trim().toLowerCase();
    if (!CONTENT_TYPES.has(mime)) reject('The source returned an unexpected content type.');
    const encoding = (header(res.headers, 'content-encoding') ?? 'identity').trim().toLowerCase();
    const inflate = inflaters[encoding];
    if (encoding !== 'identity' && !inflate) reject('The source used an unsupported encoding.');
    if (Number(header(res.headers, 'content-length')) > max) reject('The response is too large.');

    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res.body as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > max) reject('The response is too large.');
      chunks.push(chunk);
    }
    let bytes: Buffer = Buffer.concat(chunks);
    if (inflate) {
      try {
        bytes = await inflate(bytes, { maxOutputLength: max });
      } catch {
        reject('The response could not be decompressed within the size limit.');
      }
    }
    if (bytes.includes(0)) reject('The source returned binary content.');

    const charset = /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? 'utf-8';
    let decoder: TextDecoder;
    try {
      decoder = new TextDecoder(charset);
    } catch {
      decoder = new TextDecoder();
    }
    return {
      notModified: false,
      body: decoder.decode(bytes),
      etag: header(res.headers, 'etag'),
      lastModified: header(res.headers, 'last-modified'),
    };
  }

  #classify(err: unknown): AppError {
    if (err instanceof AppError) return err;
    const { name, code } = err as { name?: string; code?: string };
    if (code === 'EUNSAFEADDR') {
      return new AppError(
        'BLOCKED_DESTINATION',
        502,
        'The source resolved to a non-public address.',
      );
    }
    if (this.#shutdown.aborted) {
      return new AppError('SHUTTING_DOWN', 503, 'The service is restarting.', 60);
    }
    if (name === 'TimeoutError' || /TIMEOUT/.test(code ?? '')) {
      return new AppError('SOURCE_TIMEOUT', 504, 'The source did not answer in time.');
    }
    return new AppError('SOURCE_UNAVAILABLE', 502, 'The source could not be reached.');
  }

  async close(): Promise<void> {
    await this.#dispatcher.destroy();
  }
}
