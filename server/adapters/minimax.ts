import { readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { json, jsonLines, object, text, time, type LocalHistory, type Raw } from './local-files';
import { message, recordEvent, seconds } from './harness-formats';
import { homePath } from './harness-paths';
import { hasTable, sqliteRevision, withSqliteSnapshot } from './sqlite-snapshot';
import type { ImportedMessage } from './types';

/**
 * MiniMax Code's runtime store (CLI and desktop):
 * `<data>/v2/sessions/YYYY/MM/DD/<time>-session_<base64url id>/`, holding
 * `manifest.json`, the active `messages.jsonl`, and `snapshots/g<generation>--<id>.jsonl`
 * copies of the active history taken before each compaction. Titles, workspaces,
 * and sub-agent parents live only in `<data>/v2/sqlite/runtime-state.sqlite`.
 */
const bases = ['.minimax', '.mavis'];
const SNAPSHOT_BUDGET = 24_000_000;

/** An explicit data directory is the only store, as it is for MiniMax Code itself. */
export function minimaxRoots() {
  const override = process.env.MINIMAX_DATA_DIR?.trim() || process.env.MAVIS_DATA_DIR?.trim();
  let dirs = override ? [override] : bases.map(b => homePath(b));
  if (!override) {
    // A selected profile appends `-<profile>`; the desktop app and each profile can write to a different store.
    try { dirs.push(...readdirSync(homePath()).filter(n => bases.some(b => n.startsWith(`${b}-`) && n.length > b.length + 1)).sort().map(n => homePath(n))); } catch { /* No readable home. */ }
  }
  // `.mavis` is often a link to `.minimax`; read each store once.
  const seen = new Set<string>();
  return dirs.map(d => join(d, 'v2', 'sessions')).filter(root => {
    let key = root; try { key = realpathSync(root); } catch { /* Missing roots are skipped by discovery. */ }
    return !seen.has(key) && Boolean(seen.add(key));
  });
}

export const minimaxNative = (path: string) => /(?:^|\/)[^/]*session_[^/]+\/messages\.jsonl$/.test(path);
const generation = (name: string) => Number(/^g(\d+)--/.exec(name)?.[1] ?? Infinity);
function snapshotFiles(path: string) {
  const dir = join(dirname(path), 'snapshots');
  try { return readdirSync(dir).filter(n => n.endsWith('.jsonl')).sort((a, b) => generation(a) - generation(b) || a.localeCompare(b)).map(n => join(dir, n)); }
  catch { return []; }
}
/** Newest compaction snapshots first, within the snapshot size budget. */
export function minimaxExtras(path: string) {
  const dir = dirname(path);
  let budget = SNAPSHOT_BUDGET; try { budget -= statSync(path).size; } catch { /* Read reports a missing transcript. */ }
  const kept: string[] = [];
  for (const file of snapshotFiles(path).reverse()) {
    let size = 0; try { size = statSync(file).size; } catch { continue; }
    if (size > budget) break;
    budget -= size; kept.unshift(file);
  }
  return [join(dir, 'manifest.json'), ...kept];
}

/** The folder name encodes the native ID as unpadded base64url after `session_`. */
export function minimaxFolderID(path: string) {
  const encoded = /session_([A-Za-z0-9_-]+)$/.exec(basename(dirname(path)))?.[1];
  if (!encoded) return '';
  const decoded = Buffer.from(encoded, 'base64url').toString('utf8');
  return /^[\x21-\x7e]{1,256}$/.test(decoded) ? decoded : encoded;
}

interface RuntimeSession { title: string; directory: string; parent: string }
let runtime: { path: string; revision: string; sessions: Map<string, RuntimeSession> } | undefined;
/** Labels and explicit parents only; a missing or unreadable database loses just these. */
function runtimeSession(path: string, nativeID: string): RuntimeSession | undefined {
  const sessions = dirname(dirname(dirname(dirname(dirname(path))))), v2 = dirname(sessions);
  if (basename(sessions) !== 'sessions' || basename(v2) !== 'v2') return;
  const db = join(v2, 'sqlite', 'runtime-state.sqlite');
  try {
    const revision = sqliteRevision(db);
    if (runtime?.path !== db || runtime.revision !== revision) {
      runtime = { path: db, revision, sessions: withSqliteSnapshot(db, d => {
        const rows = new Map<string, RuntimeSession>();
        if (!hasTable(d, 'local_runtime_sessions')) return rows;
        const columns = new Set(d.prepare('PRAGMA table_info(local_runtime_sessions)').all().map(c => String(c.name)));
        const pick = (name: string) => columns.has(name) ? name : 'NULL';
        if (!columns.has('session_id')) return rows;
        const workspace = `CASE WHEN ${pick('is_default_workspace')} = 1 THEN NULL ELSE COALESCE(NULLIF(${pick('project_workspace_dir')}, ''), ${pick('workspace_dir')}) END`;
        for (const r of d.prepare(`SELECT session_id, ${pick('title')} AS title, ${workspace} AS directory, ${pick('parent_session_id')} AS parent FROM local_runtime_sessions LIMIT 100000`).all())
          if (text(r.session_id)) rows.set(text(r.session_id), { title: text(r.title).trim(), directory: text(r.directory), parent: text(r.parent) });
        return rows;
      }, revision) };
    }
    return runtime.sessions.get(nativeID);
  } catch { return; }
}

const minimaxTime = (v: unknown) => typeof v === 'number' && v > 0 && v < 1e11 ? seconds(v) : time(v);
function record(r: Raw, i: number): ImportedMessage | undefined {
  const body = object(r.message), id = text(r.message_id) || text(body.id) || `record:${i}`, at = minimaxTime(body.timestamp ?? r.timestamp);
  if (body.role === 'compactionSummary' || body.archonCompaction) return recordEvent(r, id, 'Compaction summary', at, body.summary ?? body.content);
  // The runtime records the typed prompt separately from injected context.
  const content = body.role === 'user' && typeof body.genuineUserQueryText === 'string' ? body.genuineUserQueryText : body.content;
  return message({ ...body, id, content }, id, at);
}

export function minimaxHistory(path: string, files: Map<string, string>): LocalHistory {
  const manifestPath = join(dirname(path), 'manifest.json');
  const manifest = object(files.has(manifestPath) ? json(files.get(manifestPath)!) : undefined);
  const nativeID = text(manifest.sessionId) || minimaxFolderID(path);
  if (!nativeID) throw new Error('MiniMax session has no native identity.');
  // Compaction keeps the identity of every message it retains: each message keeps
  // the place it was first committed, oldest snapshot first, then the active history.
  const snapshots = [...files.keys()].filter(f => dirname(f) === join(dirname(path), 'snapshots'));
  const omitted = snapshotFiles(path).length > snapshots.length;
  const byID = new Map<string, ImportedMessage>(), rows: Raw[] = [];
  let partial = false;
  for (const file of [...snapshots, path]) {
    const parsed = jsonLines(files.get(file)!); partial ||= parsed.partial; rows.push(...parsed.rows);
    parsed.rows.forEach((r, i) => { const m = record(r, i); if (m && !byID.has(m.id)) byID.set(m.id, m); });
  }
  const meta = runtimeSession(path, nativeID);
  const last = [...rows].reverse().map(r => object(r.message)).find(m => m.role === 'assistant' && text(m.model));
  return { nativeID, messages: [...byID.values()], partial: partial || omitted, parent: meta?.parent || undefined,
    session: { created: minimaxTime(manifest.createdAtMs), title: meta?.title, directory: meta?.directory, model: text(last?.model) || 'Unknown model', provider: text(last?.provider) },
    note: omitted ? 'The oldest compacted history exceeds the snapshot size limit and is summarized, not imported.' : partial ? 'Some transcript records could not be imported.' : undefined };
}
