import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { Project, Session } from '@sessiongraph/core/types';
import type { SessionUsage } from '@sessiongraph/core/usage';
import type { CommitIndex } from '@sessiongraph/core/commits';
import { iterate } from './sqlite';

/**
 * Relational storage for sessions and projects (library version 11). Every
 * Session field has a typed column; NULL means unknown or absent, never zero.
 * Only the adapter-owned locator stays an opaque JSON object.
 */
const sessionTable = (name: string) => `CREATE TABLE IF NOT EXISTS ${name} (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  native_id TEXT NOT NULL,
  title TEXT NOT NULL,
  project_id TEXT NOT NULL,
  directory TEXT NOT NULL,
  parent_id TEXT,
  fork_id TEXT,
  origin TEXT CHECK (origin IN ('human', 'automated')),
  native_resume INTEGER CHECK (native_resume IN (0, 1)),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  model TEXT NOT NULL,
  provider TEXT NOT NULL,
  agent TEXT NOT NULL,
  outcome TEXT,
  linked_sessions_recorded INTEGER NOT NULL DEFAULT 0 CHECK (linked_sessions_recorded IN (0, 1)),
  created REAL NOT NULL,
  updated REAL NOT NULL,
  first_message_at REAL,
  last_message_at REAL,
  user_messages INTEGER,
  untimed_user_messages INTEGER,
  tokens INTEGER,
  cost REAL,
  usage_source TEXT CHECK (usage_source IN ('session', 'messages', 'unavailable')),
  usage_partial INTEGER CHECK (usage_partial IN (0, 1)),
  usage_total INTEGER,
  usage_input INTEGER,
  usage_output INTEGER,
  usage_cache_read INTEGER,
  usage_cache_write INTEGER,
  usage_reasoning INTEGER,
  usage_tool INTEGER,
  usage_input_includes_cache INTEGER CHECK (usage_input_includes_cache IN (0, 1)),
  usage_output_includes_reasoning INTEGER CHECK (usage_output_includes_reasoning IN (0, 1)),
  usage_cost REAL,
  usage_cost_estimated INTEGER CHECK (usage_cost_estimated IN (0, 1)),
  usage_reported_messages INTEGER,
  usage_missing_messages INTEGER,
  coverage TEXT CHECK (coverage IN ('complete', 'partial', 'pending')),
  coverage_note TEXT,
  imported_at REAL,
  commits_version INTEGER,
  commits_state TEXT CHECK (commits_state IN ('pending', 'indexed', 'partial', 'unavailable')),
  commits_count INTEGER,
  commits_indexed_at REAL,
  commits_note TEXT,
  revision TEXT,
  history_revision TEXT,
  import_version INTEGER,
  locator TEXT NOT NULL,
  lines_added INTEGER,
  lines_removed INTEGER,
  files_changed INTEGER,
  spawn_call_id TEXT,
  UNIQUE (source, native_id)
)`;
/** v12 additions, applied with ALTER TABLE to v11 libraries. */
export const SESSION_V12_COLUMNS = { lines_added: 'INTEGER', lines_removed: 'INTEGER', files_changed: 'INTEGER', spawn_call_id: 'TEXT' };
const projectTable = (name: string) => `CREATE TABLE IF NOT EXISTS ${name} (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  name TEXT NOT NULL,
  directory TEXT NOT NULL
)`;

/** Tables only: on a pre-v11 library the legacy sessions/projects tables already exist and are converted later. */
export const LIBRARY_TABLES = `${sessionTable('sessions')};
  ${projectTable('projects')};
  CREATE TABLE IF NOT EXISTS linked_sessions (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    linked_session_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    PRIMARY KEY (session_id, linked_session_id)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS project_worktrees (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    path TEXT NOT NULL,
    PRIMARY KEY (project_id, position)
  ) WITHOUT ROWID;`;
/** Indexes reference relational columns, so they are created after any legacy conversion. */
export const LIBRARY_INDEXES = `CREATE INDEX IF NOT EXISTS sessions_source ON sessions(source);
  CREATE INDEX IF NOT EXISTS sessions_project ON sessions(project_id);
  CREATE INDEX IF NOT EXISTS sessions_parent ON sessions(parent_id) WHERE parent_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS sessions_fork ON sessions(fork_id) WHERE fork_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS linked_sessions_target ON linked_sessions(linked_session_id);`;

export const SESSION_COLUMNS = ['id', 'source', 'native_id', 'title', 'project_id', 'directory', 'parent_id', 'fork_id', 'origin',
  'native_resume', 'archived', 'model', 'provider', 'agent', 'outcome', 'linked_sessions_recorded', 'created', 'updated', 'first_message_at', 'last_message_at',
  'user_messages', 'untimed_user_messages', 'tokens', 'cost', 'usage_source', 'usage_partial', 'usage_total', 'usage_input',
  'usage_output', 'usage_cache_read', 'usage_cache_write', 'usage_reasoning', 'usage_tool', 'usage_input_includes_cache',
  'usage_output_includes_reasoning', 'usage_cost', 'usage_cost_estimated', 'usage_reported_messages', 'usage_missing_messages',
  'coverage', 'coverage_note', 'imported_at', 'commits_version', 'commits_state', 'commits_count', 'commits_indexed_at',
  'commits_note', 'revision', 'history_revision', 'import_version', 'locator', 'lines_added', 'lines_removed', 'files_changed', 'spawn_call_id'] as const;
type Column = typeof SESSION_COLUMNS[number];
type Value = string | number | null;
type Row = Record<string, SQLOutputValue>;

/**
 * Every persisted Session field must be mapped below. JSON documents silently kept
 * unknown keys; a new field without a column now fails type checking here instead
 * of being dropped. `checkout` and `topic` are derived per response, never saved.
 */
export const PERSISTED_SESSION_FIELDS = {
  id: 'id', source: 'source', nativeID: 'native_id', title: 'title', projectID: 'project_id', directory: 'directory',
  parentID: 'parent_id', forkID: 'fork_id', origin: 'origin', nativeResume: 'native_resume', archived: 'archived',
  model: 'model', provider: 'provider', agent: 'agent', outcome: 'outcome', created: 'created', updated: 'updated',
  activity: 'first_message_at, last_message_at, user_messages, untimed_user_messages', tokens: 'tokens', cost: 'cost',
  usage: 'usage_*', coverage: 'coverage, coverage_note, imported_at', commits: 'commits_*', revision: 'revision',
  historyRevision: 'history_revision', importVersion: 'import_version', linkedSessionIDs: 'linked_sessions, linked_sessions_recorded',
  diff: 'lines_added, lines_removed, files_changed', spawnCallID: 'spawn_call_id',
} as const satisfies Record<Exclude<keyof Session, 'checkout' | 'topic'>, string>;

const text = (value: unknown) => typeof value === 'string' ? value : null;
const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : null;
const flag = (value: unknown) => typeof value === 'boolean' ? Number(value) : null;
const member = (value: unknown, values: readonly string[]) => typeof value === 'string' && values.includes(value) ? value : null;
const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/**
 * Column values for a session. Malformed legacy values are coerced the same way
 * for upgraded and newly written rows; `revision` is owned by history writes and
 * is set separately (see writeSession).
 */
export function sessionValues(session: Session, locator: Record<string, string>): Record<Exclude<Column, 'revision'>, Value> {
  const activity = object(session.activity), usage = object(session.usage), coverage = object(session.coverage), commits = object(session.commits), diff = object(session.diff);
  // Snapshot pins are valid only during the current adapter read. Persisting one
  // rewrites every session in that database whenever a single WAL frame changes.
  const pin = session.source === 'opencode' ? 'snapshot' : session.source === 't3-code' ? 'databaseRevision' : undefined;
  if (pin && pin in locator) { locator = { ...locator }; delete locator[pin]; }
  return {
    id: session.id, source: text(session.source) ?? '', native_id: text(session.nativeID) ?? '',
    title: text(session.title) ?? '', project_id: text(session.projectID) ?? '', directory: text(session.directory) ?? '',
    parent_id: text(session.parentID), fork_id: text(session.forkID), origin: member(session.origin, ['human', 'automated']),
    native_resume: flag(session.nativeResume), archived: session.archived === true ? 1 : 0,
    model: text(session.model) ?? '', provider: text(session.provider) ?? '', agent: text(session.agent) ?? '', outcome: text(session.outcome),
    // A recorded empty list ("no provider sessions") differs from no list at all.
    linked_sessions_recorded: Array.isArray(session.linkedSessionIDs) ? 1 : 0,
    created: number(session.created) ?? 0, updated: number(session.updated) ?? 0,
    first_message_at: activity ? number(activity.firstMessageAt) : null, last_message_at: activity ? number(activity.lastMessageAt) : null,
    user_messages: activity ? number(activity.userMessages) ?? 0 : null, untimed_user_messages: activity ? number(activity.untimedUserMessages) ?? 0 : null,
    tokens: number(session.tokens), cost: number(session.cost),
    usage_source: usage ? member(usage.source, ['session', 'messages', 'unavailable']) ?? 'unavailable' : null,
    usage_partial: usage ? usage.partial === true ? 1 : 0 : null,
    usage_total: number(usage?.total), usage_input: number(usage?.input), usage_output: number(usage?.output),
    usage_cache_read: number(usage?.cacheRead), usage_cache_write: number(usage?.cacheWrite), usage_reasoning: number(usage?.reasoning),
    usage_tool: number(usage?.tool), usage_input_includes_cache: flag(usage?.inputIncludesCache),
    usage_output_includes_reasoning: flag(usage?.outputIncludesReasoning), usage_cost: number(usage?.cost), usage_cost_estimated: flag(usage?.costEstimated),
    usage_reported_messages: usage ? number(usage.reportedMessages) ?? 0 : null, usage_missing_messages: usage ? number(usage.missingMessages) ?? 0 : null,
    coverage: coverage ? member(coverage.history, ['complete', 'partial', 'pending']) ?? 'pending' : null,
    coverage_note: text(coverage?.note), imported_at: number(coverage?.importedAt),
    commits_version: commits ? number(commits.version) ?? 0 : null,
    commits_state: commits ? member(commits.state, ['pending', 'indexed', 'partial', 'unavailable']) ?? 'pending' : null,
    commits_count: number(commits?.count), commits_indexed_at: number(commits?.indexedAt), commits_note: commits ? text(commits.note) ?? '' : null,
    history_revision: text(session.historyRevision), import_version: number(session.importVersion), locator: JSON.stringify(locator),
    lines_added: number(diff?.additions), lines_removed: number(diff?.deletions), files_changed: number(diff?.files), spawn_call_id: text(session.spawnCallID),
  };
}

const INDEX = Object.fromEntries(SESSION_COLUMNS.map((column, i) => [column, i])) as Record<Column, number>;
const nullable = (value: SQLOutputValue) => value === null ? null : Number(value);
const bool = (value: SQLOutputValue) => value === null ? null : value === 1;

/**
 * Rebuild the API's Session shape from a row in SESSION_COLUMNS order (array) or
 * keyed by column. Absent optional fields stay absent rather than null.
 */
export function sessionFromRow(row: Row | SQLOutputValue[], linked?: string[]): Session {
  const v = Array.isArray(row) ? (column: Column) => row[INDEX[column]] : (column: Column) => row[column];
  const revision = v('revision');
  const session: Session = {
    id: String(v('id')), source: String(v('source')), nativeID: String(v('native_id')), title: String(v('title')),
    projectID: String(v('project_id')), directory: String(v('directory')), created: Number(v('created')), updated: Number(v('updated')),
    archived: v('archived') === 1, model: String(v('model')), provider: String(v('provider')), agent: String(v('agent')),
    cost: nullable(v('cost')), tokens: nullable(v('tokens')), revision: revision === null ? '' : String(revision),
  };
  const parent = v('parent_id'), fork = v('fork_id'), origin = v('origin'), resume = v('native_resume'), outcome = v('outcome');
  if (parent !== null) session.parentID = String(parent);
  if (fork !== null) session.forkID = String(fork);
  if (origin !== null) session.origin = origin as Session['origin'];
  if (resume !== null) session.nativeResume = resume === 1;
  if (outcome !== null) session.outcome = String(outcome);
  if (linked?.length || v('linked_sessions_recorded') === 1) session.linkedSessionIDs = linked ?? [];
  const userMessages = v('user_messages');
  if (userMessages !== null) session.activity = { firstMessageAt: nullable(v('first_message_at')), lastMessageAt: nullable(v('last_message_at')),
    userMessages: Number(userMessages), untimedUserMessages: Number(v('untimed_user_messages')) };
  const usageSource = v('usage_source');
  if (usageSource !== null) {
    const usage: SessionUsage = { total: nullable(v('usage_total')), input: nullable(v('usage_input')), output: nullable(v('usage_output')),
      cacheRead: nullable(v('usage_cache_read')), cacheWrite: nullable(v('usage_cache_write')), reasoning: nullable(v('usage_reasoning')),
      tool: nullable(v('usage_tool')), inputIncludesCache: bool(v('usage_input_includes_cache')), outputIncludesReasoning: bool(v('usage_output_includes_reasoning')),
      cost: nullable(v('usage_cost')), source: usageSource as SessionUsage['source'], partial: v('usage_partial') === 1,
      reportedMessages: Number(v('usage_reported_messages')), missingMessages: Number(v('usage_missing_messages')) };
    const estimated = v('usage_cost_estimated');
    if (estimated !== null) usage.costEstimated = estimated === 1;
    session.usage = usage;
  }
  const coverage = v('coverage');
  if (coverage !== null) {
    session.coverage = { history: coverage as NonNullable<Session['coverage']>['history'] };
    const note = v('coverage_note'), importedAt = v('imported_at');
    if (note !== null) session.coverage.note = String(note);
    if (importedAt !== null) session.coverage.importedAt = Number(importedAt);
  }
  const commitsVersion = v('commits_version');
  if (commitsVersion !== null) {
    const commits: CommitIndex = { version: Number(commitsVersion), state: v('commits_state') as CommitIndex['state'], count: nullable(v('commits_count')), note: String(v('commits_note')) };
    const indexedAt = v('commits_indexed_at');
    if (indexedAt !== null) commits.indexedAt = Number(indexedAt);
    session.commits = commits;
  }
  const history = v('history_revision'), version = v('import_version');
  if (history !== null) session.historyRevision = String(history);
  if (version !== null) session.importVersion = Number(version);
  const additions = v('lines_added'), deletions = v('lines_removed'), files = v('files_changed'), spawn = v('spawn_call_id');
  // A diff is present only when the source recorded at least one total.
  if (additions !== null || deletions !== null || files !== null) session.diff = { additions: nullable(additions), deletions: nullable(deletions), files: nullable(files) };
  if (spawn !== null) session.spawnCallID = String(spawn);
  return session;
}

/** Ordered, de-duplicated provider sessions recorded as part of an app thread. */
const linkList = (ids: unknown) => Array.isArray(ids) ? [...new Set(ids.filter((id): id is string => typeof id === 'string'))] : [];

/** Statements are reused per connection; schema changes re-prepare them inside SQLite. */
const cache = new WeakMap<DatabaseSync, Map<string, ReturnType<DatabaseSync['prepare']>>>();
export function statement(db: DatabaseSync, sql: string) {
  let statements = cache.get(db);
  if (!statements) cache.set(db, statements = new Map());
  let prepared = statements.get(sql);
  if (!prepared) statements.set(sql, prepared = db.prepare(sql));
  return prepared;
}

/** Connection-local cache invalidation: data_version tracks other writers, total_changes tracks ours. */
export function databaseGeneration(db: DatabaseSync) {
  const external = statement(db, 'PRAGMA data_version').get()!.data_version;
  const local = statement(db, 'SELECT total_changes() AS n').get()!.n;
  return `${external}:${local}`;
}

const writable = SESSION_COLUMNS.filter((column) => column !== 'revision');
const insertSQL = (table: string, revision: boolean) => {
  const columns = revision ? [...writable, 'revision'] : writable;
  return `INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})
    ON CONFLICT(id) DO UPDATE SET ${columns.filter((column) => !['id', 'source', 'native_id'].includes(column)).map((column) => `${column}=excluded.${column}`).join(',')}`;
};
// Built once: the statement cache is keyed by SQL text.
const UPSERT = { sessions: [insertSQL('sessions', false), insertSQL('sessions', true)], sessions_v11: [insertSQL('sessions_v11', false), insertSQL('sessions_v11', true)] };

export function readLinks(db: DatabaseSync, id: string) {
  return statement(db, 'SELECT linked_session_id FROM linked_sessions WHERE session_id=? ORDER BY position').all(id).map((row) => String(row.linked_session_id));
}
function writeLinks(db: DatabaseSync, id: string, ids: unknown) {
  const next = linkList(ids);
  if (sameList(next, readLinks(db, id))) return;
  statement(db, 'DELETE FROM linked_sessions WHERE session_id=?').run(id);
  const insert = statement(db, 'INSERT INTO linked_sessions (session_id, linked_session_id, position) VALUES (?,?,?)');
  next.forEach((linked, position) => insert.run(id, linked, position));
}

/**
 * Insert or replace one session row and its links. The caller owns the transaction.
 * `revision` records which source revision the saved history belongs to; leaving it
 * undefined keeps the saved value (discovery never claims history was imported).
 */
export function writeSession(db: DatabaseSync, session: Session, locator: Record<string, string>, revision?: string | null, table: keyof typeof UPSERT = 'sessions') {
  const values = sessionValues(session, locator), hasRevision = revision !== undefined;
  const params = writable.map((column) => values[column as keyof typeof values]);
  statement(db, UPSERT[table][Number(hasRevision)]).run(...(hasRevision ? [...params, revision] : params));
  writeLinks(db, session.id, session.linkedSessionIDs);
}

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((value, i) => value === b[i]);
/** True when saving `session` would leave its row and links unchanged. */
export function sessionUnchanged(saved: { values: SQLOutputValue[]; links: string[] }, session: Session, locator: Record<string, string>) {
  const values = sessionValues(session, locator);
  return writable.every((column) => saved.values[INDEX[column]] === values[column as keyof typeof values]) && sameList(linkList(session.linkedSessionIDs), saved.links);
}

const SELECT_SESSIONS = `SELECT ${SESSION_COLUMNS.join(', ')} FROM sessions`;
const SELECT_SESSION = `SELECT ${SESSION_COLUMNS.join(', ')}, (SELECT json_group_array(linked_session_id ORDER BY position)
  FROM linked_sessions WHERE session_id=sessions.id) AS linked FROM sessions WHERE id=?`;
type ArrayStatement = ReturnType<DatabaseSync['prepare']> & { setReturnArrays?: (enabled: boolean) => void };
/** One indexed lookup: the row in SESSION_COLUMNS order plus its ordered links (JSON only as the transport for that list). */
export function readSession(db: DatabaseSync, id: string) {
  const query = statement(db, SELECT_SESSION) as ArrayStatement;
  if (typeof query.setReturnArrays === 'function') {
    query.setReturnArrays(true);
    const values = query.get(id) as unknown as SQLOutputValue[] | undefined;
    if (!values) return undefined;
    const links = JSON.parse(String(values[SESSION_COLUMNS.length])) as string[];
    return { values, links, revision: values[INDEX.revision], session: sessionFromRow(values, links) };
  }
  const row = query.get(id);
  if (!row) return undefined;
  const links = JSON.parse(String(row.linked)) as string[];
  return { values: SESSION_COLUMNS.map((column) => row[column]), links, revision: row.revision, session: sessionFromRow(row, links) };
}
/** Whole-library read. Array rows (Node 24+) avoid building one 50-key object per session. */
export function readSessions(db: DatabaseSync): Session[] {
  // An import can commit between the link and session reads in another process.
  if (db.isTransaction) return readSessionSnapshot(db);
  db.exec('BEGIN');
  try {
    const sessions = readSessionSnapshot(db);
    db.exec('COMMIT');
    return sessions;
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
function readSessionSnapshot(db: DatabaseSync): Session[] {
  const links = new Map<string, string[]>();
  for (const row of iterate(db, 'SELECT session_id, linked_session_id FROM linked_sessions ORDER BY session_id, position')) {
    const id = String(row.session_id), list = links.get(id);
    if (list) list.push(String(row.linked_session_id)); else links.set(id, [String(row.linked_session_id)]);
  }
  const query = db.prepare(SELECT_SESSIONS) as ArrayStatement;
  if (typeof query.setReturnArrays === 'function') {
    query.setReturnArrays(true);
    return (query.all() as unknown as SQLOutputValue[][]).map((values) => sessionFromRow(values, links.get(String(values[0]))));
  }
  return query.all().map((row) => sessionFromRow(row, links.get(String(row.id))));
}

export function readProjects(db: DatabaseSync): Project[] {
  const worktrees = new Map<string, string[]>();
  for (const row of iterate(db, 'SELECT project_id, path FROM project_worktrees ORDER BY project_id, position')) {
    const id = String(row.project_id), paths = worktrees.get(id);
    if (paths) paths.push(String(row.path));
    else worktrees.set(id, [String(row.path)]);
  }
  return db.prepare('SELECT id, name, directory FROM projects').all().map((row) => ({ id: String(row.id), name: String(row.name), directory: String(row.directory), worktrees: worktrees.get(String(row.id)) || [] }));
}
/** A project keeps the source that first reported it; name, directory and worktrees follow the latest discovery. */
export function writeProject(db: DatabaseSync, project: Project, source: string, table = 'projects') {
  const data = object(project) || {}, id = String(data.id), name = text(data.name) ?? '', directory = text(data.directory) ?? '';
  const saved = statement(db, `SELECT name, directory FROM ${table} WHERE id=?`).get(id);
  if (saved?.name !== name || saved?.directory !== directory) {
    statement(db, `INSERT INTO ${table} (id, source, name, directory) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, directory=excluded.directory`)
      .run(id, source, name, directory);
  }
  const worktrees = Array.isArray(data.worktrees) ? data.worktrees.filter((path): path is string => typeof path === 'string') : [];
  const current = statement(db, 'SELECT path FROM project_worktrees WHERE project_id=? ORDER BY position').all(id).map((row) => String(row.path));
  if (sameList(worktrees, current)) return;
  statement(db, 'DELETE FROM project_worktrees WHERE project_id=?').run(id);
  const insert = statement(db, 'INSERT INTO project_worktrees (project_id, position, path) VALUES (?,?,?)');
  worktrees.forEach((path, position) => insert.run(id, position, path));
}

const columns = (db: DatabaseSync, table: string) => db.prepare(`PRAGMA table_info(${table})`).all().map((column) => String(column.name));
/** Libraries before v11 kept each session and project as one JSON document. */
export const legacyLibrary = (db: DatabaseSync) => columns(db, 'sessions').includes('metadata') || columns(db, 'projects').includes('data');

/**
 * Convert JSON session and project documents into relational rows. The caller
 * holds an IMMEDIATE transaction with foreign keys disabled: dropping the legacy
 * table must not cascade into messages, events, commits, or search data.
 * Session IDs are copied unchanged, so every child row keeps its parent.
 */
export function convertLegacyLibrary(db: DatabaseSync) {
  if (columns(db, 'sessions').includes('metadata')) {
    const before = Number(db.prepare('SELECT count(*) AS n FROM sessions').get()!.n);
    db.exec(`DROP TABLE IF EXISTS sessions_v11; ${sessionTable('sessions_v11')}; DELETE FROM linked_sessions;`);
    for (const row of iterate(db, 'SELECT id, source, native_id, metadata, imported_revision, locator FROM sessions ORDER BY rowid')) {
      let saved: Record<string, unknown> = {}, locator: Record<string, string> = {};
      try { saved = object(JSON.parse(String(row.metadata))) || {}; } catch { /* Unreadable metadata keeps identity and is re-imported. */ }
      try { locator = object(JSON.parse(String(row.locator))) as Record<string, string> || {}; } catch { /* An unreadable locator is rediscovered. */ }
      const session = { ...saved, id: String(row.id), source: String(row.source), nativeID: String(row.native_id) } as unknown as Session;
      // Both revisions were written together with imported history. Disagreement
      // (or a pending row) means no complete import is known: leave it unset.
      const imported = row.imported_revision === null ? null : String(row.imported_revision);
      writeSession(db, session, locator, imported !== null && saved.revision === imported ? imported : null, 'sessions_v11');
    }
    const after = Number(db.prepare('SELECT count(*) AS n FROM sessions_v11').get()!.n);
    const missing = Number(db.prepare('SELECT count(*) AS n FROM sessions WHERE id NOT IN (SELECT id FROM sessions_v11)').get()!.n);
    if (after !== before || missing) throw new Error(`Library upgrade could not copy every session (${after} of ${before}).`);
    db.exec('DROP TABLE sessions; ALTER TABLE sessions_v11 RENAME TO sessions;');
  }
  if (columns(db, 'projects').includes('data')) {
    db.exec(`DROP TABLE IF EXISTS projects_v11; ${projectTable('projects_v11')}; DELETE FROM project_worktrees;`);
    for (const row of iterate(db, 'SELECT id, source, data FROM projects ORDER BY rowid')) {
      let saved: Record<string, unknown> = {};
      try { saved = object(JSON.parse(String(row.data))) || {}; } catch { /* Rediscovered on the next import. */ }
      writeProject(db, { ...saved, id: String(row.id) } as unknown as Project, String(row.source), 'projects_v11');
    }
    db.exec('DROP TABLE projects; ALTER TABLE projects_v11 RENAME TO projects;');
  }
  const orphans = [...db.prepare('PRAGMA foreign_key_check(linked_sessions)').all(), ...db.prepare('PRAGMA foreign_key_check(project_worktrees)').all()];
  if (orphans.length) throw new Error('Library upgrade found links without a saved session or project.');
}
