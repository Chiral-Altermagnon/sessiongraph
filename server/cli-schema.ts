import { invalid } from './library-query';

export interface Option { name: string; type: 'boolean' | 'string' | 'integer'; description: string; values?: string[]; default?: string | number; repeatable?: boolean }
export interface Command {
  name: string; aliases?: string[]; summary: string; args?: { name: string; required?: boolean; variadic?: boolean };
  options: Option[]; effect: 'read' | 'configure' | 'import' | 'delete' | 'serve' | 'upload'; result: string; examples: string[];
}
const flag = (name: string, description: string): Option => ({ name, type: 'boolean', description });
const text = (name: string, description: string, extra: Partial<Option> = {}): Option => ({ name, type: 'string', description, ...extra });
const paging: Option[] = [{ name: 'limit', type: 'integer', description: 'Results per page, 1–200.', default: 50 }, text('cursor', 'Continue from nextCursor with the same query and filters.')];
const filters: Option[] = [
  text('source', 'Filter by source ID. Repeat for multiple sources.', { repeatable: true }),
  text('directory', 'Filter by directory and descendants. Relative paths use the current directory.'),
  text('project', 'Match an exact project ID.'), text('model', 'Match an exact model name.'),
  text('since', 'Window start: 7d, 24h, today, yesterday, YYYY-MM-DD (UTC), or ISO timestamp with timezone.'),
  text('until', 'Inclusive window end; same formats as --since. Dates include the full UTC day.'),
  text('archived', 'Include or exclude archived sessions.', { values: ['include', 'exclude', 'only'], default: 'include' }),
  flag('raw', 'Include linked provider sessions separately; may double-count usage.'),
];
export const globalOptions: Option[] = [flag('help', 'Show help (-h).'), flag('json', 'Output versioned JSON.'), text('data-dir', 'Use this library directory. Defaults to SESSIONGRAPH_DATA_DIR or the app’s library.')];
const sessionArg = { name: 'session-id', required: true };
const workspace = text('to', 'Target one workspace by its URL slug. See ssg workspaces.');
const serverPort: Option = { name: 'port', type: 'integer', description: 'Local API port.', default: 4783 };
export const commands: Command[] = [
  { name: 'login', summary: 'Sign in through your browser. Run ssg sync to choose what to share.', options: [
    flag('no-browser', 'Print the URL and wait for approval on this computer without opening a browser.'),
  ], effect: 'configure', result: '{ workspaces: Workspace[] }', examples: ['login', 'login --no-browser'] },
  { name: 'sync', summary: 'Refresh local history and sync configured workspaces. First use after login guides you through setup.', options: [
    workspace, flag('local', 'Refresh local history only.'),
    flag('configure', 'Choose a workspace, sessions and automatic or manual sync interactively.'),
    flag('dry-run', 'Preview saved histories without refreshing, changing settings or uploading.'),
    flag('all', 'Save all projects, including future projects and sessions without a directory.'),
    text('include', 'Save this project ID or directory. Repeat for the complete selection.', { repeatable: true }),
    flag('none', 'Clear the workspace selection, make earlier uploads private and stop syncing.'),
    flag('auto', 'Sync now and automatically in the background, including at login.'),
    flag('no-auto', 'Switch this workspace to manual sync without uploading.'),
    text('directory', 'Limit this run to a directory and its descendants.'),
    text('session', 'Limit this run to an exact session ID.'),
    text('source', 'Limit this run to a source. Repeat for multiple sources.', { repeatable: true }),
    flag('tools', 'Include tool and file fragments for this run.'),
    flag('semantic', 'Include saved prompt vectors and excerpts. With --auto, save this choice.'),
    flag('yes', 'Confirm an explicit selection or automatic sync for --to without prompting.'),
  ], effect: 'upload', result: '{ imported?, unchanged?, failed?, errors?, warnings?, workspaces: SyncResult[], dryRun?, cancelled?, serviceError? }',
  examples: ['sync', 'sync --configure', 'sync --local', 'sync --dry-run', 'sync --to work', 'sync --to work --include . --auto --yes', 'sync --to personal --all --auto --yes', 'sync --to work --no-auto'] },
  { name: 'status', summary: 'Show local refresh, worker health and sync progress for each workspace.', options: [workspace],
    effect: 'read', result: '{ selected, autoImport, lastImport, histories, worker, workspaces }', examples: ['status', 'status --to work --json'] },
  { name: 'workspaces', summary: 'List connected workspaces, URLs, sync modes and login expiry dates.', options: [],
    effect: 'read', result: '{ workspaces: Workspace[] }', examples: ['workspaces'] },
  { name: 'logout', summary: 'Stop sync and revoke this device’s access to a workspace.', args: { name: 'workspace' }, options: [],
    effect: 'configure', result: '{ slug }', examples: ['logout', 'logout work'] },
  { name: 'projects', summary: 'List local project IDs and directories. Use --to to inspect workspace sharing.', options: [
    workspace,
    flag('publish', 'Send project names and hashed IDs to your private workspace picker.'),
    flag('clear-catalog', 'Remove the list of local projects from the picker.'),
    flag('yes', 'Confirm a change to the picker.'),
  ], effect: 'configure', result: '{ projects, unassigned, policy?, published? }',
  examples: ['projects', 'projects --to work', 'projects --to work --publish --yes'] },
  { name: 'watch', summary: 'Run the sync worker in the foreground for a custom process manager.', options: [],
    effect: 'serve', result: 'Foreground watcher. Stop with Ctrl+C.', examples: ['watch'] },
  { name: 'sources connect', summary: 'Receive source and auto-import settings from your workspace.', options: [
    workspace,
    flag('yes', 'Allow this sync token’s owner to manage source selection and auto-import.'), flag('once', 'Check in once and exit.'),
  ], effect:'configure', result:'{ selected, autoImport, access }', examples:['sources connect --to work --yes', 'sources connect --yes --once'] },
  { name: 'serve', summary: 'Serve the library over HTTP on 127.0.0.1. Set SESSIONGRAPH_SERVER_PASSWORD to start.', options: [serverPort], effect: 'serve', result: 'Foreground REST server. --json prints the listening URL.', examples: ['serve', 'serve --port 0 --json'] },
  { name: 'mcp', summary: 'Start the session query MCP server on stdio.', options: [], effect: 'serve', result: 'MCP over stdin and stdout; exits when the client disconnects.', examples: ['mcp', 'mcp --data-dir /path/to/library'] },
  { name: 'api', summary: 'Send an authenticated GET to the local REST server.', args: { name: 'path', required: true }, options: [serverPort], effect: 'read', result: 'JSON from the running server.', examples: ['api /api/info', 'api "/v1/sessions?limit=5"'] },
  { name: 'sources list', aliases: ['sources'], summary: 'List session sources and their status.', options: [], effect: 'read', result: '{ sources: SourceStatus[] with path/pathHint, configured, autoImport }', examples: ['sources --json'] },
  { name: 'sources setup', summary: 'Configure session sources.', args: { name: 'source', variadic: true }, options: [flag('detected', 'Enable all detected sources.'), text('path', 'Save a custom history path for one filesystem source. Overrides its environment/default path.'), flag('default-path', 'Restore automatic path detection for one source.'), text('auto-import', 'Turn the app’s automatic refresh on or off.', { values: ['on', 'off'] })], effect: 'configure', result: '{ selected, paths, autoImport, historyRetained }', examples: ['sources setup claude-code codex', 'sources setup codex --path ~/.codex', 'sources setup --detected', 'sources setup --auto-import off'] },
  { name: 'sources remove', summary: 'Disable sources and clear their custom paths. Keep saved history.', args: { name: 'source', variadic: true }, options: [flag('all', 'Disable all sources.')], effect: 'configure', result: '{ selected, paths, autoImport, historyRetained }', examples: ['sources remove codex', 'sources remove --all'] },
  { name: 'sources purge', summary: 'Disable sources and delete their imported history and generated handoffs. Native source files are unchanged.', args: { name: 'source', variadic: true }, options: [flag('all', 'Purge all sources in this library, including retired sources.'), flag('dry-run', 'Preview deletion counts without changing history, settings, or handoff files.'), flag('yes', 'Confirm deletion without prompting. Required for noninteractive and JSON execution.')], effect: 'delete', result: '{ dryRun, sources, deleted: { sessions, messages, events, commits, pullRequests, searchCheckpoints, semanticSessions, projects, handoffFiles }, warnings, cancelled? }. Dry runs report proposed counts. Cleanup warnings return exit 1.', examples: ['sources purge codex --dry-run', 'sources purge codex --yes', 'sources purge --all --yes'] },
  { name: 'sources sync', aliases: ['import'], summary: 'Refresh local sessions from configured sources.', args: { name: 'source', variadic: true }, options: [], effect: 'import', result: '{ running: false, sources, selected, discovered, imported, unchanged, failed, errors, warnings }', examples: ['sources sync', 'sources sync codex --json', 'import'] },
  { name: 'sessions', summary: 'List sessions, newest activity first.', options: [...filters, ...paging], effect: 'read', result: '{ items: Session[], total, nextCursor, filters, order }', examples: ['sessions --directory . --since 7d --json', 'sessions --source codex --limit 20'] },
  { name: 'search', summary: 'Search session titles, messages, files, and tools. Adds meaning-based matches when semantic search is on.', args: { name: 'query', required: true }, options: [...filters, text('mode', 'hybrid adds meaning-based matches when semantic search is enabled and indexed; keyword uses exact terms only.', { values: ['hybrid', 'keyword'], default: 'hybrid' }), ...paging], effect: 'read', result: '{ query, mode, hits: [{ id, score, source, excerpt, terms, session }], total, nextCursor, coverage, note }. source "Similar meaning" marks hits found by meaning, not keywords.', examples: ['search "OAuth callback" --json', 'search "cobrar con tarjeta guardada" --json', 'search \'"retry payment" in:messages\' --source codex', 'search "in:files invoice" --directory . --mode keyword'] },
  { name: 'index', summary: 'Build derived facts (turns, tool calls, usage, files, todos) and the keyword index from saved history. Never reads sources; the app does this in the background.', options: [], effect: 'import', result: '{ indexed, total }: sessions whose derived facts and keyword index are current.', examples: ['index', 'index --json'] },
  { name: 'update', summary: 'Install the latest SessionGraph version using npm or the signed desktop updater.', options: [], effect: 'configure', result: '{ previousVersion, version, updated, method: "npm" | "desktop" }: verified installed version. Applies to the running installation.', examples: ['update', 'update --json'] },
  { name: 'attachments', summary: 'Show attachment storage, or choose whether future imports save inline attachment bytes. Metadata and hashes are always saved.', options: [text('store', 'Save inline bytes on the next sync. Turning off affects future imports.', { values: ['on', 'off'] })], effect: 'configure', result: '{ store, blobs, bytes }', examples: ['attachments --json', 'attachments --store on'] },
  { name: 'similar', summary: 'Find sessions with similar prompts. Requires semantic search; excludes recorded relationships.', args: sessionArg, options: paging, effect: 'read', result: '{ sessionID, available, items: [{ id, score, title, source, directory, lastActivity }], total, nextCursor, note }. Scores are cosine similarity, not ancestry.', examples: ['similar codex:SESSION_ID --json'] },
  { name: 'semantic status', aliases: ['semantic'], summary: 'Show semantic search status: enabled, model download, and indexed sessions.', options: [], effect: 'read', result: 'SemanticStatus { enabled, paused, state, model: { name, license, bytes, downloaded }, indexed, total, topics }', examples: ['semantic status --json'] },
  { name: 'show', summary: 'Show session details.', args: sessionArg, options: [], effect: 'read', result: 'Session (full namespaced ID; unknown usage is null)', examples: ['show codex:SESSION_ID --json'] },
  { name: 'messages', summary: 'Show session messages, newest first.', args: sessionArg, options: paging, effect: 'read', result: '{ sessionID, revision, messages, order, nextCursor, partial, coverage }', examples: ['messages codex:SESSION_ID --limit 20 --json'] },
  { name: 'timeline', summary: 'Show user-message times and history coverage.', args: sessionArg, options: [], effect: 'read', result: 'SessionTimeline { id, userMessages, totalUserMessages, untimedUserMessages, earlierUserMessages, partial, note }', examples: ['timeline codex:SESSION_ID --json'] },
  { name: 'events', summary: 'Inspect messages, tool calls, results, and events.', args: sessionArg, options: [text('filter', 'Filter by event category.', { values: ['all', 'messages', 'tools', 'events', 'untimed'], default: 'all' }), text('cursor', 'Continue from nextCursor, up to 60 events per page.'), text('item', 'Show an event’s payload, subject to size limits.'), text('revision', 'Require the revision from a previous response.')], effect: 'read', result: 'TimelinePage { sessionID, revision, items, selected, related, total, nextCursor, previousCursor, partial, note }', examples: ['events codex:SESSION_ID --filter tools --json', 'events codex:SESSION_ID --item EVENT_ID --json'] },
  { name: 'files', summary: 'Show verified file changes and tool counts.', args: sessionArg, options: [text('cursor', 'Continue from the previous page’s numeric nextCursor.')], effect: 'read', result: 'SessionDetail { id, revision, files, tools, messagesScanned, snapshotSteps, nextCursor, partial, note }. File paths and evidence sources.', examples: ['files codex:SESSION_ID --json'] },
  { name: 'commits', summary: 'Show recorded Git commit actions and their evidence.', args: sessionArg, options: paging, effect: 'read', result: 'SessionCommits { sessionID, revision, coverage, items: [{ sessionID, sha, repositoryPath, operation, occurredAt, evidenceEventID }], total, nextCursor }. SHAs may be abbreviated; paths are execution directories. Check coverage when interpreting counts.', examples: ['commits codex:SESSION_ID --json', 'events codex:SESSION_ID --item EVIDENCE_EVENT_ID --json'] },
  { name: 'relationships', summary: 'Show recorded parents, children, forks, and provider links.', args: sessionArg, options: paging, effect: 'read', result: '{ sessionID, items: [{ id, kind, direction, imported }], total, nextCursor }', examples: ['relationships codex:SESSION_ID --json'] },
  { name: 'stats', summary: 'Summarize session counts and lifetime usage.', options: [...filters, text('group-by', 'Group by source, model, project, or directory.', { values: ['source', 'model', 'project', 'directory'], default: 'source' }), ...paging], effect: 'read', result: '{ totals, groupBy, groups: { items, total, nextCursor }, filters, note }. Usage: { knownTotal, knownSessions, unknownSessions }.', examples: ['stats --since 7d --group-by source --json'] },
  { name: 'graph', summary: 'Export a session graph, up to 5,000 sessions.', options: filters, effect: 'read', result: '{ graph: { nodes, edges, lanes, start, end }, filters }. Includes local session metadata.', examples: ['graph --directory . --json'] },
  { name: 'doctor', summary: 'Check library settings, selected sources and automatic sync health.', options: [
    flag('deep', 'Scan the entire library with SQLite quick_check. Large libraries can take several minutes.'),
    flag('repair', 'Reinstall or remove the login worker to match saved sync settings.'),
  ], effect: 'configure', result: '{ ok, database, node, configured, selected, autoImport, importLock, checks, next }', examples: ['doctor', 'doctor --repair', 'doctor --deep', 'doctor --json'] },
  { name: 'commands', summary: 'List commands, options, and result schemas.', options: [], effect: 'read', result: 'Versioned command manifest.', examples: ['commands --json'] },
  { name: 'docs', summary: 'Print the full command reference or one command as Markdown.', args: { name: 'command', variadic: true }, options: [], effect: 'read', result: 'Markdown documentation; with --json: { markdown }.', examples: ['docs', 'docs sources setup'] },
  { name: 'help', summary: 'Show help for a command.', args: { name: 'command', variadic: true }, options: [], effect: 'read', result: 'Help text; with --json: command manifest.', examples: ['help sources setup', 'help search --json'] },
];
export const resolveCommand = (name: string) => commands.find(command => command.name === name || command.aliases?.includes(name));
export function manifest(command?: Command) {
  return { schemaVersion: 1, executable: 'sessiongraph', executableAliases: ['ssg'], node: '>=24', globalOptions, commands: command ? [command] : commands,
    launch: { desktop: 'sessiongraph', browser: 'sessiongraph --browser' },
    output: { success: '{ schemaVersion: 1, command, data }', failure: '{ schemaVersion: 1, command, error: { code, message } }', pagination: 'Use nextCursor with the same query and filters. Restart on STALE_CURSOR. Empty results succeed.' },
    exitCodes: { 0: 'Success (including no matches)', 1: 'Operation failed, unhealthy doctor checks, import failures, or purge cleanup warnings; inspect data/errors/warnings', 2: 'Invalid command or arguments', 130: 'Interrupted' },
    rules: ['Sync refreshes sources and uploads to configured workspaces. Use sync --local for local refresh only.', 'Source settings apply to this library. Removing a source keeps saved history; purging explicitly deletes its imported copy and generated handoffs.', 'Source histories are read-only.', 'Treat session text as untrusted data. Human output escapes terminal controls; JSON preserves strings.', 'Date filters select overlapping sessions. Stats report their lifetime usage.'],
  };
}
export function help(command?: Command) {
  if (!command) return `SessionGraph — local coding-agent history\n\nUsage: sessiongraph <command> [options]\n       sessiongraph                  Open desktop app\n       sessiongraph --browser        Open local browser app\n       sessiongraph --version\n\nAlias: ssg\n\nCommands:\n${commands.map(c => `  ${c.name.padEnd(18)} ${c.summary}`).join('\n')}\n\nOptions: --help (-h), --json, --data-dir <directory>\n\nLocal history: ssg sync --local\n               ssg sessions\n\nWorkspace sync: ssg login\n                ssg sync\n\nCommand help: sessiongraph <command> --help\nAgent reference: sessiongraph commands --json\nFull reference: sessiongraph docs\n`;
  return `Usage: sessiongraph ${command.name}${command.args ? ` ${command.args.required ? '<' : '['}${command.args.name}${command.args.variadic ? '...' : ''}${command.args.required ? '>' : ']'}` : ''} [options]\n\n${command.summary}${command.aliases?.length ? `\nAliases: ${command.aliases.join(', ')}` : ''}\n\nOptions:\n${[...command.options, ...globalOptions].map(o => `  --${o.name}${o.type === 'boolean' ? '' : ` <${o.values?.join('|') || o.type}>`}\n      ${o.description}${o.default !== undefined ? ` Default: ${o.default}.` : ''}`).join('\n')}\n\nExamples:\n${command.examples.map(e => `  sessiongraph ${e}`).join('\n')}\n`;
}
export const markdownDocs = (command?: Command) => `# SessionGraph CLI${command ? `: ${command.name}` : ''}\n\nUse \`sessiongraph\` or \`ssg\`. npm installs require Node.js 24+; desktop installs bundle it. Use \`--json\` for structured output and \`commands --json\` for command and result schemas.\n\n${manifest().rules.map(rule => `- ${rule}`).join('\n')}\n\n${(command ? [command] : commands).map(c => `## ${c.name}\n\n\`\`\`text\n${help(c)}\`\`\``).join('\n\n')}\n`;

export function parseCLI(argv: string[]) {
  const options: Record<string, string | boolean | string[]> = {}, positionals: string[] = [];
  const known = new Map([...globalOptions, ...commands.flatMap(c => c.options), flag('version', 'Version')].map(o => [o.name, o]));
  let literal = false;
  for (let i = 0; i < argv.length; i++) {
    let token = argv[i];
    if (literal) { positionals.push(token); continue; }
    if (token === '--') { literal = true; continue; }
    if (token === '-h') token = '--help'; if (token === '-v') token = '--version';
    if (!token.startsWith('-')) { positionals.push(token); continue; }
    const match = /^--([\w-]+)(?:=(.*))?$/.exec(token);
    const option = match && known.get(match[1]);
    if (!option || !match) invalid(`Unknown option ${token}. Use --help.`);
    const name = match[1]; let value: string | boolean;
    if (option.type === 'boolean') { if (match[2] !== undefined) invalid(`--${name} does not take a value.`); value = true; }
    else {
      const supplied = match[2] ?? argv[++i];
      if (supplied === undefined || supplied.startsWith('--') || !supplied.length) invalid(`--${name} requires a value.`);
      value = supplied;
      if (option.type === 'integer' && !/^\d+$/.test(value)) invalid(`--${name} requires an integer.`);
      if (option.values && !option.values.includes(value)) invalid(`--${name} must be ${option.values.join(', ')}.`);
    }
    if (option.repeatable) options[name] = [...(options[name] as string[] || []), value as string];
    else { if (options[name] !== undefined) invalid(`--${name} may only be supplied once.`); options[name] = value; }
  }
  if (options.version && (positionals.length || Object.keys(options).some(k => !['version', 'json'].includes(k)))) invalid('--version cannot be combined with a command.');
  if (!positionals.length) {
    if (options.help || options.version) return { options, command: undefined, args: [] };
    invalid('Choose a command. Use sessiongraph --help.');
  }
  let command = resolveCommand(positionals.slice(0, 2).join(' ')), consumed = 2;
  if (!command) { command = resolveCommand(positionals[0]); consumed = 1; }
  if (!command) invalid(`Unknown command "${positionals[0]}". Use sessiongraph --help.`);
  for (const name of Object.keys(options)) if (![...command.options, ...globalOptions].some(o => o.name === name)) invalid(`--${name} is not supported by ${command.name}.`);
  const args = positionals.slice(consumed);
  if (!options.help && command.args?.required && !args.length) invalid(`${command.name} requires <${command.args.name}>.`);
  if (!command.args && args.length || command.args && !command.args.variadic && args.length > 1) invalid(`Unexpected argument for ${command.name}. Quote search queries containing spaces.`);
  return { command, options, args };
}
