import test from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { cloudSync } from '../server/cloud-sync';
import { SessionGraphStore } from '../server/store';
import { blankMessage, blankSession } from '../server/adapters/common';
import { runCli } from '../server/cli';

test('cloud sync requires a selection and explicit intent before opening the library', async () => {
  for (const args of [[], ['--yes'], ['--all'], ['--all','--dry-run','--yes'], ['--all','--session','s','--yes']]) {
    let opened = false;
    const status = await runCli(['cloud','sync',...args], {
      openLibrary: () => { opened = true; throw Error(); }, stderr: () => {},
    });
    assert.equal(status, 2);
    assert.equal(opened, false);
  }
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
    async check(ids: string[]) { requests.push('check'); assert.equal(ids.length, 1); return { revisions:[revision] }; },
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
