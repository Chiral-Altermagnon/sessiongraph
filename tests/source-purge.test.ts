import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, symlink, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionGraphStore } from '../server/store';
import { LibraryService } from '../server/library-service';
import { blankMessage, blankSession } from '../server/adapters/common';
import type { SessionAdapter } from '../server/adapters/types';
import { eventFor } from '../server/events';
import { saveHandoff } from '../server/handoff';
import { removePurgeHandoffs } from '../server/purge-handoffs';
import { contentVersion } from '../src/search/persistence';
import { agentQueries } from '../server/agent-queries';
import { runCli } from '../server/cli';
import { codexAdapter } from '../server/adapters/codex';

const adapter = (id: string): SessionAdapter => ({ id, name: id, description: 'Synthetic fixture', capabilities: { history: true, files: true, forks: true, children: true },
  async detect() { throw new Error('Purge must not discover native history'); },
  async discover() { throw new Error('Purge must not import'); }, async read() { throw new Error('Purge must not read sources'); } });

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'sessiongraph-purge-'));
  const store = new SessionGraphStore(join(directory, 'sessiongraph.sqlite'));
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const service = new LibraryService(store, ['codex', 'claude-code', 't3-code'].map(adapter));
  return { directory, store, service };
}

function seed(store: SessionGraphStore, source: string, nativeID = 'one', projectID = `${source}:project`) {
  const candidate = { session: { ...blankSession(source, nativeID, '/synthetic/project'), projectID, created: 100 },
    revision: 'r1', locator: {}, pullRequests: [{ host: 'github.com', repository: 'synthetic/repo', number: 1, url: 'https://github.com/synthetic/repo/pull/1', source: 'manual' as const }] };
  const prompt = { ...blankMessage('prompt', 200, 'user'), fragments: [{ kind: 'You' as const, text: 'Synthetic moonstone request', time: 200 }] };
  const execution = blankMessage('execution', 300, 'tool');
  execution.events = [eventFor(execution, 'execution', 'tool_result', 'command execution', '', {
    nativeType: 'command_execution', input: 'git commit -m Save', output: '[main abc1234] Save', cwd: '/synthetic/project', status: 'completed', exitCode: 0,
  })];
  store.db.prepare('INSERT OR IGNORE INTO projects VALUES (?,?,?)').run(projectID, source, JSON.stringify({ id: projectID, name: source }));
  store.upsert(candidate); store.replace(candidate, [prompt, execution], false);
  store.recordSource(source);
  const record = { id: candidate.session.id, version: contentVersion(store.getSession(candidate.session.id)!), fragments: [{ kind: 'You' as const, text: 'moonstone', time: 200 }],
    pages: 1, characters: 9, partial: false, complete: true, capped: false };
  assert.equal(store.saveCheckpoint(record, store.setting<number>('indexEpoch') || 0), true);
  return { id: candidate.session.id, candidate, record };
}

function snapshot(store: SessionGraphStore) {
  return Object.fromEntries(['settings', 'sources', 'projects', 'sessions', 'messages', 'timeline_items', 'timeline_coverage', 'session_commits', 'session_pull_requests', 'search_cache', 'import_lock']
    .map(table => [table, store.db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()]));
}

test('source purge previews then atomically deletes only native-owned history and all dependent records', async t => {
  const { directory, store, service } = await fixture(t);
  await service.setupSources(['codex', 'claude-code', 't3-code'], { autoImport: true });
  store.setting('sourcePaths', { codex: '/synthetic/codex', 'claude-code': '/synthetic/claude' });
  store.setting('preferences', { muted: true }); store.setting('publishing', { timestamps: false });
  const codex = seed(store, 'codex'), claude = seed(store, 'claude-code'), t3 = seed(store, 't3-code');
  const t3Session = store.getSession(t3.id)!; t3Session.linkedSessionIDs = [codex.id];
  store.db.prepare('UPDATE sessions SET metadata=? WHERE id=?').run(JSON.stringify(t3Session), t3.id);
  const handoff = await saveHandoff(store.handoff(codex.id), directory);
  const otherHandoff = await saveHandoff(store.handoff(claude.id), directory);
  const before = snapshot(store);
  const preview = service.purgeSources(['codex', 'codex'], { dryRun: true });
  assert.deepEqual(preview.sources, ['codex']); assert.equal(preview.dryRun, true); assert.deepEqual(preview.warnings, []);
  assert.deepEqual(preview.deleted, { sessions: 1, messages: 2, events: 2, commits: 1, pullRequests: 1, searchCheckpoints: 1, semanticSessions: 0, projects: 1, handoffFiles: 1 });
  assert.deepEqual(snapshot(store), before);
  assert.ok(await readFile(handoff.path, 'utf8'));
  // Query-only readers must observe deletion and invalidate their in-memory index.
  const reader = new SessionGraphStore(store.path), queries = new LibraryService(reader, []);
  t.after(() => reader.close());
  reader.db.exec('PRAGMA query_only=ON');
  assert.ok((await queries.searchSessions('moonstone', { raw: true })).hits.some(hit => hit.id === codex.id));
  const result = service.purgeSources(['codex'], { confirmed: true });
  assert.deepEqual(result.deleted, preview.deleted); assert.deepEqual(result.warnings, []);
  assert.equal(result.dryRun, false);
  assert.deepEqual(store.selected(), ['claude-code', 't3-code']);
  assert.deepEqual(store.setting('sourcePaths'), { 'claude-code': '/synthetic/claude' });
  assert.equal(store.autoImportEnabled(), true);
  assert.deepEqual(store.setting('preferences'), { muted: true }); assert.deepEqual(store.setting('publishing'), { timestamps: false });
  assert.equal(store.getSession(codex.id), undefined);
  assert.deepEqual(store.getSession(t3.id), t3Session, 'provider linkage does not authorize deleting T3 history');
  assert.ok(store.getSession(claude.id));
  for (const [table, column] of [['messages', 'session_id'], ['timeline_items', 'session_id'], ['timeline_coverage', 'session_id'], ['session_commits', 'session_id'], ['session_pull_requests', 'session_id'], ['search_cache', 'id']]) {
    assert.equal(store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column}=?`).get(codex.id)!.n, 0);
  }
  assert.equal(store.db.prepare('SELECT * FROM sources WHERE id=?').get('codex'), undefined);
  assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(), []);
  await assert.rejects(readFile(handoff.path), { code: 'ENOENT' }); assert.ok(await readFile(otherHandoff.path, 'utf8'));
  assert.equal((await queries.searchSessions('moonstone', { raw: true })).hits.some(hit => hit.id === codex.id), false);
  assert.throws(() => agentQueries.find(query => query.name === 'list_messages')!.call(queries, { id: codex.id }), { code: 'NOT_FOUND' });
  await assert.rejects(service.importSessions(['codex']), { code: 'INVALID_ARGUMENT' });
  assert.equal(store.saveCheckpoint(codex.record, 0), false);
  assert.equal(service.purgeSources(['codex'], { confirmed: true }).deleted.sessions, 0, 'retry is idempotent');
});

test('purge validates scope and confirmation, honors import locks, and rolls back before touching files on failure', async t => {
  const { directory, store, service } = await fixture(t);
  await service.setupSources(['codex']);
  const { id } = seed(store, 'codex');
  const handoff = await saveHandoff(store.handoff(id), directory), before = snapshot(store);
  for (const [ids, options] of [
    [[], { confirmed: true }], [['codex'], {}], [['unknown'], { confirmed: true }],
    [['codex'], { all: true, confirmed: true }], [['codex'], { dryRun: true, confirmed: true }],
  ] as const) assert.throws(() => service.purgeSources([...ids], options), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(snapshot(store), before);
  service.importer.status.running = true;
  assert.throws(() => service.purgeSources(['codex'], { dryRun: true }), { code: 'IMPORT_BUSY' });
  service.importer.status.running = false;
  const other = new SessionGraphStore(store.path);
  try {
    assert.equal(other.acquireImport(), true);
    assert.throws(() => service.purgeSources(['codex'], { confirmed: true }), { code: 'IMPORT_BUSY' });
    other.releaseImport();
  } finally { other.close(); }
  store.db.exec("CREATE TRIGGER fail_purge BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT,'synthetic deletion failure'); END");
  assert.throws(() => service.purgeSources(['codex'], { confirmed: true }), /synthetic deletion failure/);
  assert.deepEqual(snapshot(store), before); assert.ok(await readFile(handoff.path, 'utf8'));
  store.db.exec('DROP TRIGGER fail_purge');
  assert.equal(service.purgeSources(['codex'], { confirmed: true }).deleted.sessions, 1);
});

test('purge all includes retired and deselected sources, but preserves projects still referenced by another source', async t => {
  const { store, service } = await fixture(t);
  const codex = seed(store, 'codex', 'one', 'shared-project');
  seed(store, 'claude-code', 'one', 'shared-project'); seed(store, 'warp');
  assert.equal(service.purgeSources(['codex'], { confirmed: true }).deleted.projects, 0);
  assert.equal(store.getSession(codex.id), undefined);
  assert.ok(store.db.prepare('SELECT id FROM projects WHERE id=?').get('shared-project'));
  // Target a no-longer-registered source by its persisted ownership.
  assert.equal(service.purgeSources(['warp'], { dryRun: true }).deleted.sessions, 1);
  const all = service.purgeSources([], { all: true, confirmed: true });
  assert.ok(all.sources.includes('warp'));
  assert.equal(all.deleted.sessions, 2);
  assert.deepEqual(store.selected(), []);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM sessions').get()!.n, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM projects').get()!.n, 0);
});

test('purge finds older handoff revisions and retries file cleanup without sessions; skips links and malformed documents', async t => {
  const { directory, store, service } = await fixture(t);
  const { id } = seed(store, 'codex');
  const first = await saveHandoff(store.handoff(id), directory);
  const changed = store.handoff(id); changed.session.title = 'An older generated revision';
  const second = await saveHandoff(changed, directory);
  const interrupted = join(directory, 'handoffs', '.12345678-1234-4321-1234-123456789abc.tmp');
  await writeFile(interrupted, await readFile(first.path));
  const unknown = join(directory, 'handoffs', `${'a'.repeat(64)}.md`);
  await writeFile(unknown, 'Not a generated handoff');
  const result = service.purgeSources(['codex'], { confirmed: true });
  assert.equal(result.deleted.handoffFiles, 3); assert.equal(result.warnings.length, 1);
  await assert.rejects(readFile(first.path), { code: 'ENOENT' }); await assert.rejects(readFile(second.path), { code: 'ENOENT' });
  await assert.rejects(readFile(interrupted), { code: 'ENOENT' });
  assert.equal(await readFile(unknown, 'utf8'), 'Not a generated handoff');
  await rm(unknown);
  // A retry can clean a previously inaccessible generated file without DB rows.
  const delayed = await saveHandoff(changed, directory);
  assert.equal(service.purgeSources(['codex'], { confirmed: true }).deleted.handoffFiles, 1);
  await assert.rejects(readFile(delayed.path), { code: 'ENOENT' });
  const failed = removePurgeHandoffs([join(directory, 'handoffs')]);
  assert.equal(failed.removed, 0); assert.equal(failed.warnings.length, 1);
  if (process.platform !== 'win32') {
    const outside = join(directory, 'outside'); await mkdir(outside);
    const retained = await saveHandoff(changed, outside);
    const fileLink = join(directory, 'handoffs', `${'c'.repeat(64)}.md`);
    await symlink(retained.path, fileLink);
    const fileSkipped = service.purgeSources(['codex'], { confirmed: true });
    assert.equal(fileSkipped.deleted.handoffFiles, 0); assert.equal(fileSkipped.warnings.length, 1);
    assert.ok(await readFile(retained.path, 'utf8'));
    await rm(join(directory, 'handoffs'), { recursive: true });
    await symlink(join(outside, 'handoffs'), join(directory, 'handoffs'));
    const linked = service.purgeSources(['codex'], { confirmed: true });
    assert.equal(linked.deleted.handoffFiles, 0); assert.equal(linked.warnings.length, 1);
    assert.ok(await readFile(retained.path, 'utf8'));
  }
});

test('in-flight handoff writes cannot recreate purged content or accept a stale epoch after reimport', async t => {
  const { directory, store, service } = await fixture(t);
  const { id } = seed(store, 'codex');
  const pending = saveHandoff(store.handoff(id), directory, store);
  service.purgeSources(['codex'], { confirmed: true });
  seed(store, 'codex');
  await assert.rejects(pending, { code: 'STALE_CURSOR' });
  assert.deepEqual(await readdir(join(directory, 'handoffs')), []);
});

test('native Codex history stays byte-identical and re-enabling imports restores the saved copy', async t => {
  const { directory, store } = await fixture(t), home = join(directory, 'native-codex');
  await mkdir(join(home, 'sessions'), { recursive: true });
  const native = join(home, 'sessions', 'fixture.jsonl');
  const text = [
    { type: 'session_meta', timestamp: '2026-11-01T10:00:00Z', payload: { id: 'native-fixture', cwd: directory } },
    { type: 'response_item', timestamp: '2026-11-01T10:01:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Synthetic native request' }] } },
  ].map(row => JSON.stringify(row)).join('\n');
  await writeFile(native, text);
  const service = new LibraryService(store, [codexAdapter]);
  await service.setupSources(['codex'], { path: home });
  assert.equal((await service.importSessions()).imported, 1);
  const checkpoint = { id: 'codex:native-fixture', version: contentVersion(store.getSession('codex:native-fixture')!), fragments: [], pages: 1, characters: 0, complete: true, partial: false, capped: false };
  assert.equal(store.saveCheckpoint(checkpoint, 0), true);
  service.purgeSources(['codex'], { confirmed: true });
  assert.equal(await readFile(native, 'utf8'), text); assert.deepEqual(store.setting('sourcePaths'), {});
  await service.setupSources(['codex'], { path: home });
  assert.equal((await service.importSessions()).imported, 1);
  assert.equal(store.saveCheckpoint(checkpoint, 0), false, 'a pre-purge client cannot repopulate checkpoints after reimport');
  assert.equal(store.saveCheckpoint(checkpoint, store.setting<number>('indexEpoch')!), true);
});

test('retired-source handoff cleanup remains retryable after its database rows are gone', async t => {
  const { directory, store, service } = await fixture(t);
  const { id } = seed(store, 'warp'), snapshot = store.handoff(id);
  service.purgeSources(['warp'], { confirmed: true });
  const handoff = await saveHandoff(snapshot, directory);
  assert.equal(service.purgeSources(['warp'], { confirmed: true }).deleted.handoffFiles, 1);
  await assert.rejects(readFile(handoff.path), { code: 'ENOENT' });
});

test('CLI purge requires explicit confirmation, supports cancellation and previews, and reports cleanup warnings', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sessiongraph-purge-cli-')), path = join(directory, 'sessiongraph.sqlite');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const initial = new SessionGraphStore(path); seed(initial, 'codex'); initial.setting('selected', ['codex']); initial.close();
  const run = async (args: string[], confirm?: (message: string) => Promise<boolean>) => {
    let out = '', err = '';
    const code = await runCli(['sources', 'purge', ...args], { stdout: text => out += text, stderr: text => err += text, confirm,
      openLibrary: () => new LibraryService(new SessionGraphStore(path), [adapter('codex')]) });
    return { code, out, err };
  };
  for (const args of [['codex', '--json'], ['--yes', '--json'], ['codex', '--all', '--yes', '--json'], ['codex', '--dry-run', '--yes', '--json']]) {
    const result = await run(args); assert.equal(result.code, 2); assert.equal(JSON.parse(result.out).error.code, 'INVALID_ARGUMENT');
  }
  const preview = await run(['codex', '--dry-run', '--json']);
  assert.equal(preview.code, 0); assert.equal(JSON.parse(preview.out).data.deleted.sessions, 1);
  const declined = await run(['codex'], async prompt => { assert.match(prompt, /Permanently purge/); return false; });
  assert.equal(declined.code, 0); assert.match(declined.out, /cancelled/); assert.match(declined.err, /Would purge/);
  const removed = await run(['codex'], async () => true);
  assert.equal(removed.code, 0); assert.match(removed.out, /Purged sources: codex/);
  const repeated = await run(['codex', '--yes', '--json']);
  assert.equal(repeated.code, 0); assert.equal(JSON.parse(repeated.out).data.deleted.sessions, 0);
  await mkdir(join(directory, 'handoffs'), { recursive: true });
  await writeFile(join(directory, 'handoffs', `${'b'.repeat(64)}.md`), 'Unidentifiable handoff');
  const partial = await run(['--all', '--yes', '--json']);
  assert.equal(partial.code, 1); assert.equal(JSON.parse(partial.out).data.warnings.length, 1);
});
