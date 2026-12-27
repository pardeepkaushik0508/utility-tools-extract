import type { SourceConfig } from '../config/sources.ts';
import type { Store } from './store.service.ts';
import type { AppError } from '../utils/errors.ts';
import { AppError as SourceError } from '../utils/errors.ts';

export type SourceStatus =
  | 'ACTIVE'
  | 'DISABLED'
  | 'PENDING_REVIEW'
  | 'ACCESS_DENIED'
  | 'RATE_LIMITED'
  | 'UNAVAILABLE'
  | 'PARSER_CHANGED'
  | 'VALIDATION_FAILED';

interface State {
  status: SourceStatus;
  failures: number;
  blockedUntil: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastErrorCode: string | null;
}

const CIRCUIT_THRESHOLD = 3;
const CIRCUIT_OPEN_MS = 5 * 60_000;

const STATUS_BY_CODE: Record<string, SourceStatus> = {
  SOURCE_ACCESS_DENIED: 'ACCESS_DENIED',
  SOURCE_RATE_LIMITED: 'RATE_LIMITED',
  SOURCE_PARSER_CHANGED: 'PARSER_CHANGED',
  SOURCE_VALIDATION_FAILED: 'VALIDATION_FAILED',
};

/** These describe this service, not the source. */
const OWN_ERRORS = [
  'SERVICE_BUSY',
  'SHUTTING_DOWN',
  'SOURCE_CIRCUIT_OPEN',
  'REQUEST_BUDGET_EXHAUSTED',
  'STORAGE_UNAVAILABLE',
  'ALREADY_SAVED',
  'INTERNAL_ERROR',
];

/** Per-source health and circuit breaker. Stored, so a restart does not lift a suspension. */
export class HealthService {
  readonly #store: Store;

  constructor(store: Store) {
    this.#store = store;
  }

  async #state(id: string): Promise<State> {
    return (
      ((await this.#store.sourceHealth(id)) as State | null | undefined) ?? {
        status: 'ACTIVE',
        failures: 0,
        blockedUntil: 0,
        lastSuccessAt: null,
        lastFailureAt: null,
        lastErrorCode: null,
      }
    );
  }

  /** `probe` is the operator's explicit test; it may retry a refusal but never a rate limit. */
  async assertCanFetch(source: SourceConfig, probe = false): Promise<void> {
    const s = await this.#state(source.id);
    if (s.status === 'ACCESS_DENIED' && !probe) {
      throw new SourceError(
        'SOURCE_ACCESS_DENIED',
        502,
        'The source refused access; requests to it are stopped until a source test succeeds.',
      );
    }
    const wait = Math.ceil((s.blockedUntil - Date.now()) / 1000);
    if (wait > 0 && (!probe || s.status === 'RATE_LIMITED')) {
      throw s.status === 'RATE_LIMITED'
        ? new SourceError(
            'SOURCE_RATE_LIMITED',
            503,
            'Waiting for the pause the source asked for.',
            wait,
          )
        : new SourceError(
            'SOURCE_CIRCUIT_OPEN',
            503,
            'The source failed repeatedly and is paused.',
            wait,
          );
    }
  }

  async success(id: string): Promise<void> {
    await this.#store.saveSourceHealth(id, {
      ...(await this.#state(id)),
      status: 'ACTIVE',
      failures: 0,
      blockedUntil: 0,
      lastSuccessAt: new Date().toISOString(),
      lastErrorCode: null,
    });
  }

  async failure(id: string, err: AppError): Promise<void> {
    if (OWN_ERRORS.includes(err.code)) return;
    const s = await this.#state(id);
    s.failures++;
    s.status = STATUS_BY_CODE[err.code] ?? 'UNAVAILABLE';
    s.lastFailureAt = new Date().toISOString();
    s.lastErrorCode = err.code;
    if (s.status === 'RATE_LIMITED')
      s.blockedUntil = Date.now() + (err.retryAfterSeconds ?? 60) * 1000;
    else if (s.failures >= CIRCUIT_THRESHOLD) s.blockedUntil = Date.now() + CIRCUIT_OPEN_MS;
    await this.#store.saveSourceHealth(id, s);
  }

  async report(source: SourceConfig, enabled: boolean) {
    const s = await this.#state(source.id);
    const status: SourceStatus = enabled
      ? s.status
      : source.permission === 'DENIED'
        ? 'ACCESS_DENIED'
        : source.permission === 'NO_RESTRICTION_FOUND'
          ? 'DISABLED'
          : 'PENDING_REVIEW';
    return {
      status,
      consecutiveFailures: s.failures,
      pausedUntil: s.blockedUntil > Date.now() ? new Date(s.blockedUntil).toISOString() : null,
      lastSuccessAt: s.lastSuccessAt,
      lastFailureAt: s.lastFailureAt,
      lastErrorCode: s.lastErrorCode,
    };
  }
}
