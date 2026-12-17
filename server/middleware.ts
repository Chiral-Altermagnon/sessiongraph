import type { IncomingMessage, ServerResponse } from 'node:http';
import { adapters } from './adapters';
import { SessionGraphStore } from './store';
import { Importer } from './importer';
import { getLaunchConnection, prepareLaunch, launchTerminal } from './launch';
import { isHarness } from '../src/launch-links';
import { EventReadError } from './event-store';
import { normalizePreferences } from '@sessiongraph/core/preferences';
import { normalizeViewState } from '@sessiongraph/core/view-state';
import { PublishingClient, PublishingError } from './publishing';
import { publishingSettings } from '@sessiongraph/core/public-graph';
import { withSourcePaths } from './source-paths';
import { LibraryError } from './library-query';
import { MAX_SESSION_RECORDS } from './history-limits';
import { annotateGitCheckouts } from './git-checkouts';
import { storageFailure } from './local-errors';
import { LibraryService } from './library-service';
import { SemanticService } from './semantic/service';
import { HistoryIndexer } from './history-indexer';
import { BackgroundSync } from './background-sync';
import { backgroundStatus, configureCloud, deviceProjects } from './background-cloud';

let publishingClient: PublishingClient | undefined;

const generation = Symbol('sessiongraph-backend');
const runtime = globalThis as typeof globalThis & { sessionGraphRuntime?: { store: SessionGraphStore; importer: Importer; semantic?: SemanticService; history?: HistoryIndexer; service?: LibraryService; background?: BackgroundSync; generation?: symbol } };
export function library() {
  if (runtime.sessionGraphRuntime?.importer.status.running && runtime.sessionGraphRuntime.generation !== generation) {
    // HMR can fix an adapter while a long import is in progress. Keep the job
    // and connection, but replace the methods it calls for subsequent pages.
    for (const live of runtime.sessionGraphRuntime.importer.adapters) { const updated = adapters.find((adapter) => adapter.id === live.id); if (updated) Object.assign(live, withSourcePaths(updated, () => runtime.sessionGraphRuntime!.store.setting<Record<string, string>>('sourcePaths') || {})); }
  }
  if (runtime.sessionGraphRuntime && runtime.sessionGraphRuntime.generation !== generation && !runtime.sessionGraphRuntime.importer.status.running) { runtime.sessionGraphRuntime.background?.close(); runtime.sessionGraphRuntime.semantic?.close(); runtime.sessionGraphRuntime.history?.close(); runtime.sessionGraphRuntime.store.close(); runtime.sessionGraphRuntime = undefined; }
  if (!runtime.sessionGraphRuntime) { const store = new SessionGraphStore(); runtime.sessionGraphRuntime = { store, importer: new Importer(store, adapters), generation }; }
  // The app backend owns opt-in semantic indexing; it never runs during import itself.
  const current = runtime.sessionGraphRuntime;
  if (!current.semantic) { current.semantic = new SemanticService(current.store); current.semantic.start(); }
  // Older sessions gain derived facts and keyword index rows from saved history.
  if (!current.history) { current.history = new HistoryIndexer(current.store); current.history.start(); }
  current.service ??= new LibraryService(current.store, current.importer, { service: current.semantic });
  if (!current.background) { current.background = new BackgroundSync(current.importer); current.background.start(); }
  return current as Required<typeof current>;
}
async function body(req: IncomingMessage, max = 512_000): Promise<any> {
  let size = 0; const chunks: Buffer[] = [];
  for await (const chunk of req) { size += chunk.length; if (size > max) throw new LibraryError('REQUEST_TOO_LARGE', `Request exceeds ${Math.round(max / 1000)} KB.`, 2); chunks.push(chunk); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { throw new LibraryError('INVALID_ARGUMENT', 'Invalid request JSON.', 2); }
}

export async function sessionGraphMiddleware(req: IncomingMessage, res: ServerResponse, next: () => void) {
  const url = new URL(req.url || '/', 'http://localhost');
  if (!url.pathname.startsWith('/api/sessiongraph')) return next();
  res.setHeader('Content-Type', 'application/json'); res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Content-Type-Options', 'nosniff');
  const json = (status: number, value: unknown) => { if (!res.writableEnded) { res.statusCode = status; res.end(JSON.stringify(value)); } };
  if (req.headers['sec-fetch-site'] === 'cross-site') return json(403, { error: 'Cross-site requests are not allowed.' });
  if (req.headers.origin) {
    try { if (new URL(req.headers.origin).host !== req.headers.host) return json(403, { error: 'Origin mismatch.' }); }
    catch { return json(403, { error: 'Invalid origin.' }); }
  }
  if (req.method !== 'GET' && typeof req.headers['x-sessiongraph-action'] !== 'string') return json(403, { error: 'Use the SessionGraph application.' });
  try {
    const { store, importer, semantic, history, service, background } = library();
    if (url.pathname === '/api/sessiongraph/background/projects') {
      if (req.method !== 'POST' || req.headers['x-sessiongraph-action'] !== 'cloud') return json(403, { error: 'Use Cloud settings.' });
      const value = await body(req);
      const result = await deviceProjects(store, value);
      if (value.mode) { background.cancelUploads(value.workspace); void background.check(); }
      return json(200, result);
    }
    if (url.pathname === '/api/sessiongraph/background') {
      if (req.method === 'GET') return json(200, backgroundStatus(store, url.searchParams.get('workspace') ?? undefined));
      if (req.method !== 'POST') return json(405, { error: 'Method not allowed.' });
      const value = await body(req);
      const slug = value?.workspace;
      if (slug !== undefined && typeof slug !== 'string') return json(400, { error: 'Choose a workspace.' });
      if (value?.enabled === false && Object.keys(value).every(k => ['enabled', 'workspace'].includes(k))) {
        const status = await configureCloud(store, null, false, undefined, undefined, undefined, slug);
        background.cancelUploads(status.workspace);
        if (store.setting('managedWorker') && !status.workspaces.some(w => w.automatic)) {
          const { workerManager } = await import('./sync-worker');
          await workerManager(undefined)(store.path, 'disable');
          store.setting('managedWorker', false);
          store.setting('workerError', null);
        }
        return json(200, status);
      }
      if (value?.enabled !== true || value.confirmed !== true || typeof value.semantic !== 'boolean' ||
        !Array.isArray(value.sources) || JSON.stringify(value.sources) !== JSON.stringify(store.selected()) ||
        Object.keys(value).some(k => !['enabled', 'confirmed', 'semantic', 'sources', 'workspace'].includes(k)))
        return json(400, { error: 'Confirm the saved sources for automatic Cloud sync.' });
      const status = await configureCloud(store, value.sources, value.semantic, undefined, undefined, slug);
      background.cancelUploads(status.workspace);
      void background.check();
      return json(200, status);
    }
    if (url.pathname.startsWith('/api/sessiongraph/publishing')) {
      const publishing = publishingClient ??= new PublishingClient();
      const action = url.pathname.slice('/api/sessiongraph/publishing'.length);
      if (action === '/settings' && req.method === 'GET') return json(200, publishingSettings(store.setting('publishing')));
      if (action === '/status' && req.method === 'GET') return json(200, await publishing.status());
      if (action === '/login' && req.method === 'POST') return json(200, publishing.login());
      if (action === '/poll' && req.method === 'POST') return json(200, await publishing.poll());
      if (action === '/logout' && req.method === 'POST') return json(200, await publishing.logout());
      if (action === '/preview' && req.method === 'POST') { const value = await body(req); return json(200, publishing.prepare(store, value?.ids, value?.settings)); }
      if (action === '/publish' && req.method === 'POST') { const value = await body(req); return json(200, await publishing.publish(value?.id, value?.confirmed)); }
      if (action === '/unpublish' && req.method === 'POST') return json(200, await publishing.unpublish());
      return json(405, { error: 'Method not allowed.' });
    }
    if (url.pathname === '/api/sessiongraph/settings' && req.method === 'POST') {
      const value = await body(req);
      if (!value || typeof value !== 'object' || Array.isArray(value) || !['autoImport', 'preferences', 'viewState'].some((key) => value[key] !== undefined)) return json(400, { error: 'Choose valid settings.' });
      if (value.autoImport !== undefined && typeof value.autoImport !== 'boolean') return json(400, { error: 'Choose a valid auto-import setting.' });
      for (const key of ['preferences', 'viewState']) if (value[key] !== undefined && (!value[key] || typeof value[key] !== 'object' || Array.isArray(value[key]))) return json(400, { error: 'Choose valid view preferences.' });
      store.db.exec('BEGIN IMMEDIATE');
      try {
        if (value.autoImport !== undefined) store.setting('autoImport', value.autoImport);
        if (value.preferences !== undefined) store.setting('preferences', normalizePreferences(value.preferences));
        if (value.viewState !== undefined) store.setting('viewState', normalizeViewState(value.viewState));
        store.db.exec('COMMIT');
      } catch (error) { store.db.exec('ROLLBACK'); throw error; }
      if (value.autoImport === false) background.cancelUploads();
      if (value.autoImport !== undefined) void background.check();
      return json(200, { saved: true, autoImport: store.autoImportEnabled() });
    }
    if (url.pathname === '/api/sessiongraph/sources' && req.method === 'GET') {
      const result = await new LibraryService(store, importer).discoverSources();
      return json(200, { ...result, onboarding: !result.configured });
    }
    if (url.pathname === '/api/sessiongraph/sources/path') {
      if (req.method !== 'POST') return json(405, { error: 'Method not allowed.' });
      const value = await body(req);
      if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.source !== 'string' || value.path !== null && typeof value.path !== 'string') return json(400, { error: 'Choose a source and a history path, or Automatic.' });
      const service = new LibraryService(store, importer);
      service.setSourcePath(value.source, value.path);
      const result = await service.discoverSources([value.source]);
      return json(200, { saved: true, source: result.sources[0] });
    }
    if (url.pathname === '/api/sessiongraph/sources/purge') {
      if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return json(405, { error: 'Method not allowed.' }); }
      const value = await body(req);
      if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).some(key => !['sources', 'all', 'dryRun', 'confirmed'].includes(key))
        || value.sources !== undefined && (!Array.isArray(value.sources) || value.sources.some((source: unknown) => typeof source !== 'string'))
        || ['all', 'dryRun', 'confirmed'].some(key => value[key] !== undefined && typeof value[key] !== 'boolean')) return json(400, { error: 'Choose source IDs or all, and a dry run or confirmed purge.' });
      return json(200, new LibraryService(store, importer).purgeSources(value.sources || [], { all: value.all, dryRun: value.dryRun, confirmed: value.confirmed }));
    }
    if (url.pathname === '/api/sessiongraph/import') {
      if (req.method === 'GET') return json(200, importer.status);
      if (req.method === 'POST') {
        const value = await body(req);
        if (!value || typeof value !== 'object' || Array.isArray(value)) return json(400, { error: 'Invalid import request.' });
        if (value.sources !== undefined && (!Array.isArray(value.sources) || value.sources.some((s: unknown) => typeof s !== 'string'))) return json(400, { error: 'Choose valid sources.' });
        if (value.automatic !== undefined && (typeof value.automatic !== 'boolean' || value.sources !== undefined)) return json(400, { error: 'Automatic imports use saved sources.' });
        if (importer.status.running) return json(409, { code: 'IMPORT_RUNNING', error: 'An import is already running.' });
        return json(202, importer.start(value.sources, value.automatic));
      }
    }
    if (url.pathname === '/api/sessiongraph/search' && req.method === 'POST') {
      // A current-view scope lists every visible session ID.
      const value = await body(req, 8_000_000);
      if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.query !== 'string'
        || value.ids !== undefined && (!Array.isArray(value.ids) || value.ids.some((id: unknown) => typeof id !== 'string'))
        || value.limit !== undefined && (!Number.isInteger(value.limit) || value.limit < 1 || value.limit > 250)
        || value.mode !== undefined && !['hybrid', 'keyword'].includes(value.mode)) return json(400, { error: 'Invalid search request.' });
      return json(200, await service.searchView(value.query, { ids: value.ids, limit: value.limit, mode: value.mode }));
    }
    if (url.pathname === '/api/sessiongraph/search/status' && req.method === 'GET') { history.start(); return json(200, history.status()); }
    // Re-derives every session from saved history; imported history and semantic vectors are kept.
    if (url.pathname === '/api/sessiongraph/search/rebuild' && req.method === 'POST') { store.rebuildDerived(); history.start(); return json(202, history.status()); }
    if (url.pathname === '/api/sessiongraph/semantic') {
      if (req.method === 'GET') return json(200, semantic.status());
      if (req.method === 'POST') {
        const value = await body(req);
        if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !['enabled', 'paused'].includes(key)) || !Object.keys(value).length
          || Object.values(value).some((item) => typeof item !== 'boolean')) return json(400, { error: 'Choose enabled or paused.' });
        return json(200, semantic.configure(value));
      }
      if (req.method === 'DELETE') return json(200, await semantic.clear());
      return json(405, { error: 'Method not allowed.' });
    }
    if (url.pathname === '/api/sessiongraph/semantic/links' && req.method === 'GET') return json(200, { available: semantic.enabled, links: semantic.links() });
    if (url.pathname === '/api/sessiongraph/semantic/warm' && req.method === 'POST') { semantic.warm(); return json(202, { warming: semantic.ready() }); }
    if (url.pathname === '/api/sessiongraph/semantic/search' && req.method === 'GET') {
      const text = url.searchParams.get('q') || '';
      if (!text.trim() || text.length > 300) return json(400, { error: 'Search query must contain 1–300 characters.' });
      if (!semantic.ready()) return json(200, { available: false, hits: [] });
      return json(200, { available: true, hits: await semantic.search(text) });
    }
    if (url.pathname === '/api/sessiongraph' && req.method === 'GET') {
      const sources = adapters.map((a) => ({ id: a.id, name: a.name, description: a.description, capabilities: a.capabilities, selected: store.selected().includes(a.id), available: false, ...store.sourceInfo(a.id) }));
      const data = store.library(sources, importer.status.running);
      // First-run boot only needs the app-owned library. Do not probe saved
      // working directories before onboarding, even for CLI-populated stores.
      if (!data.onboarding) data.sessions = await annotateGitCheckouts(data.sessions);
      data.sessions = semantic.annotate(data.sessions);
      semantic.start();
      return json(200, data);
    }
    const match = /^\/api\/sessiongraph\/session\/([^/]+)(?:\/(content|timeline|commits|events|event-markers|similar|connection|prepare-launch|open-terminal))?$/.exec(url.pathname);
    if (match) {
      const id = decodeURIComponent(match[1]);
      const session = store.getSession(id);
      if (!session) return json(404, { error: 'Session not imported.' });
      if (['prepare-launch', 'open-terminal'].includes(match[2]) && req.method === 'POST') {
        const value = await body(req);
        if (!value || typeof value !== 'object' || Array.isArray(value)) return json(400, { error: 'Invalid launch request.' });
        const target = value.target ?? session.source ?? 'opencode';
        if (!isHarness(target)) return json(400, { error: 'Choose a supported destination app.' });
        const prepared = await prepareLaunch(store, session, target, value.directory);
        if (match[2] === 'open-terminal') await launchTerminal(session, prepared);
        return json(200, prepared);
      }
      if (req.method !== 'GET') return json(405, { error: 'Method not allowed.' });
      if (['prepare-launch', 'open-terminal'].includes(match[2])) return json(405, { error: 'Method not allowed.' });
      if (match[2] === 'timeline') return json(200, store.timeline(id));
      if (match[2] === 'commits') return json(200, store.commits(id, { cursor: url.searchParams.get('cursor') || undefined, limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined }));
      if (match[2] === 'event-markers') return json(200, store.eventMarkers(id));
      if (match[2] === 'similar') return json(200, { available: semantic.enabled, items: semantic.similar(id, new Set([session.parentID, session.forkID, ...(session.linkedSessionIDs || [])].filter((value): value is string => Boolean(value)))) });
      if (match[2] === 'events') return json(200, store.events(id, Object.fromEntries(['cursor', 'item', 'filter', 'revision'].flatMap((key) => url.searchParams.has(key) ? [[key, url.searchParams.get(key)!]] : []))));
      if (match[2] === 'connection') return json(200, await getLaunchConnection(session));
      const cursor = url.searchParams.get('cursor') || undefined;
      if (cursor && (!/^\d{1,9}$/.test(cursor) || Number(cursor) > MAX_SESSION_RECORDS)) return json(400, { error: 'Invalid cursor.' });
      return json(200, match[2] === 'content' ? store.content(id, cursor) : store.detail(id, cursor));
    }
    return json(404, { error: 'Not found.' });
  } catch (error) {
    if (error instanceof PublishingError) return json(error.status, { error: error.message });
    if (error instanceof EventReadError) return json(error.status, { error: error.message });
    const failure = storageFailure(error);
    if (failure) {
      const status = failure.code === 'LIBRARY_VERSION' || failure.code === 'STALE_CURSOR' || failure.code === 'IMPORT_BUSY' ? 409
        : failure.code === 'LIBRARY_BUSY' ? 503 : failure.code === 'DISK_FULL' ? 507 : failure.code === 'REQUEST_TOO_LARGE' ? 413
          : failure.code === 'NOT_FOUND' ? 404 : failure.exitCode === 2 ? 400 : 500;
      return json(status, { code: failure.code, error: failure.message });
    }
    console.error('[sessiongraph] Local operation failed:', error instanceof Error ? error.name : 'Unknown error');
    return json(500, { code: 'OPERATION_FAILED', error: 'Local operation failed.' });
  }
}
