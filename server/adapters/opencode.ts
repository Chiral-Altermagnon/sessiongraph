import { lstat, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Project } from '@sessiongraph/core/types';
import { summarizeMessages, type RawMessage } from '../opencode';
import { extractContent } from '../search';
import { blankSession, digest, identity, project } from './common';
import type { Candidate, ImportedMessage, SessionAdapter } from './types';
import { opencodeEvents } from './opencode-events';
import { messageMetadata, openCodeUsage, sessionUsage, tokenCount } from '../usage';
import { recordedAttachments } from './attachments';
import { todoInput } from '../todos';
import { dataPath } from './harness-paths';
import { sourcePath } from '../source-paths';
import { columns, historyRows, optionalJSON, sqliteJSON } from './sqlite-histories';
import { hasTable, sqliteRevision, withLargeSqliteSnapshot } from './sqlite-snapshot';
import { object, text, time, type Raw } from './local-files';
import { openCodeV1Message } from './opencode-v1';
import { iterate } from '../sqlite';
import { HISTORY_RECORD_BYTES, HISTORY_SNAPSHOT_BYTES } from '../history-limits';

export function openCodeMessage(raw: RawMessage, sessionID: string): ImportedMessage {
  const content = extractContent([raw], true), detail = summarizeMessages(sessionID, [raw], null);
  const message: ImportedMessage = { id: raw.id, time: raw.time?.created || 0, role: raw.type === 'user' ? 'user' : raw.type === 'assistant' ? 'assistant' : 'system',
    fragments: content.fragments, files: detail.files, tools: detail.tools.map(tool => tool.name), snapshots: detail.snapshotSteps, partial: content.truncated };
  message.metadata = messageMetadata({ ...raw, stopReason: raw.finish });
  message.attachments = recordedAttachments(((raw as any).files || []).map((file: Raw) => ({ type: 'file', ...file })));
  if (raw.type === 'assistant') message.usage = openCodeUsage(raw.tokens, raw.cost, raw.id);
  if (detail.locations.length) message.locations = detail.locations;
  message.events = opencodeEvents(raw, message);
  return message;
}

const PAGE = 60;
const PAGE_TARGET_BYTES = 8_000_000;
const MAX_JSON = HISTORY_RECORD_BYTES;
type Schema = { version: '1' | '2'; session: string; message: string; part?: string };
const sessionFields = ['id', 'project_id', 'parent_id', 'fork_session_id', 'directory', 'title', 'time_created', 'time_updated', 'time_archived',
  'model', 'agent', 'cost', 'tokens_input', 'tokens_output', 'tokens_reasoning', 'tokens_cache_read', 'tokens_cache_write', 'idle_outcome',
  'fork_boundary', 'summary_additions', 'summary_deletions', 'summary_files'];

/** OpenCode uses XDG data paths on every OS, including macOS and Windows. */
export async function openCodeDatabases(): Promise<string[]> {
  const override = sourcePath('opencode') || process.env.SESSIONGRAPH_OPENCODE_HISTORY_DIR || process.env.OPENCODE_DB;
  const root = override || dataPath('opencode');
  try {
    const info = await lstat(root);
    if (info.isFile()) return [root];
    if (!info.isDirectory()) return [];
    const files = (await readdir(root)).filter(name => /^opencode(?:[-.][\w.-]+)?\.db$/.test(name)).sort((a, b) => a === 'opencode.db' ? -1 : b === 'opencode.db' ? 1 : a.localeCompare(b));
    const paths: string[] = [];
    for (const file of files) { const path = join(root, file); if ((await lstat(path)).isFile()) paths.push(path); }
    return paths;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}

function schemas(db: DatabaseSync): Schema[] {
  const result: Schema[] = [];
  for (const version of ['2', '1'] as const) {
    const session = version === '2' ? 'session_v2' : 'session', message = version === '2' ? 'session_message' : 'message', part = version === '2' ? 'session_part' : 'part';
    if (!hasTable(db, session)) continue;
    for (const [table, required] of [[session, ['id', 'time_created', 'time_updated']], [message, ['id', 'session_id', 'data', 'time_created', ...(version === '2' ? ['type', 'seq'] : [])]]] as const) {
      const names = columns(db, table);
      if (required.some(name => !names.has(name))) throw new Error('Unsupported OpenCode database schema.');
    }
    if (hasTable(db, part)) {
      const names = columns(db, part);
      if (['message_id', 'data', version === '2' ? 'ordinal' : 'id'].some(name => !names.has(name))) throw new Error('Unsupported OpenCode part schema.');
    } else if (version === '1') throw new Error('OpenCode V1 parts are unavailable.');
    result.push({ version, session, message, part: hasTable(db, part) ? part : undefined });
  }
  if (!result.length) throw new Error('Unsupported OpenCode database schema.');
  return result;
}

/**
 * OpenCode V2 is event-sourced: each durable session event applies its
 * projections (messages, parts, session row) and advances that session's
 * `event_sequence.seq` in one immediate transaction, including transfers and
 * the V1 migration. The sequence is therefore an exact change marker that costs
 * one small table read instead of aggregating every message and part row.
 */
function eventSequences(db: DatabaseSync): Map<string, unknown> | undefined {
  if (!hasTable(db, 'event_sequence')) return undefined;
  const names = columns(db, 'event_sequence');
  if (!names.has('aggregate_id') || !names.has('seq')) return undefined;
  const result = new Map<string, unknown>();
  for (const row of iterate(db, 'SELECT aggregate_id, seq FROM event_sequence')) result.set(text(row.aggregate_id), row.seq);
  return result;
}

/**
 * Per-session fallback marker: row counts and latest update time of the
 * session's own messages and parts, read through their session_id indexes.
 * Only sessions without an event sequence pay for it (V1 or pre-event V2).
 */
function contentRevision(db: DatabaseSync, schema: Schema) {
  const queries = [schema.message, schema.part].filter((table): table is string => Boolean(table)).flatMap(table => {
    const names = columns(db, table);
    if (!names.has('session_id')) return [];
    return [db.prepare(`SELECT COUNT(*) AS count, ${names.has('time_updated') ? 'MAX(time_updated)' : 'NULL'} AS updated FROM "${table}" WHERE session_id=?`)];
  });
  return (id: string) => queries.flatMap(query => { const row = query.get(id); return [row?.count, row?.updated]; });
}

function discoverDatabase(db: DatabaseSync, path: string, snapshot: string) {
  const sessions = new Map<string, Candidate>(), projects = new Map<string, Project>(), errors: string[] = [];
  const seen = new Set<string>();
  if (hasTable(db, 'project')) {
    for (const row of historyRows(db, 'project', ['id', 'name', 'worktree', 'sandboxes'], undefined, 'id')) {
      try {
        const p = project('opencode', text(row.worktree)), sandboxes = optionalJSON(row.sandboxes);
        p.id = identity('opencode', text(row.id)); p.name = text(row.name) || p.name;
        p.worktrees = Array.isArray(sandboxes) ? sandboxes.filter(value => typeof value === 'string') : [];
        projects.set(p.id, p);
      } catch { errors.push('OpenCode: Skipped unreadable project metadata.'); }
    }
  }
  // A migrated V2 row wins over the retained V1 row with the same native identity.
  const sequences = eventSequences(db);
  for (const schema of schemas(db)) {
    const content = contentRevision(db, schema);
    const revision = (nativeID: string) => schema.version === '2' && sequences?.has(nativeID) ? ['events', sequences.get(nativeID)] : ['content', ...content(nativeID)];
    for (const row of historyRows(db, schema.session, sessionFields, undefined, 'id')) {
      const nativeID = text(row.id), id = identity('opencode', nativeID);
      if (seen.has(id)) continue;
      seen.add(id);
      if (!nativeID || nativeID.length > 512 || !time(row.time_created)) { errors.push('OpenCode: Skipped invalid session metadata.'); continue; }
      const session = { ...blankSession('opencode', nativeID, text(row.directory)), title: text(row.title) || 'Untitled session',
        created: time(row.time_created), updated: time(row.time_updated) || time(row.time_created), archived: Boolean(row.time_archived),
        parentID: text(row.parent_id) ? identity('opencode', text(row.parent_id)) : undefined,
        forkID: text(row.fork_session_id) ? identity('opencode', text(row.fork_session_id)) : undefined };
      try {
        const model = object(optionalJSON(row.model));
        session.model = text(model.id) || 'Unknown model'; session.provider = text(model.providerID);
        session.agent = text(row.agent) || 'build'; session.outcome = text(row.idle_outcome) || undefined;
        if (schema.version === '1') {
          // V1 has no session model column. Inspect only the latest message's
          // structured metadata, without loading its parts during discovery.
          const valid = `length(CAST(data AS BLOB))<=${MAX_JSON} AND json_valid(data)`;
          const latest = db.prepare(`SELECT
            CASE WHEN ${valid} THEN substr(json_extract(data,'$.modelID'),1,256) END AS model,
            CASE WHEN ${valid} THEN substr(json_extract(data,'$.providerID'),1,256) END AS provider,
            CASE WHEN ${valid} THEN substr(json_extract(data,'$.model.modelID'),1,256) END AS user_model,
            CASE WHEN ${valid} THEN substr(json_extract(data,'$.model.providerID'),1,256) END AS user_provider,
            CASE WHEN ${valid} THEN substr(json_extract(data,'$.agent'),1,256) END AS agent
            FROM message WHERE session_id=? ORDER BY time_created DESC, id DESC LIMIT 1`).get(nativeID);
          session.model = text(latest?.model || latest?.user_model) || session.model;
          session.provider = text(latest?.provider || latest?.user_provider);
          session.agent = text(latest?.agent) || session.agent;
        }
        if (schema.version === '2') {
          session.usage = sessionUsage(openCodeUsage({ input: row.tokens_input, output: row.tokens_output, reasoning: row.tokens_reasoning,
            cache: { read: row.tokens_cache_read, write: row.tokens_cache_write } }, row.cost));
          session.tokens = session.usage?.total ?? null; session.cost = session.usage?.cost ?? null;
        }
        const diff = { additions: tokenCount(row.summary_additions), deletions: tokenCount(row.summary_deletions), files: tokenCount(row.summary_files) };
        if (Object.values(diff).some(value => value !== null)) Object.assign(session, { diff });
        const todoTable = schema.version === '2' && hasTable(db, 'todo_v2') ? 'todo_v2' : 'todo';
        const todos = hasTable(db, todoTable) && ['session_id', 'content', 'status', 'position'].every(name => columns(db, todoTable).has(name))
          ? todoInput(JSON.stringify({ todos: [...historyRows(db, todoTable, ['content', 'status', 'priority'], ['session_id', nativeID], 'position')] }))?.items : undefined;
        const boundary = object(optionalJSON(row.fork_boundary));
        let inheritedThrough: number | undefined;
        if (schema.version === '2' && row.fork_session_id && ['before', 'through'].includes(boundary.type) && text(boundary.messageID)) {
          const parent = db.prepare('SELECT seq FROM session_message WHERE session_id=? AND id=?').get(text(row.fork_session_id), boundary.messageID);
          if (typeof parent?.seq === 'number') inheritedThrough = parent.seq - (boundary.type === 'before' ? 1 : 0);
        }
        const nativeProject = identity('opencode', text(row.project_id));
        const p = projects.get(nativeProject) || project('opencode', session.directory);
        session.projectID = p.id; projects.set(p.id, p);
        sessions.set(id, { session, todos, revision: digest([9, schema.version, row, revision(nativeID), todos]),
          locator: { path, snapshot, version: schema.version, ...(inheritedThrough !== undefined ? { inheritedThrough: String(inheritedThrough), forkBoundary: JSON.stringify(boundary) } : {}) } });
      } catch { errors.push('OpenCode: Skipped unreadable session metadata.'); }
    }
  }
  return { sessions: [...sessions.values()], projects: [...projects.values()], warnings: [], errors };
}

/** Bound both individual JSON fields and aggregate payloads before parsing. */
function payloadRows(db: DatabaseSync, query: string, values: (string | number)[], budget: { bytes: number; records: number }): Raw[] {
  const result: Raw[] = [];
  for (const row of iterate(db, query, ...values)) {
    if (typeof row.data !== 'string') throw new Error('OpenCode history contains a missing or oversized JSON field (64 MB safety limit).');
    budget.bytes += Buffer.byteLength(row.data); budget.records++;
    if (budget.bytes > HISTORY_SNAPSHOT_BYTES) throw new Error('OpenCode history page exceeds the 512 MB safety limit.');
    result.push(row);
  }
  return result;
}

export const opencodeAdapter: SessionAdapter = {
  id: 'opencode', name: 'OpenCode', description: 'Local SQLite history · V1 and V2',
  capabilities: { history: true, forks: true, children: true, files: true },
  async changeMarker() { return (await openCodeDatabases()).map(sqliteRevision).join(':'); },
  async detect() { return (await openCodeDatabases()).length > 0; },
  async discover() {
    const sessions = new Map<string, Candidate>(), projects = new Map<string, ReturnType<typeof project>>(), errors: string[] = [];
    for (const path of await openCodeDatabases()) {
      try {
        const found = await withLargeSqliteSnapshot(path, (db, snapshot) => discoverDatabase(db, path, snapshot));
        for (const candidate of found.sessions) {
          const previous = sessions.get(candidate.session.id);
          if (!previous || candidate.locator.version > previous.locator.version ||
            candidate.locator.version === previous.locator.version && candidate.session.updated > previous.session.updated) sessions.set(candidate.session.id, candidate);
        }
        for (const p of found.projects) projects.set(p.id, p);
        errors.push(...found.errors);
      } catch (error) { errors.push(`OpenCode: ${error instanceof Error ? error.message : 'Could not read a history database.'}`); }
    }
    return { sessions: [...sessions.values()], projects: [...projects.values()], warnings: [], errors: [...new Set(errors)] };
  },
  async read(candidate, cursor) {
    if (cursor && (!/^[1-9]\d*$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))) throw new Error('Invalid OpenCode history cursor.');
    const offset = Number(cursor || 0);
    return withLargeSqliteSnapshot(candidate.locator.path, db => {
      const schema = schemas(db).find(value => value.version === candidate.locator.version);
      if (!schema) throw new Error('OpenCode history schema changed.');
      const data = `CASE WHEN length(CAST(data AS BLOB))<=${MAX_JSON} THEN data END AS data`;
      const messages: ImportedMessage[] = [];
      let bytes = 0, more = false;
      for (const row of iterate(db, `SELECT id, time_created, ${schema.version === '2' ? 'type, seq' : 'NULL AS type'}, ${data}
        FROM "${schema.message}" WHERE session_id=? ORDER BY ${schema.version === '2' ? 'seq DESC, id DESC' : 'time_created DESC, id DESC'} LIMIT ${PAGE + 1} OFFSET ?`,
      candidate.session.nativeID!, offset)) {
        if (messages.length >= PAGE || bytes >= PAGE_TARGET_BYTES) { more = true; break; }
        if (typeof row.data !== 'string') throw new Error('OpenCode history contains a missing or oversized JSON field (64 MB safety limit).');
        const budget = { bytes: Buffer.byteLength(row.data), records: 1 };
        const body = object(sqliteJSON(row.data));
        if (schema.version === '1' && !['user', 'assistant'].includes(body.role)) throw new Error('Unsupported OpenCode V1 message.');
        if (schema.version === '2' && !text(row.type)) throw new Error('Missing OpenCode message type.');
        const parts = schema.part ? payloadRows(db, `SELECT ${schema.version === '2' ? 'ordinal' : 'id'}, ${data} FROM "${schema.part}" WHERE message_id=? ORDER BY ${schema.version === '2' ? 'ordinal' : 'id'}`,
          [text(row.id)], budget).map(part => ({ ...object(sqliteJSON(part.data)), ...(schema.version === '1' ? { id: part.id } : {}) })) : [];
        const raw = schema.version === '1' ? openCodeV1Message(body, parts)
          : { ...body, type: row.type, content: [...parts, ...(Array.isArray(body.content) ? body.content : [])] };
        const message = openCodeMessage({ ...raw, id: text(row.id), time: { ...object(raw.time), created: time(raw.time?.created) || time(row.time_created) } } as RawMessage, candidate.session.id);
        if (candidate.locator.inheritedThrough !== undefined && typeof row.seq === 'number') message.inherited = row.seq <= Number(candidate.locator.inheritedThrough);
        if (hasTable(db, 'blob_ref') && hasTable(db, 'blob')) {
          const refs = db.prepare(`SELECT b.hash, b.mime, b.bytes,
            ${candidate.storeAttachments ? `CASE WHEN b.bytes<=${MAX_JSON} THEN b.data END` : 'NULL'} AS data
            FROM blob_ref r JOIN blob b ON b.hash=r.hash WHERE r.session_id=? AND r.message_id=? ORDER BY r.seq, b.hash`)
            .all(candidate.session.nativeID!, message.id);
          for (const ref of refs) {
            if (ref.data instanceof Uint8Array) budget.bytes += ref.data.byteLength;
            if (budget.bytes > HISTORY_SNAPSHOT_BYTES) throw new Error('OpenCode attachments exceed the 512 MB page safety limit.');
            if (candidate.storeAttachments && Number(ref.bytes) > MAX_JSON) throw new Error('OpenCode attachment exceeds the 64 MB safety limit.');
            const existing = message.attachments?.find(file => file.sha256 === ref.hash || file.data !== undefined
              && createHash('sha256').update(typeof file.data === 'string' ? Buffer.from(file.data, 'base64') : file.data).digest('hex') === ref.hash);
            const attachment = { sha256: text(ref.hash), mime: text(ref.mime), bytes: Number(ref.bytes),
              ...(ref.data instanceof Uint8Array ? { data: ref.data } : {}) };
            if (existing) Object.assign(existing, attachment); else (message.attachments ??= []).push(attachment);
          }
        }
        if (schema.version === '1' && candidate.session.model === 'Unknown model' && message.metadata?.model) {
          candidate.session.model = message.metadata?.model || candidate.session.model;
          candidate.session.provider = message.metadata?.provider || candidate.session.provider;
        }
        messages.push(message);
        bytes += budget.bytes;
      }
      return { messages, cursor: more ? String(offset + messages.length) : undefined };
    }, candidate.locator.snapshot);
  },
};
