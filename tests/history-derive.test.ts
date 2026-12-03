import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionGraphStore } from '../server/store';
import { blankMessage, blankSession } from '../server/adapters/common';
import { eventFor, messageEvent } from '../server/events';
import { anthropicUsage } from '../server/usage';
import { TURN_IDLE_MS } from '../server/history-derive';
import { applyTodos, todoInput } from '../server/todos';
import type { ImportedMessage } from '../server/adapters/types';
import type { Session } from '@sessiongraph/core/types';

const at = Date.UTC(2026, 10, 1, 9);
const minute = 60_000;
function prompt(id: string, time: number, text: string, extra: Partial<ImportedMessage> = {}): ImportedMessage {
  const message = { ...blankMessage(id, time, 'user'), fragments: [{ kind: 'You' as const, text, time }], ...extra };
  message.events = [messageEvent(message, text)];
  return message;
}
function reply(id: string, time: number, extra: Partial<ImportedMessage> = {}): ImportedMessage {
  const message = { ...blankMessage(id, time, 'assistant'), fragments: [{ kind: 'Assistant' as const, text: `reply ${id}`, time }], ...extra };
  message.events ??= [messageEvent(message, `reply ${id}`)];
  return message;
}
function tool(id: string, time: number, name: string, input: unknown, status: 'completed' | 'failed', options: { end?: number; exit?: number; spawned?: string } = {}): ImportedMessage {
  const message = blankMessage(id, time, 'assistant');
  message.events = [
    eventFor(message, 'call', 'tool_call', name, '', { callID: `call-${id}`, input: JSON.stringify(input), status: 'unknown', spawnedSessionID: options.spawned }),
    { ...eventFor(message, 'result', 'tool_result', 'Tool result', '', { callID: `call-${id}`, output: 'done', status, exitCode: options.exit }), time: options.end ?? time + 1_000 },
  ];
  return message;
}
function save(messages: ImportedMessage[], session: Partial<Session> = {}) {
  const store = new SessionGraphStore(':memory:');
  const candidate = { session: { ...blankSession('test', 'derive', '/work'), created: at, updated: at, ...session }, revision: 'r1', locator: {} };
  store.upsert(candidate); store.replace(candidate, messages, false);
  const rows = (sql: string) => store.db.prepare(sql).all(candidate.session.id);
  return { store, id: candidate.session.id, rows };
}

test('turns follow human prompts and end at the first idle gap, keeping later activity separate', () => {
  const { store, rows } = save([
    prompt('p1', at, 'First request'),
    reply('a1', at + 2 * minute, { usage: anthropicUsage({ input_tokens: 100, output_tokens: 20 }, 'r1') }),
    tool('t1', at + 3 * minute, 'Bash', { command: 'pnpm test' }, 'completed', { exit: 0 }),
    // Resumed the next day: still turn 1's events, but not its active run.
    reply('a2', at + TURN_IDLE_MS + 10 * minute),
    prompt('p2', at + 2 * TURN_IDLE_MS, 'Second request'),
    tool('t2', at + 2 * TURN_IDLE_MS + minute, 'Bash', { command: 'false' }, 'failed', { exit: 1 }),
  ]);
  try {
    const turns = rows('SELECT ordinal, prompt_message_id, started_at, ended_at, last_event_at, active_ms, tool_calls, tool_failures, assistant_messages, tokens FROM turns WHERE session_id=? ORDER BY ordinal');
    assert.equal(turns.length, 2);
    assert.deepEqual({ ...turns[0] }, { ordinal: 1, prompt_message_id: 'p1', started_at: at, ended_at: at + 3 * minute + 1_000, last_event_at: at + TURN_IDLE_MS + 10 * minute,
      active_ms: 3 * minute + 1_000, tool_calls: 1, tool_failures: 0, assistant_messages: 3, tokens: 120 });
    assert.equal(turns[1].tool_failures, 1); assert.equal(turns[1].tokens, null, 'no recorded usage is unknown, not zero');
    const facts = rows('SELECT message_id, turn, prompt, role, inherited FROM message_facts WHERE session_id=? ORDER BY ordinal').map((row) => ({ ...row }));
    assert.deepEqual(facts.map((row) => [row.message_id, row.turn, row.prompt]), [['p1', 1, 1], ['a1', 1, 0], ['t1', 1, 0], ['a2', 1, 0], ['p2', 2, 1], ['t2', 2, 0]]);
    assert.ok(facts.every((row) => row.inherited === 0), 'a session that is not a fork owns every message');
  } finally { store.close(); }
});

test('tool calls pair requests with results and keep status, timing, exit codes and spawned sessions', () => {
  const { store, rows } = save([prompt('p', at, 'Go'), tool('spawn', at + minute, 'Task', { prompt: 'child work' }, 'completed', { end: at + 5 * minute, spawned: 'test:child' }),
    tool('fail', at + 6 * minute, 'Bash', { command: 'exit 2' }, 'failed', { exit: 2 })]);
  try {
    const calls = rows('SELECT call_id, name, status, started_at, ended_at, exit_code, child_session_id, turn FROM tool_calls WHERE session_id=? ORDER BY started_at').map((row) => ({ ...row }));
    assert.deepEqual(calls, [
      { call_id: 'call-spawn', name: 'Task', status: 'completed', started_at: at + minute, ended_at: at + 5 * minute, exit_code: null, child_session_id: 'test:child', turn: 1 },
      { call_id: 'call-fail', name: 'Bash', status: 'failed', started_at: at + 6 * minute, ended_at: at + 6 * minute + 1_000, exit_code: 2, child_session_id: null, turn: 1 },
    ]);
  } finally { store.close(); }
});

test('usage records count each native response once and keep cumulative snapshots apart', () => {
  const usage = anthropicUsage({ input_tokens: 10, output_tokens: 5 }, 'response-1');
  const snapshot = { ...anthropicUsage({ input_tokens: 500, output_tokens: 50 })!, scope: 'session' as const };
  const { store, rows } = save([prompt('p', at, 'Go'), reply('a', at + 1, { usage, metadata: { model: 'opus', provider: 'anthropic' } }),
    reply('b', at + 2, { usage: { ...usage!, output: 7, total: 17 } }), reply('c', at + 3, { usage: snapshot })]);
  try {
    const records = rows('SELECT key, scope, total, model, turn FROM usage_records WHERE session_id=? ORDER BY key').map((row) => ({ ...row }));
    assert.deepEqual(records, [{ key: 'c', scope: 'session', total: 550, model: null, turn: 1 }, { key: 'response-1', scope: 'message', total: 17, model: 'opus', turn: 1 }]);
    assert.equal(rows('SELECT tokens FROM turns WHERE session_id=?')[0].tokens, 17, 'turn totals add per-response usage only');
  } finally { store.close(); }
});

test('file changes and attachments keep message, turn and evidence identity', () => {
  const edit = { ...reply('edit', at + minute), files: [{ path: '/work/src/app.ts', source: 'edit tool' as const, steps: 2 }] };
  const image = prompt('img', at, 'Look at this', { attachments: [{ name: 'shot.png', mime: 'image/png', data: Buffer.from('png-bytes').toString('base64') }] });
  const { store, rows } = save([image, edit]);
  try {
    assert.deepEqual({ ...rows('SELECT path, source, steps, turn, message_id FROM file_changes WHERE session_id=?')[0] }, { path: '/work/src/app.ts', source: 'edit tool', steps: 2, turn: 1, message_id: 'edit' });
    const [attachment] = rows('SELECT name, mime, bytes, sha256 FROM attachments WHERE session_id=?');
    assert.deepEqual([attachment.name, attachment.mime, attachment.bytes], ['shot.png', 'image/png', 9]);
    assert.match(String(attachment.sha256), /^[0-9a-f]{64}$/);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM blobs').get()!.n, 0, 'bytes are opt-in');
    assert.doesNotMatch(String(store.db.prepare("SELECT data FROM messages WHERE id='img'").get()!.data), /cG5nLWJ5dGVz/, 'bytes never enter the saved payload');
  } finally { store.close(); }
});

test('opting in stores attachment bytes once, and replacing history removes orphaned bytes', () => {
  const store = new SessionGraphStore(':memory:');
  try {
    store.setting('attachments', { store: true });
    const candidate = { session: { ...blankSession('test', 'blob'), created: at }, revision: 'r1', locator: {} };
    const file = { name: 'a.png', mime: 'image/png', data: new Uint8Array([1, 2, 3]) };
    store.upsert(candidate); store.replace(candidate, [prompt('one', at, 'first', { attachments: [file] }), prompt('two', at + 1, 'same file again', { attachments: [file] })], false);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM blobs').get()!.n, 1, 'identical bytes are kept once');
    assert.equal(store.db.prepare('SELECT bytes FROM blobs').get()!.bytes, 3);
    store.replace({ ...candidate, revision: 'r2' }, [prompt('three', at + 2, 'no attachments')], false);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM blobs').get()!.n, 0);
  } finally { store.close(); }
});

test('recorded fork boundaries mark inherited messages; unknown boundaries stay unknown', () => {
  const messages = [prompt('copied', at, 'Parent request', { inherited: true }), prompt('own', at + minute, 'Fork request', { inherited: false })];
  const marked = save(messages, { forkID: 'test:parent' }), unmarked = save(messages.map(({ inherited: _, ...m }) => m), { forkID: 'test:parent' });
  try {
    assert.deepEqual(marked.rows('SELECT inherited FROM turns WHERE session_id=? ORDER BY ordinal').map((row) => row.inherited), [1, 0]);
    assert.deepEqual(unmarked.rows('SELECT inherited FROM message_facts WHERE session_id=? ORDER BY ordinal').map((row) => row.inherited), [null, null]);
  } finally { marked.store.close(); unmarked.store.close(); }
});

test('todo tools from every harness normalize to one plan, honoring merges and ignoring failed writes', () => {
  assert.deepEqual(todoInput(JSON.stringify({ todos: [{ content: 'Write tests', status: 'in_progress', activeForm: 'Writing tests' }] }))!.items, [{ content: 'Write tests', status: 'in_progress' }]);
  assert.deepEqual(todoInput(JSON.stringify({ plan: [{ step: 'Read code', status: 'completed' }], explanation: 'x' }))!.items, [{ content: 'Read code', status: 'completed' }]);
  assert.deepEqual(todoInput(JSON.stringify({ todos: [{ description: 'Ship', status: 'done' }] }))!.items, [{ content: 'Ship', status: 'completed' }]);
  assert.deepEqual(todoInput(JSON.stringify({ todos: '[x] Done\n[-] Doing\n[ ] Next' }))!.items.map((item) => item.status), ['completed', 'in_progress', 'pending']);
  assert.deepEqual(todoInput(JSON.stringify({ todoList: [{ id: 1, title: 'Copilot item', status: 'not-started' }] }))!.items, [{ content: 'Copilot item', status: 'pending', id: '1' }]);
  assert.deepEqual(applyTodos([{ id: 'a', content: 'A', status: 'pending' }, { id: 'b', content: 'B', status: 'pending' }], todoInput(JSON.stringify({ merge: true, todos: [{ id: 'b', status: 'completed', content: 'B' }] }))!)
    .map((item) => item.status), ['pending', 'completed']);
  const { store, rows } = save([prompt('p', at, 'Plan it'),
    tool('w1', at + 1, 'TodoWrite', { todos: [{ content: 'Step one', status: 'pending' }, { content: 'Step two', status: 'pending' }] }, 'completed'),
    tool('w2', at + 2, 'TodoWrite', { todos: [{ content: 'Step one', status: 'completed' }] }, 'failed')]);
  try {
    assert.deepEqual(rows("SELECT content, status FROM todos WHERE session_id=? AND source='tool' ORDER BY position").map((row) => [row.content, row.status]), [['Step one', 'pending'], ['Step two', 'pending']]);
  } finally { store.close(); }
});

test('native todo lists replace only when the source reports them', () => {
  const store = new SessionGraphStore(':memory:');
  try {
    const candidate = { session: blankSession('test', 'native'), revision: 'r1', locator: {}, todos: [{ content: 'Native', status: 'in_progress', priority: 'high' }] };
    store.upsert(candidate);
    const list = () => store.db.prepare("SELECT content, status, priority FROM todos WHERE source='native'").all().map((row) => ({ ...row }));
    assert.deepEqual(list(), [{ content: 'Native', status: 'in_progress', priority: 'high' }]);
    store.upsert({ ...candidate, todos: undefined }); assert.equal(list().length, 1, 'unavailable keeps the saved list');
    store.upsert({ ...candidate, todos: [] }); assert.equal(list().length, 0, 'an empty list is authoritative');
  } finally { store.close(); }
});

test('native run IDs keep late results with their turn, and recorded long tool durations cross idle gaps', () => {
  const slow = tool('slow', at + minute, 'Bash', {}, 'completed', { end: at + 60 * minute });
  slow.turnID = 'one'; slow.events![0].endTime = at + 60 * minute;
  const { store, rows } = save([prompt('p1', at, 'First', { turnID: 'one' }), prompt('p2', at + 1, 'Second', { turnID: 'two' }), slow]);
  try {
    assert.deepEqual(rows('SELECT native_id, tool_calls, active_ms FROM turns WHERE session_id=? ORDER BY ordinal').map(r => [r.native_id, r.tool_calls, r.active_ms]),
      [['one', 1, 60 * minute], ['two', 0, null]]);
  } finally { store.close(); }
});
