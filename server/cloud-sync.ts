import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import type { Session } from '@sessiongraph/core/types';
import type { ImportedMessage } from './adapters/types';
import { annotateGitCheckouts } from './git-checkouts';
import { filterSessions, fingerprint, invalid, LibraryError } from './library-query';
import type { SessionGraphStore } from './store';

interface Selection {
  directory?: string; session?: string; sources?: string[]; dryRun: boolean; tools: boolean;
  signal?: AbortSignal; progress?: (message: string) => void;
}
const origin = 'https://app.sessiongraph.ai';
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

function describe(s: Session, tools: boolean) {
  const session = {
    id: reference(s.id), source: s.source, title: redact(s.title).slice(0, 1024), created: Math.trunc(s.created),
    lastMessageAt: s.activity?.lastMessageAt == null ? null : Math.trunc(s.activity.lastMessageAt),
    parentID: s.parentID && reference(s.parentID), forkID: s.forkID && reference(s.forkID),
    linkedSessionIDs: s.linkedSessionIDs?.map(reference), project: s.checkout?.repository ?? fingerprint(['project', s.projectID]),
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
    if (!current || checkpoint(current) !== checkpoint(selected)) throw cloudError('History changed during export. Run cloud sync again.');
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
function client(token: string, signal?: AbortSignal) {
  const timeout = () => AbortSignal.any([AbortSignal.timeout(90000), ...(signal ? [signal] : [])]);
  async function post<T>(route: string, data: unknown): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(`${origin}/api/v1/sync/${route}`, {
        method: 'POST', redirect: 'error', signal: timeout(), body: JSON.stringify(data),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      });
      if (response.ok) return response.json() as Promise<T>;
      await response.body?.cancel();
      // Checkpoints and commits for the same ticket are idempotent. A new
      // start, on the other hand, reserves more space in the workspace.
      if (route === 'start' || response.status < 500 || attempt >= 3)
        throw cloudError(`Cloud ${route} failed (${response.status}). ${response.status === 401 ? 'Check SESSIONGRAPH_CLOUD_TOKEN.' : 'Run cloud sync again to resume.'}`);
      await delay((200 + Math.random() * 200) * 2 ** attempt, undefined, { signal });
    }
  }
  return {
    check: (ids: string[]) => post<{ revisions: (string | null)[] }>('check', { ids }),
    start: (data: unknown) => post<{ ticket: string; uploads: Grant[] }>('start', data),
    commit: (ticket: string) => post<{ saved: boolean }>('commit', { ticket }),
    async put(grant: Grant, data: Buffer) {
      const url = new URL(grant.url);
      if (url.protocol !== 'https:' || !/^[a-z0-9-]+\.s3\.[a-z0-9-]+\.amazonaws\.com$/.test(url.hostname)) throw cloudError('Invalid upload destination.');
      const response = await fetch(url, { method: 'PUT', headers: grant.headers, body: new Uint8Array(data), redirect: 'error', signal: timeout() });
      if (!response.ok) throw cloudError(`Private upload failed (${response.status}). Run cloud sync again to resume.`);
    },
  };
}

export async function cloudSync(store: SessionGraphStore, options: Selection, transport?: ReturnType<typeof client>) {
  const { dryRun, tools, progress } = options;
  const selected = filterSessions(store.allSessions(), options).filter(s => !options.session || s.id === options.session);
  if (options.session && !selected.length) invalid('Session not found in the selection.');
  const ready = selected.filter(s => checkpoint(s) && s.coverage?.history !== 'pending');
  const result = { dryRun, tools, selected: selected.length, pending: selected.length - ready.length,
    partial: ready.filter(s => s.coverage?.history !== 'complete').length, uploaded: 0, unchanged: 0 };
  if (dryRun || !ready.length) return result;
  const token = process.env.SESSIONGRAPH_CLOUD_TOKEN;
  if (!transport && !token) return invalid('Set SESSIONGRAPH_CLOUD_TOKEN to a workspace sync token.');
  const remote = transport ?? client(token!, options.signal);
  const sessions = await annotateGitCheckouts(ready);
  try {
    for (let offset = 0; offset < sessions.length; offset += 100) {
      const batch = sessions.slice(offset, offset + 100);
      const { revisions } = await remote.check(batch.map(s => reference(s.id)));
      if (revisions.length !== batch.length) throw cloudError('Invalid cloud checkpoint.');
      // Pack one snapshot at a time on the shared SQLite connection, then
      // overlap network I/O. Drain in-flight uploads before closing the store.
      const pending = batch.entries();
      let failed = false;
      async function worker() {
        for (const [index, session] of pending) {
          if (failed) return;
          options.signal?.throwIfAborted();
          const info = describe(session, tools), previous = revisions[index];
          if (previous === info.revision) { result.unchanged++; continue; }
          const blocks = pack(store, session, tools);
          const parts = blocks.map(b => ({ bytes: b.length, sha256: sha(b) }));
          const { ticket, uploads } = await remote.start({ version: 1, previous, ...info, parts });
          if (uploads.length !== parts.length) throw cloudError('Invalid upload grant.');
          for (const [i, block] of blocks.entries()) await remote.put(uploads[i], block);
          if (!(await remote.commit(ticket)).saved) throw cloudError('Cloud did not confirm the upload.');
          result.uploaded++;
          if (result.uploaded % 25 === 0) progress?.(`Uploaded ${result.uploaded}; ${result.unchanged} unchanged.`);
        }
      }
      const outcomes = await Promise.allSettled(Array.from({ length: Math.min(batch.length, 8) }, () =>
        worker().catch(error => { failed = true; throw error; })));
      for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
    }
  } catch (error) {
    if (error instanceof LibraryError) throw error;
    throw cloudError(`Cloud sync interrupted after ${result.uploaded} uploads. Run cloud sync again to resume.`);
  }
  return result;
}
