import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, symlink, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync, zstdCompressSync } from 'node:zlib';
import { adapters } from '../server/adapters';
import { closeSqliteSnapshots, sqliteRevision } from '../server/adapters/sqlite-snapshot';
import { rows, sqliteHistoryAdapter } from '../server/adapters/sqlite-histories';
import { discoverComposers, readComposer } from '../server/adapters/cursor-composer';
import { createCursorAdapter } from '../server/adapters/cursor';
import { codexAdapter, codexRecord } from '../server/adapters/codex';
import { blankSession } from '../server/adapters/common';
import { expandHistory } from '../server/adapters/compressed';
import { protoFields } from '../server/adapters/harness-metadata';
import { minimaxRoots } from '../server/adapters/minimax';
import { Importer } from '../server/importer';
import { SessionGraphStore } from '../server/store';
import type { ImportedMessage, SessionAdapter } from '../server/adapters/types';

const iso = '2025-03-04T12:30:00.000Z', at = Date.parse(iso);
const lines = (...rows: unknown[]) => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
async function put(root: string, path: string, value: string | Uint8Array) { const p = join(root, path); await mkdir(dirname(p), { recursive: true }); await writeFile(p, value); return p; }
async function fixture(id: string, run: (root: string, adapter: SessionAdapter) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'sessiongraph-harness-')), key = `SESSIONGRAPH_${id.toUpperCase().replace(/-/g, '_')}_HISTORY_DIR`, old = process.env[key];
  process.env[key] = root;
  try { await run(root, adapters.find(a => a.id === id)!); }
  finally { closeSqliteSnapshots(); if (old === undefined) delete process.env[key]; else process.env[key] = old; await rm(root, { recursive: true, force: true }); }
}
async function only(adapter: SessionAdapter) {
  const found = await adapter.discover(); assert.equal(found.sessions.length, 1, JSON.stringify(found.warnings));
  const candidate = found.sessions[0], messages: ImportedMessage[] = []; let cursor: string | undefined;
  do { const page = await adapter.read(candidate, cursor); messages.push(...page.messages); cursor = page.cursor; } while (cursor);
  return { candidate, messages };
}
const piRows = lines({ type: 'session', id: 'native', timestamp: iso, cwd: '/fixture/project' }, { type: 'message', id: 'u1', message: { role: 'user', content: 'Repeated', timestamp: at } }, { type: 'message', id: 'u2', message: { role: 'user', content: 'Repeated' } });

for (const id of ['prime-agent', 'omp', 'senpi', 'kimchi', 'gajae', 'openclaw']) test(`${id}: shared Pi transcripts preserve native identity and unknown timing`, async () => fixture(id, async (root, adapter) => {
  await put(root, id === 'openclaw' ? 'agent/sessions/session.jsonl' : 'project/session.jsonl', piRows);
  const { candidate, messages } = await only(adapter);
  assert.equal(candidate.session.nativeID, 'native'); assert.equal(candidate.session.created, at);
  assert.deepEqual(messages.map(m => m.id), ['u1', 'u2']); assert.equal(messages[1].time, 0);
  assert.equal(candidate.session.parentID, undefined); assert.equal(candidate.session.tokens, null);
}));

for (const id of ['droid', 'cherry-studio', 'command-code', 'zcode', 'codebuddy', 'workbuddy', 'proma', 'aside', 'qoder']) test(`${id}: conversation envelopes use native record IDs, not shared API response IDs`, async () => fixture(id, async (root, adapter) => {
  await put(root, id === 'aside' ? 'account/sessions/session/messages.jsonl' : 'project/session.jsonl', lines(
    { sessionId: 'native', uuid: 'u', type: 'user', timestamp: iso, message: { content: 'Prompt' } },
    { sessionId: 'native', uuid: 'a1', type: 'assistant', message: { id: 'shared-api-response', content: 'First' } },
    { sessionId: 'native', uuid: 'a2', type: 'assistant', message: { id: 'shared-api-response', content: 'Second' } },
  ));
  const { messages } = await only(adapter);
  assert.deepEqual(messages.map(m => m.id), ['u', 'a1', 'a2']); assert.equal(messages[2].time, 0);
}));

test('Codex uses a world_state model only until a turn reports one', () => {
  const candidate = { session: blankSession('codex', 'native'), locator: {}, revision: '' };
  codexRecord({ type: 'world_state', payload: { full: true, state: { model: 'gpt-world' } } }, 0, candidate);
  assert.equal(candidate.session.model, 'gpt-world');
  codexRecord({ type: 'turn_context', payload: { model: 'gpt-turn' } }, 1, candidate);
  codexRecord({ type: 'world_state', payload: { full: true, state: { model: 'gpt-later' } } }, 2, candidate);
  assert.equal(candidate.session.model, 'gpt-turn');
});

test('Claude-style sub-agent transcripts get their own identity and an explicit parent', async () => fixture('qoder', async (root, adapter) => {
  await put(root, 'repo/sess-main.jsonl', lines({ sessionId: 'sess-main', uuid: 'u', type: 'user', cwd: '/fixture/repo', timestamp: iso, message: { role: 'user', content: 'Main prompt' } }));
  await put(root, 'repo/sess-main/subagents/agent-abc123.jsonl', lines({ sessionId: 'sess-main', agentId: 'abc123', isSidechain: true, uuid: 's', type: 'user', timestamp: iso, message: { role: 'user', content: 'Sub-agent task' } }));
  await put(root, 'repo/sess-main/subagents/journal.jsonl', lines({ sessionId: 'sess-main', type: 'assistant', message: { id: 'j', role: 'assistant', content: 'Journal' } }));
  await put(root, 'repo/sess-main.checkpoints.jsonl', lines({ sessionId: 'sess-main', type: 'user', message: { role: 'user', content: 'Checkpoint' } }));
  const found = await adapter.discover(), byID = new Map(found.sessions.map(c => [c.session.nativeID, c]));
  assert.deepEqual([...byID.keys()].sort(), ['sess-main', 'sess-main/agent/abc123']);
  assert.equal(byID.get('sess-main')!.session.title, 'Main prompt');
  assert.equal(byID.get('sess-main/agent/abc123')!.session.parentID, byID.get('sess-main')!.session.id);
}));

test('Codebuff and Freebuff attribute shared storage by positive root-agent marker', async () => fixture('codebuff', async (root, adapter) => {
  const old = process.env.SESSIONGRAPH_FREEBUFF_HISTORY_DIR; process.env.SESSIONGRAPH_FREEBUFF_HISTORY_DIR = root;
  try {
    await put(root, 'projects/project/chats/ordinary/chat-messages.json', JSON.stringify([{ id: 'u', role: 'user', content: 'Codebuff prompt', timestamp: iso }]));
    await put(root, 'projects/project/chats/free/chat-messages.json', JSON.stringify([{ id: 'u', role: 'user', content: 'Freebuff prompt', timestamp: iso, metadata: { runState: { sessionState: { mainAgentState: { agentType: 'base2-free' } } } } }]));
    assert.match((await only(adapter)).candidate.session.nativeID!, /ordinary$/);
    assert.match((await only(adapters.find(a => a.id === 'freebuff')!)).candidate.session.nativeID!, /free$/);
    // Current Freebuff builds resolve `base3-free*` and `base3-fast-free-*` roots.
    await put(root, 'projects/project/chats/free3/chat-messages.json', JSON.stringify([{ id: 'u', role: 'user', content: 'Freebuff prompt', timestamp: iso, metadata: { runState: { sessionState: { mainAgentState: { agentType: 'base3-fast-free-catalog' } } } } }]));
    await put(root, 'projects/project/chats/paid/chat-messages.json', JSON.stringify([{ id: 'u', role: 'user', content: 'Codebuff prompt', timestamp: iso, metadata: { runState: { sessionState: { mainAgentState: { agentType: 'base3-fast-worker-1' } } } } }]));
    assert.deepEqual((await adapters.find(a => a.id === 'freebuff')!.discover()).sessions.map(c => c.session.nativeID!.split('/').pop()).sort(), ['free', 'free3']);
    assert.deepEqual((await adapter.discover()).sessions.map(c => c.session.nativeID!.split('/').pop()).sort(), ['ordinary', 'paid']);
  } finally { if (old === undefined) delete process.env.SESSIONGRAPH_FREEBUFF_HISTORY_DIR; else process.env.SESSIONGRAPH_FREEBUFF_HISTORY_DIR = old; }
}));

test('Mux combines sealed and active chat without importing cumulative usage or duplicate turns', async () => fixture('mux', async (root, adapter) => {
  const u = { id: 'u', role: 'user', metadata: { timestamp: at }, parts: [{ type: 'text', text: 'Earlier prompt' }] };
  await put(root, 'workspace/chat-archive.jsonl', lines(u));
  await put(root, 'workspace/chat.jsonl', lines(u, { id: 'a', role: 'assistant', parts: [{ type: 'dynamic-tool', toolCallId: 'c', toolName: 'write', input: { path: '/fixture/file' }, state: 'output-error', errorText: 'Denied' }] }));
  await put(root, 'workspace/session-usage.json', JSON.stringify({ byModel: { m: { output: { tokens: 9999 } } } }));
  const { candidate, messages } = await only(adapter);
  assert.equal(candidate.session.nativeID, 'workspace'); assert.deepEqual(messages.map(m => m.id), ['u', 'a']);
  assert.equal(messages[1].events?.[1].status, 'failed'); assert.equal(messages[1].files.length, 0); assert.equal(candidate.session.tokens, null);
}));

test('Kiro CLI preserves source seconds, missing times, and separates tool results from prompts', async () => fixture('kiro', async (root, adapter) => {
  await put(root, 'cli/native.json', JSON.stringify({ session_id: 'native', cwd: '/fixture' }));
  await put(root, 'cli/native.jsonl', lines(
    { kind: 'Prompt', data: { message_id: 'u', content: [{ kind: 'text', data: 'Prompt' }], meta: { timestamp: at / 1000 } } },
    { kind: 'AssistantMessage', data: { message_id: 'a', content: [{ kind: 'text', data: 'Answer' }] } },
    { kind: 'ToolResults', data: { message_id: 't', content: [{ kind: 'text', data: 'Result' }] } },
  ));
  const { messages } = await only(adapter); assert.deepEqual(messages.map(m => m.role), ['user', 'assistant', 'tool']); assert.equal(messages[0].time, at); assert.equal(messages[1].time, 0);
}));

test('Kimi context has unknown turn times even when its wire log is timed', async () => fixture('kimi', async (root, adapter) => {
  await put(root, 'project/session/context.jsonl', lines({ role: 'user', content: 'Prompt' }, { role: 'assistant', content: 'Answer' }));
  await put(root, 'project/session/wire.jsonl', lines({ timestamp: at / 1000, type: 'TurnBegin' }));
  const { candidate, messages } = await only(adapter); assert.equal(candidate.session.created, at); assert.ok(messages.every(m => m.time === 0));
}));

test('Grok and Devin Desktop ACP chunks remain ordered partial text', async () => {
  for (const id of ['grok', 'devin-desktop']) await fixture(id, async (root, adapter) => {
    const events = ['user_message_chunk', 'agent_message_chunk', 'agent_message_chunk'].map((sessionUpdate, i) => ({ sessionUpdate, content: { type: 'text', text: ['Prompt', 'An', 'swer'][i] } }));
    await put(root, id === 'grok' ? 'p/s/updates.jsonl' : 'native.ndjson', lines(...events.map(update => id === 'grok' ? { params: { sessionId: 'native', update }, timestamp: iso } : { notification: update, timestamp: iso })));
    const { messages } = await only(adapter); assert.equal(messages.length, 2); assert.equal(messages[1].fragments[0].text, 'Answer');
  });
});

test('DeepSeek bounded zstd snapshots omit usage-only mirrors and prefer uncompressed copies', async () => fixture('deepseek-harness', async (root, adapter) => {
  const data = lines({ type: 'session', id: 'native', createdAt: at }, { type: 'user/message', time: at, data: { message: { id: 'u', role: 'user', content: 'Prompt' } } }, { type: 'assistant/attempt', data: { message: { id: 'attempt', role: 'assistant', content: 'Do not duplicate' } } });
  await put(root, 's/session.jsonl', data); await put(root, 's/session.jsonl.zstd', zstdCompressSync(Buffer.from(data)));
  const { candidate, messages } = await only(adapter); assert.ok(candidate.locator.path.endsWith('.jsonl')); assert.equal(messages.length, 1);
  assert.throws(() => expandHistory(gzipSync(Buffer.alloc(10_000)), 50));
}));

test('Amp, Jcode and Vibe retain actual conversation snapshots and journal IDs', async () => {
  for (const id of ['amp', 'jcode', 'vibe']) await fixture(id, async (root, adapter) => {
    const m = { id: 'u', role: 'user', content: 'Prompt', timestamp: iso };
    if (id === 'amp') await put(root, 'thread.json', JSON.stringify({ id: 'native', created: iso, messages: [m] }));
    if (id === 'jcode') {
      await put(root, 'session_native.json', JSON.stringify({ id: 'native', created_at: iso, messages: [m] }));
      await put(root, 'session_native.journal.jsonl', lines({ append_messages: [m, { id: 'a', role: 'assistant', content: 'Answer' }] }));
    }
    if (id === 'vibe') { await put(root, 'native/meta.json', JSON.stringify({ session_id: 'native', start_time: iso })); await put(root, 'native/messages.jsonl', lines(m)); }
    const { candidate, messages } = await only(adapter); assert.equal(candidate.session.nativeID, 'native'); assert.equal(messages[0].id, 'u'); assert.equal(messages.length, id === 'jcode' ? 2 : 1);
  });
});

test('SQLite snapshots include committed WAL rows while leaving live bytes and stats untouched', async () => fixture('hermes', async (root, adapter) => {
  const p = join(root, 'state.db'), db = new DatabaseSync(p);
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE sessions(id TEXT PRIMARY KEY, source TEXT, started_at REAL, parent_session_id TEXT); CREATE TABLE messages(id INTEGER, session_id TEXT, role TEXT, content TEXT, timestamp REAL)");
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run('native', 'cli', at / 1000, 'compression-parent');
    db.prepare('INSERT INTO messages VALUES (?,?,?,?,?)').run(1, 'native', 'user', 'Prompt', at / 1000);
    const paths = [p, p + '-wal', p + '-shm'];
    const before = await Promise.all(paths.map(async path => ({ bytes: await readFile(path), stat: await stat(path) })));
    const { candidate, messages } = await only(adapter);
    assert.equal(candidate.session.created, at); assert.equal(candidate.session.parentID, undefined); assert.equal(messages[0].time, at);
    for (let i = 0; i < paths.length; i++) { assert.deepEqual(await readFile(paths[i]), before[i].bytes); assert.equal((await stat(paths[i])).mtimeMs, before[i].stat.mtimeMs); }
    db.prepare('INSERT INTO messages VALUES (?,?,?,?,?)').run(2, 'native', 'assistant', 'Answer', at / 1000 + 1);
    await assert.rejects(adapter.read(candidate), /changed/);
    assert.equal((await only(adapter)).messages.length, 2);
  } finally { closeSqliteSnapshots(); db.close(); }
}));

test('SQLite import failures retain saved messages and coverage instead of replacing them with empty history', async () => fixture('unsloth', async (root, adapter) => {
  const db = new DatabaseSync(join(root, 'studio.db'));
  const store = new SessionGraphStore(':memory:');
  try {
    db.exec('CREATE TABLE chat_threads(id TEXT PRIMARY KEY, title TEXT, created_at INTEGER, forked_from_thread_id TEXT); CREATE TABLE chat_messages(id TEXT, thread_id TEXT, role TEXT, content_json TEXT, created_at INTEGER)');
    db.prepare('INSERT INTO chat_threads VALUES (?,?,?,?)').run('native', 'Test thread', at / 1000, 'origin');
    db.prepare('INSERT INTO chat_messages VALUES (?,?,?,?,?)').run('u', 'native', 'user', JSON.stringify([{ type: 'text', text: 'Preserve this' }]), at / 1000);
    const importer = new Importer(store, [adapter]); importer.start([adapter.id]); await importer.settled(); assert.equal(importer.status.imported, 1);
    const saved = store.getSession('unsloth:native')!; assert.equal(saved.forkID, 'unsloth:origin');
    db.exec('DELETE FROM chat_messages'); importer.start(); await importer.settled();
    assert.equal(store.getSession('unsloth:native')?.coverage?.importedAt, saved.coverage?.importedAt);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM messages').get()?.n, 1);
  } finally { store.close(); closeSqliteSnapshots(); db.close(); }
}));

test('Hermes preserves plain JSON-looking text and decodes only native marked structured content', async () => fixture('hermes', async (root, adapter) => {
  const db = new DatabaseSync(join(root, 'state.db')), store = new SessionGraphStore(':memory:');
  try {
    db.exec('CREATE TABLE sessions(id TEXT, started_at REAL); CREATE TABLE messages(id INTEGER, session_id TEXT, role TEXT, content TEXT, timestamp REAL)');
    const values = ['[IMPORTANT: recorded notice]', '{not JSON', '{"example":true}\n\nExplain this', '[1,2,3]', '{"example":true}',
      '\0json:' + JSON.stringify([{ type: 'text', text: 'Multimodal prompt' }, { type: 'image_url', image_url: { url: 'omitted' } }]),
      '\0json:' + JSON.stringify('\0json:literal marker'), '\0json:malformed'];
    for (const [i, content] of values.entries()) {
      db.prepare('INSERT INTO sessions VALUES (?,?)').run(`s${i}`, at / 1000);
      db.prepare('INSERT INTO messages VALUES (?,?,?,?,?)').run(i, `s${i}`, 'user', content, at / 1000);
    }
    const importer = new Importer(store, [adapter]); importer.start([adapter.id]); await importer.settled();
    assert.equal(importer.status.failed, 0); assert.equal(importer.status.imported, values.length);
    for (let i = 0; i < 5; i++) assert.equal(store.content(`hermes:s${i}`).fragments[0].text, values[i]);
    assert.equal(store.getSession('hermes:s0')?.coverage?.history, 'complete');
    assert.equal(store.content('hermes:s5').fragments[0].text, 'Multimodal prompt');
    assert.equal(store.getSession('hermes:s5')?.coverage?.history, 'partial');
    assert.equal(store.content('hermes:s6').fragments[0].text, '\0json:literal marker');
    assert.equal(store.content('hermes:s7').fragments[0].text, '\0json:malformed');
    assert.equal(store.getSession('hermes:s7')?.coverage?.history, 'partial');
    importer.start(); await importer.settled(); assert.equal(importer.status.unchanged, values.length);
  } finally { store.close(); closeSqliteSnapshots(); db.close(); }
}));

test('Hermes checks saved row counts and keeps summary and missing-text warnings', async () => fixture('hermes', async (root, adapter) => {
  const db = new DatabaseSync(join(root, 'state.db'));
  try {
    db.exec(`CREATE TABLE sessions(id TEXT, started_at REAL, message_count INTEGER);
      CREATE TABLE messages(id INTEGER, session_id TEXT, role TEXT, content TEXT, tool_calls TEXT, _compressed_summary INTEGER);
      INSERT INTO sessions VALUES ('work',${at / 1000},3);
      INSERT INTO messages VALUES (1,'work','user','Go',NULL,0),
        (2,'work','assistant',NULL,'[{"function":{"name":"read"}}]',0)`);
    const check = async () => adapter.read((await adapter.discover()).sessions[0]);
    assert.equal((await check()).partial, true);
    db.exec("INSERT INTO messages VALUES (3,'work','assistant','Done',NULL,0)");
    assert.equal((await check()).partial, false);
    db.exec('UPDATE messages SET content=NULL WHERE id=3');
    assert.equal((await check()).partial, true);
    db.exec("UPDATE messages SET content='Summary',_compressed_summary=1 WHERE id=3");
    assert.equal((await check()).partial, true);
  } finally { db.close(); }
}));

test('oversized SQLite content preserves saved history rather than becoming an empty message', async () => fixture('hermes', async (root, adapter) => {
  const db = new DatabaseSync(join(root, 'state.db')), store = new SessionGraphStore(':memory:');
  try {
    db.exec('CREATE TABLE sessions(id TEXT, started_at REAL); CREATE TABLE messages(id INTEGER, session_id TEXT, role TEXT, content TEXT, timestamp REAL)');
    db.prepare('INSERT INTO sessions VALUES (?,?)').run('native', at / 1000);
    db.prepare('INSERT INTO messages VALUES (1,?,?,?,?)').run('native', 'user', 'Preserve this prompt', at / 1000);
    const importer = new Importer(store, [adapter]); importer.start([adapter.id]); await importer.settled();
    assert.equal(importer.status.imported, 1);
    const saved = store.getSession('hermes:native')!;
    db.exec('UPDATE messages SET content=zeroblob(64000001)');
    importer.start(); await importer.settled();
    assert.ok(importer.status.errors.some(e => e.includes('oversized')));
    assert.equal(store.getSession('hermes:native')!.coverage!.importedAt, saved.coverage!.importedAt);
    assert.equal(store.content('hermes:native').fragments[0].text, 'Preserve this prompt');
  } finally { store.close(); closeSqliteSnapshots(); db.close(); }
}));

test('nested SQLite queries share a bounded per-session read budget', async () => fixture('hermes', async root => {
  const path = join(root, 'nested.db'), db = new DatabaseSync(path);
  db.exec("CREATE TABLE sessions(id TEXT); INSERT INTO sessions VALUES ('native'); CREATE TABLE chunks(id INTEGER, content BLOB); INSERT INTO chunks VALUES (1, zeroblob(17000000))");
  db.close();
  let reads = 0;
  const adapter = sqliteHistoryAdapter({ id: 'fixture', name: 'Fixture', paths: async () => [path], table: 'sessions', key: 'id', fields: ['id'], parse(copy) {
    for (let i = 0; i < 31; i++) { rows(copy, 'chunks', ['content'], ['id', 1]); reads++; }
    throw new Error('Session budget did not stop nested reads.');
  } });
  const found = await adapter.discover();
  assert.equal(reads, 30); assert.deepEqual(found.blocked, ['fixture:native']);
  assert.equal(found.sessions.length, 0);
}));

test('legacy Cursor inline, mapped and separate bubbles retain original dates and stable native IDs', async () => fixture('cursor', async root => {
  const path = join(root, 'User/globalStorage/state.vscdb'); await mkdir(dirname(path), { recursive: true }); const db = new DatabaseSync(path);
  db.exec('CREATE TABLE cursorDiskKV(key TEXT PRIMARY KEY, value TEXT)');
  const putKV = (key: string, value: unknown) => db.prepare('INSERT INTO cursorDiskKV VALUES (?,?)').run(key, JSON.stringify(value));
  putKV('composerData:inline', { composerId: 'inline', createdAt: at, conversation: [{ bubbleId: 'u', type: 1, text: 'Old prompt' }, { bubbleId: 'a', type: 2, text: 'Old answer', timingInfo: { clientStartTime: at + 1000 } }] });
  putKV('composerData:map', { composerId: 'map', createdAt: at,
    fullConversationHeadersOnly: [{ bubbleId: 'm', type: 1 }, { bubbleId: 'r', type: 2 }, { bubbleId: 't', type: 2 }],
    conversationMap: { m: { text: 'Mapped prompt' }, r: { text: '', thinking: { text: 'Recorded reasoning' } }, t: { text: '', toolFormerData: { name: 'read' } } } });
  putKV('composerData:separate', { composerId: 'separate', createdAt: at, fullConversationHeadersOnly: [{ bubbleId: 'u', type: 1 }, { bubbleId: 'missing', type: 2 }] });
  putKV('bubbleId:separate:u', { type: 1, text: 'Stored prompt', createdAt: at });
  putKV('composerData:empty', { composerId: 'empty', createdAt: at, conversation: [{ bubbleId: 'u', type: 1, text: '' }] });
  putKV('composerData:draft', { composerId: 'draft', createdAt: at, conversation: [] }); db.close();
  const before = await readFile(path), found = discoverComposers(path); assert.equal(found.sessions.length, 4);
  const inline = readComposer(found.sessions.find(c => c.session.nativeID === 'inline')!);
  assert.equal(inline.partial, false);
  assert.deepEqual(inline.messages.map(m => m.id), ['u', 'a']); assert.deepEqual(inline.messages.map(m => m.time), [0, at + 1000]);
  const mapped = readComposer(found.sessions.find(c => c.session.nativeID === 'map')!);
  assert.equal(mapped.messages[0].fragments[0].text, 'Mapped prompt');
  assert.equal(mapped.messages[1].events?.[1].kind, 'reasoning');
  assert.equal(mapped.partial, false);
  assert.ok(mapped.messages.every(m => !m.partial));
  assert.equal(readComposer(found.sessions.find(c => c.session.nativeID === 'empty')!).partial, true);
  const missing = readComposer(found.sessions.find(c => c.session.nativeID === 'separate')!);
  assert.equal(missing.partial, true);
  assert.match(missing.note, /messages were skipped/);
  const adapter = createCursorAdapter({ home: join(root, 'cursor-home'), userData: root });
  await put(root, 'cursor-home/projects/project/agent-transcripts/inline.jsonl', lines({ role: 'user', content: 'Modern export' }));
  const candidates = await adapter.discover(), modern = candidates.sessions.find(c => c.session.nativeID === 'inline')!;
  assert.equal(candidates.sessions.length, 4); assert.equal(modern.session.created, at); assert.equal(modern.locator.kind, 'transcript');
  assert.deepEqual(await readFile(path), before);
}));

test('Cursor NULL Composer markers are ignored while oversized payloads remain bounded', async () => fixture('cursor', async root => {
  const path = join(root, 'state.vscdb'), db = new DatabaseSync(path);
  try {
    db.exec("CREATE TABLE cursorDiskKV(key TEXT PRIMARY KEY, value TEXT); INSERT INTO cursorDiskKV VALUES ('composerData:marker', NULL)");
    db.prepare('INSERT INTO cursorDiskKV VALUES (?,?)').run('composerData:large', 'x'.repeat(32_000_001));
    db.prepare('INSERT INTO cursorDiskKV VALUES (?,?)').run('composerData:good', JSON.stringify({ composerId: 'good', createdAt: at, conversation: [{ bubbleId: 'u', type: 1, text: 'Keep this conversation' }] }));
    const found = discoverComposers(path);
    assert.deepEqual(found.sessions.map(c => c.session.nativeID), ['good']);
    assert.deepEqual(found.warnings, ['Cursor Composer: Skipped 1 unreadable or oversized record.']);
    assert.equal(readComposer(found.sessions[0]).messages[0].fragments[0].text, 'Keep this conversation');
  } finally { closeSqliteSnapshots(); db.close(); }
}));

test('SQLite rejects non-files but fingerprints databases larger than 8 GB', { skip: process.platform === 'win32' }, async () => fixture('cursor', async root => {
  const path = join(root, 'User/globalStorage/state.vscdb');
  await mkdir(path, { recursive: true });
  assert.throws(() => sqliteRevision(path), /History database is not a regular file/);
  await rm(path, { recursive: true });
  await writeFile(path, '');
  await truncate(path, 8_000_000_001);
  assert.notEqual(sqliteRevision(path), '');
}));

test('Codex titles prefer native names and fall back past injected app context', async () => fixture('codex', async root => {
  const old = process.env.CODEX_HOME; process.env.CODEX_HOME = root;
  try {
    const user = (text: string) => ({ type: 'response_item', timestamp: iso, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
    for (const id of ['fallback', 'named', 'indexed', 'context-only']) {
      await put(root, `sessions/${id}.jsonl`, lines(
        { type: 'session_meta', payload: { id, timestamp: iso, name: id === 'named' || id === 'indexed' ? 'Native title' : undefined } },
        user('<system_instruction>Conductor setup</system_instruction>'), user('<recommended_plugins>Plugin setup</recommended_plugins>'),
        ...(id === 'context-only' ? [] : [user('Fix the real problem')]),
      ));
    }
    await put(root, 'session_index.jsonl', lines({ id: 'indexed', thread_name: 'Renamed by user' }));
    const found = await codexAdapter.discover();
    const titles = Object.fromEntries(found.sessions.map(c => [c.session.nativeID, c.session.title]));
    assert.deepEqual(titles, { 'context-only': 'Codex session', fallback: 'Fix the real problem', indexed: 'Renamed by user', named: 'Native title' });
    const page = await codexAdapter.read(found.sessions.find(c => c.session.nativeID === 'fallback')!);
    assert.deepEqual(page.messages.flatMap(m => m.fragments.map(f => f.text)), ['Fix the real problem']);
    assert.equal(page.messages.filter(m => m.events?.some(e => e.nativeType === 'user-context')).length, 2);
  } finally { if (old === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = old; }
}));

test('Codex compressed archives deduplicate by native session identity', async () => fixture('codex', async root => {
  const old = process.env.CODEX_HOME; process.env.CODEX_HOME = root;
  try {
    const data = lines({ type: 'session_meta', timestamp: iso, payload: { id: 'native', cwd: '/fixture' } }, { type: 'response_item', timestamp: iso, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Archived prompt' }] } });
    await put(root, 'archived_sessions/rollout.jsonl.zst', zstdCompressSync(Buffer.from(data)));
    assert.equal((await only(codexAdapter)).messages[0].fragments[0].text, 'Archived prompt');
    await put(root, 'sessions/rollout.jsonl', data);
    assert.ok((await only(codexAdapter)).candidate.locator.path.endsWith('/sessions/rollout.jsonl'));
  } finally { if (old === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = old; }
}));

test('Antigravity metadata decoding rejects malformed protobuf fields', () => {
  assert.throws(() => protoFields(Uint8Array.from([0x12, 0xff])), /varint/);
  assert.throws(() => protoFields(Uint8Array.from([0x12, 0x20, 0x01])), /length/);
});

test('SQLite conversation families preserve content, identity, and recorded creation dates', async () => {
  const cases = [
    { id: 'goose', path: 'sessions.db', sql: 'CREATE TABLE sessions(id TEXT, created_at TEXT); CREATE TABLE messages(id INTEGER, session_id TEXT, role TEXT, content_json TEXT, created_timestamp INTEGER)', session: 'INSERT INTO sessions VALUES (?,?)', values: ['native', iso], row: 'INSERT INTO messages VALUES (1,?,?,?,?)', message: ['native', 'user', JSON.stringify([{ type: 'text', text: 'Prompt' }]), at / 1000] },
    { id: 'devin', path: 'sessions.db', sql: 'CREATE TABLE sessions(id TEXT, created_at INTEGER); CREATE TABLE message_nodes(row_id INTEGER, node_id INTEGER, session_id TEXT, chat_message TEXT, created_at INTEGER)', session: 'INSERT INTO sessions VALUES (?,?)', values: ['native', at], row: 'INSERT INTO message_nodes VALUES (1,1,?,?,?)', message: ['native', JSON.stringify({ role: 'user', content: 'Prompt' }), at] },
    { id: 'crush', path: 'crush.db', sql: 'CREATE TABLE sessions(id TEXT, created_at INTEGER, cost REAL); CREATE TABLE messages(id TEXT, session_id TEXT, role TEXT, parts TEXT, created_at INTEGER)', session: 'INSERT INTO sessions VALUES (?,?,?)', values: ['native', at / 1000, 0.25], row: 'INSERT INTO messages VALUES (?,?,?,?,?)', message: ['u', 'native', 'user', JSON.stringify([{ type: 'text', data: { text: 'Prompt' } }]), at / 1000] },
  ];
  for (const c of cases) await fixture(c.id, async (root, adapter) => {
    const db = new DatabaseSync(join(root, c.path)); db.exec(c.sql); db.prepare(c.session).run(...c.values); db.prepare(c.row).run(...c.message); db.close();
    const { candidate, messages } = await only(adapter); assert.equal(candidate.session.nativeID, 'native'); assert.equal(candidate.session.created, at); assert.equal(messages[0].fragments[0].text, 'Prompt'); assert.equal(messages[0].time, at);
    if (c.id === 'crush') { assert.equal(candidate.session.cost, 0.25); assert.equal(candidate.session.tokens, null); }
  });
});

test('Kilo and MiMo native stores read message parts; MiMo desktop attribution is explicit', async () => {
  for (const id of ['kilo-cli', 'mimo-code', 'mimo-desktop']) await fixture(id, async (root, adapter) => {
    const db = new DatabaseSync(join(root, 'native.db'));
    db.exec('CREATE TABLE session(id TEXT, version TEXT, time_created INTEGER); CREATE TABLE message(id TEXT, session_id TEXT, data TEXT, time_created INTEGER); CREATE TABLE part(id TEXT, message_id TEXT, data TEXT)');
    db.prepare('INSERT INTO session VALUES (?,?,?)').run('native', id === 'mimo-desktop' ? 'desktop-1' : '1', at);
    db.prepare('INSERT INTO session VALUES (?,?,?)').run('other', id === 'mimo-code' ? 'desktop-1' : '1', at);
    db.prepare('INSERT INTO message VALUES (?,?,?,?)').run('u', 'native', JSON.stringify({ role: 'user' }), at);
    db.prepare('INSERT INTO part VALUES (?,?,?)').run('p', 'u', JSON.stringify({ type: 'text', text: 'Prompt' })); db.close();
    const { candidate, messages } = await only(adapter); assert.equal(candidate.session.nativeID, 'native'); assert.equal(messages[0].fragments[0].text, 'Prompt');
  });
});

test('OpenClaw prefers database events and blocks stale JSONL fallback when the primary becomes unreadable', async () => fixture('openclaw', async (root, adapter) => {
  const path = join(root, 'agent/agent/openclaw-agent.sqlite'); await mkdir(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE session_windows(session_id TEXT, created_at INTEGER); CREATE TABLE transcript_events(session_id TEXT, seq INTEGER, event_json TEXT, event_zstd BLOB)');
    db.prepare('INSERT INTO session_windows VALUES (?,?)').run('native', at);
    db.prepare('INSERT INTO transcript_events VALUES (?,1,NULL,?)').run('native', zstdCompressSync(Buffer.from(JSON.stringify({ type: 'message', id: 'u', timestamp: iso, message: { role: 'user', content: 'Authoritative' } }))));
    await put(root, 'agent/sessions/native.jsonl', piRows);
    assert.equal((await only(adapter)).messages[0].fragments[0].text, 'Authoritative');
    db.exec("UPDATE transcript_events SET event_zstd=x'0102'");
    const found = await adapter.discover(); assert.equal(found.sessions.length, 0); assert.ok(found.errors?.some(error => error.includes('unsupported')));
    assert.equal((await adapter.discover()).sessions.length, 0, 'cached failures must still block fallback');
  } finally { closeSqliteSnapshots(); db.close(); }
}));

test('Zed externally tagged zstd messages and Octofriend IR retain untimed native records', async () => {
  await fixture('zed', async (root, adapter) => {
    const db = new DatabaseSync(join(root, 'threads.db'));
    db.exec('CREATE TABLE threads(id TEXT, created_at TEXT, data_type TEXT, data BLOB)');
    db.prepare('INSERT INTO threads VALUES (?,?,?,?)').run('native', iso, 'zstd', zstdCompressSync(Buffer.from(JSON.stringify({ messages: [{ User: { id: 'u', content: [{ Text: 'Prompt' }] } }, { Agent: { content: [{ Text: 'Answer' }] } }] })))); db.close();
    const { messages } = await only(adapter); assert.deepEqual(messages.map(m => m.role), ['user', 'assistant']); assert.ok(messages.every(m => m.time === 0)); assert.equal(messages[1].fragments[0].text, 'Answer');
  });
  await fixture('octofriend', async (root, adapter) => {
    const db = new DatabaseSync(join(root, 'sqlite.db'));
    db.exec('CREATE TABLE trees(id INTEGER, name TEXT); CREATE TABLE tree_nodes(id INTEGER, tree_id INTEGER, history_item_id INTEGER, created_at TEXT); CREATE TABLE history_items(id INTEGER, llm_ir_id INTEGER); CREATE TABLE llm_irs(id INTEGER, json TEXT)');
    db.exec("INSERT INTO trees VALUES (1,'Mutable title'); INSERT INTO history_items VALUES (2,3)");
    db.prepare('INSERT INTO tree_nodes VALUES (4,1,2,?)').run(iso);
    db.prepare('INSERT INTO llm_irs VALUES (3,?)').run(JSON.stringify({ version: 'octo-llm-ir/v1', ir: { role: 'user', content: [{ type: 'text', content: 'Prompt' }] } })); db.close();
    const { candidate, messages } = await only(adapter); assert.equal(candidate.session.nativeID, '1'); assert.equal(messages[0].id, '4'); assert.equal(messages[0].fragments[0].text, 'Prompt');
  });
});

test('Kiro IDE payload roles and SQLite tagged turns keep native IDs and unknown user timing', async () => {
  await fixture('kiro', async (root, adapter) => {
    await put(root, 'workspace/sess_native/session.json', JSON.stringify({ id: 'sess_native', createdAt: iso }));
    await put(root, 'workspace/sess_native/messages.jsonl', lines({ payload: { type: 'user', content: 'Prompt' } }, { payload: { type: 'assistant', content: 'Answer' }, timestamp: iso }));
    const { candidate, messages } = await only(adapter); assert.equal(candidate.session.nativeID, 'sess_native'); assert.equal(messages[0].role, 'user'); assert.equal(messages[0].time, 0);
  });
  await fixture('kiro', async (root, adapter) => {
    const db = new DatabaseSync(join(root, 'data.sqlite3')); db.exec('CREATE TABLE conversations_v2(key TEXT, conversation_id TEXT, value TEXT)');
    db.prepare('INSERT INTO conversations_v2 VALUES (?,?,?)').run('/fixture', 'native', JSON.stringify({ history: [{ user: { content: { Prompt: { prompt: 'Prompt' } } }, assistant: { Response: { content: 'Answer' } }, request_metadata: { request_start_timestamp_ms: at, stream_end_timestamp_ms: at + 1000 } }] })); db.close();
    const { candidate, messages } = await only(adapter); assert.equal(candidate.session.created, at); assert.deepEqual(messages.map(m => m.time), [0, at + 1000]);
  });
});

test('event-only formats report partial coverage without manufacturing user turns', async () => {
  const cases = [
    { id: 'muse', path: 'native/session.jsonl', value: lines({ payload_type: 'runtime.session.metadata', stream: { id: 'native' }, payload: { record: { workspace_root: '/fixture' } } }, { stream: { id: 'native' }, recorded_at: at * 1000, sequence: 2, payload: { event: { kind: 'model_completed' } } }) },
    { id: 'junie', path: 'native/events.jsonl', value: lines({ timestampMs: at, event: { agentEvent: { kind: 'LlmUsageEvent' } } }) },
    { id: 'augment', path: 'native.json', value: JSON.stringify({ sessionId: 'native', created: iso, chatHistory: [{ sequenceId: 1, completed: true, finishedAt: iso, exchange: {} }] }) },
    { id: 'opencodereview', path: 'native.jsonl', value: lines({ type: 'session_start', session_id: 'native', timestamp: iso }, { type: 'llm_response', timestamp: iso, content: 'Review' }) },
  ];
  for (const c of cases) await fixture(c.id, async (root, adapter) => {
    await put(root, c.path, c.value); const { candidate, messages } = await only(adapter);
    assert.equal(candidate.session.nativeID, 'native'); assert.equal(messages.length, 1); assert.equal(messages[0].role, 'system'); assert.equal(messages[0].time, at); assert.equal((await adapter.read(candidate)).partial, true);
  });
});

test('Fx and Antigravity metadata never become conversation messages', async () => {
  await fixture('fx', async (root, adapter) => {
    await put(root, 'native/usage-v2.json', JSON.stringify({ session_id: 'native', snapshot: {} })); await put(root, 'native/session.json', JSON.stringify({ id: 'native', created_at_ms: at }));
    const { candidate, messages } = await only(adapter); assert.equal(candidate.session.created, at); assert.equal(messages.length, 0); assert.equal(adapter.capabilities.history, false);
  });
  const varint = (n: bigint): number[] => { const b: number[] = []; while (n >= 128n) { b.push(Number(n & 127n) | 128); n >>= 7n; } return [...b, Number(n)]; };
  const timestamp = [8, ...varint(BigInt(at / 1000))];
  for (const id of ['antigravity-cli', 'antigravity-extension']) await fixture(id, async (root, adapter) => {
    const db = new DatabaseSync(join(root, 'native.db')); db.exec('CREATE TABLE trajectory_metadata_blob(id TEXT, data BLOB)'); db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?,?)').run('main', Buffer.from([18, timestamp.length, ...timestamp])); db.close();
    const { candidate, messages } = await only(adapter); assert.equal(candidate.session.nativeID, 'native'); assert.equal(candidate.session.created, at); assert.equal(messages.length, 0);
  });
});

test('MiniMax reads its native runtime store and ignores other JSONL logs', async () => fixture('minimax-code', async (root, adapter) => {
  const id = 'mvs_0f1e2d3c', folder = `2025/03/04/12-30-00-000-session_${Buffer.from(id).toString('base64url')}`;
  await put(root, `${folder}/manifest.json`, JSON.stringify({ schemaVersion: 1, sessionId: id, createdAtMs: at, updatedAtMs: at + 5000 }));
  await put(root, `${folder}/messages.jsonl`, lines(
    { message_id: 'c', turn_id: 't0', message: { role: 'compactionSummary', summary: 'Earlier work', tokensBefore: 9000, timestamp: at } },
    { message_id: 'u', turn_id: 't1', message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>context</system-reminder>\nFix the bug' }], genuineUserQueryText: 'Fix the bug', timestamp: at + 1000 } },
    { message_id: 'a', turn_id: 't1', message: { role: 'assistant', model: 'MiniMax-M3', provider: 'minimax', api: 'anthropic-messages', content: [{ type: 'thinking', thinking: 'Look' }, { type: 'text', text: 'Reading it' }, { type: 'toolCall', id: 'call1', name: 'read', arguments: { path: 'a.ts' } }],
      usage: { input: 12710, output: 24, cacheRead: 128, cacheWrite: 0, totalTokens: 12862, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: at + 2000, responseId: 'r1', stopReason: 'toolUse' } },
    { message_id: 'r', turn_id: 't1', message: { role: 'toolResult', toolCallId: 'call1', toolName: 'read', content: [{ type: 'text', text: 'file body' }], isError: false, timestamp: at / 1000 + 3 } }));
  // Runtime logs beside the transcript are not separate sessions.
  await put(root, `${folder}/ledger.jsonl`, lines({ kind: 'ledger' }));
  await put(root, 'capture.jsonl', lines({ type: 'message', sessionId: id, message: { id: 'h', role: 'assistant', content: 'Third-party capture' } }));
  const found = await adapter.discover();
  assert.deepEqual(found.warnings, []);
  const { candidate, messages } = await only(adapter);
  assert.equal(candidate.session.nativeID, id); assert.equal(candidate.session.created, at); assert.equal(candidate.session.model, 'MiniMax-M3');
  assert.equal(candidate.session.title, 'Fix the bug'); assert.match(candidate.locator.path!, /messages\.jsonl$/);
  assert.deepEqual(messages.map(m => m.role), ['system', 'user', 'assistant', 'tool']);
  assert.equal(messages[0].events![0].kind, 'compaction');
  assert.deepEqual(messages[2].tools, ['read']); assert.equal(messages[2].usage?.total, 12862);
  assert.equal(messages[3].events![0].callID, 'call1'); assert.equal(messages[3].events![0].status, 'completed');
  assert.equal(messages[3].time, at + 3000, 'second-resolution timestamps are normalized to milliseconds');
}));

test('MiniMax native sessions without a manifest use the folder identity', async () => fixture('minimax-code', async (root, adapter) => {
  await put(root, `2025/03/04/12-30-00-000-session_${Buffer.from('mvs_folder').toString('base64url')}/messages.jsonl`, lines({ message_id: 'u', message: { role: 'user', content: 'Hello', timestamp: at } }));
  const { candidate } = await only(adapter); assert.equal(candidate.session.nativeID, 'mvs_folder');
}));

test('MiniMax restores compacted history from snapshots and reads runtime labels and parents', async () => fixture('minimax-code', async (root, adapter) => {
  const dir = (id: string) => `v2/sessions/2025/03/04/12-30-00-000-session_${Buffer.from(id).toString('base64url')}`;
  const user = (id: string, content: string, t: number) => ({ message_id: id, turn_id: id, message: { role: 'user', content, timestamp: t } });
  await put(root, `${dir('mvs_parent')}/manifest.json`, JSON.stringify({ sessionId: 'mvs_parent', createdAtMs: at }));
  await put(root, `${dir('mvs_parent')}/snapshots/g10--b.jsonl`, lines(user('s', 'Summary 1', at + 2), user('m2', 'Second', at + 3)));
  await put(root, `${dir('mvs_parent')}/snapshots/g2--a.jsonl`, lines(user('m1', 'First', at + 1)));
  await put(root, `${dir('mvs_parent')}/messages.jsonl`, lines({ message_id: 'c', message: { role: 'compactionSummary', summary: 'Earlier', timestamp: at + 4 } }, user('m2', 'Second', at + 3), user('m3', 'Third', at + 5)));
  await put(root, `${dir('mvs_child')}/manifest.json`, JSON.stringify({ sessionId: 'mvs_child', createdAtMs: at }));
  await put(root, `${dir('mvs_child')}/messages.jsonl`, lines(user('k', 'Explore', at)));
  await mkdir(join(root, 'v2/sqlite'), { recursive: true });
  const db = new DatabaseSync(join(root, 'v2/sqlite/runtime-state.sqlite'));
  db.exec('CREATE TABLE local_runtime_sessions(session_id TEXT, title TEXT, workspace_dir TEXT, project_workspace_dir TEXT, is_default_workspace INTEGER, parent_session_id TEXT)');
  db.prepare('INSERT INTO local_runtime_sessions VALUES (?,?,?,?,?,?)').run('mvs_parent', 'Runtime title', '/tmp/w', '/fixture/project', 0, null);
  db.prepare('INSERT INTO local_runtime_sessions VALUES (?,?,?,?,?,?)').run('mvs_child', '', '/fixture/default', '', 1, 'mvs_parent');
  db.close();
  const found = await adapter.discover(), byID = new Map(found.sessions.map(c => [c.session.nativeID, c]));
  assert.equal(found.sessions.length, 2, JSON.stringify(found.warnings));
  const parent = byID.get('mvs_parent')!, child = byID.get('mvs_child')!;
  assert.equal(parent.session.title, 'Runtime title'); assert.equal(parent.session.directory, '/fixture/project');
  assert.equal(child.session.directory, '', 'a default workspace is not a project'); assert.equal(child.session.title, 'Explore');
  assert.equal(child.session.parentID, parent.session.id);
  const page = await adapter.read(parent);
  assert.deepEqual(page.messages.map(m => m.id), ['m1', 's', 'm2', 'c', 'm3'], 'snapshot generations are ordered numerically and messages count once');
  assert.equal(page.note, undefined, 'no snapshot was omitted');
}));

test('OmO sub-agent runs are read only from task children and runtime transcripts', async () => {
  const home = await mkdtemp(join(tmpdir(), 'sessiongraph-omo-home-')), old = { HOME: process.env.HOME, SENPI_CODING_AGENT_DIR: process.env.SENPI_CODING_AGENT_DIR };
  const pi = (id: string) => lines({ type: 'session', id, timestamp: iso, cwd: '/fixture' }, { type: 'message', id: 'u', message: { role: 'user', content: id } });
  try {
    process.env.HOME = home; delete process.env.SENPI_CODING_AGENT_DIR;
    await put(home, '.omo/agent/projects/repo-1a2b/senpi-task/children/task.jsonl', pi('child-task'));
    await put(home, '.omo/memory/agents/explorer/runtime/transcripts/run.jsonl', pi('memory-run'));
    await put(home, '.omo/agent/projects/repo-1a2b/notes.jsonl', pi('decoy-project'));
    await put(home, '.omo/memory/agents/explorer/facts.jsonl', pi('decoy-memory'));
    const found = await adapters.find(a => a.id === 'senpi')!.discover();
    assert.deepEqual(found.sessions.map(c => c.session.nativeID).sort(), ['child-task', 'memory-run']);
  } finally {
    for (const [k, v] of Object.entries(old)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    await rm(home, { recursive: true, force: true });
  }
});

test('MiniMax reads default, legacy, and profile data directories once each', async () => {
  const home = await mkdtemp(join(tmpdir(), 'sessiongraph-minimax-home-')), old = { HOME: process.env.HOME, MINIMAX_DATA_DIR: process.env.MINIMAX_DATA_DIR, MAVIS_DATA_DIR: process.env.MAVIS_DATA_DIR };
  try {
    for (const d of ['.minimax', '.minimax-work', '.mavis-old']) await mkdir(join(home, d, 'v2/sessions'), { recursive: true });
    await symlink(join(home, '.minimax'), join(home, '.mavis'));
    process.env.HOME = home; delete process.env.MINIMAX_DATA_DIR; delete process.env.MAVIS_DATA_DIR;
    assert.deepEqual(minimaxRoots().map(r => r.slice(home.length + 1)), ['.minimax/v2/sessions', '.mavis-old/v2/sessions', '.minimax-work/v2/sessions']);
    process.env.MAVIS_DATA_DIR = '/custom/store';
    assert.deepEqual(minimaxRoots(), ['/custom/store/v2/sessions']);
  } finally {
    for (const [k, v] of Object.entries(old)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    await rm(home, { recursive: true, force: true });
  }
});
