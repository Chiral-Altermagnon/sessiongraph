import type { DownloadEvent } from '@tauri-apps/plugin-updater';

export interface DesktopRelease {
  version: string;
  download(progress: (event: DownloadEvent) => void): Promise<void>;
  install(): Promise<void>;
  close(): Promise<void>;
}
export interface UpdateBackend { check(): Promise<DesktopRelease | null>; restart(): Promise<void> }
export interface UpdateState {
  phase: 'hidden' | 'checking' | 'downloading' | 'ready' | 'installing' | 'restarting' | 'error';
  version?: string;
  progress?: number;
  retry?: 'download' | 'install' | 'restart';
  error?: string;
}

/** Compare verified SemVer metadata, ignoring build labels. Never replace a staged
 * update with an older manifest response (for example, a stale CDN response). */
export function newerVersion(candidate: string, current: string) {
  const pattern = /^(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?(?:\+.*)?$/;
  const next = pattern.exec(candidate), previous = pattern.exec(current);
  if (!next || !previous) return false;
  for (let i = 1; i <= 3; i++) if (Number(next[i]) !== Number(previous[i])) return Number(next[i]) > Number(previous[i]);
  if (!next[4] || !previous[4]) return !next[4] && Boolean(previous[4]);
  const a = next[4].split('.'), b = previous[4].split('.');
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] === b[i]) continue;
    if (a[i] === undefined || b[i] === undefined) return b[i] === undefined;
    const numericA = /^\d+$/.test(a[i]), numericB = /^\d+$/.test(b[i]);
    return numericA && numericB ? Number(a[i]) > Number(b[i]) : numericA !== numericB ? !numericA : a[i] > b[i];
  }
  return false;
}

/** Automatically stages verified downloads. One explicit click installs and restarts. */
export class UpdateController {
  state: UpdateState = { phase: 'hidden' };
  private release?: DesktopRelease;
  private busy = false;
  private disposed = false;
  private downloaded = false;
  private installed = false;
  private lastCheck = -Infinity;
  constructor(private backend: UpdateBackend, private changed: (state: UpdateState) => void, private now = Date.now) {}

  private set(state: UpdateState) { if (!this.disposed) { this.state = state; this.changed(state); } }
  private async close() { const release = this.release; this.release = undefined; await release?.close().catch(() => {}); }
  private fail(error: unknown, retry: UpdateState['retry']) {
    this.set({ phase: 'error', version: this.release?.version, retry, error: String(error instanceof Error ? error.message : error).slice(0, 300) });
  }

  private async download() {
    const release = this.release!;
    let total: number | undefined, received = 0;
    this.set({ phase: 'downloading', version: release.version });
    try {
      await release.download((event) => {
        if (event.event === 'Started') { total = event.data.contentLength; received = 0; }
        if (event.event === 'Progress') received += event.data.chunkLength;
        // Finished means transport completion; the promise must also pass signature verification.
        this.set({ phase: 'downloading', version: release.version, progress: total && total > 0 ? Math.min(99, Math.floor(received / total * 100)) : undefined });
      });
      if (this.disposed) return false;
      this.downloaded = true;
      this.set({ phase: 'ready', version: release.version });
      return true;
    } catch (error) { this.fail(error, 'download'); return false; }
  }

  async check() {
    if (this.disposed || this.busy || this.installed || this.now() - this.lastCheck < 5 * 60_000) return;
    this.busy = true; this.lastCheck = this.now();
    const previousState = this.state;
    if (this.release) this.set({ phase: 'checking', version: this.release.version });
    try {
      const candidate = await this.backend.check();
      if (this.disposed) {
        if (candidate && candidate !== this.release) await candidate.close().catch(() => {});
        return;
      }
      if (!candidate) { if (this.release) this.set(previousState); return; }
      if (this.release && !newerVersion(candidate.version, this.release.version)) {
        // Checks return fresh native resources; keep the already verified download.
        if (candidate !== this.release) await candidate.close().catch(() => {});
        if (this.downloaded) this.set(previousState);
        else await this.download();
        return;
      }
      await this.close();
      this.release = candidate; this.downloaded = false; this.installed = false;
      if (!this.disposed) await this.download();
    } catch {
      // Offline/missing manifests stay quiet and don't discard a staged update.
      if (this.release) this.set(previousState);
    }
    finally { this.busy = false; if (this.disposed) await this.close(); }
  }

  async activate() {
    if (this.disposed || this.busy || !this.release) return;
    this.busy = true;
    const { version } = this.release;
    let retry: UpdateState['retry'] = this.installed ? 'restart' : 'install';
    try {
      if (!this.downloaded && !await this.download()) return;
      if (this.disposed) return;
      if (!this.installed) {
        this.set({ phase: 'installing', version });
        await this.release.install();
        this.installed = true;
      }
      if (this.disposed) return;
      retry = 'restart';
      this.set({ phase: 'restarting', version });
      await this.backend.restart();
    } catch (error) { this.fail(error, retry); }
    finally { this.busy = false; if (this.disposed) await this.close(); }
  }

  dispose() { this.disposed = true; if (!this.busy) void this.close(); }
}
