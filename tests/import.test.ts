import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SessionGraphStore } from '../server/store';
import { Importer } from '../server/importer';
import { blankSession, blankMessage } from '../server/adapters/common';
import { readJSONL } from '../server/adapters/jsonl';
import { codexRecord, codexUserText } from '../server/adapters/codex';
import { claudeMessages } from '../server/adapters/claude';
import type { Candidate, SessionAdapter } from '../server/adapters/types';

test('import progress uses the current source’s deduplicated total and counts failed sessions as processed', { timeout: 5000 }, async () => {
  const store = new SessionGraphStore(':memory:');
  function gate() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  }
  const discovery = gate(), firstRead = gate(), lastRead = gate(), nextSource = gate();
  const candidate = (id: string): Candidate => ({ session: blankSession('test', id), revision: '1', locator: {} });
  const adapter: SessionAdapter = {
    id: 'test', name: 'Test', description: '', capabilities: { history: true, forks: false, children: false, files: false },
    async detect() { return true; },
    async discover() {
      await discovery.promise;
      return { sessions: [candidate('first'), candidate('first'), candidate('last')], projects: [], warnings: [] };
    },
    async read(entry) {
      if (entry.session.id === 'test:first') throw new Error('Unreadable history');
      firstRead.resolve();
      await lastRead.promise;
      return { messages: [blankMessage('m', 1, 'user')] };
    },
  };
  const second: SessionAdapter = { ...adapter, id: 'second', async discover() {
    nextSource.resolve();
    return { sessions: [], projects: [], warnings: [] };
  } };
  const importer = new Importer(store, [adapter, second]);
  try {
    assert.deepEqual(importer.start(['test', 'second']).progress, { sourceNumber: 1, sourceCount: 2, processed: 0 });
    discovery.resolve();
    await firstRead.promise;
    assert.deepEqual(importer.status.progress, { sourceNumber: 1, sourceCount: 2, processed: 1, total: 2 });
    lastRead.resolve();
    await nextSource.promise;
    assert.deepEqual(importer.status.progress, { sourceNumber: 2, sourceCount: 2, processed: 0 });
    await importer.settled();
    assert.equal(importer.status.progress, undefined);
    assert.equal(importer.status.imported, 1);
    assert.equal(importer.status.failed, 1);
  } finally {
    discovery.resolve(); lastRead.resolve();
    await importer.settled(); store.close();
  }
});

test('SQLite imports deduplicate native identities and messages; changed history replaces atomically and survives reopening', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sessiongraph-store-')), path = join(directory, 'sessiongraph.sqlite');
  let store = new SessionGraphStore(path), readCount = 0, revision = 'v1', fail = false;
  const candidate = (): Candidate => ({ session: { ...blankSession('test', 'native'), updated: revision === 'v1' ? 1 : 2 }, revision, locator: {} });
  const adapter: SessionAdapter = { id: 'test', name: 'Test', description: '', capabilities: { history: true, files: false, forks: true, children: true }, async detect() { return true; },
    async discover() { return { sessions: [candidate(), candidate()], projects: [], warnings: [] }; },
    async read() { readCount++; if (fail) throw new Error('Interrupted'); const m = { ...blankMessage('message', 1, 'user'), fragments: [{ kind: 'You' as const, text: revision, time: 1 }] }; return { messages: [m, m] }; },
  };
  try {
    let importer = new Importer(store, [adapter]); importer.start(['test']); await importer.settled();
    assert.equal(importer.status.imported, 1); assert.equal(readCount, 1);
    assert.equal(store.content('test:native').messages, 1);
    importer.start(); await importer.settled(); assert.equal(importer.status.unchanged, 1); assert.equal(readCount, 1);
    revision = 'v2'; fail = true; importer.start(); await importer.settled();
    assert.equal(importer.status.failed, 1); assert.equal(store.content('test:native').fragments[0].text, 'v1'); assert.equal(store.revision('test:native'), 'v1');
    fail = false; importer.start(); await importer.settled(); assert.equal(store.content('test:native').messages, 1); assert.equal(store.content('test:native').fragments[0].text, 'v2');
    store.failed('test:native', 'Interrupted update');
    const beforeRetry = readCount;
    importer.start(); await importer.settled();
    assert.equal(readCount, beforeRetry + 1); assert.equal(importer.status.imported, 1);
    assert.equal(store.getSession('test:native')?.coverage?.history, 'complete');
    assert.equal(store.getSession('test:native')?.coverage?.note, undefined);
    const second = { ...candidate(), session: { ...blankSession('other', 'native'), title: 'Same transcript, different harness' } };
    store.upsert(second); store.replace(second, [], false);
    const fork = { ...candidate(), session: { ...blankSession('test', 'fork'), forkID: 'test:native' } };
    store.upsert(fork); store.replace(fork, [], false);
    assert.equal(store.library([], false).sessions.length, 3);
    store.close(); store = new SessionGraphStore(path); importer = new Importer(store, []);
    assert.equal(store.content('test:native').fragments[0].text, 'v2');
    assert.deepEqual(store.selected(), ['test']);
    assert.equal(store.getSession('test:fork')?.forkID, 'test:native');
  } finally { store.close(); await rm(directory, { recursive: true }); }
});

test('failed imports retain saved metadata and locator until replacement succeeds', async () => {
  const store = new SessionGraphStore(':memory:');
  let revision = 'v1', fail = false;
  const candidate = (): Candidate => ({ session: { ...blankSession('test', 'native', `/${revision}`), title: revision, created: 1, updated: revision === 'v1' ? 1 : 2 }, revision, locator: { path: revision } });
  const adapter: SessionAdapter = { id: 'test', name: 'Test', description: '', capabilities: { history: true, forks: false, children: false, files: false },
    async detect() { return true; },
    async discover() { return { sessions: [candidate()], projects: [], warnings: [] }; },
    async read() { if (fail) throw new Error('Interrupted'); return { messages: [{ ...blankMessage('m', 1, 'user'), fragments: [{ kind: 'You', text: revision, time: 1 }] }] }; },
  };
  try {
    const importer = new Importer(store, [adapter]);
    importer.start(['test']); await importer.settled();
    const saved = store.getSession('test:native')!;
    revision = 'v2'; fail = true;
    importer.start(); await importer.settled();
    const failed = store.getSession('test:native')!;
    assert.deepEqual({ ...failed, coverage: saved.coverage }, saved);
    assert.match(failed.coverage!.note!, /Latest import failed/);
    assert.equal(store.content('test:native').fragments[0].text, 'v1');
    assert.equal(store.db.prepare('SELECT locator FROM sessions WHERE id=?').get(saved.id)!.locator, JSON.stringify({ path: 'v1' }));
    fail = false;
    importer.start(); await importer.settled();
    assert.equal(store.getSession(saved.id)!.title, 'v2');
    assert.equal(store.getSession(saved.id)!.directory, '/v2');
    assert.equal(store.getSession(saved.id)!.revision, 'v2');
    assert.equal(store.content(saved.id).fragments[0].text, 'v2');
    assert.equal(store.db.prepare('SELECT locator FROM sessions WHERE id=?').get(saved.id)!.locator, JSON.stringify({ path: 'v2' }));
  } finally { store.close(); }
});

test('automatic imports require opt-in, refresh all selected sources, and keep the library lock', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sessiongraph-auto-')), path = join(directory, 'sessiongraph.sqlite');
  let store = new SessionGraphStore(path);
  const other = new SessionGraphStore(path);
  let revision = 'v1', discoveries = 0, secondDiscoveries = 0;
  const adapter: SessionAdapter = { id: 'test', name: 'Test', description: '', capabilities: { history: true, files: false, forks: false, children: false }, async detect() { return true; },
    async discover() { discoveries++; return { sessions: (revision === 'v1' ? ['first'] : ['first', 'new']).map((id) => ({ session: blankSession('test', id), revision, locator: {} })), projects: [], warnings: [] }; },
    async read() { return { messages: [{ ...blankMessage('m', 1, 'user'), fragments: [{ kind: 'You', text: revision, time: 1 }] }] }; },
  };
  const second: SessionAdapter = { ...adapter, id: 'second',
    async discover() { secondDiscoveries++; return { sessions: [{ session: blankSession('second', 'first'), revision, locator: {} }], projects: [], warnings: [] }; },
  };
  const unselected: SessionAdapter = { ...adapter, id: 'unselected', async detect() { assert.fail('an unselected source must not be checked'); } };
  try {
    let importer = new Importer(store, [adapter, second, unselected]);
    assert.equal(store.autoImportEnabled(), false);
    store.setting('selected', ['test', 'second']);
    importer.start(undefined, true); await importer.settled(); assert.equal(discoveries, 0);
    assert.equal(secondDiscoveries, 0);
    importer.start(); await importer.settled(); assert.equal(store.library([], false).sessions.length, 2);
    revision = 'v2';
    store.setting('autoImport', false); store.close(); store = new SessionGraphStore(path); importer = new Importer(store, [adapter, second, unselected]);
    assert.equal(store.library([], false).autoImport, false);
    importer.start(undefined, true); await importer.settled(); assert.equal(discoveries, 1);
    other.setting('autoImport', true);
    importer.start(undefined, true);
    assert.equal(importer.start(undefined, true), importer.status);
    assert.throws(() => new Importer(other, [adapter]).start(undefined, true), { code: 'IMPORT_BUSY' });
    await importer.settled();
    assert.equal(importer.status.imported, 3); assert.equal(store.content('test:first').fragments[0].text, 'v2');
    assert.equal(store.content('second:first').fragments[0].text, 'v2');
    assert.deepEqual(store.selected(), ['test', 'second']);
    importer.start(undefined, true); await importer.settled(); assert.equal(importer.status.unchanged, 3);
    store.setting('autoImport', false);
    importer.start(); await importer.settled(); assert.equal(importer.status.unchanged, 3, 'manual refresh still works');
    assert.equal(importer.status.failed, 0);
    store.setting('selected', []); store.setting('autoImport', true);
    const before = discoveries; importer.start(undefined, true); await importer.settled(); assert.equal(discoveries, before);
    assert.equal(store.library([], false).sessions.length, 3, 'deselecting retains saved history');
  } finally { store.close(); other.close(); await rm(directory, { recursive: true }); }
});

test('refresh retries previously capped snapshots and accepts a session past the old page limit', async () => {
  const store = new SessionGraphStore(':memory:');
  const candidate = { session: blankSession('test', 'long'), revision: 'same', locator: {} };
  let reads = 0;
  const adapter: SessionAdapter = {
    id: 'test', name: 'Test', description: '', capabilities: { history: true, files: false, forks: false, children: false },
    async detect() { return true; },
    async discover() { return { sessions: [candidate], projects: [], warnings: [] }; },
    async read(_candidate, cursor) {
      reads++;
      const page = Number(cursor || 0) + 1;
      return { messages: [{ ...blankMessage(String(page), page, 'user'), events: [] }], cursor: page < 3001 ? String(page) : undefined };
    },
  };
  try {
    store.upsert(candidate);
    store.replace(candidate, [], true, 'Import limited to 50,000 messages / 16 million text characters / 2,000 pages.');
    // An unsupported source otherwise retries for commit indexing; isolate the budget retry.
    store.commitsCurrent = () => true;
    const importer = new Importer(store, [adapter]);
    importer.sync(['test']); await importer.settled();
    assert.equal(reads, 3001);
    assert.equal(importer.status.imported, 1);
    assert.equal(store.getSession(candidate.session.id)?.coverage?.history, 'complete');
    assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM messages').get()?.count, 3001);
    importer.sync(['test']); await importer.settled();
    assert.equal(reads, 3001);
    assert.equal(importer.status.unchanged, 1);
    store.db.prepare('UPDATE timeline_coverage SET note=? WHERE session_id=?')
      .run('Event history limited to 200,000 items / 32 MB per session.', candidate.session.id);
    importer.sync(['test']); await importer.settled();
    assert.equal(importer.status.imported, 1);
    assert.equal(reads, 6002);
  } finally { store.close(); }
});

test('derived facts and the keyword index rebuild from saved history, and identical refreshes keep them', () => {
  const store = new SessionGraphStore(':memory:');
  try {
    const c = { session: blankSession('test', 'id'), revision: 'r1', locator: {} }, prompt = (text: string) => [{ ...blankMessage('m', 1, 'user'), fragments: [{ kind: 'You' as const, text, time: 1 }] }];
    const matches = (text: string) => Number(store.db.prepare('SELECT count(*) AS n FROM search_messages WHERE search_messages MATCH ?').get(text)!.n);
    store.upsert(c); store.replace(c, prompt('alpha'), false);
    assert.deepEqual(store.derivedStatus(), { indexed: 1, total: 1 }); assert.equal(matches('alpha'), 1);
    store.rebuildDerived(); assert.deepEqual(store.derivedStatus(), { indexed: 0, total: 1 });
    assert.equal(store.deriveStale(5), 1); assert.equal(store.deriveStale(5), 0);
    assert.deepEqual(store.derivedStatus(), { indexed: 1, total: 1 }); assert.equal(matches('alpha'), 1, 'rebuilding never duplicates rows');
    const events = store.events(c.session.id).revision, keywordRevision = store.setting('keywordRevision');
    store.replace({ ...c, revision: 'r2' }, prompt('alpha'), false);
    assert.equal(store.events(c.session.id).revision, events, 'identical history keeps events and derived rows');
    assert.equal(store.setting('keywordRevision'), keywordRevision, 'identical history keeps search cursors valid');
    store.replace({ ...c, revision: 'r3' }, prompt('changed'), false);
    assert.equal(matches('alpha'), 0); assert.equal(matches('changed'), 1);
  } finally { store.close(); }
});

test('streaming edits retain indexed messages and remove stale terms, variants and turns atomically', () => {
  const store = new SessionGraphStore(':memory:');
  try {
    const c = { session: blankSession('test', 'live'), revision: 'r1', locator: {} };
    const prompt = (id: string, text: string) => ({ ...blankMessage(id, 1, 'user'), fragments: [{ kind: 'You' as const, text, time: 1 }] });
    const first = prompt('first', 'anchor');
    store.upsert(c);
    store.replace(c, [first, prompt('edit', 'variant'), prompt('edit', 'draft'), prompt('gone', 'obsolete')], false);
    assert.equal(store.db.prepare('SELECT count(*) n FROM message_variants').get()!.n, 1);
    store.db.exec(`CREATE TEMP TRIGGER keep_first BEFORE DELETE ON messages WHEN old.id='first'
      BEGIN SELECT RAISE(ABORT,'unchanged prompt deleted'); END;`);
    store.replace({ ...c, revision: 'r2' }, [first, prompt('edit', 'finished')], false);
    assert.equal(store.db.prepare('SELECT count(*) n FROM message_variants').get()!.n, 0);
    assert.equal(store.db.prepare('SELECT count(*) n FROM turns').get()!.n, 2);
    for (const table of ['search_sessions', 'search_messages']) {
      const count = (q: string) => store.db.prepare(`SELECT count(*) n FROM ${table} WHERE ${table} MATCH ?`).get(q)!.n;
      assert.equal(count('anchor'), 1);
      assert.equal(count('obsolete OR draft OR variant'), 0);
      assert.equal(count('finished'), 1);
    }
  } finally { store.close(); }
});

test('JSONL byte cursors do not skip or duplicate Unicode records and disclose malformed lines', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sessiongraph-jsonl-')), path = join(dir, 'history.jsonl');
  try {
    await writeFile(path, Array.from({ length: 500 }, (_, i) => JSON.stringify({ i, text: '星🌌é' })).join('\n') + '\n{broken');
    let cursor: number | undefined, partial = false; const values: number[] = [];
    do { const page = await readJSONL(path, cursor, 5000, 17); values.push(...page.rows.map((r) => r.value.i)); partial ||= page.partial; cursor = page.cursor; } while (cursor !== undefined);
    assert.deepEqual(values, Array.from({ length: 500 }, (_, i) => i)); assert.equal(partial, true);
  } finally { await rm(dir, { recursive: true }); }
});

test('Codex ignores mirrored conversation events and preserves explicit successful file evidence', () => {
  const c = { session: blankSession('codex', 'test'), revision: 'r', locator: {} };
  assert.equal(codexRecord({ type: 'event_msg', payload: { type: 'user_message', message: 'duplicate' } }, 1, c), undefined);
  const m = codexRecord({ type: 'response_item', ordinal: 3, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Local only' }] } }, 3, c)!;
  assert.equal(m.fragments[0].text, 'Local only');
  assert.equal(codexRecord({ type: 'event_msg', payload: { type: 'patch_apply_end', success: false, changes: { 'fail.ts': {} } } }, 4, c)!.files.length, 0);
  assert.deepEqual(codexRecord({ type: 'event_msg', payload: { type: 'patch_apply_end', success: true, changes: { 'old.ts': { move_path: 'new.ts' } } } }, 5, c)!.files.map((f) => f.path), ['old.ts', 'new.ts']);
  const item = codexRecord({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'FileChange', id: 'file-event', status: 'completed', changes: { '/work/file.ts': { type: 'add', content: 'text' } } } } }, 6, c)!;
  assert.deepEqual(item.files.map((f) => f.path), ['/work/file.ts']);
});

test('Codex desktop scaffolding is excluded from human prompts and titles without dropping real HTML prompts', () => {
  assert.equal(codexUserText('<external_codex_apps_open_page>{"page_id":null}</external_codex_apps_open_page>'), '');
  assert.equal(codexUserText('<environment_context><cwd>/work</cwd></environment_context>\nFix the app'), 'Fix the app');
  assert.equal(codexUserText('# AGENTS.md instructions for /work\nBuild notes'), '');
  assert.equal(codexUserText('Explain <div>hello</div>'), 'Explain <div>hello</div>');
  for (const tag of ['system_instruction', 'recommended_plugins']) {
    assert.equal(codexUserText(`<${tag}>Injected setup</${tag}>\nFix the app`), 'Fix the app');
    assert.equal(codexUserText(`<${tag}>Injected setup`), '');
    assert.equal(codexUserText(`Explain <${tag}>literal example</${tag}>`), `Explain <${tag}>literal example</${tag}>`);
  }
  assert.equal(codexUserText('[@codex-security](plugin://codex-security) Review this'), '[@codex-security](plugin://codex-security) Review this');
  const c = { session: blankSession('codex', 'test'), revision: 'r', locator: {} };
  const context = codexRecord({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<external_codex_apps_open_page>{}</external_codex_apps_open_page>' }] } }, 0, c)!;
  assert.deepEqual(context.fragments, []);
  assert.equal(context.events![0].kind, 'event'); assert.equal(context.events![0].role, 'system');
  const mixed = codexRecord({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<system_instruction>Injected</system_instruction>\n<recommended_plugins>Setup</recommended_plugins>\nActual prompt' }] } }, 1, c)!;
  assert.equal(mixed.fragments[0].text, 'Actual prompt');
  assert.equal(mixed.events![0].text, 'Actual prompt');
  const longContext = codexRecord({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `<system_instruction>${'x'.repeat(70_000)}</system_instruction>\nActual prompt` }] } }, 2, c)!;
  assert.equal(longContext.events![0].text, 'Actual prompt', 'context stripping happens before event payload limits');
});

test('JSONL preserves records above the old 2 MB cap across small byte pages', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sessiongraph-long-jsonl-')), path = join(dir, 'history.jsonl');
  try {
    await writeFile(path, JSON.stringify({ text: 'x'.repeat(2_500_000) }) + '\n' + JSON.stringify({ id: 'after' }) + '\n');
    let cursor: number | undefined, partial = false; const rows: unknown[] = [];
    do { const page = await readJSONL(path, cursor, 100_000, 10); assert.notEqual(page.cursor, cursor === undefined ? 0 : cursor); rows.push(...page.rows.map((r) => r.value)); partial ||= page.partial; cursor = page.cursor; } while (cursor !== undefined);
    assert.equal(partial, false);
    assert.deepEqual(rows, [{ text: 'x'.repeat(2_500_000) }, { id: 'after' }]);
  } finally { await rm(dir, { recursive: true }); }
});

test('Claude tool requests only become file evidence on a successful matching result', () => {
  const c = { session: blankSession('claude-code', 'test'), revision: 'r', locator: {} };
  const common = { session_id: 'test', parent_agent_id: null, parent_tool_use_id: null };
  const rows = claudeMessages([
    { ...common, type: 'assistant', uuid: 'a', message: { content: [{ type: 'tool_use', id: 't', name: 'Write', input: { file_path: '/work/test.ts' } }] } },
    { ...common, type: 'user', uuid: 'b', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] } },
    { ...common, type: 'user', uuid: 'c', message: { content: [{ type: 'tool_result', tool_use_id: 't', is_error: true, content: 'failed' }] } },
  ], c);
  assert.equal(rows[0].files.length, 0); assert.equal(rows[1].files[0].path, '/work/test.ts'); assert.equal(rows[2].files.length, 0);
});

test('a new source revision with identical history keeps saved rows and derived caches', async () => {
  const store = new SessionGraphStore(':memory:');
  let revision = 'r1', text = 'same';
  const adapter: SessionAdapter = {
    id: 'test', name: 'Test', description: '', capabilities: { history: true, forks: false, children: false, files: false },
    async detect() { return true; },
    async discover() { return { sessions: [{ session: { ...blankSession('test', 'id'), created: 1 }, revision, locator: {} }], projects: [], warnings: [], errors: [] }; },
    async read() { return { messages: [{ ...blankMessage('m', 1, 'user'), fragments: [{ kind: 'You', text, time: 1 }] }] }; },
  };
  const importer = new Importer(store, [adapter]);
  const sync = async () => { importer.start(['test']); await importer.settled(); };
  try {
    await sync();
    const first = store.getSession('test:id')!, rowid = () => store.db.prepare("SELECT rowid FROM messages WHERE session_id='test:id'").get()!.rowid;
    const savedRow = rowid(), timeline = store.db.prepare("SELECT revision FROM timeline_coverage WHERE session_id='test:id'").get()!.revision;
    revision = 'r2'; await sync();
    const second = store.getSession('test:id')!;
    assert.equal(importer.status.imported, 1);
    assert.equal(second.revision, 'r2'); assert.equal(store.revision('test:id'), 'r2');
    assert.equal(second.historyRevision, first.historyRevision);
    assert.equal(rowid(), savedRow, 'messages were not rewritten');
    assert.equal(store.db.prepare("SELECT revision FROM timeline_coverage WHERE session_id='test:id'").get()!.revision, timeline);
    await sync(); // unchanged source revision: nothing is read or rewritten
    assert.equal(importer.status.unchanged, 1);
    assert.equal(store.getSession('test:id')!.historyRevision, first.historyRevision);
    revision = 'r4'; text = 'edited'; await sync();
    assert.notEqual(store.getSession('test:id')!.historyRevision, first.historyRevision);
    assert.equal(JSON.parse(String(store.db.prepare("SELECT data FROM messages WHERE session_id='test:id'").get()!.data)).fragments[0].text, 'edited');
  } finally { store.close(); }
});
