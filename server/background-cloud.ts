import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { cloudClient, cloudSync, type Transport } from './cloud-sync';
import { allWarning, changeProjects, chooseProjects, projectInventory } from './cloud-projects';
import { fingerprint, invalid, LibraryError } from './library-query';
import { MODEL_KEY } from './semantic/model';
import { semanticVersion } from './semantic/text';
import type { SessionGraphStore } from './store';
import { activeLease } from './sync-lease';
import { changeConnections, clearWorkspace, connections, credential, destination, legacy, progressKey, readToken,
  workspace, workspaceList, type Configuration } from './cloud-workspaces';

interface Progress { syncedAt?: number; blocked?: number; error?: string; uploading?: boolean }
export function backgroundStatus(store: SessionGraphStore, slug?: string) {
  const workspaces = workspaceList(store);
  const target = slug !== undefined ? workspace(store, slug) : !legacy(store) ? connections(store)[0] : undefined;
  const config = target ? target.auto : legacy(store);
  const status = (c: Configuration, id?: string) => ({
    sources: c.sources, semantic: c.semantic, ...store.setting<Progress>(progressKey(id)),
  });
  return {
    autoImport: store.autoImportEnabled(), selected: store.selected(), importRevision: store.setting('importRevision'),
    tokenAvailable: !!target || Boolean(process.env.SESSIONGRAPH_CLOUD_TOKEN?.trim()),
    workspace: target?.slug,
    workspaces: workspaces.map(w => ({ ...w, ...store.setting<Progress>(progressKey(w.id)) })),
    cloud: config ? status(config, target?.id) : null,
  };
}

export async function deviceProjects(store: SessionGraphStore, input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid('Invalid project settings.');
  const { workspace: slug, ...change } = input as Record<string, unknown>;
  if (slug !== undefined && typeof slug !== 'string') invalid('Choose a workspace.');
  const { token } = destination(store, slug);
  const request = cloudClient(token, AbortSignal.timeout(15_000)).projects;
  const [inventory, policy] = await Promise.all([projectInventory(store), request()]);
  if (!Object.keys(change).length) return { ...inventory, policy };
  if (!('version' in input) || input.version !== policy.version) invalid('Project settings changed. Reopen the picker.');
  const version = policy.version;
  if ('mode' in input && input.mode === 'all' && 'confirmed' in input && input.confirmed === true)
    return changeProjects(request, { version, selection: { mode: 'all', confirmed: true } });
  if (!('mode' in input) || input.mode !== 'selected' || !('ids' in input) || !Array.isArray(input.ids) ||
      input.ids.length > 1000 || new Set(input.ids).size !== input.ids.length ||
      input.ids.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))) invalid('Choose valid projects.');
  const local = new Map(inventory.projects.map(p => [p.id, p.label]));
  const projects = input.ids.map(id => {
    if (!local.has(id) && !policy.ids.includes(id)) invalid('Project list changed. Reopen the picker.');
    return { id, label: local.get(id) };
  });
  return changeProjects(request, { version, selection: { mode: 'selected', projects } });
}

/** Only this explicit local action can bind a workspace. Remote settings can
 * narrow the effective source set, but cannot add a new source to this grant. */
export async function configureCloud(store: SessionGraphStore, sources: string[] | null, semantic = false,
  token = process.env.SESSIONGRAPH_CLOUD_TOKEN?.trim(), verify?: Transport['projects'], warn?: (warning: string) => void, slug?: string) {
  const previous = legacy(store);
  const target = workspace(store, slug);
  const generation = store.setting('cloudGeneration');
  const next: Configuration | null = sources && { id: target?.key ?? randomUUID(), sources, semantic };
  if (next) {
    if (target || previous) token = readToken(store, target?.key ?? previous!.id);
    if (!token) invalid('Run ssg login to connect a workspace.');
    if (!next.sources.length || next.sources.some(id => !store.selected().includes(id))) invalid('Choose saved import sources first.');
    if (semantic && !store.setting<{ enabled: boolean }>('semantic')?.enabled) invalid('Enable local semantic search first.');
    // Verify sync permission without sending any session IDs or text.
    try {
      const projects = await (verify ?? cloudClient(token, AbortSignal.timeout(15_000)).projects)();
      if (projects.mode === 'unconfigured' || projects.mode === 'selected' && !projects.ids.length) invalid(chooseProjects);
      next.projects = projects.mode === 'all' ? 'all' : projects.ids.length;
      if (projects.mode === 'all') warn?.(allWarning);
    } catch (error) {
      if (error instanceof LibraryError) throw error;
      throw new LibraryError('CLOUD_SYNC', 'Could not verify the Cloud sync token. Check your connection and try again.');
    }
    if (!target) writeFileSync(credential(store, next.id), token, { mode: 0o600, flag: 'wx' });
  }
  if (target) {
    changeConnections(store, generation, list => {
      if (next?.sources.some(id => !store.selected().includes(id))) invalid('Source settings changed. Try again.');
      const entry = list.find(w => w.id === target.id)!;
      entry.auto = next ?? undefined;
      entry.manual = undefined;
      if (next) store.setting('autoImport', true);
      clearWorkspace(store, target.id);
    });
    return backgroundStatus(store, target.slug);
  }
  try {
    store.db.exec('BEGIN IMMEDIATE');
    try {
      // A disable in another window must win over a slowly verifying token,
      // including a first-time setup that had no previous configuration.
      if (store.setting('cloudGeneration') !== generation || next && next.sources.some(id => !store.selected().includes(id)))
        invalid('Source or Cloud settings changed. Review the selection and try again.');
      store.setting('cloudGeneration', randomUUID());
      store.setting('cloudAuto', next);
      store.setting('cloudProgress', {});
      if (next) store.setting('autoImport', true);
      store.db.exec('DELETE FROM cloud_checkpoints; COMMIT');
    } catch (error) { store.db.exec('ROLLBACK'); throw error; }
  } catch (error) {
    if (next) rmSync(credential(store, next.id), { force: true });
    throw error;
  }
  if (previous) rmSync(credential(store, previous.id), { force: true });
  return backgroundStatus(store);
}

/** Network work runs independently of refresh. Store acknowledgements per
 * completed batch, so an interruption retries only unconfirmed snapshots. */
export class BackgroundCloud {
  private uploads = new Map<string, WorkspaceUpload>();
  constructor(private store: SessionGraphStore, private transport?: Transport, private now = Date.now) {}
  stop(slug?: string) {
    if (slug === undefined) {
      for (const upload of this.uploads.values()) upload.stop();
    } else {
      const target = workspace(this.store, slug);
      if (target) this.uploads.get(target.id)?.stop();
    }
  }
  async idle() { await Promise.all([...this.uploads.values()].map(upload => upload.idle())); }
  check() {
    const active = new Set(connections(this.store).filter(w => w.auto).map(w => w.id));
    if (legacy(this.store)) active.add('');
    for (const [id, upload] of this.uploads) {
      if (active.has(id)) continue;
      upload.stop();
      void upload.idle().then(() => { if (!upload.active) this.uploads.delete(id); });
    }
    for (const id of active) {
      if (!this.uploads.has(id)) this.uploads.set(id, new WorkspaceUpload(this.store, id, this.transport, this.now));
      this.uploads.get(id)!.check();
    }
  }
}

class WorkspaceUpload {
  private task?: Promise<void>;
  private controller?: AbortController;
  private scope?: string;
  private revision?: string;
  private next = 0;
  private retry = 0;
  private failures = 0;
  constructor(private store: SessionGraphStore, private space: string, private transport?: Transport, private now = Date.now) {}
  get active() { return !!this.scope; }
  private get progress() { return progressKey(this.space); }

  private selection() {
    const config = this.space ? connections(this.store).find(w => w.id === this.space)?.auto : legacy(this.store);
    if (!config || !this.store.autoImportEnabled() || activeLease(this.store, 'foregroundSync')) return;
    const sources = this.store.selected().filter(id => config.sources.includes(id));
    if (!sources.length) return;
    const semantic = config.semantic && this.store.setting<{ enabled: boolean }>('semantic')?.enabled === true;
    return { sources, semantic, id: config.id, key: JSON.stringify([config.id, sources, semantic]) };
  }

  stop() { this.controller?.abort(); this.scope = undefined; }
  idle() { return this.task ?? Promise.resolve(); }
  check() {
    const now = this.now();
    const selection = this.selection();
    if (selection?.key !== this.scope) {
      this.stop();
      this.next = this.retry = this.failures = 0;
      this.scope = selection?.key;
    }
    if (!selection || this.task || now < this.retry) return;
    const revision = this.store.setting('importRevision');
    if (now < this.next && this.revision === revision) return;
    this.revision = revision;
    const controller = this.controller = new AbortController();
    const current = () => !controller.signal.aborted && this.store.db.isOpen && this.selection()?.key === selection.key;
    const previous = this.store.setting<Progress>(this.progress) ?? {};
    this.task = this.sync(selection, controller.signal, current).then(result => {
      if (!current()) return;
      this.failures = this.retry = 0;
      // A device with private projects will always have unacknowledged
      // histories. Check for policy changes less often while otherwise idle.
      this.next = this.now() + (result.blocked && !result.selected ? 300_000 : 60_000);
      if (result.uploaded || result.unchanged || result.blocked || previous.error || previous.uploading) {
        this.store.setting<Progress>(this.progress, {
          syncedAt: result.uploaded || result.unchanged ? this.now() : previous.syncedAt, blocked: result.blocked,
        });
      }
    }).catch(error => {
      if (!current()) return;
      this.next = 0;
      this.retry = this.now() + Math.min(300_000, 5_000 * 2 ** Math.min(6, this.failures++));
      this.store.setting<Progress>(this.progress, { syncedAt: previous.syncedAt,
        error: error instanceof LibraryError ? error.message : 'Could not sync with Cloud. Check your connection and sync token.' });
    }).catch(() => {
      // The status write can itself fail (busy/full library). Retry later.
      this.next = 0;
      this.retry = this.now() + 30_000;
    }).finally(() => { this.task = undefined; });
  }

  private async sync({ sources, semantic, id }: { sources: string[]; semantic: boolean; id: string },
    signal: AbortSignal, current: () => boolean) {
    const { store } = this;
    const token = readToken(store, id);
    const checkpoints = syncCheckpoints(store, this.space, id, semantic, current);
    return cloudSync(store, { dryRun: false, tools: false, sources, semantic, signal, checkpoints }, this.transport ?? cloudClient(token, signal));
  }
}

/** Manual sync verifies remote revisions too, then leaves the watcher the
 * same durable acknowledgements as a completed background pass. */
export function syncCheckpoints(store: SessionGraphStore, space: string, id: string, semantic: boolean,
  current: () => boolean, mode: 'background' | 'manual' | 'preview' = 'background'): NonNullable<Parameters<typeof cloudSync>[1]['checkpoints']> {
  const rows = mode === 'manual' ? [] : space ? store.db.prepare('SELECT session_id,stamp FROM workspace_checkpoints WHERE workspace=?').all(space)
    : store.db.prepare('SELECT session_id,stamp FROM cloud_checkpoints').all();
  const saved = new Map(rows.map(row => [row.session_id, row.stamp]));
  const vectors = semantic ? new Map(store.db.prepare('SELECT session_id,version FROM semantic_sessions WHERE model=? AND chunks>0')
    .all(MODEL_KEY).map(row => [row.session_id, row.version])) : undefined;
  const pending = new Map<string, string>();
  const progress = progressKey(space);
  return {
    current, foreground: mode !== 'background',
    pending: (session, revision) => {
      // Embeddings may finish later than their conversation.
      const indexed = vectors && vectors.get(session.id) === semanticVersion(session);
      const stamp = fingerprint([id, revision, session.directory, indexed ? MODEL_KEY : null]);
      if (saved.get(session.id) === stamp) return false;
      if (mode === 'preview') return true;
      if (!pending.size) store.setting(progress, { syncedAt: store.setting<Progress>(progress)?.syncedAt, uploading: true });
      pending.set(session.id, stamp);
      return true;
    },
    confirmed: ids => {
      const save = store.db.prepare(space
        ? 'INSERT OR REPLACE INTO workspace_checkpoints SELECT ?,id,? FROM sessions WHERE id=?'
        : 'INSERT OR REPLACE INTO cloud_checkpoints SELECT id,? FROM sessions WHERE id=?');
      store.db.exec('BEGIN IMMEDIATE');
      try {
        if (current()) for (const sessionID of ids) save.run(...(space ? [space] : []), pending.get(sessionID)!, sessionID);
        store.db.exec('COMMIT');
      } catch (error) { store.db.exec('ROLLBACK'); throw error; }
    },
  };
}
