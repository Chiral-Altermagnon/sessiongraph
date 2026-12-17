import test from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { setImmediate as yieldToIO } from 'node:timers/promises';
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
    async check(ids: string[]) { return { revisions: ids.map(id => saved.get(id) ?? null) }; },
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
