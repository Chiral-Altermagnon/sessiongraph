import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import type { Session } from '@sessiongraph/core/types';
import type { ImportedMessage } from './adapters/types';
import { annotateGitCheckouts } from './git-checkouts';
import { allWarning, chooseProjects, projectKey, validateProjects, type ProjectChange, type ProjectPolicy, type ProjectRequest } from './cloud-projects';
import { filterSessions, fingerprint, invalid, LibraryError } from './library-query';
import type { SessionGraphStore } from './store';
import { MODEL_KEY } from './semantic/model';
import { semanticVersion } from './semantic/text';
import { fromBlob } from './semantic/vectors';
import type { LibraryService } from './library-service';
import type { Workspace } from './cloud-workspaces';

interface Selection {
  directory?: string; session?: string; sources?: string[]; dryRun: boolean; tools: boolean; semantic?: boolean;
  signal?: AbortSignal; progress?: (message: string) => void;
  selectedOnly?: boolean; warning?: (message: string) => void;
  checkpoints?: {
    foreground?: boolean;
    current(): boolean;
    pending(session: Session, revision: string): boolean;
    confirmed(ids: string[]): void;
  };
}
export const cloudOrigin = 'https://app.sessiongraph.ai';
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const cloudError = (message: string) => new LibraryError('CLOUD_SYNC', message);
const reference = (id: string) => fingerprint(['session', id]);
const redact = (text: string) => text
  .replace(/-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?-----END [\w ]*PRIVATE KEY-----/g, '[private key]')
  .replace(/\b(?:gh[pousr]_|github_pat_|sk-|AKIA|ASIA|xox[baprs]-)[\w-]{12,}/g, '[credential]')
  .replace(/\b[\w-]{43}\.[\w-]{43}\b/g, '[token]')
  .replace(/(\b(?:bearer\s+|(?:password|token|secret|api[_-]?key)\s*[:=]\s*["']?))[^\s"']+/gi, '$1[redacted]');

// Libraries imported before content revisions still have a source revision
// and the time at which the saved history was committed.
const checkpoint = (s: Session) => s.historyRevision || (s.coverage?.importedAt
  ? fingerprint(['legacy', s.revision, s.coverage.importedAt]) : undefined);

function describe(s: Session, tools: boolean, automatedProviders: Set<string>) {
  const project = projectKey(s);
  const session = {
    id: reference(s.id), source: s.source, title: redact(s.title).slice(0, 1024), created: Math.trunc(s.created),
    lastMessageAt: s.activity?.lastMessageAt == null ? null : Math.trunc(s.activity.lastMessageAt),
    parentID: s.parentID && reference(s.parentID), forkID: s.forkID && reference(s.forkID), origin: s.origin,
    automatedProvider: automatedProviders.has(s.id) || undefined,
    linkedSessionIDs: s.linkedSessionIDs?.map(reference), project: project ?? fingerprint(['project', s.projectID]),
    unassigned: project ? undefined : true,
    repository: s.checkout?.repositoryLabel, model: s.model, tokens: s.tokens, cost: s.cost,
    coverage: s.coverage?.history === 'complete' ? 'complete' : 'partial', content: tools ? 'tools' : 'conversation',
  };
  return { session, revision: fingerprint([1, session, checkpoint(s)]) };
}

// The v1 wire format uses a 16,384-bit candidate filter per gzip block. The
// server checks both positions and confirms hits against the shared text.
function addWords(bits: Buffer, text: string) {
  for (const word of text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    let a = 2166136261, b = 5381;
    for (let i = 0; i < word.length; i++) {
      a = Math.imul(a ^ word.charCodeAt(i), 16777619);
      b = Math.imul(b, 33) ^ word.charCodeAt(i);
    }
    for (const n of [a & 16383, b & 16383]) bits[n >> 3] |= 1 << (n & 7);
  }
}

function pack(store: SessionGraphStore, selected: Session, tools: boolean) {
  const parts: Buffer[] = [];
  let entries: string[] = [], bytes = 0;
  const bits = Buffer.alloc(2048);
  function flush() {
    if (parts.length >= 64) throw cloudError(`Session ${selected.id} exceeds the 64-block upload limit.`);
    parts.push(gzipSync(`{"filter":"${bits.toString('base64')}","entries":[${entries.join(',')}]}`));
    bits.fill(0); entries = []; bytes = 0;
  }
  store.db.exec('BEGIN');
  try {
    const current = store.getSession(selected.id);
    // Bindings and project metadata can change without a history revision.
    if (!current || checkpoint(current) !== checkpoint(selected) ||
      current.directory !== selected.directory || current.projectID !== selected.projectID ||
      JSON.stringify(current.linkedSessionIDs) !== JSON.stringify(selected.linkedSessionIDs))
      throw cloudError('History changed during export. Run ssg sync again.');
    for (const row of store.db.prepare('SELECT data FROM messages WHERE session_id=? ORDER BY ordinal').iterate(selected.id)) {
      const message: ImportedMessage = JSON.parse(String(row.data));
      if (!tools && message.role !== 'assistant' && message.role !== 'user') continue;
      for (const fragment of message.fragments) {
        const { kind } = fragment;
        if (!tools && kind !== 'Assistant' && kind !== 'You') continue;
        const clean = redact(fragment.text);
        for (let offset = 0; offset < clean.length;) {
          let end = Math.min(clean.length, offset + 32000);
          if (end < clean.length && /[\uD800-\uDBFF]/.test(clean[end - 1])) end--;
          const text = clean.slice(offset, end);
          const entry = JSON.stringify({ id: fingerprint([selected.id, message.id]), role: message.role, kind,
            time: message.time > 0 ? Math.trunc(message.time) : null, text });
          const length = Buffer.byteLength(entry) + 1;
          if (entries.length >= 2048 || bytes + length > 2_000_000) flush();
          entries.push(entry); bytes += length; addWords(bits, text);
          offset = end;
        }
      }
    }
    if (entries.length || !parts.length) flush();
    store.db.exec('COMMIT');
    return parts;
  } catch (error) { store.db.exec('ROLLBACK'); throw error; }
}

interface Grant { url: string; headers: Record<string, string> }
interface Policy { selected: string[]; access: 'conversation' | 'tools' | 'paused' }
interface Checkpoint { revisions: (string | null)[]; indexed?: (string | null)[]; policy?: Policy; projectVersion?: string }
interface SemanticItem { id: string; revision: string; chunks: { vector: string; excerpt: string }[] }
export interface Transport {
  projects: ProjectRequest;
  check(ids: string[], semantic?: boolean): Promise<Checkpoint>;
  start(data: unknown): Promise<{ ticket: string; uploads: Grant[] }>;
  commit(ticket: string): Promise<{ saved: boolean }>;
  put(grant: Grant, data: Buffer): Promise<void>;
  index?(items: SemanticItem[]): Promise<{ indexed: number }>;
}

// Only export current, previously computed prompt vectors. Quantize each
// normalized chunk independently; cosine similarity cancels the scale.
function semanticChunks(store: SessionGraphStore, session: Session) {
  const rows = store.db.prepare(`SELECT c.vector,c.text FROM semantic_chunks c JOIN semantic_sessions s ON s.session_id=c.session_id
    WHERE s.session_id=? AND s.model=? AND s.version=? ORDER BY c.chunk`).all(session.id, MODEL_KEY, semanticVersion(session));
  return rows.map(row => {
    const vector = fromBlob(row.vector as Uint8Array);
    const scale = 127 / Math.max(...vector.map(Math.abs));
    const packed = Int8Array.from(vector, v => Math.round(v * scale));
    return { vector: Buffer.from(packed.buffer).toString('base64'), excerpt: redact(String(row.text)).slice(0, 240) };
  });
}

export function cloudClient(token: string, signal?: AbortSignal) {
  const timeout = () => AbortSignal.any([AbortSignal.timeout(90000), ...(signal ? [signal] : [])]);
  async function post<T>(route: string, data: unknown): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(`${cloudOrigin}/api/v1/sync/${route}`, {
        method: 'POST', redirect: 'error', signal: timeout(), body: JSON.stringify(data),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      });
      if (response.ok) return response.json() as Promise<T>;
      await response.body?.cancel();
      if (route === 'logout' && response.status === 401) return { revoked: true } as T;
      // Checkpoints and commits for the same ticket are idempotent. A new
      // start, on the other hand, reserves more space in the workspace.
      if (route === 'start' || response.status < 500 || attempt >= 3)
        throw cloudError(`Cloud ${route} failed (${response.status}). ${response.status === 401 ? 'Run ssg login or check SESSIONGRAPH_CLOUD_TOKEN.' : response.status === 403 ? 'Check token and client permissions.' : response.status === 409 ? 'Refresh your selection and retry.' : 'Retry to resume.'}`);
      await delay((200 + Math.random() * 200) * 2 ** attempt, undefined, { signal });
    }
  }
  return {
    workspace: () => post<Workspace>('workspace', {}),
    logout: () => post<{ revoked: boolean }>('logout', {}),
    projects: async (change?: ProjectChange) => validateProjects(await post<ProjectPolicy>('projects', change ?? {})),
    check: (ids: string[], semantic?: boolean) => post<Checkpoint>('check', { ids, semantic }),
    index: (items: SemanticItem[]) => post<{ indexed: number }>('index', { items, model: MODEL_KEY }),
    report: (data: unknown) => post<{ settings: Policy & { autoImport: boolean } }>('client', data),
    start: (data: unknown) => post<{ ticket: string; uploads: Grant[] }>('start', data),
    commit: (ticket: string) => post<{ saved: boolean }>('commit', { ticket }),
    async put(grant: Grant, data: Buffer) {
      const url = new URL(grant.url);
      if (url.protocol !== 'https:' || !/^[a-z0-9-]+\.s3\.[a-z0-9-]+\.amazonaws\.com$/.test(url.hostname)) throw cloudError('Invalid upload destination.');
      const response = await fetch(url, { method: 'PUT', headers: grant.headers, body: new Uint8Array(data), redirect: 'error', signal: timeout() });
      if (!response.ok) throw cloudError(`Private upload failed (${response.status}). Run ssg sync again to resume.`);
    },
  };
}

export async function cloudSync(store: SessionGraphStore, options: Selection, transport?: Transport) {
  const { dryRun, tools, progress, checkpoints } = options;
  const background = checkpoints && !checkpoints.foreground;
  const guard = () => {
    options.signal?.throwIfAborted();
    if (checkpoints && !checkpoints.current()) throw cloudError('Sync settings changed. Run ssg sync again.');
  };
  guard();
  if (background && !options.sources?.length) invalid('Choose sources for automatic Cloud sync.');
  const importRevision = background && store.setting('importRevision');
  const all = store.allSessions();
  // A provider copy may have no native parent. Keep the link distinct from ancestry.
  const automatedProviders = new Set(all.flatMap(s => s.source === 't3-code' && (s.origin === 'automated' || s.parentID) ? s.linkedSessionIDs ?? [] : []));
  // Source filters on the visible library include linked app threads. An upload
  // selection must only include histories from the explicitly named sources.
  const selected = filterSessions(all, { directory: options.directory }).filter(s =>
    (!options.sources?.length || options.sources.includes(s.source ?? 'opencode')) &&
    (!options.session || s.id === options.session));
  if (options.session && !selected.length) invalid('Session not found in the selection.');
  const ready = (s: Session) => !!checkpoint(s) && s.coverage?.history !== 'pending' &&
    (!background || !s.coverage?.note?.startsWith('Latest import failed:'));
  if (options.semantic && !store.setting<{ enabled: boolean }>('semantic')?.enabled)
    invalid('Enable semantic search in SessionGraph settings before sharing its index.');
  const result: { dryRun: boolean; tools: boolean; selected: number; pending: number; partial: number;
    uploaded: number; unchanged: number; blocked?: number; semantic?: number } = {
    dryRun, tools, selected: 0, pending: 0,
    ...(options.semantic ? { semantic: 0 } : {}),
    partial: 0, uploaded: 0, unchanged: 0 };
  function summarize(items: Session[]) {
    const available = items.filter(ready);
    result.selected = items.length;
    result.pending = items.length - available.length;
    result.partial = available.filter(s => s.coverage?.history !== 'complete').length;
    if (dryRun && options.semantic) result.semantic = available.filter(s => semanticChunks(store, s).length).length;
    return available;
  }
  if (dryRun && !options.selectedOnly) { summarize(selected); return result; }
  const token = process.env.SESSIONGRAPH_CLOUD_TOKEN;
  if (!transport && !token) return invalid('Set SESSIONGRAPH_CLOUD_TOKEN to a workspace sync token.');
  const remote = transport ?? cloudClient(token!, options.signal);
  // A local checkpoint skips Git discovery and network checks for previously
  // acknowledged snapshots. The server still decides whether a write is needed.
  const acknowledged = new Set<string>();
  const pendingSessions = checkpoints ? selected.filter(s => {
    if (!ready(s)) return !background;
    if (checkpoints.pending(s, describe(s, tools, automatedProviders).revision)) return true;
    if (dryRun) acknowledged.add(s.id);
    return dryRun;
  }) : selected;
  if (!pendingSessions.length) return result;
  try {
    const projects = await remote.projects();
    if (projects.mode === 'unconfigured') throw cloudError(chooseProjects);
    if (projects.mode === 'all') options.warning?.(allWarning);
    const approved = new Set(projects.ids);
    const allowedProject = (s: Session) => projects.mode === 'all' || approved.has(projectKey(s) ?? '');
    // Cached Git metadata may predate an origin change or a new nested repo.
    // Background passes can skip cached exclusions, but must recheck every
    // directory that would be allowed before sending even a checkpoint ID.
    const candidates = background && projects.mode === 'selected'
      ? await annotateGitCheckouts((await annotateGitCheckouts(pendingSessions)).filter(allowedProject), { fresh: true })
      : await annotateGitCheckouts(pendingSessions, { fresh: projects.mode === 'selected' });
    const sessions = summarize(candidates.filter(allowedProject));
    if (result.selected < pendingSessions.length) result.blocked = pendingSessions.length - result.selected;
    if (dryRun) {
      result.unchanged = sessions.filter(s => acknowledged.has(s.id)).length;
      return result;
    }
    for (let offset = 0; offset < sessions.length; offset += 100) {
      guard();
      const batch = sessions.slice(offset, offset + 100);
      const { revisions, indexed, policy, projectVersion } = await remote.check(batch.map(s => reference(s.id)), options.semantic);
      if (projectVersion !== projects.version) throw cloudError('Project settings changed. Run sync again.');
      if (revisions.length !== batch.length) throw cloudError('Invalid cloud checkpoint.');
      if (options.semantic && (!indexed || indexed.length !== batch.length || !remote.index)) throw cloudError('Cloud indexing is unavailable.');
      const allowed = (s: Session) => !policy || (policy.access !== 'paused' && (!tools || policy.access === 'tools') && policy.selected.includes(s.source ?? 'opencode'));
      // Pack one snapshot at a time on the shared SQLite connection, then
      // overlap network I/O. Drain in-flight uploads before closing the store.
      // Save acknowledgements even if a sibling upload fails. A semantic
      // checkpoint also needs the index response, so keep those until later.
      const confirmed: string[] = [];
      function flush() {
        if (!checkpoints || !confirmed.length) return;
        guard();
        checkpoints.confirmed(confirmed.splice(0));
      }
      const pending = batch.entries();
      let failed = false;
      let refresh = false;
      async function worker() {
        for (const [index, session] of pending) {
          if (failed || refresh) return;
          guard();
          if (background && !options.semantic && store.setting('importRevision') !== importRevision) {
            refresh = true;
            return;
          }
          if (!allowed(session)) { result.blocked = (result.blocked ?? 0) + 1; continue; }
          const info = describe(session, tools, automatedProviders), previous = revisions[index];
          if (previous === info.revision) {
            result.unchanged++;
            if (checkpoints && !options.semantic) confirmed.push(session.id);
            continue;
          }
          const blocks = pack(store, session, tools);
          const parts = blocks.map(b => ({ bytes: b.length, sha256: sha(b) }));
          const { ticket, uploads } = await remote.start({ version: 1, previous, ...info, parts });
          if (uploads.length !== parts.length) throw cloudError('Invalid upload grant.');
          for (const [i, block] of blocks.entries()) { guard(); await remote.put(uploads[i], block); }
          guard();
          if (!(await remote.commit(ticket)).saved) throw cloudError('Cloud did not confirm the upload.');
          result.uploaded++;
          if (checkpoints && !options.semantic) {
            confirmed.push(session.id);
            if (confirmed.length >= 8) flush();
          }
          if (result.uploaded % 25 === 0) progress?.(`Uploaded ${result.uploaded}; ${result.unchanged} unchanged.`);
        }
      }
      const outcomes = await Promise.allSettled(Array.from({ length: Math.min(batch.length, 8) }, () =>
        worker().catch(error => { failed = true; throw error; })));
      flush();
      for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
      if (options.semantic && indexed && remote.index) {
        const items: SemanticItem[] = [];
        for (const [i, session] of batch.entries()) {
          if (!allowed(session)) continue;
          const { session: { id }, revision } = describe(session, tools, automatedProviders);
          if (indexed[i] === revision && revisions[i] === revision) { result.semantic!++; continue; }
          const chunks = semanticChunks(store, session);
          if (chunks.length) items.push({ id, revision, chunks });
        }
        // Bound UTF-8 bytes, including non-ASCII excerpts and JSON escapes.
        while (items.length) {
          guard();
          let size = Math.min(20, items.length);
          while (Buffer.byteLength(JSON.stringify(items.slice(0, size))) > 94000) size--;
          const group = items.splice(0, size);
          if ((await remote.index(group)).indexed !== size) throw cloudError('Cloud did not confirm the semantic index.');
          result.semantic! += size;
        }
      }
      if (checkpoints) {
        guard();
        if (options.semantic) checkpoints.confirmed(batch.filter(allowed).map(s => s.id));
        // During an initial backfill, let freshly imported messages take
        // priority over older batches on the next scheduler tick.
        if (background && (refresh || store.setting('importRevision') !== importRevision)) break;
      }
    }
  } catch (error) {
    if (error instanceof LibraryError) throw error;
    throw cloudError(`Cloud sync interrupted after ${result.uploaded} uploads.${background ? '' : ' Run ssg sync again to resume.'}`);
  }
  return result;
}

export async function cloudConnect(library: LibraryService, options: { once: boolean; signal?: AbortSignal; progress?: (message: string) => void },
  report = cloudClient(process.env.SESSIONGRAPH_CLOUD_TOKEN || '', options.signal).report) {
  const { store } = library;
  const supported = library.importer.adapters.map(a => a.id);
  const state = () => ({ supported, selected: store.selected(), autoImport: store.autoImportEnabled() });
  let connected = false;
  do {
    options.signal?.throwIfAborted();
    const sent = state();
    const { settings } = await report(sent);
    if (typeof settings?.autoImport !== 'boolean' || !Array.isArray(settings.selected) ||
      settings.selected.some(id => !supported.includes(id)) || new Set(settings.selected).size !== settings.selected.length)
      throw cloudError('Unsupported remote source settings.');
    if (settings.autoImport !== sent.autoImport || JSON.stringify(settings.selected) !== JSON.stringify(sent.selected)) {
      try {
        library.configureClient(settings.selected, settings.autoImport);
        await report(state());
        options.progress?.('Applied source settings.');
      } catch (error) {
        if (options.once || !(error instanceof LibraryError) || error.code !== 'IMPORT_BUSY') throw error;
        options.progress?.('Import in progress. Retrying settings at the next check-in.');
      }
    }
    if (options.once) return { selected: store.selected(), autoImport: store.autoImportEnabled(), access: settings.access };
    if (!connected) options.progress?.('Connected. Checking for changes every five minutes. Press Ctrl+C to stop.');
    connected = true;
    await delay(300000, undefined, { signal: options.signal });
  } while (true);
}
