import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { blankMessage, blankSession } from '../server/adapters/common';
import { BackgroundCloud, configureCloud } from '../server/background-cloud';
import { runCli } from '../server/cli';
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
  async function cli(...args: string[]) {
    let output = '';
    const exit = await runCli([...args, '--json', '--data-dir', dir], {
      stdout: text => { output += text; }, stderr() {},
    });
    return { exit, ...JSON.parse(output) };
  }
  return { dir, cli, open: () => new SessionGraphStore(join(dir, 'sessiongraph.sqlite')) };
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
  for (const action of ['approve', 'approve', 'deny']) {
    let output = '';
    let show!: (url: URL) => void;
    const link = new Promise<URL>(resolve => { show = resolve; });
    const result = runCli(['login', '--json', '--no-browser', '--data-dir', dir], {
      stdout: text => { output += text; },
      stderr: text => { show(new URL(text.trim().split('\n').at(-1)!)); },
    });
    const url = await link;
    assert.equal(url.origin, 'https://app.sessiongraph.ai');
    assert.equal(url.pathname, '/settings/connections/cli');
    const params = url.searchParams;
    assert.equal(params.has('verifier'), false);
    challenge = params.get('challenge')!;
    const callback = new URL(`http://127.0.0.1:${params.get('port')}/callback`);
    callback.searchParams.set('code', `cli_${random()}.${random()}`);
    assert.equal((await fetchLocal(callback)).status, 400);
    callback.searchParams.set('state', params.get('state')!);
    if (action === 'deny') callback.searchParams.set('error', 'denied');
    const response = await fetchLocal(callback);
    assert.equal(response.status, 200);
    assert.equal(await result, action === 'deny' ? 1 : 0);
    for (const w of [personal, work]) assert.ok(!output.includes(w.token));
    const files = (await readdir(dir)).filter(name => name.endsWith('.cloud'));
    assert.equal(files.length, 2);
    if (process.platform !== 'win32') for (const file of files)
      assert.equal((await stat(join(dir, file))).mode & 0o777, 0o600);
  }
  assert.equal(calls, 2);
  const list = await cli('workspaces');
  assert.deepEqual(list.data.workspaces.map((w: any) => [w.slug, w.automatic]), [['personal', false], ['work', false]]);
  assert.equal((await cli('cloud', 'auto', 'on', '--yes')).exit, 2);
  assert.equal((await cli('cloud', 'sync', '--selected', '--yes', '--workspace', 'unknown')).exit, 2);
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
  assert.equal((await cli('cloud', 'sync', '--selected', '--yes')).exit, 2);
  assert.equal((await cli('cloud', 'projects', '--all', '--confirm-all', '--yes')).exit, 2);
  assert.equal((await cli('cloud', 'projects', '--workspace', 'work', '--include', join(dir, 'office'), '--yes')).exit, 0);
  assert.deepEqual(workIDs, [fingerprint(['directory', join(dir, 'office')])]);
  assert.equal((await cli('cloud', 'sync', '--workspace', 'work', '--all', '--dry-run')).data.selected, 1);
  assert.equal((await cli('cloud', 'auto', 'on', '--workspace', 'work', '--yes')).exit, 0);
  const sync = async () => { const cloud = new BackgroundCloud(store); cloud.check(); await cloud.idle(); };
  await sync();
  assert.equal(checked.get('personal')![0].length, 3);
  assert.equal((await cli('cloud', 'auto', 'status', '--workspace', 'personal')).data.cloud.error, undefined);
  assert.match((await cli('cloud', 'auto', 'status', '--workspace', 'work')).data.cloud.error, /interrupted/);
  failWork = false;
  await sync();
  await sync();
  assert.deepEqual(checked.get('work'), [[fingerprint(['session', 'codex:office'])]]);
  assert.equal(checked.get('personal')!.length, 1);
  assert.equal(revisions.size, 4);
  assert.equal((await cli('cloud', 'auto', 'off', '--workspace', 'work')).exit, 0);
  assert.deepEqual(workspaceList(store).map(w => w.automatic), [true, false]);
  assert.equal((await cli('logout', '--workspace', 'work')).exit, 0);
  assert.deepEqual(workspaceList(store).map(w => w.slug), ['personal']);
  assert.equal((await readdir(dir)).filter(name => name.endsWith('.cloud')).length, 1);
  await sync();
  assert.equal(checked.get('personal')!.length, 1);
});
