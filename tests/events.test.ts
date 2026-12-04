import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionGraphStore } from '../server/store';
import { EventReadError } from '../server/event-store';
import { blockEvents, eventFor, eventText, messageEvent } from '../server/events';
import { blankMessage, blankSession } from '../server/adapters/common';
import { opencodeEvents } from '../server/adapters/opencode-events';
import { codexRecord } from '../server/adapters/codex';
import { cursorMessage } from '../server/adapters/cursor-message';
import { LibraryService } from '../server/library-service';
import { LibraryError } from '../server/library-query';
import { agentQueries } from '../server/agent-queries';
import { readable } from '../server/session-reader';

const candidate = { session: { ...blankSession('test', 'events'), created: 100 }, revision: 'r1', locator: {} };
const message = (id: string, time: number) => {
  const msg = blankMessage(id, time, 'user'); msg.events = [messageEvent(msg, `Prompt ${id}`)]; return msg;
};

test('events page through source order, retain simultaneous and untimed items, scope correlations and reject stale snapshots', () => {
  const store = new SessionGraphStore(':memory:');
  try {
    store.upsert(candidate);
    const messages = Array.from({ length: 125 }, (_, i) => message(`m${i}`, i === 5 ? 0 : 100 + Math.floor(i / 2)));
    messages[0].events!.push(eventFor(messages[0], 'call', 'tool_call', 'read', '', { callID: 'call-1', input: '{}' }));
    messages[1].events!.push(eventFor(messages[1], 'result', 'tool_result', 'read', '', { callID: 'call-1', output: 'content' }));
    store.replace(candidate, [...messages, messages[0]], false);
    // A duplicate native message replaces that message, never appends its events.
    const page = store.events(candidate.session.id), ids = new Set(page.items.map((i) => i.id));
    let next = page.nextCursor;
    while (next) { const p = store.events(candidate.session.id, { cursor: next }); for (const item of p.items) { assert.ok(!ids.has(item.id)); ids.add(item.id); } next = p.nextCursor; }
    assert.equal(ids.size, 127); assert.equal(page.items.length, 60); assert.equal(page.partial, false);
    const untimed = store.events(candidate.session.id, { filter: 'untimed' });
    assert.equal(untimed.total, 1); assert.equal(untimed.selected!.time, null); assert.equal(untimed.selected!.timeSource, 'unknown');
    const tools = store.events(candidate.session.id, { filter: 'tools' });
    assert.equal(tools.total, 2); assert.equal(tools.related.length, 1); assert.equal(tools.related[0].kind, 'tool_call');
    const jump = store.events(candidate.session.id, { item: tools.related[0].id }); assert.equal(jump.offset, 120); assert.equal(jump.selected!.callID, 'call-1');
    const other = { ...candidate, session: { ...candidate.session, id: 'other', nativeID: 'other' } }; store.upsert(other); store.replace(other, [messages[0]], false);
    assert.equal(store.events(candidate.session.id, { item: tools.related[0].id }).related.length, 1);
    const markers = store.eventMarkers(candidate.session.id); assert.equal(markers.untimed, 1); assert.equal(markers.items.length, 124);
    assert.throws(() => store.events(candidate.session.id, { cursor: 'garbage' }), (e) => e instanceof EventReadError && e.status === 400);
    assert.throws(() => store.events(candidate.session.id, { filter: '__proto__' }), EventReadError);
    assert.throws(() => store.events(candidate.session.id, { item: 'missing' }), (e) => e instanceof EventReadError && e.status === 404);
    store.replace(candidate, [message('new', 200)], false);
    assert.throws(() => store.events(candidate.session.id, { cursor: page.nextCursor! }), (e) => e instanceof EventReadError && e.status === 409);
    assert.throws(() => store.events(candidate.session.id, { revision: page.revision }), EventReadError);
  } finally { store.close(); }
});

test('message and event replacement rolls back together and leaves the previous snapshot readable', () => {
  const store = new SessionGraphStore(':memory:');
  try {
    store.upsert(candidate); store.replace(candidate, [message('old', 150)], false);
    const before = store.events(candidate.session.id);
    store.db.exec("CREATE TRIGGER reject_event BEFORE INSERT ON timeline_items WHEN NEW.name='explode' BEGIN SELECT RAISE(ABORT,'test failure'); END;");
    const bad = message('bad', 200); bad.events![0].name = 'explode';
    assert.throws(() => store.replace({ ...candidate, revision: 'r2' }, [bad], false));
    assert.deepEqual(store.events(candidate.session.id), before);
    assert.equal(store.handoff(candidate.session.id).messages[0].id, 'old');
    assert.equal(store.revision(candidate.session.id), 'r1');
  } finally { store.close(); }
});

test('v3 migration reconstructs honest legacy coverage and keeps snapshots and checkpoints', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sessiongraph-events-')), path = join(dir, 'library.sqlite');
  try {
    const old = new SessionGraphStore(path); old.upsert(candidate);
    const msg = blankMessage('legacy', 0, 'assistant'); msg.fragments = [{ text: 'Saved reply', time: 0, kind: 'Assistant' }, { text: 'Unpaired tool text', time: 0, kind: 'Tool' }];
    old.replace(candidate, [msg], false);
    old.db.exec('DROP TABLE timeline_items; DROP TABLE timeline_coverage; PRAGMA user_version=3;'); old.close();
    const current = new SessionGraphStore(path);
    const page = current.events(candidate.session.id);
    assert.equal(page.total, 2); assert.equal(page.partial, true); assert.match(page.note!, /older flattened import/);
    assert.equal(page.items[1].kind, 'event'); assert.equal(page.items[1].time, null);
    assert.deepEqual(current.derivedStatus(), { indexed: 0, total: 1 }, 'rebuilt events queue derived facts');
    assert.equal(current.deriveStale(5), 1); assert.equal(current.events(candidate.session.id).revision, page.revision, 'deriving keeps events'); current.close();
    const reopened = new SessionGraphStore(path); assert.equal(reopened.events(candidate.session.id).revision, page.revision); reopened.close();
  } finally { await rm(dir, { recursive: true }); }
});

test('native blocks preserve tool correlation, status, reasoning, unfamiliar events and bounded coverage', () => {
  const msg = blankMessage('assistant', 100, 'assistant');
  const events = blockEvents(msg, [{ type: 'text', text: 'hello' }, { type: 'tool_use', id: 't1', name: 'read', input: { path: '/a' } }, { type: 'tool_result', tool_use_id: 't1', content: 'oops', is_error: true }, { type: 'thinking', thinking: 'recorded summary' }, { type: 'new-native-kind', data: 'opaque' }]);
  assert.deepEqual(events.map((e) => e.kind), ['message', 'tool_call', 'tool_result', 'reasoning', 'event']);
  assert.equal(events[1].callID, events[2].callID); assert.equal(events[2].status, 'failed'); assert.equal(events[4].nativeType, 'new-native-kind');
  const long = blockEvents(msg, [{ type: 'text', text: 'x'.repeat(100_000) }]); assert.equal(Boolean(long[0].partial), false); assert.equal(long[0].text.length, 100_000);
  assert.match(eventText({ data: Array.from({ length: 150 }, () => 'v'), api_key: 'hidden' }), /omitted/);
});

test('OpenCode V2 tools retain call/result identities and their own timestamps without flattening system events', () => {
  const msg = blankMessage('opencode', 100, 'assistant');
  const items = opencodeEvents({ type: 'assistant', content: [{ type: 'text', text: 'Reply' }, { type: 'tool', id: 'tool-1', name: 'read', time: { created: 120, completed: 140 }, state: { status: 'error', input: { path: '/a' }, error: { message: 'missing' } } }] }, msg);
  assert.equal(items[1].time, 120); assert.equal(items[1].timeSource, 'recorded'); assert.equal(items[2].time, 140);
  assert.equal(items[1].callID, items[2].callID); assert.notEqual(items[1].id, items[2].id); assert.equal(items[2].status, 'failed');
  assert.equal(opencodeEvents({ type: 'compaction', summary: 'saved summary', status: 'completed' }, msg)[0].kind, 'compaction');
  assert.equal(opencodeEvents({ type: 'model-switched', model: { id: 'test' } }, msg)[0].role, 'system');
});

test('Codex and Cursor keep tool results, lifecycle events, unknown times and native correlations', () => {
  const c = { ...candidate, session: blankSession('codex', 'native') };
  const call = codexRecord({ type: 'response_item', payload: { type: 'function_call', call_id: 't', name: 'read', arguments: '{"path":"a"}' } }, 1, c)!;
  const result = codexRecord({ type: 'response_item', payload: { type: 'function_call_output', call_id: 't', output: 'hello' } }, 2, c)!;
  assert.equal(call.events![0].callID, result.events![0].callID); assert.equal(result.events![0].time, null);
  assert.equal(codexRecord({ type: 'event_msg', payload: { type: 'turn_aborted' } }, 3, c)!.events![0].kind, 'event');
  const cursor = cursorMessage({ role: 'tool', tool_call_id: 't', content: 'result' }, 'cursor')!;
  assert.equal(cursor.events![0].callID, 't'); assert.equal(cursor.events![0].kind, 'tool_result'); assert.equal(cursor.events![0].timeSource, 'unknown');
});

test('all saved message markers load beyond 2,000 while unknown or outside-lifetime times stay unplotted', () => {
  const store = new SessionGraphStore(':memory:');
  try {
    store.upsert(candidate);
    store.replace(candidate, [message('early', 50), message('untimed', 0), ...Array.from({ length: 2010 }, (_, i) => message(`m${i}`, 100 + i))], false);
    const markers = store.eventMarkers(candidate.session.id);
    assert.equal(markers.items.length, 2010); assert.equal(markers.total, 2012); assert.equal(markers.limited, false); assert.equal(markers.outsideLifetime, 1); assert.equal(markers.untimed, 1);
    assert.equal(markers.items[0].time, 100); assert.equal(markers.items.at(-1)!.time, 2109);
    assert.equal(store.events(candidate.session.id, { filter: 'untimed' }).selected!.messageID, 'untimed');
  } finally { store.close(); }
});

test('conversation reads skip system, tool and reasoning details before limiting or navigating messages', () => {
  const store = new SessionGraphStore(':memory:');
  try {
    store.upsert(candidate);
    const prompt = message('prompt', 100);
    const tools = Array.from({ length: 21 }, (_, batch) => {
      const msg = blankMessage(`tools-${batch}`, 150, 'assistant');
      msg.events = Array.from({ length: 100 }, (_, i) => eventFor(msg, `tool-${i}`, 'tool_call', 'read', '', { input: '{}' }));
      return msg;
    });
    tools[0].events!.push(eventFor(tools[0], 'system', 'message', 'System', 'System detail', { role: 'system' }));
    const reply = blankMessage('reply', 200, 'assistant');
    reply.events = [messageEvent(reply, 'Answer'), eventFor(reply, 'reasoning', 'reasoning', 'Reasoning', 'Detailed reasoning')];
    const untimed = blankMessage('untimed', 0, 'assistant'); untimed.events = [messageEvent(untimed, 'Untimed answer')];
    store.replace(candidate, [prompt, ...tools, reply, untimed], false);
    const markers = store.eventMarkers(candidate.session.id);
    assert.equal(markers.total, 3); assert.equal(markers.untimed, 1); assert.equal(markers.limited, false);
    assert.deepEqual(markers.items.map(i => i.role), ['user', 'assistant']);
    const first = store.events(candidate.session.id, { filter: 'messages' });
    assert.equal(first.total, 3); assert.equal(first.selected!.messageID, 'prompt');
    const second = store.events(candidate.session.id, { filter: 'messages', item: first.nextItem! });
    assert.equal(second.selected!.messageID, 'reply'); assert.equal(second.previousItem, first.selected!.id);
    assert.equal(store.events(candidate.session.id, { filter: 'messages', item: second.nextItem! }).selected!.time, null);
    assert.equal(store.events(candidate.session.id, { filter: 'tools' }).total, 2100);
    assert.equal(store.events(candidate.session.id, { filter: 'events' }).total, 1);
  } finally { store.close(); }
});

test('agent reader finds passages by in-session rarity, reads around them, pages without gaps, and keeps calls with results', async () => {
  const store = new SessionGraphStore(':memory:');
  try {
    const service = new LibraryService(store, []);
    const call = async (name: string, args: object): Promise<any> => agentQueries.find(q => q.name === name)!.call(service, args);
    const agent = { session: { ...blankSession('test', 'agent'), created: 1000 }, revision: 'r1', locator: {} };
    const say = (i: number, role: 'user' | 'assistant' | 'system', text: string, events?: (msg: ReturnType<typeof blankMessage>) => ReturnType<typeof eventFor>[]) => {
      const msg = blankMessage(`m${i}`, 1000 + i, role);
      msg.fragments = [{ kind: role === 'user' ? 'You' : events ? 'Tool' : 'Assistant', text, time: 1000 + i }];
      msg.events = events ? events(msg) : [messageEvent(msg, text)];
      return msg;
    };
    const messages = [
      say(0, 'user', 'Set up the moonstone portal'), say(1, 'assistant', 'Moonstone portal ready.'),
      // Compaction summaries match almost everything; they are not conversation.
      say(2, 'system', 'Summary: moonstone portal, upload cap discussion', msg => [eventFor(msg, 'compaction', 'compaction', 'Compaction', 'Summary: moonstone portal, upload cap discussion')]),
      ...Array.from({ length: 40 }, (_, i) => say(3 + i, 'assistant', `Moonstone step ${i}`)),
      say(43, 'user', 'why did we pick a 20 MiB upload cap?'),
      { ...say(44, 'assistant', 'We chose a 20 MiB upload cap because the moonstone disk was nearly full.'), files: [{ path: 'portal/upload.ts', source: 'edit tool' as const, steps: 2 }] },
      say(45, 'assistant', 'df -h', msg => [eventFor(msg, 'call', 'tool_call', 'bash', '', { callID: 'c1', input: eventText({ command: 'df -h', description: 'Disk usage' }) })]),
      say(46, 'assistant', 'Filesystem 90%', msg => [eventFor(msg, 'result', 'tool_result', 'bash', '', { role: 'tool', callID: 'c1', output: eventText([{ type: 'text', text: 'Filesystem 90%' }]) })]),
      say(47, 'assistant', `zebra ${'x'.repeat(10_000)}`),
    ];
    store.upsert(agent); store.replace(agent, messages, false);
    const id = agent.session.id;

    const found = await call('read_session', { id, query: 'moonstone upload cap' });
    assert.equal(found.passages[0].type, 'assistant'); assert.match(found.passages[0].text, /20 MiB upload cap because/);
    assert.equal(found.passages[1].type, 'user');
    assert.ok(found.passages.every((p: any) => p.type !== 'compaction'));
    assert.equal((await call('read_session', { id, query: 'compaction summary moonstone', view: 'all' })).passages.length > 0, true);

    const around = await call('read_session', { id, around: found.passages[0].event, context: 1 });
    assert.deepEqual(around.events.map((e: any) => e.text.slice(0, 12)), ['why did we p', 'We chose a 2', 'zebra xxxxxx']);
    assert.ok(around.earlier && around.later === null);
    assert.equal(around.events[2].text.length, 6_000); assert.deepEqual(around.events[2].truncated, { next: 6_000, length: 10_006 });
    const rest = await call('read_session', { id, around: around.events[2].id, offset: 6_000 });
    assert.equal(rest.events[0].text.length, 4_006); assert.equal(rest.events[0].truncated, undefined);

    // Reading in order follows cursors without gaps or repeats, in both directions.
    for (const from of ['start', 'end'] as const) {
      const seen: string[] = [];
      let page = await call('read_session', { id, from, limit: 7 });
      while (true) {
        seen.push(...page.events.map((e: any) => e.id));
        const next = from === 'start' ? page.later : page.earlier;
        if (!next) break;
        page = await call('read_session', { id, cursor: next });
      }
      assert.equal(new Set(seen).size, 45); assert.equal(seen.length, 45);
    }
    const prompts = await call('read_session', { id, view: 'prompts' });
    assert.deepEqual(prompts.events.map((e: any) => e.type), ['user', 'user']);

    // A call brings its result even when the page holds only one of them.
    const tools = await call('read_session', { id, view: 'tools', from: 'end', limit: 1 });
    // Saved JSON reads as plain text: one line per input field, result content blocks as their text.
    assert.deepEqual(tools.events.map((e: any) => `${e.type}:${e.name}:${e.text}`), ['tool_call:bash:command: df -h\ndescription: Disk usage', 'tool_result:bash:Filesystem 90%']);
    assert.equal(readable('{"cmd":"ls\\nwc -l"}'), 'cmd:\nls\nwc -l');
    assert.equal(readable('{"content":[{"type":"text","text":"ok"},{"type":"image","data":"…"}],"structuredContent":{"ok":true}}'), 'ok\n\n[image]');
    assert.equal(readable('{"content":{"shown":true},"structuredContent":{"shown":true},"_meta":{"server":"x"}}'), 'content: {"shown":true}');
    assert.equal(readable('[{"fileName":"a.ts"}]'), '[{"fileName":"a.ts"}]');
    assert.equal(readable('{"unfinished": "json'), '{"unfinished": "json');

    // get_session: ISO times, recorded facts only, and files with an event to read around.
    const details = await call('get_session', { id, include: ['files', 'commits'] });
    assert.equal(details.created, '1970-01-01T00:00:01.000Z'); assert.equal(details.relationship, 'root');
    assert.equal(details.revision, undefined); assert.equal(details.historyRevision, undefined);
    assert.deepEqual(details.files.items.map((f: any) => [f.path, f.changes, f.evidence]), [['portal/upload.ts', 2, 'edit tool']]);
    const atFile = await call('read_session', { id, around: details.files.items[0].event, context: 1 });
    assert.match(atFile.events[0].text, /20 MiB upload cap because/); assert.equal(atFile.events[1].type, 'file_change');
    assert.deepEqual(details.commits.items, []);
    await assert.rejects(call('get_session', { id, include: ['files', 'commits'], cursor: 'x' }), /one include/);

    // Search passages are event IDs that read_session opens directly.
    const search = await call('search_sessions', { query: 'upload cap' });
    assert.equal(search.hits[0].session.id, id); assert.equal(search.hits[0].passages[0].event, found.passages[0].event);
    assert.match(search.next, /read_session/);
    assert.equal((await call('search_sessions', {})).hits[0].session.id, id);

    await assert.rejects(call('read_session', { id, around: 'missing' }), (e: any) => e instanceof LibraryError && e.code === 'NOT_FOUND');
    await assert.rejects(call('read_session', { id, around: found.passages[0].event, query: 'x' }), /one of around, query, or cursor/);
    await assert.rejects(call('read_session', { id, cursor: around.earlier, view: 'tools' }), /conversation view/);
    store.replace({ ...agent, revision: 'r2' }, messages.slice(0, 10), false);
    await assert.rejects(call('read_session', { id, cursor: around.earlier }), (e: any) => e instanceof LibraryError && e.code === 'STALE_CURSOR');
  } finally { store.close(); }
});
