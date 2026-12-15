import test from 'node:test';
import assert from 'node:assert/strict';
import { excerpt, parseQuery } from '../src/search/engine';
import { extractContent } from '../server/search';
import { searchLibrary } from '../server/search-index';
import { SessionGraphStore } from '../server/store';
import { DERIVED_VERSION } from '../server/history-derive';
import { blankMessage, blankSession } from '../server/adapters/common';
import type { Fragment } from '../src/search/types';
import type { ImportedMessage } from '../server/adapters/types';
import type { Session } from '@sessiongraph/core/types';

const at = Date.parse('2026-09-15');
const projects = [{ id: 'p', name: 'Payments', directory: '/work/app', worktrees: [] }];
const session = (id: string, title: string, extra: Partial<Session> = {}): Session => ({ ...blankSession('test', id, '/work/app'), title, projectID: 'p', model: 'claude', created: at, updated: at, ...extra });
const message = (id: string, fragments: Fragment[]): ImportedMessage => ({ ...blankMessage(id, at, 'user'), fragments });
/** A real library: every session imported, derived and indexed exactly as the importer does. */
function library(entries: [Session, Fragment[]?][]) {
  const store = new SessionGraphStore(':memory:');
  for (const [s, fragments] of entries) {
    const candidate = { session: s, revision: 'r1', locator: {} };
    store.upsert(candidate); store.replace(candidate, fragments ? [message(`${s.nativeID}-m`, fragments)] : [], false);
  }
  const search = (query: string, scope?: string[], semantic?: Parameters<typeof searchLibrary>[1]['semantic']) => {
    const sessions = store.allSessions().filter((s) => !scope || scope.includes(s.id));
    return searchLibrary(store.db, { query, sessions, projects, limit: 80, semantic });
  };
  return { store, search, ids: (query: string, scope?: string[]) => search(query, scope).hits.map((hit) => hit.id) };
}
const id = (native: string) => `test:${native}`;

test('search ranks exact titles above transcript hits, handles typos, accents, and conjunctive terms', () => {
  const { store, search, ids } = library([[session('title', 'GitLab pipeline optimization')],
    [session('body', 'Investigating deployment'), [{ kind: 'You', time: 1, text: 'GitLab pipeline optimization failed during deployment.' }]],
    [session('accent', 'Corregir depósito duplicado')], [session('unrelated', 'GitLab settings')]]);
  try {
    assert.equal(ids('gitlab pipeline')[0], id('title'));
    assert.equal(ids('gitlab pipelne')[0], id('title'), 'one typo still matches');
    assert.deepEqual(ids('deposito duplicado'), [id('accent')]);
    assert.equal(ids('gitlab pipeline').includes(id('unrelated')), false);
    const body = search('deployment in:messages').hits[0];
    assert.equal(body.source, 'Message'); assert.match(body.excerpt, /deployment/);
    assert.deepEqual(ids('optimizat'), [id('title'), id('body')], 'words match by prefix');
  } finally { store.close(); }
});

test('title context recovers a typo despite unrelated prefix hits and respects literal scopes', t => {
  const { store, ids } = library([
    [session('target', 'Planet orbit simulator')],
    [session('noise', 'Other'), [{ kind: 'You', time: at, text: 'Plenty of orbital plane reports for the simulator. Planter orbit simulator.' }]],
    [session('unrelated', 'Planet catalog')],
  ]);
  t.after(() => store.close());
  assert.equal(ids('plante orbit simulator')[0], id('target'), 'adjacent swap beats unrelated prefix');
  assert.deepEqual(ids('"plante" orbit simulator'), []);
  assert.deepEqual(ids('plante orbit simulator in:messages'), [id('noise')]);
  assert.deepEqual(ids('plante orbit simulator', [id('noise')]), [id('noise')]);
  assert.deepEqual(ids('plante orbit simulator in:title'), [id('target')]);
});

test('strong intent outranks scattered sentence terms, while a compact passage and exact title win', t => {
  const query = 'why is my package missing after delivery';
  const text = (value: string): Fragment => ({ kind: 'You', text: value, time: at });
  const { store, search } = library([
    [session('scattered', 'Long journal'), [text(query.split(' ').join(' unrelated '.repeat(25)))]],
    [session('intent', 'Lost parcel'), [text('Courier marked the box delivered but it never arrived.')]],
    [session('compact', 'Question'), [text(query)]],
    [session('title', query)],
  ]);
  t.after(() => store.close());
  const order = (score: number) => search(query, undefined, [{ id: id('intent'), score, excerpt: 'Courier' }]).hits.map(h => h.id);
  assert.deepEqual(order(0.44), ['title', 'compact', 'intent', 'scattered'].map(id));
  assert.deepEqual(order(0.28), ['title', 'compact', 'scattered', 'intent'].map(id));
});

test('every saved message is searchable, not a sample of each session', () => {
  const long = Array.from({ length: 400 }, (_, i) => message(`m${i}`, [{ kind: i % 2 ? 'Assistant' : 'You', time: 1, text: `${'filler text '.repeat(80)} marker${i}` }]));
  const store = new SessionGraphStore(':memory:'), s = session('long', 'Long session'), candidate = { session: s, revision: 'r1', locator: {} };
  try {
    store.upsert(candidate); store.replace(candidate, long, false);
    const hit = searchLibrary(store.db, { query: 'marker399', sessions: store.allSessions(), projects, limit: 10 }).hits[0];
    assert.equal(hit?.id, s.id); assert.match(hit.excerpt, /marker399/);
  } finally { store.close(); }
});

test('Unicode queries and FTS use the same normalization while saved text and excerpts retain original spelling', () => {
  const fragments: Fragment[] = [
    { kind: 'You', time: at, text: '안녕하세요 세계' },
    { kind: 'Assistant', time: at, text: 'ガイド を読む' },
    { kind: 'File', time: at, text: '資料/Ｆｉｌｅ.ts' },
    { kind: 'Tool', time: at, text: 'résumé ﬁnish' },
  ];
  const { store, search } = library([[session('unicode', 'Example'), fragments]]);
  try {
    const queries = ['안녕하세요 in:messages', '안녕 in:messages', '"안녕하세요 세계" in:messages',
      'ガイド in:messages', '"ガイド を読む" in:messages', 'file in:files', 'resume finish in:tools'];
    const check = () => {
      for (const query of queries) assert.deepEqual(search(query).hits.map(hit => hit.id), [id('unicode')], query);
      assert.equal(search('ガイド in:messages').hits[0].excerpt, 'ガイド を読む');
      assert.equal(search('file in:files').hits[0].excerpt, '資料/Ｆｉｌｅ.ts');
    };
    check();
    const saved = store.db.prepare('SELECT data FROM messages').get()!.data;
    // Emulate the preceding derived version, which put original spelling directly into FTS.
    const rowid = store.db.prepare('SELECT rowid FROM messages').get()!.rowid;
    store.db.exec('DELETE FROM search_sessions; DELETE FROM search_messages;');
    store.db.prepare('INSERT INTO search_sessions (rowid, prompts) VALUES (?,?)').run(rowid, fragments[0].text);
    store.db.prepare('INSERT INTO search_messages (rowid, text) VALUES (?,?)').run(rowid, fragments[0].text);
    store.db.prepare('UPDATE timeline_coverage SET derived_version=?').run(DERIVED_VERSION - 1);
    assert.equal(store.deriveStale(), 1);
    check();
    assert.equal(store.db.prepare('SELECT data FROM messages').get()!.data, saved, 'backfill only changes the index and derived facts');
  } finally { store.close(); }
});

test('field filters, quotes, ancestry, dates and view scope do not leak other results', () => {
  const { store, search, ids } = library([[session('root', 'Payment webhook retry'), [{ kind: 'File', time: 1, text: 'src/billing/invoice-handler.ts' }]],
    [session('fork', 'Webhook payment retry', { forkID: id('root'), parentID: id('root') })], [session('child', 'Payment webhook audit', { parentID: id('root') })]]);
  try {
    assert.deepEqual(ids('is:fork'), [id('fork')]);
    assert.deepEqual(ids('is:child'), [id('child')]);
    assert.deepEqual(ids('"payment webhook" in:title').sort(), [id('child'), id('root')]);
    assert.equal(search('"payment web" in:title').total, 0, 'quoted words do not prefix-match');
    assert.deepEqual(ids('in:files invoice-handler'), [id('root')]);
    assert.equal(search('in:files invoice-handler').hits[0].source, 'File');
    assert.equal(search('invoice in:title').total, 0);
    assert.equal(search('project:other').total, 0);
    assert.equal(search('after:2026-10-01').total, 0);
    assert.deepEqual(ids('payment', [id('child')]), [id('child')]);
    assert.ok(parseQuery('in:unknown').error);
    assert.ok(parseQuery('after:nope').error);
    assert.ok(parseQuery('after:2026-02-30').error);
    assert.equal(parseQuery('after:2024-02-29').error, undefined);
  } finally { store.close(); }
});

test('terms can span messages and metadata, but quoted phrases cannot span messages or fields', () => {
  const store = new SessionGraphStore(':memory:'), s = session('split', 'Satellite'),
    candidate = { session: s, revision: 'r1', locator: {} };
  try {
    store.upsert(candidate);
    store.replace(candidate, [
      message('first', [{ kind: 'You', time: 1, text: 'violet' }]),
      message('second', [{ kind: 'Assistant', time: 2, text: 'comet trajectory' }, { kind: 'File', time: 2, text: 'observatory.ts' }]),
    ], false);
    const search = (query: string) => searchLibrary(store.db, { query, sessions: store.allSessions(), projects, limit: 10 });
    assert.equal(search('violet comet').total, 1);
    assert.equal(search('satellite comet').total, 1);
    assert.equal(search('"violet comet"').total, 0);
    assert.equal(search('"trajectory observatory"').total, 0);
    assert.equal(search('"comet trajectory" in:messages').hits[0]?.source, 'Message');
    assert.equal(search('comet in:files').total, 0);
    const hits = () => search('violet comet').hits.map(({ score, ...hit }) => hit);
    const before = hits();
    store.rebuildDerived(); store.deriveStale();
    assert.deepEqual(hits(), before, 'backfill keeps the same matches and snippets');
    for (const table of ['search_sessions', 'search_messages'])
      assert.equal(store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n, 2, 'backfill keeps one index row per message');
    store.db.prepare('DELETE FROM sessions WHERE id=?').run(s.id);
    for (const table of ['search_sessions', 'search_messages'])
      assert.equal(store.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${table} MATCH 'comet'`).get()!.n, 0);
  } finally { store.close(); }
});

test('source filters include T3 threads explicitly bound to that provider', () => {
  const { store, ids } = library([[{ ...session('app', 'T3 task'), source: 't3-code', id: 't3-code:app', nativeID: 'app', linkedSessionIDs: ['codex:native'] }]]);
  try {
    assert.deepEqual(ids('source:codex'), ['t3-code:app']);
    assert.deepEqual(ids('source:claude'), []);
  } finally { store.close(); }
});

test('re-imports replace indexed text and deleted sessions leave the index', () => {
  const a = session('a', 'First'), b = session('b', 'Second');
  const { store, search } = library([[a, [{ kind: 'You', time: 1, text: 'orion unique passage' }]], [b, [{ kind: 'You', time: 1, text: 'nebula retained passage' }]]]);
  try {
    store.replace({ session: { ...a, updated: at + 1 }, revision: 'r2', locator: {} }, [message('a-new', [{ kind: 'You', time: 1, text: 'replacement text' }])], false);
    assert.equal(search('orion').total, 0);
    assert.equal(search('replacement').total, 1);
    assert.equal(search('nebula').total, 1);
    store.db.prepare('DELETE FROM sessions WHERE id=?').run(b.id);
    assert.equal(search('nebula').total, 0);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM search_messages WHERE search_messages MATCH 'nebula'").get()!.n, 0, 'triggers remove message rows');
  } finally { store.close(); }
});

test('matches find their session by message rowid range, and by message rows when ranges interleave', () => {
  const a = session('a', 'First'),
    b = session('b', 'Second');
  const { store, ids } = library([
    [a, [{ kind: 'You', time: 1, text: 'orion passage' }]],
    [b, [{ kind: 'You', time: 1, text: 'nebula passage' }]],
  ]);
  try {
    assert.deepEqual([ids('orion'), ids('nebula')], [[a.id], [b.id]]);
    assert.deepEqual(ids('orion', [b.id]), [], 'matches outside the accepted sessions are skipped');
    // A message of A after B's messages: A's range now spans B's, so ranges can't attribute it.
    const { rowid } = store.db
      .prepare(
        "INSERT INTO messages (session_id,id,ordinal,data,time,is_user) VALUES (?, 'late', 9, '{}', NULL, 1) RETURNING rowid"
      )
      .get(a.id)!;
    store.db
      .prepare("INSERT INTO search_sessions (rowid, prompts, replies, tools, files) VALUES (?, 'comet', '', '', '')")
      .run(rowid);
    assert.deepEqual([ids('comet'), ids('orion'), ids('nebula')], [[a.id], [a.id], [b.id]]);
    assert.deepEqual(ids('nebula passage'), [b.id], 'proximity matches also use exact owners');
  } finally {
    store.close();
  }
});

test('each result shows its own newest matching passage, with contiguous or interleaved message ranges', () => {
  const store = new SessionGraphStore(':memory:');
  const add = (native: string, texts: string[]) => {
    const candidate = { session: session(native, `Session ${native}`), revision: 'r1', locator: {} };
    store.upsert(candidate);
    store.replace(candidate, texts.map((text, i) => message(`${native}-${i}`, [{ kind: 'You', time: 1, text }])), false);
  };
  const excerpts = (query: string) =>
    Object.fromEntries(searchLibrary(store.db, { query, sessions: store.allSessions(), projects, limit: 10 }).hits.map(hit => [hit.id, hit.excerpt]));
  try {
    add('a', ['lantern older note', 'lantern newer note in a', 'unrelated']);
    add('b', ['lantern lens for b', 'harbor lantern pair in b']);
    add('c', ['harbor only in c']);
    const expected = { [id('a')]: 'lantern newer note in a', [id('b')]: 'harbor lantern pair in b' };
    assert.deepEqual(excerpts('lantern'), expected);
    assert.deepEqual(excerpts('lantern harbor'), { [id('b')]: 'harbor lantern pair in b' }, 'a message with every term is preferred');
    // A late message of A after B's and C's: ranges overlap, so passages are found per session.
    const { rowid } = store.db
      .prepare(`INSERT INTO messages (session_id,id,ordinal,data,time,is_user) VALUES (?, 'late', 9, ?, NULL, 1) RETURNING rowid`)
      .get(id('a'), JSON.stringify(message('late', [{ kind: 'You', time: 1, text: 'lantern latest in a' }])))!;
    store.db.prepare('INSERT INTO search_messages (rowid, text) VALUES (?, ?)').run(rowid, 'lantern latest in a');
    store.db.prepare("INSERT INTO search_sessions (rowid, prompts, replies, tools, files) VALUES (?, 'lantern latest in a', '', '', '')").run(rowid);
    assert.deepEqual(excerpts('lantern'), { ...expected, [id('a')]: 'lantern latest in a' });
  } finally { store.close(); }
});

test('metadata changes apply without re-indexing saved text', () => {
  const original = session('kept', 'Original title');
  const { store, search } = library([[original, [{ kind: 'You', time: 1, text: 'nebula retained passage' }]]]);
  try {
    assert.equal(search('is:archived').total, 0);
    store.upsert({ session: { ...original, archived: true, title: 'Updated title' }, revision: 'r1', locator: {} });
    assert.equal(search('is:archived nebula').total, 1);
    assert.equal(search('original in:title').total, 0);
    assert.equal(search('updated in:title').total, 1);
    const renamed = searchLibrary(store.db, { query: 'project:accounting nebula', sessions: store.allSessions(), projects: [{ ...projects[0], name: 'Accounting' }], limit: 10 });
    assert.equal(renamed.total, 1);
    const sessions = store.allSessions();
    const metadata = (name: string) => searchLibrary(store.db, { query: 'accounting nebula', sessions, projects: [{ ...projects[0], name }], limit: 10 });
    assert.equal(metadata('Payments').total, 0);
    assert.equal(metadata('Accounting').total, 1, 'project changes invalidate cached metadata words');
  } finally { store.close(); }
});

test('rank fusion keeps exact titles first and labels meaning-only hits', () => {
  const { store, search } = library([[session('exact', 'Saved card billing')], [session('meaning', 'Monthly domiciliation')], [session('child', 'Other', { parentID: id('exact') })]]);
  try {
    const semantic = [{ id: id('meaning'), score: 0.62, excerpt: 'cobrar con tarjeta' }, { id: id('child'), score: 0.5, excerpt: 'x' }, { id: id('exact'), score: 0.2, excerpt: '' }, { id: 'missing', score: 0.9, excerpt: '' }];
    assert.deepEqual(search('saved card billing', undefined, semantic).hits.map((hit) => [hit.id, hit.source]), [[id('exact'), 'Title'], [id('meaning'), 'Similar meaning'], [id('child'), 'Similar meaning']]);
    assert.deepEqual(search('saved card billing is:root', undefined, semantic).hits.map((hit) => hit.id), [id('exact'), id('meaning')]);
  } finally { store.close(); }
});

test('conversation outranks tool output and injected context, and excerpts show the strongest evidence', () => {
  const store = new SessionGraphStore(':memory:');
  const add = (native: string, messages: ImportedMessage[]) => {
    const candidate = { session: session(native, `Session ${native}`), revision: 'r1', locator: {} };
    store.upsert(candidate); store.replace(candidate, messages, false);
  };
  const as = (role: ImportedMessage['role'], native: string, fragments: Fragment[]): ImportedMessage => ({ ...blankMessage(native, at, role), fragments });
  const search = (query: string, semantic?: Parameters<typeof searchLibrary>[1]['semantic']) =>
    searchLibrary(store.db, { query, sessions: store.allSessions(), projects, limit: 10, semantic }).hits.map(hit => [hit.id, hit.source, hit.excerpt]);
  try {
    // Short tool and injected texts score higher in BM25 than the longer prompt.
    add('tool', [as('assistant', 't', [{ kind: 'Tool', time: at, text: 'Error: illegal arguments' }])]);
    add('injected', [as('system', 's', [{ kind: 'Assistant', time: at, text: 'Avoid illegal mixes' }])]);
    // A harness can wrap injected context in tags inside a user message; the typed text stays a prompt.
    add('reminder', [as('user', 'r', [{ kind: 'You', time: at, text: '<system-reminder>Avoid illegal collations</system-reminder>\nplease rename the login button' }])]);
    add('prompt', [
      as('user', 'p', [{ kind: 'You', time: at, text: `why does the import report an illegal state after ${'retrying '.repeat(30)}` }]),
      as('assistant', 'later', [{ kind: 'Tool', time: at, text: 'illegal' }]),
    ]);
    add('meaning', [as('user', 'm', [{ kind: 'You', time: at, text: 'is this allowed by law' }])]);
    const prompt = `why does the import report an illegal state after ${'retrying '.repeat(30)}`.trim();
    // Results in a lowest tier are ordered by BM25 among themselves.
    const order = (hits: ReturnType<typeof search>, top: number) =>
      [...hits.slice(0, top), ...hits.slice(top).sort((a, b) => String(a[0]).localeCompare(String(b[0])))].map(([hit, source]) => [hit, source]);
    assert.deepEqual(order(search('illegal'), 1), [[id('prompt'), 'Message'], [id('injected'), 'System'], [id('reminder'), 'System'], [id('tool'), 'Tool']]);
    assert.deepEqual(search('login button'), [[id('reminder'), 'Message', 'please rename the login button']], 'the typed part of a prompt is its passage');
    assert.equal(search('illegal')[0][2], excerpt(prompt, ['illegal']), 'a prompt passage is shown before newer tool output');
    assert.deepEqual(search('illegal in:messages').map(([hit]) => hit), [id('prompt')], 'injected context is not part of the conversation');
    assert.deepEqual(search('illegal in:tools').map(([hit]) => hit).sort(), [id('injected'), id('prompt'), id('reminder'), id('tool')]);
    const semantic = [{ id: id('meaning'), score: 0.4, excerpt: 'is this allowed by law' }];
    assert.deepEqual(order(search('illegal', semantic), 2),
      [[id('prompt'), 'Message'], [id('meaning'), 'Similar meaning'], [id('injected'), 'System'], [id('reminder'), 'System'], [id('tool'), 'Tool']],
      'a meaning match ranks above words found only in tool output or injected context');
  } finally { store.close(); }
});

test('multi-word searches reject scattered tool evidence and rank the evidence for the whole query', () => {
  const store = new SessionGraphStore(':memory:');
  const add = (native: string, title: string, fragments: Fragment[][], role: ImportedMessage['role'] = 'assistant') => {
    const candidate = { session: session(native, title), revision: 'r1', locator: {} };
    store.upsert(candidate);
    store.replace(candidate, fragments.map((parts, i) => ({ ...blankMessage(`${native}-${i}`, at + i, role), fragments: parts })), false);
  };
  const tool = (text: string): Fragment => ({ kind: 'Tool', time: at, text });
  const reply = (text: string): Fragment => ({ kind: 'Assistant', time: at, text });
  const file = (text: string): Fragment => ({ kind: 'File', time: at, text });
  const search = (query: string, options: Partial<Parameters<typeof searchLibrary>[1]> = {}) =>
    searchLibrary(store.db, { query, sessions: store.allSessions(), projects, limit: 80, ...options });
  try {
    add('title', 'Illegal activity review', []);
    add('conversation', 'Account review', [[reply('Check whether this counts as illegal activity.')], [reply('More activity today.')]]);
    add('file', 'Detector', [[file('src/illegal-activity.ts')]]);
    add('partial-title', 'Activity report', [[reply('We should discuss illegal activity.')]]);
    add('scattered', 'Runtime monitoring', [[tool('cat: illegal option')], [tool('Scaling activity initiated')]]);
    add('mixed-file', 'Lint migration', [[file('src/activity.ts')], [tool('cat: illegal option')]]);
    add('mixed-title', 'Activity feed', [[tool('cat: illegal option')]]);
    add('mixed-column', 'Deployment', [[reply('Scaling activity initiated'), tool('cat: illegal option')]]);
    add('distant', 'Long log', [[tool(`illegal option ${'padding '.repeat(40)}scaling activity`)]]);
    add('nearby-tool', 'Account check', [[tool('Investigate illegal account activity')], [tool('More activity today')]]);
    add('nearby-system', 'Policy', [[reply('Review illegal account activity')]], 'system');
    const result = search('illegal activity'), ids = result.hits.map(hit => hit.id);
    assert.deepEqual(new Set(ids), new Set(['title', 'conversation', 'file', 'partial-title', 'nearby-tool', 'nearby-system'].map(id)));
    assert.equal(ids[0], id('title'));
    assert.ok(ids.indexOf(id('file')) < ids.indexOf(id('partial-title')), 'a partial title does not outrank complete path evidence');
    assert.equal(result.hits.find(hit => hit.id === id('partial-title'))?.source, 'Message');
    assert.equal(result.hits.find(hit => hit.id === id('conversation'))?.excerpt, 'Check whether this counts as illegal activity.');
    assert.equal(result.hits.find(hit => hit.id === id('nearby-tool'))?.excerpt, 'Investigate illegal account activity');
    assert.equal(result.hits.find(hit => hit.id === id('nearby-system'))?.source, 'System');
    assert.equal(result.total, ids.length);
    assert.deepEqual(search('illegal activity', { offset: 2, limit: 2 }).hits.map(hit => hit.id), ids.slice(2, 4));
    assert.ok(search('activity illegal').hits.some(hit => hit.id === id('nearby-tool')), 'nearby terms may be in either order');
    assert.ok(search('illegal activ').hits.some(hit => hit.id === id('nearby-tool')), 'nearby matching preserves prefixes');
    assert.ok(search('illegal activity in:tools').hits.some(hit => hit.id === id('scattered')), 'explicit field searches still span messages');
    assert.ok(search('illegal activity in:tools').hits.some(hit => hit.id === id('distant')));
    assert.ok(search('illegal').hits.some(hit => hit.id === id('scattered')), 'single-word tool searches remain available');
    assert.equal(search('"illegal activity"').hits.some(hit => hit.id === id('nearby-tool')), false, 'quotes still require adjacency');
    const semantic = [{ id: id('nearby-tool'), score: 0.6, excerpt: 'Review potentially unlawful transactions' },
      { id: id('scattered'), score: 0.5, excerpt: 'Investigate suspicious transactions' }];
    const hybrid = search('illegal activity', { semantic });
    for (const hit of semantic)
      assert.equal(hybrid.hits.find(value => value.id === hit.id)?.source, 'Similar meaning', 'semantic evidence supplies its own label and passage');
    assert.equal(hybrid.hits.find(hit => hit.id === id('nearby-tool'))?.excerpt, semantic[0].excerpt);
  } finally { store.close(); }
});

test('nearby conversation evidence outranks words scattered across messages', () => {
  const store = new SessionGraphStore(':memory:');
  const add = (native: string, texts: string[]) => {
    const candidate = { session: session(native, 'Review'), revision: 'r1', locator: {} };
    store.upsert(candidate);
    store.replace(candidate, texts.map((text, i) => message(`${native}-${i}`, [{ kind: 'You', time: at, text }])), false);
  };
  try {
    add('scattered', ['illegal', 'activity']);
    add('nearby', [`${'background context '.repeat(80)}Could this be illegal activity?`]);
    const result = searchLibrary(store.db, { query: 'illegal activity', sessions: store.allSessions(), projects, limit: 10 });
    assert.deepEqual(result.hits.map(hit => hit.id), [id('nearby'), id('scattered')]);
  } finally { store.close(); }
});

test('excerpts show the compact matching passage instead of an earlier isolated word', () => {
  const text = `activity log ${'background '.repeat(100)}Investigate illegal account activity before continuing.`;
  const result = excerpt(text, ['illegal', 'activity']);
  assert.match(result, /Investigate illegal account activity/);
  assert.doesNotMatch(result, /activity log/);
  const unicode = `${'가 '.repeat(150)}Review re\u0301sume\u0301 activity now.`;
  assert.match(excerpt(unicode, ['resume', 'activity']), /Review re\u0301sume\u0301 activity/);
  const boundary = excerpt(`proactivity ${'background '.repeat(20)}Activity is the match.`, ['activity']);
  assert.match(boundary, /Activity is the match/);
  assert.doesNotMatch(boundary, /proactivity/);
});

test('content extraction includes conversation, files and tools with bounded output', () => {
  const result = extractContent([
    { type: 'user', time: { created: 1 }, text: 'Investigate payments', files: [{ name: 'invoice.csv' }] },
    { type: 'assistant', time: { created: 2 }, snapshot: { files: ['src/invoice.ts'] }, content: [{ type: 'text', text: 'Found the retry issue' }, { type: 'tool', name: 'read', state: { input: { filePath: 'src/retry.ts', secret: 'do-not-index' }, content: [{ type: 'text', text: 'webhook handler' }] } }] },
    { type: 'shell', time: { created: 3 }, output: 'x'.repeat(100_000) },
  ]);
  assert.ok(result.fragments.some((f) => f.kind === 'You' && f.text.includes('payments')));
  assert.ok(result.fragments.some((f) => f.kind === 'File' && f.text === 'src/retry.ts'));
  assert.ok(result.fragments.some((f) => f.kind === 'Tool' && f.text === 'webhook handler'));
  assert.ok(!result.fragments.some((f) => f.text.includes('do-not-index')));
  assert.ok(result.fragments.reduce((n, f) => n + f.text.length, 0) <= 64_000);
  assert.equal(result.truncated, true);
});

test('content extraction discloses omitted nested and long-array tool data', () => {
  const tool = (input: unknown) => [{ type: 'assistant', content: [{ type: 'tool', name: 'inspect', state: { input } }] }];
  const deep = extractContent(tool({ a: { b: { c: { d: { e: { f: 'omitted' } } } } } }));
  assert.equal(deep.truncated, true);
  const array = extractContent(tool(Array.from({ length: 101 }, (_, i) => `entry ${i}`)));
  assert.equal(array.truncated, true);
  assert.ok(!array.fragments.some((f) => f.text === 'entry 100'));
  assert.equal(extractContent(tool({ path: 'src/app.ts', query: 'hello' })).truncated, false);
});

test('an exact word in an eliminated session suppresses typo expansion inside the intersection', () => {
  const { store, ids } = library([
    [session('keep', 'Onlycandidate'), [{ kind: 'You', time: at, text: 'planets' }]],
    [session('other', 'Other'), [{ kind: 'You', time: at, text: 'planetz' }]],
  ]);
  try {
    assert.deepEqual(ids('onlycandidate planetz'), []);
    assert.deepEqual(ids('onlycandidate planetz', [id('keep')]), [id('keep')]);
  } finally {
    store.close();
  }
});
