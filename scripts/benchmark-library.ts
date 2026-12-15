import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import type { Session } from '@sessiongraph/core/types';
import { makeGraph } from '@sessiongraph/core/layout';
import { SessionGraphStore } from '../server/store';
import { LibraryService } from '../server/library-service';
import { addText, blankMessage, blankSession } from '../server/adapters/common';
import { messageEvent } from '../server/events';
import { anthropicUsage } from '../server/usage';
import type { Candidate, ImportedMessage } from '../server/adapters/types';

/**
 * Storage-layer benchmark over an invented library; never reads a real session library.
 * Common measurements use store/service APIs shared by earlier schema versions.
 * v12 measurements run only when its full-text tables exist.
 * PERF_MIGRATE_FROM upgrades a library written by that
 * baseline run and PERF_COMPARE checks every migrated session against its dump.
 */
const count = Number(process.env.PERF_SESSIONS || 5000), runs = Number(process.env.PERF_RUNS || 7);
const output = resolve(process.argv[2] || 'tmp/performance/library.json');
const path = resolve(process.env.PERF_LIBRARY || 'tmp/performance/library-bench.sqlite');
const sources = ['opencode', 'opencode', 'opencode', 'cursor', 'cursor', 'codex', 'claude-code', 't3-code'];
let seed = 42;
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const start = Date.UTC(2025, 6, 1), end = Date.UTC(2026, 10, 30);

function fixture(): { candidates: Candidate[]; histories: ImportedMessage[][] } {
  const candidates: Candidate[] = [], histories: ImportedMessage[][] = [], bySource = new Map<string, Session[]>();
  for (let i = 0; i < count; i++) {
    const source = sources[i % sources.length], project = Math.floor(random() * 40);
    const created = start + Math.floor(random() * (end - start)) + (i % 3 ? 0 : 0.25);
    const session: Session = { ...blankSession(source, `native-${i}`, `/synthetic/project-${project}`),
      title: `Synthetic session ${i} about topic ${project}`, created, updated: created + 3_600_000,
      model: ['claude-opus', 'gpt-codex', 'gemini-pro'][i % 3], provider: ['anthropic', 'openai', 'google'][i % 3], agent: i % 4 ? 'build' : 'plan',
      archived: random() < .01 };
    const earlier = bySource.get(source) || [];
    if (earlier.length && random() < .25) session.parentID = earlier[Math.floor(random() * earlier.length)].id;
    else if (earlier.length && random() < .03) session.forkID = earlier[Math.floor(random() * earlier.length)].id;
    if (random() < .05) session.origin = 'automated';
    if (i % 9 === 0) session.outcome = 'completed';
    if (source === 't3-code') { const codex = bySource.get('codex') || []; session.linkedSessionIDs = codex.length ? [codex[codex.length - 1].id] : []; }
    earlier.push(session);
    bySource.set(source, earlier);
    const messages: ImportedMessage[] = [];
    for (let turn = 0; turn < 3; turn++) {
      const time = created + turn * 600_000;
      const user = blankMessage(`u${turn}`, time, 'user');
      addText(user, `Prompt ${turn} for synthetic session ${i}. Please refactor the module and run the tests.`, 'You');
      user.events = [messageEvent(user, user.fragments[0].text)];
      const reply = blankMessage(`a${turn}`, time + 120_000, 'assistant');
      addText(reply, `Synthetic reply ${turn}. `.repeat(20), 'Assistant');
      reply.events = [messageEvent(reply, reply.fragments[0].text)];
      if (i % 10 < 7) reply.usage = anthropicUsage({ input_tokens: 1200 + turn, output_tokens: 800, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 900 }, `r${i}-${turn}`);
      messages.push(user, reply);
    }
    candidates.push({ session, revision: `rev-${i}`, locator: { path: `/synthetic/${source}/${i}.jsonl` } });
    histories.push(messages);
  }
  return { candidates, histories };
}

const median = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
function measure(label: string, fn: () => unknown, repeat = runs) {
  fn(); // warm prepared statements and caches
  const samples: number[] = [];
  for (let i = 0; i < repeat; i++) { const t = performance.now(); fn(); samples.push(performance.now() - t); }
  const result = { medianMs: +median(samples).toFixed(2), minMs: +Math.min(...samples).toFixed(2), maxMs: +Math.max(...samples).toFixed(2) };
  console.log(`${label.padEnd(34)} median ${result.medianMs} ms`);
  return result;
}
const normalized = (store: SessionGraphStore) => !store.db.prepare('PRAGMA table_info(sessions)').all().some(column => column.name === 'metadata');

mkdirSync(dirname(output), { recursive: true });
const metrics: Record<string, unknown> = {};
let migration: Record<string, unknown> | undefined;
if (process.env.PERF_MIGRATE_FROM) {
  // Upgrade a copy of a library written by an older checkout; the original stays untouched.
  for (const suffix of ['', '-wal', '-shm']) rmSync(path + suffix, { force: true });
  copyFileSync(resolve(process.env.PERF_MIGRATE_FROM), path);
  const t = performance.now(), store = new SessionGraphStore(path), elapsed = performance.now() - t;
  const sessions = store.library([], false).sessions;
  let mismatches = 0, compared = 0;
  if (process.env.PERF_COMPARE) {
    const expected = new Map((JSON.parse(readFileSync(resolve(process.env.PERF_COMPARE), 'utf8')) as Session[]).map(s => [s.id, s]));
    // Compare what API clients receive: JSON drops keys whose value is undefined.
    for (const session of sessions) { compared++; if (!isDeepStrictEqual(JSON.parse(JSON.stringify(session)), expected.get(session.id))) mismatches++; }
    mismatches += Math.abs(expected.size - sessions.length);
  }
  migration = { openWithMigrationMs: +elapsed.toFixed(1), sessions: sessions.length, compared, mismatches, userVersion: Number(store.db.prepare('PRAGMA user_version').get()!.user_version) };
  console.log('Migration', migration);
  store.close();
} else {
  for (const suffix of ['', '-wal', '-shm']) rmSync(path + suffix, { force: true });
  const { candidates, histories } = fixture();
  const store = new SessionGraphStore(path), t = performance.now();
  let upsertMs = 0, replaceMs = 0;
  candidates.forEach((candidate, i) => {
    const a = performance.now(); store.upsert(candidate);
    const b = performance.now(); store.replace(candidate, histories[i], false);
    upsertMs += b - a; replaceMs += performance.now() - b;
  });
  metrics.seedUpsertMs = +upsertMs.toFixed(0); metrics.seedReplaceMs = +replaceMs.toFixed(0);
  // Projects as each schema's importer saves them.
  const projects = new Map(candidates.map(({ session }) => [session.projectID, { project: { id: session.projectID, name: session.directory.split('/').pop()!, directory: session.directory, worktrees: [session.directory] }, source: session.source! }]));
  if (normalized(store)) for (const { project, source } of projects.values()) (store as unknown as { saveProjects(p: unknown[], s: string): void }).saveProjects([project], source);
  else for (const { project, source } of projects.values()) store.db.prepare('INSERT INTO projects VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(project.id, source, JSON.stringify(project));
  metrics.seedMs = +(performance.now() - t).toFixed(0);
  console.log(`Seeded ${count} sessions in ${metrics.seedMs} ms (upsert ${metrics.seedUpsertMs} ms, history ${metrics.seedReplaceMs} ms)`);
  store.close();
}

let store = new SessionGraphStore(path);
const ids = store.library([], false).sessions.map(s => s.id);
const sample = Array.from({ length: 1000 }, (_, i) => ids[(i * 7919) % ids.length]);
metrics.reopen = measure('reopen library', () => { store.close(); store = new SessionGraphStore(path); });
metrics.libraryLoad = measure('library load (all sessions)', () => store.library([], false));
metrics.getSession1000 = measure('getSession x1000', () => { for (const id of sample) store.getSession(id); });
metrics.readMessages100 = measure('message pages x100', () => { for (const id of sample.slice(0, 100)) store.messages(id, { limit: 20 }); });
metrics.readEvents100 = measure('event pages x100', () => { for (const id of sample.slice(0, 100)) store.events(id); });
const discovered = ids.map(id => {
  const current = store.getSession(id)!;
  return {
    session: { ...current, activity: undefined, commits: undefined, coverage: undefined, usage: undefined },
    revision: current.revision || '',
    locator: { path: `/synthetic/${current.source}/${current.nativeID!.slice(7)}.jsonl` },
  };
});
metrics.unchangedSync = measure('unchanged sync (all sessions)', () => {
  for (const candidate of discovered) {
    if (typeof store.prepareImport === 'function') store.prepareImport(candidate);
    else {
      // Equivalent discovery steps when benchmarking earlier checkouts.
      store.getSession(candidate.session.id);
      store.revision(candidate.session.id);
      store.upsert(candidate);
    }
  }
}, 3);
let generation = 0;
metrics.changedUpsert200 = measure('changed upsert x200', () => {
  generation++;
  for (const id of sample.slice(0, 200)) { const session = store.getSession(id)!; store.upsert({ session: { ...session, title: `Renamed ${generation}` }, revision: session.revision || '', locator: { path: 'renamed' } }); }
}, 3);
metrics.serviceColdList = measure('service: cold list 2026', () => new LibraryService(store, []).listSessions({ since: Date.UTC(2026, 0, 1) }, { limit: 50 }));
const service = new LibraryService(store, []);
metrics.serviceWarmList = measure('service: warm list', () => service.listSessions());
metrics.serviceWarmStats = measure('service: warm stats by source', () => service.getStats({}, 'source'));
if (typeof service.getSessionDetails === 'function') {
  metrics.serviceColdDetails = measure('service: detail with relationships', () => new LibraryService(store, []).getSessionDetails(ids[0], ['relationships']));
}
const { sessions, projects } = store.library([], false);
metrics.graphLayout = measure('graph: default layout', () => makeGraph(sessions, projects));
const separate = sessions.map(s => ({ ...s, projectID: s.id, directory: `/d/${s.id}` }));
const lanes = separate.map(s => ({ id: s.id, name: s.id, directory: s.directory, worktrees: [s.directory] }));
metrics.graphManyLanes = measure('graph: one lane per session', () => makeGraph(separate, lanes));
const yearSQL = normalized(store)
  ? 'SELECT count(*) AS n, sum(tokens) AS tokens FROM sessions WHERE created >= ? AND created < ? AND parent_id IS NULL'
  : "SELECT count(*) AS n, sum(json_extract(metadata,'$.tokens')) AS tokens FROM sessions WHERE json_extract(metadata,'$.created') >= ? AND json_extract(metadata,'$.created') < ? AND json_extract(metadata,'$.parentID') IS NULL";
const year = store.db.prepare(yearSQL);
metrics.yearAggregateSQL = measure('SQL: 2026 root sessions + tokens', () => year.get(Date.UTC(2026, 0, 1), Date.UTC(2027, 0, 1)));
metrics.yearAggregateResult = year.get(Date.UTC(2026, 0, 1), Date.UTC(2027, 0, 1));
metrics.purgePreview = measure('purge preview (orphan projects)', () => {
  store.db.exec('BEGIN IMMEDIATE');
  try { return store.purgeSources(['codex'], true); } finally { store.db.exec('ROLLBACK'); }
}, 3);
const claimedSQL = normalized(store)
  ? "SELECT DISTINCT l.linked_session_id AS id FROM linked_sessions l JOIN sessions s ON s.id=l.session_id WHERE s.source='t3-code'"
  : "SELECT DISTINCT j.value AS id FROM sessions s, json_each(s.metadata, '$.linkedSessionIDs') j WHERE s.source='t3-code' AND json_valid(s.metadata)";
const claimed = store.db.prepare(claimedSQL);
metrics.linkedSessionsSQL = measure('SQL: sessions linked by T3 threads', () => claimed.all());
if (store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='search_sessions'").get()) {
  const { searchLibrary } = await import('../server/search-index');
  const library = store.library([], false);
  for (const query of ['refactor module', '"run the tests"', 'refactr', '"session 1234"']) metrics[`search:${query}`] = measure(`keyword: ${query}`,
    () => searchLibrary(store.db, { query, ...library, limit: 20 }));
  metrics.derived = Object.fromEntries(['message_facts', 'turns', 'usage_records', 'search_messages'].map(table => [table, Number(store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n)]));
  metrics.derivedAggregates = measure('SQL: longest turn + usage by model', () => {
    store.db.prepare('SELECT session_id, active_ms FROM turns WHERE inherited=0 ORDER BY active_ms DESC LIMIT 1').get();
    store.db.prepare("SELECT model, sum(total) FROM usage_records WHERE scope='message' AND inherited=0 GROUP BY model").all();
  });
  const { HistoryIndexer } = await import('../server/history-indexer');
  const started = performance.now(); store.rebuildDerived();
  const indexer = new HistoryIndexer(store);
  indexer.start(); await indexer.idle();
  if (indexer.error) throw new Error(indexer.error);
  metrics.backfillMs = +(performance.now() - started).toFixed(2);
}
metrics.databaseBytes = Number(store.db.prepare('PRAGMA page_count').get()!.page_count) * Number(store.db.prepare('PRAGMA page_size').get()!.page_size);
if (process.env.PERF_DUMP) writeFileSync(resolve(process.env.PERF_DUMP), JSON.stringify(store.library([], false).sessions));
store.close();

const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const dirty = execFileSync('git', ['status', '--porcelain', '--', 'server', 'packages/core'], { encoding: 'utf8' }).trim() !== '';
const result = { revision, workingTreeChanges: dirty, node: process.version, sessions: count, runs, migration, metrics };
writeFileSync(output, JSON.stringify(result, null, 2) + '\n');
console.log(`Wrote ${output}`);
