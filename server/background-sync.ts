import { randomUUID } from 'node:crypto';
import { BackgroundCloud } from './background-cloud';
import type { Importer } from './importer';
import type { Transport } from './cloud-sync';
import { LibraryError } from './library-query';
import { activeLease } from './sync-lease';

const CHECK_MS = 2_000, REFRESH_MS = 60_000, STREAM_MS = 5_000;
interface Lease { owner: string; pid: number; at: number }

/** Shared by the desktop/browser backend and `ssg watch`. File stats include
 * WAL creation, writes, rollover and replacement even on unreliable fs.watch
 * volumes. No source database is opened to check for changes. */
export class BackgroundSync {
  private timer?: NodeJS.Timeout;
  private pass?: Promise<void>;
  private closed = false;
  private owner = randomUUID();
  private markers = new Map<string, string>();
  private selection?: string;
  private fullAt = 0;
  private streamAt = 0;
  private cloud: BackgroundCloud;
  constructor(private importer: Importer, private options: {
    transport?: Transport; progress?: (message: string) => void; now?: () => number;
  } = {}) {
    this.cloud = new BackgroundCloud(importer.store, options.transport, options.now);
  }

  start(keepAlive = false) {
    if (this.timer || this.closed) return;
    this.timer = setInterval(() => void this.check(), CHECK_MS);
    if (!keepAlive) this.timer.unref();
    void this.check();
  }

  /** A CLI and several windows may share a library. Keep one scheduler active;
   * the shorter-lived import lock still serializes manual refresh and setup. */
  private claim(now: number) {
    const { store } = this.importer;
    const lease = store.setting<Lease>('backgroundOwner');
    if (lease && now >= lease.at && now - lease.at < 60_000) {
      if (lease.owner === this.owner && now - lease.at < 15_000) return true;
      if (lease.owner !== this.owner) {
        try { process.kill(lease.pid, 0); return false; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false; }
      }
    }
    const next = JSON.stringify({ owner: this.owner, pid: process.pid, at: now });
    return store.db.prepare(`INSERT INTO settings VALUES ('backgroundOwner', ?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value=?`)
      .run(next, JSON.stringify(lease) ?? null).changes === 1;
  }

  private release() {
    const { store } = this.importer;
    this.selection = undefined;
    this.cloud.stop();
    if (store.db.isOpen) store.db.prepare("DELETE FROM settings WHERE key='backgroundOwner' AND json_extract(value,'$.owner')=?").run(this.owner);
  }

  check() {
    if (this.closed || this.pass) return this.pass ?? Promise.resolve();
    this.pass = this.refresh().catch(error => {
      if (!(error instanceof LibraryError && error.code === 'IMPORT_BUSY'))
        this.options.progress?.('Background check failed. Retrying.');
    }).finally(() => { this.pass = undefined; });
    return this.pass;
  }

  private async refresh() {
    const { importer } = this, { store } = importer;
    if (!store.db.isOpen) { this.close(); return; }
    const selected = store.selected();
    if (!store.autoImportEnabled() || !selected.length) {
      if (this.selection) this.release();
      return;
    }
    const now = this.options.now?.() ?? Date.now();
    if (!this.claim(now)) { this.cloud.stop(); this.selection = undefined; return; }
    if (activeLease(store, 'foregroundSync')) { this.cloud.stop(); return; }
    if (importer.status.running) return;
    const key = JSON.stringify([selected, store.setting('sourcePaths')]);
    const full = this.selection !== key || now >= this.fullAt;
    if (full || now >= this.streamAt) {
      const markers = new Map<string, string>();
      for (const adapter of importer.adapters) {
        if (!adapter.changeMarker || !selected.includes(adapter.id)) continue;
        try { markers.set(adapter.id, await adapter.changeMarker()); }
        catch { /* A transient stat failure is retried; the regular pass reports unavailable sources. */ }
      }
      const ids = full ? selected : selected.filter(id => markers.has(id) && markers.get(id) !== this.markers.get(id));
      if (this.closed || importer.status.running || !store.autoImportEnabled()) return;
      if (ids.length) {
        const status = importer.automatic(ids);
        if (!status.running) return;
        // A first import can take longer than the lease. Keep the scheduler
        // alive until it settles, independently of the import lock heartbeat.
        const heartbeat = setInterval(() => {
          try {
            if (!this.closed && !this.claim(this.options.now?.() ?? Date.now())) this.cloud.stop();
          } catch { this.cloud.stop(); }
        }, 15_000);
        try { await importer.settled(); } finally { clearInterval(heartbeat); }
        if (this.closed) return;
        const finished = this.options.now?.() ?? Date.now();
        this.selection = key;
        if (full) this.fullAt = finished + REFRESH_MS;
        this.streamAt = finished + STREAM_MS;
        // Remember pre-import stamps. A write during the snapshot must schedule
        // another pass, even when it arrives before the import lock is released.
        for (const id of ids) {
          if (markers.has(id)) this.markers.set(id, markers.get(id)!);
          else this.markers.delete(id);
        }
        this.options.progress?.(`Imported ${status.imported}; unchanged ${status.unchanged}; failed ${status.failed}.`);
      }
    }
    if (this.claim(this.options.now?.() ?? Date.now())) this.cloud.check();
    else this.cloud.stop();
  }

  cancelUploads(slug?: string) { this.cloud.stop(slug); }
  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.release();
  }
  async idle() { await this.pass; await this.cloud.idle(); }
}
