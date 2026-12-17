import { createInterface } from 'node:readline/promises';
import { projectInventory, selectProjects, type ProjectChange, type ProjectPolicy } from './cloud-projects';
import { cloudSync, type Transport } from './cloud-sync';
import type { Configuration, Connection } from './cloud-workspaces';
import { invalid, LibraryError } from './library-query';
import type { SessionGraphStore } from './store';

export type Ask = (question: string) => Promise<string>;
export type SyncOptions = Record<string, boolean | string | string[]>;
type Selection = Extract<ProjectChange, { selection: unknown }>['selection'];
export const terminalCell = (value: unknown) => String(value ?? 'unknown').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

export function terminalPrompt(json: boolean, ask?: Ask): Ask | undefined {
  if (json) return;
  if (ask) return ask;
  if (!process.stdin.isTTY || !process.stderr.isTTY) return;
  return async question => {
    const input = createInterface({ input: process.stdin, output: process.stderr });
    const controller = new AbortController();
    input.once('SIGINT', () => controller.abort());
    input.once('close', () => controller.abort());
    try { return await input.question(question, { signal: controller.signal }); }
    catch { throw new LibraryError('INTERRUPTED', 'Cancelled.', 130); }
    finally { input.close(); }
  };
}

export async function choose(ask: Ask, title: string, labels: string[], multiple = false) {
  if (!labels.length) invalid('No choices available.');
  let query = '';
  for (;;) {
    const rows = labels.flatMap((label, i) => !query || label.toLowerCase().includes(query)
      ? [`  ${i + 1}. ${terminalCell(label)}`] : []);
    const reply = (await ask(`\n${title}\n${rows.join('\n') || '  No matches.'}\n${multiple ? 'Numbers separated by commas' : 'Number'}${labels.length > 10 ? ', /search' : ''} or q to cancel: `)).trim();
    if (reply.toLowerCase() === 'q') throw new LibraryError('INTERRUPTED', 'Cancelled.', 130);
    if (reply.startsWith('/')) { query = reply.slice(1).trim().toLowerCase(); continue; }
    const values = reply.split(/[,\s]+/);
    if ((multiple || values.length === 1) && values.every(v => /^\d+$/.test(v) && +v > 0 && +v <= labels.length))
      return [...new Set(values.map(v => +v - 1))];
  }
}

export async function chooseSources(ask: Ask, sources: string[]) {
  if (!sources.length) invalid('No sources detected. Run ssg sources setup to choose a history path.');
  const indices = await choose(ask, 'Which sources should SessionGraph import locally?', ['All detected sources', ...sources], true);
  return indices.includes(0) ? sources : indices.map(i => sources[i - 1]);
}

export function validateSync(o: SyncOptions, ask?: Ask) {
  const scope = [o.all, o.include, o.none].filter(Boolean).length;
  const filters = o.session || o.directory || o.source || o.tools;
  if (scope > 1 || o.directory && o.session) invalid('Choose one selection. Repeat --include for multiple projects.');
  if (o.configure && (!ask || scope || filters || o.yes || o.local || o.auto || o['no-auto'] || o.semantic || o['dry-run']))
    invalid('Run ssg sync --configure in a terminal, optionally with --to SLUG.');
  if ((scope || o.auto || o['no-auto'] || o.yes || o.session || o.directory || o.tools || o.semantic) && !o.to)
    invalid('Specify a workspace with --to SLUG.');
  if (o.local && o.to) invalid('Choose --local or --to.');
  if (o['no-auto'] && (scope || o.auto || o.yes || o.semantic || filters || o['dry-run']))
    invalid('Use ssg sync --to SLUG --no-auto on its own.');
  if ((scope || o.auto) && (filters || o['dry-run']) || o.none && (o.auto || o.semantic))
    invalid('Save the selection separately from one-time filters or previews.');
  if (o['dry-run'] && o.yes) invalid('Choose --dry-run or --yes.');
  if ((scope || o.auto) && !o.yes && !ask) invalid('Use --yes to save the selection and sync settings.');
}

export async function setupPlan(store: SessionGraphStore, target: Connection, remote: Transport,
  options: SyncOptions, ask?: Ask) {
  const saved = target.auto ?? target.manual;
  const policy = await remote.projects();
  const guided = !!options.configure || !(options.auto || options.all || options.include || options.none || options.yes);
  const selected = store.selected();
  let sources = saved && !guided ? selected.filter(s => saved.sources.includes(s)) : selected;
  let automatic = !!(options.auto || target.auto);
  let selection: Selection | undefined;
  let pickProjects = false;
  const keep = policy.mode === 'all' || policy.mode === 'selected' && policy.ids.length > 0;
  if (guided) {
    if (!ask) invalid('Run ssg sync --configure in a terminal or specify --to with --all or --include and --yes.');
    const choices = [
      ...(keep ? [['keep', 'Keep current selection']] : []),
      ['all', 'All sessions, including future projects and unassigned sessions'],
      ['projects', 'Choose projects and directories'],
      ['custom', 'Choose sources and projects'],
      ...(keep ? [['stop', 'Stop syncing and make all projects private']] : []),
    ];
    const [index] = await choose(ask, `Which sessions should sync to ${target.slug}?`, choices.map(c => c[1]));
    const choice = choices[index][0];
    if (choice === 'keep' && saved) sources = selected.filter(s => saved.sources.includes(s));
    if (choice === 'all') selection = { mode: 'all', confirmed: true };
    if (choice === 'projects') pickProjects = true;
    if (choice === 'custom') {
      sources = (await choose(ask, 'Which sources?', selected, true)).map(i => selected[i]);
      if ((await choose(ask, 'Which projects from those sources?', ['All, including unassigned sessions', 'Choose projects']))[0] === 0) {
        selection = { mode: 'all', confirmed: true };
      } else pickProjects = true;
    }
    if (choice === 'stop') selection = { mode: 'selected', projects: [] };
  } else if (options.all) selection = { mode: 'all', confirmed: true };
  else if (options.none) selection = { mode: 'selected', projects: [] };
  if (options.include || pickProjects) {
    const inventory = await projectInventory(store);
    const projects = options.include ? selectProjects(inventory, options.include as string[]) :
      (await choose(ask!, 'Choose the complete list of projects to share', inventory.projects.map(p =>
        `${p.label} · ${p.sessions} histories · ${p.directories.join(', ')}${policy.ids.includes(p.id) ? ' (selected)' : ''}`), true))
        .map(i => ({ id: inventory.projects[i].id, label: inventory.projects[i].label }));
    selection = { mode: 'selected', projects };
  }
  if (!selection && !keep) invalid('Choose projects with ssg sync --configure, --include or --all.');
  const stop = selection?.mode === 'selected' && !selection.projects.length;
  if (!stop && !sources.length) invalid('Choose sources before syncing. Run ssg sync --configure.');
  let semantic = !!(options.auto && options.semantic || saved?.semantic);
  if (guided && !stop && store.setting<{ enabled: boolean }>('semantic')?.enabled)
    semantic = (await choose(ask!, 'Include saved prompt vectors and excerpts?', ['No', 'Yes']))[0] === 1;
  if (guided && !store.setting<{ enabled: boolean }>('semantic')?.enabled) semantic = false;
  if (!stop && semantic && !store.setting<{ enabled: boolean }>('semantic')?.enabled) invalid('Enable local semantic search first.');
  if (guided && !stop) automatic = (await choose(ask!, 'How often?', ['Automatically in the background at login', 'Manually with ssg sync']))[0] === 0;
  const planned: ProjectPolicy = selection ? { version: policy.version, mode: selection.mode,
    ids: selection.mode === 'selected' ? selection.projects.map(p => p.id) : [] } : policy;
  const projects = planned.mode === 'all' ? 'all' : planned.ids.length;
  if (!options.yes) {
    const preview = stop ? undefined : await cloudSync(store, { dryRun: true, selectedOnly: true, sources, semantic: semantic || !!options.semantic, tools: false },
      { ...remote, projects: async () => planned });
    const summary = preview ? [
      `${preview.selected - preview.pending} histories · ${preview.partial} partial · ${preview.pending} pending`,
      projects === 'all' ? 'All projects, including personal, future and unassigned sessions.' : `${projects} selected projects.`,
      `Sources: ${sources.map(terminalCell).join(', ')}. Conversation text and metadata${semantic || options.semantic ? ', prompt vectors and excerpts' : ''}.`,
      ...(selection?.mode === 'selected' ? [selection.projects.map(p => terminalCell(p.label)).join(', ')] : []),
      automatic ? 'Sync now and automatically in the background at login.' : 'Sync now and on future runs of ssg sync.',
    ] : ['Stop syncing this workspace.'];
    if (selection?.mode === 'selected') summary.push('Omitted projects become private and their public links expire.');
    if (!/^y(es)?$/i.test((await ask!(`\n${summary.join('\n')}\nConfirm for ${target.slug}? [y/N] `)).trim())) return;
  }
  const config: Configuration | undefined = stop ? undefined : { id: target.key, sources, semantic, projects };
  return { selection, policy, automatic, config };
}
