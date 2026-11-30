import type { Project, Session } from '@sessiongraph/core/types';
import { basename, dirname, isAbsolute } from 'node:path';
import { annotateGitCheckouts } from './git-checkouts';
import { makeGraph, sessionEnd } from '@sessiongraph/core/layout';
import { SessionGraphStore } from './store';
import { Importer } from './importer';
import type { SessionAdapter } from './adapters/types';
import { sourcePathHint } from './source-paths';
import { filterSessions, fingerprint, invalid, LibraryError, localPath, nextCursor, page, pageLimit, pageOffset, relationshipOf, type PageOptions, type SessionFilters } from './library-query';
import { SessionSearchIndex, parseQuery, semanticEligible } from '../src/search/engine';
import { SemanticService, type SemanticOptions } from './semantic/service';
import { MAX_CHARACTERS, SESSION_CHARACTERS, contentVersion, validRecord, type CachedContent } from '../src/search/persistence';
import { sampleContent } from '../src/search/sampling';
import { MAX_SESSION_RECORDS } from './history-limits';
import { findPurgeHandoffs, removePurgeHandoffs } from './purge-handoffs';

const utc = (ms: number) => ms > 0 && ms <= 8.64e15 ? new Date(ms).toISOString() : null;

export class LibraryService {
  /** One keyword index per filter set, kept across library changes and refreshed per session. */
  private searchCache?: { filters: 'raw' | 'visible'; generation: string; index: SessionSearchIndex; states: Map<string, { version: string; characters: number; complete: boolean }> };
  readonly importer: Importer;
  private semanticService?: SemanticService;
  constructor(readonly store: SessionGraphStore, adapters: SessionAdapter[] | Importer, private semanticOptions: SemanticOptions = {}) { this.importer = adapters instanceof Importer ? adapters : new Importer(store, adapters); }
  /** Reads saved vectors only. The app backend owns indexing. */
  get semantic() { return this.semanticService ??= new SemanticService(this.store, this.semanticOptions); }
  close() { this.semanticService?.close(); this.store.close(); }
  private validateSources(ids: string[]) {
    for (const id of ids) if (!this.importer.adapters.some(a => a.id === id)) invalid(`Unknown source "${id}". Run sessiongraph sources list.`);
  }
  private snapshot<T>(read: () => T) {
    this.store.db.exec('BEGIN');
    try { const result = read(); this.store.db.exec('COMMIT'); return result; }
    catch (error) { this.store.db.exec('ROLLBACK'); throw error; }
  }
  private libraryCache?: { generation: string; visible: Session[]; raw?: Session[]; projects: Project[] };
  /** Changes whenever this or another connection commits to the library. */
  private generation() { return fingerprint([this.store.db.prepare('PRAGMA data_version').get(), this.store.db.prepare('SELECT total_changes() AS n').get()]); }
  /** Parsed session metadata, reused until the library changes; parsing thousands of sessions per query is slow. */
  private library() {
    const generation = this.generation();
    if (this.libraryCache?.generation !== generation) { const library = this.store.library([], false); this.libraryCache = { generation, visible: library.sessions, projects: library.projects }; }
    return this.libraryCache;
  }
  private sessions(filters: SessionFilters) {
    this.validateSources(filters.sources || []);
    const library = this.library();
    const sessions = filters.raw ? library.raw ??= this.store.db.prepare('SELECT metadata FROM sessions').all().map(row => JSON.parse(String(row.metadata)) as Session) : library.visible;
    let matched = filterSessions(sessions, filters);
    if (filters.dateField === 'message') {
      const exists = this.store.db.prepare('SELECT 1 FROM messages WHERE session_id=? AND is_user IN (0,1) AND time BETWEEN ? AND ? LIMIT 1');
      matched = matched.filter(s => exists.get(s.id, filters.since ?? 0, filters.until ?? Number.MAX_SAFE_INTEGER));
    }
    return { sessions: matched, projects: library.projects };
  }
  private key(kind: string, sessions: Session[], filters: unknown) { return fingerprint([this.store.setting('libraryID'), kind, filters, sessions]); }
  async discoverSources(ids?: string[]) {
    const paths = this.store.setting<Record<string, string>>('sourcePaths') || {};
    return { sources: (await this.importer.sources(ids)).map(source => ({ ...source, path: paths[source.id] || null, pathSupported: true, pathHint: sourcePathHint(source.id) })),
      configured: this.store.setting('selected') !== undefined, autoImport: this.store.autoImportEnabled() };
  }
  /** Editing a location neither selects a source nor imports its conversations. */
  setSourcePath(id: string, path: string | null) {
    this.validateSources([id]);
    if (path !== null && (typeof path !== 'string' || !path.trim() || path.includes('\0') || !isAbsolute(path) && path !== '~' && !path.startsWith('~/'))) invalid('Enter an absolute history path, or choose Automatic.');
    return this.configure(() => {
      const paths = this.store.setting<Record<string, string>>('sourcePaths') || {};
      if (path === null) delete paths[id];
      else paths[id] = localPath(path);
      this.store.setting('sourcePaths', paths);
    });
  }
  private configure(change: () => void) {
    if (this.importer.status.running || !this.store.acquireImport()) throw new LibraryError('IMPORT_BUSY', 'Another import is running. Try again when it finishes.');
    try {
      this.store.db.exec('BEGIN IMMEDIATE');
      try { change(); this.store.db.exec('COMMIT'); }
      catch (error) { this.store.db.exec('ROLLBACK'); throw error; }
    } finally { this.store.releaseImport(); }
    return { selected: this.store.selected(), paths: this.store.setting('sourcePaths') || {}, autoImport: this.store.autoImportEnabled(), historyRetained: true };
  }
  async setupSources(ids: string[], options: { detected?: boolean; path?: string; defaultPath?: boolean; autoImport?: boolean } = {}) {
    this.validateSources(ids);
    if (options.detected && ids.length) invalid('Choose source IDs or --detected, not both.');
    if (options.path !== undefined && options.defaultPath) invalid('Choose --path or --default-path, not both.');
    if (options.path !== undefined || options.defaultPath) {
      if (ids.length !== 1) invalid('A path override requires exactly one filesystem source.');
      if (options.path !== undefined && (!options.path.trim() || options.path.includes('\0'))) invalid('Choose a nonempty local source directory.');
    }
    if (options.detected) ids = (await this.discoverSources()).sources.filter(s => s.available).map(s => s.id);
    if (!ids.length && options.autoImport === undefined) invalid('Choose source IDs or --detected. No sources were selected.');
    return this.configure(() => {
      this.store.setting('selected', [...new Set([...this.store.selected(), ...ids])]);
      const paths = this.store.setting<Record<string, string>>('sourcePaths') || {};
      if (options.path !== undefined) paths[ids[0]] = localPath(options.path);
      if (options.defaultPath) delete paths[ids[0]];
      this.store.setting('sourcePaths', paths);
      if (options.autoImport !== undefined) this.store.setting('autoImport', options.autoImport);
    });
  }
  removeSources(ids: string[], all = false) {
    this.validateSources(ids);
    if (all === !!ids.length) invalid('Choose source IDs or --all.');
    return this.configure(() => {
      const removed = all ? this.importer.adapters.map(a => a.id) : ids;
      this.store.setting('selected', this.store.selected().filter(id => !removed.includes(id)));
      const paths = this.store.setting<Record<string, string>>('sourcePaths') || {};
      for (const id of removed) delete paths[id];
      this.store.setting('sourcePaths', paths);
    });
  }
  purgeSources(ids: string[], options: { all?: boolean; dryRun?: boolean; confirmed?: boolean } = {}) {
    if (!!options.all === !!ids.length) invalid('Choose source IDs or --all.');
    if (options.dryRun && options.confirmed) invalid('Choose a dry run or a confirmed purge, not both.');
    if (!options.dryRun && options.confirmed !== true) invalid('Purging saved history requires confirmation. Use --dry-run to preview, or --yes to delete.');
    if (this.importer.status.running || !this.store.acquireImport()) throw new LibraryError('IMPORT_BUSY', 'Another import is running. Try again when it finishes.');
    try {
      this.store.db.exec('BEGIN IMMEDIATE');
      let result: { sources: string[]; deleted: ReturnType<SessionGraphStore['purgeSources']>; handoffs: ReturnType<typeof findPurgeHandoffs> };
      try {
        // The write transaction also serializes final handoff renames, so a
        // concurrent launch cannot recreate a file after this scan and deletion.
        const handoffs = this.store.path === ':memory:' ? { paths: [], sources: [], warnings: [] } : findPurgeHandoffs(dirname(this.store.path), ids, options.all);
        const known = [...new Set([...this.importer.adapters.map(adapter => adapter.id), ...this.store.savedSources(), ...handoffs.sources])];
        for (const id of ids) if (!known.includes(id)) invalid(`Unknown source "${id}". Run sessiongraph sources list.`);
        const sources = [...new Set(options.all ? known : ids)];
        result = { sources, handoffs, deleted: this.store.purgeSources(sources, options.dryRun === true) };
        this.store.db.exec('COMMIT');
      } catch (error) { this.store.db.exec('ROLLBACK'); throw error; }
      const cleanup = options.dryRun ? { removed: result.handoffs.paths.length, warnings: [] } : removePurgeHandoffs(result.handoffs.paths);
      if (!options.dryRun) this.searchCache = undefined;
      return { dryRun: options.dryRun === true, sources: result.sources, deleted: { ...result.deleted, handoffFiles: cleanup.removed },
        warnings: [...result.handoffs.warnings, ...cleanup.warnings] };
    } finally { this.store.releaseImport(); }
  }
  async importSessions(ids?: string[]) {
    const selected = this.store.selected(), sources = ids?.length ? ids : selected;
    this.validateSources(sources);
    if (!sources.length) invalid('No import sources configured. Run sessiongraph sources setup <source...> first.');
    if (sources.some(id => !selected.includes(id))) invalid('Set up each source before syncing it: sessiongraph sources setup <source...>.');
    this.importer.sync(sources);
    await this.importer.settled();
    return { ...this.importer.status, sources, selected: this.store.selected() };
  }
  listSessions(filters: SessionFilters = {}, options: PageOptions = {}) {
    return this.snapshot(() => {
      const { sessions } = this.sessions(filters);
      return { ...page(sessions, this.key('sessions', sessions, filters), options), filters, order: 'latest-message-first' };
    });
  }
  listSessionSummaries(filters: SessionFilters, options: PageOptions) {
    return this.snapshot(() => {
      const { sessions, projects } = this.sessions(filters);
      const names = new Map(projects.map(p => [p.id, p.name]));
      const result = page(sessions, this.key('session-summaries', sessions, [filters, projects]), options);
      return { ...result, items: result.items.map(s => ({ id: s.id, title: s.title, source: s.source, projectID: s.projectID,
        projectLabel: names.get(s.projectID) || basename(s.directory) || 'Unknown project', created: utc(s.created), lastActivity: utc(sessionEnd(s)),
        relationship: relationshipOf(s), origin: s.origin ?? 'unknown' })), filters, order: 'latest-message-first' };
    });
  }
  getSession(id: string) {
    const session = this.store.getSession(id);
    if (!session) throw new LibraryError('NOT_FOUND', 'Session not imported. Use the full ID from sessiongraph sessions.', 1);
    return session;
  }
  getMessages(id: string, options: PageOptions = {}) { this.getSession(id); return this.store.messages(id, options); }
  getTimeline(id: string) { this.getSession(id); return this.store.timeline(id); }
  getCommits(id: string, options: PageOptions = {}) { this.getSession(id); return this.store.commits(id, options); }
  getEvents(id: string, options: Parameters<SessionGraphStore['events']>[1] = {}) { this.getSession(id); return this.store.events(id, options); }
  getFileChanges(id: string, cursor?: string) {
    this.getSession(id);
    if (cursor && (!/^\d{1,9}$/.test(cursor) || Number(cursor) > MAX_SESSION_RECORDS)) invalid('Invalid file cursor. Use nextCursor from the previous page.');
    return this.store.detail(id, cursor);
  }
  getRelationships(id: string, options: PageOptions = {}) {
    return this.snapshot(() => {
      const session = this.getSession(id), sessions = this.sessions({ raw: true }).sessions;
      const relation = (target: string, kind: string, direction: string) => ({ id: target, kind, direction, imported: sessions.some(s => s.id === target) });
      const items = [
        ...(session.parentID && session.parentID !== session.forkID ? [relation(session.parentID, 'child', 'parent')] : []),
        ...(session.forkID ? [relation(session.forkID, 'fork', 'parent')] : []),
        ...(session.linkedSessionIDs || []).map(target => relation(target, 'provider-link', 'outgoing')),
        ...sessions.flatMap(s => [
          ...(s.parentID === id && s.forkID !== id ? [relation(s.id, 'child', 'child')] : []),
          ...(s.forkID === id ? [relation(s.id, 'fork', 'child')] : []),
          ...(s.linkedSessionIDs?.includes(id) ? [relation(s.id, 'provider-link', 'incoming')] : []),
        ]),
      ];
      return { sessionID: id, ...page(items, fingerprint(['relationships', id, items]), options) };
    });
  }
  async searchSessions(query: string, filters: SessionFilters = {}, options: PageOptions & { mode?: 'hybrid' | 'keyword' } = {}) {
    if (!query.trim() || query.length > 300) invalid('Search query must contain 1–300 characters.');
    const plan = parseQuery(query); if (plan.error) invalid(plan.error);
    if (options.mode !== undefined && !['hybrid', 'keyword'].includes(options.mode)) invalid('Search mode must be hybrid or keyword.');
    // Embed the query before opening the read snapshot; inference runs in a worker.
    const semantic = options.mode !== 'keyword' && semanticEligible(plan) && this.semantic.ready() ? await this.semantic.search(plan.query) : undefined;
    return this.snapshot(() => {
      const { sessions, projects } = this.sessions(filters);
      // One index covers the library; filters narrow it per query, so a warmed index serves every filter set.
      const index = this.searchIndex(filters.raw === true);
      index.setScope(sessions.map(s => s.id));
      const states = sessions.map(s => this.searchCache!.states.get(s.id));
      const complete = states.filter(state => state?.complete).length, characters = states.reduce((sum, state) => sum + (state?.characters ?? 0), 0);
      const key = this.key('search', sessions, [query, filters, projects, Boolean(semantic)]), offset = pageOffset(options.cursor, key), limit = pageLimit(options.limit);
      const result = index.search(query, true, limit, offset, semantic), byID = new Map(sessions.map(s => [s.id, s]));
      return { query, mode: semantic ? 'hybrid' : 'keyword', hits: result.hits.map(hit => ({ ...hit, session: byID.get(hit.id)! })), total: result.total,
        nextCursor: offset + limit < result.total ? nextCursor(key, offset + limit) : null,
        coverage: { sessions: sessions.length, complete, partial: sessions.length - complete, characters, limited: complete < sessions.length },
        note: `Search samples saved content. Narrow filters for more coverage; use messages/events for details.${semantic ? ' "Similar meaning" hits match saved prompts by meaning, not by keyword.' : this.semantic.enabled ? '' : ' Semantic search is off; enable it in SessionGraph Settings → Search for meaning-based results.'}` };
    });
  }
  /**
   * Builds the keyword index cheaply: sessions start from the app's saved search checkpoints
   * (already sampled text), and later library changes re-index only sessions whose content
   * changed. Raw messages are read only for sessions without a usable checkpoint. Read-only.
   */
  private searchIndex(raw: boolean) {
    const { sessions, projects } = this.sessions({ raw });
    const filterKey = raw ? 'raw' : 'visible';
    const generation = this.generation();
    if (this.searchCache?.filters !== filterKey) this.searchCache = { filters: filterKey, generation: '', index: new SessionSearchIndex(), states: new Map() };
    const cache = this.searchCache;
    if (cache.generation === generation) return cache.index;
    // Keeps transcript content for unchanged sessions; changed ones start empty.
    cache.index.setData(sessions, projects);
    const changed = sessions.filter(session => cache.states.get(session.id)?.version !== contentVersion(session));
    const checkpoints = new Map<string, CachedContent>();
    if (changed.length) {
      const read = this.store.db.prepare('SELECT data FROM search_cache WHERE id=?');
      for (const session of changed) {
        const row = read.get(session.id);
        if (!row) continue;
        try { const record = JSON.parse(String(row.data)) as CachedContent; if (validRecord(record, session)) checkpoints.set(session.id, record); } catch { /* Rebuild from messages. */ }
      }
    }
    const quota = Math.min(SESSION_CHARACTERS, Math.floor(MAX_CHARACTERS / Math.max(1, sessions.length)));
    for (const session of changed) {
      const record = checkpoints.get(session.id);
      let cursor = record && !record.complete && !record.capped ? record.cursor : undefined, used = record?.characters ?? 0;
      let partial = session.coverage?.history !== 'complete' || Boolean(record?.partial), done = Boolean(record?.complete), pages = record?.pages ?? 0;
      if (record) cache.index.addContent(session.id, record.fragments);
      // Continue where the checkpoint stopped, or read from the newest messages.
      while ((!record || cursor) && pages < 8 && used < quota) {
        const content = this.store.content(session.id, cursor), sampled = sampleContent(content, quota - used);
        cache.index.addContent(session.id, sampled.fragments); used += sampled.characters; partial ||= sampled.partial; pages++;
        if (!content.nextCursor) { done = true; break; }
        cursor = content.nextCursor;
      }
      cache.states.set(session.id, { version: contentVersion(session), characters: used, complete: done && !partial });
    }
    const visible = new Set(sessions.map(session => session.id));
    for (const id of cache.states.keys()) if (!visible.has(id)) cache.states.delete(id);
    cache.generation = generation;
    return cache.index;
  }
  /**
   * Prepare a long-lived server for its first query: the semantic model loads in its worker
   * thread while the library-wide keyword index builds from saved checkpoints.
   */
  warm() {
    this.semantic.warm();
    const index = this.snapshot(() => this.searchIndex(false));
    // The first query through each search path pays one-time compilation; pay it here instead.
    for (const query of ['session', 'payment links enrollment', 'colegiaturas inscripción semestre', '"exact phrase" in:messages']) index.search(query, false, 20);
  }
  /** Sessions whose saved prompts are similar in meaning. Recorded relationships are listed separately. */
  similarSessions(id: string, options: PageOptions = {}) {
    return this.snapshot(() => {
      const session = this.getSession(id), sessions = this.sessions({}).sessions, byID = new Map(sessions.map(s => [s.id, s]));
      const related = new Set([session.parentID, session.forkID, ...(session.linkedSessionIDs || []), ...sessions.filter(s => s.parentID === id || s.forkID === id).map(s => s.id)].filter((value): value is string => Boolean(value)));
      const items = this.semantic.similar(id, related, 50).flatMap(hit => {
        const s = byID.get(hit.id);
        return s ? [{ id: s.id, score: Math.round(hit.score * 1000) / 1000, title: s.title, source: s.source, directory: s.directory, lastActivity: utc(sessionEnd(s)) }] : [];
      });
      return { sessionID: id, available: this.semantic.enabled, ...page(items, fingerprint(['similar', id, items]), options),
        note: this.semantic.enabled ? 'Similarity of saved prompts. Not a recorded parent, child, fork, or provider link.' : 'Semantic search is off. Enable it in SessionGraph Settings → Search.' };
    });
  }
  semanticStatus() { return this.semantic.status(); }
  getStats(filters: SessionFilters = {}, groupBy = 'source', options: PageOptions = {}) {
    return this.snapshot(() => this.summarize(this.sessions(filters), filters, groupBy, options));
  }
  async getRepositoryStats(filters: SessionFilters, options: PageOptions) {
    const data = this.snapshot(() => this.sessions(filters));
    // No transaction open while inspecting local Git metadata.
    return this.summarize({ ...data, sessions: await annotateGitCheckouts(data.sessions) }, filters, 'repository', options);
  }
  private summarize(data: { sessions: Session[]; projects: Project[] }, filters: SessionFilters, groupBy: string, options: PageOptions) {
      if (!['source', 'model', 'project', 'directory', 'relationship', 'origin', 'repository'].includes(groupBy)) invalid('Unknown stats grouping.');
      const { sessions, projects } = data, grouped = new Map<string, Session[]>();
      const names = new Map(projects.map(p => [p.id, p.name]));
      const usage = (values: (number | null | undefined)[]) => {
        const known = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
        return { knownTotal: known.length || !values.length ? known.reduce((a, b) => a + b, 0) : null, knownSessions: known.length, unknownSessions: values.length - known.length };
      };
      const summary = (values: Session[]) => ({ sessions: values.length, tokens: usage(values.map(s => s.tokens)), cost: usage(values.map(s => s.cost)), userMessages: usage(values.map(s => s.activity?.userMessages)),
        coverage: { complete: values.filter(s => s.coverage?.history === 'complete').length, partial: values.filter(s => s.coverage?.history === 'partial').length, pending: values.filter(s => !s.coverage || s.coverage.history === 'pending').length },
        firstCreated: values.some(s => s.created > 0) ? values.reduce((min, s) => s.created > 0 ? Math.min(min, s.created) : min, Infinity) : null,
        lastActivity: values.some(s => sessionEnd(s) > 0) ? values.reduce((max, s) => Math.max(max, sessionEnd(s)), 0) : null });
      for (const s of sessions) {
        const key = (groupBy === 'project' ? s.projectID : groupBy === 'repository' ? s.checkout?.repository :
          groupBy === 'relationship' ? relationshipOf(s) : s[groupBy as 'source' | 'model' | 'directory' | 'origin']) || 'unknown';
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key)!.push(s);
      }
      const groups = [...grouped].sort(([a], [b]) => a.localeCompare(b)).map(([key, values]) => ({ key,
        label: groupBy === 'project' ? names.get(key) || basename(values[0].directory) || 'Unknown project' :
          groupBy === 'repository' ? values[0].checkout?.repositoryLabel || 'Unverified repository' : key,
        ...(groupBy === 'repository' ? { worktrees: [...new Set(values.flatMap(s => s.checkout?.worktree || []))].sort() } : {}),
        ...(groupBy === 'relationship' ? { origins: values.reduce((counts, s) => {
          counts[s.origin ?? 'unknown']++; return counts;
        }, { human: 0, automated: 0, unknown: 0 }) } : {}),
        ...summary(values) }));
      return { totals: summary(sessions), groupBy, groups: page(groups, this.key('stats', sessions, [filters, groupBy, groups]), options), filters,
        ...(filters.origin || groupBy === 'origin' || groupBy === 'relationship' ? {
          interpretation: 'Origin identifies launcher type, not a specific person. Report unknown origins separately. If any are unknown, the actual number personally started is undetermined; zero confirmed human launches is not a personal count of zero.',
        } : {}),
        note: 'Totals use matched sessions’ lifetime usage. Unknown usage is reported separately. userMessages also counts lifetime messages.' };
  }
  getGraph(filters: SessionFilters = {}) {
    return this.snapshot(() => {
      const { sessions, projects } = this.sessions(filters);
      if (sessions.length > 5000) invalid('Graph output is limited to 5,000 sessions. Narrow --source, --directory, or --since.');
      return { graph: makeGraph(sessions, projects), filters };
    });
  }
  async diagnose() {
    const sources = await this.discoverSources(), checks: { name: string; ok: boolean; message: string }[] = [];
    const integrity = this.store.db.prepare('PRAGMA quick_check').all();
    checks.push({ name: 'database', ok: integrity.every(row => row.quick_check === 'ok'), message: integrity.map(row => String(row.quick_check)).join('; ') });
    for (const source of sources.sources.filter(s => s.selected)) checks.push({ name: source.id, ok: source.available && !source.error, message: source.error || (source.available ? 'Available' : 'History unavailable. Check the source path and permissions.') });
    const lock = this.store.db.prepare('SELECT pid,heartbeat FROM import_lock WHERE id=1').get();
    return { ok: checks.every(c => c.ok), database: this.store.path, node: process.versions.node, configured: sources.configured, selected: this.store.selected(), autoImport: sources.autoImport,
      importLock: lock ? { pid: Number(lock.pid), heartbeat: Number(lock.heartbeat) } : null, checks,
      next: !this.store.selected().length ? 'Run sessiongraph sources setup <source...>, then sessiongraph sync.' : checks.some(c => c.name !== 'database' && !c.ok) ? 'Run sessiongraph sync to retry.' : '' };
  }
}
