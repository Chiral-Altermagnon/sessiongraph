import type { DatabaseSync } from 'node:sqlite';
import type { TimelineItem } from '@sessiongraph/core/timeline';
import type { Session } from '@sessiongraph/core/types';
import { excerpt, normalize, parseQuery, words } from '../src/search/engine';
import { invalid, LibraryError } from './library-query';
import { statement } from './session-rows';

/**
 * Agent reader over saved events. One ID kind (event IDs) addresses every place in a
 * session: search passages, query matches, cursors and commit evidence all use it.
 */
export type ReadView = 'conversation' | 'prompts' | 'tools' | 'all';
export const READ_VIEWS = ['conversation', 'prompts', 'tools', 'all'] as const;
const VIEWS: Record<ReadView, { events: string; columns: string }> = {
  conversation: { events: "kind='message' AND role IN ('user','assistant')", columns: '{prompts replies}: ' },
  prompts: { events: "kind='message' AND role='user'", columns: '{prompts}: ' },
  tools: { events: "kind IN ('tool_call','tool_result')", columns: '{tools}: ' },
  all: { events: '1', columns: '' },
};
/** Characters of event text per response, per event on multi-event pages, and for one event read alone. */
export const PAGE_CHARACTERS = 30_000, EVENT_CHARACTERS = 6_000, SINGLE_EVENT_CHARACTERS = 30_000;
const MAX_PAGE_EVENTS = 100, MAX_CONTEXT = 20, DEFAULT_CONTEXT = 5, PARTNER_CHARACTERS = 2_000, MAX_PASSAGE_MESSAGES = 200, PASSAGE_BATCH = 25;

export interface ReadEvent {
  id: string; at: string | null; type: string; name?: string; text: string;
  /** Present when text was cut: continue with read_session { around: id, context: 0, offset: next }. */
  truncated?: { next: number; length: number };
}
export interface Passage { event: string; at: string | null; type: string; name?: string; text: string }
export interface ReadOptions { around?: string; context?: number; offset?: number; query?: string; view?: ReadView; from?: 'start' | 'end'; cursor?: string; limit?: number }

const iso = (time: number | null | undefined) => time && time > 0 && time <= 8.64e15 ? new Date(time).toISOString() : null;
const typeOf = (item: Pick<TimelineItem, 'kind' | 'role'>) => item.kind === 'message' ? item.role || 'message' : item.kind;

const CONTENT_TYPES = new Set(['image', 'audio', 'document', 'resource', 'resource_link', 'input_image']);
type Block = { type: string; text?: unknown };
const isBlock = (value: unknown): value is Block => Boolean(value) && typeof value === 'object' && !Array.isArray(value) && typeof (value as Block).type === 'string'
  && (typeof (value as Block).text === 'string' || CONTENT_TYPES.has((value as Block).type));
/** Content blocks ([{ type: "text", text }]) as their text; undefined for other arrays. */
function blocks(value: unknown[]) {
  if (!value.length || !value.every(isBlock)) return undefined;
  return value.map(block => typeof block.text === 'string' ? block.text : `[${block.type}]`).join('\n\n');
}
function plain(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return blocks(value) ?? JSON.stringify(value);
  if (!value || typeof value !== 'object') return undefined;
  const record = { ...value } as Record<string, unknown>;
  // MCP tool results repeat content as structuredContent, and _meta describes the transport.
  if ('content' in record && ('structuredContent' in record || '_meta' in record)) { delete record.structuredContent; delete record._meta; }
  const content = Array.isArray(record.content) ? blocks(record.content) : undefined;
  if (content !== undefined && Object.keys(record).every(key => key === 'content' || key === 'isError')) return record.isError ? `Error:\n${content}` : content;
  return Object.entries(record).map(([key, field]) => {
    const text = typeof field === 'string' ? field : JSON.stringify(field);
    return text.includes('\n') ? `${key}:\n${text}` : `${key}: ${text}`;
  }).join('\n');
}
/**
 * Tool inputs and results are saved as JSON text. Agents read them as plain text: content
 * blocks become their text and objects one "key: value" line per field, so strings are not
 * escaped twice. Anything that is not JSON stays as saved.
 */
export function readable(saved: string) {
  if (!/^\s*[[{]/.test(saved)) return saved;
  try { return plain(JSON.parse(saved)) || saved; } catch { return saved; }
}
const bodies = new WeakMap<TimelineItem, string>();
function bodyOf(item: TimelineItem) {
  if (item.kind !== 'tool_call' && item.kind !== 'tool_result') return item.text || item.output || item.input || '';
  let body = bodies.get(item);
  if (body === undefined) bodies.set(item, body = readable(item.kind === 'tool_call' ? item.input || item.text || '' : item.output || item.text || ''));
  return body;
}
const named = (item: TimelineItem) => item.kind !== 'message' && item.kind !== 'reasoning' && item.name && item.name !== item.kind ? item.name : undefined;
function present(item: TimelineItem, start: number, limit: number): ReadEvent {
  const body = bodyOf(item), text = body.slice(start, start + limit);
  const event: ReadEvent = { id: item.id, at: iso(item.time), type: typeOf(item), ...(named(item) ? { name: named(item) } : {}), text };
  if (start + text.length < body.length) event.truncated = { next: start + text.length, length: body.length };
  return event;
}

interface Revision { revision: string; partial: boolean; note?: string }
function revisionOf(db: DatabaseSync, session: Session): Revision {
  const row = statement(db, 'SELECT revision, partial, note FROM timeline_coverage WHERE session_id=?').get(session.id);
  return { revision: String(row?.revision || 'pending'), partial: Boolean(row?.partial) || session.coverage?.history !== 'complete',
    note: [row?.note, session.coverage?.note].filter(Boolean).join(' ') || undefined };
}
interface Cursor { r: string; v: ReadView; o: number; d: 'before' | 'after' }
const encode = (cursor: Cursor) => Buffer.from(JSON.stringify(cursor)).toString('base64url');
function decode(value: string, state: Revision, view: ReadView): Cursor {
  let cursor: Cursor;
  try {
    if (value.length > 512) throw new Error();
    cursor = JSON.parse(Buffer.from(value, 'base64url').toString());
    if (!Number.isSafeInteger(cursor.o) || !['before', 'after'].includes(cursor.d) || typeof cursor.r !== 'string') throw new Error();
  } catch { invalid('Invalid cursor. Use earlier or later from the previous read_session response.'); }
  if (cursor.v !== view) invalid(`This cursor reads the ${cursor.v} view. Pass view "${cursor.v}" or start a new read.`);
  if (cursor.r !== state.revision) throw new LibraryError('STALE_CURSOR', 'The saved session changed since this cursor was issued. Read again without cursor.');
  return cursor;
}

const item = (row: Record<string, unknown> | undefined) => row ? JSON.parse(String(row.data)) as TimelineItem : undefined;
function eventRows(db: DatabaseSync, session: Session, view: ReadView, ordinal: number, direction: 'before' | 'after', limit: number) {
  const sql = direction === 'after'
    ? `SELECT data FROM timeline_items WHERE session_id=? AND ordinal>? AND (${VIEWS[view].events}) ORDER BY ordinal LIMIT ?`
    : `SELECT data FROM timeline_items WHERE session_id=? AND ordinal<? AND (${VIEWS[view].events}) ORDER BY ordinal DESC LIMIT ?`;
  return statement(db, sql).all(session.id, ordinal, limit).map(row => item(row)!);
}
function exists(db: DatabaseSync, session: Session, view: ReadView, ordinal: number, direction: 'before' | 'after') {
  const sql = `SELECT 1 FROM timeline_items WHERE session_id=? AND ordinal${direction === 'after' ? '>' : '<'}? AND (${VIEWS[view].events}) LIMIT 1`;
  return Boolean(statement(db, sql).get(session.id, ordinal));
}

/** Calls and results stay together: a returned call brings its result, and a result its call. */
function partners(db: DatabaseSync, session: Session, items: TimelineItem[]) {
  const shown = new Set(items.map(value => value.id));
  const calls = [...new Set(items.filter(value => value.callID && (value.kind === 'tool_call' || value.kind === 'tool_result')).map(value => value.callID!))].slice(0, 50);
  if (!calls.length) return [];
  return statement(db, `SELECT data FROM timeline_items WHERE session_id=? AND call_id IN (${calls.map(() => '?').join(',')}) AND kind IN ('tool_call','tool_result') ORDER BY ordinal LIMIT 100`)
    .all(session.id, ...calls).map(row => item(row)!).filter(value => !shown.has(value.id));
}

function page(db: DatabaseSync, session: Session, state: Revision, view: ReadView, window: TimelineItem[], extra: TimelineItem[], budget: Map<string, [number, number]>) {
  // Paired calls/results outside the window are context, so they get a short preview.
  const events = [...window, ...extra].sort((a, b) => a.ordinal - b.ordinal).map(value => present(value, ...(budget.get(value.id) ?? [0, PARTNER_CHARACTERS])));
  const first = window[0], last = window.at(-1);
  const earlier = first && exists(db, session, view, first.ordinal, 'before') ? encode({ r: state.revision, v: view, o: first.ordinal, d: 'before' }) : null;
  const later = last && exists(db, session, view, last.ordinal, 'after') ? encode({ r: state.revision, v: view, o: last.ordinal, d: 'after' }) : null;
  const cut = events.find(value => value.truncated);
  return { id: session.id, title: session.title, view, events, earlier, later,
    ...(state.partial ? { partial: true, note: state.note } : {}),
    ...(cut ? { next: `Text marked truncated continues with read_session { id, around: "${cut.id}", context: 0, offset: ${cut.truncated!.next} }.` } : {}) };
}

/** Fill a page with whole events up to the budget, nearest first; the first event always fits (clipped). */
function fill(order: TimelineItem[], perEvent: number) {
  const budget = new Map<string, [number, number]>(), kept: TimelineItem[] = [];
  let remaining = PAGE_CHARACTERS;
  for (const value of order) {
    const size = Math.min(bodyOf(value).length, perEvent);
    if (kept.length && size > remaining) break;
    kept.push(value); budget.set(value.id, [0, Math.min(perEvent, Math.max(remaining, 1_000))]); remaining -= size;
  }
  return { kept, budget };
}

function around(db: DatabaseSync, session: Session, state: Revision, view: ReadView, id: string, context: number, offset: number) {
  const anchor = item(statement(db, 'SELECT data FROM timeline_items WHERE session_id=? AND id=?').get(session.id, id));
  if (!anchor) throw new LibraryError('NOT_FOUND', 'That event is not in this session. Use an event ID from search_sessions or read_session.');
  if (offset && context) invalid('offset continues one event; pass context: 0 with it.');
  if (!context) {
    const budget = new Map([[anchor.id, [offset, SINGLE_EVENT_CHARACTERS] as [number, number]]]);
    return page(db, session, state, view, [anchor], [], budget);
  }
  const before = eventRows(db, session, view, anchor.ordinal, 'before', context), after = eventRows(db, session, view, anchor.ordinal, 'after', context);
  // Nearest neighbours first, so a full budget still returns a contiguous window around the anchor.
  const order = [anchor];
  for (let i = 0; i < Math.max(before.length, after.length); i++) { if (before[i]) order.push(before[i]); if (after[i]) order.push(after[i]); }
  const { kept, budget } = fill(order, EVENT_CHARACTERS);
  const window = kept.sort((a, b) => a.ordinal - b.ordinal);
  const extra = view === 'tools' || view === 'all' ? partners(db, session, window).slice(0, 10) : [];
  return page(db, session, state, view, window, extra, budget);
}

function inOrder(db: DatabaseSync, session: Session, state: Revision, view: ReadView, options: ReadOptions) {
  let ordinal = options.from === 'end' ? Number.MAX_SAFE_INTEGER : -1, direction: 'before' | 'after' = options.from === 'end' ? 'before' : 'after';
  if (options.cursor) { const cursor = decode(options.cursor, state, view); ordinal = cursor.o; direction = cursor.d; }
  const rows = eventRows(db, session, view, ordinal, direction, Math.min(MAX_PAGE_EVENTS, Math.max(1, options.limit ?? MAX_PAGE_EVENTS)));
  const { kept, budget } = fill(rows, EVENT_CHARACTERS);
  const window = kept.sort((a, b) => a.ordinal - b.ordinal);
  const extra = view === 'tools' || view === 'all' ? partners(db, session, window).slice(0, 10) : [];
  return page(db, session, state, view, window, extra, budget);
}

/**
 * Matching places inside one session, best first. Matches whole saved messages through the
 * keyword index (accent- and case-insensitive word prefixes), then points at the event in
 * that message whose text holds the most query words.
 */
export function findPassages(db: DatabaseSync, session: Session, query: string, view: ReadView, limit: number): Passage[] {
  const plan = parseQuery(query), terms = [...new Set([...plan.terms, ...plan.phrases.flatMap(words)])];
  if (!terms.length) return [];
  const range = statement(db, 'SELECT min(rowid) AS lo, max(rowid) AS hi FROM messages WHERE session_id=?').get(session.id);
  if (!range || range.lo === null) return [];
  // Weight each word by its rarity within this session: words on most of its messages (the
  // session's topic) say little about where a detail was discussed. Ties prefer later messages.
  const count = Number(statement(db, 'SELECT count(*) AS n FROM messages WHERE session_id=?').get(session.id)!.n);
  const quoted = new Set(plan.phrases.flatMap(words));
  const expressions = [...plan.phrases.map(value => `"${value}"`), ...[...new Set(plan.terms)].filter(value => !quoted.has(value)).map(value => `"${value}"${value.length > 1 ? '*' : ''}`)];
  const scores = new Map<number, number>();
  for (const expression of expressions) {
    const rows = statement(db, 'SELECT rowid FROM search_sessions WHERE search_sessions MATCH ? AND rowid BETWEEN ? AND ?')
      .all(`${VIEWS[view].columns}(${expression})`, range.lo, range.hi).map(row => Number(row.rowid));
    const weight = Math.log(1 + count / Math.max(1, rows.length));
    for (const rowid of rows) scores.set(rowid, (scores.get(rowid) ?? 0) + weight);
  }
  const ranked = [...scores].sort((a, b) => b[1] - a[1] || b[0] - a[0]).slice(0, MAX_PASSAGE_MESSAGES).map(([rowid]) => rowid);
  // Some top-ranked messages have no events in this view (compaction summaries match nearly
  // everything), so read ranked batches until enough passages are found.
  const ids = new Map<number, string>();
  for (let start = 0; start < ranked.length; start += 500) {
    const batch = ranked.slice(start, start + 500);
    for (const row of statement(db, `SELECT rowid, id FROM messages WHERE session_id=? AND rowid IN (${batch.map(() => '?').join(',')})`).all(session.id, ...batch)) ids.set(Number(row.rowid), String(row.id));
  }
  const messages = ranked.flatMap(rowid => ids.has(rowid) ? [ids.get(rowid)!] : []);
  const passages: Passage[] = [];
  for (let start = 0; start < messages.length && passages.length < limit; start += PASSAGE_BATCH) {
    const batch = messages.slice(start, start + PASSAGE_BATCH);
    const events = statement(db, `SELECT data FROM timeline_items WHERE session_id=? AND message_id IN (${batch.map(() => '?').join(',')}) AND (${VIEWS[view].events}) ORDER BY ordinal`)
      .all(session.id, ...batch).map(row => item(row)!);
    const byMessage = new Map<string, TimelineItem[]>();
    for (const value of events) byMessage.set(value.messageID, [...byMessage.get(value.messageID) ?? [], value]);
    for (const message of batch) {
      let best: TimelineItem | undefined, bestCount = -1;
      for (const value of byMessage.get(message) ?? []) {
        const text = normalize(bodyOf(value)), count = terms.reduce((n, term) => n + Number(text.includes(term)), 0);
        if (count > bestCount) { best = value; bestCount = count; }
      }
      if (!best || passages.some(value => value.event === best.id)) continue;
      passages.push({ event: best.id, at: iso(best.time), type: typeOf(best), ...(named(best) ? { name: named(best) } : {}), text: excerpt(bodyOf(best), terms, 320) });
      if (passages.length === limit) break;
    }
  }
  return passages;
}

export function readSession(db: DatabaseSync, session: Session, options: ReadOptions = {}) {
  const view = options.view ?? 'conversation';
  if (!READ_VIEWS.includes(view)) invalid('view must be conversation, prompts, tools, or all.');
  const modes = [options.around !== undefined, options.query !== undefined, options.cursor !== undefined].filter(Boolean).length;
  if (modes > 1) invalid('Use one of around, query, or cursor.');
  if (options.from && (options.around !== undefined || options.query !== undefined || options.cursor !== undefined)) invalid('from starts a read in order; it does not combine with around, query, or cursor.');
  if (options.offset && options.around === undefined) invalid('offset continues one event; pass it with around and context: 0.');
  const state = revisionOf(db, session);
  if (options.query !== undefined) {
    const limit = Math.min(20, Math.max(1, options.limit ?? 10));
    const passages = findPassages(db, session, options.query, view, limit);
    return { id: session.id, title: session.title, view, query: options.query, passages,
      ...(state.partial ? { partial: true, note: state.note } : {}),
      next: passages.length ? 'Read a passage in context with read_session { id, around: passage.event }.'
        : view === 'all' ? 'No saved text in this session matches. Try other words, or read it in order with from: "start" or "end".'
        : 'No match in this view. Try view: "all" to include tool calls and results, or other words.' };
  }
  if (options.around !== undefined) {
    // offset continues one truncated event, so it reads that event alone unless context is given.
    const context = Math.min(MAX_CONTEXT, Math.max(0, options.context ?? (options.offset ? 0 : DEFAULT_CONTEXT)));
    return around(db, session, state, view, options.around, context, Math.max(0, options.offset ?? 0));
  }
  return inOrder(db, session, state, view, options);
}
