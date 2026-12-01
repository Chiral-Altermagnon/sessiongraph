/** Opt-in live-source audit. Writes only a new private scratch library.
 * Run: pnpm exec tsx scripts/audit-history.ts opencode,t3-code,cursor,claude-code,codex,hermes
 * Source reads use the ordinary read-only adapters/private SQLite snapshots.
 * Logs contain aggregate sizes/counts only, never prompts or tool output.
 */
import { mkdtemp, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { statfsSync } from 'node:fs';
import { SessionGraphStore } from '../server/store';
import { Importer } from '../server/importer';
import { adapters } from '../server/adapters';
import { closeSqliteSnapshots } from '../server/adapters/sqlite-snapshot';

const ids = (process.argv[2] || 'opencode,t3-code,cursor,claude-code,codex,hermes').split(',');
if (ids.some(id => !adapters.some(adapter => adapter.id === id))) throw new Error('Unknown source.');
const directory = await mkdtemp(join(tmpdir(), 'sessiongraph-history-audit-'));
const path = join(directory, 'sessiongraph.sqlite'), store = new SessionGraphStore(path);
const report: Record<string, unknown>[] = [];
let pages = 0, checked = 0, peakRSS = process.memoryUsage().rss;
const reserve = 8 * 1024 ** 3;
const checkSpace = (required = 0) => {
  const fs = statfsSync(directory);
  if (fs.bavail * fs.bsize < reserve + required) throw new Error('Audit stopped to preserve 8 GB of free disk space. Scratch history is retained; the normal library is unchanged.');
};
const stage = store.stageHistory.bind(store);
store.stageHistory = (messages, offset, replaceDuplicates) => {
  checkSpace();
  const result = stage(messages, offset, replaceDuplicates);
  const get = store.db.prepare('SELECT data FROM staged_messages WHERE id=?');
  const variants = store.db.prepare('SELECT data FROM staged_variants WHERE message_id=?');
  // Check the payloads themselves, not just counts or a successful import status.
  for (const message of messages) {
    if (!message.id) continue;
    const saved = JSON.parse(String(get.get(message.id)!.data));
    const matches = (saved: typeof message) => JSON.stringify(saved.fragments) === JSON.stringify(message.fragments) &&
      JSON.stringify(saved.events) === JSON.stringify(message.events);
    if (!matches(saved) && !variants.all(message.id).some(row => matches(JSON.parse(String(row.data))))) {
      throw new Error('Staged text/event payload differs from adapter output.');
    }
    checked++;
  }
  pages++; peakRSS = Math.max(peakRSS, process.memoryUsage().rss);
  if (pages % 500 === 0) console.log(JSON.stringify({ progress: { pages, checked, peakRSS } }));
  return result;
};
const finish = store.finishHistory.bind(store);
store.finishHistory = (...args) => {
  const bytes = Number(store.db.prepare(`SELECT coalesce(sum(length(CAST(data AS BLOB))),0) AS bytes FROM (
    SELECT data FROM staged_messages UNION ALL SELECT data FROM staged_variants)`).get()!.bytes);
  checkSpace(bytes * 2);
  return finish(...args);
};
try {
  console.log(JSON.stringify({ scratchDirectory: directory, sources: ids }));
  for (const id of ids) {
    const started = Date.now(), importer = new Importer(store, adapters);
    importer.sync([id]); await importer.settled();
    const transientErrors = [...importer.status.errors];
    let attempts = 1;
    if (importer.status.failed && transientErrors.some(error => /changed.*(?:import|copy|read)/i.test(error))) {
      // Retry an active source once with a new stable snapshot; never loop on it.
      importer.sync([id]); await importer.settled(); attempts++;
    }
    const counts = store.db.prepare(`SELECT count(*) AS messages, sum(length(data)) AS messageCharacters,
      max(length(data)) AS largestMessage FROM messages WHERE session_id IN (SELECT id FROM sessions WHERE source=?)`).get(id);
    const events = store.db.prepare(`SELECT count(*) AS events, sum(length(data)) AS eventCharacters,
      max(length(data)) AS largestEvent FROM timeline_items WHERE session_id IN (SELECT id FROM sessions WHERE source=?)`).get(id);
    const variants = store.db.prepare(`SELECT count(*) AS variants FROM message_variants
      WHERE session_id IN (SELECT id FROM sessions WHERE source=?)`).get(id);
    peakRSS = Math.max(peakRSS, process.resourceUsage().maxRSS * 1024);
    const entry = { ...importer.status, source: id, attempts, priorTransientErrors: attempts > 1 ? transientErrors : [],
      elapsedMs: Date.now() - started, ...counts, ...events, ...variants };
    report.push(entry);
    console.log(JSON.stringify(entry));
    await writeFile(join(directory, 'report.json'), JSON.stringify({ report, pages, checked, peakRSS }, null, 2), { mode: 0o600 });
  }
  const integrity = store.db.prepare('PRAGMA quick_check').all();
  const foreignKeys = store.db.prepare('PRAGMA foreign_key_check').all();
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const bytes = (await stat(path)).size;
  const result = { directory, report, pages, checked, peakRSS, databaseBytes: bytes, integrity, foreignKeys };
  await writeFile(join(directory, 'report.json'), JSON.stringify(result, null, 2), { mode: 0o600 });
  console.log(JSON.stringify({ complete: true, ...result }));
  if (report.some(row => Number(row.failed) > 0) || foreignKeys.length || integrity.some(row => row.quick_check !== 'ok')) process.exitCode = 1;
} finally { store.close(); closeSqliteSnapshots(); }
