import { randomUUID } from 'node:crypto';
import { Agent, request, type Dispatcher } from 'undici';
import { z } from 'zod';
import type { Env } from '../config/env.ts';
import { SOURCES } from '../config/sources.ts';
import { createSafeLookup } from '../security/network-guard.ts';
import { signDelivery } from '../security/signature.ts';
import type { Logger } from '../utils/logger.ts';
import { parseRetryAfter } from './http.service.ts';
import type { Worker } from './scheduler.service.ts';
import type { Delivery, Store } from './store.service.ts';
import type { Category } from '../config/constants.ts';

const LEASE_MS = 2 * 60_000;
const MAX_WAIT_MS = 6 * 3600_000;
const MAX_ACK_BYTES = 16_384;
/** Sending the same bytes again cannot help; someone has to look. */
const FINAL_STATUSES = [400, 409, 413, 415, 422];

const acknowledgement = z.strictObject({
  success: z.literal(true),
  deliveryId: z.uuid(),
  result: z.enum(['CREATED', 'UPDATED', 'DUPLICATE', 'IGNORED']),
});

const lookupAnswer = z.strictObject({
  success: z.literal(true),
  deliveryId: z.uuid(),
  known: z.array(z.string()),
});
/** The receiver takes this many pages in one question. */
export const MAX_LOOKUP = 100;
/** After a failed question nobody asks again for this long. */
const LOOKUP_PAUSE_MS = 15 * 60_000;
export interface Lookup {
  id: string;
  url: string;
  category: Category;
}

/** The receiver says its version in this header; one that files records better gets them once more. */
const RECEIVER_VERSION = 'x-extract-receiver';
const SECONDARY = SOURCES.filter((s) => s.type === 'secondary').map((s) => s.id);

type Outcome =
  | { kind: 'DELIVERED' | 'REJECTED'; detail: string }
  | { kind: 'RETRY'; detail: string; waitMs: number };

/** An answer longer than any real one is cut, and then is not JSON any more. */
async function textOf(answer: AsyncIterable<Buffer>): Promise<string> {
  let text = '';
  for await (const chunk of answer) {
    text += chunk.toString();
    if (text.length > MAX_ACK_BYTES) return '';
  }
  return text;
}

/**
 * Sends each new version of a record to UtilityTools. The queue is written together with the record,
 * so nothing is lost; the receiver recognises a repeated delivery id, so nothing is applied twice.
 */
export class DeliveryService implements Worker {
  onWork: (() => void) | undefined;
  readonly #env: Env;
  readonly #store: Store;
  readonly #log: Logger;
  readonly #shutdown: AbortSignal;
  readonly #dispatcher: Dispatcher;
  /** While the receiver fails, all deliveries wait, not only the one that found out. */
  #pausedUntil = 0;
  #failures = 0;
  #receiver: number | undefined;
  #lookupPausedUntil = 0;

  constructor(env: Env, store: Store, log: Logger, shutdown: AbortSignal, dispatcher?: Dispatcher) {
    this.#env = env;
    this.#store = store;
    this.#log = log;
    this.#shutdown = shutdown;
    this.#dispatcher =
      dispatcher ??
      new Agent({
        connections: 1,
        connect: { lookup: createSafeLookup(), timeout: env.REQUEST_TIMEOUT_MS },
      });
  }

  async nextWorkAt(): Promise<number | null> {
    if (!this.#env.DELIVERY_URL) return null;
    const next = await this.#store.nextDeliveryAt();
    return next === null ? null : Math.max(next, this.#pausedUntil);
  }

  async runNextJob(): Promise<boolean> {
    if (!this.#env.DELIVERY_URL || Date.now() < this.#pausedUntil) return false;
    const delivery = await this.#store.claimDelivery(LEASE_MS);
    if (!delivery) return false;
    const started = Date.now();
    const outcome = await this.#store.timings.time('delivery', () => this.#send(delivery));
    const durationMs = Date.now() - started;
    const { id, attempts, record } = delivery;

    let status: string = outcome.kind;
    if (outcome.kind === 'RETRY') {
      this.#failures++;
      const wait = Math.max(
        outcome.waitMs,
        Math.min(60_000 * 4 ** (this.#failures - 1), MAX_WAIT_MS),
      );
      this.#pausedUntil = Date.now() + wait;
      if (attempts >= this.#env.DELIVERY_MAX_ATTEMPTS) {
        status = 'DEAD';
        await this.#store.finishDelivery(id, 'DEAD', outcome.detail);
      } else await this.#store.retryDelivery(id, this.#pausedUntil, outcome.detail);
    } else {
      this.#failures = 0;
      await this.#store.finishDelivery(id, outcome.kind, outcome.detail);
    }
    const errorCode = outcome.kind === 'DELIVERED' ? null : outcome.detail;
    await this.#store.log({
      operation: 'DELIVERY',
      sourceId: record.source.id,
      subject: record.id,
      outcome: status,
      errorCode,
      durationMs,
    });
    this.#log[errorCode ? 'warn' : 'info'](
      {
        operation: 'delivery',
        deliveryId: id,
        recordId: record.id,
        status,
        attempts,
        durationMs,
        errorCode,
      },
      'delivery',
    );
    return true;
  }

  /** Redirects are not followed: the request would carry its credentials to another address. */
  #post(url: URL, id: string, message: object) {
    const body = JSON.stringify({ schemaVersion: 1, deliveryId: id, ...message });
    const timestamp = Math.floor(Date.now() / 1000);
    return request(url, {
      method: 'POST',
      dispatcher: this.#dispatcher,
      signal: AbortSignal.any([AbortSignal.timeout(this.#env.REQUEST_TIMEOUT_MS), this.#shutdown]),
      headers: {
        'content-type': 'application/json',
        'user-agent': this.#env.HTTP_USER_AGENT,
        authorization: `Bearer ${this.#env.DELIVERY_API_KEY}`,
        'idempotency-key': id,
        'x-extract-timestamp': String(timestamp),
        'x-extract-signature': signDelivery(this.#env.DELIVERY_SIGNING_SECRET!, {
          timestamp,
          deliveryId: id,
          path: url.pathname,
          body,
        }),
      },
      body,
    });
  }

  /**
   * Which of these pages UtilityTools has read already, by record id. Null when it did not answer;
   * nothing is known then. Without a receiver there is nobody to ask.
   */
  async known(pages: Lookup[]): Promise<Set<string> | null> {
    if (!this.#env.DELIVERY_URL) return new Set();
    if (Date.now() < this.#lookupPausedUntil) return null;
    const started = Date.now();
    let error: string;
    try {
      const url = new URL(`${this.#env.DELIVERY_URL.replace(/\/$/, '')}/known`);
      const id = randomUUID();
      const res = await this.#post(url, id, { pages });
      const answer =
        res.statusCode === 200 ? lookupAnswer.safeParse(JSON.parse(await textOf(res.body))) : null;
      if (answer?.success && answer.data.deliveryId === id) {
        await this.#heard(res.headers[RECEIVER_VERSION]);
        return new Set(answer.data.known);
      }
      if (!answer) await res.body.dump({ limit: MAX_ACK_BYTES });
      error = answer ? 'BAD_ACKNOWLEDGEMENT' : `HTTP_${res.statusCode}`;
    } catch (err) {
      error = err instanceof SyntaxError ? 'BAD_ACKNOWLEDGEMENT' : 'UNREACHABLE';
    }
    this.#lookupPausedUntil = Date.now() + LOOKUP_PAUSE_MS;
    this.#log.warn(
      { operation: 'lookup', errorCode: error, durationMs: Date.now() - started },
      'UtilityTools could not be asked what it has',
    );
    return null;
  }

  /** Costs no request at a source. Records on their way already are not queued twice. */
  async #heard(header: string | string[] | undefined): Promise<void> {
    const version = Number(header);
    if (!Number.isSafeInteger(version)) return;
    this.#receiver ??= await this.#store.counter('receiverVersion');
    if (version <= this.#receiver) return;
    const queued = await this.#store.redeliver(SECONDARY);
    await this.#store.count('receiverVersion', version - this.#receiver);
    this.#receiver = version;
    this.#log.info({ operation: 'redeliver', version, records: queued }, 'records sent once more');
    this.onWork?.();
  }

  async #send({ id, revision, detailUrl, record }: Delivery): Promise<Outcome> {
    const url = new URL(this.#env.DELIVERY_URL!);
    const retry = (detail: string, waitMs = 0): Outcome => ({ kind: 'RETRY', detail, waitMs });
    try {
      const res = await this.#post(url, id, { revision, detailUrl, record });
      const { statusCode } = res;
      if (statusCode !== 200) {
        await res.body.dump({ limit: MAX_ACK_BYTES });
        const detail = `HTTP_${statusCode}`;
        if (FINAL_STATUSES.includes(statusCode)) return { kind: 'REJECTED', detail };
        const after = res.headers['retry-after'];
        return retry(detail, after ? parseRetryAfter(String(after)) * 1000 : 0);
      }
      const ack = acknowledgement.safeParse(JSON.parse(await textOf(res.body)));
      // Any other page that answers 200 must not count as delivered.
      if (!ack.success || ack.data.deliveryId !== id) return retry('BAD_ACKNOWLEDGEMENT');
      await this.#heard(res.headers[RECEIVER_VERSION]);
      return { kind: 'DELIVERED', detail: ack.data.result };
    } catch (err) {
      if (err instanceof SyntaxError) return retry('BAD_ACKNOWLEDGEMENT');
      const { name, code } = err as { name?: string; code?: string };
      if (code === 'EUNSAFEADDR') return retry('BLOCKED_DESTINATION');
      return retry(
        name === 'TimeoutError' || /TIMEOUT/.test(code ?? '') ? 'TIMEOUT' : 'UNREACHABLE',
      );
    }
  }

  async close(): Promise<void> {
    await this.#dispatcher.destroy();
  }
}
