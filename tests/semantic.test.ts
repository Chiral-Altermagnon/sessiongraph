import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session } from '@sessiongraph/core/types';
import { makeGraph } from '@sessiongraph/core/layout';
import { normalizePreferences } from '@sessiongraph/core/preferences';
import { SessionGraphStore } from '../server/store';
import { LibraryService } from '../server/library-service';
import { blankMessage, blankSession } from '../server/adapters/common';
import { SemanticService } from '../server/semantic/service';
import { WorkerEngine, type SemanticEngine } from '../server/semantic/engine';
import { chunkPrompts, cleanPrompt } from '../server/semantic/text';
import { downloadModel, MODEL } from '../server/semantic/model';
import { kmeans, nearestTopic, normalize, similarPairs, topicLabels } from '../server/semantic/vectors';
import { SessionSearchIndex, parseQuery, semanticEligible } from '../src/search/engine';

// Deterministic stand-in for the model: English and Spanish words share concept dimensions.
const CONCEPTS: Record<string, string> = { charge: 'charge', cobrar: 'charge', card: 'card', tarjeta: 'card', saved: 'saved', guardada: 'saved',
  deploy: 'deploy', pipeline: 'deploy', gitlab: 'deploy', despliegue: 'deploy', runner: 'deploy', invoice: 'invoice', factura: 'invoice' };
// Like Matryoshka models, keep meaning in the leading dimensions that topic clustering uses.
const hash = (word: string) => [...word].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % 256;
function fakeVector(text: string) {
  const vector = new Float32Array(MODEL.dimensions);
  const body = text.replace(/^(task: search result \| query: |title: .*? \| text: )/, '');
  for (const word of body.toLowerCase().match(/\p{L}+/gu) || []) vector[hash(CONCEPTS[word] || word)] += CONCEPTS[word] ? 3 : 0.2;
  vector[MODEL.dimensions - 1] += 0.05;
  return normalize(vector);
}
function fakeEngine(calls: string[][] = []): () => SemanticEngine {
  return () => ({
    async embed(texts) { calls.push(texts); return texts.map(fakeVector); },
    async cluster(input) {
      const { centroids } = kmeans(input.vectors.filter((_, i) => input.clustered[i]), input.k, input.previous);
      const assignments = Int32Array.from(input.vectors, (v) => nearestTopic(v, centroids));
      const groups: string[][] = centroids.map(() => []);
      assignments.forEach((topic, i) => { if (input.clustered[i]) groups[topic].push(input.texts[i]); });
      return { assignments, centroids, labels: topicLabels(groups) };
    },
    async pairs(vectors, threshold, perNode) { return similarPairs(vectors, threshold, perNode); },
    close() {},
  });
}
const at = Date.parse('2026-10-01T12:00:00Z');
function save(store: SessionGraphStore, id: string, title: string, prompts: string[], extra: Partial<Session> = {}, revision = 'r1') {
  const candidate = { session: { ...blankSession('codex', id, '/work/app'), title, created: at, updated: at, ...extra }, revision, locator: {} };
  store.upsert(candidate);
  store.replace(candidate, prompts.map((text, i) => ({ ...blankMessage(`m${i}`, at + i, 'user'), fragments: [{ kind: 'You' as const, text, time: at + i }], events: [] })), false);
  return candidate.session.id;
}
async function indexed(store: SessionGraphStore, calls?: string[][]) {
  const semantic = new SemanticService(store, { engine: fakeEngine(calls), interval: 0 });
  semantic.configure({ enabled: true });
  await semantic.idle();
  return semantic;
}

test('prompt cleaning keeps what a person typed and bounds chunks', () => {
  assert.equal(cleanPrompt('<system-reminder>ignore me</system-reminder> Fix   the login\n<tool-call>{"x":1}</tool-call>'), 'Fix the login');
  assert.equal(cleanPrompt('see ```' + 'x'.repeat(400) + '``` please'), 'see [code] please');
  const { chunks, prompts } = chunkPrompts('Title', ['ok', 'push', 'gracias', 'Investigate the GitLab runner autoscaling', ...Array.from({ length: 20 }, (_, i) => `Prompt number ${i} `.repeat(30))]);
  assert.equal(prompts, 21);
  assert.ok(chunks.length <= 3 && chunks.every((chunk) => chunk.length <= 1_800 + 600));
  assert.ok(chunks[0].startsWith('Investigate the GitLab runner'));
  assert.deepEqual(chunkPrompts('Only a title', ['yes']).chunks, ['Only a title']);
  assert.deepEqual(chunkPrompts('', []).chunks, []);
});

test('semantic search is opt-in, indexes saved prompts, and fuses meaning with keyword results across languages', async (t) => {
  const store = new SessionGraphStore(':memory:');
  t.after(() => store.close());
  const card = save(store, 'card', 'Recurring billing', ['Charge customers automatically with their saved card every month']);
  const deploy = save(store, 'deploy', 'Speed up CI', ['Reduce the GitLab pipeline time and autoscale runners']);
  save(store, 'blank', '', []);
  const calls: string[][] = [];
  const off = new SemanticService(store, { engine: fakeEngine(calls), interval: 0 });
  off.start(); await off.idle();
  assert.equal(calls.length, 0, 'disabled semantic search never runs inference');
  assert.deepEqual(await off.search('cobrar tarjeta guardada'), []);
  assert.equal(off.status().state, 'off');

  const semantic = await indexed(store, calls);
  assert.ok(calls.flat().every((text) => text.startsWith('title: ')), 'documents use the document prompt');
  const status = semantic.status();
  assert.equal(status.state, 'ready'); assert.equal(status.indexed, 3); assert.equal(status.total, 3);
  const hits = await semantic.search('cómo cobrar con tarjeta guardada');
  assert.equal(hits[0].id, card);
  assert.match(hits[0].excerpt, /saved card/);
  assert.ok(hits.find((hit) => hit.id === deploy)!.score < hits[0].score);

  const library = new LibraryService(store, [], { engine: fakeEngine() });
  t.after(() => library.semantic.close());
  const hybrid = await library.searchSessions('cobrar tarjeta guardada');
  assert.equal(hybrid.mode, 'hybrid');
  assert.deepEqual(hybrid.hits.map((hit) => [hit.id, hit.source]), [[card, 'Similar meaning']]);
  const keyword = await library.searchSessions('cobrar tarjeta guardada', {}, { mode: 'keyword' });
  assert.equal(keyword.total, 0); assert.equal(keyword.mode, 'keyword');
  // Exact-intent queries stay keyword-only.
  assert.equal((await library.searchSessions('"saved card"')).mode, 'keyword');
  assert.equal((await library.searchSessions('in:messages card')).mode, 'keyword');
  // Filters apply to meaning-based hits too.
  assert.equal((await library.searchSessions('cobrar tarjeta', { since: at + 86_400_000 })).total, 0);
});

test('refreshes, purges and clearing invalidate vectors without touching history', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ssg-semantic-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new SessionGraphStore(join(dir, 'sessiongraph.sqlite'));
  t.after(() => store.close());
  const id = save(store, 'one', 'Billing', ['Charge the saved card']);
  save(store, 'two', 'CI', ['GitLab pipeline']);
  const semantic = await indexed(store);
  const rows = () => Number(store.db.prepare('SELECT COUNT(*) AS n FROM semantic_sessions').get()!.n);
  assert.equal(rows(), 2);
  save(store, 'one', 'Billing', ['Now about invoices instead'], {}, 'r2');
  assert.equal(rows(), 1, 'a refreshed snapshot drops its stale vectors atomically');
  semantic.configure({ enabled: true }); await semantic.idle();
  assert.equal((await semantic.search('factura'))[0].id, id);
  store.db.prepare('DELETE FROM sessions WHERE id=?').run(id);
  assert.equal(rows(), 1, 'deleting history cascades to vectors and chunks');
  assert.equal(Number(store.db.prepare('SELECT COUNT(*) AS n FROM semantic_chunks WHERE session_id=?').get(id)!.n), 0);
  await semantic.clear();
  assert.equal(rows(), 0);
  assert.equal(semantic.status().enabled, false);
  assert.equal(Number(store.db.prepare('SELECT COUNT(*) AS n FROM sessions').get()!.n), 1, 'imported history is kept');
  assert.ok(!(await readdir(dir)).includes('models'));
});

test('similar sessions exclude recorded relationships, and topics group roots with labels', async (t) => {
  const store = new SessionGraphStore(':memory:');
  t.after(() => store.close());
  const roots: string[] = [];
  for (let i = 0; i < 8; i++) roots.push(save(store, `card${i}`, `Billing ${i}`, [`Charge the saved card for customer ${i} and send the invoice`]));
  for (let i = 0; i < 8; i++) roots.push(save(store, `ci${i}`, `CI ${i}`, [`GitLab pipeline runner deploy number ${i}`]));
  const child = save(store, 'child', 'Subagent', ['Charge the saved card and invoice'], { parentID: roots[0] });
  const semantic = await indexed(store);
  const similar = semantic.similar(roots[0], new Set([child]));
  assert.ok(similar.length > 0 && similar.every((hit) => hit.id.startsWith('codex:card') && hit.id !== child));
  const library = new LibraryService(store, [], { engine: fakeEngine() });
  t.after(() => library.semantic.close());
  const result = library.similarSessions(roots[0]);
  assert.ok(result.items.every((item) => item.id !== child), 'recorded children are listed as connections, not similarity');
  assert.match(result.note, /Not a recorded/);

  const sessions = semantic.annotate(store.library([], false).sessions);
  const topicOf = (id: string) => sessions.find((s) => s.id === id)!.topic!;
  assert.equal(topicOf(roots[1]).id, topicOf(roots[2]).id);
  assert.notEqual(topicOf(roots[1]).id, topicOf(roots[9]).id);
  assert.match(topicOf(roots[9]).label, /gitlab|pipeline|runner|deploy/);
  assert.ok(semantic.status().topics >= 2);
  // Children follow their recorded parent's topic lane; labels come from topics.
  const graph = makeGraph(sessions, [], undefined, 'topic');
  const lane = graph.lanes.find((l) => l.nodes.some((n) => n.session.id === child))!;
  assert.ok(lane.nodes.some((n) => n.session.id === roots[0]));
  assert.equal(lane.label, topicOf(roots[0]).label);
  semantic.configure({ enabled: false });
  assert.equal(semantic.annotate(sessions.map(({ topic: _, ...s }) => s)).some((s) => s.topic), false);
});

test('rank fusion keeps exact titles first and labels meaning-only hits', () => {
  const index = new SessionSearchIndex();
  const session = (id: string, title: string, extra: Partial<Session> = {}): Session => ({ ...blankSession('codex', id, '/w'), id, title, created: at, updated: at, ...extra });
  index.setData([session('exact', 'Saved card billing'), session('meaning', 'Monthly domiciliation'), session('child', 'Other', { parentID: 'exact' })], []);
  const semantic = [{ id: 'meaning', score: 0.62, excerpt: 'cobrar con tarjeta' }, { id: 'child', score: 0.5, excerpt: 'x' }, { id: 'exact', score: 0.2, excerpt: '' }, { id: 'missing', score: 0.9, excerpt: '' }];
  const result = index.search('saved card billing', false, 80, 0, semantic);
  assert.deepEqual(result.hits.map((hit) => [hit.id, hit.source]), [['exact', 'Title'], ['meaning', 'Similar meaning'], ['child', 'Similar meaning']]);
  assert.deepEqual(index.search('saved card billing is:root', false, 80, 0, semantic).hits.map((hit) => hit.id), ['exact', 'meaning']);
  assert.equal(semanticEligible(parseQuery('"saved card"')), false);
  assert.equal(semanticEligible(parseQuery('in:files card')), false);
  assert.equal(semanticEligible(parseQuery('codex:019a2f3e-5b6c')), false);
  assert.equal(semanticEligible(parseQuery('cobrar tarjeta source:codex')), true);
});

test('model downloads are verified before use and the worker reports load failures', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ssg-model-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const requested: string[] = [];
  const fetcher = (async (url: string) => { requested.push(url); return new Response('not the model'); }) as unknown as typeof fetch;
  await assert.rejects(downloadModel(dir, () => {}, new AbortController().signal, fetcher), /verification/);
  assert.match(requested[0], new RegExp(`^https://huggingface.co/${MODEL.id}/resolve/${MODEL.revision}/tokenizer.json$`));
  assert.deepEqual(await readdir(dir), [], 'partial downloads are removed');
  const engine = new WorkerEngine(dir, 1_000, 1);
  t.after(() => engine.close());
  await assert.rejects(engine.embed(['hello']), /ENOENT|no such file/);
});

test('constellation pairs are strong, capped per session, and never duplicate recorded relationships', async (t) => {
  const unit = (values: number[]) => normalize(Float32Array.from(values));
  const pairs = similarPairs([unit([1, 0]), unit([1, .02]), unit([1, .3]), unit([0, 1])], .9, 1);
  assert.deepEqual(pairs.map(([i, j]) => [i, j]), [[0, 1]], 'one link per session at most, strongest first');
  assert.equal(similarPairs([unit([1, 0]), unit([0, 1])], .9, 4).length, 0);
  const store = new SessionGraphStore(':memory:');
  t.after(() => store.close());
  const parent = save(store, 'parent', 'Billing', ['Charge the saved card and send the invoice']);
  const child = save(store, 'child', 'Billing helper', ['Charge the saved card and send the invoice'], { parentID: parent });
  const peer = save(store, 'peer', 'Billing again', ['Charge the saved card and send the invoice']);
  const semantic = await indexed(store);
  const links = semantic.links();
  assert.ok(links.some(([a, b]) => [a, b].includes(peer)), 'similar unrelated sessions are linked');
  assert.ok(!links.some(([a, b]) => [a, b].includes(parent) && [a, b].includes(child)), 'recorded parent/child stay relationship links');
  store.db.prepare('DELETE FROM sessions WHERE id=?').run(peer);
  assert.ok(!semantic.links().some(([a, b]) => [a, b].includes(peer)), 'deleting history cascades to links');
  semantic.configure({ enabled: false });
  assert.deepEqual(semantic.links(), []);
  assert.equal(normalizePreferences({ constellations: 'all' }).constellations, 'all');
  assert.equal(normalizePreferences({ constellations: 'everywhere' }).constellations, 'selected');
});

test('sessions imported later join topics and links incrementally without a full re-cluster', async (t) => {
  const store = new SessionGraphStore(':memory:');
  t.after(() => store.close());
  for (let i = 0; i < 8; i++) save(store, `card${i}`, `Billing ${i}`, [`Charge the saved card for customer ${i} and send the invoice`]);
  for (let i = 0; i < 8; i++) save(store, `ci${i}`, `CI ${i}`, [`GitLab pipeline runner deploy number ${i}`]);
  const semantic = await indexed(store);
  const before = store.setting<{ at: number; pending: number }>('semanticTopics')!;
  const late = save(store, 'late', 'Billing later', ['Charge the saved card and send the invoice again']);
  semantic.configure({ enabled: true }); await semantic.idle();
  const after = store.setting<{ at: number; pending: number }>('semanticTopics')!;
  assert.equal(after.at, before.at, 'no full re-cluster for one new session');
  assert.equal(after.pending, 1);
  const topics = semantic.annotate(store.library([], false).sessions);
  assert.equal(topics.find((s) => s.id === late)!.topic!.id, topics.find((s) => s.id === 'codex:card0')!.topic!.id);
  assert.ok(semantic.links().some(([a, b]) => [a, b].includes(late)), 'the new session gets similarity links');
  assert.ok(semantic.links().every(([a, b]) => a < b), 'pairs are stored once, in a canonical order');
});

test('meaning indexes top-level conversations only and prunes sessions later claimed by an app thread', async (t) => {
  const store = new SessionGraphStore(':memory:');
  t.after(() => store.close());
  const root = save(store, 'root', 'Billing', ['Charge the saved card and send the invoice']);
  const fork = save(store, 'fork', 'Billing fork', ['Charge the saved card again'], { parentID: root, forkID: root });
  const child = save(store, 'child', 'Billing helper', ['Charge the saved card and send the invoice'], { parentID: root });
  const run = save(store, 'run', 'Billing', ['Charge the saved card and send the invoice']);
  const calls: string[][] = [];
  const semantic = await indexed(store, calls);
  const embedded = () => new Set(store.db.prepare('SELECT session_id FROM semantic_sessions').all().map((row) => String(row.session_id)));
  assert.deepEqual([...embedded()].sort(), [fork, root, run].sort(), 'subagent runs are not embedded; forks are');
  assert.ok(!calls.flat().some((text) => text.includes('Billing helper')));
  assert.ok(semantic.links().some(([a, b]) => [a, b].includes(run)));

  // A T3 Code thread records the provider run. Its own import is still pending,
  // so the run stays visible in the library, but it must leave the meaning index.
  const thread = { session: { ...blankSession('t3-code', 'thread', '/work/app'), title: 'Billing', created: at, updated: at, linkedSessionIDs: [run] }, revision: 'r1', locator: {} };
  store.upsert(thread);
  assert.ok(store.library([], false).sessions.some((s) => s.id === run));
  semantic.configure({ enabled: true }); await semantic.idle();
  assert.ok(!embedded().has(run), 'claimed provider runs are pruned');
  assert.ok(!semantic.links().some(([a, b]) => [a, b].includes(run)));
  assert.ok(!semantic.similar(root).some((hit) => hit.id === run));
  assert.ok(!(await semantic.search('saved card')).some((hit) => hit.id === run));
  assert.equal(Number(store.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id=?').get(run)!.n), 1, 'history is kept');
  assert.equal(semantic.status().total, 3, 'root, fork and the app thread');
});

test('re-imports that keep the title and prompts reuse saved vectors without re-embedding', async (t) => {
  const store = new SessionGraphStore(':memory:');
  t.after(() => store.close());
  const id = save(store, 'one', 'Billing', ['Charge the saved card']);
  const calls: string[][] = [];
  const semantic = await indexed(store, calls);
  const embedded = calls.length;
  const rows = () => Number(store.db.prepare('SELECT COUNT(*) AS n FROM semantic_sessions').get()!.n);

  // New replies and a new import format change history but not what was embedded.
  const candidate = { session: { ...blankSession('codex', 'one', '/work/app'), title: 'Billing', created: at, updated: at }, revision: 'r2', locator: {} };
  store.upsert(candidate);
  store.replace(candidate, [
    { ...blankMessage('m0', at, 'user'), fragments: [{ kind: 'You' as const, text: 'Charge the saved card', time: at }], events: [] },
    { ...blankMessage('m1', at + 1, 'assistant'), fragments: [{ kind: 'Assistant' as const, text: 'Done.', time: at + 1 }], events: [] },
  ], false);
  store.db.prepare("UPDATE sessions SET metadata=json_set(metadata, '$.importVersion', 99) WHERE id=?").run(id);
  assert.equal(rows(), 1, 'unchanged prompts keep vectors through a history rewrite');
  assert.equal(semantic.status().indexed, 0, 'the version changed, so the session is pending');
  semantic.configure({ enabled: true }); await semantic.idle();
  assert.equal(calls.length, embedded, 'pending sessions with unchanged prompts are re-keyed, not re-embedded');
  assert.deepEqual(semantic.status(), { ...semantic.status(), state: 'ready', indexed: 1, total: 1 });
  assert.equal((await semantic.search('tarjeta guardada'))[0].id, id);

  save(store, 'one', 'Billing', ['Now about invoices instead'], {}, 'r3');
  assert.equal(rows(), 0, 'changed prompts drop vectors atomically');
  semantic.configure({ enabled: true }); await semantic.idle();
  assert.ok(calls.length > embedded, 'changed prompts are re-embedded');
});
