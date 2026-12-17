import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cloudClient, cloudOrigin } from './cloud-sync';
import { invalid, LibraryError } from './library-query';
import type { SessionGraphStore } from './store';

export interface Configuration { id: string; sources: string[]; semantic: boolean; projects?: 'all' | number }
export interface Workspace { id: string; slug: string; label: string; expires: number }
export interface Connection extends Workspace { key: string; auto?: Configuration; manual?: Configuration }
interface Grant extends Workspace { token?: string; digest?: string }
export const connections = (store: SessionGraphStore) => store.setting<Connection[]>('cloudWorkspaces') ?? [];
export const legacy = (store: SessionGraphStore) => store.setting<Configuration | null>('cloudAuto');
export const progressKey = (space?: string) => space ? `cloudProgress:${space}` : 'cloudProgress';
export const credential = (store: SessionGraphStore, id: string) => {
  if (!/^[0-9a-f-]{36}$/.test(id) || store.path === ':memory:') invalid('A saved library is required for Cloud sync.');
  return `${store.path}.${id}.cloud`;
};
export function readToken(store: SessionGraphStore, key: string) {
  try { return readFileSync(credential(store, key), 'utf8').trim(); }
  catch { throw new LibraryError('CLOUD_SYNC', 'Could not read the saved credential. Run ssg login again.'); }
}
export function workspaceList(store: SessionGraphStore) {
  return connections(store).map(({ id, slug, label, expires, auto, manual }) => ({
    id, slug, label, expires, automatic: !!auto, configured: !!(auto || manual), url: `${cloudOrigin}/${slug}/sessions`,
  }));
}
export function workspace(store: SessionGraphStore, slug?: string) {
  const list = connections(store);
  if (slug !== undefined) {
    const match = list.find(w => w.slug === slug);
    if (!match) invalid('Unknown workspace. Use ssg workspaces to see connected slugs or ssg login to connect.');
    return match;
  }
  if (list.length > 1 || list.length && legacy(store)) invalid('Choose a workspace. See ssg workspaces.');
  return list[0] as Connection | undefined;
}
export function destination(store: SessionGraphStore, slug?: string) {
  // A saved login and the project picker must target the same device.
  // Shell credentials are for automation without a connected workspace.
  const target = workspace(store, slug);
  const key = target?.key ?? legacy(store)?.id;
  const token = key ? readToken(store, key) : process.env.SESSIONGRAPH_CLOUD_TOKEN?.trim();
  if (!token) invalid('Sign in with ssg login or set SESSIONGRAPH_CLOUD_TOKEN.');
  return { token, target };
}

export function changeConnections(store: SessionGraphStore, generation: string | undefined, change: (list: Connection[]) => void) {
  store.db.exec('BEGIN IMMEDIATE');
  try {
    if (store.setting('cloudGeneration') !== generation) invalid('Cloud settings changed. Try again.');
    const list = connections(store);
    change(list);
    store.setting('cloudWorkspaces', list);
    store.setting('cloudGeneration', randomUUID());
    store.db.exec('COMMIT');
  } catch (error) { store.db.exec('ROLLBACK'); throw error; }
}

export function knownCredentials(store: SessionGraphStore) {
  const keys = connections(store).map(w => w.key);
  const previous = legacy(store);
  if (previous) keys.push(previous.id);
  const known = new Map<string, string>();
  for (const key of keys) {
    try { known.set(createHash('sha256').update(readToken(store, key)).digest('hex'), key); }
    catch { /* Login can recover a missing sidecar. */ }
  }
  return known;
}

// Bind server-verified immutable workspace IDs and slugs to owner-only files.
// Re-login with the same device preserves its selection and checkpoints.
export function saveGrants(store: SessionGraphStore, generation: string | undefined, grants: Grant[]) {
  const known = knownCredentials(store);
  const created: string[] = [], retired: string[] = [];
  const fail = () => new LibraryError('CLOUD_SYNC', 'Invalid workspace response. Run ssg login again.');
  if (!Array.isArray(grants) || !grants.length || grants.length > 10 ||
      new Set(grants.map(g => g?.id)).size !== grants.length || new Set(grants.map(g => g?.slug)).size !== grants.length) throw fail();
  try {
    changeConnections(store, generation, list => {
      for (const grant of grants) {
        const { id, slug, label, expires, token, digest } = grant;
        if (typeof id !== 'string' || !/^[\w-]{43}$/.test(id) || typeof slug !== 'string' || slug.length > 63 ||
            !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug) || typeof label !== 'string' || !Number.isSafeInteger(expires) ||
            list.some(w => w.slug === slug && w.id !== id)) throw fail();
        const prior = list.find(w => w.id === id);
        const previous = legacy(store);
        const key = digest ? known.get(digest) : randomUUID();
        if (!key || list.some(w => w.key === key && w.id !== id)) throw fail();
        if (!digest) {
          if (typeof token !== 'string' || !/^[\w-]{43}\.[\w-]{43}$/.test(token)) throw fail();
          writeFileSync(credential(store, key), token, { mode: 0o600, flag: 'wx' });
          created.push(key);
        }
        const next: Connection = { id, slug, label, expires, key };
        if (previous?.id === key) {
          next.auto = previous;
          store.setting('cloudAuto', null);
          store.setting(progressKey(id), store.setting<unknown>('cloudProgress') ?? {});
          store.setting('cloudProgress', {});
          store.db.prepare(`INSERT OR REPLACE INTO workspace_checkpoints
            SELECT ?,session_id,stamp FROM cloud_checkpoints`).run(id);
          store.db.exec('DELETE FROM cloud_checkpoints');
        } else if (prior?.key === key) {
          next.auto = prior.auto;
          next.manual = prior.manual;
        }
        else if (prior) {
          retired.push(prior.key);
          clearWorkspace(store, id);
        }
        if (prior) list.splice(list.indexOf(prior), 1, next);
        else {
          list.push(next);
          store.setting('syncLocalOnly', false);
        }
      }
    });
  } catch (error) {
    for (const key of created) rmSync(credential(store, key), { force: true });
    throw error;
  }
  for (const key of retired) rmSync(credential(store, key), { force: true });
  return workspaceList(store);
}

export async function identifyLegacy(store: SessionGraphStore, signal?: AbortSignal) {
  const previous = legacy(store);
  if (!previous) return;
  const generation = store.setting('cloudGeneration');
  const token = readToken(store, previous.id);
  const info = await cloudClient(token, signal).workspace();
  saveGrants(store, generation, [{ ...info, digest: createHash('sha256').update(token).digest('hex') }]);
}

export function clearWorkspace(store: SessionGraphStore, id: string) {
  store.db.prepare('DELETE FROM workspace_checkpoints WHERE workspace=?').run(id);
  store.setting(progressKey(id), {});
}

export async function logout(store: SessionGraphStore, slug?: string, signal?: AbortSignal) {
  const target = workspace(store, slug);
  if (!target) invalid('No connected workspace. Run ssg login.');
  const generation = store.setting('cloudGeneration');
  const token = readToken(store, target.key);
  changeConnections(store, generation, list => {
    list.splice(list.findIndex(w => w.id === target.id), 1);
    clearWorkspace(store, target.id);
  });
  rmSync(credential(store, target.key), { force: true });
  try { await cloudClient(token, signal).logout(); }
  catch { throw new LibraryError('CLOUD_SYNC', 'Disconnected locally. Check Settings → Access tokens to revoke Cloud access.'); }
  return { slug: target.slug };
}
