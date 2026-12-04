import type { DatabaseSync } from 'node:sqlite';
import type { Project, Session } from '@sessiongraph/core/types';
import type { Fragment, SearchHit, SemanticHit } from '../src/search/types';
import type { ImportedMessage } from './adapters/types';
import {
  FUSION,
  SEMANTIC_MIN_SCORE,
  SEMANTIC_RESULTS,
  excerpt,
  matchesFilters,
  normalize,
  parseQuery,
  phrase,
  semanticEligible,
  semanticWeight,
  words,
  type Plan,
} from '../src/search/engine';
import { statement } from './session-rows';

/**
 * Keyword search over the full-text index of every saved message, plus session
 * metadata. Each term must match somewhere in the session (title, project,
 * directory, model, ID, prompts, replies, tools, or files), as a word prefix.
 */
type Field = 'title' | 'sessionID' | 'project' | 'directory' | 'model' | 'files' | 'body' | 'tools';
interface Match {
  score: number;
  fields: Set<Field>;
}
interface Meta {
  title: string[];
  sessionID: string[];
  project: string[];
  directory: string[];
  model: string[];
  projectName: string;
  phrases: Record<string, string>;
}
const META_BOOST: Partial<Record<Field, number>> = { title: 12, sessionID: 12, project: 3, directory: 3, model: 2 };
const META_FIELDS: Field[] = ['title', 'sessionID', 'project', 'directory', 'model'];
// FTS columns: prompts, replies, tools, files. Weights mirror the former field boosts.
const BODY_COLUMNS: Record<string, string> = { body: '{prompts replies}', files: '{files}', tools: '{tools}' };

const metaCache = new WeakMap<Session, Meta>();
function meta(session: Session, project: string): Meta {
  const cached = metaCache.get(session);
  if (cached?.projectName === project) return cached;
  const value = {
    title: words(session.title),
    sessionID: words(session.id),
    project: words(project),
    directory: words(session.directory),
    model: words(session.model),
    projectName: project,
    phrases: {
      title: phrase(session.title),
      sessionID: phrase(session.id),
      project: phrase(project),
      directory: phrase(session.directory),
      model: phrase(session.model),
    },
  };
  metaCache.set(session, value);
  return value;
}
/** Quoted for FTS5; terms are already letters and digits only. */
const term = (value: string) => `"${value}"${value.length > 1 ? '*' : ''}`;

function distance(a: string, b: string, max: number) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++)
      row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + Number(a[i - 1] !== b[j - 1]));
    if (Math.min(...row) > max) return max + 1;
    previous = row;
  }
  return previous[b.length];
}
/** Indexed words within one or two edits, sharing the first two letters (typo tolerance like the former index). */
function similarTerms(db: DatabaseSync, value: string) {
  const max = value.length > 7 ? 2 : 1,
    prefix = value.slice(0, 2);
  return statement(
    db,
    'SELECT term, doc FROM search_terms WHERE term >= ? AND term < ? AND length(term) BETWEEN ? AND ?'
  )
    .all(prefix, `${prefix}￿`, value.length - max, value.length + max)
    .filter(row => distance(value, String(row.term), max) <= max)
    .sort((a, b) => Number(b.doc) - Number(a.doc))
    .slice(0, 12)
    .map(row => String(row.term));
}

/**
 * Message rowid ranges by session. A session's messages are replaced together, so they hold
 * one contiguous rowid range; finding a match's session by range avoids reading its message
 * row, which is large and costs a random disk read. Gaps contain no indexed message;
 * overlapping bounds require an exact lookup instead.
 */
interface Ranges {
  starts: Float64Array;
  ends: Float64Array;
  ids: string[];
}
const rangeCache = new WeakMap<DatabaseSync, { generation: string; ranges: Ranges | null }>();
function messageRanges(db: DatabaseSync): Ranges | null {
  // Changes whenever this or another connection commits.
  const generation = JSON.stringify([
    statement(db, 'PRAGMA data_version').get(),
    statement(db, 'SELECT total_changes() AS n').get(),
  ]);
  const cached = rangeCache.get(db);
  if (cached?.generation === generation) return cached.ranges;
  const rows = statement(
    db,
    `SELECT id, (SELECT min(rowid) FROM messages WHERE session_id=s.id) AS lo,
      (SELECT max(rowid) FROM messages WHERE session_id=s.id) AS hi FROM sessions s`
  )
    .all()
    .filter(row => row.lo !== null)
    .map(row => ({ id: String(row.id), lo: Number(row.lo), hi: Number(row.hi) }))
    .sort((a, b) => a.lo - b.lo);
  const disjoint = rows.every((row, i) => i === 0 || row.lo > rows[i - 1].hi);
  const ranges = disjoint
    ? {
        starts: Float64Array.from(rows, row => row.lo),
        ends: Float64Array.from(rows, row => row.hi),
        ids: rows.map(row => row.id),
      }
    : null;
  rangeCache.set(db, { generation, ranges });
  return ranges;
}
function sessionOf(ranges: Ranges, rowid: number) {
  let low = 0,
    high = ranges.starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (ranges.starts[mid] <= rowid) low = mid;
    else high = mid - 1;
  }
  return ranges.starts[low] <= rowid && rowid <= ranges.ends[low] ? ranges.ids[low] : undefined;
}

/** Per-session body matches for an FTS expression, with which column groups matched. */
function bodyMatches(db: DatabaseSync, remaining: Set<string>, expression: string, groups: string[]) {
  const matches = new Map<string, Match>(),
    ranges = messageRanges(db);
  const columns = groups.length === 3 ? '' : `{${groups.map(group => BODY_COLUMNS[group].slice(1, -1)).join(' ')}}: `;
  const match = `${columns}(${expression})`;
  const scores = `bm25(search_sessions, 1.0, 1.0, 0.6, 5.0) AS score, bm25(search_sessions, 1, 1, 0, 0) AS body,
    bm25(search_sessions, 0, 0, 1, 0) AS tools, bm25(search_sessions, 0, 0, 0, 1) AS files`;
  // For a narrow intersection, skip BM25 before fetching document lengths. Unary + keeps
  // FTS as the outer scan: probing MATCH separately per rowid reinitializes BM25.
  const narrow = ranges && remaining.size < ranges.ids.length / 8;
  const rows = narrow
    ? statement(
        db,
        `SELECT rowid, ${scores} FROM search_sessions WHERE search_sessions MATCH ?
      AND +rowid IN (SELECT rowid FROM messages WHERE session_id IN (SELECT value FROM json_each(?)))`
      ).iterate(match, JSON.stringify([...remaining]))
    : ranges
      ? statement(db, `SELECT rowid, ${scores} FROM search_sessions WHERE search_sessions MATCH ?`).iterate(match)
      : statement(
          db,
          `SELECT m.session_id, ${scores} FROM search_sessions JOIN messages m ON m.rowid=search_sessions.rowid WHERE search_sessions MATCH ?`
        ).iterate(match);
  for (const row of rows) {
    const id = ranges ? sessionOf(ranges, Number(row.rowid)) : String(row.session_id);
    if (id === undefined || !remaining.has(id)) continue;
    const previous = matches.get(id),
      fields = previous?.fields ?? new Set<Field>();
    if (Number(row.body) !== 0 && groups.includes('body')) fields.add('body');
    if (Number(row.tools) !== 0 && groups.includes('tools')) fields.add('tools');
    if (Number(row.files) !== 0 && groups.includes('files')) fields.add('files');
    if (previous) previous.score = Math.max(previous.score, -Number(row.score));
    else matches.set(id, { score: -Number(row.score), fields });
  }
  return matches;
}

const EXCERPT_MESSAGES = 4;
/**
 * Rowids of each session's newest messages matching an FTS expression, at most
 * EXCERPT_MESSAGES per session. A prefix term rebuilds its merged postings on every
 * MATCH, even with a rowid range, so one scan for a page of results costs about
 * as much as a lookup for a single session.
 */
function matchingMessages(db: DatabaseSync, ids: string[], expression: string) {
  const found = new Map<string, number[]>(),
    ranges = messageRanges(db);
  if (!ranges) {
    // Interleaved ranges: look up each session's rows by their owner instead.
    const rows = statement(
      db,
      `SELECT f.rowid AS id FROM search_messages f CROSS JOIN messages m ON m.rowid = f.rowid
      WHERE search_messages MATCH ? AND f.rowid BETWEEN ? AND ? AND m.session_id = ? ORDER BY f.rowid DESC LIMIT ${EXCERPT_MESSAGES}`
    );
    const bounds = statement(db, 'SELECT min(rowid) AS lo, max(rowid) AS hi FROM messages WHERE session_id=?');
    for (const id of ids) {
      const range = bounds.get(id);
      if (range && range.lo !== null) found.set(id, rows.all(expression, range.lo, range.hi, id).map(row => Number(row.id)));
    }
    return found;
  }
  const wanted = new Set(ids);
  let complete = 0;
  for (const row of statement(db, 'SELECT rowid FROM search_messages WHERE search_messages MATCH ? ORDER BY rowid DESC').iterate(expression)) {
    const id = sessionOf(ranges, Number(row.rowid));
    if (id === undefined || !wanted.has(id)) continue;
    const rowids = found.get(id) ?? [];
    if (rowids.length === EXCERPT_MESSAGES) continue;
    rowids.push(Number(row.rowid));
    found.set(id, rowids);
    if (rowids.length === EXCERPT_MESSAGES && ++complete === wanted.size) break;
  }
  return found;
}

/** Best matching saved fragment of each session, found through the message index. */
function bestFragments(db: DatabaseSync, ids: string[], terms: string[], plan: Plan) {
  const best = new Map<string, Fragment>();
  if (!terms.length || !ids.length) return best;
  const allowed = (fragment: Fragment) =>
    !plan.fields ||
    plan.fields.includes(fragment.kind === 'File' ? 'files' : fragment.kind === 'Tool' ? 'tools' : 'body');
  const read = statement(db, 'SELECT data FROM messages WHERE rowid=? AND session_id=?');
  const expressions = [terms.map(term).join(' AND ')];
  if (terms.length > 1) expressions.push(terms.map(term).join(' OR '));
  let pending = ids;
  for (const expression of expressions) {
    const matches = matchingMessages(db, pending, expression);
    for (const id of pending) {
      let fragment: Fragment | undefined,
        bestCount = 0;
      search: for (const rowid of matches.get(id) ?? []) {
        const row = read.get(rowid, id);
        if (!row) continue;
        const message = JSON.parse(String(row.data)) as ImportedMessage;
        for (const candidate of message.fragments ?? []) {
          if (!allowed(candidate)) continue;
          const text = normalize(candidate.text),
            count = terms.reduce((n, value) => n + Number(text.includes(value)), 0);
          if (count > bestCount) {
            fragment = candidate;
            bestCount = count;
          }
          if (count === terms.length) break search;
        }
      }
      if (fragment) best.set(id, fragment);
    }
    pending = pending.filter(id => !best.has(id));
    if (!pending.length) break;
  }
  return best;
}

export interface SearchRequest {
  query: string;
  sessions: Session[];
  projects: Project[];
  limit: number;
  offset?: number;
  semantic?: SemanticHit[];
}
export function searchLibrary(
  db: DatabaseSync,
  request: SearchRequest
): { hits: SearchHit[]; total: number; error?: string } {
  const plan = parseQuery(request.query);
  if (plan.error) return { hits: [], total: 0, error: plan.error };
  const names = new Map(request.projects.map(p => [p.id, p.name])),
    offset = request.offset ?? 0,
    limit = Math.min(250, Math.max(1, request.limit));
  const accepted = request.sessions.filter(session =>
    matchesFilters(session, names.get(session.projectID) || '', plan)
  );
  if (!accepted.length) return { hits: [], total: 0 };
  const page = <T>(items: T[]) => items.slice(offset, offset + limit);
  if (!plan.terms.length && !plan.phrases.length) {
    const recent = accepted.toSorted((a, b) => b.updated - a.updated || a.id.localeCompare(b.id));
    return {
      hits: page(recent).map(session => ({ id: session.id, score: 0, source: 'Recent', excerpt: '', terms: [] })),
      total: recent.length,
    };
  }
  const groups = plan.fields ? plan.fields.filter(field => field in BODY_COLUMNS) : Object.keys(BODY_COLUMNS);
  const metaFields = plan.fields ? META_FIELDS.filter(field => plan.fields!.includes(field)) : META_FIELDS;
  const candidates = new Map(accepted.map(session => [session.id, session]));
  const acceptedIDs = new Set(candidates.keys());
  let remaining = acceptedIDs;
  const perTerm: { meta: Map<string, Set<Field>>; body: Map<string, Match> }[] = [];
  const highlighted = new Set(plan.terms);
  // A phrase already requires all of its words. Query it once rather than
  // scanning the same message postings again for each constituent word.
  const quoted = new Set(plan.phrases.flatMap(words));
  const expressions = [
    ...plan.phrases.map(value => ({ value, exact: true })),
    ...[...new Set(plan.terms)].filter(value => !quoted.has(value)).map(value => ({ value, exact: false })),
  ];
  for (const { value, exact } of expressions) {
    if (!remaining.size) break;
    const metaHits = new Map<string, Set<Field>>();
    for (const session of candidates.values()) {
      const info = meta(session, names.get(session.projectID) || ''),
        fields = new Set<Field>();
      for (const field of metaFields)
        if (
          exact
            ? ` ${info.phrases[field]} `.includes(` ${value} `)
            : (info[field as keyof Meta] as string[]).some(word => word.startsWith(value))
        )
          fields.add(field);
      if (fields.size) metaHits.set(session.id, fields);
    }
    let body = groups.length
      ? bodyMatches(db, remaining, exact ? `"${value}"` : term(value), groups)
      : new Map<string, Match>();
    // Typo tolerance only when a longer word matches nothing at all, in metadata or saved text.
    if (
      !exact &&
      !metaHits.size &&
      !body.size &&
      value.length >= 4 &&
      // An exact match outside the intersection still suppresses typo expansion in this scope.
      (!groups.length || remaining.size === acceptedIDs.size || !bodyMatches(db, acceptedIDs, term(value), groups).size)
    ) {
      const max = value.length > 7 ? 2 : 1;
      for (const session of candidates.values()) {
        const info = meta(session, names.get(session.projectID) || ''),
          fields = new Set<Field>();
        for (const field of metaFields)
          for (const word of info[field as keyof Meta] as string[])
            if (word[0] === value[0] && distance(value, word, max) <= max) {
              fields.add(field);
              highlighted.add(word);
            }
        if (fields.size) metaHits.set(session.id, fields);
      }
      const similar = groups.length ? similarTerms(db, value) : [];
      if (similar.length) {
        body = bodyMatches(db, remaining, similar.map(word => `"${word}"`).join(' OR '), groups);
        similar.forEach(word => highlighted.add(word));
      }
    }
    perTerm.push({ meta: metaHits, body });
    remaining = new Set([...remaining].filter(id => metaHits.has(id) || body.has(id)));
  }
  const ranked: { session: Session; tier: number; score: number; fields: Set<Field> }[] = [];
  for (const id of remaining) {
    const session = candidates.get(id)!;
    let score = 0,
      ok = true;
    const fields = new Set<Field>();
    for (const { meta: metaHits, body } of perTerm) {
      const metaMatch = metaHits.get(session.id),
        bodyMatch = body.get(session.id);
      if (!metaMatch && !bodyMatch) {
        ok = false;
        break;
      }
      for (const field of metaMatch ?? []) {
        fields.add(field);
        score += META_BOOST[field] ?? 0;
      }
      if (bodyMatch) {
        score += bodyMatch.score;
        bodyMatch.fields.forEach(field => fields.add(field));
      }
    }
    if (!ok) continue;
    const title = phrase(session.title);
    const tier =
      plan.text && title.includes(plan.text) && metaFields.includes('title')
        ? 5
        : fields.has('title') || fields.has('sessionID')
          ? 4
          : fields.has('files')
            ? 3
            : fields.has('body')
              ? 2
              : 1;
    ranked.push({ session, tier, score, fields });
  }
  ranked.sort(
    (a, b) =>
      b.tier - a.tier ||
      b.score - a.score ||
      b.session.updated - a.session.updated ||
      a.session.id.localeCompare(b.session.id)
  );
  const terms = [...highlighted];
  type Item = (typeof ranked)[number];
  const fromText = (item: Item) => item.fields.has('body') || item.fields.has('files') || item.fields.has('tools');
  /** Excerpts are read for the returned page only. */
  const fragmentsOf = (items: Item[]) =>
    bestFragments(db, items.filter(fromText).map(item => item.session.id), terms, plan);
  const hit = (item: Item, fragments: Map<string, Fragment>): SearchHit => {
    const fragment = fragments.get(item.session.id);
    const source =
      item.tier >= 4
        ? item.fields.has('sessionID') && !item.fields.has('title')
          ? 'Session ID'
          : 'Title'
        : fragment
          ? fragment.kind === 'File'
            ? 'File'
            : fragment.kind === 'Tool'
              ? 'Tool'
              : 'Message'
          : 'Metadata';
    return {
      id: item.session.id,
      score: item.score,
      source,
      excerpt: fragment ? excerpt(fragment.text, terms) : '',
      terms,
    };
  };
  const meaning =
    request.semantic && semanticEligible(plan)
      ? request.semantic
          .filter(value => value.score > SEMANTIC_MIN_SCORE && candidates.has(value.id))
          .slice(0, SEMANTIC_RESULTS)
      : [];
  if (!meaning.length) {
    const items = page(ranked),
      fragments = fragmentsOf(items);
    return { hits: items.map(item => hit(item, fragments)), total: ranked.length };
  }
  // Score-weighted Reciprocal Rank Fusion: exact titles stay first; weak meaning matches trail keyword hits.
  const fused = new Map<
    string,
    { score: number; exact: boolean; keyword?: (typeof ranked)[number]; semantic?: SemanticHit }
  >();
  ranked.forEach((item, i) =>
    fused.set(item.session.id, { score: 1 / (FUSION + i + 1), exact: item.tier === 5, keyword: item })
  );
  meaning.forEach((value, i) => {
    const entry = fused.get(value.id) ?? { score: 0, exact: false };
    fused.set(value.id, {
      ...entry,
      score: entry.score + semanticWeight(value.score) / (FUSION + i + 1),
      semantic: value,
    });
  });
  const order = [...fused].sort(
    ([a, x], [b, y]) => Number(y.exact) - Number(x.exact) || y.score - x.score || a.localeCompare(b)
  );
  const shown = page(order),
    fragments = fragmentsOf(shown.flatMap(([, value]) => (value.keyword ? [value.keyword] : [])));
  return {
    hits: shown.map(([id, value]): SearchHit =>
      value.keyword
        ? { ...hit(value.keyword, fragments), score: value.score }
        : { id, score: value.score, source: 'Similar meaning', excerpt: value.semantic!.excerpt, terms: [] }
    ),
    total: fused.size,
  };
}
