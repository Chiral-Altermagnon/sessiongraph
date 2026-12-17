import { setTimeout as delay } from 'node:timers/promises';
import { syncCheckpoints } from './background-cloud';
import { changeProjects } from './cloud-projects';
import { cloudClient, cloudSync } from './cloud-sync';
import { changeConnections, connections, legacy, progressKey, readToken, workspace, type Connection } from './cloud-workspaces';
import { invalid, LibraryError, localPath } from './library-query';
import type { LibraryService } from './library-service';
import type { SessionGraphStore } from './store';
import { activeLease, foreground } from './sync-lease';
import { choose, chooseSources, setupPlan, type Ask, type SyncOptions } from './sync-setup';
import type { ManageWorker } from './sync-worker';

interface SyncIO { ask?: Ask; progress?: (message: string) => void; signal?: AbortSignal; manage?: ManageWorker }
type Progress = { syncedAt?: number; uploading?: boolean; blocked?: number; error?: string };
type Result = Partial<Awaited<ReturnType<typeof cloudSync>>> & { slug: string; mode: string; error?: string };
const mode = (w: Connection) => w.auto ? 'automatic' : w.manual ? 'manual' : 'unconfigured';
export const automatic = (store: SessionGraphStore) => !!legacy(store) || connections(store).some(w => w.auto);

export function syncStatus(store: SessionGraphStore, slug?: string) {
  if (slug) workspace(store, slug);
  const selected = store.selected(), autoImport = store.autoImportEnabled();
  const sources = selected.map(id => ({ id, ...store.sourceInfo(id) }));
  const owner = activeLease(store, 'backgroundOwner');
  const foreground = activeLease(store, 'foregroundSync');
  const histories = Number(store.db.prepare('SELECT count(*) n FROM sessions').get()!.n);
  const workspaces = connections(store).filter(w => !slug || slug === w.slug).map(w => {
    const config = w.auto ?? w.manual;
    const progress = store.setting<Progress>(progressKey(w.id));
    const sources = config?.sources.filter(s => selected.includes(s)) ?? [];
    const expired = w.expires <= Date.now();
    const state = expired ? 'expired' : !config ? 'unconfigured' : !sources.length || w.auto && !autoImport ? 'paused'
      : progress?.error ? 'error' : progress?.uploading && (owner || foreground) ? 'syncing' : w.auto && !owner ? 'stopped' : 'ready';
    return { slug: w.slug, mode: mode(w), state, sources, projects: config?.projects, semantic: config?.semantic, expires: w.expires,
      syncedAt: progress?.syncedAt, blocked: progress?.blocked, error: progress?.error };
  });
  return { histories, selected, sources, autoImport, lastImport: Math.max(0, ...sources.map(s => s.lastImport ?? 0)) || null,
    worker: { running: !!owner, pid: owner?.pid, error: store.setting<string | null>('workerError') }, workspaces };
}

export async function reconcileWorker(store: SessionGraphStore, manage?: ManageWorker, repair = false) {
  if (!manage) return;
  try {
    await manage(store.path, !automatic(store) ? 'disable' : repair ? 'repair' : 'enable');
    store.setting('managedWorker', automatic(store));
    store.setting('workerError', null);
  } catch (error) {
    const message = error instanceof LibraryError ? error.message : 'Could not configure background sync. Run ssg doctor --repair.';
    store.setting('workerError', message);
    return message;
  }
}

async function refresh(library: LibraryService, ids: string[] | undefined, io: SyncIO) {
  const { store } = library;
  if (!store.selected().length && io.ask) {
    const detected = (await library.discoverSources()).sources.filter(s => s.available).map(s => s.id);
    await library.setupSources(await chooseSources(io.ask, detected));
  }
  io.progress?.('Syncing local sources…');
  const deadline = Date.now() + 90_000;
  for (;;) {
    try { return await library.importSessions(ids); }
    catch (error) {
      if (!(error instanceof LibraryError && error.code === 'IMPORT_BUSY') || !activeLease(store, 'backgroundOwner') || Date.now() > deadline) throw error;
      await delay(250, undefined, { signal: io.signal });
    }
  }
}

async function upload(store: SessionGraphStore, target: Connection, options: SyncOptions, io: SyncIO, token?: string): Promise<Result> {
  const { slug, id, key } = target, saved = target.auto ?? target.manual;
  const dryRun = !!options['dry-run'], progress = progressKey(id);
  const generation = store.setting('cloudGeneration');
  const selected = store.selected();
  const sources = (saved?.sources ?? selected).filter(s => selected.includes(s) && (!options.source || (options.source as string[]).includes(s)));
  const current = () => {
    const active = store.selected();
    return generation === store.setting('cloudGeneration') && sources.every(s => active.includes(s));
  };
  const semantic = !!(options.semantic || saved?.semantic && store.setting<{ enabled: boolean }>('semantic')?.enabled);
  const previous = store.setting<Progress>(progress);
  const base = { slug, mode: token ? 'one-time' : mode(target) };
  try {
    if (!sources.length) throw new LibraryError('SYNC_SOURCES', 'No approved sources selected. Run ssg sync --configure.');
    if (!token && JSON.stringify(workspace(store, slug)) !== JSON.stringify(target)) invalid('Workspace changed. Run ssg sync again.');
    const client = cloudClient(token ?? readToken(store, key), io.signal);
    io.progress?.(`${dryRun ? 'Previewing' : 'Syncing'} ${slug}…`);
    const result = await cloudSync(store, {
      dryRun, sources, selectedOnly: true, tools: !!options.tools, semantic,
      directory: options.directory ? localPath(String(options.directory)) : undefined, session: options.session as string | undefined,
      progress: io.progress, signal: io.signal,
      checkpoints: token ? undefined : syncCheckpoints(store, id, key, semantic, current, dryRun ? 'preview' : 'manual'),
    }, client);
    if (!token && !dryRun && current()) store.setting(progress, { syncedAt: Date.now(), blocked: result.blocked });
    return { ...base, ...result };
  } catch (error) {
    const message = error instanceof LibraryError ? error.message : 'Sync failed. Check your connection and try again.';
    if (!token && !dryRun && current()) store.setting(progress, { syncedAt: previous?.syncedAt, error: message });
    return { ...base, error: message };
  }
}

export async function runSync(library: LibraryService, options: SyncOptions, io: SyncIO) {
  const { store } = library, { ask } = io;
  const generation = store.setting('cloudGeneration');
  const list = connections(store), configured = list.filter(w => w.manual || w.auto);
  const dryRun = !!options['dry-run'], workspaces: Result[] = [];
  let slug = options.to as string | undefined;
  let token: string | undefined;
  let target: Connection | undefined;
  if (slug && !list.length && !legacy(store) && process.env.SESSIONGRAPH_CLOUD_TOKEN?.trim()) {
    if (options.auto || options['no-auto'] || options.configure || !options.yes && !dryRun)
      invalid('For token automation use --to SLUG with --yes or --dry-run. Run ssg login for automatic sync.');
    token = process.env.SESSIONGRAPH_CLOUD_TOKEN.trim();
    const info = await cloudClient(token, io.signal).workspace();
    if (info.slug !== slug) invalid('The token belongs to a different workspace.');
    target = { ...info, key: '' };
  } else if (slug) target = workspace(store, slug);
  if (options['no-auto']) {
    if (!target?.auto && !target?.manual) invalid('This workspace has no sync settings. Run ssg sync --configure.');
    changeConnections(store, store.setting('cloudGeneration'), entries => {
      const entry = entries.find(w => w.slug === slug)!;
      entry.manual = entry.auto ?? entry.manual;
      entry.auto = undefined;
      store.setting(progressKey(entry.id), { syncedAt: store.setting<Progress>(progressKey(entry.id))?.syncedAt });
    });
    workspaces.push({ slug: target.slug, mode: 'manual' });
    return { workspaces, serviceError: await reconcileWorker(store, io.manage) };
  }
  const first = !configured.length && !store.setting<boolean>('syncLocalOnly');
  if (!target && !options.local && !dryRun && (options.configure || first && list.length)) {
    if (!list.length) invalid('Run ssg login to connect a workspace.');
    if (!ask) invalid('Run ssg sync in a terminal to configure a workspace, or use --local.');
    const [index] = await choose(ask, 'Where would you like to sync?', [
      ...list.map(w => `${w.label} · ${w.slug} · ${mode(w)}`), 'Local only',
    ]);
    target = list[index];
    slug = target?.slug;
    if (!target && !configured.length) store.setting('syncLocalOnly', true);
  }
  const setup = !!target && !dryRun && !!(options.configure || options.auto || options.include || options.all || options.none ||
    !token && !target.auto && !target.manual);
  if (setup && !ask && !options.yes) invalid('Run ssg sync --configure or specify a selection with --yes.');
  if (setup && (options.session || options.directory || options.tools || options.source))
    invalid('Configure the workspace before narrowing an individual sync.');
  const targets = target ? [target] : options.local || options.configure ? [] : configured;
  if (options.semantic && !store.setting<{ enabled: boolean }>('semantic')?.enabled)
    invalid('Enable local semantic search first.');
  const local = dryRun || options.none ? undefined :
    await foreground(store, () => refresh(library, options.source as string[] | undefined, io));
  if (!targets.length) {
    const preview = dryRun ? await cloudSync(store, { dryRun: true, tools: false, sources: (options.source as string[]) ?? store.selected() }) : undefined;
    return { ...local, workspaces, dryRun, preview };
  }
  if (generation !== store.setting('cloudGeneration')) invalid('Sync settings changed. Try again.');
  const plan = setup && target ? await setupPlan(store, target, cloudClient(token ?? readToken(store, target.key), io.signal), options, ask) : undefined;
  if (setup && !plan) return { ...local, workspaces, cancelled: true };
  const run = async () => {
    let serviceError: string | undefined;
    if (generation !== store.setting('cloudGeneration')) invalid('Sync settings changed. Try again.');
    if (target && plan) {
      const { selection, policy, automatic, config } = plan;
      const client = cloudClient(token ?? readToken(store, target.key), io.signal);
      if (selection) await changeProjects(client.projects, { version: policy.version, selection });
      else if ((await client.projects()).version !== policy.version) invalid('Project selection changed. Try again.');
      if (!token) {
        changeConnections(store, generation, entries => {
          const entry = entries.find(w => w.id === target.id);
          if (!entry || entry.key !== target.key || config?.sources.some(s => !store.selected().includes(s))) invalid('Sources or workspace changed. Try again.');
          entry.auto = automatic ? config : undefined;
          entry.manual = automatic ? undefined : config;
          if (entry.auto) store.setting('autoImport', true);
          store.setting(progressKey(entry.id), {});
          targets[0] = entry;
        });
        if (automatic || target.auto) serviceError = await reconcileWorker(store, io.manage);
      }
      if (!config) return { ...local, workspaces: [{ slug: target.slug, mode: 'off' }], serviceError };
    }
    for (const entry of targets) workspaces.push(await upload(store, entry, options, io, token));
    return { ...local, dryRun, workspaces, serviceError };
  };
  return dryRun ? run() : foreground(store, run);
}
