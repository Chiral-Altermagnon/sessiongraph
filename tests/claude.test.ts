import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm, utimes, truncate, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { claudeAdapter, createClaudeAdapter } from '../server/adapters/claude';
import { claudeRevision, claudeTranscript } from '../server/adapters/claude-transcripts';
import { Importer } from '../server/importer';
import { SessionGraphStore } from '../server/store';
import type { Candidate, ImportedMessage } from '../server/adapters/types';
import { createClaudeLocationScanner } from '../server/adapters/claude-locations';
import { withSourcePaths } from '../server/source-paths';

const time = Date.parse('2026-10-20T10:00:00Z');
const cwd = 'C:\\Users\\Example User\\Code\\app';
const idePrompt = '<ide_opened_file>The user opened src/main.ts in the IDE.</ide_opened_file>\nFix the app 🌌';
function conversation(id: string, count = 2, prompt = idePrompt) {
  return Array.from({ length: count }, (_, i) => ({
    sessionId: id, uuid: `${id}-${i}`, parentUuid: i ? `${id}-${i - 1}` : null,
    cwd, entrypoint: 'vscode', isSidechain: false, version: '2.1.300',
    type: i % 2 ? 'assistant' : 'user', timestamp: new Date(time + i * 60_000).toISOString(),
    message: { role: i % 2 ? 'assistant' : 'user', ...(i % 2 ? { model: 'synthetic-model' } : {}), content: i ? 'Repeated message' : prompt },
  }));
}
async function put(root: string, path: string, rows: unknown[]) {
  const file = join(root, 'projects', path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, rows.map(row => JSON.stringify(row)).join('\r\n') + '\r\n');
  return file;
}
async function fixture(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'sessiongraph-claude-')), previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = root;
  try { await run(root); }
  finally { if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous; await rm(root, { recursive: true, force: true }); }
}
async function read(candidate: Candidate) {
  const messages: ImportedMessage[] = []; let cursor: string | undefined;
  do { const page = await claudeAdapter.read(candidate, cursor); messages.push(...page.messages); cursor = page.cursor; } while (cursor);
  return messages;
}

test('Claude legacy transcripts work without a projects directory and defer to native project history', async () => fixture(async root => {
  const id = randomUUID(); await mkdir(join(root, 'transcripts'));
  await writeFile(join(root, 'transcripts', 'export.jsonl'), conversation(id).map(r => JSON.stringify(r)).join('\n'));
  assert.equal(await claudeAdapter.detect(), true);
  const found = await claudeAdapter.discover(); assert.equal(found.sessions.length, 1); assert.equal((await read(found.sessions[0])).length, 2);
  await put(root, `project/${id}.jsonl`, conversation(id, 4));
  const authoritative = await claudeAdapter.discover(); assert.equal(authoritative.sessions.length, 1); assert.equal((await read(authoritative.sessions[0])).length, 4);
}));

test('Claude imports VS Code IDE-prefixed prompts and Windows paths with recorded message times', async () => fixture(async root => {
  const id = randomUUID(), file = await put(root, `C--Users-Example-User-Code-app/${id}.jsonl`, conversation(id));
  const before = await readFile(file), store = new SessionGraphStore(':memory:');
  try {
    const importer = new Importer(store, [claudeAdapter]);
    importer.start(['claude-code']); await importer.settled();
    assert.equal(importer.status.imported, 1, JSON.stringify(importer.status));
    assert.equal(importer.status.failed, 0);
    const session = store.getSession(`claude-code:${id}`)!;
    assert.equal(session.title, 'Fix the app 🌌'); assert.equal(session.directory, cwd);
    assert.equal(session.created, time); assert.equal(session.model, 'synthetic-model');
    assert.equal(session.activity?.firstMessageAt, time); assert.equal(session.activity?.lastMessageAt, time + 60_000);
    assert.equal(store.content(session.id).messages, 2);
    assert.ok(store.content(session.id).fragments.some(f => f.text.includes('Fix the app 🌌')));
    importer.start(); await importer.settled(); assert.equal(importer.status.unchanged, 1);
    assert.deepEqual(await readFile(file), before);
  } finally { store.close(); }
}));

test('Claude reads the discovered snapshot when cwd differs and deduplicates copied native sessions', async () => fixture(async root => {
  const id = randomUUID();
  const old = await put(root, `original-folder/${id}.jsonl`, conversation(id, 2, 'Old copy'));
  const current = await put(root, `C--Moved-Workspace/${id}.jsonl`, conversation(id, 2, 'Latest copy'));
  await utimes(old, new Date(time), new Date(time)); await utimes(current, new Date(time + 1000), new Date(time + 1000));
  const discovery = await claudeAdapter.discover();
  assert.equal(discovery.sessions.length, 1);
  const candidate = discovery.sessions[0]; assert.equal(candidate.locator.path, current);
  assert.equal((await read(candidate))[0].fragments[0].text, 'Latest copy');
  assert.equal(candidate.session.parentID, undefined); assert.equal(candidate.session.forkID, undefined);
}));

test('Claude subagents preserve explicit parent metadata and unknown timestamps', async () => fixture(async root => {
  const id = randomUUID(), project = 'C--Code-app';
  await put(root, `${project}/${id}.jsonl`, conversation(id));
  const rows = conversation(id).map(row => ({ ...row, isSidechain: true, timestamp: undefined }));
  const child = await put(root, `${project}/${id}/subagents/agent-child.jsonl`, rows);
  await writeFile(child.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ parentAgentId: 'parent-agent', toolUseId: 'toolu_spawn' }));
  const discovery = await claudeAdapter.discover(); assert.equal(discovery.sessions.length, 2);
  const candidate = discovery.sessions.find(c => c.locator.agent === 'child')!;
  const messages = await read(candidate);
  assert.equal(messages.length, 2); assert.ok(messages.every(m => m.time === 0));
  assert.equal(candidate.session.parentID, `claude-code:${id}/agent/parent-agent`);
  assert.equal(candidate.session.spawnCallID, 'toolu_spawn');
  assert.ok(messages.flatMap(m => m.events || []).every(event => event.parentID === 'toolu_spawn'));
  const store = new SessionGraphStore(':memory:');
  try {
    const importer = new Importer(store, [claudeAdapter]);
    importer.start(['claude-code']); await importer.settled();
    const saved = store.getSession(candidate.session.id)!;
    importer.start(); await importer.settled();
    assert.equal(importer.status.unchanged, 2);
    assert.equal(store.getSession(candidate.session.id)?.spawnCallID, saved.spawnCallID);
    assert.equal(store.getSession(candidate.session.id)?.parentID, saved.parentID);
  } finally { store.close(); }
  const before = candidate.revision;
  await writeFile(child.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ parentAgentId: 'another-parent', toolUseId: 'toolu_spawn' }));
  assert.notEqual(await claudeRevision(child), before);
  await assert.rejects(claudeAdapter.read(candidate), /changed during import/);
}));

test('Claude copied fork rows retain inheritance, native turns, attachments and structured child provenance', async () => fixture(async root => {
  const parent = randomUUID(), id = randomUUID(), rows = conversation(id, 5, 'Copied prompt');
  const saved = rows.map((row, index) => ({ ...row, turnPromptId: index < 2 ? 'parent-turn' : 'own-turn',
    ...(index < 2 ? { forkedFrom: { sessionId: parent, messageUuid: `parent-${index}` } } : {}),
    ...(index === 4 ? { toolUseResult: { agentId: 'child' } } : {}) }));
  saved[2].message.content = [{ type: 'text', text: 'Continue with this diagram' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } }] as any;
  saved[3].message.content = [{ type: 'tool_use', id: 'spawn', name: 'Agent', input: { prompt: 'Inspect' } }] as any;
  saved[4].message.content = [{ type: 'tool_result', tool_use_id: 'spawn', content: 'Done' }] as any;
  await put(root, `project/${id}.jsonl`, saved);
  const store = new SessionGraphStore(':memory:');
  try {
    const importer = new Importer(store, [claudeAdapter]);
    importer.start(['claude-code']); await importer.settled();
    assert.deepEqual(importer.status.errors, []);
    assert.equal(store.getSession(`claude-code:${id}`)?.forkID, `claude-code:${parent}`);
    const facts = store.db.prepare('SELECT inherited, native_turn_id FROM message_facts ORDER BY ordinal').all();
    assert.deepEqual(facts.map(row => row.inherited), [1, 1, 0, 0, 0]);
    assert.deepEqual(facts.map(row => row.native_turn_id), ['parent-turn', 'parent-turn', 'own-turn', 'own-turn', 'own-turn']);
    assert.equal(store.db.prepare('SELECT child_session_id FROM tool_calls').get()?.child_session_id, `claude-code:${id}/agent/child`);
    assert.equal(store.db.prepare('SELECT bytes FROM attachments').get()?.bytes, 3);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM blobs').get()?.n, 0);
    importer.start(); await importer.settled();
    assert.equal(importer.status.unchanged, 1);
    assert.equal(store.getSession(`claude-code:${id}`)?.forkID, `claude-code:${parent}`, 'unchanged discovery keeps provenance learned while reading');
    await put(root, `project/${id}.jsonl`, saved.map(({ forkedFrom: _, ...row }) => row));
    importer.start(); await importer.settled();
    assert.equal(importer.status.imported, 1);
    assert.equal(store.getSession(`claude-code:${id}`)?.forkID, undefined, 'changed source history can clear the fork');
  } finally { store.close(); }
}));

test('Claude paginates repeated native messages and retains successful edits across page boundaries', async () => fixture(async root => {
  const id = randomUUID(), rows = conversation(id, 245, 'Many messages');
  rows[119].message.content = [{ type: 'tool_use', id: 'edit-call', name: 'Edit', input: { file_path: 'C:\\Code\\app\\main.ts' } }] as any;
  rows[120].message.content = [{ type: 'tool_result', tool_use_id: 'edit-call', content: 'Updated' }] as any;
  const file = await put(root, `C--Code-app/${id}.jsonl`, rows);
  const candidate = (await claudeAdapter.discover()).sessions[0];
  const messages = await read(candidate);
  assert.equal(messages.length, 245); assert.deepEqual(messages.map(m => m.id), rows.map(row => row.uuid));
  assert.deepEqual(messages[120].files.map(f => f.path), ['C:\\Code\\app\\main.ts']);
  assert.equal(messages.at(-1)?.time, time + 244 * 60_000);
  await assert.rejects(claudeAdapter.read(candidate, '-1'), /Invalid history cursor/);
  await writeFile(file, (await readFile(file, 'utf8')) + JSON.stringify({ type: 'summary', summary: 'Changed' }) + '\n');
  await assert.rejects(claudeAdapter.read(candidate, '120'), /changed during import/);
}));

test('Claude pairs delayed parallel edits across pages, isolates sessions, and keeps failed requests out of file evidence', async () => fixture(async root => {
  const id = randomUUID(), otherID = randomUUID(), rows = conversation(id, 245);
  rows[117].message.content = [
    { type: 'tool_use', id: 'edit', name: 'Edit', input: { file_path: '/fixture/changed.ts' } },
    { type: 'tool_use', id: 'failed', name: 'Write', input: { file_path: '/fixture/failed.ts' } },
    { type: 'tool_use', id: 'unanswered', name: 'Edit', input: { file_path: '/fixture/pending.ts' } },
    { type: 'tool_use', id: 'read', name: 'Read', input: { file_path: '/fixture/read.ts' } },
  ] as any;
  rows[240].message.content = [
    { type: 'tool_result', tool_use_id: 'edit', content: 'Changed' },
    { type: 'tool_result', tool_use_id: 'failed', content: 'Failed', is_error: true },
    { type: 'tool_result', tool_use_id: 'read', content: 'Read' },
  ] as any;
  const other = conversation(otherID, 2);
  other[0].message.content = [{ type: 'tool_result', tool_use_id: 'edit', content: 'Unrelated result' }] as any;
  await put(root, `project/${id}.jsonl`, rows); await put(root, `project/${otherID}.jsonl`, other);
  const candidates = (await claudeAdapter.discover()).sessions;
  const candidate = candidates.find(c => c.session.nativeID === id)!;
  const first = await claudeAdapter.read(candidate);
  assert.equal(first.cursor, '120');
  assert.deepEqual((await read(candidates.find(c => c.session.nativeID === otherID)!)).flatMap(m => m.files), []);
  const second = await claudeAdapter.read(candidate, first.cursor), third = await claudeAdapter.read(candidate, second.cursor);
  assert.deepEqual(third.messages.flatMap(m => m.files), [{ path: '/fixture/changed.ts', source: 'edit tool', steps: 1 }]);
  assert.deepEqual((await claudeAdapter.read(candidate, second.cursor)).messages, third.messages, 'page retries retain the same evidence');
  const store = new SessionGraphStore(':memory:');
  try {
    const importer = new Importer(store, [claudeAdapter]);
    importer.start(['claude-code']); await importer.settled();
    assert.deepEqual(importer.status.errors, []);
    assert.deepEqual(store.detail(candidate.session.id).files.map(file => file.path), ['/fixture/changed.ts']);
    assert.deepEqual(store.db.prepare('SELECT path FROM file_changes WHERE session_id=?').all(candidate.session.id).map(row => row.path), ['/fixture/changed.ts']);
  } finally { store.close(); }
}));

test('Claude skips non-session files and sidechains, discloses malformed records, and bounds snapshots', async () => fixture(async root => {
  const id = randomUUID(), sideID = randomUUID(), wrongID = randomUUID();
  const file = await put(root, `C--Code-app/${id}.jsonl`, conversation(id));
  await writeFile(file, (await readFile(file, 'utf8')) + '{broken\r\n');
  await put(root, `C--Code-app/${sideID}.jsonl`, conversation(sideID).map(row => ({ ...row, isSidechain: true })));
  await put(root, `C--Code-app/${wrongID}.jsonl`, [{ type: 'file-history-snapshot', sessionId: wrongID }]);
  await put(root, `C--Code-app/${id}.orphaned-123-backup.jsonl`, conversation(id));
  const discovery = await claudeAdapter.discover(); assert.equal(discovery.sessions.length, 1);
  assert.equal((await claudeAdapter.read(discovery.sessions[0])).partial, true);
  const oversized = await put(root, `C--Code-app/${randomUUID()}.jsonl`, []);
  await truncate(oversized, 512_000_001);
  await assert.rejects(claudeTranscript(oversized, await claudeRevision(oversized)), /512 MB import safety limit/);
  if (process.platform !== 'win32') {
    const link = join(root, 'projects', 'C--Code-app', `${randomUUID()}.jsonl`);
    await symlink(file, link); await assert.rejects(claudeRevision(link), /regular file/);
  }
}));

test('Claude imports computer-wide histories read-only, deduplicates copies, and disables cross-account native resume', async () => fixture(async root => {
  const alice = join(root, 'Users', 'alice', '.claude'), bob = join(root, 'Users', 'bob', '.claude');
  const archive = join(root, 'Volumes', 'Archive', 'custom-claude-home');
  const id = randomUUID(), other = randomUUID(), archived = randomUUID();
  const old = await put(alice, `app/${id}.jsonl`, conversation(id, 2, 'Older Alice copy'));
  const current = await put(bob, `app/${id}.jsonl`, conversation(id, 4, 'Latest Bob copy'));
  await put(alice, `app/${other}.jsonl`, conversation(other, 2, 'Current account'));
  await put(archive, `app/${archived}.jsonl`, conversation(archived, 2, 'Custom archive'));
  await put(bob, `app/${id}/subagents/agent-child.jsonl`, conversation(id).map(row => ({ ...row, isSidechain: true })));
  await utimes(old, new Date(time), new Date(time)); await utimes(current, new Date(time + 1_000), new Date(time + 1_000));
  const before = await readFile(current);
  const scan = createClaudeLocationScanner({ roots: async () => [root], preferredHome: () => alice, now: () => 0 });
  const adapter = createClaudeAdapter(scan, () => alice), store = new SessionGraphStore(':memory:');
  try {
    const importer = new Importer(store, [adapter]);
    importer.start(['claude-code']); await importer.settled();
    assert.equal(importer.status.failed, 0, JSON.stringify(importer.status));
    assert.equal(importer.status.imported, 4);
    assert.equal(store.getSession(`claude-code:${id}`)?.title, 'Latest Bob copy');
    assert.equal(store.getSession(`claude-code:${id}`)?.nativeResume, false);
    assert.equal(store.content(`claude-code:${id}`).messages, 4);
    assert.equal(store.getSession(`claude-code:${other}`)?.nativeResume, true);
    assert.equal(store.getSession(`claude-code:${archived}`)?.nativeResume, false);
    assert.equal(store.getSession(`claude-code:${id}/agent/child`)?.parentID, `claude-code:${id}`);
    assert.deepEqual(await readFile(current), before);
    await rm(join(bob, 'projects'), { recursive: true });
    await rm(join(alice, 'projects'), { recursive: true });
    importer.start(); await importer.settled();
    assert.equal(store.content(`claude-code:${id}`).messages, 4, 'missing homes must retain saved history');
  } finally { store.close(); }
}));

test('Claude chooses the active account on equal copy times and isolates concurrent library overrides', async () => fixture(async root => {
  const alice = join(root, 'alice'), bob = join(root, 'bob'), id = randomUUID();
  const a = await put(alice, `app/${id}.jsonl`, conversation(id, 2, 'Alice title'));
  const b = await put(bob, `app/${id}.jsonl`, conversation(id, 2, 'Bob title'));
  await utimes(a, new Date(time), new Date(time)); await utimes(b, new Date(time), new Date(time));
  const adapter = createClaudeAdapter(async () => ({ homes: [bob, alice], warnings: [], pending: false }), () => alice);
  assert.equal((await adapter.discover()).sessions[0].session.title, 'Alice title');
  // Saved paths beat CLAUDE_CONFIG_DIR and never invoke computer-wide discovery.
  const first = withSourcePaths(claudeAdapter, () => ({ 'claude-code': alice }));
  const second = withSourcePaths(claudeAdapter, () => ({ 'claude-code': bob }));
  const [left, right] = await Promise.all([first.discover(), second.discover()]);
  assert.equal(left.sessions.length, 1); assert.equal(right.sessions.length, 1);
  assert.equal(left.sessions[0].session.title, 'Alice title'); assert.equal(right.sessions[0].session.title, 'Bob title');
  assert.equal(left.sessions[0].session.nativeResume, false); assert.equal(right.sessions[0].session.nativeResume, false);
}));
