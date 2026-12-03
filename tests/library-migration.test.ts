import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionGraphStore } from '../server/store';
import { LibraryService } from '../server/library-service';
import { runCli } from '../server/cli';
import { Importer } from '../server/importer';
import { blankMessage, blankSession } from '../server/adapters/common';
import { messageEvent } from '../server/events';
import { anthropicUsage } from '../server/usage';
import { pendingCommits } from '../server/commit-store';
import type { Candidate, ImportedMessage, SessionAdapter } from '../server/adapters/types';
import type { Project, Session } from '@sessiongraph/core/types';

const CHILD_TABLES = ['messages', 'message_variants', 'timeline_items', 'timeline_coverage', 'session_commits', 'session_pull_requests', 'semantic_sessions', 'semantic_topics'];
const counts = (db: DatabaseSync) => Object.fromEntries(CHILD_TABLES.map((table) => [table, Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n)]));
const legacyColumns = (db: DatabaseSync) => columns(db, 'sessions').includes('metadata') || columns(db, 'projects').includes('data');
const columns = (db: DatabaseSync, table: string) => db.prepare(`PRAGMA table_info(${table})`).all().map((column) => String(column.name));

function history(i: number): ImportedMessage[] {
  const prompt = blankMessage('prompt', 1_767_225_600_000 + i * 60_000, 'user');
  prompt.fragments.push({ kind: 'You', text: `Synthetic request ${i}`, time: prompt.time });
  prompt.events = [messageEvent(prompt, prompt.fragments[0].text)];
  const reply = blankMessage('reply', prompt.time + 30_000, 'assistant');
  reply.fragments.push({ kind: 'Assistant', text: 'Synthetic reply', time: reply.time });
  reply.events = [messageEvent(reply, 'Synthetic reply')];
  if (i % 2) reply.usage = anthropicUsage({ input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 1 }, `response-${i}`);
  return [prompt, reply];
}
function candidates(): Candidate[] {
  const root = { ...blankSession('codex', 'root', '/synthetic/repo'), title: 'Root', created: 1_767_225_600_000, updated: 1_767_225_660_000.5, model: 'gpt', provider: 'openai', agent: 'build' };
  const child: Session = { ...blankSession('codex', 'child', '/synthetic/repo'), title: 'Child', created: 1_767_225_700_000, updated: 1_767_225_700_000, parentID: root.id, origin: 'automated' };
  const fork: Session = { ...blankSession('codex', 'fork', '/synthetic/repo'), title: 'Fork', created: 1_767_225_800_000, updated: 1_767_225_800_000, forkID: root.id, nativeResume: true, archived: true, outcome: 'completed' };
  const thread: Session = { ...blankSession('t3-code', 'thread', '/synthetic/repo'), title: 'Thread', created: 1_767_225_900_000, updated: 1_767_225_900_000, linkedSessionIDs: [child.id, root.id] };
  return [root, child, fork, thread].map((session, i) => ({ session, revision: `r${i}`, locator: { path: `/synthetic/${i}.jsonl` },
    pullRequests: i ? [] : [{ host: 'github.com', repository: 'synthetic/repo', number: 7, url: 'https://github.com/synthetic/repo/pull/7', source: 'manual' as const }] }));
}

/** A v10 library: the same saved history, with sessions and projects stored as JSON documents. */
async function v10Library() {
  const dir = await mkdtemp(join(tmpdir(), 'sessiongraph-v11-')), path = join(dir, 'sessiongraph.sqlite');
  const store = new SessionGraphStore(path), seeded = candidates();
  seeded.forEach((c, i) => { store.upsert(c); store.replace(c, history(i), false); });
  store.saveProjects([{ id: 'codex:/synthetic/repo', name: 'repo', directory: '/synthetic/repo', worktrees: ['/synthetic/repo', '/synthetic/repo-wt'] }], 'codex');
  const id = seeded[0].session.id;
  store.db.prepare("INSERT INTO semantic_sessions VALUES (?, 'v', 'model', 1, 1)").run(id);
  store.db.prepare("INSERT INTO semantic_topics VALUES (?, 1, 'synthetic')").run(id);
  const sessions = store.allSessions(), projects = store.library([], false).projects, children = counts(store.db);
  const revisions = new Map(store.db.prepare('SELECT id, revision FROM sessions').all().map((row) => [String(row.id), row.revision]));
  store.close();
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA foreign_keys=OFF; BEGIN;
    CREATE TABLE legacy_sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, native_id TEXT NOT NULL,
      metadata TEXT NOT NULL, imported_revision TEXT, locator TEXT NOT NULL, UNIQUE(source, native_id));
    CREATE TABLE legacy_projects (id TEXT PRIMARY KEY, source TEXT NOT NULL, data TEXT NOT NULL);`);
  const insert = db.prepare('INSERT INTO legacy_sessions VALUES (?,?,?,?,?,?)');
  sessions.forEach((session, i) => insert.run(session.id, session.source!, session.nativeID!, JSON.stringify(session), revisions.get(session.id) ?? null, JSON.stringify(seeded[i].locator)));
  const legacy = (nativeID: string, metadata: unknown, imported: string | null) =>
    insert.run(`edge:${nativeID}`, 'edge', nativeID, typeof metadata === 'string' ? metadata : JSON.stringify(metadata), imported, '{"path":"/edge"}');
  legacy('fractional', { ...blankSession('edge', 'fractional'), created: 1_767_225_600_000.25, updated: 1_767_225_600_001.75, revision: 'r9', origin: 'automated',
    linkedSessionIDs: ['codex:a', 'codex:a', 7, 'codex:b'], coverage: { history: 'complete', importedAt: 5 }, commits: pendingCommits(),
    activity: { firstMessageAt: null, lastMessageAt: null, userMessages: 0, untimedUserMessages: 0 },
    usage: { total: null, input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null, tool: null, inputIncludesCache: null, outputIncludesReasoning: null,
      cost: 0.5, costEstimated: true, source: 'session', partial: true, reportedMessages: 0, missingMessages: 2 } }, 'r9');
  legacy('pending', { ...blankSession('edge', 'pending'), revision: '', coverage: { history: 'pending' }, commits: pendingCommits(), linkedSessionIDs: [] }, null);
  legacy('mismatch', { ...blankSession('edge', 'mismatch'), revision: 'a', coverage: { history: 'complete', importedAt: 1 } }, 'b');
  legacy('unreadable', 'not json', 'r1');
  legacy('malformed', { title: 42, created: 'yesterday', archived: 'yes', origin: 'robot', tokens: 'many', coverage: { history: 'weird' }, commits: { state: 'nope' } }, null);
  const project = db.prepare('INSERT INTO legacy_projects VALUES (?,?,?)');
  for (const p of projects) project.run(p.id, 'codex', JSON.stringify(p));
  project.run('edge:no-worktrees', 'edge', JSON.stringify({ id: 'edge:no-worktrees', name: 'Edge', directory: '/edge' }));
  project.run('edge:unreadable', 'edge', '{');
  db.exec(`DROP TABLE sessions; ALTER TABLE legacy_sessions RENAME TO sessions; CREATE INDEX sessions_source ON sessions(source);
    DROP TABLE projects; ALTER TABLE legacy_projects RENAME TO projects; DROP TABLE linked_sessions; DROP TABLE project_worktrees;
    DROP TRIGGER search_sessions_delete; DROP TRIGGER search_messages_delete; DROP TABLE search_terms; DROP TABLE search_sessions; DROP TABLE search_messages;
    DROP TABLE message_facts; DROP TABLE usage_records; DROP TABLE tool_calls; DROP TABLE file_changes; DROP TABLE turns; DROP TABLE todos; DROP TABLE attachments; DROP TABLE blobs;
    ALTER TABLE timeline_coverage DROP COLUMN derived_version;
    CREATE TABLE search_cache (id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, data TEXT NOT NULL, characters INTEGER NOT NULL DEFAULT 0);
    INSERT INTO search_cache VALUES ('${id}', '{"saved":true}', 10);
    PRAGMA user_version=10; COMMIT;`);
  assert.deepEqual(counts(db), children, 'fixture keeps its history');
  db.close();
  return { dir, path, seeded, sessions, projects, children };
}

test('v10 libraries become relational without losing a session field, project, or history row', async () => {
  const { dir, path, seeded, sessions, projects, children } = await v10Library();
  try {
    let store = new SessionGraphStore(path);
    const db = store.db;
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 12);
    assert.equal(columns(db, 'sessions').includes('metadata'), false);
    assert.equal(columns(db, 'projects').includes('data'), false);
    assert.equal(db.prepare('PRAGMA foreign_keys').get()!.foreign_keys, 1, 'foreign keys are restored after the upgrade');
    assert.deepEqual(counts(db), children, 'no message, event, commit, checkpoint or embedding was cascaded away');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='search_cache'").get(), undefined, 'sampled checkpoints are superseded');
    // Derived facts and the keyword index fill from saved history, never from sources.
    assert.deepEqual(store.derivedStatus(), { indexed: 0, total: seeded.length });
    assert.equal(store.deriveStale(100), seeded.length);
    assert.deepEqual(store.derivedStatus(), { indexed: seeded.length, total: seeded.length });
    assert.equal(Number(db.prepare('SELECT count(*) AS n FROM turns').get()!.n), seeded.length, 'each seeded session has one prompt');
    assert.equal(Number(db.prepare("SELECT count(*) AS n FROM search_messages WHERE search_messages MATCH 'synthetic'").get()!.n), seeded.length * 2);
    for (const session of sessions) assert.deepEqual(store.getSession(session.id), session);
    assert.deepEqual(store.getSession(seeded[3].session.id)!.linkedSessionIDs, [seeded[1].session.id, seeded[0].session.id], 'link order is kept');
    assert.equal(store.revision(seeded[0].session.id), 'r0');

    const fractional = store.getSession('edge:fractional')!;
    assert.equal(fractional.created, 1_767_225_600_000.25); assert.equal(fractional.updated, 1_767_225_600_001.75);
    assert.deepEqual(fractional.linkedSessionIDs, ['codex:a', 'codex:b'], 'duplicate and non-string links are dropped');
    assert.equal(fractional.usage!.costEstimated, true); assert.equal(fractional.usage!.total, null, 'unknown usage stays unknown');
    assert.deepEqual(fractional.activity, { firstMessageAt: null, lastMessageAt: null, userMessages: 0, untimedUserMessages: 0 });
    const pending = store.getSession('edge:pending')!;
    assert.equal(pending.revision, ''); assert.equal(store.revision(pending.id), null);
    assert.deepEqual(pending.linkedSessionIDs, [], 'a recorded empty link list is not the same as none recorded');
    assert.equal(store.getSession('edge:mismatch')!.linkedSessionIDs, undefined);
    assert.equal(pending.activity, undefined); assert.equal(pending.usage, undefined);
    assert.equal(store.revision('edge:mismatch'), null, 'disagreeing revisions are re-imported, never trusted');
    const unreadable = store.getSession('edge:unreadable')!;
    assert.deepEqual([unreadable.source, unreadable.nativeID, unreadable.coverage], ['edge', 'unreadable', undefined], 'identity survives; history is re-imported');
    const malformed = store.getSession('edge:malformed')!;
    assert.deepEqual([malformed.title, malformed.created, malformed.archived, malformed.origin, malformed.tokens], ['', 0, false, undefined, null]);
    assert.deepEqual(malformed.coverage, { history: 'pending' });
    assert.deepEqual(malformed.commits, { version: 0, state: 'pending', count: null, note: '' });
    const upgraded = new Map(store.library([], false).projects.map((p) => [p.id, p]));
    for (const p of projects) assert.deepEqual(upgraded.get(p.id), p);
    assert.deepEqual(upgraded.get('edge:no-worktrees'), { id: 'edge:no-worktrees', name: 'Edge', directory: '/edge', worktrees: [] } satisfies Project);
    assert.ok(upgraded.has('edge:unreadable'));

    // Reopening is a no-op, and the importer's unchanged path neither rereads nor rewrites.
    store.close(); store = new SessionGraphStore(path);
    for (const session of sessions) assert.deepEqual(store.getSession(session.id), session);
    let reads = 0;
    const adapter: SessionAdapter = { id: 'codex', name: 'Codex', description: '', capabilities: { history: true, files: false, children: true, forks: true },
      async detect() { return true; }, async discover() { return { sessions: seeded.slice(0, 3).map((c) => structuredClone(c)), projects: [], warnings: [] }; },
      async read() { reads++; return { messages: [] }; } };
    store.db.exec(`CREATE TEMP TABLE writes (name TEXT);
      CREATE TEMP TRIGGER session_updates AFTER UPDATE ON sessions BEGIN INSERT INTO writes VALUES ('sessions'); END;
      CREATE TEMP TRIGGER link_inserts AFTER INSERT ON linked_sessions BEGIN INSERT INTO writes VALUES ('links'); END;`);
    const importer = new Importer(store, [adapter]); importer.start(['codex']); await importer.settled();
    assert.equal(reads, 0); assert.equal(importer.status.unchanged, 3);
    assert.deepEqual(store.db.prepare('SELECT name FROM writes').all(), [], 'unchanged sessions are not rewritten');
    store.close();
  } finally { await rm(dir, { recursive: true }); }
});

test('a failed upgrade rolls back to the intact v10 library and succeeds on the next launch', async () => {
  const { dir, path, sessions, children } = await v10Library();
  try {
    const db = new DatabaseSync(path);
    db.exec(`CREATE TABLE linked_sessions (session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, linked_session_id TEXT NOT NULL,
      position INTEGER NOT NULL, PRIMARY KEY (session_id, linked_session_id)) WITHOUT ROWID;
      CREATE TRIGGER interrupt BEFORE INSERT ON linked_sessions BEGIN SELECT RAISE(ABORT, 'interrupted upgrade'); END;`);
    db.close();
    assert.throws(() => new SessionGraphStore(path), /interrupted upgrade/);
    let output = '';
    assert.equal(await runCli(['upgrade', '--data-dir', dir, '--json'], { stdout: text => output += text }), 1);
    assert.equal(JSON.parse(output).error.code, 'OPERATION_FAILED');
    assert.equal(JSON.parse(output).data, undefined);
    const after = new DatabaseSync(path);
    assert.equal(after.prepare('PRAGMA user_version').get()!.user_version, 10);
    assert.ok(columns(after, 'sessions').includes('metadata'), 'legacy documents are untouched');
    assert.equal(Number(after.prepare('SELECT count(*) AS n FROM sessions').get()!.n), sessions.length + 5);
    assert.deepEqual(counts(after), children);
    assert.equal(after.prepare("SELECT name FROM sqlite_master WHERE name='sessions_v11'").get(), undefined);
    after.exec('DROP TRIGGER interrupt'); after.close();
    const store = new SessionGraphStore(path);
    try {
      for (const session of sessions) assert.deepEqual(store.getSession(session.id), session);
      assert.deepEqual(counts(store.db), children);
    } finally { store.close(); }
  } finally { await rm(dir, { recursive: true }); }
});

test('new libraries start relational, and purge previews use the project index', () => {
  const store = new SessionGraphStore(':memory:');
  try {
    assert.equal(store.db.prepare('PRAGMA user_version').get()!.user_version, 12);
    assert.equal(legacyColumns(store.db), false);
    const plan = store.db.prepare('EXPLAIN QUERY PLAN SELECT 1 FROM projects WHERE NOT EXISTS (SELECT 1 FROM sessions WHERE sessions.project_id=projects.id)').all().map((row) => String(row.detail)).join(' ');
    assert.match(plan, /sessions_project/);
  } finally { store.close(); }
});

test('CLI upgrade migrates a selected v10 library, finishes indexing, and is repeatable without source access', async () => {
  const { dir, path, sessions, children, seeded } = await v10Library();
  const source: SessionAdapter = { id: 'codex', name: 'Codex', description: '', capabilities: { history: true, files: false, children: true, forks: true },
    async detect() { throw new Error('Upgrade must use saved history'); },
    async discover() { throw new Error('Upgrade must use saved history'); },
    async read() { throw new Error('Upgrade must use saved history'); } };
  const run = async (json = true) => {
    let out = '', err = '';
    const code = await runCli(['upgrade', '--data-dir', dir, ...(json ? ['--json'] : [])], {
      stdout: text => out += text, stderr: text => err += text,
      openLibrary: file => { assert.equal(file, path); return new LibraryService(new SessionGraphStore(file), [source]); },
    });
    return { code, out, err };
  };
  try {
    const first = await run();
    assert.equal(first.code, 0); assert.equal(first.err, '');
    assert.deepEqual(JSON.parse(first.out), { schemaVersion: 1, command: 'upgrade',
      data: { fromVersion: 10, toVersion: 12, indexed: seeded.length, total: seeded.length } });
    const store = new SessionGraphStore(path);
    let revision: unknown;
    try {
      for (const session of sessions) assert.deepEqual(store.getSession(session.id), session);
      assert.deepEqual(counts(store.db), children);
      assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(), []);
      assert.equal(store.db.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
      assert.equal(Number(store.db.prepare("SELECT count(*) AS n FROM search_messages WHERE search_messages MATCH 'synthetic'").get()!.n), seeded.length * 2);
      revision = store.setting('keywordRevision');
    } finally { store.close(); }
    const second = await run();
    assert.equal(second.code, 0); assert.equal(second.err, '');
    assert.deepEqual(JSON.parse(second.out).data, { fromVersion: 12, toVersion: 12, indexed: seeded.length, total: seeded.length });
    const human = await run(false);
    assert.equal(human.code, 0); assert.match(human.out, /Library schema 12 is current\.\n4 of 4 sessions indexed\./);
    const current = new SessionGraphStore(path);
    try { assert.equal(current.setting('keywordRevision'), revision, 'completed upgrades leave the index intact'); }
    finally { current.close(); }
  } finally { await rm(dir, { recursive: true }); }
});
