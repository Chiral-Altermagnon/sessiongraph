import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';

const MAX_ENTRIES = 20_000, HEADER_BYTES = 64 * 1024;
const generatedName = /^(?:[a-f0-9]{64}\.md|\.[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.tmp)$/;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

/** Identify old and current generated handoffs without following links or loading
 * whole documents. Source is a JSON string in the generated document header. */
export function findPurgeHandoffs(directory: string, sources: string[], all = false) {
  const root = join(directory, 'handoffs'), paths: string[] = [], warnings: string[] = [], foundSources = new Set<string>();
  try {
    if (!lstatSync(root).isDirectory()) return { paths, sources: [], warnings: ['Handoff cleanup skipped: handoffs is not a regular directory.'] };
    const entries = opendirSync(root);
    try {
      let count = 0;
      for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
        if (++count > MAX_ENTRIES) { warnings.push('Handoff scan limited to 20,000 entries. Retry purge after cleaning this directory.'); break; }
        if (!generatedName.test(entry.name)) continue;
        if (!entry.isFile()) { warnings.push(`Handoff cleanup skipped non-regular file ${entry.name}.`); continue; }
        const path = join(root, entry.name);
        let fd: number | undefined;
        try {
          fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
          if (!fstatSync(fd).isFile()) throw new Error('Not a regular file');
          const buffer = Buffer.alloc(HEADER_BYTES);
          const header = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString('utf8');
          const match = header.startsWith('# SessionGraph handoff\n\n') && /\nTitle: [^\n]*\nSource: ([^\n]+)\nNative session: /.exec(header);
          const source: unknown = match ? JSON.parse(match[1]) : undefined;
          if (typeof source !== 'string') { warnings.push(`Could not identify handoff ${entry.name}; it was not removed.`); continue; }
          foundSources.add(source);
          if (all || sources.includes(source)) paths.push(path);
        } catch (error) {
          if (!missing(error)) warnings.push(`Could not inspect handoff ${entry.name}; it was not removed.`);
        } finally { if (fd !== undefined) closeSync(fd); }
      }
    } finally { entries.closeSync(); }
  } catch (error) {
    if (!missing(error)) warnings.push('Could not inspect the handoffs directory. Check permissions and retry purge.');
  }
  return { paths, sources: [...foundSources], warnings };
}

/** Database deletion is already committed. Filesystem failures are reported
 * separately, and another source-scoped purge can retry even with zero sessions. */
export function removePurgeHandoffs(paths: string[]) {
  let removed = 0;
  const warnings: string[] = [];
  for (const path of paths) {
    try { unlinkSync(path); removed++; }
    catch (error) { if (!missing(error)) warnings.push(`Could not delete handoff ${basename(path)}. Check permissions and retry purge.`); }
  }
  return { removed, warnings };
}
