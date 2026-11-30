import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionGraphStore } from '../server/store';
import { LibraryService } from '../server/library-service';
import { blankMessage, blankSession } from '../server/adapters/common';
import { contentVersion } from '../src/search/persistence';

const at = Date.parse('2026-10-01T12:00:00Z');
function save(store: SessionGraphStore, id: string, text: string, revision = 'r1') {
  const candidate = { session: { ...blankSession('codex', id, '/work/app'), title: `Session ${id}`, created: at, updated: at }, revision, locator: {} };
  store.upsert(candidate);
  store.replace(candidate, [{ ...blankMessage('m0', at, 'user'), fragments: [{ kind: 'You' as const, text, time: at }], events: [] }], false);
  return candidate.session.id;
}

test('CLI and MCP search start from saved checkpoints and re-read only changed sessions', async (t) => {
  const store = new SessionGraphStore(':memory:');
  t.after(() => store.close());
  const service = new LibraryService(store, [], { engine: () => { throw new Error('semantic search is off'); } });
  const first = save(store, 'one', 'alpha message about invoices');
  const second = save(store, 'two', 'beta message about deploys');
  // The app's browser worker saved sampled text for the first session.
  const session = store.getSession(first)!;
  assert.ok(store.saveCheckpoint({ id: first, version: contentVersion(session), fragments: [{ kind: 'You', text: 'zephyr checkpoint text', time: at }],
    pages: 1, characters: 22, partial: false, complete: true, capped: false }, store.setting<number>('indexEpoch') || 0));
  const reads: string[] = [];
  const content = store.content.bind(store);
  store.content = (id, cursor) => { reads.push(id); return content(id, cursor); };

  assert.deepEqual((await service.searchSessions('zephyr', {}, { mode: 'keyword' })).hits.map((hit) => hit.id), [first], 'checkpoint text is searchable');
  assert.deepEqual(reads, [second], 'raw messages are read only for sessions without a checkpoint');

  reads.length = 0;
  await service.searchSessions('beta', {}, { mode: 'keyword' });
  assert.deepEqual(reads, [], 'an unchanged library reuses the index');

  save(store, 'two', 'gamma message about deploys', 'r2');
  reads.length = 0;
  const result = await service.searchSessions('gamma', {}, { mode: 'keyword' });
  assert.deepEqual(result.hits.map((hit) => hit.id), [second]);
  assert.deepEqual(reads, [second], 'a library change re-reads only the changed session');
  assert.equal((await service.searchSessions('beta', {}, { mode: 'keyword' })).total, 0, 'replaced text is gone');
  assert.equal((await service.searchSessions('zephyr', {}, { mode: 'keyword' })).total, 1, 'unchanged sessions keep their text');
});

test('warming builds one library-wide index that every filter set reuses', async (t) => {
  const store = new SessionGraphStore(':memory:');
  t.after(() => store.close());
  const service = new LibraryService(store, [], { engine: () => { throw new Error('semantic search is off'); } });
  const old = save(store, 'old', 'invoice reminders for October');
  const recent = save(store, 'recent', 'invoice reminders for November');
  store.db.prepare("UPDATE sessions SET metadata=json_set(metadata,'$.created',?,'$.updated',?) WHERE id=?").run(at + 40 * 86_400_000, at + 40 * 86_400_000, recent);
  const reads: string[] = [];
  const content = store.content.bind(store);
  store.content = (id, cursor) => { reads.push(id); return content(id, cursor); };
  service.warm();
  assert.deepEqual(reads.sort(), [old, recent].sort(), 'warm-up reads each session once');
  reads.length = 0;
  assert.equal((await service.searchSessions('invoice reminders', {}, { mode: 'keyword' })).total, 2);
  const filtered = await service.searchSessions('invoice reminders', { since: at + 30 * 86_400_000 }, { mode: 'keyword' });
  assert.deepEqual(filtered.hits.map((hit) => hit.id), [recent], 'filters narrow results from the shared index');
  assert.equal(filtered.coverage.sessions, 1);
  assert.deepEqual(reads, [], 'no filter set triggers another build');
});
