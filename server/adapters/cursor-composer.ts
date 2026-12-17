import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { blankSession, digest, identity, project } from './common';
import { cursorMessage, cursorTime } from './cursor-message';
import { object, text } from './local-files';
import { hasTable, sqliteRevision, withSqliteSnapshot } from './sqlite-snapshot';
import type { Candidate, ImportedMessage } from './types';
import { iterate } from '../sqlite';
import { HISTORY_RECORD_BYTES, HISTORY_SNAPSHOT_BYTES } from '../history-limits';
import { tokenCount } from '../usage';
import { todoInput } from '../todos';

const MAX_VALUE = HISTORY_RECORD_BYTES, MAX_BUBBLE = HISTORY_RECORD_BYTES;
function decode(value: unknown) {
  return object(JSON.parse(typeof value === 'string' ? value : value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : '{}'));
}
function directory(raw: any): string {
  const value = text(raw.workspaceIdentifier?.uri?.path) || text(raw.workspaceIdentifier?.uri) || text(raw.cwd);
  try { return value.startsWith('file:') ? fileURLToPath(value) : isAbsolute(value) ? value : ''; } catch { return ''; }
}

// Composer metadata is hundreds of MB of JSON in a large store. Rescan only
// when the store's own file fingerprint changes, never on an unchanged sync.
const discovered = new Map<string, { snapshot: string; result: { sessions: Candidate[]; warnings: string[] } }>();
export function discoverComposers(path: string, workspace = '') {
  const snapshot = sqliteRevision(path), key = `${path}\0${workspace}`, cached = discovered.get(key);
  if (cached?.snapshot === snapshot) return structuredClone(cached.result);
  const result = scanComposers(path, workspace, snapshot);
  discovered.set(key, { snapshot, result: structuredClone(result) });
  return result;
}

function scanComposers(path: string, workspace: string, snapshot: string) {
  return withSqliteSnapshot(path, db => {
    const sessions: Candidate[] = [], warnings: string[] = [];
    for (const table of ['cursorDiskKV', 'ItemTable']) {
      if (!hasTable(db, table)) continue;
      let failed = 0;
      // Cursor also keeps NULL-valued internal markers in this key range.
      const rows = iterate(db, `SELECT key, CASE WHEN length(value)<=? THEN value END AS value FROM ${table} WHERE key LIKE 'composerData:%' AND value IS NOT NULL ORDER BY key`, MAX_VALUE);
      for (const row of rows) {
        try {
          if (row.value == null) throw new Error('Oversized Composer.');
          const data = decode(row.value), nativeID = text(data.composerId);
          if (!nativeID || row.key !== `composerData:${nativeID}`) throw new Error('Composer identity mismatch.');
          const headers = Array.isArray(data.fullConversationHeadersOnly) ? data.fullConversationHeadersOnly : Array.isArray(data.conversation) ? data.conversation : [];
          if (!headers.length) continue; // Empty drafts do not establish a conversation.
          const session = blankSession('cursor', nativeID, directory(data) || workspace);
          session.created = cursorTime(data.createdAt);
          if (!session.created) continue; // Never put an entire legacy database at its current file time.
          session.updated = cursorTime(data.lastUpdatedAt) || session.created;
          session.title = text(data.name).slice(0, 300) || 'Cursor Composer session';
          session.agent = 'Cursor Composer'; session.model = text(data.modelConfig?.modelName) || 'Unknown model';
          session.archived = data.isArchived === true;
          // Only explicit subagent membership establishes child relationships.
          const children = Array.isArray(data.subagentComposerIds) ? data.subagentComposerIds.filter((id: unknown) => typeof id === 'string') : [];
          const todos = todoInput(JSON.stringify({ todos: data.todos }))?.items;
          const diff = { additions: tokenCount(data.totalLinesAdded), deletions: tokenCount(data.totalLinesRemoved), files: null };
          if (Object.values(diff).some(value => value !== null)) session.diff = diff;
          sessions.push({ session, todos, revision: digest([5, snapshot, table, nativeID]), locator: { path, kind: 'composer', table, snapshot, nativeID, children: JSON.stringify(children) } });
        } catch { failed++; }
      }
      if (failed) warnings.push(`Cursor Composer: Skipped ${failed} unreadable or oversized ${failed === 1 ? 'record' : 'records'}.`);
    }
    const parents = new Map<string, Set<string>>();
    for (const c of sessions) for (const id of JSON.parse(c.locator.children)) {
      const found = parents.get(id) || new Set<string>(); found.add(c.session.nativeID!); parents.set(id, found);
    }
    for (const c of sessions) {
      const found = parents.get(c.session.nativeID!);
      if (found?.size === 1 && !found.has(c.session.nativeID!)) {
        c.session.parentID = identity('cursor', [...found][0]);
        c.session.origin = 'automated';
      }
      c.session.projectID = project('cursor', c.session.directory).id;
      c.revision = digest([c.revision, c.session.directory, c.session.parentID]);
    }
    return { sessions, warnings };
  }, snapshot);
}

export function readComposer(candidate: Candidate) {
  const { path, table, nativeID, snapshot } = candidate.locator;
  if (!['cursorDiskKV', 'ItemTable'].includes(table)) throw new Error('Unsupported Composer table.');
  return withSqliteSnapshot(path, db => {
    const get = (key: string, limit: number) => {
      const row = db.prepare(`SELECT CASE WHEN length(CAST(value AS BLOB))<=? THEN value END AS value,
        length(CAST(value AS BLOB)) AS bytes FROM ${table} WHERE key=?`).get(limit, key);
      if (Number(row?.bytes) > limit) throw new Error('Composer record exceeds the 64 MB source-record safety limit.');
      return row;
    };
    const row = get(`composerData:${nativeID}`, MAX_VALUE);
    if (!row) throw new Error('Composer history is unavailable.');
    const data = decode(row.value), messages: ImportedMessage[] = [];
    const records = Array.isArray(data.fullConversationHeadersOnly) ? data.fullConversationHeadersOnly : data.conversation;
    if (!Array.isArray(records)) throw new Error('Unsupported Composer history.');
    let bytes = 0, skipped = false;
    for (const [index, header] of records.entries()) {
      const id = text(header?.bubbleId);
      const stored = id ? get(`bubbleId:${nativeID}:${id}`, MAX_BUBBLE) : undefined;
      if (stored) bytes += Number(stored.bytes);
      if (bytes > HISTORY_SNAPSHOT_BYTES) throw new Error('Composer conversation exceeds the 512 MB snapshot safety limit.');
      try {
        const raw = stored ? { ...header, ...decode(stored.value) } : { ...header, ...object(data.conversationMap?.[id]) };
        if (![1, 2].includes(raw.type) || typeof raw.text !== 'string') { skipped = true; continue; }
        const content: unknown[] = [{ type: 'text', text: raw.text }];
        if (typeof raw.thinking?.text === 'string') content.push({ type: 'thinking', thinking: raw.thinking.text });
        // Older Composer versions used a monotonic clientStartTime but
        // recorded the request send time on the wall clock.
        const timestamp = cursorTime(raw.createdAt) || cursorTime(raw.timestamp) ||
          cursorTime(raw.timingInfo?.clientStartTime) || cursorTime(raw.timingInfo?.clientRpcSendTime);
        const message = cursorMessage({ ...raw, id: id || `bubble:${index}`, role: raw.type === 1 ? 'user' : 'assistant', timestamp, content }, `bubble:${index}`);
        if (!message) { skipped = true; continue; }
        // Composer also stores tool and thinking bubbles with an empty text field.
        const activity = raw.type === 2 && (raw.toolFormerData || message.tools.length ||
          message.events?.some(e => e.kind === 'reasoning' && e.text));
        if (!activity && !message.fragments.some(f => f.kind === 'You' || f.kind === 'Assistant')) message.partial = true;
        messages.push(message);
      } catch { skipped = true; }
    }
    if (!messages.length) throw new Error('Composer has no readable messages.');
    const partial = skipped || messages.some(m => m.partial);
    const note = skipped ? 'Some Composer messages were skipped.' : partial ? 'Some Composer content could not be read.' : 'Composer conversation text only.';
    return { messages, partial, note };
  }, snapshot);
}
