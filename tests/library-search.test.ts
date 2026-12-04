import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionGraphStore } from '../server/store';
import { LibraryService } from '../server/library-service';
import { HistoryIndexer } from '../server/history-indexer';
import { blankMessage, blankSession } from '../server/adapters/common';

const at = Date.parse('2026-10-01T12:00:00Z');
function save(store: SessionGraphStore, id: string, text: string, revision = 'r1') {
  const candidate = { session: { ...blankSession('codex', id, '/work/app'), title: `Session ${id}`, created: at, updated: at }, revision, locator: {} };
  store.upsert(candidate);
  store.replace(candidate, [{ ...blankMessage('m0', at, 'user'), fragments: [{ kind: 'You' as const, text, time: at }], events: [] }], false);
  return candidate.session.id;
}

test('CLI and MCP search read the full-text index and never re-read messages', async (t) => {
  const store = new SessionGraphStore(':memory:');
  t.after(() => store.close());
  const service = new LibraryService(store, [], { engine: () => { throw new Error('semantic search is off'); } });
  const first = save(store, 'one', 'alpha message about invoices zephyr');
  const second = save(store, 'two', 'beta message about deploys');
  const reads: string[] = [];
  const content = store.content.bind(store);
  store.content = (id, cursor) => { reads.push(id); return content(id, cursor); };
  assert.deepEqual((await service.searchSessions('zephyr', {}, { mode: 'keyword' })).hits.map((hit) => hit.id), [first]);
  assert.deepEqual((await service.searchSessions('beta', {}, { mode: 'keyword' })).hits.map((hit) => hit.id), [second]);
  save(store, 'two', 'gamma message about deploys', 'r2');
  const result = await service.searchSessions('gamma', {}, { mode: 'keyword' });
  assert.deepEqual(result.hits.map((hit) => hit.id), [second]);
  assert.equal(result.coverage.indexed, 2); assert.equal(result.coverage.limited, false);
  assert.equal((await service.searchSessions('beta', {}, { mode: 'keyword' })).total, 0, 'replaced text is gone');
  assert.equal((await service.searchSessions('zephyr', {}, { mode: 'keyword' })).total, 1, 'unchanged sessions keep their text');
  assert.deepEqual(reads, [], 'search reads the index, not message pages');
});

test('sessions awaiting indexing still match by title, and coverage says so', async (t) => {
  const store = new SessionGraphStore(':memory:');
  t.after(() => store.close());
  const service = new LibraryService(store, [], { engine: () => { throw new Error('semantic search is off'); } });
  const id = save(store, 'pending', 'orbital mechanics notes');
  store.rebuildDerived();
  const before = await service.searchSessions('session pending', {}, { mode: 'keyword' });
  assert.deepEqual(before.hits.map((hit) => hit.id), [id]); assert.equal(before.coverage.pending, 1); assert.match(before.note, /still being indexed/);
  assert.equal(store.deriveStale(10), 1);
  assert.deepEqual((await service.searchSessions('orbital', {}, { mode: 'keyword' })).hits.map((hit) => hit.id), [id]);
});

test('one index serves every filter set', async (t) => {
  const store = new SessionGraphStore(':memory:');
  t.after(() => store.close());
  const service = new LibraryService(store, [], { engine: () => { throw new Error('semantic search is off'); } });
  save(store, 'old', 'invoice reminders for October');
  const recent = save(store, 'recent', 'invoice reminders for November');
  store.db.prepare('UPDATE sessions SET created=?, updated=? WHERE id=?').run(at + 40 * 86_400_000, at + 40 * 86_400_000, recent);
  service.warm();
  assert.equal((await service.searchSessions('invoice reminders', {}, { mode: 'keyword' })).total, 2);
  const filtered = await service.searchSessions('invoice reminders', { since: at + 30 * 86_400_000 }, { mode: 'keyword' });
  assert.deepEqual(filtered.hits.map((hit) => hit.id), [recent], 'filters narrow results from the shared index');
  assert.equal(filtered.coverage.sessions, 1);
});

test('search cursors reject ranking changes from another connection backfilling history', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sessiongraph-search-cursor-'));
  const store = new SessionGraphStore(join(directory, 'library.db'));
  let reader: LibraryService | undefined;
  try {
    for (const name of ['a', 'b', 'c']) save(store, name, 'needle');
    for (const table of ['search_sessions', 'search_messages'])
      store.db.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM messages WHERE session_id=?)`).run('codex:a');
    store.db.prepare('UPDATE timeline_coverage SET derived_version=NULL WHERE session_id=?').run('codex:a');
    reader = new LibraryService(new SessionGraphStore(store.path), []);
    reader.store.db.exec('PRAGMA query_only=ON');
    const first = await reader.searchSessions('needle', {}, { mode: 'keyword', limit: 1 });
    assert.equal(first.hits[0].id, 'codex:b'); assert.ok(first.nextCursor);
    const options = { mode: 'keyword' as const, limit: 1, cursor: first.nextCursor! };
    store.setting('preferences', { muted: true });
    assert.equal((await reader.searchSessions('needle', {}, options)).hits[0].id, 'codex:c', 'unrelated writes keep search cursors usable');
    const metadata = store.allSessions();
    assert.equal(store.deriveStale(), 1);
    assert.deepEqual(store.allSessions(), metadata);
    await assert.rejects(reader.searchSessions('needle', {}, options), { code: 'STALE_CURSOR' });
    const restarted = await reader.searchSessions('needle', {}, { mode: 'keyword', limit: 1 });
    assert.equal(restarted.hits[0].id, 'codex:a');
    assert.equal((await reader.searchSessions('needle', {}, { ...options, cursor: restarted.nextCursor! })).hits[0].id, 'codex:b');
  } finally { reader?.close(); store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('background indexing waits for imports, stops between sessions, and resumes saved progress', async (t) => {
  const store = new SessionGraphStore(':memory:');
  t.after(() => store.close());
  save(store, 'one', 'first saved history'); save(store, 'two', 'second saved history');
  store.rebuildDerived();
  const indexer = new HistoryIndexer(store, { pauseMs: 1 }), derive = store.deriveStale.bind(store);
  store.deriveStale = (limit) => { const result = derive(limit); indexer.close(); return result; };
  assert.equal(store.acquireImport(), true);
  indexer.start();
  assert.equal(indexer.status().indexed, 0, 'indexing pauses behind the import lock');
  store.releaseImport();
  await indexer.idle();
  assert.equal(indexer.status().indexed, 1);
  store.deriveStale = derive;
  const resumed = new HistoryIndexer(store);
  resumed.start(); await resumed.idle();
  assert.deepEqual(resumed.status(), { indexed: 2, total: 2, active: false });
  const checked = new HistoryIndexer(store);
  checked.start();
  assert.equal(checked.status().active, false, 'a status check with nothing to index reports idle, so clients stop polling');
  await checked.idle();
  assert.equal(store.messages('codex:one').messages[0].fragments[0].text, 'first saved history');
});

test('queued backfill rechecks concurrent indexing and deletion, then picks up newly stale history', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sessiongraph-index-queue-'));
  const store = new SessionGraphStore(join(directory, 'library.db')), writer = new SessionGraphStore(store.path);
  try {
    for (let i = 0; i < 140; i++) save(store, String(i).padStart(3, '0'), 'saved history');
    store.rebuildDerived();
    assert.equal(store.deriveStale(), 1);
    const first = store.db.prepare('SELECT session_id FROM timeline_coverage WHERE derived_version IS NOT NULL').get()!.session_id;
    assert.equal(writer.deriveStale(), 1);
    writer.db.prepare('DELETE FROM sessions WHERE id=?').run('codex:002');
    const revision = store.setting<number>('keywordRevision')!;
    assert.equal(store.deriveStale(), 1, 'the other connection indexed the next queued session');
    assert.equal(store.setting('keywordRevision'), revision, 'an already indexed queued session is not rewritten');
    assert.equal(store.deriveStale(), 1, 'a deleted queued session is skipped');
    assert.equal(store.setting('keywordRevision'), revision);
    writer.db.prepare('UPDATE timeline_coverage SET derived_version=NULL WHERE session_id=?').run(first);
    while (store.deriveStale()) { /* Drain cached work and refill from persisted coverage. */ }
    assert.deepEqual(store.derivedStatus(), { indexed: 139, total: 139 });
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM search_messages WHERE search_messages MATCH 'saved'").get()!.n, 139);
    assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { writer.close(); store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('agent result pages stay isolated across callers, filters, local imports and external purges', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-search-pages-'));
  const local = new SessionGraphStore(join(dir, 'test.db')),
    writer = new SessionGraphStore(local.path);
  const service = new LibraryService(local, []);
  try {
    const a = save(local, 'a', 'nebula'),
      b = save(local, 'b', 'nebula');
    const find = (cursor?: string) => service.findSessions('nebula', {}, { limit: 1, mode: 'keyword', cursor });
    const first = await find();
    assert.equal(first.hits[0].session.id, a);
    const next = first.nextCursor!;
    first.hits[0].session.title = 'mutated by caller';
    assert.notEqual((await find()).hits[0].session.title, first.hits[0].session.title);
    assert.equal((await find(next)).hits[0].session.id, b);
    assert.equal((await service.findSessions('nebula', { project: 'other' })).total, 0);
    writer.db.prepare('DELETE FROM sessions WHERE id=?').run(a);
    await assert.rejects(find(next), { code: 'STALE_CURSOR' });
    assert.equal((await find()).hits[0].session.id, b);
    save(local, 'b', 'galaxy', 'r2');
    assert.equal((await find()).total, 0);
  } finally {
    writer.close();
    service.close();
    await rm(dir, { recursive: true, force: true });
  }
});
