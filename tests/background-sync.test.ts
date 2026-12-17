import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { opencodeAdapter } from '../server/adapters/opencode';
import { t3CodeAdapter } from '../server/adapters/t3-code';
import { closeSqliteSnapshots } from '../server/adapters/sqlite-snapshot';
import { blankMessage, blankSession } from '../server/adapters/common';
import type { SessionAdapter } from '../server/adapters/types';
import { backgroundStatus, configureCloud } from '../server/background-cloud';
import { BackgroundSync } from '../server/background-sync';
import type { Transport } from '../server/cloud-sync';
import { runCli } from '../server/cli';
import { fingerprint } from '../server/library-query';
import { Importer } from '../server/importer';
import { LibraryService } from '../server/library-service';
import { MODEL_KEY } from '../server/semantic/model';
import { semanticVersion } from '../server/semantic/text';
import { SessionGraphStore } from '../server/store';

const all = { version: 'p'.repeat(43), mode: 'all' as const, ids: [] };

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'sessiongraph-watch-'));
  const store = new SessionGraphStore(join(root, 'library.sqlite'));
  t.after(async () => { store.close(); closeSqliteSnapshots(); await rm(root, { recursive: true, force: true }); });
  let now = Date.now();
  const checks: string[][] = [], commits: string[] = [], saved = new Map<string, string>();
  const texts = new Map<string, string[]>(), pending = new Map<string, { revision: string; source: string }>();
  const policy = { selected: ['opencode', 't3-code', 'test'], access: 'conversation' as 'paused' | 'conversation' };
  const transport: Transport = {
    async projects() { return all; },
    async check(ids) { checks.push(ids); return { projectVersion: all.version, revisions: ids.map(id => saved.get(id) ?? null), indexed: ids.map(() => null), policy }; },
    async start(input) {
      const { session: { id, source, content }, revision, previous } = input as any;
      assert.equal(content, 'conversation');
      assert.equal(previous, saved.get(id) ?? null);
      pending.set(id, { revision, source });
      return { ticket: id, uploads: [{ url: id, headers: {} }] };
    },
    async put({ url }, bytes) {
      const { entries } = JSON.parse(gunzipSync(bytes).toString());
      texts.set(pending.get(url)!.source, entries.map((entry: { text: string }) => entry.text));
    },
    async commit(ticket) {
      const { revision, source } = pending.get(ticket)!;
      saved.set(ticket, revision); commits.push(source);
      return { saved: true };
    },
  };
  function watch(adapters: SessionAdapter[], db = store) {
    const importer = new Importer(db, adapters);
    const worker = new BackgroundSync(importer, { now: () => now, transport });
    t.after(async () => { worker.close(); await worker.idle(); });
    return { worker, importer, async run(ms = 0) { now += ms; await worker.check(); await worker.idle(); } };
  }
  const enable = (semantic = false) => configureCloud(store, store.selected(), semantic, 'fixture-secret', transport.projects);
  return { root, store, transport, checks, commits, texts, saved, policy, watch, enable };
}

test('active T3 and OpenCode WALs refresh in-place replies, preserving one conversation and uploading only changes', async t => {
  const { root, store, enable, checks, commits, saved, texts, watch } = await fixture(t);
  const t3 = new DatabaseSync(join(root, 'statev2.sqlite')), oc = new DatabaseSync(join(root, 'opencode.db'));
  t.after(() => { t3.close(); oc.close(); });
  const at = 1_790_000_000_000;
  for (const db of [t3, oc]) db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
  t3.exec(`CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, default_provider TEXT, created_at TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_turn_items(turn_item_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, type TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads(thread_id TEXT, provider TEXT, payload_json TEXT);
    INSERT INTO orchestration_v2_projection_threads VALUES ('thread','p','Chat','opencode','${new Date(at).toISOString()}','${new Date(at).toISOString()}',NULL,NULL,'{}');
    INSERT INTO orchestration_v2_projection_provider_threads VALUES ('thread','opencode','{"nativeThreadRef":{"nativeId":"native","strength":"strong"}}');
    INSERT INTO orchestration_v2_projection_turn_items VALUES ('prompt','thread',1,'user_message','completed','{"text":"hello","startedAt":${at}}')`);
  oc.exec(`CREATE TABLE session_v2(id TEXT PRIMARY KEY, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE session_message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, type TEXT, seq INTEGER, data TEXT);
    CREATE TABLE event_sequence(aggregate_id TEXT PRIMARY KEY, seq INTEGER);
    INSERT INTO session_v2 VALUES ('native',${at},${at});
    INSERT INTO event_sequence VALUES ('native',1);
    INSERT INTO session_message VALUES ('prompt','native',${at},'user',1,'{"text":"hello"}')`);
  store.setting('sourcePaths', { 't3-code': root, opencode: root });
  store.setting('selected', ['t3-code', 'opencode']);
  const { run, importer, worker } = watch([t3CodeAdapter, opencodeAdapter]);
  await run();
  assert.equal(store.allSessions().length, 0);
  store.setting('autoImport', true);
  await run();
  assert.deepEqual(importer.status.errors, []);
  assert.equal(store.allSessions().length, 2);
  assert.equal(store.library([], false).sessions.length, 1);
  assert.equal(checks.length, 0, 'auto-import alone never uploads');
  await enable();
  await run();
  assert.equal(saved.size, 2);
  assert.equal(checks.length, 1);
  const revision = store.setting('importRevision');
  oc.exec(`BEGIN; INSERT INTO session_message VALUES ('reply','native',${at+1},'assistant',2,'{"content":[{"type":"text","text":"writ"}]}');
    UPDATE event_sequence SET seq=2; COMMIT`);
  await run(1000);
  assert.equal(store.setting('importRevision'), revision, 'coalesces bursts');
  await run(5000);
  assert.deepEqual(Object.keys(importer.status.timings!.sources), ['opencode']);
  assert.equal(checks.at(-1)!.length, 1);
  assert.deepEqual(texts.get('opencode'), ['hello', 'writ']);
  t3.exec(`INSERT INTO orchestration_v2_projection_turn_items VALUES ('reply','thread',2,'assistant_message','running','{"text":"writ","startedAt":${at+1}}')`);
  await run(6000);
  assert.deepEqual(texts.get('t3-code'), ['hello', 'writ']);
  oc.exec(`BEGIN; UPDATE session_message SET data='{"content":[{"type":"text","text":"written"}]}' WHERE id='reply';
    UPDATE event_sequence SET seq=3; COMMIT`);
  t3.exec(`BEGIN; UPDATE orchestration_v2_projection_turn_items SET payload_json='{"text":"written","startedAt":${at+1}}', status='completed' WHERE turn_item_id='reply';
    UPDATE orchestration_v2_projection_threads SET updated_at='${new Date(at+2).toISOString()}'; COMMIT`);
  await run(6000);
  assert.deepEqual(importer.status.errors, []);
  assert.equal(store.library([], false).sessions.length, 1);
  for (const session of store.allSessions()) {
    assert.equal(store.content(session.id).messages, 2);
    assert.deepEqual(texts.get(session.source!), ['hello', 'written']);
  }
  assert.equal(saved.size, 2);
  assert.equal(commits.length, 6);
  const refreshed = store.setting('importRevision');
  const updates = store.db.prepare("SELECT locator FROM sessions ORDER BY id").all();
  t3.exec('CREATE TABLE unrelated(id INTEGER)');
  await run(6000);
  assert.equal(importer.status.imported, 0);
  assert.deepEqual(store.db.prepare("SELECT locator FROM sessions ORDER BY id").all(), updates);
  assert.equal(store.setting('importRevision'), refreshed);
  worker.close();
  await watch([t3CodeAdapter, opencodeAdapter]).run(62000);
  assert.equal(checks.length, 4, 'durable checkpoints skip acknowledged histories on restart');
});

function source(id = 'test'): SessionAdapter {
  return { id, name: id, description: '', capabilities: opencodeAdapter.capabilities,
    async detect() { return true; },
    async discover() { return { projects: [], warnings: [], sessions: [{ session: blankSession(id, 'one'), revision: '1', locator: {} }] }; },
    async read() { return { messages: [blankMessage('prompt', 100, 'user')] }; },
  };
}

test('one process refreshes, retries offline and paused uploads, and notices vectors built after import', async t => {
  const { store, transport, checks, commits, watch, enable, policy, root } = await fixture(t);
  const other = new SessionGraphStore(store.path);
  t.after(() => other.close());
  const adapter = source();
  let discoveries = 0, indexed = 0;
  adapter.detect = async () => { discoveries++; return true; };
  const first = watch([adapter]), second = watch([adapter], other);
  store.setting('selected', ['test']);
  store.setting('semantic', { enabled: true });
  await enable(true);
  assert.doesNotMatch(JSON.stringify(backgroundStatus(store)) + JSON.stringify(store.db.prepare('SELECT * FROM settings').all()), /fixture-secret/);
  const file = (await readdir(root)).find(n => n.endsWith('.cloud'))!;
  if (process.platform !== 'win32') assert.equal((await stat(join(root, file))).mode & 0o777, 0o600);
  const check = transport.check;
  transport.index = async items => { indexed += items.length; return { indexed: items.length }; };
  transport.check = async () => { throw Error('offline'); };
  await Promise.all([first.run(), second.run()]);
  assert.equal(discoveries, 1);
  assert.match(backgroundStatus(store).cloud!.error!, /interrupted/);
  transport.check = check;
  policy.access = 'paused';
  await first.run(2000);
  assert.equal(checks.length, 0, 'backoff before retry');
  await first.run(4000);
  assert.equal(backgroundStatus(store).cloud!.blocked, 1);
  assert.equal(commits.length, 0);
  policy.access = 'conversation';
  await first.run(60000);
  assert.deepEqual(commits, ['test']);
  assert.equal(indexed, 0);
  const session = store.getSession('test:one')!;
  const vector = new Float32Array(768); vector[0] = 1;
  store.db.prepare('INSERT INTO semantic_sessions VALUES(?,?,?,?,?)').run(session.id, semanticVersion(session), MODEL_KEY, 1, 1);
  store.db.prepare('INSERT INTO semantic_chunks VALUES(?,?,?,?)').run(session.id, 0, 'hello', Buffer.from(vector.buffer));
  await first.run(60000);
  assert.equal(indexed, 1);
  assert.equal(commits.length, 1);
  await configureCloud(other, null);
  assert.equal((await readdir(root)).includes(file), false);
  first.worker.close();
  await second.run();
  assert.equal(discoveries, 4);
  assert.equal(backgroundStatus(store).cloud, null);
});

test('changes during a pass are picked up; local or remote selection cannot widen a Cloud grant, and disabling stops in-flight uploads', async t => {
  const { store, watch, checks, commits, enable, transport } = await fixture(t);
  const adapter = source();
  let version = 1, reads = 0;
  adapter.changeMarker = async () => String(version);
  adapter.discover = async () => ({ projects: [], warnings: [], sessions: [{ session: blankSession('test', 'one'), revision: String(version), locator: {} }] });
  adapter.read = async () => {
    const text = String(version);
    if (!reads++) version++;
    return { messages: [{ ...blankMessage('prompt', 1, 'user'), fragments: [{ text, time: 1, kind: 'You' }] }] };
  };
  const { run, worker } = watch([adapter, source('opencode')]);
  store.setting('selected', ['test']);
  await enable();
  store.setting('selected', ['test', 'opencode']);
  await Promise.all([run(), worker.check()]);
  assert.equal(store.allSessions().length, 2);
  assert.deepEqual(commits, ['test']);
  assert.equal(checks[0].length, 1);
  transport.put = async () => { await configureCloud(store, null); };
  await run(6000);
  assert.equal(store.content('test:one').fragments[0].text, '2');
  assert.equal(checks.length, 2);
  assert.deepEqual(commits, ['test'], 'revocation during PUT stops the commit');
  store.setting('autoImport', false);
  version++;
  await run(60000);
  assert.equal(reads, 2);
});

test('a failed sibling upload only retries the unconfirmed history after restart', async t => {
  const { store, transport, checks, watch, enable, commits } = await fixture(t);
  const adapters = [source(), source('opencode'), source('t3-code')];
  store.setting('selected', adapters.map(a => a.id));
  await enable();
  const first = watch(adapters);
  const commit = transport.commit;
  let failed: string | undefined;
  transport.commit = async ticket => {
    if (failed) return commit(ticket);
    failed = ticket;
    throw Error('connection lost');
  };
  await first.run();
  assert.equal(commits.length, 2);
  assert.match(backgroundStatus(store).cloud!.error!, /interrupted/);
  first.worker.close();
  const next = watch(adapters);
  await next.run();
  assert.deepEqual(checks[1], [failed]);
  assert.equal(commits.length, 3);
  assert.equal(backgroundStatus(store).cloud?.error, undefined);
});

test('the command line requires separate explicit consent for background uploads', async () => {
  for (const args of [['--auto'], ['--to', 'work', '--auto'], ['--to', 'work', '--no-auto', '--auto', '--yes'], ['--to', 'work', '--auto', '--source', 'codex', '--yes']]) {
    let opened = false;
    assert.equal(await runCli(['sync', '--json', ...args], {
      openLibrary: () => { opened = true; throw Error(); }, stderr() {}, stdout() {},
    }), 2);
    assert.equal(opened, false);
  }
});

test('automatic sync leaves new and unassigned projects local and picks up a changed web selection', async t => {
  const { store, root, transport, enable, watch, checks, texts } = await fixture(t);
  store.setting('selected', ['test']);
  transport.projects = async () => ({ version: all.version, mode: 'unconfigured', ids: [] });
  await assert.rejects(enable(), /Choose projects/);
  assert.equal(backgroundStatus(store).cloud, null);
  const key = (name: string) => fingerprint(['directory', join(root, name)]);
  const ids = [key('work')];
  transport.projects = async () => ({ version: all.version, mode: 'selected', ids });
  const adapter = source();
  const names = ['work', ''];
  adapter.discover = async () => ({
    projects: [], warnings: [], sessions: names.map(name => ({
      session: blankSession('test', name || 'unknown', name ? join(root, name) : ''), revision: '1', locator: {},
    })),
  });
  adapter.read = async ({ session }) => ({ messages: [{
    ...blankMessage('m', 1, 'user'), fragments: [{ text: session.nativeID!, time: 1, kind: 'You' }],
  }] });
  await enable();
  const { run } = watch([adapter]);
  await run();
  assert.deepEqual(texts.get('test'), ['work']);
  names.push('personal');
  await run(61_000);
  assert.equal(checks.length, 1);
  assert.equal(backgroundStatus(store).cloud?.blocked, 2);
  ids.push(key('personal'));
  await run(301_000);
  assert.deepEqual(texts.get('test'), ['personal']);
  assert.deepEqual(checks.map(group => group.length), [1, 1]);
});

test('revoking while a token is being verified cancels setup without leaving a secret', async t => {
  const { root, store } = await fixture(t);
  store.setting('selected', ['test']);
  await assert.rejects(configureCloud(store, [], false, 'token'), /Choose saved/);
  await assert.rejects(configureCloud(store, ['test'], false, 'token', async () => {
    await configureCloud(store, null);
    return all;
  }), /settings changed/);
  assert.equal(backgroundStatus(store).cloud, null);
  assert.equal(store.autoImportEnabled(), false);
  assert.equal((await readdir(root)).some(name => name.endsWith('.cloud')), false);
});

test('watch requires opt-in, refreshes on startup, and drains the import on shutdown', async t => {
  const { store } = await fixture(t);
  const stop = new AbortController();
  const adapter = source();
  const read = adapter.read;
  adapter.read = async candidate => { stop.abort(); return read(candidate); };
  const watch = () => runCli(['watch'], {
    openLibrary: () => new LibraryService(new SessionGraphStore(store.path), [adapter]),
    signal: stop.signal, stdout() {}, stderr() {},
  });
  store.setting('selected', ['test']);
  assert.equal(await watch(), 2);
  store.setting('autoImport', true);
  assert.equal(await watch(), 0);
  assert.equal(store.content('test:one').messages, 1);
  assert.equal(store.importActive(), false);
  assert.equal(store.setting('backgroundOwner'), undefined);
});
