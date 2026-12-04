import type { Project, Session } from '@sessiongraph/core/types';
import { basename, dirname, isAbsolute } from 'node:path';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import { annotateGitCheckouts } from './git-checkouts';
import { makeGraph, sessionEnd } from '@sessiongraph/core/layout';
import { SessionGraphStore } from './store';
import { Importer } from './importer';
import type { SessionAdapter } from './adapters/types';
import { sourcePathHint } from './source-paths';
import { filterSessions, fingerprint, invalid, LibraryError, localPath, nextCursor, page, pageLimit, pageOffset, relationshipOf, type PageOptions, type SessionFilters } from './library-query';
import type { SemanticHit } from '../src/search/types';
import { parseQuery, semanticEligible } from '../src/search/engine';
import { SemanticService, type SemanticOptions } from './semantic/service';
import { searchLibrary } from './search-index';
import { DERIVED_VERSION, SEARCH_TOOL_CHARACTERS } from './history-derive';
import { readCommits } from './commit-store';
import { MAX_SESSION_RECORDS } from './history-limits';
import { findPurgeHandoffs, removePurgeHandoffs } from './purge-handoffs';
import { findPassages, readSession, type ReadOptions } from './session-reader';

const utc = (ms: number) => ms > 0 && ms <= 8.64e15 ? new Date(ms).toISOString() : null;
/** The session fields an agent needs to pick a result; get_session has the rest. */
const summary = (s: Session, projects: Map<string, string>) => ({ id: s.id, title: s.title, source: s.source,
  project: projects.get(s.projectID) || basename(s.directory) || 'Unknown project', ...(s.directory ? { directory: s.directory } : {}), lastActivity: utc(sessionEnd(s)) });
/** Drops unknown (null or undefined) values. */
const known = <T extends Record<string, unknown>>(value: T) => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null && v !== undefined)) as Partial<T>;
const READ_HINT = 'Read a passage in context with read_session { id: session.id, around: passage.event }. Search inside one session with read_session { id, query }.';
export type SessionInclude = 'files' | 'commits' | 'relationships';

export class LibraryService {
  readonly importer: Importer;
  private semanticService?: SemanticService;
  /** `service` shares an app-owned semantic service instead of starting another model worker. */
  constructor(readonly store: SessionGraphStore, adapters: SessionAdapter[] | Importer, private semanticOptions: SemanticOptions & { service?: SemanticService } = {}) { this.importer = adapters instanceof Importer ? adapters : new Importer(store, adapters); }
  /** Reads saved vectors only. The app backend owns indexing. */
  get semantic() { return this.semanticService ??= this.semanticOptions.service ?? new SemanticService(this.store, this.semanticOptions); }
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
    const sessions = filters.raw ? library.raw ??= this.store.allSessions() : library.visible;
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
    return this.snapshot(() => ({ sessionID: id, ...this.relationshipPage(this.getSession(id), options) }));
  }
  private relationshipPage(session: Session, options: PageOptions) {
    const items = this.relationships(session);
    return page(items, fingerprint(['relationships', session.id, items]), options);
  }
  /** Recorded parents, children, forks and provider links, in both directions. */
  private relationships(session: Session) {
    const id = session.id, sessions = this.sessions({ raw: true }).sessions;
    const relation = (target: string, kind: string, direction: string) => ({ id: target, kind, direction, imported: sessions.some(s => s.id === target) });
    return [
      ...(session.parentID && session.parentID !== session.forkID ? [relation(session.parentID, 'child', 'parent')] : []),
      ...(session.forkID ? [relation(session.forkID, 'fork', 'parent')] : []),
      ...(session.linkedSessionIDs || []).map(target => relation(target, 'provider-link', 'outgoing')),
      ...sessions.flatMap(s => [
        ...(s.parentID === id && s.forkID !== id ? [relation(s.id, 'child', 'child')] : []),
        ...(s.forkID === id ? [relation(s.id, 'fork', 'child')] : []),
        ...(s.linkedSessionIDs?.includes(id) ? [relation(s.id, 'provider-link', 'incoming')] : []),
      ]),
    ];
  }
  async searchSessions(query: string, filters: SessionFilters = {}, options: PageOptions & { mode?: 'hybrid' | 'keyword' } = {}) {
    if (!query.trim() || query.length > 300) invalid('Search query must contain 1–300 characters.');
    const plan = parseQuery(query); if (plan.error) invalid(plan.error);
    if (options.mode !== undefined && !['hybrid', 'keyword'].includes(options.mode)) invalid('Search mode must be hybrid or keyword.');
    const vector = options.mode !== 'keyword' && semanticEligible(plan) ? await this.semantic.queryVector(plan.query) : undefined;
    return this.snapshot(() => this.rankedPage(query, filters, options, vector && this.semantic.ready() ? this.semantic.rankQuery(vector) : undefined));
  }
  private rankedPage(query: string, filters: SessionFilters, options: PageOptions, semantic?: SemanticHit[]) {
    const { sessions, projects } = this.sessions(filters);
    const key = this.key('search', sessions, [query, filters, projects, Boolean(semantic), this.store.setting<number>('keywordRevision') ?? 0]),
      offset = pageOffset(options.cursor, key), limit = pageLimit(options.limit);
    const result = searchLibrary(this.store.db, { query, sessions, projects, limit, offset, semantic }), byID = new Map(sessions.map(s => [s.id, s]));
    const status = this.store.derivedStatus();
    return { query, mode: semantic ? 'hybrid' : 'keyword', hits: result.hits.map(hit => ({ ...hit, session: byID.get(hit.id)! })), total: result.total,
      nextCursor: offset + limit < result.total ? nextCursor(key, offset + limit) : null,
      coverage: { sessions: sessions.length, indexed: status.indexed, pending: status.total - status.indexed, toolOutputCharacters: SEARCH_TOOL_CHARACTERS, limited: status.indexed < status.total },
      note: `Keyword search covers every saved prompt, reply and file path; tool output is indexed up to ${SEARCH_TOOL_CHARACTERS.toLocaleString('en')} characters per result.${status.indexed < status.total ? ` ${(status.total - status.indexed).toLocaleString('en')} sessions are still being indexed.` : ''}${semantic ? ' "Similar meaning" hits match saved prompts by meaning, not by keyword.' : this.semantic.enabled ? '' : ' Semantic search is off; enable it in SessionGraph Settings → Search for meaning-based results.'}` };
  }
  /** Derive every stale session from saved history, one transaction each. Sources are never read. */
  async indexHistory(options: { signal?: AbortSignal; progress?: (status: { indexed: number; total: number }) => void } = {}) {
    let reportedAt = -Infinity;
    while (true) {
      if (options.signal?.aborted) throw new LibraryError('INTERRUPTED', 'Indexing interrupted. Run the command again to resume.', 130);
      if (this.store.importActive()) throw new LibraryError('IMPORT_BUSY', 'An import is running. Retry when it finishes.');
      // Counts scan coverage, so progress is bounded independently of session size.
      if (options.progress && performance.now() - reportedAt >= 500) { options.progress(this.store.derivedStatus()); reportedAt = performance.now(); }
      if (!this.store.deriveStale()) break;
      await yieldToIO();
    }
    const status = this.store.derivedStatus();
    options.progress?.(status);
    return status;
  }
  attachmentStorage(store?: boolean) {
    if (store !== undefined && store !== this.store.storesAttachments()) {
      if (this.store.importActive()) throw new LibraryError('IMPORT_BUSY', 'An import is running. Change attachment storage when it finishes.');
      this.store.db.exec('BEGIN IMMEDIATE');
      try {
        this.store.setting('attachments', { store });
        // Re-read available source bytes on the next explicit/automatic import.
        this.store.db.exec('UPDATE sessions SET import_version=NULL');
        this.store.db.exec('COMMIT');
      } catch (error) { this.store.db.exec('ROLLBACK'); throw error; }
    }
    const usage = this.store.db.prepare('SELECT count(*) AS blobs, coalesce(sum(bytes),0) AS bytes FROM blobs').get()!;
    return { store: this.store.storesAttachments(), blobs: Number(usage.blobs), bytes: Number(usage.bytes) };
  }
  /** The app's search dialog: visible sessions, optionally limited to the current view. */
  async searchView(query: string, options: { ids?: string[]; limit?: number; mode?: 'hybrid' | 'keyword' } = {}) {
    if (query.length > 300) invalid('Search query must contain at most 300 characters.');
    const plan = parseQuery(query);
    const semantic = options.mode === 'hybrid' && semanticEligible(plan) && this.semantic.ready() ? await this.semantic.search(plan.query) : undefined;
    return this.snapshot(() => {
      const library = this.library(), scope = options.ids ? new Set(options.ids) : undefined;
      const sessions = scope ? library.visible.filter(s => scope.has(s.id)) : library.visible;
      const started = performance.now(), result = searchLibrary(this.store.db, { query, sessions, projects: library.projects, limit: options.limit ?? 80, semantic });
      return { ...result, elapsed: performance.now() - started, mode: semantic ? 'hybrid' : 'keyword', semanticAvailable: this.semantic.ready(), status: this.store.derivedStatus() };
    });
  }
  warm() { this.semantic.warm(); }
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
  /** Agent search: matching sessions with the passages that matched, recent sessions, or sessions similar to one. */
  async findSessions(query: string | undefined, filters: SessionFilters = {}, options: PageOptions & { like?: string; mode?: 'hybrid' | 'keyword' } = {}) {
    const limit = options.limit ?? 10, text = query?.trim();
    if (options.like !== undefined) {
      if (text) invalid('Use query or like, not both.');
      const similar = this.similarSessions(options.like, { ...options, limit });
      return this.snapshot(() => {
        const { visible, projects } = this.library(), names = new Map(projects.map(p => [p.id, p.name])), byID = new Map(visible.map(s => [s.id, s]));
        return { like: options.like, available: similar.available, total: similar.total, nextCursor: similar.nextCursor, note: similar.note,
          hits: similar.items.flatMap(hit => byID.has(hit.id) ? [{ session: summary(byID.get(hit.id)!, names), similarity: hit.score }] : []) };
      });
    }
    if (!text) {
      return this.snapshot(() => {
        const { sessions, projects } = this.sessions(filters), names = new Map(projects.map(p => [p.id, p.name]));
        const result = page(sessions, this.key('recent', sessions, [filters, projects]), { ...options, limit });
        return { total: result.total, nextCursor: result.nextCursor, order: 'latest-activity-first', hits: result.items.map(s => ({ session: summary(s, names) })) };
      });
    }
    if (text.length > 300) invalid('Search query must contain 1–300 characters.');
    const plan = parseQuery(text); if (plan.error) invalid(plan.error);
    if (options.mode !== undefined && !['hybrid', 'keyword'].includes(options.mode)) invalid('Search mode must be hybrid or keyword.');
    const hybrid = options.mode !== 'keyword' && semanticEligible(plan);
    const pageKey = (ready: boolean) => JSON.stringify([text, filters, options.mode, limit, options.cursor, ready]);
    // Check the cache inside a snapshot. If embedding is needed, release the snapshot
    // before awaiting the worker and read both ranking and passages in a fresh one.
    const first = this.snapshot(() => {
      const ready = hybrid && this.semantic.ready();
      const pages = this.agentPages(), cacheKey = pageKey(ready), saved = pages.get(cacheKey);
      if (saved) return structuredClone(saved);
      if (ready && this.sessions(filters).sessions.length) return undefined;
      return this.agentPage(text, filters, { ...options, limit }, ready ? [] : undefined, pages, cacheKey);
    });
    if (first) return first;
    const vector = await this.semantic.queryVector(plan.query);
    return this.snapshot(() => {
      const semantic = vector && this.semantic.ready() ? this.semantic.rankQuery(vector) : undefined;
      return this.agentPage(text, filters, { ...options, limit }, semantic, this.agentPages(), pageKey(Boolean(semantic)));
    });
  }
  private pageCache?: { generation: string; pages: Map<string, ReturnType<LibraryService['agentResult']>> };
  private agentPages() {
    const generation = this.generation();
    if (generation !== this.pageCache?.generation) this.pageCache = { generation, pages: new Map() };
    return this.pageCache.pages;
  }
  private agentPage(text: string, filters: SessionFilters, options: PageOptions, semantic: SemanticHit[] | undefined,
    pages: Map<string, ReturnType<LibraryService['agentResult']>>, cacheKey: string) {
    const result = this.agentResult(text, this.rankedPage(text, filters, options, semantic));
    if (pages.size >= 32) pages.delete(pages.keys().next().value!);
    pages.set(cacheKey, structuredClone(result));
    return result;
  }
  private agentResult(text: string, result: ReturnType<LibraryService['rankedPage']>) {
    const names = new Map(this.library().projects.map(p => [p.id, p.name]));
    const hits = result.hits.map(hit => {
      // Conversation first; tool output and file paths only when the conversation has no match.
      let passages = findPassages(this.store.db, hit.session, text, 'conversation', 3);
      if (!passages.length) passages = findPassages(this.store.db, hit.session, text, 'all', 3);
      return { session: summary(hit.session, names), match: hit.source, passages, ...(!passages.length && hit.excerpt ? { excerpt: hit.excerpt } : {}) };
    });
    return { query: text, mode: result.mode, total: result.total, nextCursor: result.nextCursor, hits,
      ...(result.coverage.limited ? { note: `${result.coverage.pending.toLocaleString('en')} sessions are still being indexed; results may be incomplete.` } : {}),
      next: hits.length ? READ_HINT : 'No matches. Try fewer or different words, or remove filters.' };
  }
  /** Agent reader: a session's saved events around one event, matching a query, or in order. */
  readSession(id: string, options: ReadOptions = {}) {
    return this.snapshot(() => readSession(this.store.db, this.getSession(id), options));
  }
  /** An agent's view of one session, with first pages of file changes, commits, or relationships when asked. */
  getSessionDetails(id: string, include: SessionInclude[] = [], options: PageOptions = {}) {
    if (options.cursor && include.length !== 1) invalid('cursor pages one include; pass the include it came from, alone.');
    return this.snapshot(() => {
      const session = this.getSession(id), db = this.store.db, names = new Map(this.library().projects.map(p => [p.id, p.name]));
      const usage = session.usage && session.usage.source !== 'unavailable'
        ? known({ tokens: session.usage.total, costUSD: session.usage.cost, partial: session.usage.partial || undefined }) : {};
      const changes = known({ additions: session.diff?.additions, deletions: session.diff?.deletions, files: session.diff?.files });
      const pullRequests = db.prepare('SELECT url FROM session_pull_requests WHERE session_id=? ORDER BY host, repository, number').all(id).map(row => String(row.url));
      const { lastActivity, ...about } = summary(session, names), parent = session.forkID ?? session.parentID;
      const history = session.coverage?.history ?? 'pending';
      return { ...about, created: utc(session.created), lastActivity, ...(session.model ? { model: session.model } : {}), ...(session.archived ? { archived: true } : {}),
        relationship: relationshipOf(session), origin: session.origin ?? 'unknown', ...(parent ? { parent } : {}),
        prompts: session.activity?.userMessages ?? null,
        ...(Object.keys(usage).length ? { usage } : {}), ...(Object.keys(changes).length ? { changes } : {}), ...(pullRequests.length ? { pullRequests } : {}),
        ...(history !== 'complete' ? { partial: true, note: session.coverage?.note || (history === 'pending' ? 'Waiting for import.' : 'Some saved history is missing.') } : {}),
        ...(include.includes('files') ? { files: this.fileChanges(session, options) } : {}),
        ...(include.includes('commits') ? { commits: this.commitList(session, options) } : {}),
        ...(include.includes('relationships') ? { relationships: this.relationshipPage(session, options) } : {}) };
    });
  }
  /** Files changed in a session, most changed first, each with its latest change event for read_session around. */
  private fileChanges(session: Session, options: PageOptions) {
    const db = this.store.db, coverage = db.prepare('SELECT revision, derived_version FROM timeline_coverage WHERE session_id=?').get(session.id);
    const rows = db.prepare(`SELECT f.path, f.source, f.steps, f.event_id, f.time FROM file_changes f LEFT JOIN timeline_items t ON t.session_id=f.session_id AND t.id=f.event_id
      WHERE f.session_id=? ORDER BY t.ordinal, f.time, f.event_id`).all(session.id);
    const files = new Map<string, { path: string; changes: number; evidence: string; event: string; at: string | null }>();
    for (const row of rows) {
      const path = String(row.path), previous = files.get(path);
      // Snapshots record the file itself; edit tools and change events only point at it.
      files.set(path, { path, changes: (previous?.changes ?? 0) + Number(row.steps), evidence: previous?.evidence === 'snapshot' ? 'snapshot' : String(row.source), event: String(row.event_id), at: utc(Number(row.time)) });
    }
    const items = [...files.values()].sort((a, b) => b.changes - a.changes || a.path.localeCompare(b.path));
    const pending = coverage?.derived_version !== DERIVED_VERSION;
    return { ...page(items, fingerprint(['files', session.id, coverage?.revision ?? null, pending]), options),
      ...(pending ? { partial: true, note: 'This session is still being indexed; file changes may be missing.' } : {}) };
  }
  private commitList(session: Session, options: PageOptions) {
    const log = readCommits(this.store.db, session, options);
    return { items: log.items.map(c => ({ sha: c.sha, operation: c.operation, repository: c.repositoryPath, at: utc(c.occurredAt ?? 0), event: c.evidenceEventID })),
      total: log.total, nextCursor: log.nextCursor, ...(log.coverage.state !== 'indexed' ? { partial: true, note: log.coverage.note } : {}) };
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
