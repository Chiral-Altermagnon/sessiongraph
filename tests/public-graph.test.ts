import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes, createHash } from 'node:crypto';
import { DEFAULT_PUBLISHING, PUBLIC_FIELDS, PUBLIC_GRAPH_MAX_BYTES, PUBLIC_GRAPH_MAX_MESSAGE_TIMES, newestPublicSessionFirst, publishableGraph, publishingSettings, validatePublicGraph, publicGraphLayout, publicModel } from '@sessiongraph/core/public-graph';
import { publicModelLabel } from '@sessiongraph/core/public-model';
import { PublishingClient, preparePublicGraph } from '../server/publishing';
import { SessionGraphStore } from '../server/store';
import { blankSession, blankMessage } from '../server/adapters/common';
import { publicGraphStats, publicSummary } from '@sessiongraph/core/public-stats';
import { publicGraphThumbnail } from '@sessiongraph/core/public-thumbnail';

const secretSession = (id = 'native-secret') => ({ ...blankSession('opencode', id), title: 'Secret client', directory: '/private/customer/code', projectID: 'private-project', nativeID: id, model: 'openai/gpt-6-astra', created: 1700000000000, tokens: 123, activity: { firstMessageAt: 1700000000100, lastMessageAt: 1700000000900, userMessages: 1, untimedUserMessages: 0 }, coverage: { history: 'complete' as const } });

test('publishing defaults include every shareable field and use the Harness label', () => {
  assert.equal(PUBLIC_FIELDS.harness, 'Harness');
  for (const key of Object.keys(PUBLIC_FIELDS) as (keyof typeof PUBLIC_FIELDS)[]) assert.equal(DEFAULT_PUBLISHING[key], true);
  assert.deepEqual(publishingSettings(undefined), DEFAULT_PUBLISHING);
  assert.deepEqual(publishingSettings({}), DEFAULT_PUBLISHING);
  const settings = publishingSettings(undefined);
  settings.harness = false;
  assert.equal(DEFAULT_PUBLISHING.harness, true);
  assert.equal(publishingSettings(settings).harness, false);
});

test('all publishing field combinations omit disabled fields and sensitive metadata', () => {
  for (let mask = 0; mask < 1 << Object.keys(PUBLIC_FIELDS).length; mask++) {
    const settings = publishingSettings(Object.fromEntries(Object.keys(PUBLIC_FIELDS).map((key, index) => [key, !!(mask & 1 << index)])));
    const session = secretSession(), graph = publishableGraph([session], settings);
    const json = JSON.stringify(graph);
    for (const secret of ['Secret client', '/private', 'private-project', 'native-secret', 'opencode:native', 'firstMessageAt']) assert.equal(json.includes(secret), false);
    const s = graph.sessions[0];
    for (const [setting, field] of [['tokens', 'tokens'], ['timestamps', 'timestamps'], ['messageCounts', 'messages'], ['messageTimestamps', 'messageTimes'], ['model', 'model'], ['harness', 'harness']] as const) assert.equal(field in s, settings[setting]);
    assert.deepEqual(validatePublicGraph(JSON.parse(json)), graph);
    assert.equal(publicGraphLayout(graph).nodes.length, 1);
  }
});

test('public ancestry is remapped only within the selected graph; unknown usage stays unknown', () => {
  const first = secretSession('first'), child = { ...secretSession('child'), parentID: first.id, forkID: 'outside-selection', tokens: null };
  const graph = publishableGraph([first, child], DEFAULT_PUBLISHING);
  const childPublic = graph.sessions.find(s => s.tokens === null)!;
  assert.equal(childPublic.parent, graph.sessions.find(s => s.tokens === 123)!.id);
  assert.equal(childPublic.fork, null);
  const only = publishableGraph([child], DEFAULT_PUBLISHING);
  assert.equal(only.sessions[0].parent, null);
  assert.equal(only.sessions[0].tokens, null);
  assert.equal(only.sessions[0].messages?.count, null);
});

test('public gallery statistics distinguish hidden, unknown, partial and zero usage', () => {
  const sessions = [secretSession('a'), { ...secretSession('b'), tokens: null }];
  const partial = publishableGraph(sessions, DEFAULT_PUBLISHING);
  assert.deepEqual(publicGraphStats(partial), { sessionCount: 2, tokenCount: 123, tokensPartial: true });
  assert.match(publicSummary(partial), /123 tokens/);
  assert.doesNotMatch(publicSummary(partial), /partial/i);
  for (const graph of [publishableGraph(sessions, { ...DEFAULT_PUBLISHING, tokens: false }), publishableGraph(sessions.map(s => ({ ...s, tokens: null })), DEFAULT_PUBLISHING)]) {
    assert.equal(publicGraphStats(graph).tokenCount, null);
    assert.doesNotMatch(publicSummary(graph), /0 tokens/);
  }
  assert.equal(publicGraphStats(publishableGraph([{ ...secretSession(), tokens: 0 }], DEFAULT_PUBLISHING)).tokenCount, 0);
  assert.equal(publicGraphStats(publishableGraph(sessions.map(s => ({ ...s, tokens: Number.MAX_SAFE_INTEGER })), DEFAULT_PUBLISHING)).tokenCount, null);
});

test('public filtering preserves anonymous IDs, original groups across harnesses and recorded relationships', () => {
  const parent = secretSession('a'), child = { ...secretSession('b'), source: 'codex', created: parent.created + 100, parentID: parent.id };
  const graph = publishableGraph([parent, child], DEFAULT_PUBLISHING);
  assert.equal(publicGraphLayout(graph).lanes.length, 1);
  const filtered = publicGraphLayout(graph, new Set([1]));
  assert.equal(filtered.nodes[0].session.id, '1'); assert.equal(filtered.nodes[0].session.source, 'codex');
  assert.equal(filtered.edges.length, 0);
  assert.equal(publicGraphLayout(graph, new Set()).nodes.length, 0);
});

test('public session lists order by latest activity, or newest anonymous ID without timestamps', () => {
  const base = secretSession('a');
  const sessions = [
    { ...base, activity: { ...base.activity, lastMessageAt: base.created + 5000 } },
    { ...secretSession('b'), created: base.created + 1000, activity: undefined },
    { ...secretSession('c'), created: base.created + 2000, activity: undefined },
  ];
  const timed = publishableGraph(sessions, DEFAULT_PUBLISHING);
  const untimed = publishableGraph(sessions, { ...DEFAULT_PUBLISHING, timestamps: false });
  assert.deepEqual(timed.sessions.toSorted(newestPublicSessionFirst).map(s => s.id), [0, 2, 1]);
  assert.deepEqual(untimed.sessions.toSorted(newestPublicSessionFirst).map(s => s.id), [2, 1, 0]);
  assert.deepEqual(timed.sessions.map(s => s.id), [0, 1, 2]);
});

test('public thumbnails use only validated metadata and remain bounded for large graphs', () => {
  for (let mask = 0; mask < 1 << Object.keys(PUBLIC_FIELDS).length; mask++) {
    const settings = publishingSettings(Object.fromEntries(Object.keys(PUBLIC_FIELDS).map((key, index) => [key, !!(mask & 1 << index)])));
    const svg = publicGraphThumbnail(publishableGraph([secretSession()], settings));
    assert.match(svg, /^<svg/);
    assert.doesNotMatch(svg, /Secret client|private|native-secret|gpt-6|NaN|Infinity|<script|<image|foreignObject/);
  }
  const graph = publishableGraph(Array.from({ length: 2000 }, (_, index) => ({ ...secretSession(String(index)), created: 1700000000000 + index * 1000 })), DEFAULT_PUBLISHING);
  assert.ok(publicGraphThumbnail(graph).length < 250_000);
  assert.throws(() => publicGraphThumbnail({ ...graph, secret: '/private' } as any));
});

test('public validator rejects hidden fields, arbitrary model/harness strings, cycles and nonnumeric usage', () => {
  const valid = publishableGraph([secretSession('a'), secretSession('b')], DEFAULT_PUBLISHING);
  for (const mutate of [
    (g: any) => { g.sessions[0].title = 'private'; },
    (g: any) => { g.sessions[0].timestamps.directory = '/private'; },
    (g: any) => { g.settings.tokens = false; },
    (g: any) => { g.sessions[0].model = 'customer-private-deployment'; },
    (g: any) => { g.sessions[0].harness = 'private'; },
    (g: any) => { g.sessions[0].parent = 1; g.sessions[1].parent = 0; },
    (g: any) => { g.sessions[0].parent = 100; },
    (g: any) => { g.sessions[0].tokens = '123'; },
    (g: any) => { g.sessions[0].tokens = -1; },
    (g: any) => { g.sessions[0].messageTimes.values = Array(2001).fill(1700000000000); },
  ]) { const invalid = structuredClone(valid); mutate(invalid); assert.throws(() => validatePublicGraph(invalid)); }
  assert.equal(publishableGraph([{ ...secretSession(), model: 'customer-private-deployment', source: 'private' }], DEFAULT_PUBLISHING).sessions[0].model, null);
});

test('public models retain recognized harness spellings and variants without allowing arbitrary suffixes', () => {
  const names = [
    'gpt-6.1-sol', 'gpt-6.1-sol-fast', 'gpt-6.1-sol-ultrafast', 'gpt-6.2-astra-ultrafast',
    'gpt-6.2-sol', 'gpt-6-luna', 'gpt-5.5-fast', 'gpt-5.6-terra', 'gpt-5.6-terra-fast',
    'gpt-5.6-sol', 'gpt-5.6-luna', 'gpt-5.4-mini-fast', 'gpt-5.1-codex-max', 'gpt-5.3-codex-spark',
    'claude-3.5-sonnet', 'claude-4.5-sonnet-thinking', 'claude-4.5-opus-high-thinking',
    'claude-4.6-sonnet-medium-thinking', 'claude-opus-4-7-thinking-high', 'claude-fable-5-1',
    'deepseek-v4-flash', 'deepseek-v4-pro', 'deepseek-v4.1-flash', 'composer-1.5', 'composer-2-fast',
    'grok-code', 'grok-code-fast-1', 'kimi-k2.5-free', 'qwen3.5-plus', 'qwen3.6-plus-free',
    'muse-spark-1.3-contributor-free', 'big-pickle', 'space-bunny-free', 'opus', 'sonic',
    'gpt-daybreak-blue', 'gpt-daybreak-blue-latest', 'codex-auto-review',
    'gpt-6-astra', 'claude-opus-5-5', 'claude-4-sonnet', 'gemini-2.5-pro-preview-06-05',
  ];
  for (const name of names) {
    assert.equal(publicModel(name), name);
    assert.equal(publicModel(`provider/${name.toUpperCase()}`), name);
    const graph = publishableGraph([{ ...secretSession(), model: name }], DEFAULT_PUBLISHING);
    assert.equal(graph.sessions[0].model, name);
    assert.equal('modelStatus' in graph.sessions[0], false);
    assert.deepEqual(validatePublicGraph(JSON.parse(JSON.stringify(graph))), graph);
  }
  assert.equal(publicModel('gpt5.4-mini'), 'gpt-5.4-mini');
  assert.equal(publicModel('opus-4.6'), 'claude-opus-4-6');
  assert.equal(publicModel('grok-code-fast-1,claude-4.5-sonnet-thinking'), 'grok-code-fast-1,claude-4.5-sonnet-thinking');
  assert.equal(publicModel('openai/gpt-6.1-sol, anthropic/claude-opus-5-5'), 'gpt-6.1-sol,claude-opus-5-5');
  for (const name of ['', 'default', '<synthetic>', 'Unknown model', 'customer-private-deployment',
    'gpt-6.1-sol-customer', 'claude-opus-5-5-acme', 'deepseek-v4-secret', 'composer-2-private',
    'gpt-6.1-sol,customer-private-deployment', 'gpt-6.1-sol,', '__proto__', '<script>alert(1)</script>',
    'gpt-6.1-sol\nprivate', 'gpt-6.1-sol'.repeat(100)]) assert.equal(publicModel(name), null, name);
});

test('unavailable public models distinguish missing records from withheld labels without exposing private text', () => {
  for (const mask of Array.from({ length: 64 }, (_, index) => index)) {
    const settings = publishingSettings(Object.fromEntries(Object.keys(PUBLIC_FIELDS).map((key, index) => [key, !!(mask & 1 << index)])));
    const graph = publishableGraph(['Unknown model', 'default', '<synthetic>', 'customer-private-deployment'].map((model, index) => ({ ...secretSession(String(index)), model })), settings);
    assert.equal(JSON.stringify(graph).includes('customer-private-deployment'), false);
    assert.equal(JSON.stringify(graph).includes('<synthetic>'), false);
    assert.deepEqual(validatePublicGraph(JSON.parse(JSON.stringify(graph))), graph);
    if (!settings.model) { assert.ok(graph.sessions.every(s => !('modelStatus' in s))); continue; }
    assert.deepEqual(graph.sessions.map(s => s.modelStatus), ['not-recorded', 'not-recorded', 'not-recorded', 'not-recognized']);
    assert.equal(publicModelLabel(graph.sessions[0]), 'Not recorded');
    assert.equal(publicModelLabel(graph.sessions[3]), 'Not shared (unrecognized model)');
    const legacy = structuredClone(graph);
    legacy.sessions.forEach(s => { delete s.modelStatus; });
    assert.deepEqual(validatePublicGraph(legacy), legacy);
    assert.equal(publicModelLabel(legacy.sessions[0]), 'Unavailable');
    for (const change of [
      (g: any) => { g.sessions[0].modelStatus = 'private deployment'; },
      (g: any) => { g.sessions[0].model = 'gpt-6.1-sol'; },
      (g: any) => { g.settings.model = false; },
    ]) { const invalid = structuredClone(graph); change(invalid); assert.throws(() => validatePublicGraph(invalid)); }
  }
});

test('overlapping account writes cannot republish after unpublish or restore a signed-out credential', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sessiongraph-account-race-'));
  const store = new SessionGraphStore(':memory:');
  let resolveLogin!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { resolveLogin = resolve; });
  let deletes = 0;
  const client = new PublishingClient(join(directory, 'account.json'), async (input, options) => {
    if (String(input).endsWith('/auth/device')) return pending;
    if (options?.method === 'DELETE') { deletes++; return Response.json({ unpublished: true }); }
    return Response.json({ saved: true });
  });
  try {
    client.login();
    const login = client.poll();
    await assert.rejects(client.logout(), { status: 409 });
    assert.throws(() => client.login(), { status: 409 });
    resolveLogin(Response.json({ token: randomBytes(32).toString('base64url'), username: 'alice', expiresAt: new Date(Date.now() + 86400_000).toISOString() }));
    await login;
    const candidate = { session: secretSession(), revision: '1', locator: {} }; store.upsert(candidate); store.replace(candidate, [], false);
    const preview = client.prepare(store, [candidate.session.id], DEFAULT_PUBLISHING);
    const publication = client.publish(preview.id, true);
    await assert.rejects(client.publish(preview.id, true), { status: 409 });
    await assert.rejects(client.unpublish(), { status: 409 });
    await assert.rejects(client.logout(), { status: 409 });
    await publication;
    const removal = client.unpublish();
    await assert.rejects(client.publish(preview.id, true), { status: 409 });
    await removal; assert.equal(deletes, 1);
    await client.logout();
    await assert.rejects(readFile(join(directory, 'account.json')));
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('deep public ancestry renders without recursive stack exhaustion', () => {
  const sessions = Array.from({ length: 8000 }, (_, id) => ({ ...secretSession(String(id)), created: 1700000000000 + id, parentID: id < 7999 ? `opencode:${id + 1}` : undefined }));
  const graph = publishableGraph(sessions, { ...DEFAULT_PUBLISHING, messageCounts: false, messageTimestamps: false, timestamps: false });
  assert.equal(publicGraphLayout(graph).nodes.length, 8000);
});

test('publishing queries conversation counts/times without tool content and discloses partial history', () => {
  const store = new SessionGraphStore(':memory:');
  try {
    const session = secretSession(), candidate = { session, revision: '1', locator: {} };
    store.upsert(candidate);
    store.replace(candidate, [
      { ...blankMessage('user-secret', session.created + 1, 'user'), fragments: [{ kind: 'You', text: 'Secret prompt', time: session.created + 1 }] },
      { ...blankMessage('assistant-secret', 0, 'assistant'), fragments: [{ kind: 'Assistant', text: 'Secret answer', time: 0 }] },
      { ...blankMessage('tool-secret', session.created + 2, 'tool'), fragments: [{ kind: 'Tool', text: 'Secret tool', time: session.created + 2 }] },
    ], true);
    const graph = preparePublicGraph(store, [session.id], DEFAULT_PUBLISHING), s = graph.sessions[0];
    assert.equal(s.messages?.count, 2); assert.equal(s.messages?.untimed, 1); assert.equal(s.messages?.partial, true);
    assert.deepEqual(s.messageTimes?.values, [session.created + 1]);
    assert.equal(JSON.stringify(graph).includes('Secret'), false);
    assert.throws(() => preparePublicGraph(store, ['missing'], DEFAULT_PUBLISHING));
    assert.throws(() => preparePublicGraph(store, [session.id, session.id], DEFAULT_PUBLISHING));
  } finally { store.close(); }
});

test('message-time index upgrades saved libraries without rewriting history and serves publishing queries', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sessiongraph-preview-index-')), path = join(directory, 'library.sqlite');
  let store = new SessionGraphStore(path);
  try {
    const candidate = { session: secretSession(), revision: 'saved', locator: {} };
    store.upsert(candidate);
    store.replace(candidate, [{ ...blankMessage('user', candidate.session.created, 'user'), fragments: [{ kind: 'You', text: 'Saved history', time: candidate.session.created }] }], false);
    const before = preparePublicGraph(store, [candidate.session.id], DEFAULT_PUBLISHING);
    const rows = store.db.prepare('SELECT * FROM timeline_items').all();
    assert.equal(rows.length, 1);
    store.db.exec('DROP INDEX timeline_messages_time; PRAGMA user_version=6');
    store.close(); store = new SessionGraphStore(path);
    assert.deepEqual(store.db.prepare('SELECT * FROM timeline_items').all(), rows);
    assert.deepEqual(preparePublicGraph(store, [candidate.session.id], DEFAULT_PUBLISHING), before);
    const plan = store.db.prepare("EXPLAIN QUERY PLAN SELECT time FROM timeline_items WHERE session_id=? AND kind='message' AND role IN ('user','assistant') AND time IS NOT NULL ORDER BY time,ordinal LIMIT 2000").all(candidate.session.id);
    assert.match(JSON.stringify(plan), /timeline_messages_time/);
    assert.doesNotMatch(JSON.stringify(plan), /TEMP B-TREE/);
    assert.equal(store.db.prepare('PRAGMA user_version').get()!.user_version, 10);
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('publishing converts native fractional timestamps to integer milliseconds without changing saved history', () => {
  const store = new SessionGraphStore(':memory:');
  try {
    const session = { ...secretSession(), created: 1700000000000.875 };
    const candidate = { session, revision: '1', locator: {} };
    const at = session.created + 1.25;
    store.upsert(candidate);
    store.replace(candidate, [
      { ...blankMessage('u', at, 'user'), fragments: [{ kind: 'You', text: 'Private prompt', time: at }] },
      { ...blankMessage('a', at + .5, 'assistant'), fragments: [{ kind: 'Assistant', text: 'Private reply', time: at + .5 }] },
      { ...blankMessage('untimed', 0, 'assistant'), fragments: [{ kind: 'Assistant', text: 'Untimed reply', time: 0 }] },
    ], false);
    const before = store.getSession(session.id)!;
    const graph = preparePublicGraph(store, [session.id], DEFAULT_PUBLISHING), published = graph.sessions[0];
    assert.deepEqual(published.timestamps, { created: Math.trunc(session.created), lastMessageAt: Math.trunc(at + .5) });
    assert.deepEqual(published.messageTimes, { values: [Math.trunc(at), Math.trunc(at + .5)], limited: false });
    assert.deepEqual(published.messages, { count: 3, untimed: 1, partial: true }); // Legacy flattened events.
    assert.deepEqual(validatePublicGraph(JSON.parse(JSON.stringify(graph))), graph);
    assert.deepEqual(store.getSession(session.id), before);
    assert.equal(store.db.prepare('SELECT time FROM timeline_items WHERE session_id=? ORDER BY ordinal LIMIT 1').get(session.id)?.time, at);
    assert.equal(publishableGraph([{ ...session, activity: undefined }], DEFAULT_PUBLISHING).sessions[0].timestamps?.lastMessageAt, null);
    const invalid = structuredClone(graph); invalid.sessions[0].timestamps!.created += .5;
    assert.throws(() => validatePublicGraph(invalid), 'the public API still requires integer timestamps');
  } finally { store.close(); }
});

test('large public graphs budget message timestamps by bytes while retaining all sessions and message counts', () => {
  const sessions = Array.from({ length: 4000 }, (_, index) => secretSession(String(index)));
  const messages = new Map(sessions.map(s => [s.id, { count: 25, untimed: 0, partial: false, times: Array.from({ length: 25 }, (_, i) => s.created + i + .25), timesLimited: false }]));
  const graph = publishableGraph(sessions, DEFAULT_PUBLISHING, messages);
  assert.ok(Buffer.byteLength(JSON.stringify(graph)) <= PUBLIC_GRAPH_MAX_BYTES);
  assert.equal(graph.sessions.length, sessions.length);
  assert.ok(graph.sessions.every(s => s.messages?.count === 25));
  assert.ok(graph.sessions.some(s => s.messageTimes!.limited));
  const included = graph.sessions.reduce((sum, s) => sum + s.messageTimes!.values.length, 0);
  assert.ok(included > 0 && included < PUBLIC_GRAPH_MAX_MESSAGE_TIMES);
  assert.deepEqual(validatePublicGraph(JSON.parse(JSON.stringify(graph))), graph);
  assert.ok([...messages.values()].every(m => m.times.length === 25 && !m.timesLimited));
});

test('desktop login keeps credentials out of responses; publication requires an exact confirmed preview', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sessiongraph-publishing-'));
  const store = new SessionGraphStore(':memory:'), calls: { path: string; body: any; auth: string | null }[] = [];
  const accessToken = randomBytes(32).toString('base64url');
  const fetcher: typeof fetch = async (input, options) => {
    const path = new URL(String(input)).pathname, body = options?.body ? JSON.parse(String(options.body)) : undefined;
    const auth = new Headers(options?.headers).get('authorization'); calls.push({ path, body, auth });
    if (path === '/api/auth/device') return Response.json({ token: accessToken, username: 'alice', expiresAt: new Date(Date.now() + 86400_000).toISOString() });
    return Response.json(path === '/api/account' ? { username: 'alice', publication: null } : { saved: true });
  };
  const client = new PublishingClient(join(directory, 'account.json'), fetcher);
  try {
    await client.status(); assert.equal(calls.length, 0);
    const login = client.login(); assert.equal(calls.length, 0);
    assert.equal(new URL(login.url).pathname, '/api/auth/github');
    const result = await client.poll(); assert.deepEqual(result, { username: 'alice' });
    const challenge = new URL(login.url).searchParams.get('device');
    assert.equal(challenge, createHash('sha256').update(calls[0].body.verifier).digest('hex'));
    assert.equal(JSON.stringify(result).includes(accessToken), false);
    assert.equal((await stat(join(directory, 'account.json'))).mode & 0o777, 0o600);
    assert.equal(JSON.parse(await readFile(join(directory, 'account.json'), 'utf8')).token, accessToken);
    const candidate = { session: secretSession(), revision: '1', locator: {} }; store.upsert(candidate); store.replace(candidate, [], false);
    const preview = client.prepare(store, [candidate.session.id], DEFAULT_PUBLISHING);
    await assert.rejects(client.publish(preview.id, false)); await assert.rejects(client.publish('wrong', true));
    assert.equal(calls.length, 1);
    await client.publish(preview.id, true);
    const upload = calls.find(call => call.path === '/api/publication')!;
    assert.equal(upload.auth, `Bearer ${accessToken}`); assert.deepEqual(upload.body.graph, preview.graph);
    assert.equal(JSON.stringify(upload.body).includes('Secret client'), false);
    await assert.rejects(client.publish(preview.id, true));
    await client.unpublish(); await client.logout();
    await assert.rejects(readFile(join(directory, 'account.json')));
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('desktop login distinguishes pending approval from malformed or expired service responses and can retry', async t => {
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  const directory = await mkdtemp(join(tmpdir(), 'sessiongraph-login-retry-'));
  const path = join(directory, 'account.json');
  const responses = [
    new Response('<html>Not the API</html>'),
    Response.json({ pending: true }, { status: 202 }),
    Response.json({ token: randomBytes(32).toString('base64url'), username: 'alice', expiresAt: new Date(now - 1).toISOString() }),
    Response.json({ token: randomBytes(32).toString('base64url'), username: 'alice', expiresAt: new Date(now + 86400_000).toISOString() }),
  ];
  const client = new PublishingClient(path, async () => responses.shift()!);
  try {
    client.login();
    await assert.rejects(client.poll(), { status: 502 });
    await assert.rejects(readFile(path)); now += 3000;
    assert.deepEqual(await client.poll(), { pending: true });
    await assert.rejects(readFile(path)); now += 3000;
    await assert.rejects(client.poll(), { status: 502 });
    await assert.rejects(readFile(path)); now += 3000;
    assert.deepEqual(await client.poll(), { username: 'alice' });
    assert.equal(responses.length, 0);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('similarity links publish anonymous pairs among shared sessions only, and old snapshots stay valid', () => {
  const sessions = ['a', 'b', 'c'].map((id, i) => ({ ...secretSession(id), created: 1700000000000 + i }));
  const [a, b, c] = sessions.map(s => s.id);
  const graph = publishableGraph(sessions.slice(0, 2), DEFAULT_PUBLISHING, new Map(), [[b, a, .8765], [a, c, .9], [a, b, .5], [a, a, .99]]);
  assert.deepEqual(graph.links, [[0, 1, .88]], 'unshared sessions, duplicates and self-links are dropped; scores keep two decimals');
  assert.ok(!JSON.stringify(graph).includes('native-'), 'no native IDs leave the machine');
  const off = publishableGraph(sessions, { ...DEFAULT_PUBLISHING, similarity: false }, new Map(), [[a, b, .9]]);
  assert.equal('links' in off, false);
  // Snapshots published before similarity links have no similarity setting.
  const { similarity: _, ...legacySettings } = off.settings;
  const legacy = { version: 1, settings: legacySettings, sessions: off.sessions };
  assert.equal(validatePublicGraph(legacy).links, undefined);
  assert.throws(() => validatePublicGraph({ ...legacy, links: [[0, 1, .9]] }), /Invalid anonymous graph/, 'links require the similarity setting');
  for (const links of [[[1, 0, .9]], [[0, 0, .9]], [[0, 5, .9]], [[0, 1, 1.5]], [[0, 1, .123]], [[0, 1, .9], [0, 1, .8]], [['0', 1, .9]]]) {
    assert.throws(() => validatePublicGraph({ ...graph, links }), /Invalid anonymous graph/);
  }
  const layout = publicGraphLayout(graph);
  assert.equal(layout.edges.length, 0, 'similarity never becomes a fork or child edge');
});
