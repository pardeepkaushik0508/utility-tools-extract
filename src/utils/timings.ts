export type Phase = 'network' | 'parsing' | 'pdf' | 'ai' | 'database' | 'delivery';

/** Time spent per kind of work since the process started. */
export class Timings {
  readonly #phases = new Map<Phase, { count: number; totalMs: number; maxMs: number }>();

  add(phase: Phase, ms: number): void {
    const p = this.#phases.get(phase) ?? { count: 0, totalMs: 0, maxMs: 0 };
    this.#phases.set(phase, {
      count: p.count + 1,
      totalMs: p.totalMs + ms,
      maxMs: Math.max(p.maxMs, ms),
    });
  }

  async time<T>(phase: Phase, work: () => T | Promise<T>): Promise<T> {
    const started = performance.now();
    try {
      return await work();
    } finally {
      this.add(phase, performance.now() - started);
    }
  }

  report() {
    const round = (n: number) => Math.round(n * 100) / 100;
    return Object.fromEntries(
      [...this.#phases].map(([phase, p]) => [
        phase,
        {
          count: p.count,
          totalMs: round(p.totalMs),
          averageMs: round(p.totalMs / p.count),
          maxMs: round(p.maxMs),
        },
      ]),
    );
  }
}
