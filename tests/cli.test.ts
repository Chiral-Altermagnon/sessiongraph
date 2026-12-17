import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, cp, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { SessionGraphStore } from '../server/store';
import { LibraryService } from '../server/library-service';
import { Importer } from '../server/importer';
import { blankMessage, blankSession } from '../server/adapters/common';
import { codexAdapter } from '../server/adapters/codex';
import { createCursorAdapter } from '../server/adapters/cursor';
import { databaseHarnessAdapters } from '../server/adapters/harness-databases';
import { claudeAdapter } from '../server/adapters/claude';
import { qwenAdapter } from '../server/adapters/qwen';
import { resumeArgs } from '../src/launch-links';
import type { SessionAdapter } from '../server/adapters/types';
import type { Session } from '@sessiongraph/core/types';
import { sourcePath } from '../server/source-paths';
import { runCli } from '../server/cli';
import { commands, parseCLI } from '../server/cli-schema';
import { parseDate } from '../server/library-query';

async function directory(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'sessiongraph-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true })); return dir;
}
const adapter = (id: string): SessionAdapter => ({ id, name: id, description: 'Fixture', capabilities: { history: true, files: false, forks: true, children: true },
  async detect() { return true; }, async discover() { return { sessions: [], projects: [], warnings: [] }; }, async read() { return { messages: [] }; } });
const at = Date.parse('2026-11-05T12:00:00Z');
function save(store: SessionGraphStore, id: string, extra: Partial<Session> = {}, texts = ['first prompt', 'assistant response']) {
  const candidate = { session: { ...blankSession('codex', id, resolve('app')), created: at - 10000, updated: at + 100000, ...extra }, revision: extra.revision || 'r1', locator: {} };
  store.upsert(candidate);
  store.replace(candidate, texts.map((text, i) => ({ ...blankMessage(`message-${i}`, at - 9000 + i, i % 2 ? 'assistant' : 'user'), fragments: [{ kind: i % 2 ? 'Assistant' as const : 'You' as const, text, time: at - 9000 + i }], events: [] })), false);
  return candidate.session.id;
}

test('CLI help, catalog and docs are discoverable without opening a library or detecting sources', async () => {
  for (const args of [['--help'], ['commands', '--json'], ['docs'], ['help', 'sources', 'setup', '--json'], ...commands.map(c => [...c.name.split(' '), '--help'])]) {
    let output = '', errors = '';
    const code = await runCli(args, { stdout: s => output += s, stderr: s => errors += s, openLibrary: () => { throw new Error('Must not open'); } });
    assert.equal(code, 0, args.join(' ')); assert.equal(errors, ''); assert.ok(output.length > 100);
    if (args.includes('--json')) { const data = JSON.parse(output); assert.equal(data.schemaVersion, 1); assert.ok(data.data.commands.length); }
  }
  const catalog = JSON.parse(await capture(['commands', '--json']));
  const pkg = JSON.parse(await readFile('package.json', 'utf8'));
  assert.equal(catalog.data.node, '>=24');
  assert.equal(catalog.data.node, pkg.engines.node);
  assert.match(await capture(['docs']), /Node\.js 24\+/);
  assert.deepEqual(catalog.data.executableAliases, ['ssg']);
  assert.deepEqual(catalog.data.commands.map((c: any) => c.name), commands.map(c => c.name));
  assert.ok(catalog.data.commands.every((c: any) => c.result && c.effect && c.examples.length));
});

async function capture(args: string[]) { let output = ''; await runCli(args, { stdout: s => output += s }); return output; }

async function fixtureCli(path: string, args: string[], sources = [adapter('codex')]) {
  let out = '', err = '';
  const code = await runCli(args, { stdout: s => out += s, stderr: s => err += s,
    openLibrary: () => new LibraryService(new SessionGraphStore(path), sources) });
  return { code, out, err };
}
function withoutTimings(result: Awaited<ReturnType<typeof fixtureCli>>) {
  const timings = /Elapsed: \d+\.\d{2} s\nSOURCE\tDISCOVERY ms\tREAD ms\tSTAGE ms\tCOMMIT ms\n(?:[\w-]+\t\d+\t\d+\t\d+\t\d+\n)+/;
  assert.match(result.out, timings);
  return { ...result, out: result.out.replace(timings, '') };
}

test('CLI indexing interruption preserves committed work and resumes on the next invocation', async t => {
  const dir = await directory(t), path = join(dir, 'sessiongraph.sqlite'), store = new SessionGraphStore(path);
  for (const id of ['one', 'two', 'three']) save(store, id);
  store.rebuildDerived();
  const controller = new AbortController(), derive = store.deriveStale.bind(store);
  store.deriveStale = limit => { const result = derive(limit); controller.abort(); return result; };
  let out = '', err = '';
  const code = await runCli(['index', '--json'], { stdout: text => out += text, stderr: text => err += text, signal: controller.signal,
    openLibrary: () => new LibraryService(store, []) });
  assert.equal(code, 130); assert.equal(err, '');
  assert.equal(JSON.parse(out).error.code, 'INTERRUPTED');
  assert.equal(JSON.parse(out).data, undefined, 'interrupted work is not reported as complete');
  const partial = new SessionGraphStore(path);
  try { assert.deepEqual(partial.derivedStatus(), { indexed: 1, total: 3 }); }
  finally { partial.close(); }
  const resumed = await fixtureCli(path, ['index', '--json']);
  assert.equal(resumed.code, 0);
  assert.deepEqual(JSON.parse(resumed.out).data, { indexed: 3, total: 3 });
});

test('doctor and worker repair skip unselected sources and reserve whole-library scans for --deep', async t => {
  const path = join(await directory(t), 'library with spaces.sqlite');
  const store = new SessionGraphStore(path);
  store.setting('selected', ['codex']);
  // Leave a violation outside the settings table that only a full scan should find.
  store.db.exec(`CREATE TABLE fixture (n INTEGER CHECK(n > 0));
    PRAGMA ignore_check_constraints=ON; INSERT INTO fixture VALUES (-1);`);
  store.close();
  const unused = adapter('unused');
  let probes = 0;
  unused.detect = async () => { probes++; return true; };
  const sources = [adapter('codex'), unused];
  const quick = await fixtureCli(path, ['doctor'], sources);
  assert.equal(quick.code, 0);
  assert.match(quick.err, /Checking library/);
  assert.match(quick.out, /Library settings checked/);
  let repaired = false, output = '', errors = '';
  const code = await runCli(['doctor', '--repair', '--json'], {
    openLibrary: () => new LibraryService(new SessionGraphStore(path), sources),
    manageWorker: async () => { repaired = true; },
    stdout: s => output += s, stderr: s => errors += s,
  });
  assert.equal(code, 0);
  assert.equal(repaired, true);
  assert.equal(errors, '');
  assert.equal(JSON.parse(output).data.ok, true);
  const deep = await fixtureCli(path, ['doctor', '--deep'], sources);
  assert.equal(deep.code, 1);
  assert.match(deep.err, /Scanning the entire database/);
  assert.match(deep.out, /database\tfailed\tCHECK constraint failed in fixture/);
  assert.equal(probes, 0);
});

test('canceling a deep database check returns an interruption instead of a successful report', async t => {
  const path = join(await directory(t), 'library.sqlite');
  const controller = new AbortController();
  let out = '', err = '';
  const code = await runCli(['doctor', '--deep'], {
    openLibrary: () => new LibraryService(new SessionGraphStore(path), []),
    signal: controller.signal, stdout: s => out += s,
    stderr: s => { err += s; if (s.includes('Scanning')) controller.abort(); },
  });
  assert.equal(code, 130);
  assert.match(err, /interrupted/);
  assert.equal(out, '');
});

test('clean Codex and Cursor sync is quiet and empty Hermes sessions preserve saved history', async t => {
  const dir = await directory(t), path = join(dir, 'library.sqlite'), codex = join(dir, 'codex'), cursor = join(dir, 'cursor'), hermes = join(dir, 'hermes');
  await mkdir(join(codex, 'sessions'), { recursive: true });
  await mkdir(join(cursor, 'projects', 'project', 'agent-transcripts'), { recursive: true });
  await mkdir(hermes);
  const timestamp = new Date(at).toISOString(), sourceDb = join(hermes, 'state.db');
  await writeFile(join(codex, 'sessions', 'session.jsonl'), [
    { type: 'session_meta', timestamp, payload: { id: 'codex-fixture', cwd: dir } },
    { type: 'response_item', timestamp, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Codex prompt' }] } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  await writeFile(join(cursor, 'projects', 'project', 'agent-transcripts', 'cursor-fixture.jsonl'), JSON.stringify({ role: 'user', content: 'Cursor prompt', timestamp }) + '\n');
  function writeHermes(update: (db: DatabaseSync) => void) {
    const db = new DatabaseSync(sourceDb);
    try { update(db); } finally { db.close(); }
  }
  writeHermes(db => {
    db.exec(`CREATE TABLE sessions(id TEXT, started_at REAL);
      CREATE TABLE messages(id INTEGER, session_id TEXT, role TEXT, content TEXT, timestamp REAL);`);
    db.prepare('INSERT INTO sessions VALUES (?, ?)').run('hermes-fixture', at / 1000);
    db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)').run(1, 'hermes-fixture', 'user', 'Hermes prompt', at / 1000);
  });
  const adapters = [codexAdapter, createCursorAdapter({ home: cursor, userData: cursor }), databaseHarnessAdapters.find(source => source.id === 'hermes')!];
  assert.equal((await fixtureCli(path, ['sources', 'setup', 'codex', '--path', codex], adapters)).code, 0);
  assert.equal((await fixtureCli(path, ['sources', 'setup', 'cursor'], adapters)).code, 0);
  assert.equal((await fixtureCli(path, ['sources', 'setup', 'hermes', '--path', hermes], adapters)).code, 0);
  assert.deepEqual(withoutTimings(await fixtureCli(path, ['sync'], adapters)), {
    code: 0, out: 'Imported 3; unchanged 0; failed 0; discovered 3.\n', err: 'Syncing local sources…\n',
  });
  writeHermes(db => db.exec('DELETE FROM messages'));
  assert.deepEqual(withoutTimings(await fixtureCli(path, ['sync'], adapters)), {
    code: 0, out: 'Imported 0; unchanged 2; failed 0; discovered 2.\n', err: 'Syncing local sources…\n',
  });
  const doctor = await fixtureCli(path, ['doctor'], adapters);
  assert.equal(doctor.code, 0);
  assert.match(doctor.out, /codex\tok\tAvailable/);
  assert.doesNotMatch(doctor.out, /Run sessiongraph sync/);
  const saved = await fixtureCli(path, ['messages', 'hermes:hermes-fixture'], adapters);
  assert.match(saved.out, /Hermes prompt/);
});

test('sync deduplicates diagnostics and distinguishes coverage warnings from source failures', async t => {
  const dir = await directory(t), path = join(dir, 'library.sqlite'), source = adapter('codex');
  const warning = 'Codex: Transcript listing limited.', error = 'Codex: Could not read history.';
  let errors: string[] = [];
  source.discover = async () => ({ sessions: [], projects: [], warnings: [warning, warning], errors });
  assert.equal((await fixtureCli(path, ['sources', 'setup', 'codex'], [source])).code, 0);
  assert.deepEqual(withoutTimings(await fixtureCli(path, ['sync'], [source])), {
    code: 0, out: `Imported 0; unchanged 0; failed 0; discovered 0.\nWarning: ${warning}\n`, err: 'Syncing local sources…\n',
  });
  assert.equal((await fixtureCli(path, ['doctor'], [source])).code, 0);
  errors = [error, error];
  const failed = await fixtureCli(path, ['sync', '--json'], [source]);
  assert.equal(failed.code, 1); assert.equal(failed.err, '');
  const { data } = JSON.parse(failed.out);
  assert.equal(data.failed, 1);
  assert.deepEqual(data.errors, [error]);
  assert.deepEqual(data.warnings, [warning]);
  const doctor = await fixtureCli(path, ['doctor'], [source]);
  assert.equal(doctor.code, 1);
  assert.match(doctor.out, /codex\tfailed\tCodex: Could not read history\./);
  errors = [];
  assert.equal((await fixtureCli(path, ['sync'], [source])).code, 0);
  assert.equal((await fixtureCli(path, ['doctor'], [source])).code, 0);
});

test('CLI keeps coverage and lifetime usage notes without repeating search guidance on complete results', async t => {
  const dir = await directory(t), path = join(dir, 'library.sqlite');
  let store = new SessionGraphStore(path);
  save(store, 'complete', { tokens: null, cost: null }, ['OAuth callback']); store.close();
  const complete = await fixtureCli(path, ['search', 'OAuth']);
  assert.equal(complete.code, 0); assert.equal(complete.err, '');
  assert.match(complete.out, /1 matches\.\n$/);
  assert.doesNotMatch(complete.out, /index in progress|messages\/events/);
  const empty = await fixtureCli(path, ['search', 'missing']);
  assert.equal(empty.code, 0); assert.match(empty.out, /0 matches\.\n$/);
  assert.doesNotMatch(empty.out, /index in progress/);
  store = new SessionGraphStore(path);
  save(store, 'long', { tokens: null, cost: null }, ['x'.repeat(90000)]); store.rebuildDerived(); store.close();
  const partial = await fixtureCli(path, ['search', 'OAuth']);
  assert.equal(partial.code, 0);
  assert.match(partial.out, /Keyword index in progress \(0\/2 sessions indexed\)/);
  assert.match(partial.out, /Run sessiongraph index to finish/);
  const json = await fixtureCli(path, ['search', 'OAuth', '--json']);
  assert.equal(json.code, 0); assert.equal(json.err, '');
  assert.equal(JSON.parse(json.out).data.coverage.limited, true);
  assert.match(JSON.parse(json.out).data.note, /still being indexed/);
  const indexed = await fixtureCli(path, ['index']);
  assert.equal(indexed.code, 0); assert.match(indexed.out, /2 of 2 sessions indexed/);
  assert.doesNotMatch((await fixtureCli(path, ['search', 'OAuth'])).out, /index in progress/);
  const messages = await fixtureCli(path, ['messages', 'codex:long']);
  assert.equal(messages.code, 0);
  assert.match(messages.out, /\[truncated\]/);
  assert.match(messages.out, /Partial history or truncated text\. Use events for details\./);
  const stats = await fixtureCli(path, ['stats']);
  assert.equal(stats.code, 0);
  assert.match(stats.out, /unknown \(2 unknown\)/);
  assert.match(stats.out, /Totals use matched sessions’ lifetime usage\. Unknown usage is reported separately\./);
});

test('v5 source retirement clears obsolete configuration, preserves history, and keeps default sync working', async t => {
  const dir = await directory(t), path = join(dir, 'library.sqlite');
  let store = new SessionGraphStore(path);
  try {
    assert.equal(store.setting('selected'), undefined, 'fresh libraries still need onboarding');
    const id = save(store, 'retained');
    const before = store.messages(id), commits = store.commits(id);
    const retired = ['reasonix', 'trae', 'warp', 'lm-studio', 'hindsight'];
    store.setting('selected', ['codex', 'fx', ...retired]);
    store.setting('sourcePaths', { codex: '/saved/codex', fx: '/saved/fx', ...Object.fromEntries(retired.map(source => [source, `/old/${source}`])) });
    store.setting('viewState', { sourceID: 'warp', days: 30, directory: '/saved/project', includeChildren: false });
    store.setting('autoImport', false);
    for (const source of ['codex', 'fx', ...retired]) store.recordSource(source, 'Previous status');
    store.db.exec('PRAGMA user_version=5'); store.close(); store = new SessionGraphStore(path);
    assert.deepEqual(store.selected(), ['codex', 'fx']);
    assert.deepEqual(store.setting('sourcePaths'), { codex: '/saved/codex', fx: '/saved/fx' });
    assert.deepEqual(store.setting('viewState'), { sourceID: '', days: 30, directory: '/saved/project', includeChildren: false });
    assert.deepEqual(store.db.prepare('SELECT id FROM sources ORDER BY id').all().map(row => row.id), ['codex', 'fx']);
    assert.equal(store.autoImportEnabled(), false);
    assert.deepEqual(store.messages(id), before); assert.deepEqual(store.commits(id), commits);
    const service = new LibraryService(store, [adapter('codex'), adapter('fx')]);
    const sync = await service.importSessions();
    assert.deepEqual(sync.sources, ['codex', 'fx']); assert.equal(sync.failed, 0);
    await assert.rejects(service.setupSources(['warp']), /Unknown source/);
    store.setting('viewState', { sourceID: 'codex', days: 7 });
    store.close(); store = new SessionGraphStore(path);
    assert.deepEqual(store.setting('viewState'), { sourceID: 'codex', days: 7 }, 'completed migration is not rerun');
    store.setting('selected', retired); store.db.exec('PRAGMA user_version=5'); store.close(); store = new SessionGraphStore(path);
    assert.deepEqual(store.selected(), [], 'retired-only selections do not enable other sources');
  } finally { store.close(); }
});

test('v9 retirement drops third-party cache sources but keeps their saved sessions', async t => {
  const dir = await directory(t), path = join(dir, 'library.sqlite');
  let store = new SessionGraphStore(path);
  try {
    const id = save(store, 'cached', { source: 'minimax-code' }), before = store.messages(id);
    const retired = ['antigravity', 'minimax-code'];
    store.setting('selected', ['codex', 'antigravity-cli', ...retired]);
    store.setting('sourcePaths', { codex: '/saved/codex', antigravity: '/old/antigravity', 'minimax-code': '/old/minimax' });
    store.setting('viewState', { sourceID: 'antigravity', days: 30 });
    for (const source of ['codex', 'antigravity-cli', ...retired]) store.recordSource(source, 'Previous status');
    store.db.exec('PRAGMA user_version=8'); store.close(); store = new SessionGraphStore(path);
    assert.deepEqual(store.selected(), ['codex', 'antigravity-cli']);
    assert.deepEqual(store.setting('sourcePaths'), { codex: '/saved/codex' });
    assert.deepEqual(store.setting('viewState'), { sourceID: '', days: 30 });
    assert.deepEqual(store.db.prepare('SELECT id FROM sources ORDER BY id').all().map(row => row.id), ['antigravity-cli', 'codex']);
    assert.deepEqual(store.messages(id), before, 'saved history is retained');
    assert.ok(store.savedSources().includes('minimax-code'), 'retained sessions can still be purged explicitly');
  } finally { store.close(); }
});

test('CLI parser rejects typo commands, unsupported flags, missing values and ambiguous arguments', async () => {
  const invalid = [['soruces'], ['sources', 'delete'], ['sessions', '--limti', '1'], ['sessions', '--limit', '-1'], ['sessions', '--limit', '0'], ['sessions', '--limit', '201'], ['sessions', '--source'], ['search', 'two', 'words'], ['show'], ['doctor', '--source', 'codex'], ['sources', 'setup', '--auto-import', 'maybe'], ['--version', 'sessions']];
  for (const args of invalid) {
    let out = '', errors = '';
    const code = await runCli([...args, '--json'], { stdout: s => out += s, stderr: s => errors += s, openLibrary: () => { throw new Error('Must not open'); } });
    assert.equal(code, 2, args.join(' ')); assert.equal(JSON.parse(out).error.code, 'INVALID_ARGUMENT'); assert.equal(errors, '');
  }
  assert.deepEqual(parseCLI(['sessions', '--source=codex', '--source', 'claude-code']).options.source, ['codex', 'claude-code']);
  assert.equal(parseCLI(['search', '--', '--literal-query']).args[0], '--literal-query');
  assert.throws(() => parseDate('2026-02-30', at));
  assert.throws(() => parseDate('2026-02-30T12:00:00Z', at));
  assert.throws(() => parseDate('2026-01-01T12:00:00', at));
  assert.equal(parseDate('7d', at), at - 7 * 86400_000);
  assert.equal(parseDate('2026-11-05', at, true), Date.parse('2026-11-05T23:59:59.999Z'));
});

test('source configuration is atomic, persistent, shares the import lock, and removal retains history', async t => {
  const dir = await directory(t), path = join(dir, 'sessiongraph.sqlite');
  const store = new SessionGraphStore(path), other = new SessionGraphStore(path);
  try {
  let reads = 0, unavailable = false;
  const first = adapter('codex'), second = adapter('claude-code');
  first.detect = async () => !unavailable;
  first.discover = async () => ({ projects: [], warnings: [], sessions: [{ session: blankSession('codex', 'one'), revision: 'v1', locator: {} }] });
  first.read = async () => { reads++; return { messages: [blankMessage('m', at, 'user')] }; };
  const service = new LibraryService(store, [first, second]);
  assert.equal((await service.setupSources(['codex', 'claude-code'])).selected.length, 2);
  const synced = await service.importSessions(['codex']);
  assert.equal(synced.imported, 1); assert.equal(reads, 1); assert.deepEqual(store.selected(), ['codex', 'claude-code']);
  assert.equal((await service.importSessions(['codex'])).unchanged, 1);
  await service.setupSources(['codex'], { path: dir, autoImport: false });
  assert.equal(other.setting<Record<string, string>>('sourcePaths')?.codex, dir);
  assert.equal(other.autoImportEnabled(), false);
  assert.ok(other.acquireImport());
  assert.throws(() => service.removeSources(['codex']), { code: 'IMPORT_BUSY' });
  await assert.rejects(service.setupSources(['codex'], { defaultPath: true }), { code: 'IMPORT_BUSY' });
  await assert.rejects(service.importSessions(), { code: 'IMPORT_BUSY' });
  assert.equal(store.setting<Record<string, string>>('sourcePaths')?.codex, dir);
  other.releaseImport();
  unavailable = true;
  assert.equal((await service.importSessions(['codex'])).failed, 1);
  assert.ok(store.getSession('codex:one'));
  assert.equal((await service.diagnose()).ok, false);
  service.removeSources(['codex']);
  assert.deepEqual(other.selected(), ['claude-code']); assert.deepEqual(other.setting('sourcePaths'), {});
  assert.ok(store.getSession('codex:one'));
  await assert.rejects(service.importSessions(['codex']), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(service.setupSources(['unknown']), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(other.selected(), ['claude-code']);
  service.removeSources([], true); assert.deepEqual(other.selected(), []); assert.ok(store.getSession('codex:one'));
  } finally { store.close(); other.close(); }
});

test('saved source paths work in the existing importer and isolate concurrent libraries', async t => {
  const dir = await directory(t), first = new SessionGraphStore(join(dir, 'one.sqlite')), second = new SessionGraphStore(join(dir, 'two.sqlite'));
  try {
  const seen: string[] = [], source = adapter('codex');
  source.detect = async () => { const path = sourcePath('codex'); await Promise.resolve(); assert.equal(sourcePath('codex'), path); seen.push(path!); return true; };
  await new LibraryService(first, [source]).setupSources(['codex'], { path: join(dir, 'first') });
  await new LibraryService(second, [source]).setupSources(['codex'], { path: join(dir, 'second') });
  await Promise.all([new Importer(first, [source]).sources(), new Importer(second, [source]).sources()]);
  assert.deepEqual(seen.sort(), [join(dir, 'first'), join(dir, 'second')].sort());
  assert.equal(sourcePath('codex'), undefined);
  } finally { first.close(); second.close(); }
});

test('CLI configured Codex paths import the actual native format and can be reset without deleting history', async t => {
  const dir = await directory(t), home = join(dir, 'codex'), library = join(dir, 'library');
  await mkdir(join(home, 'sessions'), { recursive: true });
  const transcript = [
    { type: 'session_meta', timestamp: new Date(at).toISOString(), payload: { id: 'native-fixture', cwd: dir } },
    { type: 'response_item', timestamp: new Date(at + 1).toISOString(), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Investigate OAuth callback' }] } },
  ].map(row => JSON.stringify(row)).join('\n');
  const file = join(home, 'sessions', 'fixture.jsonl'); await writeFile(file, transcript);
  const store = new SessionGraphStore(join(library, 'sessiongraph.sqlite')), service = new LibraryService(store, [codexAdapter]);
  try {
  await service.setupSources(['codex'], { path: home });
  assert.equal((await service.discoverSources()).sources[0].available, true);
  assert.equal((await service.importSessions()).imported, 1);
  assert.equal((await service.searchSessions('OAuth')).hits[0].id, 'codex:native-fixture');
  assert.equal(service.getSession('codex:native-fixture').nativeResume, false);
  assert.throws(() => resumeArgs(service.getSession('codex:native-fixture')), /context handoff/);
  assert.equal(await readFile(file, 'utf8'), transcript);
  await service.setupSources(['codex'], { defaultPath: true });
  assert.deepEqual(store.setting('sourcePaths'), {}); assert.ok(store.getSession('codex:native-fixture'));
  } finally { store.close(); }
});

test('custom Claude and Qwen homes use their own native IDs and transcript metadata', async t => {
  const dir = await directory(t), home = join(dir, 'archive'), path = join(home, 'projects', 'project');
  await mkdir(path, { recursive: true });
  const id = 'c50c12c3-1111-4111-8111-111111111111';
  await writeFile(join(path, `${id}.jsonl`), [
    { type: 'user', uuid: 'prompt', sessionId: id, cwd: dir, timestamp: new Date(at).toISOString(), message: { role: 'user', content: 'Unique archived request' } },
    { type: 'assistant', uuid: 'answer', parentUuid: 'prompt', sessionId: id, cwd: dir, timestamp: new Date(at + 1).toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'Archived answer' }] } },
  ].map(row => JSON.stringify(row)).join('\n'));
  const store = new SessionGraphStore(join(dir, 'library.sqlite')), service = new LibraryService(store, [claudeAdapter, qwenAdapter]);
  try {
  await service.setupSources(['claude-code'], { path: home });
  const result = await service.importSessions(['claude-code']); assert.equal(result.failed, 0, result.errors.join('; ')); assert.equal(result.imported, 1);
  assert.equal(service.getSession(`claude-code:${id}`).directory, dir);
  assert.equal(service.getSession(`claude-code:${id}`).nativeResume, false);
  assert.equal((await service.searchSessions('archived')).total, 1);
  // Qwen's registered ID is qwen-code, not the source filename's shorter name.
  await service.setupSources(['qwen-code'], { path: home });
  const sources = await service.discoverSources();
  assert.equal(sources.sources.find(s => s.id === 'qwen-code')!.available, true);
  } finally { store.close(); }
});

test('saved queries preserve explicit relationships, time semantics, unknown usage and deduplication', () => {
  const store = new SessionGraphStore(':memory:'), service = new LibraryService(store, [adapter('codex'), adapter('t3-code')]);
  try {
    const root = save(store, 'root', { tokens: null, cost: null });
    const child = save(store, 'child', { parentID: root, tokens: 0, cost: 0 });
    const fork = save(store, 'fork', { parentID: root, forkID: root, tokens: 7, cost: 2 });
    save(store, 'neighbor', { directory: resolve('app-other'), created: at - 50000, updated: at + 999999 });
    assert.equal(service.listSessions({ directory: resolve('app') }).total, 3);
    save(store, 'relative', { directory: 'relative-path', tokens: null });
    assert.equal(service.listSessions({ directory: resolve('.') }).items.some(s => s.id === 'codex:relative'), false);
    assert.equal(service.listSessions({ since: at }).total, 0, 'metadata updated time is not activity');
    const stats = service.getStats({ directory: resolve('app') });
    assert.deepEqual(stats.totals.tokens, { knownTotal: 7, knownSessions: 2, unknownSessions: 1 });
    assert.equal(service.getStats({ directory: resolve('app-other') }).totals.tokens.knownTotal, null);
    assert.equal(service.getStats({ directory: resolve('nothing') }).totals.tokens.knownTotal, 0);
    assert.deepEqual(service.getRelationships(root).items.map(r => [r.id, r.kind]), [[child, 'child'], [fork, 'fork']]);
    assert.equal(service.getGraph({ directory: resolve('app') }).graph.edges.length, 2);
    save(store, 'thread', { id: 't3-code:thread', source: 't3-code', linkedSessionIDs: [root] });
    assert.equal(service.listSessions().items.some(s => s.id === root), false);
    assert.equal(service.listSessions({ raw: true }).items.some(s => s.id === root), true);
    assert.ok(service.listSessions({ sources: ['codex'] }).items.some(s => s.id === 't3-code:thread'));
  } finally { store.close(); }
});

test('relationship pages preserve raw links, missing targets and activity order across folded sessions', t => {
  const store = new SessionGraphStore(':memory:'), service = new LibraryService(store, []);
  t.after(() => service.close());
  const root = save(store, 'root', { parentID: 'missing', linkedSessionIDs: ['codex:child', 'absent'] });
  const child = save(store, 'child', { parentID: root });
  const fork = save(store, 'fork', { parentID: root, forkID: root });
  const thread = save(store, 'thread', { id: 't3-code:thread', source: 't3-code', parentID: root, linkedSessionIDs: [root] },
    ['first', 'second', 'latest']);
  const first = service.getSessionDetails(root, ['relationships'], { limit: 4 }).relationships!;
  const rest = service.getRelationships(root, { cursor: first.nextCursor! });
  assert.deepEqual([...first.items, ...rest.items].map(r => [r.id, r.kind, r.direction, r.imported]), [
    ['missing', 'child', 'parent', false],
    [child, 'provider-link', 'outgoing', true],
    ['absent', 'provider-link', 'outgoing', false],
    [thread, 'child', 'child', true],
    [thread, 'provider-link', 'incoming', true],
    [child, 'child', 'child', true],
    [fork, 'fork', 'child', true],
  ]);
  save(store, 'another', { parentID: root });
  assert.throws(() => service.getRelationships(root, { cursor: first.nextCursor! }), { code: 'STALE_CURSOR' });
});

test('cached pages isolate callers and recheck message windows after a write', async t => {
  const store = new SessionGraphStore(':memory:'), service = new LibraryService(store, []);
  t.after(() => service.close());
  const first = save(store, 'first', { title: 'Original' });
  save(store, 'second', { title: 'Other' });
  const filters = { dateField: 'message' as const, since: at - 8999, until: at - 8999 };
  const page = service.listSessions(filters, { limit: 1 });
  assert.equal(page.total, 2);
  page.items[0].activity!.userMessages = 99;
  const result = await service.searchSessions('Original', filters, { mode: 'keyword' });
  result.hits[0].session.title = 'Edited';
  const original = service.listSessions(filters).items[0];
  assert.equal(original.title, 'Original');
  assert.equal(original.activity?.userMessages, 1);
  store.db.prepare('UPDATE messages SET time=NULL WHERE session_id=?').run(first);
  assert.throws(() => service.listSessions(filters, { cursor: page.nextCursor! }), { code: 'STALE_CURSOR' });
  assert.deepEqual(service.listSessions(filters).items.map(s => s.id), ['codex:second']);
});

test('list and ranked search pagination traverse more than 250 results and reject stale or mismatched cursors', async () => {
  const store = new SessionGraphStore(':memory:'), service = new LibraryService(store, [adapter('codex')]);
  try {
    for (let n = 0; n < 265; n++) save(store, String(n).padStart(3, '0'), { title: `OAuth ${n}` }, ['Matching callback']);
    let cursor: string | undefined; const listed: string[] = [], found: string[] = [];
    do { const result = service.listSessions({}, { cursor, limit: 100 }); listed.push(...result.items.map(s => s.id)); cursor = result.nextCursor || undefined; } while (cursor);
    do { const result = await service.searchSessions('callback in:messages', {}, { cursor, limit: 100 }); found.push(...result.hits.map(s => s.id)); cursor = result.nextCursor || undefined; assert.equal(result.coverage.indexed, 265); } while (cursor);
    assert.equal(new Set(listed).size, 265); assert.equal(new Set(found).size, 265);
    const next = service.listSessions({}, { limit: 1 }).nextCursor!;
    assert.throws(() => service.listSessions({ archived: 'only' }, { cursor: next }), { code: 'STALE_CURSOR' });
    save(store, 'new'); assert.throws(() => service.listSessions({}, { cursor: next }), { code: 'STALE_CURSOR' });
    assert.throws(() => service.listSessions({}, { cursor: 'nonsense' }), { code: 'INVALID_ARGUMENT' });
  } finally { store.close(); }
});

test('message, event and file reads reuse saved evidence with bounded text, unknown times and stale revisions', () => {
  const store = new SessionGraphStore(':memory:'), service = new LibraryService(store, [adapter('codex')]);
  try {
    const id = save(store, 'messages', {}, ['old prompt', 'x'.repeat(90000), 'latest']);
    const first = service.getMessages(id, { limit: 1 });
    assert.equal(first.messages[0].fragments[0].text, 'latest');
    const second = service.getMessages(id, { limit: 1, cursor: first.nextCursor! });
    assert.equal(second.messages[0].fragments[0].text.length, 64000); assert.equal(second.partial, true);
    assert.equal(service.getMessages(id, { cursor: second.nextCursor! }).messages[0].fragments[0].text, 'old prompt');
    assert.equal(service.getTimeline(id).totalUserMessages, 2);
    assert.deepEqual(service.getFileChanges(id).files, []);
    assert.equal(service.getEvents(id).items.length, 0, 'explicitly empty events must not be fabricated');
    save(store, 'messages', { revision: 'r2' });
    assert.throws(() => service.getMessages(id, { cursor: first.nextCursor! }), { code: 'STALE_CURSOR' });
    assert.throws(() => service.getSession('missing'), { code: 'NOT_FOUND' });
  } finally { store.close(); }
});

test('CLI JSON is a single document, relative-window cursors stay stable, and human output escapes terminal commands', async t => {
  const dir = await directory(t), path = join(dir, 'sessiongraph.sqlite'), store = new SessionGraphStore(path);
  save(store, 'one', { title: '\x1b]52;c;c2VjcmV0\x07' }); save(store, 'two'); store.close();
  async function run(args: string[], now = at) {
    let out = '', err = '';
    const code = await runCli(args, { now, stdout: s => out += s, stderr: s => err += s, openLibrary: () => new LibraryService(new SessionGraphStore(path), [adapter('codex')]) });
    return { out, err, code };
  }
  const first = await run(['sessions', '--since', '7d', '--limit', '1', '--json']);
  assert.equal(first.code, 0); assert.equal(first.err, '');
  const second = await run(['sessions', '--since', '7d', '--limit', '1', '--json', '--cursor', JSON.parse(first.out).data.nextCursor], at + 60_000);
  assert.equal(second.code, 0); assert.notEqual(JSON.parse(first.out).data.items[0].id, JSON.parse(second.out).data.items[0].id);
  const human = await run(['sessions']); assert.ok(!human.out.includes('\x1b')); assert.ok(human.out.includes('\\u001b'));
  const json = await run(['show', 'codex:one', '--json']); assert.equal(JSON.parse(json.out).data.title, '\x1b]52;c;c2VjcmV0\x07');
  const missing = await run(['show', 'absent', '--json']); assert.equal(missing.code, 1); assert.equal(JSON.parse(missing.out).error.code, 'NOT_FOUND');
});

test('standalone npm launcher loads the bundled CLI without native packages or node_modules', async t => {
  const dir = await directory(t), root = join(dir, 'package'), data = join(dir, 'data');
  await mkdir(join(root, 'bin'), { recursive: true });
  await cp('bin/sessiongraph.mjs', join(root, 'bin', 'sessiongraph.mjs'));
  const pkg = JSON.parse(await readFile('package.json', 'utf8'));
  assert.deepEqual(pkg.bin, { sessiongraph: 'bin/sessiongraph.mjs', ssg: 'bin/sessiongraph.mjs' });
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'sessiongraph', version: '9.8.7', type: 'module', bin: pkg.bin }));
  await build({ entryPoints: ['server/cli.ts'], bundle: true, platform: 'node', target: 'node24', format: 'esm', outfile: join(root, 'dist-server', 'cli.mjs'), banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" } });
  const exec = promisify(execFile), bin = join(root, 'bin', 'sessiongraph.mjs');
  const options = { env: { ...process.env, SESSIONGRAPH_DATA_DIR: data }, cwd: dir, maxBuffer: 2_000_000 };
  const catalog = await exec(process.execPath, [bin, 'commands', '--json'], options);
  assert.equal(JSON.parse(catalog.stdout).data.commands.length, commands.length);
  await assert.rejects(access(data), 'help/catalog must not create a database');
  const version = await exec(process.execPath, [bin, '--version', '--json'], options);
  assert.equal(JSON.parse(version.stdout).data.version, '9.8.7');
  const empty = await exec(process.execPath, [bin, 'sessions', '--json'], options);
  assert.equal(JSON.parse(empty.stdout).data.total, 0);
  const setup = await exec(process.execPath, [bin, 'sources', 'setup', 'codex', '--path', join(dir, 'absent'), '--json'], options);
  assert.deepEqual(JSON.parse(setup.stdout).data.selected, ['codex']);
  await assert.rejects(exec(process.execPath, [bin, 'sync', '--json'], options), (error: any) => {
    assert.equal(error.code, 1); const result = JSON.parse(error.stdout); assert.equal(result.data.failed, 1); assert.equal(result.data.running, false); return true;
  });
  const removed = await exec(process.execPath, [bin, 'sources', 'remove', '--all', '--json'], options);
  assert.deepEqual(JSON.parse(removed.stdout).data.selected, []);
  const prefix = join(dir, 'global'), globalBin = process.platform === 'win32' ? prefix : join(prefix, 'bin');
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const installedOptions = { ...options, shell: process.platform === 'win32', env: { ...options.env,
    npm_config_cache: join(dir, 'npm-cache'), npm_config_userconfig: join(dir, 'empty-npmrc'),
    PATH: `${globalBin}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH || ''}` } };
  await writeFile(join(dir, 'empty-npmrc'), '');
  await exec(npm, ['install', '--global', '--prefix', prefix, '--offline', '--ignore-scripts', '--no-audit', '--no-fund', root], installedOptions);
  for (const name of ['sessiongraph', 'ssg']) {
    const executable = process.platform === 'win32' ? `${name}.cmd` : name;
    const result = await exec(executable, ['commands', '--json'], installedOptions);
    assert.equal(JSON.parse(result.stdout).data.commands.length, commands.length);
    const version = await exec(executable, ['--version', '--json'], installedOptions);
    assert.equal(JSON.parse(version.stdout).data.version, '9.8.7');
  }
  // Exercise the installed launcher's self-update with a local npm stub. It writes
  // only this fixture package; the real npm registry and user's install are unused.
  const npmStub = join(dir, 'npm-cli.js'), updateData = join(dir, 'update-library');
  await writeFile(npmStub, `import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2), root = ${JSON.stringify(root)}, prefix = ${JSON.stringify(prefix)};
if (args[0] === 'root') console.log(${JSON.stringify(join(prefix, ...(process.platform === 'win32' ? [] : ['lib']), 'node_modules'))});
else if (args[0] === 'prefix') console.log(prefix);
else if (args[0] === 'view') console.log(JSON.stringify('9.8.8'));
else if (JSON.stringify(args) === JSON.stringify(['install', '--global', '--prefix', prefix, 'sessiongraph@9.8.8', '--no-audit', '--no-fund'])) {
  const path = root + '/package.json', pkg = JSON.parse(readFileSync(path, 'utf8')); pkg.version = '9.8.8'; writeFileSync(path, JSON.stringify(pkg));
} else process.exit(1);
`);
  const update = await exec(process.platform === 'win32' ? 'ssg.cmd' : 'ssg', ['update', '--json'], {
    ...installedOptions, env: { ...installedOptions.env, npm_execpath: npmStub, SESSIONGRAPH_DATA_DIR: updateData },
  });
  assert.deepEqual(JSON.parse(update.stdout).data, { previousVersion: '9.8.7', version: '9.8.8', updated: true, method: 'npm' });
  await assert.rejects(access(updateData), 'software updates do not open the library');
  const updated = await exec(process.platform === 'win32' ? 'ssg.cmd' : 'ssg', ['--version', '--json'], installedOptions);
  assert.equal(JSON.parse(updated.stdout).data.version, '9.8.8');
  await exec(npm, ['uninstall', '--global', '--prefix', prefix, '--offline', '--ignore-scripts', '--no-audit', '--no-fund', 'sessiongraph'], installedOptions);
  for (const name of ['sessiongraph', 'ssg']) await assert.rejects(access(join(globalBin, process.platform === 'win32' ? `${name}.cmd` : name)));
});
