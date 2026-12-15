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
import { databaseGeneration, statement } from './session-rows';
import { injectedBlocks, withoutInjected } from './injected-text';

/**
 * Keyword search over the full-text index of every saved message, plus session
 * metadata. Each term must match somewhere in the session (title, project,
 * directory, model, ID, prompts, replies, tools, or files), as a word prefix.
 * Unscoped multi-word matches that depend on tools need nearby evidence there.
 */
const META_BOOST = { title: 12, sessionID: 12, project: 3, directory: 3, model: 2 };
type MetaField = keyof typeof META_BOOST;
type Field = MetaField | 'files' | 'body' | 'tools';
interface Match {
  score: number;
  fields: Set<Field>;
}
/** Fusion weight of a keyword hit whose only evidence is tool output or injected context. */
const TOOL_ONLY_WEIGHT = 0.25;
/** Keep a tool/system match's words in a short passage, not unrelated log entries. */
const TOOL_NEAR_WORDS = 12;
const META_FIELDS = Object.keys(META_BOOST) as MetaField[];
// FTS columns: prompts, replies, tools, files. Weights mirror the former field boosts.
const BODY_COLUMNS: Record<string, string> = { body: '{prompts replies}', files: '{files}', tools: '{tools}' };
// Spaces delimit normalized tokens: a leading space tests a word prefix,
// both spaces test an exact phrase. Only the typo fallback needs individual words.
const padded = (text: string) => ` ${phrase(text)} `;
const metaCache = new WeakMap<Session, { project: string; fields: Record<MetaField, string> }>();
function meta(session: Session, project: string) {
  const cached = metaCache.get(session);
  if (cached?.project === project) return cached.fields;
  const fields = {
    title: padded(session.title),
    sessionID: padded(session.id),
    project: padded(project),
    directory: padded(session.directory),
    model: padded(session.model),
  };
  metaCache.set(session, { project, fields });
  return fields;
}
/** Quoted for FTS5; terms are already letters and digits only. */
const term = (value: string) => `"${value}"${value.length > 1 ? '*' : ''}`;

function distance(a: string, b: string, max: number) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  let before: number[] | undefined;
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + Number(a[i - 1] !== b[j - 1]));
      // Adjacent swapped letters are one typing error, not two substitutions.
      if (before && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        row[j] = Math.min(row[j], before[j - 2] + 1);
      }
    }
    if (Math.min(...row) > max) return max + 1;
    before = previous;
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
  const generation = databaseGeneration(db);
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
  // A scoped MATCH already identifies the field. Only unscoped hits need column evidence.
  const scores = 'bm25(search_sessions, 1.0, 1.0, 0.6, 5.0) AS score' + (groups.length === 1 ? '' : `,
    bm25(search_sessions, 1, 1, 0, 0) AS body, bm25(search_sessions, 0, 0, 1, 0) AS tools,
    bm25(search_sessions, 0, 0, 0, 1) AS files`);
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
    if (groups.length === 1) fields.add(groups[0] as Field);
    else {
      if (row.body) fields.add('body');
      if (row.tools) fields.add('tools');
      if (row.files) fields.add('files');
    }
    if (previous) previous.score = Math.max(previous.score, -Number(row.score));
    else matches.set(id, { score: -Number(row.score), fields });
  }
  return matches;
}

interface RankedMatch extends Match {
  session: Session;
  tier: number;
  nearby: boolean;
}

/** Proximity is a yes/no test, not a relevance score. Scan only the columns
 * strong enough to qualify each tier, without fetching document lengths for BM25. */
function markNearby(db: DatabaseSync, matches: Map<string, RankedMatch>, expression: string) {
  const scopes = new Map<string, Set<string>>();
  for (const [id, item] of matches) {
    if (item.tier >= 4) continue; // Metadata already outranks every message column.
    const columns = item.tier === 0 ? 'tools' : item.tier === 3 ? 'files' : 'prompts replies files';
    let wanted = scopes.get(columns);
    if (!wanted) scopes.set(columns, wanted = new Set());
    wanted.add(id);
  }
  if (!scopes.size) return;
  const ranges = messageRanges(db);
  const query = ranges
    ? statement(db, 'SELECT rowid FROM search_sessions WHERE search_sessions MATCH ?')
    : statement(db, `SELECT m.session_id FROM search_sessions JOIN messages m ON m.rowid=search_sessions.rowid
        WHERE search_sessions MATCH ?`);
  for (const [columns, wanted] of scopes) {
    for (const row of query.iterate(`{${columns}}: (${expression})`)) {
      const id = ranges ? sessionOf(ranges, Number(row.rowid)) : String(row.session_id);
      if (id === undefined || !wanted.delete(id)) continue;
      matches.get(id)!.nearby = true;
      if (!wanted.size) break;
    }
  }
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
      `SELECT f.rowid AS id FROM search_sessions f CROSS JOIN messages m ON m.rowid = f.rowid
      WHERE search_sessions MATCH ? AND f.rowid BETWEEN ? AND ? AND m.session_id = ? ORDER BY f.rowid DESC LIMIT ${EXCERPT_MESSAGES}`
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
  for (const row of statement(db, 'SELECT rowid FROM search_sessions WHERE search_sessions MATCH ? ORDER BY rowid DESC').iterate(expression)) {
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

/** Text groups in order of evidence strength: the conversation, then paths, then tool output and injected context. */
const EVIDENCE: Field[] = ['body', 'files', 'tools'];
interface Passage {
  text: string;
  kind: Fragment['kind'];
  injected: boolean;
}
/**
 * A fragment's text in one column group, split as the indexer splits it: system
 * messages and tagged blocks inside a user message are indexed with tools. Without
 * a group, the whole fragment: libraries indexed before that split still hold
 * injected text with the conversation.
 */
function groupText(group: Field | undefined, fragment: Fragment, message: ImportedMessage): Passage | undefined {
  const system = message.role === 'system',
    whole = { text: fragment.text, kind: fragment.kind, injected: system };
  if (!group) return whole;
  if (fragment.kind === 'File') return group === 'files' ? whole : undefined;
  if (group === 'files') return undefined;
  if (fragment.kind === 'Tool' || system) return group === 'tools' ? whole : undefined;
  if (fragment.kind === 'Assistant') return group === 'body' ? whole : undefined;
  const text = group === 'body' ? withoutInjected(fragment.text, '\n') : injectedBlocks(fragment.text).join('\n');
  return text.trim() ? { text, kind: fragment.kind, injected: group === 'tools' } : undefined;
}
/**
 * Best matching saved passage of each session, from the strongest text group it
 * matched in: a prompt or reply before a path, and a path before tool output.
 * Within a group, a message with every term comes before one with some.
 */
function bestPassages(db: DatabaseSync, items: { id: string; fields: Set<Field> }[], terms: string[], nearby?: string) {
  const best = new Map<string, Passage>();
  if (!terms.length || !items.length) return best;
  const read = statement(db, 'SELECT data FROM messages WHERE rowid=? AND session_id=?');
  const expressions = [...(nearby ? [nearby] : []), terms.map(term).join(' AND ')];
  if (terms.length > 1) expressions.push(terms.map(term).join(' OR '));
  for (const group of [...EVIDENCE, undefined])
    for (const expression of expressions) {
      const ids = items.filter(item => (!group || item.fields.has(group)) && !best.has(item.id)).map(item => item.id);
      if (!ids.length) continue;
      const matches = matchingMessages(db, ids, group ? `${BODY_COLUMNS[group]}: (${expression})` : expression);
      for (const id of ids) {
        let passage: Passage | undefined,
          bestCount = 0;
        search: for (const rowid of matches.get(id) ?? []) {
          const row = read.get(rowid, id);
          if (!row) continue;
          const message = JSON.parse(String(row.data)) as ImportedMessage;
          for (const fragment of message.fragments ?? []) {
            const candidate = groupText(group, fragment, message);
            if (!candidate) continue;
            const text = normalize(candidate.text),
              count = terms.reduce((n, value) => n + Number(text.includes(value)), 0);
            if (count > bestCount) {
              passage = candidate;
              bestCount = count;
            }
            if (count === terms.length) break search;
          }
        }
        if (passage) best.set(id, passage);
      }
    }
  return best;
}

function metadataMatches(candidates: Map<string, Session>, names: Map<string, string>, fields: MetaField[],
  value: string, exact: boolean, fuzzy?: Set<string>) {
  const hits = new Map<string, MetaField[]>();
  if (!fields.length) return hits;
  const needle = exact ? ` ${value} ` : ` ${value}`;
  const max = value.length > 7 ? 2 : 1;
  for (const session of candidates.values()) {
    const info = meta(session, names.get(session.projectID) || '');
    let matched: MetaField[] | undefined;
    for (const field of fields) {
      if (!fuzzy) {
        if (info[field].includes(needle)) (matched ??= []).push(field);
        continue;
      }
      let found = false;
      for (const word of info[field].split(' ')) {
        if (word[0] !== value[0] || distance(value, word, max) > max) continue;
        fuzzy.add(word);
        found = true;
      }
      if (found) (matched ??= []).push(field);
    }
    if (matched) hits.set(session.id, matched);
  }
  return hits;
}

/** A prefix can match unrelated prose ("plane" → "planet"). Allow one
 * correction when the rest of a short query independently anchors the title.
 * Don't expand the corrected word across the whole transcript index. */
function titleCorrections(candidates: Map<string, Session>, names: Map<string, string>, plan: Plan) {
  const byTerm = new Map<string, Map<string, string>>();
  const terms = [...new Set(plan.terms)];
  if (plan.phrases.length || (plan.fields && !plan.fields.includes('title')) ||
    terms.length < 2 || terms.length > 5 || !terms.some(term => term.length >= 5)) return byTerm;
  for (const session of candidates.values()) {
    const title = meta(session, names.get(session.projectID) || '').title;
    let missing: string | undefined, anchored = false;
    for (const term of terms) {
      if (title.includes(` ${term}`)) {
        if (term.length >= 4) anchored = true;
      } else if (missing || term.length < 5 || !/^\p{L}+$/u.test(term)) {
        missing = undefined;
        break;
      } else missing = term;
    }
    if (!missing || !anchored) continue;
    const typo = missing;
    const word = title.split(' ').find(w => w[0] === typo[0] && !terms.includes(w) && distance(typo, w, 1) === 1);
    if (!word) continue;
    let corrections = byTerm.get(typo);
    if (!corrections) byTerm.set(typo, corrections = new Map());
    corrections.set(session.id, word);
  }
  return byTerm;
}

// A title match for one word must not promote another word's weaker evidence.
function addEvidence(item: RankedMatch, metadata: MetaField[] | undefined, body: Match | undefined) {
  let tier = 0;
  if (metadata) {
    tier = metadata.includes('title') || metadata.includes('sessionID') ? 4 : 1;
    for (const field of metadata) {
      item.fields.add(field);
      item.score += META_BOOST[field];
    }
  }
  if (body) {
    tier = Math.max(tier, body.fields.has('files') ? 3 : body.fields.has('body') ? 2 : 0);
    item.score += body.score;
    for (const field of body.fields) item.fields.add(field);
  }
  item.tier = Math.min(item.tier, tier);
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
  const candidates = new Map(accepted.map(session => [session.id, session]));
  const keywords = rankKeywords(db, candidates, names, plan);
  const meaning = request.semantic && semanticEligible(plan)
    ? request.semantic.filter(value => value.score > SEMANTIC_MIN_SCORE && candidates.has(value.id)).slice(0, SEMANTIC_RESULTS)
    : [];
  return searchPage(db, keywords, meaning, page, plan.terms.length);
}

function rankKeywords(db: DatabaseSync, candidates: Map<string, Session>, names: Map<string, string>, plan: Plan) {
  const groups = plan.fields ? plan.fields.filter(field => field in BODY_COLUMNS) : Object.keys(BODY_COLUMNS);
  const metaFields = plan.fields ? META_FIELDS.filter(field => plan.fields!.includes(field)) : META_FIELDS;
  const acceptedIDs = new Set(candidates.keys());
  const remaining = new Set(acceptedIDs);
  const matches = new Map<string, RankedMatch>();
  const highlighted = new Set(plan.terms);
  const corrections = titleCorrections(candidates, names, plan);
  // A phrase already requires all of its words. Query it once rather than
  // scanning the same message postings again for each constituent word.
  const quoted = new Set(plan.phrases.flatMap(words));
  const expressions = [
    ...plan.phrases.map(value => ({ value, exact: true })),
    ...[...new Set(plan.terms)].filter(value => !quoted.has(value)).map(value => ({ value, exact: false })),
  ];
  const nearby = expressions.length > 1
    ? `NEAR(${expressions.map(({ value, exact }) => exact ? `"${value}"` : term(value)).join(' ')}, ${TOOL_NEAR_WORDS})`
    : undefined;
  for (const { value, exact } of expressions) {
    if (!remaining.size) break;
    let metaHits = metadataMatches(candidates, names, metaFields, value, exact);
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
      metaHits = metadataMatches(candidates, names, metaFields, value, false, highlighted);
      const similar = groups.length ? similarTerms(db, value) : [];
      if (similar.length) {
        body = bodyMatches(db, remaining, similar.map(word => `"${word}"`).join(' OR '), groups);
        similar.forEach(word => highlighted.add(word));
      }
    }
    for (const [id, word] of corrections.get(value) ?? []) {
      const fields = metaHits.get(id) ?? [];
      if (!fields.includes('title')) metaHits.set(id, [...fields, 'title']);
      highlighted.add(word);
    }
    // Intersect and accumulate immediately. Retain one score per session, not
    // all of the posting lists for every word in the query.
    for (const id of remaining) {
      const metaMatch = metaHits.get(id), bodyMatch = body.get(id);
      if (!metaMatch && !bodyMatch) {
        remaining.delete(id);
        matches.delete(id);
        continue;
      }
      let item = matches.get(id);
      if (!item) {
        item = { session: candidates.get(id)!, score: 0, fields: new Set(), tier: 4, nearby: false };
        matches.set(id, item);
      }
      addEvidence(item, metaMatch, bodyMatch);
    }
  }
  const title = plan.text && metaFields.includes('title') ? ` ${plan.text} ` : undefined;
  if (title) for (const item of matches.values()) {
    if (meta(item.session, names.get(item.session.projectID) || '').title.includes(title)) item.tier = 5;
  }
  // Explicit field searches retain session-wide AND matching, including typo fallback.
  if (!plan.fields && nearby) markNearby(db, matches, nearby);
  const ranked: RankedMatch[] = [];
  for (const item of matches.values()) {
    if (item.tier === 0) {
      if (!plan.fields && nearby && !item.nearby) continue;
      // Excerpt the qualifying tool passage rather than an isolated stronger word.
      item.fields.clear();
      item.fields.add('tools');
    }
    ranked.push(item);
  }
  ranked.sort(
    (a, b) =>
      b.tier - a.tier ||
      Number(b.nearby) - Number(a.nearby) ||
      b.score - a.score ||
      b.session.updated - a.session.updated ||
      a.session.id.localeCompare(b.session.id)
  );
  return { ranked, terms: [...highlighted], nearby };
}

function sourceOf(item: RankedMatch, passage?: Passage): SearchHit['source'] {
  if (item.tier >= 4) return item.fields.has('sessionID') && !item.fields.has('title') ? 'Session ID' : 'Title';
  if (!passage) return 'Metadata';
  if (passage.injected) return 'System';
  if (passage.kind === 'File' || passage.kind === 'Tool') return passage.kind;
  return 'Message';
}

function searchPage(db: DatabaseSync, keywords: ReturnType<typeof rankKeywords>, meaning: SemanticHit[],
  page: <T>(items: T[]) => T[], termCount: number) {
  const { ranked, terms, nearby } = keywords;
  /** Excerpts are read for the returned page only. */
  const passagesOf = (items: RankedMatch[]) =>
    bestPassages(db, items.map(item => ({ id: item.session.id, fields: item.fields })), terms, nearby);
  const hit = (item: RankedMatch, passages: Map<string, Passage>): SearchHit => {
    const passage = passages.get(item.session.id);
    return {
      id: item.session.id,
      score: item.score,
      source: sourceOf(item, passage),
      excerpt: passage ? excerpt(passage.text, terms) : '',
      terms,
    };
  };
  if (!meaning.length) {
    const items = page(ranked),
      passages = passagesOf(items);
    return { hits: items.map(item => hit(item, passages)), total: ranked.length };
  }
  // Score-weighted Reciprocal Rank Fusion: exact titles stay first; weak meaning matches trail keyword hits,
  // and a meaning match can rise above sessions that matched only in tool output or injected context.
  const fused = new Map<
    string,
    { score: number; exact: boolean; keyword?: RankedMatch; semantic?: SemanticHit }
  >();
  // In sentence-length queries, common words scattered over a long transcript
  // are weak evidence. Keep full credit for a title, path or compact passage.
  const conversational = termCount >= 6 && meaning.some(hit => semanticWeight(hit.score) >= 0.65);
  ranked.forEach((item, i) => {
    const weight = conversational && !item.nearby && item.tier < 3 ? 0.1
      : item.tier === 0 ? TOOL_ONLY_WEIGHT : 1;
    fused.set(item.session.id, {
      score: weight / (FUSION + i + 1),
      exact: item.tier === 5,
      keyword: item,
    });
  });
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
    passages = passagesOf(shown.flatMap(([, value]) => (value.keyword ? [value.keyword] : [])));
  return {
    hits: shown.map(([id, value]): SearchHit =>
      value.keyword && !(value.keyword.tier === 0 && value.semantic && semanticWeight(value.semantic.score) > TOOL_ONLY_WEIGHT)
        ? { ...hit(value.keyword, passages), score: value.score }
        : { id, score: value.score, source: 'Similar meaning', excerpt: value.semantic!.excerpt, terms: [] }
    ),
    total: fused.size,
  };
}
