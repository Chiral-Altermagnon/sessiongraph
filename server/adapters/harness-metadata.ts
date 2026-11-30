import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { historyFiles, time } from './local-files';
import { sqliteHistoryAdapter } from './sqlite-histories';
import { envHome, harnessRoots } from './harness-paths';

/** Minimal bounded protobuf wire reader for native trajectory metadata, not conversation payloads. */
export function protoFields(value: Uint8Array): Map<number, bigint | Uint8Array> {
  if (value.length > 2_000_000) throw new Error('Trajectory metadata exceeds 2 MB.');
  const fields = new Map<number, bigint | Uint8Array>(); let at = 0, count = 0;
  const varint = () => {
    let n = 0n;
    for (let i = 0; i < 10 && at < value.length; i++) { const b = value[at++]; n |= BigInt(b & 127) << BigInt(7 * i); if (!(b & 128)) return n; }
    throw new Error('Invalid protobuf varint.');
  };
  while (at < value.length) {
    if (++count > 10_000) throw new Error('Too many protobuf fields.');
    const key = Number(varint()), field = key >>> 3, wire = key & 7;
    if (!field) throw new Error('Invalid protobuf field.');
    if (wire === 0) fields.set(field, varint());
    else if (wire === 2) {
      const length = Number(varint());
      if (!Number.isSafeInteger(length) || length > value.length - at) throw new Error('Invalid protobuf length.');
      fields.set(field, value.subarray(at, at + length)); at += length;
    } else if (wire === 1 || wire === 5) { at += wire === 1 ? 8 : 4; if (at > value.length) throw new Error('Truncated protobuf field.'); }
    else throw new Error('Unsupported protobuf wire type.');
  }
  return fields;
}
const nested = (v: bigint | Uint8Array | undefined) => v instanceof Uint8Array ? protoFields(v) : new Map<number, bigint | Uint8Array>();
export const antigravityDatabaseAdapters = ['antigravity-cli', 'antigravity-extension'].map(id => sqliteHistoryAdapter({
  id, name: id === 'antigravity-cli' ? 'Antigravity CLI' : 'Antigravity IDE Extension', history: false,
  description: 'Session metadata only',
  paths: async () => (await historyFiles(harnessRoots(id, () => [envHome('GEMINI_CLI_HOME', '.gemini', id === 'antigravity-cli' ? 'antigravity-cli/conversations' : 'antigravity/conversations')])(), p => p.endsWith('.db'))).files,
  table: 'trajectory_metadata_blob', key: 'id', fields: ['id', 'data'],
  parse(db, row, path) {
    if (!(row.data instanceof Uint8Array)) throw new Error('Unsupported trajectory metadata.');
    const fields = protoFields(row.data), timestamp = nested(fields.get(2));
    const sec = timestamp.get(1), nano = timestamp.get(2);
    const created = typeof sec === 'bigint' && sec > 0n && sec < 8_640_000_000_000n ? time(Number(sec) * 1000 + (typeof nano === 'bigint' && nano < 1_000_000_000n ? Number(nano) / 1e6 : 0)) : 0;
    const uri = nested(fields.get(1)).get(1); let directory = '';
    if (uri instanceof Uint8Array) { try { directory = fileURLToPath(Buffer.from(uri).toString('utf8')); } catch { /* Unknown workspace URI. */ } }
    if (!created) throw new Error('Trajectory creation time is unavailable.');
    return { nativeID: basename(path, '.db'), messages: [], partial: true, session: { created, directory }, note: 'Session metadata only.' };
  },
}));
