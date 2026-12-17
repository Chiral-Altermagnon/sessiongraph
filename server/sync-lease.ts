import { randomUUID } from 'node:crypto';
import { LibraryError } from './library-query';
import type { SessionGraphStore } from './store';

type Lease = { pid: number; at: number; owner: string };
export function activeLease(store: SessionGraphStore, key: 'foregroundSync' | 'backgroundOwner') {
  const lease = store.setting<Lease>(key);
  if (!lease || Math.abs(Date.now() - lease.at) >= 60_000) return;
  try { process.kill(lease.pid, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return; }
  return lease;
}

/** Give an explicit refresh/upload priority over the scheduler, without
 * holding a SQLite transaction across a network call or a terminal prompt. */
export async function foreground<T>(store: SessionGraphStore, work: () => Promise<T>) {
  const owner = randomUUID();
  store.db.exec('BEGIN IMMEDIATE');
  try {
    if (activeLease(store, 'foregroundSync')) throw new LibraryError('SYNC_BUSY', 'Another sync is running.');
    store.setting('foregroundSync', { pid: process.pid, at: Date.now(), owner });
    store.db.exec('COMMIT');
  } catch (error) { store.db.exec('ROLLBACK'); throw error; }
  const timer = setInterval(() => {
    try {
      store.db.prepare(`UPDATE settings SET value=json_set(value,'$.at',?) WHERE key='foregroundSync' AND json_extract(value,'$.owner')=?`).run(Date.now(), owner);
    } catch { /* Retry on the next heartbeat. */ }
  }, 15_000);
  try { return await work(); }
  finally {
    clearInterval(timer);
    store.db.prepare(`DELETE FROM settings WHERE key='foregroundSync' AND json_extract(value,'$.owner')=?`).run(owner);
  }
}
