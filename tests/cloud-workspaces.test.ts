import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { blankMessage, blankSession } from '../server/adapters/common';
import { BackgroundCloud, configureCloud } from '../server/background-cloud';
import { runCli } from '../server/cli';
import { LibraryService } from '../server/library-service';
import { codexAdapter } from '../server/adapters/codex';
import { identifyLegacy, saveGrants, workspaceList } from '../server/cloud-workspaces';
import { fingerprint } from '../server/library-query';
import { SessionGraphStore } from '../server/store';

const random = () => randomBytes(32).toString('base64url');
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const grant = (slug: string) => ({
  id: random(), slug, label: slug.toUpperCase(), token: `${random()}.${random()}`, expires: Date.now() + 86400000,
});

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'sessiongraph-workspaces-'));
  const env = process.env.SESSIONGRAPH_CLOUD_TOKEN;
  delete process.env.SESSIONGRAPH_CLOUD_TOKEN;
  t.after(async () => {
    if (env === undefined) delete process.env.SESSIONGRAPH_CLOUD_TOKEN;
    else process.env.SESSIONGRAPH_CLOUD_TOKEN = env;
    await rm(dir, { recursive: true, force: true });
  });
  const open = () => new SessionGraphStore(join(dir, 'sessiongraph.sqlite'));
  const worker: string[] = [];
  const io = {
    openLibrary: () => new LibraryService(open(), [{ ...codexAdapter, async detect() { return true; },
      async discover() { return { projects: [], sessions: [], warnings: [] }; } }]),
    async manageWorker(_path: string, action: string) { worker.push(action); },
  };
  async function cli(...args: string[]) {
    let output = '';
    const exit = await runCli([...args, '--json', '--data-dir', dir], {
      ...io, stdout: text => { output += text; }, stderr() {},
    });
    return { exit, ...JSON.parse(output) };
  }
  return { dir, cli, open, io, worker };
}

test('browser login verifies callback state and exchanges a verifier only with Cloud; a second login reuses the device', async t => {
  const { dir, cli } = await fixture(t);
  const personal = grant('personal'), work = grant('work');
  const fetchLocal = globalThis.fetch;
  let challenge = '', calls = 0;
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    assert.equal(path, 'https://app.sessiongraph.ai/api/v1/cli/exchange');
    assert.equal(init.redirect, 'error');
    const { verifier, known } = JSON.parse(String(init.body));
    assert.equal(hash(verifier), challenge);
    calls++;
    assert.equal(known.length, calls === 1 ? 0 : 2);
    return Response.json({ workspaces: [personal, work].map(({ token, ...w }) =>
      calls === 1 ? { ...w, token } : { ...w, digest: hash(token) }) });
  });
  for (const action of ['connected', 'connected', 'canceled', 'failed']) {
    let output = '';
    let show!: (url: URL) => void;
    const link = new Promise<URL>(resolve => { show = resolve; });
    const result = runCli(['login', '--json', '--no-browser', '--data-dir', dir], {
      stdout: text => { output += text; },
      stderr: text => { show(new URL(text.trim().split('\n').at(-1)!)); },
    });
    const url = await link;
    assert.equal(url.origin, 'https://app.sessiongraph.ai');
    assert.equal(url.pathname, '/login/cli');
    const params = url.searchParams;
    assert.equal(params.has('verifier'), false);
    challenge = params.get('challenge')!;
    const callback = new URL(`http://127.0.0.1:${params.get('port')}/callback`);
    callback.searchParams.set('code', `cli_${random()}.${random()}`);
    assert.equal((await fetchLocal(callback)).status, 400);
    callback.searchParams.set('state', params.get('state')!);
    if (action === 'canceled') callback.searchParams.set('error', 'denied');
    if (action === 'failed') t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 401 }));
    const response = await fetchLocal(callback, { redirect: 'manual' });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), `https://app.sessiongraph.ai/login/cli/${action}`);
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(await result, action === 'connected' ? 0 : 1);
    for (const w of [personal, work]) assert.ok(!output.includes(w.token));
    const files = (await readdir(dir)).filter(name => name.endsWith('.cloud'));
    assert.equal(files.length, 2);
    if (process.platform !== 'win32') for (const file of files)
      assert.equal((await stat(join(dir, file))).mode & 0o777, 0o600);
  }
  assert.equal(calls, 2);
  const list = await cli('workspaces');
  assert.deepEqual(list.data.workspaces.map((w: any) => [w.slug, w.automatic]), [['personal', false], ['work', false]]);
  assert.equal((await cli('sync')).exit, 2);
  assert.equal((await cli('sync', '--to', 'unknown')).exit, 2);
  assert.equal(calls, 2, 'no uploads or network requests without setup');
});

test('legacy automatic sync keeps its approvals; independent workspaces filter before sending IDs and checkpoint separately', async t => {
  const { dir, cli, open } = await fixture(t);
  const personal = grant('personal'), work = grant('work');
  const store = open();
  t.after(() => store.close());
  store.setting('selected', ['codex']);
  const ids = ['office', 'private', 'unassigned'];
  for (const name of ids) {
    const session = blankSession('codex', name, name === 'unassigned' ? '' : join(dir, name));
    const candidate = { session, revision: 'v1', locator: {} };
    store.upsert(candidate);
    store.replace(candidate, [blankMessage('msg', 1, 'user')], false);
  }
  const version = random();
  const all = { mode: 'all' as const, version, ids: [] };
  await configureCloud(store, ['codex'], false, personal.token, async () => all);
  const checked = new Map<string, string[][]>([['personal', []], ['work', []]]);
  const revisions = new Map<string, string>();
  let workIDs: string[] = [], failWork = true;
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (init.method === 'PUT') return new Response();
    const auth = new Headers(init.headers).get('Authorization');
    const space = [personal, work].find(w => auth === `Bearer ${w.token}`)!;
    assert.ok(space);
    const body = JSON.parse(String(init.body));
    const route = path.split('/').at(-1);
    if (route === 'workspace') return Response.json(personal);
    if (route === 'projects') {
      if (body.selection) {
        assert.equal(space, work);
        workIDs = body.selection.projects.map((p: any) => p.id);
      }
      return Response.json(space === personal ? all : { version, mode: 'selected', ids: workIDs });
    }
    if (route === 'check') {
      if (space === work && failWork) throw new Error('offline');
      checked.get(space.slug)!.push(body.ids);
      return Response.json({ projectVersion: version, revisions: body.ids.map(() => null) });
    }
    if (route === 'start') {
      const ticket = `${space.slug}:${body.session.id}`;
      revisions.set(ticket, body.revision);
      return Response.json({ ticket, uploads: [{ url: 'https://test.s3.us-east-1.amazonaws.com/part', headers: {} }] });
    }
    if (route === 'commit') return Response.json({ saved: revisions.has(body.ticket) });
    if (route === 'logout') return Response.json({ revoked: space === work });
    throw new Error('Unexpected request');
  });
  await identifyLegacy(store);
  assert.equal(workspaceList(store)[0].automatic, true);
  saveGrants(store, store.setting('cloudGeneration'), [work]);
  process.env.SESSIONGRAPH_CLOUD_TOKEN = personal.token;
  assert.equal((await cli('sync', '--all', '--yes')).exit, 2);
  const workSetup = await cli('sync', '--to', 'work', '--include', join(dir, 'office'), '--auto', '--yes');
  assert.equal(workSetup.exit, 1, 'initial transfer failed, saved settings remain retryable');
  assert.deepEqual(workIDs, [fingerprint(['directory', join(dir, 'office')])]);
  assert.equal((await cli('sync', '--to', 'work', '--dry-run')).data.workspaces[0].selected, 1);
  const sync = async () => { const cloud = new BackgroundCloud(store); cloud.check(); await cloud.idle(); };
  await sync();
  assert.equal(checked.get('personal')![0].length, 3);
  assert.equal((await cli('status', '--to', 'personal')).data.workspaces[0].error, undefined);
  assert.match((await cli('status', '--to', 'work')).data.workspaces[0].error, /interrupted/);
  failWork = false;
  await sync();
  await sync();
  assert.deepEqual(checked.get('work'), [[fingerprint(['session', 'codex:office'])]]);
  assert.equal(checked.get('personal')!.length, 1);
  assert.equal(revisions.size, 4);
  assert.equal((await cli('sync', '--no-auto', '--to', 'work')).exit, 0);
  assert.deepEqual(workspaceList(store).map(w => w.automatic), [true, false]);
  assert.equal((await cli('logout', 'work')).exit, 0);
  assert.deepEqual(workspaceList(store).map(w => w.slug), ['personal']);
  assert.equal((await readdir(dir)).filter(name => name.endsWith('.cloud')).length, 1);
  await sync();
  assert.equal(checked.get('personal')!.length, 1);
});

test('first sync guides setup; later runs reuse only approved destinations and hand off checkpoints to one worker', async t => {
  const { dir, cli, open, io, worker } = await fixture(t);
  const personal = grant('personal'), work = grant('work'), store = open();
  t.after(() => store.close());
  saveGrants(store, undefined, [personal, work]);
  for (const name of ['office', 'scratch']) {
    const session = blankSession('codex', name, name === 'scratch' ? '' : join(dir, name));
    const c = { session, revision: 'v1', locator: {} };
    store.upsert(c);
    store.replace(c, [blankMessage('msg', 1, 'user')], false);
  }
  const policies = new Map(), saved = new Map();
  const requests: string[] = [];
  let commits = 0, checks = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'PUT') return new Response();
    const auth = new Headers(init.headers).get('Authorization');
    const w = [personal, work].find(w => auth === `Bearer ${w.token}`)!;
    requests.push(w.slug);
    const body = JSON.parse(String(init.body));
    const route = url.split('/').at(-1);
    if (route === 'projects') {
      if (body.selection) policies.set(w.slug, { version: random(), mode: body.selection.mode,
        ids: body.selection.projects?.map((p: { id: string }) => p.id) ?? [] });
      return Response.json(policies.get(w.slug) ?? { version: random(), mode: 'unconfigured', ids: [] });
    }
    if (route === 'check') {
      checks++;
      return Response.json({ projectVersion: policies.get(w.slug).version, revisions: body.ids.map((id: string) => saved.get(w.slug + id) ?? null) });
    }
    if (route === 'start') {
      saved.set(w.slug + body.session.id, body.revision);
      return Response.json({ ticket: random(), uploads: [{ url: 'https://test.s3.us-east-1.amazonaws.com/part', headers: {} }] });
    }
    if (route === 'commit') { commits++; return Response.json({ saved: true }); }
    if (route === 'logout') return Response.json({ revoked: true });
    throw Error(route);
  });
  async function terminal(args: string[], answers: string[]) {
    let text = '';
    const code = await runCli(['sync', ...args], { ...io, stdout: s => { text += s; }, stderr() {},
      async ask(question) { text += question; assert.ok(answers.length, question); return answers.shift()!; } });
    assert.equal(code, 0, text);
    assert.deepEqual(answers, []);
    return text;
  }
  const cancelled = await terminal([], ['1', '1', '1', '1', 'n']);
  assert.match(cancelled, /2 histories.*partial/);
  assert.equal(policies.size, 0);
  assert.equal(commits, 0);
  assert.deepEqual(worker, []);
  assert.match(await terminal([], ['1', '1', '1', 'yes']), /2 uploaded/);
  assert.deepEqual(worker, ['enable']);
  assert.equal(commits, 2);
  assert.equal(checks, 1);
  const cloud = new BackgroundCloud(store);
  cloud.check(); await cloud.idle();
  assert.equal(checks, 1, 'no repeated background uploads on restart');
  assert.match(await terminal([], []), /2 unchanged/);
  assert.deepEqual([...new Set(requests)], ['personal']);
  const before = requests.length;
  await terminal(['--local'], []);
  assert.equal(requests.length, before);
  await terminal(['--configure'], ['2', '2', '1', '2', 'y']);
  assert.equal(commits, 3);
  assert.deepEqual(worker, ['enable']);
  const result = await cli('sync');
  assert.equal(result.exit, 0);
  assert.deepEqual(result.data.workspaces.map((w: any) => [w.slug, w.mode, w.unchanged]),
    [['personal', 'automatic', 2], ['work', 'manual', 1]]);
  assert.equal(commits, 3);
  const count = checks;
  const preview = await cli('sync', '--dry-run');
  assert.equal(preview.exit, 0);
  assert.deepEqual(preview.data.workspaces.map((w: any) => [w.slug, w.unchanged]), [['personal', 2], ['work', 1]]);
  assert.equal((await cli('sync', '--to', 'personal', '--no-auto')).exit, 0);
  assert.equal(checks, count);
  assert.deepEqual(worker, ['enable', 'disable']);
  assert.equal((await cli('sync', '--to', 'work', '--auto', '--yes')).exit, 0);
  assert.equal((await cli('logout', 'work')).exit, 0);
  assert.deepEqual(worker, ['enable', 'disable', 'enable', 'disable']);
  assert.equal((await cli('status')).data.workspaces[0].mode, 'manual');
});
