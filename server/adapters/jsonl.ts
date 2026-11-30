import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { constants } from 'node:fs';
import { expandHistory } from './compressed';
import { HISTORY_RECORD_BYTES, HISTORY_SNAPSHOT_BYTES } from '../history-limits';

let compressed: { path: string; stamp: string; data: Buffer } | undefined;

/** Bounded streaming JSONL reader. Cursors are byte offsets, never line counts.
 * A torn final write is reported as partial, and retried after the file changes.
 */
export async function readJSONL(path: string, offset = 0, budget = 2_000_000, limit = 200) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid transcript cursor.');
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  const rows: { offset: number; value: any }[] = [];
  let position = offset, lineStart = offset, partial = false;
  let chunks: Buffer[] = [], length = 0;
  const append = (chunk: Buffer) => {
    length += chunk.length;
    if (length > HISTORY_RECORD_BYTES) throw new Error('Transcript record exceeds the 64 MB safety limit.');
    chunks.push(chunk);
  };
  const parse = () => {
    if (length) {
      try { rows.push({ offset: lineStart, value: JSON.parse(Buffer.concat(chunks, length).toString('utf8')) }); }
      catch { partial = true; }
    }
    chunks = []; length = 0;
  };
  try {
    let data: Buffer | undefined;
    if (/\.jsonl\..+/.test(path)) {
      const s = await file.stat(), stamp = JSON.stringify([s.ino, s.size, s.mtimeMs, s.ctimeMs]);
      if (!s.isFile() || s.size > HISTORY_SNAPSHOT_BYTES) throw new Error('Compressed history exceeds the 512 MB safety limit.');
      if (compressed?.path === path && compressed.stamp === stamp) data = compressed.data;
      else {
        const input = Buffer.alloc(s.size + 1); let bytes = 0;
        while (bytes < input.length) { const r = await file.read(input, bytes, input.length - bytes, bytes); if (!r.bytesRead) break; bytes += r.bytesRead; }
        const after = await file.stat();
        if (bytes !== s.size || stamp !== JSON.stringify([after.ino, after.size, after.mtimeMs, after.ctimeMs])) throw new Error('Compressed history changed during reading.');
        data = expandHistory(input.subarray(0, bytes), HISTORY_SNAPSHOT_BYTES);
        compressed = { path, stamp, data };
      }
    }
    while (true) {
      const buffer = Buffer.alloc(64_000);
      const bytesRead = data ? data.copy(buffer, 0, Math.min(position, data.length), Math.min(position + buffer.length, data.length)) : (await file.read(buffer, 0, buffer.length, position)).bytesRead;
      if (!bytesRead) { parse(); return { rows, cursor: undefined, partial }; }
      position += bytesRead;
      let start = 0, at: number;
      while ((at = buffer.indexOf(10, start)) !== -1 && at < bytesRead) {
        append(buffer.subarray(start, at)); parse();
        lineStart = position - bytesRead + at + 1;
        start = at + 1;
        if (rows.length >= limit || lineStart - offset >= budget) return { rows, cursor: lineStart, partial };
      }
      append(buffer.subarray(start, bytesRead));
    }
  } finally { await file.close(); }
}

export async function transcriptFiles(root: string, max = Number.MAX_SAFE_INTEGER, match = (name: string) => name.endsWith('.jsonl')): Promise<string[]> {
  const files: string[] = [], queue = [root];
  for (let i = 0; i < queue.length && files.length < max; i++) {
    let entries;
    try { entries = await readdir(queue[i], { withFileTypes: true }); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    for (const entry of entries) {
      // Never follow symlinks out of the selected source's history directory.
      if (entry.isDirectory()) queue.push(join(queue[i], entry.name));
      if (entry.isFile() && match(entry.name)) files.push(join(queue[i], entry.name));
      if (files.length >= max) break;
    }
  }
  return files;
}
