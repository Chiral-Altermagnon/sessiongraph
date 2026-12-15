import { z } from 'zod';
import type { LibraryService, SessionInclude } from './library-service';
import { READ_VIEWS } from './session-reader';
import { EventReadError } from './event-store';
import { invalid, LibraryError, localPath, parseDate } from './library-query';

const text = z.string().min(1).max(4096);
const id = { id: text.describe('Full session ID, as search_sessions returns it.') };
const cursor = { cursor: text.optional().describe('nextCursor from the previous page.') };
const page = { ...cursor, limit: z.number().int().min(1).max(200).optional().describe('Page size (default 50).') };
const date = z.union([z.number().int().nonnegative(), z.string().min(1).max(64)]);
const filters = {
  source: text.optional(), directory: text.optional(), project: text.optional().describe('Exact projectID, not the display label.'), model: text.optional(),
  archived: z.enum(['include', 'exclude', 'only']).optional().describe('Includes archived sessions by default.'),
  relationship: z.enum(['root','child','fork']).optional().describe('Root means no recorded parent or fork; this does not establish who started it.'),
  origin: z.enum(['human','automated','unknown']).optional().describe('Source-recorded launcher provenance. Unknown is not evidence of human initiation.'),
  dateField: z.enum(['overlap','created','lastActivity','message']).optional().describe('created: started; lastActivity: latest saved message (creation fallback); message: any timed saved message in window; overlap (default): lifetime intersects window, possibly idle.'),
  since: date.optional().describe('Inclusive start: YYYY-MM-DD (UTC), ISO timestamp with timezone, or Unix milliseconds.'),
  until: date.optional().describe('Inclusive end: YYYY-MM-DD includes the entire UTC day; also accepts zoned ISO timestamps or Unix milliseconds.'),
};
function selection(v: z.infer<z.ZodObject<typeof filters>>) {
  const bound = (value: typeof v.since, end = false) => {
    if (typeof value !== 'string') return value;
    if (!/^\d{4}-\d{2}-\d{2}(?:$|T)/.test(value)) invalid('Use YYYY-MM-DD (UTC), an ISO timestamp with timezone, or Unix milliseconds.');
    return parseDate(value, 0, end);
  };
  const since = bound(v.since), until = bound(v.until, true);
  if (since !== undefined && until !== undefined && since > until) invalid('since must not be later than until.');
  return { sources: v.source ? [v.source] : undefined, directory: v.directory && localPath(v.directory),
    project: v.project, model: v.model, archived: v.archived ?? 'include', since, until, dateField: v.dateField ?? 'overlap', origin: v.origin, relationship: v.relationship };
}

function query<S extends z.ZodRawShape>(name: string, path: string, description: string, fields: S,
  run: (library: LibraryService, input: z.infer<z.ZodObject<S>>) => object, surface: 'mcp' | 'http' = 'mcp') {
  const schema = z.strictObject(fields);
  return { name, path, description, mcp: surface === 'mcp', inputSchema: z.toJSONSchema(schema, { target: 'draft-7' }),
    call(library: LibraryService, input: unknown) {
      const parsed = schema.safeParse(input);
      if (!parsed.success) return invalid(parsed.error.issues.map(i => `${i.path.join('.') || 'arguments'}: ${i.message}`).join('; '));
      return run(library, parsed.data);
    } };
}
const includes = ['files', 'commits', 'relationships'] as const;
/** MCP passes an array; the REST API passes include=files,commits. */
function included(value: string | string[] | undefined): SessionInclude[] {
  const items = (typeof value === 'string' ? value.split(',') : value ?? []).map(item => item.trim()).filter(Boolean);
  for (const item of items) if (!includes.includes(item as SessionInclude)) invalid('include accepts files, commits, and relationships.');
  return [...new Set(items)] as SessionInclude[];
}

const searchFields = {
    query: z.string().min(1).max(300).optional().describe('Words to find (accent- and case-insensitive word prefixes). Quote a phrase for exact text. Also accepts in:messages|tools|files|title and source:/project:/dir:/after:/before: terms.'),
    like: text.optional().describe('A session ID: find sessions with similar prompts instead of matching words. Requires semantic search.'),
    ...filters, ...cursor, limit: z.number().int().min(1).max(50).optional().describe('Sessions per page (default 10).'),
    mode: z.enum(['hybrid','keyword']).optional().describe('hybrid (default) adds meaning-based matches when available; keyword uses exact terms only.'),
};

/** Relevance judgments replay a text search from the first page, using the agent filters. */
export const evaluationInput = z.strictObject(searchFields).omit({ cursor: true, like: true }).required({ query: true });
export function runAgentSearch(library: LibraryService, input: z.infer<z.ZodObject<typeof searchFields>>) {
  return library.findSessions(input.query, selection(input), input);
}

// Explicit allowlist, shared by HTTP discovery, validation and MCP tools. MCP lists the four
// agent tools; the REST API also keeps the earlier per-view routes.
export const agentQueries = [
  query('search_sessions', '/v1/search', 'Find past sessions and the passages where something was discussed, decided or done. Each hit is a session with up to 3 matching passages (event ID, time, who said it, text). Read a passage in context with read_session { id, around: event }. No query lists recent sessions; like lists sessions with similar prompts.', searchFields, runAgentSearch),
  query('read_session', '/v1/sessions/{id}/read', 'Read what was said or done in one session. around: an event ID from search_sessions or an earlier read returns that event with the events next to it. query: finds matching passages inside this session. Neither: reads in order from the start or the end. Follow earlier/later cursors to keep reading.', {
    ...id,
    around: text.optional().describe('Event ID to read in context (from search_sessions passages, read_session results, or commit evidence).'),
    context: z.number().int().min(0).max(20).optional().describe('Events on each side of around (default 5). 0 reads only that event, with up to 30,000 characters.'),
    offset: z.number().int().min(0).optional().describe('With around and context 0: continue a truncated event from its truncated.next.'),
    query: z.string().min(1).max(300).optional().describe('Words to find inside this session. Returns passages with event IDs for around.'),
    view: z.enum(READ_VIEWS).optional().describe('conversation (default): your messages and the replies. prompts: your messages only. tools: tool calls with their results. all: everything, including reasoning, file changes and errors.'),
    from: z.enum(['start', 'end']).optional().describe('Without around, query or cursor: read from the first (default) or the latest events.'),
    cursor: text.optional().describe('earlier or later from the previous read_session response, with the same view.'),
    limit: z.number().int().min(1).max(100).optional().describe('Most events per page when reading in order, or passages for query (default 10).'),
  }, (s, v) => s.readSession(v.id, v)),
  query('get_session', '/v1/sessions/{id}', 'Get one session: when it ran, model, prompt count, usage, code changes and pull requests. include adds the files it changed, its commits, or its relationships (parents, children, forks, provider links). Files and commits carry an event ID for read_session around.', {
    ...id, include: z.union([z.array(z.enum(includes)), z.string().max(64)]).optional().describe('Any of files, commits, relationships.'),
    cursor: text.optional().describe('nextCursor from one included list; pass that include alone with it.'),
    limit: z.number().int().min(1).max(200).optional().describe('Items per included list (default 50).'),
  }, (s, v) => s.getSessionDetails(v.id, included(v.include), v)),
  query('get_stats', '/v1/stats', 'Count matched sessions without paging records. totals.sessions covers all pages. Usage is lifetime.', { ...filters, ...page,
    groupBy: z.enum(['source','model','project','directory','repository','origin','relationship']).optional().describe('relationship: counts by root/child/fork with origin counts inside each. project: source-specific IDs with labels; repository: verified local Git identity across sources/worktrees, unknown if unverified.') },
  (s, v) => v.groupBy === 'repository' ? s.getRepositoryStats(selection(v), v) : s.getStats(selection(v), v.groupBy, v)),
  query('list_sessions', '/v1/sessions', 'List compact session summaries by most recent activity. Use get_session for detail or get_stats for counts.', { ...filters, ...page }, (s, v) => s.listSessionSummaries(selection(v), v), 'http'),
  query('find_similar_sessions', '/v1/sessions/{id}/similar', 'Find sessions whose saved prompts are similar in meaning. Requires semantic search. Excludes recorded parents, children, forks and links; similarity is not ancestry.', { ...id, ...page }, (s, v) => s.similarSessions(v.id, v), 'http'),
  query('list_messages', '/v1/sessions/{id}/messages', 'Read saved messages, newest first.', { ...id, ...page }, (s, v) => s.getMessages(v.id, v), 'http'),
  query('list_events', '/v1/sessions/{id}/events', 'Inspect saved events and tool results. Pass item to read an event.', {
    ...id, ...cursor, filter: z.enum(['all','messages','tools','events','untimed']).optional(), item: text.optional(), revision: text.optional(),
  }, (s, v) => s.getEvents(v.id, v), 'http'),
  query('list_commits', '/v1/sessions/{id}/commits', 'Read recorded commits and their evidence IDs.', { ...id, ...page }, (s, v) => s.getCommits(v.id, v), 'http'),
  query('list_files', '/v1/sessions/{id}/files', 'Read file-change evidence and tool counts.', { ...id, ...cursor }, (s, v) => s.getFileChanges(v.id, v.cursor), 'http'),
  query('list_relationships', '/v1/sessions/{id}/relationships', 'Find recorded parents, children, forks, and provider links.', { ...id, ...page }, (s, v) => s.getRelationships(v.id, v), 'http'),
  query('get_timeline', '/v1/sessions/{id}/timeline', 'Read recorded user-message times.', id, (s, v) => s.getTimeline(v.id), 'http'),
];
export const agentTools = agentQueries.filter(q => q.mcp);

export function queryError(error: unknown) {
  if (error instanceof LibraryError) {
    return { status: error.code === 'NOT_FOUND' ? 404 : error.code === 'STALE_CURSOR' ? 409 : 400, code: error.code, message: error.message };
  }
  if (error instanceof EventReadError) return { status: error.status, code: error.status === 409 ? 'STALE_CURSOR' : error.status === 404 ? 'NOT_FOUND' : 'INVALID_ARGUMENT', message: error.message };
  return { status: 500, code: 'QUERY_FAILED', message: 'Could not read the session library.' };
}
