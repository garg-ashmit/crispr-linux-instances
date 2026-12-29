import type { FastifyBaseLogger } from 'fastify';
import { Counter, Gauge, type Registry } from 'prom-client';
import type { Leader } from './store.js';

/**
 * Background loops. Only the copy that holds the leader lock works; a pass that throws is logged, counted and tried again.
 */
export class Loops {
  private readonly stopped = new AbortController();
  private readonly running: Promise<void>[] = [];
  private readonly success: Gauge<'loop'>;
  private readonly errors: Counter<'loop'>;

  constructor(private readonly leader: Leader, private readonly log: FastifyBaseLogger, metrics: Registry) {
    this.success = new Gauge({ name: 'loop_last_success_timestamp_seconds', help: 'Last pass without an error (active copy only)', labelNames: ['loop'], registers: [metrics] });
    this.errors = new Counter({ name: 'loop_errors_total', help: 'Failed passes', labelNames: ['loop'], registers: [metrics] });
  }

  /** A pass that answers false did nothing and does not count as a success. */
  start(name: string, everySeconds: number, fn: () => Promise<unknown>): void {
    this.errors.inc({ loop: name }, 0);
    this.running.push((async () => {
      while (!this.stopped.signal.aborted) {
        try {
          if (await this.leader.hold()) {
            if (await fn() !== false) this.success.set({ loop: name }, Date.now() / 1000);
          }
        } catch (err) {
          this.errors.inc({ loop: name });
          this.log.error({ err, loop: name }, 'background pass failed');
        }
        await this.pause(everySeconds * 1000);
      }
    })());
  }

  private pause(ms: number): Promise<void> {
    if (this.stopped.signal.aborted) return Promise.resolve();
    return new Promise((r) => {
      const done = (): void => { clearTimeout(t); this.stopped.signal.removeEventListener('abort', done); r(); };
      const t = setTimeout(done, ms);
      this.stopped.signal.addEventListener('abort', done);
    });
  }

  async stop(waitMs = 8000): Promise<void> {
    this.stopped.abort();
    await Promise.race([Promise.allSettled(this.running), new Promise((r) => { setTimeout(r, waitMs).unref(); })]);
    await this.leader.release();
  }
}
