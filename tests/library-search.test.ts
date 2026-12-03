import test from 'node:test';
import assert from 'node:assert/strict';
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
  assert.equal(store.messages('codex:one').messages[0].fragments[0].text, 'first saved history');
});
