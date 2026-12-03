import { setImmediate as yieldToIO } from 'node:timers/promises';
import type { ImportStatus, SourceStatus } from '@sessiongraph/core/types';
import type { SessionAdapter } from './adapters/types';
import { SessionGraphStore } from './store';
import { withSourcePaths } from './source-paths';
import { LibraryError } from './library-query';
import { storageFailure } from './local-errors';
import { IMPORT_METADATA_VERSION } from './usage';

export class Importer {
  status: ImportStatus = { running: false, discovered: 0, imported: 0, unchanged: 0, failed: 0, errors: [], warnings: [] };
  private job?: Promise<void>;
  readonly adapters: SessionAdapter[];
  constructor(readonly store: SessionGraphStore, adapters: SessionAdapter[]) {
    this.adapters = adapters.map(adapter => withSourcePaths(adapter, () => this.store.setting<Record<string, string>>('sourcePaths') || {}));
  }
  async sources(ids?: string[]): Promise<SourceStatus[]> {
    return Promise.all(this.adapters.filter(adapter => !ids || ids.includes(adapter.id)).map(async (adapter) => ({ id: adapter.id, name: adapter.name, description: adapter.description, capabilities: adapter.capabilities, available: await adapter.detect().catch(() => false), selected: this.store.selected().includes(adapter.id), ...this.store.sourceInfo(adapter.id) })));
  }
  start(ids?: string[], automatic = false) {
    return this.begin(ids, automatic, true);
  }
  /** A one-off subset refresh never replaces the saved source selection. */
  sync(ids?: string[]) { return this.begin(ids, false, false); }
  private begin(ids: string[] | undefined, automatic: boolean, save: boolean) {
    if (this.job) return this.status;
    // Recheck the saved choice for every automatic request, including other windows.
    if (automatic && (!this.store.autoImportEnabled() || !this.store.selected().length)) return this.status;
    if (ids?.some((id) => !this.adapters.some((a) => a.id === id))) throw new LibraryError('INVALID_ARGUMENT', 'Unknown session source.', 2);
    if (!this.store.acquireImport()) throw new LibraryError('IMPORT_BUSY', 'Another import is running. Try again when it finishes.');
    if (ids && save) {
      this.store.setting('selected', [...new Set(ids)]);
    }
    const started = performance.now();
    this.status = { running: true, discovered: 0, imported: 0, unchanged: 0, failed: 0, errors: [], warnings: [], timings: { totalMs: 0, sources: {} } };
    const heartbeat = setInterval(() => this.store.heartbeat(), 5000);
    this.job = this.run(ids || this.store.selected()).catch(error => { this.status.failed++; this.report('errors', storageFailure(error)?.message ?? 'Import failed. Try again.'); }).finally(() => {
      clearInterval(heartbeat);
      try { this.store.releaseImport(); } catch (error) { this.status.failed++; this.report('errors', storageFailure(error)?.message ?? 'Could not release the import lock.'); }
      this.status.running = false; this.status.source = undefined; this.status.progress = undefined; this.job = undefined;
      this.status.timings!.totalMs = performance.now() - started;
    });
    return this.status;
  }
  async settled() { await this.job; }
  private report(kind: 'errors' | 'warnings', message: string) {
    const messages = this.status[kind] ??= [];
    if (!messages.includes(message)) messages.push(message);
  }
  private async run(ids: string[]) {
    const selected = this.adapters.filter((a) => ids.includes(a.id));
    for (const [index, adapter] of selected.entries()) {
      const timing = this.status.timings!.sources[adapter.id] = { discoveryMs: 0, readMs: 0, stageMs: 0, commitMs: 0 };
      this.status.source = adapter.id;
      const progress: NonNullable<ImportStatus['progress']> = { sourceNumber: index + 1, sourceCount: selected.length, processed: 0 };
      this.status.progress = progress;
      try {
        const started = performance.now();
        const discovery = await (async () => {
          try {
            if (!await adapter.detect()) throw new Error('Source unavailable.');
            return await adapter.discover();
          } finally { timing.discoveryMs += performance.now() - started; }
        })();
        const failedBefore = this.status.failed;
        const discoveryErrors = [...new Set(discovery.errors)];
        const seen = new Map(discovery.sessions.map((candidate) => [candidate.session.id, candidate]));
        progress.total = seen.size;
        this.status.discovered += seen.size;
        for (const warning of discovery.warnings) this.report('warnings', warning);
        for (const error of discoveryErrors) this.report('errors', error);
        if (discovery.unavailable && !discoveryErrors.length) {
          discoveryErrors.push(`${adapter.name}: History unavailable.`);
          this.report('errors', discoveryErrors[0]);
        }
        this.store.saveProjects(discovery.projects, adapter.id);
        for (const candidate of seen.values()) {
          const saved = this.store.getSession(candidate.session.id);
          // A failed update or an older inconsistent metadata snapshot must be
          // retried, even if the source has returned to its saved revision.
          const retry = !saved?.coverage?.importedAt || saved.importVersion !== IMPORT_METADATA_VERSION || saved.coverage.note?.startsWith('Latest import failed:') ||
            !this.store.commitsCurrent(candidate.session.id, saved) || this.store.historyLimitedByOldBudget(saved);
          if (!retry && saved?.revision === candidate.revision && this.store.revision(candidate.session.id) === candidate.revision) {
            this.store.upsert(candidate); this.status.unchanged++; progress.processed++;
            if (progress.processed % 100 === 0) await yieldToIO();
            continue;
          }
          // New sessions need a pending row. Existing snapshots keep their
          // metadata and locator until replacement commits with their history.
          if (!saved) this.store.upsert(candidate);
          try {
            candidate.storeAttachments = this.store.storesAttachments();
            this.store.beginHistory();
            const cursors = new Set<string>();
            let cursor: string | undefined, partial = false, count = 0, conversation = false, note: string | undefined;
            do {
              const readStarted = performance.now();
              const page = await adapter.read(candidate, cursor).finally(() => { timing.readMs += performance.now() - readStarted; });
              partial ||= Boolean(page.partial); note = page.note || note;
              partial ||= page.messages.some(message => Boolean(message.partial));
              conversation ||= page.messages.some(message => Boolean(message.id) && message.role !== 'system');
              const stageStarted = performance.now();
              try { count = this.store.stageHistory(page.messages, count); }
              finally { timing.stageMs += performance.now() - stageStarted; }
              cursor = page.cursor;
              if (cursor && cursors.has(cursor)) throw new Error('Source returned a repeated history cursor.');
              if (cursor) cursors.add(cursor);
              await yieldToIO();
            } while (cursor);
            // Time-ordered messages when timestamps exist; otherwise preserve
            // adapter order. OpenCode lists newest first and needs reversal.
            // A lifecycle-only export can describe an initially failed turn,
            // but must never erase a previously imported conversation.
            if (saved?.activity?.userMessages && !conversation) throw new Error('No readable conversation.');
            const commitStarted = performance.now();
            try { this.store.finishHistory(candidate, partial, note, adapter.id === 'opencode'); }
            finally { timing.commitMs += performance.now() - commitStarted; }
            this.status.imported++;
          } catch (error) {
            this.status.failed++;
            const detail = storageFailure(error)?.message ?? (error instanceof Error ? error.message : 'Session import failed.');
            if (this.status.errors.length < 30) this.report('errors', `${adapter.name}: ${detail}`);
            this.store.failed(candidate.session.id, detail);
          } finally { this.store.discardHistory(); }
          progress.processed++;
          await yieldToIO();
        }
        const failed = this.status.failed - failedBefore;
        if (discoveryErrors.length) this.status.failed++;
        this.store.recordSource(adapter.id, [...discoveryErrors, failed ? `${failed} ${failed === 1 ? 'session' : 'sessions'} failed to import. Run sync to retry.` : ''].filter(Boolean).join(' ') || undefined);
      } catch (error) {
        const detail = storageFailure(error)?.message ?? (error instanceof Error ? error.message : 'Import failed.');
        const message = `${adapter.name}: ${detail}`;
        this.report('errors', message); this.status.failed++; this.store.recordSource(adapter.id, message);
      }
    }
  }
}
