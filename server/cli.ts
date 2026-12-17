import { databasePath } from './config';
import { SessionGraphStore } from './store';
import { LibraryService } from './library-service';
import { EventReadError } from './event-store';
import { storageFailure } from './local-errors';
import { invalid, LibraryError, localPath, pageLimit, parseDate, type SessionFilters } from './library-query';
import { commands, help, manifest, markdownDocs, parseCLI, resolveCommand } from './cli-schema';
import type { AddressInfo } from 'node:net';
import { updateCli, type CLIInstallation, type CLIUpdateResult } from './cli-update';
import { choose, terminalCell as cell, terminalPrompt, validateSync, type Ask } from './sync-setup';
import { automatic, reconcileWorker, runSync, syncStatus } from './cli-sync';
import { workerManager, type ManageWorker } from './sync-worker';

interface CLIOptions {
  version?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  openLibrary?: (path: string) => LibraryService | Promise<LibraryService>;
  confirm?: (message: string) => Promise<boolean>;
  ask?: Ask;
  manageWorker?: ManageWorker;
  signal?: AbortSignal;
  installation?: CLIInstallation;
  update?: (installation: CLIInstallation, version: string, progress: (message: string) => void) => Promise<CLIUpdateResult>;
  now?: number;
}
const table = (headers: string[], rows: unknown[][]) => [headers.join('\t'), ...rows.map(row => row.map(cell).join('\t'))].join('\n');
function human(command: string, data: any): string {
  if (command === 'login' || command === 'workspaces') return data.workspaces.length ? [
    table(['SLUG', 'WORKSPACE', 'SYNC', 'EXPIRES', 'URL'], data.workspaces.map((w: any) =>
      [w.slug, w.label, w.automatic ? 'automatic' : w.configured ? 'manual' : 'not set up', new Date(w.expires).toISOString().slice(0, 10), w.url])),
    data.workspaces.some((w: any) => w.configured) ? 'Run ssg sync to sync now or ssg sync --configure to change settings.' : 'Run ssg sync to choose what to synchronize.',
  ].join('\n') : 'No connected workspaces. Run ssg login.';
  if (command === 'logout') return `Disconnected ${cell(data.slug)}.`;
  const continuation = (value: { nextCursor?: string | null }) => value.nextCursor ? `\nNext page: --cursor ${value.nextCursor}` : '';
  if (command === 'sessions') return `${table(['ID', 'SOURCE', 'TITLE', 'DIRECTORY'], data.items.map((s: any) => [s.id, s.source, s.title, s.directory]))}\n${data.total} sessions.${continuation(data)}`;
  if (command === 'search') return `${table(['ID', 'MATCH', 'TITLE', 'EXCERPT'], data.hits.map((h: any) => [h.id, h.source, h.session.title, h.excerpt]))}\n${data.total} matches.${continuation(data)}${data.coverage.limited ? `\nKeyword index in progress (${data.coverage.indexed}/${data.coverage.indexed + data.coverage.pending} sessions indexed); results may be incomplete. Run sessiongraph index to finish.` : ''}`;
  if (command === 'similar') return data.available ? `${table(['ID', 'SCORE', 'TITLE', 'DIRECTORY'], data.items.map((s: any) => [s.id, s.score.toFixed(3), s.title, s.directory]))}\n${data.total} similar sessions.${continuation(data)}\n${data.note}` : data.note;
  if (command === 'semantic status') return [
    `Semantic search: ${data.enabled ? data.state : 'off'}${data.paused ? ' (paused)' : ''}`,
    `Model: ${data.model.name} · ${data.model.downloaded ? 'downloaded' : `not downloaded (${Math.round(data.model.bytes / 1e6)} MB)`} · ${data.model.license}`,
    `Indexed: ${data.indexed.toLocaleString()} / ${data.total.toLocaleString()} sessions · ${data.topics} topics`,
    ...(data.error ? [`Error: ${cell(data.error)}`] : []),
    ...(!data.enabled ? ['Enable it in SessionGraph Settings → Search. Indexing runs in the app on this computer.'] : []),
  ].join('\n');
  if (command === 'sources list') return `${table(['SOURCE', 'SELECTED', 'AVAILABLE', 'SESSIONS', 'PATH'], data.sources.map((s: any) => [s.id, s.selected ? 'yes' : 'no', s.available ? 'yes' : 'no', s.sessions, s.path || '(automatic)']))}\nAuto-import: ${data.autoImport ? 'on' : 'off'}.`;
  if (command === 'sources setup' || command === 'sources remove') {
    const status = `Sources: ${data.selected.join(', ') || '(none)'}\nAuto-import: ${data.autoImport ? 'on' : 'off'}`;
    return status + (command === 'sources remove' ? '\nSaved history kept.' : data.selected.length ? '\nRun ssg sync --local to import sessions.' : '');
  }
  if (command === 'sources sync') return [
    `Imported ${data.imported}; unchanged ${data.unchanged}; failed ${data.failed}; discovered ${data.discovered}.`,
    ...(data.timings ? [`Elapsed: ${(data.timings.totalMs / 1000).toFixed(2)} s`,
      table(['SOURCE', 'DISCOVERY ms', 'READ ms', 'STAGE ms', 'COMMIT ms'], Object.entries(data.timings.sources).map(([source, timing]) =>
        [source, ...['discoveryMs', 'readMs', 'stageMs', 'commitMs'].map(key => Math.round((timing as Record<string, number>)[key]))]))] : []),
    ...data.errors.map(cell), ...(data.warnings || []).map((warning: string) => `Warning: ${cell(warning)}`),
  ].join('\n');
  if (command === 'sources purge') return [
    `${data.dryRun ? 'Would purge' : 'Purged'} sources: ${data.sources.map(cell).join(', ') || '(none)'}`,
    `${data.deleted.sessions} sessions; ${data.deleted.messages} messages; ${data.deleted.events} events; ${data.deleted.commits} commits; ${data.deleted.pullRequests} pull-request links; ${data.deleted.searchCheckpoints} search checkpoints; ${data.deleted.semanticSessions ?? 0} semantic indexes; ${data.deleted.projects} projects; ${data.deleted.handoffFiles} handoff files.`,
    data.dryRun ? 'Preview only. No history, settings, or files changed.' : 'Imports disabled and custom paths cleared for these sources. Native source files unchanged.',
    ...data.warnings.map((warning: string) => `Warning: ${cell(warning)}`),
  ].join('\n');
  if (command === 'stats') {
    const metric = (v: any) => `${v.knownTotal ?? 'unknown'} (${v.unknownSessions} unknown)`;
    return `${data.totals.sessions} sessions\n${table([data.groupBy.toUpperCase(), 'SESSIONS', 'TOKENS', 'COST'], data.groups.items.map((g: any) => [g.key, g.sessions, metric(g.tokens), metric(g.cost)]))}${continuation(data.groups)}\n${data.note}`;
  }
  if (command === 'messages') return `${data.messages.map((m: any) => `[${cell(m.id)}] ${cell(m.role)} · ${m.time ? new Date(m.time).toISOString() : 'time unknown'}\n${m.fragments.map((f: any) => `${cell(f.kind)}: ${cell(f.text)}${f.truncated ? ' [truncated]' : ''}`).join('\n')}`).join('\n\n')}${continuation(data)}${data.partial ? '\nPartial history or truncated text. Use events for details.' : ''}`;
  if (command === 'index') return `${data.indexed.toLocaleString('en')} of ${data.total.toLocaleString('en')} sessions indexed.`;
  if (command === 'projects') {
    const policy = data.policy;
    return [
      ...(data.published !== undefined ? [`${data.published} local project names in your Cloud picker.`] : []),
      policy ? policy.mode === 'all' ? 'Share all sessions is on.' : policy.mode === 'selected'
        ? `${policy.ids.length} approved projects. Other projects are private; their public links are revoked.`
          : 'No project selection yet. Uploads are paused.' : 'Local projects. Use --to SLUG to check workspace sharing.',
      table(['ID', 'PROJECT', 'SESSIONS', 'APPROVED', 'DIRECTORIES'], data.projects.map((p: any) => [
        p.id.slice(0, 12), p.label, p.sessions, !policy ? '—' : policy.mode === 'all' || policy.ids.includes(p.id) ? 'yes' : 'no', p.directories.join(', '),
      ])),
      `${data.unassigned} sessions without a project. Only Share all sessions includes them.`,
    ].join('\n');
  }
  if (command === 'status') return [
    `${data.histories} local histories · ${data.selected.length} sources · auto-import ${data.autoImport ? 'on' : 'off'}`,
    `Last refresh: ${data.lastImport ? new Date(data.lastImport).toISOString() : 'never'}`,
    `Background worker: ${data.worker.running ? `running (PID ${data.worker.pid})` : 'stopped'}`,
    ...(data.worker.error ? [cell(data.worker.error)] : []),
    ...data.sources.filter((s: any) => s.error).map((s: any) => `${cell(s.id)}: ${cell(s.error)}`),
    ...(data.workspaces.length ? [table(['WORKSPACE', 'MODE', 'STATE', 'SOURCES', 'LAST SYNC'], data.workspaces.map((w: any) =>
      [w.slug, w.mode, w.state, w.sources.join(', ') || '—', w.syncedAt ? new Date(w.syncedAt).toISOString() : '—']))] : []),
    ...data.workspaces.flatMap((w: any) => [
      ...(w.error ? [`${cell(w.slug)}: ${cell(w.error)}`] : []),
      ...(w.blocked ? [`${cell(w.slug)}: ${w.blocked} excluded by workspace policy.`] : []),
    ]),
  ].join('\n');
  if (command === 'sync') {
    const coverage = (w: any) => `${w.selected} selected · ${w.partial} partial · ${w.pending} pending and skipped`;
    return [
      ...(data.imported !== undefined ? [human('sources sync', data.workspaces.length ? { ...data, timings: undefined } : data)] : []),
      ...(data.cancelled ? ['Workspace setup cancelled.'] : []),
      ...(data.preview ? [`Local preview: ${coverage(data.preview)}`] : []),
      ...data.workspaces.map((w: any) => [
        `${cell(w.slug)} · ${w.mode}`, w.error ? cell(w.error) : w.selected === undefined ? '' : [
          w.dryRun ? `Preview: ${w.selected - w.pending - w.unchanged} without a current checkpoint` : `${w.uploaded} uploaded · ${w.unchanged} unchanged`, coverage(w),
          w.blocked ? `${w.blocked} excluded` : '', w.semantic !== undefined ? `${w.semantic} indexed` : '',
        ].filter(Boolean).join(' · '),
      ].filter(Boolean).join(': ')),
      ...(data.serviceError ? [cell(data.serviceError)] : []),
    ].join('\n');
  }
  if (command === 'update') return data.updated ? `Updated SessionGraph from ${cell(data.previousVersion)} to ${cell(data.version)}.` : `SessionGraph ${cell(data.version)} is up to date.`;
  if (command === 'attachments') return `Inline attachment storage: ${data.store ? 'on' : 'off'}\n${data.blobs} saved blobs; ${data.bytes} bytes. Run sync to apply the choice to available sources.`;
  if (command === 'doctor') return `${data.ok ? 'OK' : 'Needs attention'} — ${cell(data.database)}\n${table(['CHECK', 'STATUS', 'DETAIL'], data.checks.map((c: any) => [c.name, c.ok ? 'ok' : 'failed', c.message]))}${data.next ? `\n${data.next}` : ''}`;
  if (command === 'commands') return table(['COMMAND', 'EFFECT', 'DESCRIPTION'], commands.map(c => [c.name, c.effect, c.summary]));
  return JSON.stringify(data, null, 2).replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, cell);
}

/** Command runner shared by the npm entry point and fixture tests. */
export async function runCli(argv: string[], io: CLIOptions = {}): Promise<number> {
  const stdout = io.stdout || (text => { process.stdout.write(text); }), stderr = io.stderr || (text => { process.stderr.write(text); });
  let command = 'cli', json = argv.includes('--json'), library: LibraryService | undefined;
  const emit = (data: unknown, text?: string) => stdout((json ? JSON.stringify({ schemaVersion: 1, command, data }) : text ?? human(command, data)) + '\n');
  try {
    const parsed = parseCLI(argv), options = parsed.options, args = parsed.args;
    json = options.json === true;
    const definition = parsed.command;
    command = definition?.name || (options.version ? 'version' : 'help');
    if (options.version) { emit({ version: io.version || 'development' }, `SessionGraph ${io.version || 'development'}`); return 0; }
    if (!definition || options.help || command === 'help') {
      const target = command === 'help' && args.length ? resolveCommand(args.join(' ')) : command === 'help' ? undefined : definition;
      if (command === 'help' && args.length && !target) invalid('Unknown help topic. Use sessiongraph commands.');
      emit(manifest(target), help(target)); return 0;
    }
    if (command === 'commands') { emit(manifest()); return 0; }
    if (command === 'docs') {
      const target = args.length ? resolveCommand(args.join(' ')) : undefined;
      if (args.length && !target) invalid('Unknown documentation topic. Use sessiongraph commands.');
      const markdown = markdownDocs(target); emit({ markdown }, markdown); return 0;
    }
    const ask = terminalPrompt(json, io.ask);
    const manage = io.manageWorker ?? (io.installation ? workerManager(io.installation) : undefined);
    if (command === 'sync') validateSync(options, ask);
    if (command === 'update') {
      if (options['data-dir']) invalid('update installs SessionGraph itself. Use index --data-dir to upgrade and index a library.');
      if (!io.installation) throw new LibraryError('UPDATE_INSTALLATION', 'Run ssg update from an installed SessionGraph CLI.');
      const progress = (message: string) => { if (!json) stderr(cell(message) + '\n'); };
      const updated = await (io.update ? io.update(io.installation, io.version || 'development', progress)
        : updateCli(io.installation, io.version || 'development', { progress }));
      if (updated.updated && (!io.update || io.manageWorker)) {
        try { await manage?.(databasePath(), 'restart'); }
        catch { stderr('Update installed. Run ssg doctor --repair to restart background sync.\n'); }
      }
      emit(updated);
      return 0;
    }
    if (command === 'sources purge') {
      if (options['dry-run'] && options.yes) invalid('Choose --dry-run or --yes, not both.');
      if (!!options.all === !!args.length) invalid('Choose source IDs or --all.');
      if (!options['dry-run'] && !options.yes && (json || !io.confirm && !process.stdin.isTTY)) invalid('Purging saved history requires --yes in noninteractive mode. Use --dry-run to preview.');
    }
    const text = (name: string) => options[name] as string | undefined;
    const version = io.version || 'development';
    const port = Number(text('port') ?? 4783);
    const directory = text('data-dir');
    const path = databasePath(directory ? { ...process.env, SESSIONGRAPH_DATA_DIR: localPath(directory) } : process.env);
    const slug = text('to');
    if (['login', 'logout', 'workspaces'].includes(command)) {
      const { identifyLegacy, logout, workspaceList } = await import('./cloud-workspaces');
      library = io.openLibrary ? await io.openLibrary(path) : new LibraryService(new SessionGraphStore(path), []);
      const { store } = library;
      if (command === 'login') {
        const { login } = await import('./cloud-login');
        const wasAutomatic = automatic(store);
        const workspaces = await login(store, {
          noBrowser: !!options['no-browser'], signal: io.signal,
          show: (url, code) => stderr(`Approve sign-in on this computer. Match code ${code} in your browser:\n${url}\n`),
        });
        if (wasAutomatic && !automatic(store)) await reconcileWorker(store, manage);
        emit({ workspaces });
      } else {
        await identifyLegacy(store, io.signal);
        if (command === 'logout') {
          const list = workspaceList(store);
          let selected = args[0];
          if (!selected && list.length > 1 && ask)
            selected = list[(await choose(ask, 'Disconnect which workspace?', list.map(w => w.slug)))[0]].slug;
          const wasAutomatic = list.some(w => (!selected || w.slug === selected) && w.automatic);
          try { emit(await logout(store, selected, io.signal)); }
          finally {
            if (wasAutomatic && !automatic(store)) {
              const error = await reconcileWorker(store, manage);
              if (error) stderr(error + '\n');
            }
          }
        } else emit({ workspaces: workspaceList(store) });
      }
      return 0;
    }
    if (command === 'projects') {
      const { projectInventory, changeProjects, allWarning } = await import('./cloud-projects');
      const { cloudClient } = await import('./cloud-sync');
      const changes = [options.publish, options['clear-catalog']].filter(Boolean).length;
      if (changes > 1 || !!changes !== !!options.yes) invalid('Choose one picker change and confirm it with --yes.');
      library = io.openLibrary ? await io.openLibrary(path) : new LibraryService(new SessionGraphStore(path, { readOnly: true }), []);
      const { destination } = await import('./cloud-workspaces');
      const token = changes || slug ? destination(library.store, slug).token : undefined;
      const inventory = await projectInventory(library.store);
      if (!token) { emit(inventory); return 0; }
      const request = cloudClient(token, io.signal).projects;
      let policy = await request();
      const { version } = policy;
      if (!changes) {
        if (policy.mode === 'all') stderr(allWarning + '\n');
        emit({ ...inventory, policy });
      } else {
        const catalog = options.publish ? inventory.projects.map(({ id, label }) => ({ id, label })) : [];
        policy = await changeProjects(request, { version, catalog });
        emit({ ...inventory, policy, published: catalog.length });
      }
      return 0;
    }
    if (command === 'sources connect') {
      if (!options.yes) invalid('Use --yes to allow remote source and auto-import settings for this library.');
      const { cloudClient, cloudConnect } = await import('./cloud-sync');
      const { destination } = await import('./cloud-workspaces');
      library = io.openLibrary ? await io.openLibrary(path) : new LibraryService(new SessionGraphStore(path), (await import('./adapters')).adapters);
      const client = cloudClient(destination(library.store, slug).token, io.signal);
      emit(await cloudConnect(library, { once: !!options.once, signal: io.signal, progress: json ? undefined : message => stderr(cell(message) + '\n') }, client.report));
      return 0;
    }
    if (command === 'api') {
      if (directory) invalid('Use --port to select a running API.');
      const { getLocalApi } = await import('./agent-http');
      const result = await getLocalApi(port, args[0]);
      stdout(JSON.stringify(result.body, null, json ? undefined : 2) + '\n'); return result.ok ? 0 : 1;
    }
    if (command === 'serve' || command === 'mcp') {
      if (command === 'mcp' && json) invalid('Use mcp without --json for the stdio protocol.');
      const http = command === 'serve' ? await import('./agent-http') : undefined;
      const credential = http?.apiCredential(process.env);
      if (http && (!Number.isInteger(port) || port > 65535)) invalid('Port must be 0–65535.');
      library = io.openLibrary ? await io.openLibrary(path) : new LibraryService(new SessionGraphStore(path), (await import('./adapters')).adapters);
      library.store.db.exec('PRAGMA query_only=ON');
      if (http && credential) {
        const server = await http.startAgentHttp(library, port, credential, version);
        setTimeout(() => { try { library?.warm(); } catch { /* Queries build on demand. */ } }, 25);
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const closed = new Promise<void>(resolve => server.once('close', resolve));
        const stop = () => { server.close(); server.closeAllConnections(); };
        process.once('SIGINT', stop); process.once('SIGTERM', stop);
        try { if (json) emit({ url }); else stderr(`Listening on ${url}\n`); await closed; }
        finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
      } else await (await import('./agent-mcp')).runAgentMcp(library, version);
      return 0;
    }
    let now = io.now ?? Date.now(), cursor = text('cursor');
    const windowCursor = ['sessions', 'search', 'stats'].includes(command);
    if (windowCursor && cursor) {
      try {
        if (cursor.length > 1024 || !/^[\w-]+$/.test(cursor)) throw new Error();
        const value = JSON.parse(Buffer.from(cursor, 'base64url').toString());
        if (value.version !== 1 || !Number.isSafeInteger(value.at) || value.at < 0 || typeof value.cursor !== 'string' || !value.cursor) throw new Error();
        now = value.at; cursor = value.cursor;
      } catch { invalid('Invalid cursor. Use nextCursor from the previous response.'); }
    }
    const filters: SessionFilters = {
      sources: options.source as string[] | undefined, directory: text('directory') ? localPath(text('directory')!) : undefined,
      project: text('project'), model: text('model'), archived: text('archived') as SessionFilters['archived'], raw: options.raw === true,
      since: text('since') ? parseDate(text('since')!, now) : undefined, until: text('until') ? parseDate(text('until')!, now, true) : undefined,
    };
    if (filters.since !== undefined && filters.until !== undefined && filters.since > filters.until) invalid('--since must not be later than --until.');
    const paging = { limit: text('limit') ? pageLimit(Number(text('limit'))) : undefined, cursor };
    if (command === 'doctor' && !json) stderr('Checking library…\n');
    library = io.openLibrary ? await io.openLibrary(path) : new LibraryService(new SessionGraphStore(path), (await import('./adapters')).adapters);
    let data: unknown;
    switch (command) {
      case 'status': data = syncStatus(library.store, slug); break;
      case 'sync': {
        const result = await runSync(library, options, { ask, manage, signal: io.signal, progress: json ? undefined : message => stderr(cell(message) + '\n') });
        emit(result);
        return ('failed' in result && result.failed || 'serviceError' in result && result.serviceError || result.workspaces.some(w => 'error' in w && w.error)) ? 1 : 0;
      }
      case 'watch': {
        if ((!library.store.autoImportEnabled() || !library.store.selected().length) && !automatic(library.store))
          invalid('Choose sources and enable auto-import first: ssg sources setup t3-code opencode --auto-import on');
        const { BackgroundSync } = await import('./background-sync');
        const watcher = new BackgroundSync(library.importer, { progress: json ? undefined : message => stderr(cell(message) + '\n') });
        let stop!: () => void;
        const promise = new Promise<void>(resolve => { stop = resolve; });
        process.once('SIGINT', stop); process.once('SIGTERM', stop);
        io.signal?.addEventListener('abort', stop, { once: true });
        try {
          if (!io.signal?.aborted) {
            watcher.start(true);
            emit({ watching: true }, 'Watching selected sources. Press Ctrl+C to stop.');
            await promise;
          }
        } finally {
          process.off('SIGINT', stop); process.off('SIGTERM', stop);
          io.signal?.removeEventListener('abort', stop);
          watcher.close(); await watcher.idle();
        }
        return 0;
      }
      case 'sources list': data = await library.discoverSources(); break;
      case 'sources setup': data = await library.setupSources(args, { detected: options.detected === true, path: text('path'), defaultPath: options['default-path'] === true, autoImport: options['auto-import'] === undefined ? undefined : options['auto-import'] === 'on' }); break;
      case 'sources remove': data = library.removeSources(args, options.all === true); break;
      case 'sources purge': {
        if (!options['dry-run'] && !options.yes) {
          const preview = library.purgeSources(args, { all: options.all === true, dryRun: true });
          stderr(human(command, preview) + '\n');
          const prompt = `Permanently purge this saved history from ${cell(library.store.path)}? [y/N] `;
          const confirmed = io.confirm ? await io.confirm(prompt) : await (async () => {
            const { createInterface } = await import('node:readline/promises');
            const input = createInterface({ input: process.stdin, output: process.stderr });
            try { return /^y(?:es)?$/i.test((await input.question(prompt)).trim()); }
            finally { input.close(); }
          })();
          if (!confirmed) { emit({ ...preview, cancelled: true }, 'Purge cancelled. No history deleted.'); return 0; }
        }
        data = library.purgeSources(args, { all: options.all === true, dryRun: options['dry-run'] === true, confirmed: !options['dry-run'] });
        break;
      }
      case 'sources sync':
        if (!json) stderr('Syncing local sources…\n');
        data = await library.importSessions(args); break;
      case 'sessions': data = library.listSessions(filters, paging); break;
      case 'search': data = await library.searchSessions(args[0], filters, { ...paging, mode: text('mode') as 'hybrid' | 'keyword' | undefined }); break;
      case 'index': {
        if (!json) stderr('Indexing saved history…\n');
        const controller = new AbortController(), stop = () => controller.abort();
        process.once('SIGINT', stop); process.once('SIGTERM', stop);
        try {
          const status = await library.indexHistory({
            signal: io.signal ? AbortSignal.any([io.signal, controller.signal]) : controller.signal,
            progress: !json && process.stderr.isTTY ? status => stderr(`${status.indexed.toLocaleString('en')} / ${status.total.toLocaleString('en')} sessions indexed\n`) : undefined,
          });
          data = status;
        } finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
        break;
      }
      case 'attachments': data = library.attachmentStorage(options.store === undefined ? undefined : options.store === 'on'); break;
      case 'similar': data = library.similarSessions(args[0], paging); break;
      case 'semantic status': data = library.semanticStatus(); break;
      case 'show': data = library.getSession(args[0]); break;
      case 'messages': data = library.getMessages(args[0], paging); break;
      case 'timeline': data = library.getTimeline(args[0]); break;
      case 'commits': data = library.getCommits(args[0], paging); break;
      case 'events': data = library.getEvents(args[0], { cursor: text('cursor'), item: text('item'), filter: text('filter'), revision: text('revision') }); break;
      case 'files': data = library.getFileChanges(args[0], text('cursor')); break;
      case 'relationships': data = library.getRelationships(args[0], paging); break;
      case 'stats': data = library.getStats(filters, text('group-by'), paging); break;
      case 'graph': data = library.getGraph(filters); break;
      case 'doctor': {
        const controller = new AbortController(), stop = () => controller.abort();
        const progress = json ? undefined : (message: string) => stderr(message + '\n');
        const started = performance.now();
        const timer = progress && setInterval(() => progress(`Still checking… ${Math.floor((performance.now() - started) / 1000)}s elapsed`), 10_000);
        if (options.deep) { process.once('SIGINT', stop); process.once('SIGTERM', stop); }
        let report;
        try {
          report = await library.diagnose({
            deep: !!options.deep, progress,
            signal: io.signal ? AbortSignal.any([io.signal, controller.signal]) : controller.signal,
          });
        } finally {
          clearInterval(timer);
          process.off('SIGINT', stop); process.off('SIGTERM', stop);
        }
        if (options.repair) {
          progress?.('Updating the sync worker…');
          await reconcileWorker(library.store, manage, true);
        }
        const status = syncStatus(library.store);
        if (automatic(library.store) || status.worker.error) {
          const ok = !status.worker.error && (!automatic(library.store) || !status.autoImport || status.worker.running || !!options.repair);
          report.checks.push({ name: 'background', ok, message: status.worker.error || (ok ? 'Configured' : 'Stopped. Run ssg doctor --repair.') });
        }
        for (const w of status.workspaces) if (w.state === 'expired' || w.error)
          report.checks.push({ name: w.slug, ok: false, message: w.state === 'expired' ? 'Expired. Run ssg login.' : w.error! });
        report.ok = report.checks.every(c => c.ok);
        data = report;
        break;
      }
      default: return invalid('Unknown command.');
    }
    if (windowCursor) {
      const result = (command === 'stats' ? (data as { groups: unknown }).groups : data) as { nextCursor: string | null };
      if (result.nextCursor) result.nextCursor = Buffer.from(JSON.stringify({ version: 1, at: now, cursor: result.nextCursor })).toString('base64url');
    }
    emit(data);
    return command === 'sources sync' && (data as { failed: number }).failed > 0 || command === 'doctor' && !(data as { ok: boolean }).ok
      || command === 'sources purge' && (data as { warnings: string[] }).warnings.length > 0 ? 1 : 0;
  } catch (error) {
    const failure = storageFailure(error) ?? (error instanceof EventReadError ? new LibraryError(error.status === 409 ? 'STALE_CURSOR' : error.status === 404 ? 'NOT_FOUND' : 'INVALID_ARGUMENT', error.message, error.status === 400 ? 2 : 1)
      : new LibraryError('OPERATION_FAILED', 'Local operation failed.'));
    if (json) stdout(JSON.stringify({ schemaVersion: 1, command, error: { code: failure.code, message: failure.message } }) + '\n');
    else stderr(`sessiongraph: ${cell(failure.message)}\n`);
    return failure.exitCode;
  } finally { library?.close(); }
}
