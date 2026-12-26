import { setTimeout as sleep } from 'node:timers/promises';
import { AppError } from './errors.ts';

/** Bounded FIFO queue with a concurrency cap and an optional minimum gap between starts. */
export class Limiter {
  #active = 0;
  #nextStart = 0;
  readonly #waiting: (() => void)[] = [];
  readonly #concurrency: number;
  readonly #maxQueue: number;
  readonly #minIntervalMs: number;

  constructor(concurrency: number, maxQueue: number, minIntervalMs = 0) {
    this.#concurrency = concurrency;
    this.#maxQueue = maxQueue;
    this.#minIntervalMs = minIntervalMs;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.#active < this.#concurrency) {
      this.#active++;
    } else {
      if (this.#waiting.length >= this.#maxQueue) {
        throw new AppError('SERVICE_BUSY', 503, 'Too many operations are queued.', 10);
      }
      // The finishing task hands its slot over, so #active is unchanged here.
      await new Promise<void>((resolve) => this.#waiting.push(resolve));
    }
    try {
      const wait = this.#nextStart - Date.now();
      this.#nextStart = Math.max(Date.now(), this.#nextStart) + this.#minIntervalMs;
      if (wait > 0) await sleep(wait);
      return await task();
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#active--;
    }
  }
}
