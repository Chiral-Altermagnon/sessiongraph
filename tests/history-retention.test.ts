import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionGraphStore } from '../server/store';
import { Importer } from '../server/importer';
import { blankMessage, blankSession } from '../server/adapters/common';
import { openCodeMessage } from '../server/adapters/opencode';
import { messageEvent, normalizedEvents, eventText } from '../server/events';
import type { SessionAdapter } from '../server/adapters/types';

test('OpenCode saves full speech and tool payloads without search clipping or partial-flag contagion', () => {
  const speech = '🌌'.repeat(70_000), output = 'tool output\n'.repeat(20_000), input = 'command '.repeat(15_000);
  const raw = {
    id: 'native', type: 'assistant', time: { created: 100 },
    content: [{ type: 'text', text: speech }, { type: 'tool', id: 'call', name: 'bash',
      state: { status: 'completed', input: { command: input }, content: [{ type: 'text', text: output }], metadata: { truncated: true } } }],
  };
  const message = openCodeMessage(raw, 'opencode:full');
  assert.equal(message.fragments.find(f => f.kind === 'Assistant')!.text, speech);
  assert.equal(message.fragments.find(f => f.text === output)!.text, output);
  const events = normalizedEvents(message, 'opencode:full');
  assert.equal(events[0].text, speech); assert.equal(events[0].partial, false);
  assert.equal(JSON.parse(events[1].input!).command, input);
  assert.equal(JSON.parse(events[2].output!)[0].text, output);
  assert.equal(events[2].partial, true, 'source-native truncation remains disclosed');
});

test('saved events retain all blocks and long payloads; reads clip previews without changing history coverage', () => {
  const store = new SessionGraphStore(':memory:'), session = blankSession('test', 'full');
  const candidate = { session, revision: 'full', locator: {} }, text = 'full text '.repeat(20_000);
  try {
    store.upsert(candidate);
    const message = blankMessage('native', 100, 'assistant');
    message.fragments = [{ text, kind: 'Assistant', time: 100 }];
    message.events = Array.from({ length: 250 }, (_, i) => messageEvent(message, text, `block:${i}`));
    store.replace(candidate, [message], false);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM timeline_items').get()!.n, 250);
    const saved = JSON.parse(String(store.db.prepare('SELECT data FROM timeline_items LIMIT 1').get()!.data));
    assert.equal(saved.text, text); assert.equal(saved.partial, false);
    const page = store.events(session.id);
    assert.equal(page.partial, false); assert.equal(page.total, 250);
    assert.equal(page.selected!.text.length, 64_000); assert.equal(page.selected!.previewTruncated, true);
    assert.equal(page.selected!.partial, false);
    assert.equal(store.getSession(session.id)!.coverage!.history, 'complete');
    assert.equal(JSON.parse(String(store.db.prepare('SELECT data FROM messages').get()!.data)).fragments[0].text, text);
    assert.ok(store.messages(session.id).messages[0].fragments[0].text.length <= 64_000);
    assert.equal(eventText({ content: Array.from({ length: 250 }, () => 'x'), api_key: 'private' }).includes('private'), false);
  } finally { store.close(); }
});

test('reads keep prompts and replies when newer tool output fills the page budget', () => {
  const store = new SessionGraphStore(':memory:'), session = blankSession('test', 'tool-heavy');
  const candidate = { session, revision: 'tool-heavy', locator: {} }, output = 'tool output '.repeat(20_000);
  try {
    store.upsert(candidate);
    const prompt = blankMessage('prompt', 100, 'user'), reply = blankMessage('reply', 200, 'assistant'), tools = blankMessage('tools', 300, 'assistant');
    prompt.fragments = [{ text: 'Why do we check the session on the server?', kind: 'You', time: 100 }];
    reply.fragments = [{ text: 'To avoid an auth flicker.', kind: 'Assistant', time: 200 }, { text: 'older tool output', kind: 'Tool', time: 200 }];
    tools.fragments = [{ text: output, kind: 'Tool', time: 300 }];
    store.replace(candidate, [prompt, reply, tools], false);

    const [newest, middle, oldest] = store.messages(session.id).messages;
    assert.equal(newest.fragments[0].text.length, 64_000); assert.equal(newest.partial, true);
    assert.equal(middle.fragments[0].text, 'To avoid an auth flicker.');
    assert.equal(middle.fragments[1].text, ''); assert.equal(middle.fragments[1].truncated, true, 'tool output past the budget is disclosed');
    assert.equal(oldest.fragments[0].text, 'Why do we check the session on the server?'); assert.equal(oldest.partial, false);

    const preview = store.content(session.id);
    assert.ok(preview.fragments.some(f => f.kind === 'You' && f.text === 'Why do we check the session on the server?'));
    assert.ok(preview.fragments.some(f => f.kind === 'Assistant' && f.text === 'To avoid an auth flicker.'));
    assert.ok(preview.fragments.filter(f => f.kind === 'Tool').reduce((n, f) => n + f.text.length, 0) <= 64_000);
    assert.equal(preview.truncated, true);
  } finally { store.close(); }
});

test('paged staging retains more than 75,000 messages, stays invisible until commit, and rolls back failed refreshes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sessiongraph-retention-'));
  const path = join(directory, 'library.sqlite'), store = new SessionGraphStore(path), reader = new SessionGraphStore(path);
  const candidate = { session: blankSession('test', 'large'), revision: 'v1', locator: {} };
  let fail = false, checked = false;
  const adapter: SessionAdapter = {
    id: 'test', name: 'Test', description: '', capabilities: { history: true, forks: false, children: false, files: false },
    async detect() { return true; },
    async discover() { return { sessions: [candidate], projects: [], warnings: [] }; },
    async read(_candidate, cursor) {
      const offset = Number(cursor || 0), end = Math.min(75_001, offset + 1000);
      if (offset) {
        assert.equal(reader.db.prepare('SELECT count(*) AS n FROM messages').get()!.n, fail ? 75_001 : 0);
        checked = true;
        if (fail) throw new Error('failed after staging a page');
      }
      return {
        messages: Array.from({ length: end - offset }, (_, i) => ({ ...blankMessage(`m${offset + i}`, offset + i + 1, 'user'), events: [] })),
        cursor: end < 75_001 ? String(end) : undefined,
      };
    },
  };
  try {
    const importer = new Importer(store, [adapter]); importer.sync(['test']); await importer.settled();
    assert.equal(importer.status.failed, 0); assert.equal(importer.status.imported, 1); assert.equal(checked, true);
    assert.equal(reader.db.prepare('SELECT count(*) AS n FROM messages').get()!.n, 75_001);
    assert.equal(reader.getSession(candidate.session.id)!.coverage!.history, 'complete');
    candidate.revision = 'v2'; fail = true;
    importer.sync(['test']); await importer.settled();
    assert.equal(importer.status.failed, 1);
    assert.equal(reader.db.prepare('SELECT count(*) AS n FROM messages').get()!.n, 75_001);
    assert.equal(reader.revision(candidate.session.id), 'v1');
    // Staging is emptied rather than dropped so prepared statements survive between sessions.
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM temp.staged_messages').get()!.n, 0);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM temp.staged_variants').get()!.n, 0);
  } finally { reader.close(); store.close(); await rm(directory, { recursive: true }); }
});

test('session text and timeline bytes are not cumulative retention quotas', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sessiongraph-text-retention-'));
  const store = new SessionGraphStore(join(directory, 'library.sqlite'));
  const candidate = { session: blankSession('test', 'text'), revision: 'v1', locator: {} };
  const text = 'x'.repeat(400_000);
  const adapter: SessionAdapter = {
    id: 'test', name: 'Test', description: '', capabilities: { history: true, forks: false, children: false, files: false },
    async detect() { return true; },
    async discover() { return { sessions: [candidate], projects: [], warnings: [] }; },
    async read(_candidate, cursor) {
      const index = Number(cursor || 0), message = blankMessage(`m${index}`, index + 1, 'user');
      message.fragments = [{ kind: 'You', text, time: index + 1 }];
      message.events = [messageEvent(message, text, 'a'), messageEvent(message, text, 'b')];
      return { messages: [message], cursor: index < 64 ? String(index + 1) : undefined };
    },
  };
  try {
    const importer = new Importer(store, [adapter]); importer.sync(['test']); await importer.settled();
    assert.equal(importer.status.failed, 0); assert.equal(importer.status.imported, 1);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM messages').get()!.n, 65);
    assert.equal(store.db.prepare("SELECT sum(length(json_extract(data,'$.text'))) AS n FROM timeline_items").get()!.n, 52_000_000);
    assert.equal(store.getSession(candidate.session.id)!.coverage!.history, 'complete');
  } finally { store.close(); await rm(directory, { recursive: true }); }
});

test('conflicting native-ID payloads are retained as variants without inventing timeline turns', async () => {
  const store = new SessionGraphStore(':memory:');
  const candidate = { session: blankSession('test', 'variants'), revision: 'v1', locator: {} };
  const original = blankMessage('same-native-id', 100, 'user'), revised = blankMessage('same-native-id', 200, 'user');
  original.fragments = [{ kind: 'You', text: 'Original '.repeat(20_000), time: 100 }];
  revised.fragments = [{ kind: 'You', text: 'Revised source snapshot', time: 200 }];
  original.events = [messageEvent(original, original.fragments[0].text)];
  revised.events = [messageEvent(revised, revised.fragments[0].text)];
  const adapter: SessionAdapter = {
    id: 'test', name: 'Test', description: '', capabilities: { history: true, forks: false, children: false, files: false },
    async detect() { return true; },
    async discover() { return { sessions: [candidate], projects: [], warnings: [] }; },
    async read() { return { messages: [original, revised, original, revised] }; },
  };
  try {
    const importer = new Importer(store, [adapter]); importer.sync(['test']); await importer.settled();
    assert.equal(importer.status.failed, 0);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM messages').get()!.n, 1);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM message_variants').get()!.n, 1);
    assert.equal(store.events(candidate.session.id).total, 1);
    assert.equal(store.getSession(candidate.session.id)!.activity!.userMessages, 1);
    assert.equal(JSON.parse(String(store.db.prepare('SELECT data FROM messages').get()!.data)).fragments[0].text, original.fragments[0].text);
    assert.equal(JSON.parse(String(store.db.prepare('SELECT data FROM message_variants').get()!.data)).fragments[0].text, revised.fragments[0].text);
    store.db.exec("CREATE TRIGGER reject_variant_refresh BEFORE INSERT ON timeline_items BEGIN SELECT RAISE(ABORT,'keep variants'); END;");
    assert.throws(() => store.replace({ ...candidate, revision: 'v2' }, [revised], false));
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM message_variants').get()!.n, 1);
    assert.equal(store.revision(candidate.session.id), 'v1');
    store.db.exec('DROP TRIGGER reject_variant_refresh');
    store.purgeSources(['test'], false);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM message_variants').get()!.n, 0);
    assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { store.close(); }
});
