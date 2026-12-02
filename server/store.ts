import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { SessionGraphData, Session, SessionDetail, SessionPullRequest, SessionTimeline, SourceStatus } from '@sessiongraph/core/types';
import type { ContentPage } from '../src/search/types';
import { MAX_CHARACTERS, validRecord, type CachedContent } from '../src/search/persistence';
import type { Candidate, ImportedMessage } from './adapters/types';
import { databasePath } from './config';
import { activitySQL, isUserMessage, messageTime } from './activity';
import { EVENT_SCHEMA, MESSAGE_TIME_INDEX, writeEvents, readEvents, readEventMarkers } from './event-store';
import { normalizePreferences, type Preferences } from '@sessiongraph/core/preferences';
import { normalizeViewState } from '@sessiongraph/core/view-state';
import { visibleSessions } from '../src/session-links';
import { fingerprint, pageLimit, pageOffset, nextCursor, LibraryError, type PageOptions } from './library-query';
import { storageFailure } from './local-errors';
import { COMMIT_SCHEMA, writeCommits, readCommits, pendingCommits } from './commit-store';
import { COMMIT_EXTRACTOR_VERSION } from './commit-extraction';
import { IMPORT_METADATA_VERSION, mergeUsage, summarizeUsage, tokenCount } from './usage';
import { iterate } from './sqlite';
import { promptsFrom, vectorsMatch } from './semantic/text';

/** Bump when normalized events or other history-derived rows change shape. */
const HISTORY_REVISION_VERSION = 1;

/** Derived, opt-in embedding data. Older app versions ignore these tables; deleting them keeps history. */
const SEMANTIC_SCHEMA = `
  CREATE TABLE IF NOT EXISTS semantic_sessions (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    version TEXT NOT NULL, model TEXT NOT NULL, chunks INTEGER NOT NULL, prompts INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS semantic_chunks (session_id TEXT NOT NULL REFERENCES semantic_sessions(session_id) ON DELETE CASCADE,
    chunk INTEGER NOT NULL, text TEXT NOT NULL, vector BLOB NOT NULL, PRIMARY KEY(session_id, chunk));
  CREATE TABLE IF NOT EXISTS semantic_topics (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    topic INTEGER NOT NULL, label TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS semantic_links (a TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    b TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, score REAL NOT NULL, PRIMARY KEY(a, b));`;

/** SessionGraph owns this database. No adapter opens or modifies a harness database. */
export class SessionGraphStore {
  private owner = randomUUID();
  readonly db: DatabaseSync;
  constructor(readonly path = databasePath()) {
    let db: DatabaseSync | undefined;
    try {
      if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      this.db = db = new DatabaseSync(path);
      this.db.exec('PRAGMA busy_timeout=5000;');
      const version = Number(this.db.prepare('PRAGMA user_version').get()!.user_version);
      if (version > 10) throw new LibraryError('LIBRARY_VERSION', 'This library requires a newer version of SessionGraph.');
      if (path !== ':memory:') chmodSync(path, 0o600);
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
      this.initialize(version);
    } catch (error) {
      try { db?.close(); } catch { /* Preserve the opening error. */ }
      throw storageFailure(error, true) ?? error;
    }
  }
  private initialize(version: number) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, last_import INTEGER, error TEXT);
      CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, source TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, native_id TEXT NOT NULL,
        metadata TEXT NOT NULL, imported_revision TEXT, locator TEXT NOT NULL, UNIQUE(source, native_id));
      CREATE INDEX IF NOT EXISTS sessions_source ON sessions(source);
      CREATE TABLE IF NOT EXISTS messages (session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        id TEXT NOT NULL, ordinal INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(session_id, id));
      CREATE INDEX IF NOT EXISTS messages_order ON messages(session_id, ordinal);
      CREATE TABLE IF NOT EXISTS search_cache (id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, data TEXT NOT NULL, characters INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS import_lock (id INTEGER PRIMARY KEY, owner TEXT NOT NULL, pid INTEGER NOT NULL, heartbeat INTEGER NOT NULL);
      ${SEMANTIC_SCHEMA}
    `);
    if (!this.db.prepare('PRAGMA table_info(search_cache)').all().some((column) => column.name === 'characters')) {
      this.db.exec("ALTER TABLE search_cache ADD COLUMN characters INTEGER NOT NULL DEFAULT 0; UPDATE search_cache SET characters=json_extract(data, '$.characters');");
    }
    if (version < 3) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        // Backfill from SessionGraph's saved snapshot, without rereading sources.
        if (!this.db.prepare('PRAGMA table_info(messages)').all().some((column) => column.name === 'time')) {
          this.db.exec(`ALTER TABLE messages ADD COLUMN time REAL;
            ALTER TABLE messages ADD COLUMN is_user INTEGER NOT NULL DEFAULT 0;
            UPDATE messages SET time=CASE WHEN json_type(data, '$.time') IN ('integer','real') AND json_extract(data, '$.time') > 0 AND json_extract(data, '$.time') <= 8640000000000000 THEN json_extract(data, '$.time') END,
              is_user=CASE WHEN json_extract(data, '$.role')='user' AND EXISTS (SELECT 1 FROM json_each(data, '$.fragments') WHERE json_extract(value, '$.kind')='You' AND trim(json_extract(value, '$.text'))<>'') THEN 1 ELSE 0 END;`);
        }
        const summarize = this.db.prepare(activitySQL);
        const update = this.db.prepare("UPDATE sessions SET metadata=json_set(metadata, '$.activity', json(?)) WHERE id=?");
        for (const { id } of this.db.prepare('SELECT id FROM sessions').all()) update.run(JSON.stringify(summarize.get(id)), id);
        this.db.exec('CREATE INDEX IF NOT EXISTS messages_user_time ON messages(session_id,is_user,time); PRAGMA user_version=3; COMMIT;');
      } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    }
    if (version < 4) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(EVENT_SCHEMA);
        for (const { id } of this.db.prepare('SELECT id FROM sessions').all()) {
          writeEvents(this.db, String(id), iterate(this.db, 'SELECT data FROM messages WHERE session_id=? ORDER BY ordinal', id));
        }
        this.db.exec('PRAGMA user_version=4; COMMIT;');
      } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    }
    if (version < 5) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(COMMIT_SCHEMA);
        // Older imports dropped execution context. Leave them explicitly pending
        // until a source refresh instead of claiming a complete empty history.
        this.db.prepare("UPDATE sessions SET metadata=json_set(metadata,'$.commits',json(?))").run(JSON.stringify(pendingCommits()));
        this.db.exec('PRAGMA user_version=5; COMMIT');
      } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    }
    if (version < 6) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        // Retire detection-only integrations without touching saved history.
        this.retireSources(['reasonix', 'trae', 'warp', 'lm-studio', 'hindsight']);
        this.db.exec('PRAGMA user_version=6; COMMIT');
      } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    }
    if (version < 7) {
      this.db.exec('BEGIN IMMEDIATE');
      try { this.db.exec(`${MESSAGE_TIME_INDEX} PRAGMA user_version=7; COMMIT;`); }
      catch (error) { this.db.exec('ROLLBACK'); throw error; }
    }
    if (version < 8) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(`${MESSAGE_TIME_INDEX} CREATE TABLE IF NOT EXISTS session_pull_requests (
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          host TEXT NOT NULL, repository TEXT NOT NULL, number INTEGER NOT NULL CHECK(number > 0),
          url TEXT NOT NULL, source TEXT NOT NULL CHECK(source IN ('manual', 'created', 'agent', 'stack')),
          PRIMARY KEY(session_id, host, repository, number)
        ) STRICT; PRAGMA user_version=8; COMMIT;`);
      } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    }
    if (version < 9) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        // Third-party usage caches and captures are not native session stores; saved sessions stay.
        this.retireSources(['antigravity', 'minimax-code']);
        this.db.exec('PRAGMA user_version=9; COMMIT');
      } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    }
    if (version < 10) {
      this.db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS message_variants (
          session_id TEXT NOT NULL, message_id TEXT NOT NULL, content_hash TEXT NOT NULL,
          ordinal INTEGER NOT NULL, data TEXT NOT NULL,
          PRIMARY KEY(session_id,message_id,content_hash),
          FOREIGN KEY(session_id,message_id) REFERENCES messages(session_id,id) ON DELETE CASCADE);
        PRAGMA user_version=10; COMMIT;`);
    }
    if (!this.setting('libraryID')) this.setting('libraryID', randomUUID());
    // An interrupted import never exposes staged/half-replaced messages.
  }
  /** Drops selections, custom paths, status records and active filters for removed sources. */
  private retireSources(ids: string[]) {
    const retired = new Set(ids);
    const selected = this.setting<string[]>('selected');
    if (selected) this.setting('selected', selected.filter(id => !retired.has(id)));
    const paths = this.setting<Record<string, string>>('sourcePaths');
    if (paths) this.setting('sourcePaths', Object.fromEntries(Object.entries(paths).filter(([id]) => !retired.has(id))));
    const view = this.setting<Record<string, unknown>>('viewState');
    if (view && typeof view.sourceID === 'string' && retired.has(view.sourceID)) this.setting('viewState', { ...view, sourceID: '' });
    const remove = this.db.prepare('DELETE FROM sources WHERE id=?');
    for (const id of retired) remove.run(id);
  }
  setting<T = string>(key: string, value?: T): T | undefined {
    if (value !== undefined) this.db.prepare('INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value));
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key);
    return row ? JSON.parse(String(row.value)) : undefined;
  }
  selected() { return this.setting<string[]>('selected') || []; }
  autoImportEnabled() { return this.setting<boolean>('autoImport') === true; }
  savedSources() {
    return [...new Set([...this.selected(), ...Object.keys(this.setting<Record<string, string>>('sourcePaths') || {}),
      ...this.db.prepare('SELECT source FROM sessions UNION SELECT source FROM projects UNION SELECT id AS source FROM sources').all().map(row => String(row.source))])];
  }
  /** Called under the import lock and a caller-owned IMMEDIATE transaction.
   * Match native source ownership, never linked-provider display filters. */
  purgeSources(sources: string[], dryRun: boolean) {
    const ids = JSON.stringify(sources), selected = 'SELECT value FROM json_each(?)';
    const sessions = `SELECT id FROM sessions WHERE source IN (${selected})`;
    const count = (table: string, column: string) => Number(this.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} IN (${sessions})`).get(ids)!.n);
    const orphanProjects = `source IN (${selected}) AND NOT EXISTS (
      SELECT 1 FROM sessions WHERE json_extract(metadata,'$.projectID')=projects.id AND source NOT IN (${selected}))`;
    const deleted = {
      sessions: Number(this.db.prepare(`SELECT COUNT(*) AS n FROM sessions WHERE source IN (${selected})`).get(ids)!.n),
      messages: count('messages', 'session_id'), events: count('timeline_items', 'session_id'),
      commits: count('session_commits', 'session_id'), pullRequests: count('session_pull_requests', 'session_id'),
      searchCheckpoints: count('search_cache', 'id'), semanticSessions: count('semantic_sessions', 'session_id'),
      projects: Number(this.db.prepare(`SELECT COUNT(*) AS n FROM projects WHERE ${orphanProjects}`).get(ids, ids)!.n),
    };
    if (!dryRun) {
      this.setting('selected', this.selected().filter(source => !sources.includes(source)));
      this.setting('sourcePaths', Object.fromEntries(Object.entries(this.setting<Record<string, string>>('sourcePaths') || {}).filter(([source]) => !sources.includes(source))));
      // Foreign keys cascade to messages, events, coverage, commits, PRs, search and embeddings.
      this.db.prepare(`DELETE FROM sessions WHERE source IN (${selected})`).run(ids);
      this.db.prepare(`DELETE FROM projects WHERE ${orphanProjects}`).run(ids, ids);
      this.db.prepare(`DELETE FROM sources WHERE id IN (${selected})`).run(ids);
      // Reject checkpoints from a pre-purge page, even if an identical native
      // session is explicitly re-enabled and imported again.
      this.setting('indexEpoch', (this.setting<number>('indexEpoch') || 0) + 1);
    }
    return deleted;
  }
  acquireImport() {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const lock = this.db.prepare('SELECT * FROM import_lock WHERE id=1').get();
      if (lock && lock.owner !== this.owner) {
        let live = true; try { process.kill(Number(lock.pid), 0); } catch (error) { live = (error as NodeJS.ErrnoException).code === 'EPERM'; }
        if (live && Date.now() - Number(lock.heartbeat) < 300_000) { this.db.exec('ROLLBACK'); return false; }
      }
      this.db.prepare('INSERT OR REPLACE INTO import_lock VALUES (1,?,?,?)').run(this.owner, process.pid, Date.now());
      this.db.exec('COMMIT'); return true;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  heartbeat() { this.db.prepare('UPDATE import_lock SET heartbeat=? WHERE owner=?').run(Date.now(), this.owner); }
  releaseImport() { this.db.prepare('DELETE FROM import_lock WHERE owner=?').run(this.owner); }
  getSession(id: string): Session | undefined {
    const row = this.db.prepare('SELECT metadata FROM sessions WHERE id=?').get(id);
    return row ? JSON.parse(String(row.metadata)) : undefined;
  }
  revision(id: string) { return this.db.prepare('SELECT imported_revision FROM sessions WHERE id=?').get(id)?.imported_revision; }
  commitsCurrent(id: string, session = this.getSession(id)) { return session?.commits?.version === COMMIT_EXTRACTOR_VERSION; }
  historyLimitedByOldBudget(session: Session) {
    if (session.coverage?.note?.match(/Import limited to 50,000 messages \/ 16 million text characters \/ 2,000 pages\.|Session import limit reached\./)) return true;
    const timeline = this.db.prepare('SELECT note FROM timeline_coverage WHERE session_id=?').get(session.id);
    return String(timeline?.note || '').includes('Event history limited to 200,000 items / 32 MB per session.');
  }
  upsert(candidate: Candidate) {
    const s = candidate.session, row = this.db.prepare('SELECT metadata, locator FROM sessions WHERE id=?').get(s.id);
    const previous: Session | undefined = row ? JSON.parse(String(row.metadata)) : undefined;
    const metadata = { ...s, model: s.model === 'Unknown model' ? previous?.model || s.model : s.model,
      tokens: previous?.revision === candidate.revision ? previous.tokens : s.tokens,
      cost: previous?.revision === candidate.revision ? previous.cost : s.cost,
      usage: previous?.revision === candidate.revision ? previous.usage : s.usage, importVersion: previous?.importVersion,
      parentID: previous?.parentID && candidate.locator.agent ? previous.parentID : s.parentID,
      activity: previous?.activity, commits: previous?.commits || pendingCommits(), revision: previous?.revision || '', historyRevision: previous?.historyRevision, coverage: previous?.coverage || { history: 'pending' } };
    const metadataJSON = JSON.stringify(metadata), locatorJSON = JSON.stringify(candidate.locator);
    // An unchanged sync must not rewrite thousands of identical rows (one commit each).
    if (row && row.metadata === metadataJSON && row.locator === locatorJSON) return;
    this.db.prepare(`INSERT INTO sessions (id,source,native_id,metadata,locator) VALUES (?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata,locator=excluded.locator`).run(s.id, s.source!, s.nativeID!, metadataJSON, locatorJSON);
  }
  /** Connection-private, disk-backed staging: readers continue seeing the old snapshot.
   * Each page commits independently; a crash drops the TEMP table, not saved history. */
  beginHistory() {
    this.db.exec(`PRAGMA temp_store=FILE;
      CREATE TEMP TABLE IF NOT EXISTS staged_messages (
        id TEXT PRIMARY KEY, ordinal INTEGER NOT NULL, data TEXT NOT NULL, time REAL, is_user INTEGER NOT NULL);
      CREATE TEMP TABLE IF NOT EXISTS staged_variants (
        message_id TEXT NOT NULL, content_hash TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY(message_id,content_hash));
      DELETE FROM staged_messages; DELETE FROM staged_variants;`);
  }
  stageHistory(messages: ImportedMessage[], offset: number, replaceDuplicates = false) {
    const insert = this.db.prepare('INSERT INTO staged_messages VALUES (?,?,?,?,?)');
    const previous = this.db.prepare('SELECT data FROM staged_messages WHERE id=?');
    const update = this.db.prepare('UPDATE staged_messages SET data=? WHERE id=?');
    const replace = this.db.prepare('UPDATE staged_messages SET ordinal=?,data=?,time=?,is_user=? WHERE id=?');
    const variant = this.db.prepare('INSERT OR IGNORE INTO staged_variants VALUES (?,?,?)');
    const payload = (message: ImportedMessage) => fingerprint([message.role, message.time, message.fragments, message.events,
      message.files, message.tools, message.snapshots, message.locations, message.eventOnly]);
    this.db.exec('BEGIN');
    try {
      for (const message of messages) {
        if (!message.id) continue;
        const row = previous.get(message.id);
        if (row) {
          const saved = JSON.parse(String(row.data)) as ImportedMessage;
          // A native ID can recur in retained snapshots with different content.
          // Keep every distinct payload without manufacturing extra user turns.
          const savedHash = payload(saved), incomingHash = payload(message);
          if (savedHash !== incomingHash) {
            const retained = replaceDuplicates ? saved : message;
            variant.run(message.id, replaceDuplicates ? savedHash : incomingHash, JSON.stringify(retained));
          }
          if (replaceDuplicates) {
            replace.run(offset++, JSON.stringify(message), message.eventOnly ? null : messageTime(message.time), Number(isUserMessage(message)), message.id);
            continue;
          }
          if (message.usage) saved.usage = saved.usage ? mergeUsage(saved.usage, message.usage) : message.usage;
          if (message.metadata) saved.metadata = { ...saved.metadata, ...message.metadata };
          update.run(JSON.stringify(saved), message.id);
        } else {
          insert.run(message.id, offset++, JSON.stringify(message), message.eventOnly ? null : messageTime(message.time), Number(isUserMessage(message)));
        }
      }
      this.db.exec('COMMIT');
      return offset;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  discardHistory() { this.db.exec('DROP TABLE IF EXISTS temp.staged_variants; DROP TABLE IF EXISTS temp.staged_messages'); }
  finishHistory(candidate: Candidate, partial: boolean, note?: string, reverse = false) {
    // Only small usage projections enter memory, never all conversation payloads.
    // Native session totals need no message scan (important for multi-GB imports).
    const nativeUsage = candidate.session.usage?.source === 'session' && candidate.session.usage.total !== null || tokenCount(candidate.session.tokens) !== null;
    const usageMessages = nativeUsage ? [] : this.db.prepare(`SELECT id, json_extract(data,'$.role') AS role,
      json_extract(data,'$.usage') AS usage FROM staged_messages ORDER BY ordinal ${reverse ? 'DESC' : 'ASC'}`).all()
      .map(row => ({ id: row.id, role: row.role, usage: row.usage ? JSON.parse(String(row.usage)) : undefined }) as ImportedMessage);
    const usage = summarizeUsage(candidate.session, usageMessages, partial);
    const historyRevision = this.stagedRevision(candidate, partial, reverse), previous = this.getSession(candidate.session.id);
    const s: Session = { ...candidate.session, tokens: usage.total, cost: usage.cost, usage, importVersion: IMPORT_METADATA_VERSION,
      revision: candidate.revision, historyRevision, coverage: { history: partial ? 'partial' : 'complete', note, importedAt: Date.now() } };
    // A new source revision often carries identical history (metadata-only
    // events, whole-database fingerprints). Keep the saved rows, events,
    // commits and search/semantic caches; only record the new revision.
    const unchanged = previous?.historyRevision === historyRevision && Boolean(previous.coverage?.importedAt) && previous.commits?.version === COMMIT_EXTRACTOR_VERSION;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (unchanged) {
        this.writePullRequests(s.id, candidate.pullRequests);
        this.db.prepare('UPDATE sessions SET metadata=?, imported_revision=?, locator=? WHERE id=?').run(JSON.stringify({ ...s, activity: previous!.activity, commits: previous!.commits }), candidate.revision, JSON.stringify(candidate.locator), s.id);
        this.db.exec('COMMIT');
        return;
      }
      const keepVectors = vectorsMatch(this.db, s.id, s.title,
        promptsFrom(iterate(this.db, `SELECT data FROM staged_messages WHERE is_user=1 ORDER BY ordinal ${reverse ? 'DESC' : 'ASC'}`)));
      this.db.prepare('DELETE FROM messages WHERE session_id=?').run(s.id);
      this.db.prepare(`INSERT INTO messages (session_id,id,ordinal,data,time,is_user)
        SELECT ?,id,${reverse ? '(SELECT count(*)-1 FROM staged_messages)-ordinal' : 'ordinal'},data,time,is_user FROM staged_messages`).run(s.id);
      this.db.prepare(`INSERT INTO message_variants (session_id,message_id,content_hash,ordinal,data)
        SELECT ?,message_id,content_hash,rowid,data FROM staged_variants`).run(s.id);
      writeEvents(this.db, s.id, iterate(this.db, 'SELECT data FROM messages WHERE session_id=? ORDER BY ordinal', s.id));
      const commits = writeCommits(this.db, s);
      this.writePullRequests(s.id, candidate.pullRequests);
      const activity = this.db.prepare(activitySQL).get(s.id);
      this.db.prepare('UPDATE sessions SET metadata=?, imported_revision=?, locator=? WHERE id=?').run(JSON.stringify({ ...s, activity, commits }), candidate.revision, JSON.stringify(candidate.locator), s.id);
      this.db.prepare('DELETE FROM search_cache WHERE id=?').run(s.id);
      // Vectors derive only from the title and prompts; history-only changes keep them and the indexer re-keys them.
      if (!keepVectors) this.db.prepare('DELETE FROM semantic_sessions WHERE session_id=?').run(s.id);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  private writePullRequests(id: string, pullRequests: Candidate['pullRequests']) {
    if (pullRequests === undefined) return;
    this.db.prepare('DELETE FROM session_pull_requests WHERE session_id=?').run(id);
    const insert = this.db.prepare('INSERT INTO session_pull_requests VALUES (?,?,?,?,?,?)');
    for (const pr of pullRequests) insert.run(id, pr.host, pr.repository, pr.number, pr.url, pr.source);
  }
  /** Everything the saved messages, events and commits are derived from. */
  private stagedRevision(candidate: Candidate, partial: boolean, reverse: boolean) {
    const s = candidate.session, hash = createHash('sha256');
    hash.update(JSON.stringify([HISTORY_REVISION_VERSION, IMPORT_METADATA_VERSION, COMMIT_EXTRACTOR_VERSION, reverse, partial, s.source, s.created, s.forkID ?? null]));
    for (const row of iterate(this.db, 'SELECT id, ordinal, time, is_user, data FROM staged_messages ORDER BY ordinal'))
      hash.update(JSON.stringify([row.id, row.ordinal, row.time, row.is_user])).update(String(row.data)).update('\0');
    for (const row of iterate(this.db, 'SELECT message_id, content_hash, data FROM staged_variants ORDER BY message_id, content_hash'))
      hash.update(JSON.stringify([row.message_id, row.content_hash])).update(String(row.data)).update('\0');
    return hash.digest('base64url');
  }
  replace(candidate: Candidate, messages: ImportedMessage[], partial: boolean, note?: string) {
    this.beginHistory();
    try { this.stageHistory(messages, 0, true); this.finishHistory(candidate, partial, note); }
    finally { this.discardHistory(); }
  }
  recordSource(id: string, error?: string) {
    this.db.prepare('INSERT INTO sources VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET last_import=excluded.last_import,error=excluded.error').run(id, Date.now(), error || null);
  }
  failed(id: string, error: string) {
    const session = this.getSession(id);
    if (!session) return;
    session.coverage = { ...session.coverage, history: session.coverage?.importedAt ? 'partial' : 'pending', note: `Latest import failed: ${error}${session.coverage?.importedAt ? ' Showing the previous saved history.' : ''}` };
    this.db.prepare('UPDATE sessions SET metadata=? WHERE id=?').run(JSON.stringify(session), id);
  }
  sourceInfo(id: string) {
    const row = this.db.prepare('SELECT * FROM sources WHERE id=?').get(id);
    const count = this.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE source=?').get(id)!;
    return { sessions: Number(count.n), lastImport: row?.last_import ? Number(row.last_import) : undefined, error: row?.error ? String(row.error) : undefined };
  }
  library(sources: SourceStatus[], importing: boolean): SessionGraphData {
    return { sourceID: this.setting('libraryID'), onboarding: this.setting('selected') === undefined, autoImport: this.autoImportEnabled(), sources, importing,
      preferences: this.setting<Preferences>('preferences') ? { ...normalizePreferences(this.setting('preferences')), autoImport: this.autoImportEnabled() } : undefined,
      viewState: normalizeViewState(this.setting('viewState')),
      sessions: visibleSessions(this.db.prepare('SELECT metadata FROM sessions').all().map((r) => JSON.parse(String(r.metadata)) as Session)),
      projects: this.db.prepare('SELECT data FROM projects').all().map((r) => JSON.parse(String(r.data))), loadedAt: Date.now(), warnings: [],
    };
  }
  private messagePage(id: string, cursor = 0, limit = 60) {
    if (!this.getSession(id)) throw new Error('Session not imported.');
    const rows = this.db.prepare('SELECT data FROM messages WHERE session_id=? ORDER BY ordinal DESC LIMIT ? OFFSET ?').all(id, limit + 1, cursor);
    return { messages: rows.slice(0, limit).map((r) => JSON.parse(String(r.data)) as ImportedMessage), next: rows.length > limit ? String(cursor + limit) : null };
  }
  handoff(id: string) {
    // One saved snapshot, even if another window is replacing this session.
    this.db.exec('BEGIN');
    try {
      const session = this.getSession(id);
      if (!session) throw new Error('Session not imported.');
      const totalMessages = Number(this.db.prepare('SELECT count(*) AS n FROM messages WHERE session_id=?').get(id)!.n);
      const rows = this.db.prepare('SELECT data FROM messages WHERE session_id=? ORDER BY ordinal DESC LIMIT 200').all(id).reverse();
      const messages = rows.map((r) => JSON.parse(String(r.data)) as ImportedMessage);
      const first = this.db.prepare('SELECT data FROM messages WHERE session_id=? AND is_user=1 ORDER BY ordinal LIMIT 1').get(id);
      const firstUser = first ? JSON.parse(String(first.data)) as ImportedMessage : undefined;
      this.db.exec('COMMIT');
      return { session, messages, firstUser, totalMessages };
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  timeline(id: string): SessionTimeline {
    this.db.exec('BEGIN');
    try {
      const session = this.getSession(id);
      if (!session) throw new Error('Session not imported.');
      const rows = this.db.prepare('SELECT id,time FROM messages WHERE session_id=? AND is_user=1 AND time>=? ORDER BY time DESC,ordinal DESC LIMIT 2000').all(id, session.created);
      const earlier = Number(this.db.prepare('SELECT count(*) AS n FROM messages WHERE session_id=? AND is_user=1 AND time<?').get(id, session.created)!.n);
      const activity = session.activity!;
      const result: SessionTimeline = { id, userMessages: rows.reverse().map((row) => ({ id: String(row.id), time: Number(row.time) })),
        totalUserMessages: activity?.userMessages ?? 0, untimedUserMessages: activity?.untimedUserMessages ?? 0, earlierUserMessages: earlier,
        partial: session.coverage?.history !== 'complete' || rows.length + earlier < (activity?.userMessages ?? 0), note: session.coverage?.note };
      this.db.exec('COMMIT'); return result;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  events(id: string, options: Parameters<typeof readEvents>[2] = {}) {
    return this.readSnapshot(id, (session) => readEvents(this.db, session, options));
  }
  eventMarkers(id: string) { return this.readSnapshot(id, (session) => readEventMarkers(this.db, session)); }
  commits(id: string, options: PageOptions = {}) { return this.readSnapshot(id, session => readCommits(this.db, session, options)); }
  private readSnapshot<T>(id: string, read: (session: Session) => T): T {
    this.db.exec('BEGIN');
    try {
      const session = this.getSession(id);
      if (!session) throw new Error('Session not imported.');
      const result = read(session); this.db.exec('COMMIT'); return result;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  content(id: string, cursor?: string): ContentPage {
    const page = this.messagePage(id, Number(cursor || 0));
    let remaining = 64_000, truncated = false;
    const fragments = page.messages.flatMap((m) => {
      truncated ||= Boolean(m.partial);
      return m.fragments.flatMap((f) => {
        const text = f.text.slice(0, Math.min(remaining, 8_000));
        truncated ||= text.length < f.text.length; remaining -= text.length;
        return text ? [{ ...f, text }] : [];
      });
    });
    truncated ||= this.getSession(id)?.coverage?.history !== 'complete';
    return { id, fragments, messages: page.messages.length, nextCursor: page.next, truncated };
  }
  messages(id: string, options: PageOptions = {}) {
    return this.readSnapshot(id, session => {
      const key = fingerprint(['messages', id, session.revision, session.coverage]);
      const offset = pageOffset(options.cursor, key), limit = pageLimit(options.limit);
      const rows = this.messagePage(id, offset, limit);
      let remaining = 64_000, truncated = false;
      const messages = rows.messages.map(message => {
        const fragments = message.fragments.slice(0, 200).map(fragment => {
          const text = fragment.text.slice(0, remaining); remaining -= text.length;
          truncated ||= text.length < fragment.text.length;
          return { ...fragment, text, truncated: text.length < fragment.text.length };
        });
        truncated ||= !!message.partial;
        return { id: message.id, time: messageTime(message.time), role: message.role, fragments,
          metadata: message.metadata, usage: message.usage, locations: message.locations,
          files: message.files.slice(0, 200), tools: message.tools.slice(0, 200), partial: !!message.partial || message.fragments.length > 200 || message.files.length > 200 || message.tools.length > 200 || fragments.some(f => f.truncated) };
      });
      return { sessionID: id, revision: session.revision, messages, order: 'newest-first',
        nextCursor: rows.next ? nextCursor(key, Number(rows.next)) : null,
        partial: truncated || messages.some(m => m.partial) || session.coverage?.history !== 'complete', coverage: session.coverage };
    });
  }
  detail(id: string, cursor?: string): SessionDetail {
    return this.readSnapshot(id, (session) => {
      const page = this.messagePage(id, Number(cursor || 0), 120);
      const files = new Map<string, SessionDetail['files'][number]>(), tools = new Map<string, number>();
      const locations: SessionDetail['locations'] = [];
      for (const message of page.messages) {
        for (const file of message.files) {
          const previous = files.get(file.path);
          files.set(file.path, { ...file, source: previous?.source === 'snapshot' ? 'snapshot' : file.source, steps: (previous?.steps || 0) + file.steps });
        }
        message.tools.forEach((tool) => tools.set(tool, (tools.get(tool) || 0) + 1));
        for (const location of message.locations || []) if (locations.length < 200 && messageTime(location.time) !== null) locations.push(location);
      }
      const pullRequests = !cursor
        ? this.db.prepare('SELECT host, repository, number, url, source FROM session_pull_requests WHERE session_id=? ORDER BY host, repository, number').all(id)
          .map(({ host, repository, number, url, source }): SessionPullRequest => ({
            host: String(host), repository: String(repository), number: Number(number), url: String(url), source: source as SessionPullRequest['source'],
          }))
        : undefined;
      return { id, revision: session.revision, pullRequests: pullRequests?.length ? pullRequests : undefined, files: [...files.values()].sort((a, b) => b.steps - a.steps), tools: [...tools].map(([name, count]) => ({ name, count })), locations, messagesScanned: page.messages.length,
        snapshotSteps: page.messages.reduce((n, m) => n + (m.snapshots || 0), 0), nextCursor: page.next, partial: Boolean(page.next) || session.coverage?.history !== 'complete', loadedAt: Date.now(), note: session.coverage?.note || (session.coverage?.history === 'pending' ? 'Waiting for import.' : undefined) };
    });
  }
  checkpoints(after = '') {
    const rows = this.db.prepare('SELECT id,data FROM search_cache WHERE id>? ORDER BY id LIMIT 51').all(after);
    const records: CachedContent[] = [];
    for (const row of rows.slice(0, 50)) {
      const record = JSON.parse(String(row.data));
      if (validRecord(record, this.getSession(String(row.id)))) records.push(record);
      else this.db.prepare('DELETE FROM search_cache WHERE id=?').run(row.id);
    }
    return { records, cursor: rows.length > 50 ? String(rows[49].id) : undefined, epoch: this.setting<number>('indexEpoch') || 0 };
  }
  saveCheckpoint(record: CachedContent, epoch: number) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (epoch !== (this.setting<number>('indexEpoch') || 0) || !validRecord(record, this.getSession(record.id))) { this.db.exec('ROLLBACK'); return false; }
      const total = Number(this.db.prepare('SELECT COALESCE(SUM(characters),0) AS n FROM search_cache WHERE id<>?').get(record.id)!.n);
      if (total + record.characters > MAX_CHARACTERS) { this.db.exec('ROLLBACK'); return false; }
      // Don't let a slower tab overwrite a more advanced checkpoint.
      const previous = this.db.prepare('SELECT data FROM search_cache WHERE id=?').get(record.id);
      if (previous) { const old = JSON.parse(String(previous.data)); if (old.version === record.version && old.pages > record.pages) { this.db.exec('ROLLBACK'); return false; } }
      this.db.prepare('INSERT INTO search_cache (id,data,characters) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,characters=excluded.characters').run(record.id, JSON.stringify(record), record.characters);
      this.db.exec('COMMIT'); return true;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  clearIndex() {
    this.db.exec('BEGIN IMMEDIATE');
    try { this.db.exec('DELETE FROM search_cache'); this.setting('indexEpoch', (this.setting<number>('indexEpoch') || 0) + 1); this.db.exec('COMMIT'); }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  close() { this.db.close(); }
}
