import type { Logger } from '../utils/logger.ts';
import type { ExtractionService } from './extraction.service.ts';

const MAX_TIMER_MS = 24 * 60 * 60 * 1000;

/**
 * Runs queued work when there is a reason to: new work arrived, a postponed job became eligible, a
 * request slot freed up, or a deadline is due for checking. There is no polling interval.
 */
export class Scheduler {
  readonly #service: ExtractionService;
  readonly #log: Logger;
  #running: Promise<void> | null = null;
  #woken = false;
  #stopped = true;
  #timer: NodeJS.Timeout | undefined;

  constructor(service: ExtractionService, log: Logger) {
    this.#service = service;
    this.#log = log;
  }

  /** Also resumes whatever an earlier process left in the queue. */
  start(): void {
    this.#stopped = false;
    this.#service.onWork = () => void this.wake();
    void this.wake();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#service.onWork = undefined;
    clearTimeout(this.#timer);
    await this.#running;
  }

  wake(): Promise<void> {
    this.#woken = true;
    this.#running ??= this.#drain()
      .catch((err: unknown) => this.#log.error({ err }, 'scheduler failed'))
      .finally(() => {
        this.#running = null;
        this.#arm();
      });
    return this.#running;
  }

  async #drain(): Promise<void> {
    while (this.#woken) {
      this.#woken = false;
      while (!this.#stopped && (await this.#service.runNextJob()));
    }
  }

  #arm(): void {
    clearTimeout(this.#timer);
    if (this.#stopped) return;
    if (this.#woken) return void this.wake();
    const at = this.#service.nextWorkAt();
    if (at === null) return;
    // At least a second apart, so a clock or eligibility mismatch cannot become a busy loop.
    const delay = Math.min(Math.max(at - Date.now(), 1000), MAX_TIMER_MS);
    this.#timer = setTimeout(() => void this.wake(), delay);
    this.#timer.unref();
  }
}
