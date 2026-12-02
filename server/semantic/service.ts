import { rm } from 'node:fs/promises';
import type { Session } from '@sessiongraph/core/types';
import { sessionEnd } from '@sessiongraph/core/layout';
import type { SessionGraphStore } from '../store';
import type { SemanticHit, SemanticStatus } from '../../src/search/types';
import { MODEL, MODEL_BYTES, MODEL_KEY, documentText, downloadModel, modelDirectory, modelReady, queryText } from './model';
import { chunkPrompts, semanticVersion, sessionPrompts, vectorsMatch } from './text';
import { centroid, dot, fromBlob, nearestTopic, toBlob, topicCount } from './vectors';
import { WorkerEngine, type SemanticEngine } from './engine';

// Batches of 8 keep throughput while bounding how long a query waits behind indexing.
// Constellation overlay: strong pairs only, capped per session to keep the map legible.
const LINK_THRESHOLD = 0.75, LINKS_PER_SESSION = 8;
const TOPIC_DIMENSIONS = 256, WINDOW = 32, BATCH = 8, SIMILAR_MIN_SCORE = 0.55;
interface Settings { enabled?: boolean; paused?: boolean }
interface TopicState { model: string; centroids: string[]; labels: string[]; links?: boolean; at?: number; pending?: number }
interface Entry { chunks: Float32Array[]; texts: string[]; vector: Float32Array }
interface Progress { state?: SemanticStatus['state']; indexed?: number; total?: number; download?: SemanticStatus['download']; etaSeconds?: number; error?: string }
export interface SemanticOptions { engine?: () => SemanticEngine; fetch?: typeof fetch; interval?: number }

const clip = (text: string, length = 240) => text.length > length ? `${text.slice(0, length).trimEnd()}…` : text;
const encode = (vector: Float32Array) => toBlob(vector).toString('base64');
const decode = (text: string) => fromBlob(Buffer.from(text, 'base64'));

/**
 * Opt-in local embeddings over saved prompts. Indexing runs only when enabled in
 * the app; import never calls it. Vectors are derived data: deleting them keeps history.
 */
export class SemanticService {
  readonly directory?: string;
  private engine?: SemanticEngine;
  /** Searches use their own small worker so they never wait behind an indexing batch. */
  private queryEngine?: SemanticEngine;
  private cache?: { key: string; entries: Map<string, Entry> };
  private queries = new Map<string, Float32Array>();
  private progress: Progress = {};
  private loop?: Promise<void>;
  private wake?: () => void;
  private controller?: AbortController;
  private closed = false;
  constructor(readonly store: SessionGraphStore, private options: SemanticOptions = {}) {
    this.directory = store.path === ':memory:' ? undefined : modelDirectory(store.path);
  }
  settings(): Settings { return this.store.setting<Settings>('semantic') || {}; }
  get enabled() { return this.settings().enabled === true; }
  private modelAvailable() { return Boolean(this.options.engine) || Boolean(this.directory && modelReady(this.directory)); }
  private engineFor() { return this.engine ??= this.options.engine?.() ?? new WorkerEngine(this.directory!); }
  private queryEngineFor() { return this.queryEngine ??= this.options.engine?.() ?? new WorkerEngine(this.directory!, 300_000, 4); }
  private count() { return Number(this.store.db.prepare('SELECT COUNT(*) AS n FROM semantic_sessions WHERE model=? AND chunks>0').get(MODEL_KEY)!.n); }
  /** Queries work in any process once vectors exist; only the app backend writes them. */
  ready() { return this.enabled && this.modelAvailable() && this.count() > 0; }
  private versions() { return new Map(this.store.db.prepare('SELECT session_id, version FROM semantic_sessions').all().map((row) => [String(row.session_id), String(row.version)])); }
  /**
   * Top-level conversations only. Subagent runs and provider sessions recorded
   * under an app thread repeat prompts the parent or thread already holds. A
   * claimed provider session stays out even before its thread finishes importing.
   */
  private sessions() {
    const claimed = new Set(this.store.db.prepare(`SELECT DISTINCT j.value AS id FROM sessions s, json_each(s.metadata, '$.linkedSessionIDs') j
      WHERE s.source='t3-code' AND json_valid(s.metadata)`).all().map((row) => String(row.id)));
    return this.store.library([], false).sessions.filter((s) => !claimed.has(s.id) && (!s.parentID || Boolean(s.forkID)));
  }
  /** Drop vectors, topics and links of sessions that are no longer indexed. History is untouched. */
  private prune(keep: ReadonlySet<string>) {
    const stale = [...this.versions().keys()].filter((id) => !keep.has(id));
    if (!stale.length) return;
    const db = this.store.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const vectors = db.prepare('DELETE FROM semantic_sessions WHERE session_id=?'), topic = db.prepare('DELETE FROM semantic_topics WHERE session_id=?'), links = db.prepare('DELETE FROM semantic_links WHERE a=? OR b=?');
      for (const id of stale) { vectors.run(id); topic.run(id); links.run(id, id); }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    this.cache = undefined;
  }
  private coverageCache?: { at: number; value: { indexed: number; total: number } };
  /** Status polls stay cheap: counting coverage parses every session's metadata. */
  private coverage() {
    if (this.coverageCache && performance.now() - this.coverageCache.at < 15_000) return this.coverageCache.value;
    const sessions = this.sessions(), versions = this.versions();
    const value = { indexed: sessions.filter((s) => versions.get(s.id) === semanticVersion(s)).length, total: sessions.length };
    this.coverageCache = { at: performance.now(), value };
    return value;
  }
  status(): SemanticStatus {
    const settings = this.settings(), downloaded = this.modelAvailable();
    const counts = this.progress.total !== undefined ? { indexed: this.progress.indexed!, total: this.progress.total }
      : settings.enabled ? this.coverage() : { indexed: this.count(), total: Number(this.store.db.prepare('SELECT COUNT(*) AS n FROM sessions').get()!.n) };
    const topics = Number(this.store.db.prepare('SELECT COUNT(DISTINCT topic) AS n FROM semantic_topics').get()!.n);
    const state: SemanticStatus['state'] = !settings.enabled ? 'off' : this.progress.error ? 'error' : settings.paused ? 'paused'
      : this.progress.state ?? (downloaded && counts.indexed >= counts.total ? 'ready' : 'indexing');
    return { enabled: settings.enabled === true, paused: settings.paused === true, state, indexed: counts.indexed, total: counts.total, topics,
      model: { name: MODEL.name, license: MODEL.license, bytes: MODEL_BYTES, downloaded },
      ...(state === 'downloading' && this.progress.download ? { download: this.progress.download } : {}),
      ...(state === 'indexing' && this.progress.etaSeconds !== undefined ? { etaSeconds: this.progress.etaSeconds } : {}),
      ...(state === 'error' ? { error: this.progress.error } : {}) };
  }

  configure(change: Settings) {
    const next = { ...this.settings(), ...change };
    this.store.setting('semantic', next);
    this.progress.error = undefined;
    if (next.enabled && !next.paused) this.start();
    else this.stop();
    return this.status();
  }
  /** Delete vectors, topics and model files. Imported history is untouched. */
  async clear() {
    this.store.setting('semantic', { enabled: false });
    this.stop();
    await this.loop;
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      this.store.db.exec("DELETE FROM semantic_links; DELETE FROM semantic_topics; DELETE FROM semantic_sessions; DELETE FROM settings WHERE key='semanticTopics';");
      this.store.db.exec('COMMIT');
    } catch (error) { this.store.db.exec('ROLLBACK'); throw error; }
    this.cache = undefined; this.coverageCache = undefined; this.queries.clear(); this.progress = {};
    this.engine?.close(); this.queryEngine?.close(); this.engine = this.queryEngine = undefined;
    if (this.directory) await rm(this.directory, { recursive: true, force: true });
    return this.status();
  }
  start() {
    if (this.closed || !this.enabled || this.settings().paused) return;
    if (this.loop) { this.wake?.(); return; }
    this.loop = this.run().finally(() => { this.loop = undefined; });
  }
  private stop() { this.controller?.abort(); this.wake?.(); }
  close() { this.closed = true; this.stop(); this.engine?.close(); this.queryEngine?.close(); this.engine = this.queryEngine = undefined; }
  /** Settles when the current indexing loop stops (tests and shutdown). */
  idle() { return this.loop ?? Promise.resolve(); }

  private sleep(ms: number) {
    return new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); this.wake = undefined; resolve(); };
      const timer = setTimeout(done, ms); timer.unref?.();
      this.wake = done;
    });
  }
  private async run() {
    while (!this.closed && this.enabled && !this.settings().paused) {
      const controller = this.controller = new AbortController();
      try {
        if (!this.modelAvailable()) {
          this.progress = { state: 'downloading', download: { received: 0, total: MODEL_BYTES } };
          await downloadModel(this.directory!, (received, total) => { this.progress.download = { received, total }; }, controller.signal, this.options.fetch);
        }
        const changed = await this.index(controller.signal);
        // New or refreshed sessions join topics and links incrementally; a full re-cluster
        // runs only when topics are missing, a tenth of the library changed, or daily.
        if (!controller.signal.aborted && (this.topicsStale() || changed.length && this.reclusterDue(changed.length))) await this.recluster();
        else if (!controller.signal.aborted && changed.length) this.refresh(changed);
      } catch (error) {
        if (controller.signal.aborted) continue;
        this.progress = { state: 'error', error: error instanceof Error ? error.message : 'Semantic indexing failed.' };
        await this.sleep(60_000);
        this.progress = {};
        continue;
      }
      if (this.options.interval === 0) break;
      await this.sleep(this.options.interval ?? 30_000);
    }
    this.progress = {};
  }

  /** Embed new or changed sessions, most recent activity first, in small resumable windows. */
  private async index(signal: AbortSignal) {
    const sessions = this.sessions().sort((a, b) => sessionEnd(b) - sessionEnd(a));
    this.prune(new Set(sessions.map((s) => s.id)));
    const versions = this.versions();
    const pending = sessions.filter((s) => versions.get(s.id) !== semanticVersion(s));
    let indexed = sessions.length - pending.length, next = 0;
    const changed: string[] = [];
    const started = performance.now();
    this.progress = { state: pending.length ? 'indexing' : 'ready', indexed, total: sessions.length };
    while (next < pending.length && !signal.aborted) {
      const window: { session: Session; chunks: string[]; prompts: number }[] = [], rekey: typeof window = [];
      for (let size = 0; next < pending.length && size < WINDOW;) {
        const session = pending[next++], prompts = sessionPrompts(this.store.db, session.id);
        const item = { session, ...chunkPrompts(session.title, prompts) };
        // Re-imports that leave the title and prompts alone (app updates, new replies) reuse saved vectors.
        if (vectorsMatch(this.store.db, session.id, session.title, prompts)) rekey.push(item);
        else { window.push(item); size += item.chunks.length; }
      }
      this.rekey(rekey);
      indexed += rekey.length;
      const jobs = window.flatMap((item, at) => item.chunks.map((text, chunk) => ({ at, chunk, input: documentText(item.session.title, text) })))
        .sort((a, b) => a.input.length - b.input.length);
      const vectors = new Map<string, Float32Array>();
      for (let start = 0; start < jobs.length && !signal.aborted; start += BATCH) {
        const batch = jobs.slice(start, start + BATCH);
        (await this.engineFor().embed(batch.map((job) => job.input))).forEach((vector, i) => vectors.set(`${batch[i].at}:${batch[i].chunk}`, vector));
      }
      if (signal.aborted) break;
      if (window.length) { changed.push(...this.write(window, vectors)); indexed += window.length; }
      const elapsed = (performance.now() - started) / 1000;
      this.progress = { state: 'indexing', indexed, total: sessions.length, etaSeconds: Math.round((pending.length - next) * elapsed / next) };
    }
    this.progress = { state: signal.aborted ? this.progress.state : 'ready', indexed, total: sessions.length };
    this.coverageCache = undefined;
    return changed;
  }
  /** Record the current version for sessions whose embedded text is unchanged. */
  private rekey(items: { session: Session; prompts: number }[]) {
    if (!items.length) return;
    const db = this.store.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const update = db.prepare('UPDATE semantic_sessions SET version=?, prompts=? WHERE session_id=?');
      for (const { session, prompts } of items) {
        const current = this.store.getSession(session.id);
        if (current && semanticVersion(current) === semanticVersion(session)) update.run(semanticVersion(session), prompts, session.id);
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  private write(window: { session: Session; chunks: string[]; prompts: number }[], vectors: Map<string, Float32Array>) {
    const db = this.store.db, written: string[] = [];
    db.exec('BEGIN IMMEDIATE');
    try {
      const remove = db.prepare('DELETE FROM semantic_sessions WHERE session_id=?');
      const session = db.prepare('INSERT INTO semantic_sessions (session_id,version,model,chunks,prompts) VALUES (?,?,?,?,?)');
      const chunk = db.prepare('INSERT INTO semantic_chunks (session_id,chunk,text,vector) VALUES (?,?,?,?)');
      window.forEach((item, at) => {
        // A refresh or purge during inference wins; that session is redone next pass.
        const current = this.store.getSession(item.session.id);
        if (!current || semanticVersion(current) !== semanticVersion(item.session)) return;
        written.push(item.session.id);
        remove.run(item.session.id);
        session.run(item.session.id, semanticVersion(item.session), MODEL_KEY, item.chunks.length, item.prompts);
        item.chunks.forEach((text, i) => chunk.run(item.session.id, i, text, toBlob(vectors.get(`${at}:${i}`)!)));
      });
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    // SQLite can reuse a deleted top rowid, leaving the fingerprint unchanged.
    if (written.length) this.cache = undefined;
    return written;
  }

  private entries() {
    const fingerprint = this.store.db.prepare('SELECT COUNT(*) AS n, TOTAL(rowid) AS r, MAX(rowid) AS m FROM semantic_sessions WHERE model=?').get(MODEL_KEY)!;
    const key = `${fingerprint.n}:${fingerprint.r}:${fingerprint.m}`;
    if (this.cache?.key === key) return this.cache.entries;
    const entries = new Map<string, Entry>();
    for (const row of this.store.db.prepare(`SELECT c.session_id AS id, c.text, c.vector FROM semantic_chunks c
      JOIN semantic_sessions s ON s.session_id=c.session_id WHERE s.model=? ORDER BY c.session_id, c.chunk`).iterate(MODEL_KEY)) {
      const id = String(row.id);
      const entry = entries.get(id) ?? { chunks: [], texts: [], vector: new Float32Array() };
      entry.chunks.push(fromBlob(row.vector as Uint8Array)); entry.texts.push(String(row.text));
      entries.set(id, entry);
    }
    for (const entry of entries.values()) entry.vector = centroid(entry.chunks);
    this.cache = { key, entries };
    return entries;
  }
  /** Load the model before the first query; WASM also compiles kernels on its first few runs. */
  warm() {
    if (!this.ready() || this.warming) return;
    this.entries();
    // WASM compiles kernels per input length on first use, so warm a few typical query lengths.
    const queries = ['warm up', 'payment links for enrollment', 'cómo cobrar automáticamente a clientes con tarjeta guardada en el portal', 'find the past session where we updated monthly tuition charges for a customer and fixed a database collation error in the migration script'];
    this.warming = queries.reduce((chain, query) => chain.then(() => this.queryEngineFor().embed([queryText(query)]).then(() => {})), Promise.resolve())
      .then(() => this.search('warm up the semantic search index')).then(() => {}, () => {}).finally(() => { this.warming = undefined; });
  }
  private warming?: Promise<void>;
  /** Rank sessions by their closest prompt chunk. Unfiltered; callers apply filters and scope. */
  async search(text: string, limit = 200): Promise<SemanticHit[]> {
    const query = text.replace(/\s+/g, ' ').trim().slice(0, 300);
    if (!query || !this.ready()) return [];
    let vector = this.queries.get(query);
    if (!vector) {
      [vector] = await this.queryEngineFor().embed([queryText(query)]);
      if (this.queries.size >= 32) this.queries.delete(this.queries.keys().next().value!);
      this.queries.set(query, vector);
    }
    const hits: SemanticHit[] = [];
    for (const [id, entry] of this.entries()) {
      let score = -1, best = 0;
      entry.chunks.forEach((chunk, i) => { const s = dot(vector, chunk); if (s > score) { score = s; best = i; } });
      hits.push({ id, score, excerpt: clip(entry.texts[best]) });
    }
    return hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, limit);
  }
  /** Sessions with similar prompts. Similarity is never ancestry; callers exclude recorded links. */
  similar(id: string, exclude: ReadonlySet<string> = new Set(), limit = 8) {
    if (!this.enabled) return [];
    const entries = this.entries(), target = entries.get(id);
    if (!target) return [];
    return [...entries].flatMap(([other, entry]) => other === id || exclude.has(other) ? [] : [{ id: other, score: dot(target.vector, entry.vector) }])
      .filter((hit) => hit.score >= SIMILAR_MIN_SCORE).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, limit);
  }
  /** Strong pairs for the map's constellation overlay, computed after each indexing pass. */
  links(): [string, string, number][] {
    if (!this.enabled) return [];
    return this.store.db.prepare('SELECT a, b, score FROM semantic_links ORDER BY score DESC').all().map((row) => [String(row.a), String(row.b), Math.round(Number(row.score) * 1000) / 1000]);
  }
  /** Attach saved topic labels for the map's Topic grouping. */
  annotate(sessions: Session[]) {
    if (!this.enabled) return sessions;
    const topics = new Map(this.store.db.prepare('SELECT session_id, topic, label FROM semantic_topics').all().map((row) => [String(row.session_id), { id: String(row.topic), label: String(row.label) }]));
    return topics.size ? sessions.map((session) => topics.has(session.id) ? { ...session, topic: topics.get(session.id) } : session) : sessions;
  }

  private reclusterDue(changed: number) {
    const saved = this.store.setting<TopicState>('semanticTopics');
    return !saved?.at || Date.now() - saved.at > 86_400_000 || (saved.pending ?? 0) + changed >= Math.max(50, this.count() * .1);
  }
  /** Cheap update for a few changed sessions: nearest saved topic and fresh similarity links. */
  private refresh(ids: string[]) {
    const saved = this.store.setting<TopicState>('semanticTopics'), entries = this.entries();
    const sessions = new Map(this.sessions().map((s) => [s.id, s]));
    const centroids = saved?.model === MODEL_KEY ? saved.centroids.map(decode) : [];
    const related = (a?: Session, b?: Session) => !!a && !!b && (a.parentID === b.id || b.parentID === a.id || a.forkID === b.id || b.forkID === a.id);
    const db = this.store.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const topic = db.prepare('INSERT OR REPLACE INTO semantic_topics (session_id, topic, label) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM sessions WHERE id=?)');
      const unlink = db.prepare('DELETE FROM semantic_links WHERE a=? OR b=?');
      const link = db.prepare('INSERT OR REPLACE INTO semantic_links (a, b, score) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM sessions WHERE id=?) AND EXISTS (SELECT 1 FROM sessions WHERE id=?)');
      for (const id of ids) {
        const entry = entries.get(id);
        unlink.run(id, id);
        if (!entry || !sessions.has(id)) continue;
        if (centroids.length) { const t = nearestTopic(centroid(entry.chunks, TOPIC_DIMENSIONS), centroids); topic.run(id, t, saved!.labels[t], id); }
        const matches: [string, number][] = [];
        for (const [other, candidate] of entries) {
          if (other === id || !sessions.has(other) || related(sessions.get(id), sessions.get(other))) continue;
          const score = dot(entry.vector, candidate.vector);
          if (score >= LINK_THRESHOLD) matches.push([other, score]);
        }
        for (const [other, score] of matches.sort((a, b) => b[1] - a[1]).slice(0, LINKS_PER_SESSION)) { const [a, b] = [id, other].sort(); link.run(a, b, score, a, b); }
      }
      if (saved) this.store.setting('semanticTopics', { ...saved, pending: (saved.pending ?? 0) + ids.length });
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  private topicsStale() {
    const saved = this.store.setting<TopicState>('semanticTopics');
    // Libraries indexed before constellations existed also need their strong pairs.
    return this.count() > 0 && (saved?.model !== MODEL_KEY || !saved.links);
  }
  /** Re-cluster root sessions, warm-started from previous centroids so topics stay put. */
  private async recluster() {
    const entries = this.entries();
    const sessions = new Map(this.sessions().map((s) => [s.id, s]));
    const prompts = new Map(this.store.db.prepare('SELECT session_id, prompts FROM semantic_sessions').all().map((row) => [String(row.session_id), Number(row.prompts)]));
    const ids = [...entries.keys()].filter((id) => sessions.has(id));
    const clustered = ids.map((id) => { const s = sessions.get(id)!; return !s.parentID && !s.forkID && (prompts.get(id) ?? 0) > 0; });
    const k = topicCount(clustered.filter(Boolean).length);
    const saved = this.store.setting<TopicState>('semanticTopics');
    const result = k ? await this.engineFor().cluster({
      vectors: ids.map((id) => centroid(entries.get(id)!.chunks, TOPIC_DIMENSIONS)), clustered, k,
      texts: ids.map((id) => `${sessions.get(id)!.title}\n${entries.get(id)!.texts[0]}`),
      previous: saved?.model === MODEL_KEY ? saved.centroids.map(decode) : [],
    }) : { assignments: new Int32Array(), centroids: [], labels: [] };
    // Recorded relationships are drawn as forks/children; never duplicate them as similarity.
    const related = (a: Session, b: Session) => a.parentID === b.id || b.parentID === a.id || a.forkID === b.id || b.forkID === a.id;
    const pairs = (await this.engineFor().pairs(ids.map((id) => entries.get(id)!.vector), LINK_THRESHOLD, LINKS_PER_SESSION))
      .filter(([i, j]) => !related(sessions.get(ids[i])!, sessions.get(ids[j])!));
    const db = this.store.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('DELETE FROM semantic_topics; DELETE FROM semantic_links');
      const link = db.prepare('INSERT OR IGNORE INTO semantic_links (a, b, score) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM sessions WHERE id=?) AND EXISTS (SELECT 1 FROM sessions WHERE id=?)');
      for (const [i, j, score] of pairs) { const [a, b] = [ids[i], ids[j]].sort(); link.run(a, b, score, a, b); }
      const insert = db.prepare('INSERT INTO semantic_topics (session_id, topic, label) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM sessions WHERE id=?)');
      ids.forEach((id, i) => { const topic = result.assignments[i]; if (k && topic >= 0) insert.run(id, topic, result.labels[topic], id); });
      this.store.setting('semanticTopics', { model: MODEL_KEY, centroids: result.centroids.map(encode), labels: result.labels, links: true, at: Date.now(), pending: 0 } satisfies TopicState);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
}
