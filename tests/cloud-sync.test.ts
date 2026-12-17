import test from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import { cloudConnect, cloudSync } from '../server/cloud-sync';
import { LibraryService } from '../server/library-service';
import { codexAdapter } from '../server/adapters/codex';
import { MODEL_KEY } from '../server/semantic/model';
import { semanticVersion } from '../server/semantic/text';
import { SessionGraphStore } from '../server/store';
import { blankMessage, blankSession } from '../server/adapters/common';
import { runCli } from '../server/cli';
import { projectInventory, selectProjects } from '../server/cloud-projects';
import { fingerprint } from '../server/library-query';
import { resolve } from 'node:path';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';

const projectVersion = 'v'.repeat(43);
const projects = async () => ({ version: projectVersion, mode: 'all' as const, ids: [] });

test('token automation verifies the destination, requires explicit selection and publishes only chosen labels and IDs', async t => {
  const store = new SessionGraphStore(':memory:');
  const previous = process.env.SESSIONGRAPH_CLOUD_TOKEN;
  process.env.SESSIONGRAPH_CLOUD_TOKEN = 'fixture';
  t.after(() => {
    if (previous === undefined) delete process.env.SESSIONGRAPH_CLOUD_TOKEN;
    else process.env.SESSIONGRAPH_CLOUD_TOKEN = previous;
    store.close();
  });
  for (const name of ['work', 'personal'])
    store.upsert({ session: blankSession('codex', name, resolve('/missing/private', name)), revision: '1', locator: {} });
  store.setting('selected', ['codex']);
  const library = new LibraryService(store, [{ ...codexAdapter, async detect() { return true; },
    async discover() { return { projects: [], sessions: [], warnings: [] }; } }]);
  const requests: any[] = [];
  let selection: any;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/workspace')) return Response.json({ slug: 'work', id: 'w'.repeat(43) });
    assert.match(url, /\/sync\/projects$/);
    const body = JSON.parse(String(init.body));
    requests.push(body);
    if (body.selection) selection = body.selection;
    return Response.json({
      version: projectVersion,
      mode: selection?.mode ?? 'unconfigured',
      ids: selection?.projects?.map((p: any) => p.id) ?? [],
    });
  });
  const cli = (...args: string[]) =>
    runCli([...args, '--json'], {
      openLibrary: () => library, stdout() {}, stderr() {},
    });
  t.mock.method(library, 'close', () => {});
  const sync = (...args: string[]) => cli('sync', '--to', 'work', ...args);
  assert.equal(await cli('projects'), 0);
  assert.equal(await sync('--all'), 2);
  assert.equal(await cli('sync', '--to', 'other', '--all', '--yes'), 2);
  assert.equal(await sync('--all', '--include', 'work', '--yes'), 2);
  assert.equal(await cli('projects', '--publish'), 2);
  assert.equal(requests.length, 0);
  assert.equal(await sync('--include', '/missing/private', '--yes'), 2);
  assert.equal(await sync('--include', resolve('/missing/private/work'), '--yes'), 0);
  assert.deepEqual(
    requests.find(r => r.selection).selection.projects.map((p: any) => p.label),
    ['work'],
  );
  assert.doesNotMatch(JSON.stringify(requests), /personal|private|missing/);
  assert.equal(await cli('projects', '--publish', '--yes'), 0);
  assert.equal(requests.at(-1).catalog.length, 2);
  assert.doesNotMatch(JSON.stringify(requests), /private|missing|directories/);
  assert.equal(await sync('--all', '--yes'), 0);
  assert.deepEqual(requests.filter(r => r.selection).at(-1).selection, { mode: 'all', confirmed: true });
  assert.equal(await sync('--none', '--yes'), 0);
  assert.deepEqual(requests.at(-1).selection, { mode: 'selected', projects: [] });
});

test('project selection uses exact Git and directory identities before checkpoints, tools and vectors', async t => {
  const root = await mkdtemp(resolve(tmpdir(), 'sg-projects-'));
  const store = new SessionGraphStore(':memory:');
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  store.setting('semantic', { enabled: true });
  const paths = ['work/demo', 'clone/demo', 'private/demo', 'work/demo/nested', 'folder', 'folder/other'];
  for (const [index, name] of [...paths, ''].entries()) {
    const dir = name ? resolve(root, name) : '';
    if (dir) await mkdir(dir, { recursive: true });
    if (index < 4) {
      execFileSync('git', ['init', '-q', dir]);
      execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', `git@example.org:${index < 2 ? 'team' : index}/demo.git`]);
    }
    const session = { ...blankSession('codex', String(index), dir), title: name, projectID: 'global' };
    const c = { session, revision: 'v1', locator: {} };
    store.upsert(c);
    store.replace(c, [blankMessage('m', 1, 'user')], false);
    const saved = store.getSession(session.id)!;
    const v = new Float32Array(768);
    v[0] = 1;
    store.db
      .prepare('INSERT INTO semantic_sessions VALUES (?,?,?,?,?)')
      .run(saved.id, semanticVersion(saved), MODEL_KEY, 1, 1);
    store.db.prepare('INSERT INTO semantic_chunks VALUES (?,?,?,?)').run(saved.id, 0, name, Buffer.from(v.buffer));
  }
  const inventory = await projectInventory(store);
  assert.equal(inventory.unassigned, 1);
  assert.equal(inventory.projects.length, 5);
  const ids = selectProjects(inventory, [resolve(root, 'work/demo'), resolve(root, 'folder')]).map(p => p.id);
  assert.equal(ids.length, 2);
  const allowed = [0, 1, 4].map(i => fingerprint(['session', `codex:${i}`])).sort();
  const seen: string[] = [],
    indexed: string[] = [],
    sent: string[] = [];
  const policy = { mode: 'selected' as const, ids, version: projectVersion };
  const transport = {
    async projects() {
      return policy;
    },
    async check(batch: string[]) {
      seen.push(...batch);
      return { projectVersion, revisions: batch.map(() => null), indexed: batch.map(() => null) };
    },
    async start({ session }: any) {
      sent.push(session.id);
      return { ticket: 'fixture', uploads: [{ url: 'fixture', headers: {} }] };
    },
    async put() {},
    async commit() {
      return { saved: true };
    },
    async index(items: { id: string }[]) {
      indexed.push(...items.map(i => i.id));
      return { indexed: items.length };
    },
  };
  const options = { tools: true, dryRun: false, semantic: true };
  const dry = await cloudSync(store, { ...options, selectedOnly: true, dryRun: true }, transport);
  assert.equal(dry.selected, 3);
  assert.equal(dry.semantic, 3);
  await assert.rejects(
    cloudSync(store, options, {
      ...transport,
      async projects() {
        return { ...policy, mode: 'unconfigured' };
      },
    }),
    /Choose projects/,
  );
  assert.deepEqual(seen, []);
  const result = await cloudSync(store, options, transport);
  assert.equal(result.blocked, 4);
  for (const actual of [seen, sent, indexed]) assert.deepEqual(actual.sort(), allowed);
  assert.equal((await cloudSync(store, { ...options, session: 'codex:2' }, transport)).uploaded, 0);
  assert.equal(seen.length, 3);
  execFileSync('git', ['-C', resolve(root, 'clone/demo'), 'remote', 'set-url', 'origin', 'git@example.org:personal/demo.git']);
  assert.equal((await cloudSync(store, { ...options, session: 'codex:1' }, transport)).uploaded, 0);
  assert.equal(seen.length, 3, 'a previously approved origin cannot authorize a different repository');
  await assert.rejects(
    cloudSync(store, options, {
      ...transport,
      async check() {
        return { projectVersion: 'changed', revisions: [] };
      },
    }),
    /settings changed/,
  );
});

test('sync rejects ambiguous scopes, previews with side effects and obsolete commands before opening the library', async () => {
  for (const args of [['cloud', 'sync'], ['sync', '--yes'], ['sync', '--all'], ['sync', '--to', 'work', '--local'],
    ['sync', '--to', 'work', '--all','--dry-run','--yes'], ['sync', '--to', 'work', '--all','--session','s','--yes']]) {
    let opened = false;
    const status = await runCli(args, {
      openLibrary: () => { opened = true; throw Error(); }, stderr: () => {},
    });
    assert.equal(status, 2);
    assert.equal(opened, false);
  }
});

test('client applies supported source settings atomically without clearing custom paths or sharing credentials', async t => {
  const store = new SessionGraphStore(':memory:');
  const service = new LibraryService(store, [codexAdapter]);
  t.after(() => service.close());
  store.setting('sourcePaths', { codex: '/private/custom' });
  const seen: unknown[] = [];
  const once = { once: true };
  const settings = { access: 'paused' as const, selected: ['codex'], autoImport: true };
  assert.deepEqual(await cloudConnect(service, once, async state => {
    seen.push(state); return { settings };
  }), settings);
  assert.deepEqual(seen, [
    { selected: [], supported: ['codex'], autoImport: false },
    { selected: ['codex'], supported: ['codex'], autoImport: true },
  ]);
  await assert.rejects(cloudConnect(service, once, async () => ({
    settings: { ...settings, selected: ['unrecognized'], autoImport: false },
  })), /Unsupported/);
  assert.equal(store.autoImportEnabled(), true);
  assert.deepEqual(store.selected(), ['codex']);
  assert.deepEqual(store.setting('sourcePaths'), { codex: '/private/custom' });
});

test('semantic export attaches current vectors to unchanged sessions, honors policy and excludes stale data', async t => {
  const store = new SessionGraphStore(':memory:');
  t.after(() => store.close());
  store.setting('semantic', { enabled: true });
  const candidate = { session: blankSession('codex', 'id'), locator: {}, revision: 'one' };
  store.upsert(candidate);
  store.replace(candidate, [blankMessage('a', 10, 'user')], false);
  const session = store.getSession(candidate.session.id)!;
  const vector = new Float32Array(768);
  vector.set([0.5, -0.5]);
  store.db.prepare('INSERT INTO semantic_sessions VALUES (?,?,?,?,?)').run(session.id, semanticVersion(session), MODEL_KEY, 1, 1);
  store.db.prepare('INSERT INTO semantic_chunks VALUES (?,?,?,?)').run(session.id, 0, 'token=secret-value', Buffer.from(vector.buffer));
  let revision: string | null = null;
  const policy = { access: 'conversation' as const, selected: ['codex'] };
  let writes = 0;
  const transport = {
    projects,
    async check() { return { projectVersion, revisions: [revision], indexed: [null], policy }; },
    async start(data: any) { revision = data.revision; return { ticket: 't', uploads: [{ url: 'local', headers: {} }] }; },
    async put() {}, async commit() { return { saved: true }; },
    async index(items: { revision: string; chunks: { vector: string; excerpt: string }[] }[]) {
      writes++;
      assert.equal(items[0].revision, revision);
      assert.equal(items[0].chunks[0].excerpt, 'token=[redacted]');
      assert.equal(Buffer.from(items[0].chunks[0].vector, 'base64').readInt8(1), -127);
      return { indexed: items.length };
    },
  };
  const options = { dryRun: false, tools: false };
  await cloudSync(store, options, transport);
  assert.equal(writes, 0);
  assert.equal((await cloudSync(store, { ...options, semantic: true }, transport)).unchanged, 1);
  assert.equal(writes, 1);
  store.db.exec("UPDATE semantic_sessions SET version='old'");
  assert.equal((await cloudSync(store, { ...options, semantic: true }, transport)).semantic, 0);
  policy.selected = [];
  assert.equal((await cloudSync(store, options, transport)).blocked, 1);
  assert.equal(writes, 1);
});

test('private export masks credentials, skips excluded content and resumes by saved revision', async t => {
  const store = new SessionGraphStore(':memory:');
  t.after(() => store.close());
  const selected = { ...blankSession('codex','chosen','/example/private'), created: 100, updated: 400, title:'Selected' };
  const message = { ...blankMessage('native-id', 200, 'user'), fragments: [
    { kind:'You' as const, text:'password=do-not-upload\n' + 'a'.repeat(70000), time:200 },
    { kind:'Tool' as const, text:'Tool result', time:200 },
  ] };
  for (const session of [selected, { ...selected, id:'codex:other', nativeID:'other', directory:'/other' }]) {
    const candidate = { session, revision:'one', locator:{} };
    store.upsert(candidate); store.replace(candidate, [message], false);
  }
  const requests: string[] = [], chunks: string[] = [];
  let revision: string | null = null, manifest: any;
  const transport = {
    projects,
    async check(ids: string[]) { requests.push('check'); assert.equal(ids.length, 1); return { projectVersion, revisions:[revision] }; },
    async start(data: unknown) {
      requests.push('start'); manifest = data;
      return { ticket:'test', uploads:[{ url:'fixture', headers:{} }] };
    },
    async put(_: unknown, data: Buffer) { chunks.push(gunzipSync(data).toString()); },
    async commit() { requests.push('commit'); revision = manifest.revision; return { saved:true }; },
  };
  const options = { directory:'/example', dryRun:true, tools:false };
  assert.equal((await cloudSync(store, options, transport)).selected, 1);
  assert.deepEqual(requests, []);
  options.dryRun = false;
  assert.equal((await cloudSync(store, options, transport)).uploaded, 1);
  assert.doesNotMatch(JSON.stringify(manifest) + chunks[0], /native-id|do-not-upload|Tool result|\/example|chosen/);
  assert.ok(JSON.parse(chunks[0]).entries.map((e: any) => e.text).join('').endsWith('a'.repeat(70000)));
  assert.equal((await cloudSync(store, options, transport)).unchanged, 1);
  assert.deepEqual(requests, ['check', 'start', 'commit', 'check']);
  assert.equal((await cloudSync(store, { ...options, tools:true }, transport)).uploaded, 1);
  assert.match(chunks[1], /Tool result/);
});

test('sync preserves exact provider identities and rejects a link change during export even when prompts are unchanged', async t => {
  const store = new SessionGraphStore(':memory:');
  t.after(() => store.close());
  const providers = ['codex', 'opencode', 'claude-code'].map(source => blankSession(source, 'same'));
  const thread = { ...blankSession('t3-code', 'same'), linkedSessionIDs: providers.map(s => s.id) };
  const message = { ...blankMessage('u', 10, 'user'), fragments: [{ kind: 'You' as const, text: 'Same', time: 10 }] };
  for (const session of [...providers, thread]) {
    const candidate = { session, revision: 'one', locator: {} };
    store.upsert(candidate); store.replace(candidate, [message], false);
  }
  const saved = new Map<string, string>();
  const manifests = new Map<string, { id: string; linkedSessionIDs?: string[] }>();
  const transport = {
    projects,
    async check(ids: string[]) { return { projectVersion, revisions: ids.map(id => saved.get(id) ?? null) }; },
    async start({ session, revision }: { session: { id: string; source: string }; revision: string }) {
      manifests.set(session.source, session);
      saved.set(session.id, revision);
      return { ticket: session.id, uploads: [{ url: 'fixture', headers: {} }] };
    },
    async put() {}, async commit() { return { saved: true }; },
  };
  const options = { tools: false, dryRun: false };
  assert.equal((await cloudSync(store, { ...options, sources: ['codex'] }, transport)).uploaded, 1);
  assert.deepEqual([...manifests.keys()], ['codex']);
  assert.equal((await cloudSync(store, options, transport)).uploaded, 3);
  const app = manifests.get('t3-code')!;
  assert.deepEqual(app.linkedSessionIDs, providers.map(s => manifests.get(s.source!)!.id));
  assert.equal(saved.size, 4);
  assert.equal((await cloudSync(store, options, transport)).unchanged, 4);
  const unlink = { session: { ...thread, linkedSessionIDs: [] }, revision: 'two', locator: {} };
  await assert.rejects(cloudSync(store, { ...options, session: thread.id }, {
    ...transport,
    async check() {
      store.replace(unlink, [message], false);
      return { projectVersion, revisions: [null] };
    },
  }), /changed during export/);
  assert.equal((await cloudSync(store, options, transport)).uploaded, 1);
  assert.equal(manifests.get('t3-code')!.id, app.id);
  assert.deepEqual(manifests.get('t3-code')!.linkedSessionIDs, []);
});

test('sync includes imported legacy history, skips pending discoveries and resumes after a failed upload', async t => {
  const store = new SessionGraphStore(':memory:');
  t.after(() => store.close());
  for (let i = 0; i < 13; i++) {
    const session = { ...blankSession('codex', String(i), ''), title: `Session ${i}` };
    const candidate = { session, revision: 'one', locator: {} };
    store.upsert(candidate);
    if (i < 12) store.replace(candidate, [{
      ...blankMessage('prompt', 100, 'user'), fragments: [{ kind: 'You', text: session.title, time: 100 }],
    }], i === 0);
  }
  store.db.exec('UPDATE sessions SET history_revision=NULL');
  const saved = new Map<string, string>();
  const staged = new Map<string, { title: string; revision: string }>();
  const texts = new Map<string, string>();
  let interrupted = false;
  const transport = {
    projects,
    async check(ids: string[]) { return { projectVersion, revisions: ids.map(id => saved.get(id) ?? null) }; },
    async start(data: any) {
      const { session: { id, title }, revision } = data;
      assert.equal(data.previous, saved.get(id) ?? null);
      assert.notEqual(revision, saved.get(id));
      staged.set(id, { title, revision });
      return { ticket: id, uploads: [{ url: id, headers: {} }] };
    },
    async put({ url }: { url: string }, data: Buffer) {
      await yieldToIO();
      if (!interrupted) { interrupted = true; throw Error('Disconnected'); }
      texts.set(url, JSON.parse(gunzipSync(data).toString()).entries[0].text);
    },
    async commit(ticket: string) {
      const { title, revision } = staged.get(ticket)!;
      assert.equal(texts.get(ticket), title);
      saved.set(ticket, revision);
      return { saved: true };
    },
  };
  const options = { dryRun: false, tools: false };
  await assert.rejects(cloudSync(store, options, transport), /interrupted/);
  const completed = saved.size;
  assert.ok(completed > 0 && completed < 12);
  assert.deepEqual(await cloudSync(store, options, transport), {
    ...options, selected: 13, pending: 1, partial: 1, uploaded: 12 - completed, unchanged: completed,
  });
  assert.equal(saved.size, 12);
  store.db.prepare('UPDATE sessions SET imported_at=imported_at+1 WHERE title=?').run('Session 0');
  assert.equal((await cloudSync(store, options, transport)).uploaded, 1);
});
