import { setImmediate as yieldToIO, setTimeout as sleep } from 'node:timers/promises';
import type { SessionGraphStore } from './store';
import { storageFailure } from './local-errors';

/**
 * Brings derived facts and the keyword index up to date from saved history,
 * one session per transaction, most recent first. It pauses while any process
 * imports (imports derive their own sessions) and never reads a source.
 */
export class HistoryIndexer {
  private loop?: Promise<void>;
  private closed = false;
  error?: string;
  constructor(private store: SessionGraphStore, private options: { pauseMs?: number } = {}) {}
  get active() { return Boolean(this.loop); }
  /** Active only while saved history remains to index, so a status check that starts a pass with nothing to do reports idle. */
  status() {
    const coverage = this.store.derivedStatus();
    return { ...coverage, active: this.active && coverage.indexed < coverage.total, ...(this.error ? { error: this.error } : {}) };
  }
  start() {
    if (this.closed || this.loop) return;
    this.error = undefined;
    this.loop = this.run().finally(() => { this.loop = undefined; });
  }
  /** Settles when the current pass stops (tests and shutdown). */
  idle() { return this.loop ?? Promise.resolve(); }
  close() { this.closed = true; }
  private async run() {
    while (!this.closed) {
      if (this.store.importActive()) { await sleep(this.options.pauseMs ?? 2_000); continue; }
      try {
        if (!this.store.deriveStale(1)) return;
      } catch (error) {
        const failure = storageFailure(error);
        // Another writer held the library; try again shortly without losing progress.
        if (failure?.code === 'LIBRARY_BUSY') { await sleep(this.options.pauseMs ?? 2_000); continue; }
        this.error = failure?.message ?? 'Search indexing failed. Reopen SessionGraph to retry.';
        return;
      }
      await yieldToIO();
    }
  }
}
