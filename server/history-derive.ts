import type { DatabaseSync } from 'node:sqlite';
import type { Session, TodoItem } from '@sessiongraph/core/types';
import type { TimelineItem } from '@sessiongraph/core/timeline';
import type { RecordedUsage } from '@sessiongraph/core/usage';
import type { ImportedMessage } from './adapters/types';
import { normalizedEvents } from './events';
import { eventWriter } from './event-store';
import { isUserMessage, messageTime } from './activity';
import { injectedBlocks, withoutInjected } from './injected-text';
import { digest } from './adapters/common';
import { mergeUsage } from './usage';
import { statement } from './session-rows';
import { applyTodos, isTodoTool, todoInput, todoStatus } from './todos';
import { normalize } from '../src/search/engine';

/**
 * Bump when anything derived from saved messages changes. Stale sessions are
 * re-derived from saved history in the background; sources are never re-read.
 */
export const DERIVED_VERSION = 4;
/** A turn's active run ends at the first idle gap longer than this. */
export const TURN_IDLE_MS = 30 * 60_000;
/** Tool output indexed per fragment for keyword search. Prompts, replies and paths are indexed in full. */
export const SEARCH_TOOL_CHARACTERS = 4_000;

/**
 * Facts derived from saved messages, replaced atomically with history. Narrow
 * tables keep aggregates off the large `messages.data` payload pages.
 */
export const DERIVED_TABLES = `
  CREATE TABLE IF NOT EXISTS message_facts (
    session_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    time REAL,
    role TEXT NOT NULL,
    kind TEXT NOT NULL,
    error TEXT,
    prompt INTEGER NOT NULL CHECK (prompt IN (0, 1)),
    turn INTEGER,
    inherited INTEGER CHECK (inherited IN (0, 1)),
    native_turn_id TEXT,
    model TEXT,
    provider TEXT,
    agent TEXT,
    stop_reason TEXT,
    duration_ms REAL,
    first_token_ms REAL,
    cwd TEXT,
    partial INTEGER NOT NULL CHECK (partial IN (0, 1)),
    event_only INTEGER NOT NULL CHECK (event_only IN (0, 1)),
    PRIMARY KEY (session_id, message_id),
    FOREIGN KEY (session_id, message_id) REFERENCES messages(session_id, id) ON DELETE CASCADE
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS usage_records (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    message_id TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('message', 'session')),
    time REAL,
    turn INTEGER,
    inherited INTEGER CHECK (inherited IN (0, 1)),
    model TEXT,
    provider TEXT,
    total INTEGER,
    input INTEGER,
    output INTEGER,
    cache_read INTEGER,
    cache_write INTEGER,
    reasoning INTEGER,
    tool INTEGER,
    input_includes_cache INTEGER CHECK (input_includes_cache IN (0, 1)),
    output_includes_reasoning INTEGER CHECK (output_includes_reasoning IN (0, 1)),
    cost REAL,
    cost_estimated INTEGER CHECK (cost_estimated IN (0, 1)),
    PRIMARY KEY (session_id, key)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS tool_calls (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    call_id TEXT,
    name TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed', 'unknown')),
    message_id TEXT NOT NULL,
    turn INTEGER,
    inherited INTEGER CHECK (inherited IN (0, 1)),
    started_at REAL,
    ended_at REAL,
    exit_code INTEGER,
    cwd TEXT,
    call_event_id TEXT,
    result_event_id TEXT,
    input_chars INTEGER,
    output_chars INTEGER,
    child_session_id TEXT,
    PRIMARY KEY (session_id, id)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS file_changes (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    event_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    turn INTEGER,
    inherited INTEGER CHECK (inherited IN (0, 1)),
    path TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('snapshot', 'edit tool', 'file change')),
    steps INTEGER NOT NULL,
    time REAL,
    PRIMARY KEY (session_id, event_id)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS turns (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    prompt_message_id TEXT NOT NULL,
    native_id TEXT,
    inherited INTEGER CHECK (inherited IN (0, 1)),
    started_at REAL,
    ended_at REAL,
    last_event_at REAL,
    active_ms REAL,
    messages INTEGER NOT NULL,
    assistant_messages INTEGER NOT NULL,
    events INTEGER NOT NULL,
    untimed_events INTEGER NOT NULL,
    tool_calls INTEGER NOT NULL,
    tool_failures INTEGER NOT NULL,
    file_changes INTEGER NOT NULL,
    errors INTEGER NOT NULL,
    compactions INTEGER NOT NULL,
    reasoning INTEGER NOT NULL,
    tokens INTEGER,
    cost REAL,
    usage_records INTEGER NOT NULL,
    missing_usage_messages INTEGER NOT NULL,
    PRIMARY KEY (session_id, ordinal)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS todos (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    source TEXT NOT NULL CHECK (source IN ('native', 'tool')),
    position INTEGER NOT NULL,
    content TEXT NOT NULL,
    status TEXT NOT NULL,
    priority TEXT,
    item_id TEXT,
    event_id TEXT,
    updated_at REAL,
    PRIMARY KEY (session_id, source, position)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS attachments (
    session_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    name TEXT,
    mime TEXT,
    bytes INTEGER,
    sha256 TEXT,
    uri TEXT,
    PRIMARY KEY (session_id, message_id, position),
    FOREIGN KEY (session_id, message_id) REFERENCES messages(session_id, id) ON DELETE CASCADE
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS blobs (sha256 TEXT PRIMARY KEY, mime TEXT, bytes INTEGER NOT NULL, data BLOB NOT NULL, created REAL NOT NULL);`;

/** Created after legacy conversion: triggers bind to the final sessions/messages tables. */
export const DERIVED_INDEXES = `
  CREATE INDEX IF NOT EXISTS messages_by_session ON messages(session_id);
  CREATE INDEX IF NOT EXISTS timeline_by_message ON timeline_items(session_id,message_id,ordinal);
  CREATE INDEX IF NOT EXISTS tool_calls_name ON tool_calls(name);
  CREATE INDEX IF NOT EXISTS tool_calls_child ON tool_calls(child_session_id) WHERE child_session_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS file_changes_path ON file_changes(path);
  CREATE INDEX IF NOT EXISTS message_facts_time ON message_facts(time) WHERE time IS NOT NULL;
  CREATE INDEX IF NOT EXISTS usage_records_time ON usage_records(time) WHERE time IS NOT NULL;
  CREATE INDEX IF NOT EXISTS turns_started ON turns(started_at) WHERE started_at IS NOT NULL;
  CREATE INDEX IF NOT EXISTS attachments_sha ON attachments(sha256) WHERE sha256 IS NOT NULL;
  CREATE VIRTUAL TABLE IF NOT EXISTS search_sessions USING fts5(prompts, replies, tools, files,
    content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2', prefix='2 3');
  CREATE VIRTUAL TABLE IF NOT EXISTS search_messages USING fts5(text,
    content='', contentless_delete=1, detail=none, tokenize='unicode61 remove_diacritics 2', prefix='2 3');
  CREATE VIRTUAL TABLE IF NOT EXISTS search_terms USING fts5vocab(search_sessions, row);
  CREATE TRIGGER IF NOT EXISTS search_sessions_delete AFTER DELETE ON messages BEGIN DELETE FROM search_sessions WHERE rowid = old.rowid; END;
  CREATE TRIGGER IF NOT EXISTS search_messages_delete AFTER DELETE ON messages BEGIN DELETE FROM search_messages WHERE rowid = old.rowid; END;`;

type Usage = NonNullable<ImportedMessage['usage']>;
type CallEvent = Omit<TimelineItem, 'text' | 'output'> & { inputChars: number | null; outputChars: number | null };
/** Pair calls using small facts, without retaining a session's tool-output payloads. */
function callEvent({ text, input, output, ...event }: TimelineItem): CallEvent {
  return {
    ...event,
    input: isTodoTool(event.name) ? input : undefined,
    inputChars: input?.length ?? null,
    outputChars: output?.length ?? null,
  };
}
interface Call {
  id: string;
  callID?: string;
  name: string;
  messageID: string;
  turn: number | null;
  inherited: number | null;
  order: number;
  call?: CallEvent;
  result?: CallEvent;
}
interface Turn {
  ordinal: number;
  prompt: string;
  native?: string;
  inherited: number | null;
  started: number | null;
  active: number | null;
  timedActivity: boolean;
  broken: boolean;
  last: number | null;
  missingUsage: number;
  messages: number;
  assistant: number;
  events: number;
  untimed: number;
  files: number;
  errors: number;
  compactions: number;
  reasoning: number;
}

const flag = (value: boolean | null | undefined) => (value === true ? 1 : value === false ? 0 : null);
const STATUSES = new Set(['pending', 'running', 'completed', 'failed', 'unknown']);
const known = (status?: string) => (status && STATUSES.has(status) && status !== 'unknown' ? status : undefined);
const sum = (values: (number | null)[]) =>
  values.some(value => value !== null) ? values.reduce<number>((total, value) => total + (value ?? 0), 0) : null;

/** Search ordering can change independently of session metadata during backfill. Call inside the index write transaction. */
export function advanceKeywordRevision(db: DatabaseSync) {
  statement(
    db,
    `INSERT INTO settings (key, value) VALUES ('keywordRevision', '1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT)`
  ).run();
}

/** Remove a session's derived rows. Facts and attachments cascade when messages are replaced. */
function clear(db: DatabaseSync, id: string, messagesKept: boolean) {
  for (const table of ['usage_records', 'tool_calls', 'file_changes', 'turns'])
    statement(db, `DELETE FROM ${table} WHERE session_id=?`).run(id);
  statement(db, "DELETE FROM todos WHERE session_id=? AND source='tool'").run(id);
  if (messagesKept) {
    statement(db, 'DELETE FROM message_facts WHERE session_id=?').run(id);
    statement(db, 'DELETE FROM attachments WHERE session_id=?').run(id);
    statement(db, 'DELETE FROM search_messages WHERE rowid IN (SELECT rowid FROM messages WHERE session_id=?)').run(id);
    statement(db, 'DELETE FROM search_sessions WHERE rowid IN (SELECT rowid FROM messages WHERE session_id=?)').run(id);
  }
}

/**
 * One pass over a session's saved messages, in order: events (when `events`),
 * message facts, usage records, tool calls, file changes, turns, todos written
 * by tools, attachments, and the keyword index. Callers own the transaction.
 * Rows must carry `rowid` and `data` of the session's `messages`.
 */
export function deriveHistory(
  db: DatabaseSync,
  session: Pick<Session, 'id' | 'forkID'>,
  rows: Iterable<Record<string, unknown>>,
  options: { events: boolean; indexed?: ReadonlySet<number> }
) {
  const id = session.id;
  clear(db, id, !options.events);
  const writer = options.events ? eventWriter(db, id) : undefined;
  const fact = statement(
    db,
    `INSERT OR REPLACE INTO message_facts (session_id, message_id, ordinal, time, role, kind, error, prompt, turn, inherited, native_turn_id,
    model, provider, agent, stop_reason, duration_ms, first_token_ms, cwd, partial, event_only) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  );
  const fileChange = statement(
    db,
    'INSERT OR REPLACE INTO file_changes (session_id, event_id, message_id, turn, inherited, path, source, steps, time) VALUES (?,?,?,?,?,?,?,?,?)'
  );
  const attachment = statement(
    db,
    'INSERT OR REPLACE INTO attachments (session_id, message_id, position, name, mime, bytes, sha256, uri) VALUES (?,?,?,?,?,?,?,?)'
  );
  const messageText = statement(db, 'INSERT INTO search_messages (rowid, text) VALUES (?,?)');
  const fieldsText = statement(
    db,
    'INSERT INTO search_sessions (rowid, prompts, replies, tools, files) VALUES (?,?,?,?,?)'
  );
  const usage = new Map<
    string,
    {
      usage: Usage;
      messageID: string;
      time: number | null;
      turn: number | null;
      inherited: number | null;
      model?: string;
      provider?: string;
    }
  >();
  const calls = new Map<string, Call>(),
    turns: Turn[] = [];
  const nativeTurns = new Map<string, Turn>();
  let ordinal = 0,
    order = 0,
    turn: Turn | undefined;
  for (const row of rows) {
    const message = JSON.parse(String(row.data)) as ImportedMessage;
    writer?.message(message);
    const time = message.eventOnly ? null : messageTime(message.time);
    // A recorded fork boundary decides; otherwise only non-forks are known to own every message.
    const inherited = message.inherited === true ? 1 : message.inherited === false ? 0 : session.forkID ? null : 0;
    const prompt = !message.eventOnly && isUserMessage(message);
    if (prompt) {
      turn = {
        ordinal: turns.length + 1,
        prompt: message.id,
        native: message.turnID,
        inherited,
        started: time,
        active: time,
        timedActivity: false,
        broken: false,
        last: time,
        missingUsage: 0,
        messages: 0,
        assistant: 0,
        events: 0,
        untimed: 0,
        files: 0,
        errors: 0,
        compactions: 0,
        reasoning: 0,
      };
      turns.push(turn);
      if (message.turnID) nativeTurns.set(message.turnID, turn);
    }
    const latestTurn = turn;
    if (!prompt && message.turnID && nativeTurns.has(message.turnID)) turn = nativeTurns.get(message.turnID);
    const turnOrdinal = turn?.ordinal ?? null;
    if (turn) {
      turn.messages++;
      if (message.role === 'assistant') {
        turn.assistant++;
        if (!message.usage) turn.missingUsage++;
      }
      turn.files += message.files.length;
    }
    const meta = message.metadata;
    const events = normalizedEvents(message, id);
    const kinds = [...new Set(events.map(event => event.kind))];
    fact.run(
      id,
      message.id,
      Number(row.ordinal ?? 0),
      time,
      message.role,
      kinds.length === 1 ? kinds[0] : kinds.length ? 'mixed' : 'message',
      events
        .filter(event => event.kind === 'error')
        .map(event => event.text)
        .join('\n') || null,
      Number(prompt),
      turnOrdinal,
      inherited,
      message.turnID ?? null,
      meta?.model ?? null,
      meta?.provider ?? null,
      meta?.agent ?? null,
      meta?.stopReason ?? null,
      meta?.durationMs ?? null,
      meta?.firstTokenMs ?? null,
      meta?.cwd ?? null,
      Number(Boolean(message.partial)),
      Number(Boolean(message.eventOnly))
    );
    if (message.usage) {
      const key = message.usage.scope === 'message' ? message.usage.id || message.id : message.id,
        previous = usage.get(key);
      if (previous) previous.usage = mergeUsage(previous.usage, message.usage);
      else
        usage.set(key, {
          usage: message.usage,
          messageID: message.id,
          time,
          turn: turnOrdinal,
          inherited,
          model: meta?.model,
          provider: meta?.provider,
        });
    }
    for (const event of events) {
      const item: TimelineItem = { ...event, ordinal: ordinal++ };
      writer?.add(item);
      if (turn) {
        turn.events++;
        if (item.time === null) turn.untimed++;
        else {
          const end =
            item.endTime !== null && item.endTime !== undefined && item.endTime >= item.time ? item.endTime : item.time;
          turn.last = turn.last === null ? end : Math.max(turn.last, end);
          // The active run ends at the first long idle gap; earlier timestamps never extend it.
          if (turn.active !== null && !turn.broken && item.time >= turn.active) {
            if (item.time - turn.active <= TURN_IDLE_MS) {
              turn.active = end;
              if (!prompt) turn.timedActivity = true;
            } else turn.broken = true;
          }
        }
        if (item.kind === 'error') turn.errors++;
        if (item.kind === 'compaction') turn.compactions++;
        if (item.kind === 'reasoning') turn.reasoning++;
      }
      if (item.kind === 'tool_call' || item.kind === 'tool_result') {
        const key = item.callID ? `call:${item.callID}` : `event:${item.id}`;
        const entry = calls.get(key) ?? {
          id: item.id,
          callID: item.callID,
          name: item.name,
          messageID: message.id,
          turn: turnOrdinal,
          inherited,
          order: order++,
        };
        if (item.kind === 'tool_call') {
          if (!entry.call) {
            entry.call = callEvent(item);
            entry.id = item.id;
            entry.name = item.name;
            entry.messageID = message.id;
            entry.turn = turnOrdinal;
            entry.inherited = inherited;
          }
        } else if (!entry.result) entry.result = callEvent(item);
        calls.set(key, entry);
      }
    }
    message.files.forEach((file, i) =>
      fileChange.run(
        id,
        digest([message.id, `file:${i}`]),
        message.id,
        turnOrdinal,
        inherited,
        file.path,
        file.source,
        file.steps,
        time
      )
    );
    (message.attachments || []).forEach((file, i) =>
      attachment.run(
        id,
        message.id,
        i,
        file.name ?? null,
        file.mime ?? null,
        file.bytes ?? null,
        file.sha256 ?? null,
        file.uri ?? null
      )
    );
    turn = latestTurn;
    if (options.indexed?.has(Number(row.rowid))) continue;
    // Keyword index: full prompts, replies and paths; tool output capped per fragment.
    // Text a harness injects (system messages, and tagged blocks such as reminders or
    // tool results inside a user message) is indexed with tool output, so it ranks
    // below the conversation. Index one message at a time, so a multi-GB session
    // never becomes one JS string.
    const index = { prompts: [] as string[], replies: [] as string[], tools: [] as string[], files: [] as string[] };
    const parts: string[] = [];
    const injected = message.role === 'system';
    for (const fragment of message.fragments) {
      const value = fragment.kind === 'Tool' ? fragment.text.slice(0, SEARCH_TOOL_CHARACTERS) : fragment.text;
      if (!value.trim()) continue;
      parts.push(value);
      if (fragment.kind === 'File') index.files.push(value);
      else if (injected || fragment.kind === 'Tool') index.tools.push(value);
      else if (fragment.kind === 'Assistant') index.replies.push(value);
      else {
        const typed = withoutInjected(value, '\n').trim(), blocks = injectedBlocks(value);
        if (typed) index.prompts.push(typed);
        if (blocks.length) index.tools.push(blocks.join('\n'));
      }
    }
    for (const tool of message.tools) {
      parts.push(tool);
      index.tools.push(tool);
    }
    for (const file of message.files) {
      parts.push(file.path);
      index.files.push(file.path);
    }
    for (const file of message.attachments || [])
      if (file.name) {
        parts.push(file.name);
        index.files.push(file.name);
      }
    // FTS's unicode61 tokenizer does not perform the query parser's NFKD normalization.
    if (parts.length) messageText.run(Number(row.rowid), normalize(parts.join('\n')));
    if (Object.values(index).some(parts => parts.length))
      fieldsText.run(
        Number(row.rowid),
        normalize(index.prompts.join('\n')),
        normalize(index.replies.join('\n')),
        normalize(index.tools.join('\n')),
        normalize(index.files.join('\n'))
      );
  }
  writer?.finish(DERIVED_VERSION);
  if (!writer)
    statement(db, 'UPDATE timeline_coverage SET derived_version=? WHERE session_id=?').run(DERIVED_VERSION, id);

  const toolRow = statement(
    db,
    `INSERT OR REPLACE INTO tool_calls (session_id, id, call_id, name, status, message_id, turn, inherited, started_at, ended_at,
    exit_code, cwd, call_event_id, result_event_id, input_chars, output_chars, child_session_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  );
  const failures = new Map<number, number>(),
    toolsByTurn = new Map<number, number>();
  let todos: TodoItem[] | undefined,
    todoEvent: string | undefined,
    todoTime: number | null = null;
  for (const entry of [...calls.values()].sort((a, b) => a.order - b.order)) {
    const { call, result } = entry;
    const status = known(result?.status) ?? known(call?.status) ?? 'unknown';
    if (entry.turn !== null) {
      toolsByTurn.set(entry.turn, (toolsByTurn.get(entry.turn) ?? 0) + 1);
      if (status === 'failed') failures.set(entry.turn, (failures.get(entry.turn) ?? 0) + 1);
    }
    const ended = result ? (result.endTime ?? result.time ?? call?.endTime ?? null) : (call?.endTime ?? null);
    const started = call?.time ?? (result?.endTime !== null && result?.endTime !== undefined ? result.time : null);
    toolRow.run(
      id,
      entry.id,
      entry.callID ?? null,
      call?.name ?? entry.name,
      status,
      entry.messageID,
      entry.turn,
      entry.inherited,
      started,
      ended,
      result?.exitCode ?? call?.exitCode ?? null,
      call?.cwd ?? result?.cwd ?? null,
      call?.id ?? null,
      result?.id ?? null,
      call?.inputChars ?? null,
      result?.outputChars ?? call?.outputChars ?? null,
      call?.spawnedSessionID ?? result?.spawnedSessionID ?? null
    );
    // The latest successful todo write is the session's plan.
    if (call && isTodoTool(call.name) && status === 'completed') {
      const update = todoInput(call.input);
      if (update) {
        todos = applyTodos(todos ?? [], update);
        todoEvent = call.id;
        todoTime = call.time;
      }
    }
  }
  if (todos) {
    const todo = statement(
      db,
      "INSERT INTO todos (session_id, source, position, content, status, priority, item_id, event_id, updated_at) VALUES (?, 'tool', ?,?,?,?,?,?,?)"
    );
    todos.forEach((item, position) =>
      todo.run(
        id,
        position,
        item.content,
        todoStatus(item.status),
        item.priority ?? null,
        item.id ?? null,
        todoEvent ?? null,
        todoTime
      )
    );
  }

  const usageRow = statement(
    db,
    `INSERT INTO usage_records (session_id, key, message_id, scope, time, turn, inherited, model, provider, total, input, output,
    cache_read, cache_write, reasoning, tool, input_includes_cache, output_includes_reasoning, cost, cost_estimated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  );
  const turnUsage = new Map<number, RecordedUsage[]>();
  for (const [key, record] of usage) {
    const u = record.usage;
    usageRow.run(
      id,
      key,
      record.messageID,
      u.scope,
      record.time,
      record.turn,
      record.inherited,
      record.model ?? null,
      record.provider ?? null,
      u.total,
      u.input,
      u.output,
      u.cacheRead,
      u.cacheWrite,
      u.reasoning,
      u.tool,
      flag(u.inputIncludesCache),
      flag(u.outputIncludesReasoning),
      u.cost,
      flag(u.costEstimated)
    );
    // Session-scope records are cumulative snapshots; only per-response usage adds up per turn.
    if (u.scope === 'message' && record.turn !== null)
      turnUsage.set(record.turn, [...(turnUsage.get(record.turn) ?? []), u]);
  }
  const turnRow = statement(
    db,
    `INSERT INTO turns (session_id, ordinal, prompt_message_id, native_id, inherited, started_at, ended_at, last_event_at, active_ms,
    messages, assistant_messages, events, untimed_events, tool_calls, tool_failures, file_changes, errors, compactions, reasoning, tokens, cost,
    usage_records, missing_usage_messages) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  );
  for (const t of turns) {
    const records = turnUsage.get(t.ordinal) ?? [];
    turnRow.run(
      id,
      t.ordinal,
      t.prompt,
      t.native ?? null,
      t.inherited,
      t.started,
      t.timedActivity ? t.active : null,
      t.last,
      t.started === null || t.active === null || !t.timedActivity ? null : t.active - t.started,
      t.messages,
      t.assistant,
      t.events,
      t.untimed,
      toolsByTurn.get(t.ordinal) ?? 0,
      failures.get(t.ordinal) ?? 0,
      t.files,
      t.errors,
      t.compactions,
      t.reasoning,
      sum(records.map(u => u.total)),
      sum(records.map(u => u.cost)),
      records.length,
      t.missingUsage
    );
  }
  advanceKeywordRevision(db);
}

/** The source's own latest todo list. Undefined leaves the saved list; [] records an empty one. */
export function writeNativeTodos(
  db: DatabaseSync,
  id: string,
  todos: TodoItem[] | undefined,
  updated: number | null = null
) {
  if (todos === undefined) return;
  const current = statement(
    db,
    "SELECT content, status, priority, item_id FROM todos WHERE session_id=? AND source='native' ORDER BY position"
  ).all(id);
  const same =
    current.length === todos.length &&
    todos.every(
      (item, i) =>
        current[i].content === item.content &&
        current[i].status === todoStatus(item.status) &&
        current[i].priority === (item.priority ?? null) &&
        current[i].item_id === (item.id ?? null)
    );
  if (same) return;
  statement(db, "DELETE FROM todos WHERE session_id=? AND source='native'").run(id);
  const insert = statement(
    db,
    "INSERT INTO todos (session_id, source, position, content, status, priority, item_id, event_id, updated_at) VALUES (?, 'native', ?,?,?,?,?,NULL,?)"
  );
  todos.forEach((item, position) =>
    insert.run(id, position, item.content, todoStatus(item.status), item.priority ?? null, item.id ?? null, updated)
  );
}
