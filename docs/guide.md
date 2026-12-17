# SessionGraph guide

Import local agent histories, explore relationships and changed files, search
conversations, and play their timeline. No account is needed for local use.

## Open SessionGraph

### Desktop

Download an installer from [Releases](https://github.com/arvindell/sessiongraph/releases/latest).
Installed apps bundle their runtime and need neither Node.js nor a development server.
On first launch, desktop releases install `sessiongraph` and `ssg` in your user
PATH; restart your terminal. See [CLI installation](cli.md#install).

To build locally, use Node.js 24+, the pinned pnpm version, Rust, and
[Tauri prerequisites](https://v2.tauri.app/start/prerequisites/):

```sh
pnpm install
pnpm desktop:build
```

Installers appear in `src-tauri/target/release/bundle/`. `pnpm desktop:dev`
builds and runs the native shell with bundled assets, not Vite HMR.

### npm launcher

With Node.js 24+:

```sh
npx sessiongraph
# Browser with a local backend:
npx sessiongraph --browser
```

Browser mode keeps its local server in the terminal; Ctrl+C stops it.
Both modes use the same saved library. For global CLI installation, see the
[CLI guide](cli.md).

### Desktop updates

The app checks GitHub Releases and downloads/verifies signed updates in the
background. Click **Update** to install and restart; installation and restart
never happen automatically. Failed downloads, installs, and restarts can be retried.
Browser mode updates by installing a newer launcher package.

### Browser development

```sh
pnpm install
portless sessiongraph pnpm dev
# or: pnpm dev
```

Vite includes the API. Validate with `pnpm typecheck && pnpm test && pnpm build`.
`pnpm start` opens the built app with its local backend; serving `dist/` statically
cannot access history. See [release operations](releases.md) before publishing.

## Import and update

Choose sources on first launch or in **Settings → Sources** / **Manage sources**.
Use **Import selected sources**, **Import updates**, or **Refresh sessions**
to read their local history. No source agent needs to run for import.

Each source's **History location** explains the expected layout. Paste an absolute
path (or `~/…`), then **Save path**, or use **Browse…** in the desktop app.
Choose the history root, not the executable or project working directory.
**Automatic** restores environment/default discovery. Locations are shared with
the CLI; saving one does not select a source or start importing.

Turn on **Settings → Sources → Auto-import sessions** to refresh selected sources
at startup and about once a minute, even with the app minimized. SessionGraph
checks T3 Code and OpenCode database and WAL files every few seconds and groups
rapid writes into one refresh. Messages appear after the source saves them.
Refresh preserves your view; **Fit view (F)** reframes the overview.

For workspace sync, run `ssg login`, then `ssg sync`. Choosing automatic sync
starts a background worker at login. For local-only refresh without the app,
run `ssg watch` in a terminal. Turning off auto-import lets the current import
finish and pauses automatic uploads.
See [setup and controls](cli.md#automatic-sync).

- Re-importing updates existing native sessions rather than creating copies.
- Failed/interrupted imports retain previously saved history; retry with Refresh.
- Deselecting a source or losing its files does not delete the imported copy.
- Forks, children, and similar conversations remain distinct.
- `ssg sync` reports elapsed time and per-source discovery, history reads, staging,
  and commit/indexing times. `--json` keeps the measurements in milliseconds.
- Check import details for failures and missing/partial coverage. This is not a
  byte-for-byte backup of every native field or attachment.
- To delete imported history, preview with `ssg sources purge codex --dry-run`,
  then confirm with `ssg sources purge codex --yes`. Native history is unchanged.
  Read the [deletion scope and warnings](cli.md#delete-imported-history) first.

### Source coverage

The [coverage matrix](import-coverage.md#imported-data-by-harness) lists supported
data and limitations. Common sources include:

| Source | Local history and key limitations |
| --- | --- |
| OpenCode | V1/V2 SQLite history, including WAL writes. Pre-SQLite JSON-only history is unsupported. V1 parent IDs do not distinguish forks from children. |
| Claude Code | CLI and VS Code extension transcripts. SDK-visible history may omit alternate chains or pre-compaction text. |
| Codex | Active/archived local rollouts and supported compressed copies. Cloud-only history and ordinary ChatGPT chats are excluded. |
| T3 Code | Local V2 threads/activity, native runs, plans, child-call links, and attachment metadata; legacy V1 text is partial. Checkpoint file snapshots are omitted. Explicitly bound provider sessions can share a visible map entry but remain saved separately. |
| Cursor | Supported IDE transcripts, CLI/ACP stores, and Composer databases. Coverage varies by representation; cloud-only history is excluded. |
| Gemini / Qwen / Pi | Saved chats and recorded events. Missing timestamps and relationships remain unknown. |
| GitHub Copilot | CLI and VS Code Chat are separate sources. Saved IDE history may omit attachments and transient UI content. |
| Cline / Roo / Kilo | Supported extension snapshots; compacted or UI-only content may be absent. Kilo CLI is a separate source. |
| Continue | Saved IDE/CLI conversation snapshots; missing times, attachments, and transient UI state may be unavailable. |

Use `ssg sources --json` for source IDs, locations, and path hints.
Custom locations are documented in [CLI custom paths](cli.md#custom-paths).
History in WSL, SSH hosts, containers, or another machine must be accessible
to the environment running SessionGraph. Imports do not start remote servers.

#### Computer-wide Claude history discovery

Without a saved custom path or `CLAUDE_CONFIG_DIR`, Claude discovery searches
accessible folders across the computer, including other users' readable homes
and mounted drives. Directory discovery reads names and filesystem metadata;
selecting Claude Code for import reads the conversations.

The search advances in cached, bounded passes. Keep the app running and refresh
to continue large scans. Symlinks, `node_modules`, `.git`, and protected/virtual
locations are skipped without administrator access or permission changes.
**Import details** reports incomplete scans and skipped locations; missing
locations never erase saved history.

Set a custom path or `CLAUDE_CONFIG_DIR` to restrict discovery to one home.
Claude's VS Code extension normally shares the CLI's `~/.claude/projects`
directory; a separate CLI installation is unnecessary. Arbitrarily named
standalone exports outside a recognized Claude home are not automatically found.

### Cursor details

Cursor need not be running. **History location** selects its CLI home;
`SESSIONGRAPH_CURSOR_USER_DATA_DIR` selects IDE application data containing `User/`.
This is a local-format adapter, not a supported history-export API.

IDE exports can omit tool results and compacted context. Unknown working folders
and message times are not guessed. Choose a working folder when opening a session
if its original location is unavailable. Custom-root histories use saved-context
continuation.

## Recorded commit history

Select a session to see **Recorded commits**. Timed operations appear as gold
markers; clicking opens their saved evidence. Untimed operations remain in the
list without invented marker positions.

The index covers supported, confirmed creation/amend/cherry-pick operations,
not every Git observation or chat claim. Zero results can reflect missing evidence;
check coverage and Refresh to index older imports. No Git command or network
enrichment runs to populate the list. See [commit coverage](import-coverage.md#recorded-commits)
and [CLI examples](cli.md#recorded-commits).

## Local storage and privacy

**Import, search, and exploration stay on this computer.** The library contains
plaintext imported conversations, preferences, search data, and optional semantic
data. New installations use:

- macOS: `~/Library/Application Support/SessionGraph/sessiongraph.sqlite`
- Linux: `$XDG_DATA_HOME/sessiongraph/sessiongraph.sqlite`
  (default `~/.local/share/sessiongraph/sessiongraph.sqlite`)
- Windows: `%LOCALAPPDATA%/SessionGraph/sessiongraph.sqlite`
- Override with `SESSIONGRAPH_DATA_DIR`.

Existing libraries can be reused in place. Exact precedence and compatibility
aliases are defined in [server/config.ts](../server/config.ts).

A newer SessionGraph may upgrade the library format in place on first launch. Earlier
versions then refuse to open that library instead of misreading it, so keep backups
if you might downgrade.
The opening screen covers this startup work; saved-history indexing continues
with progress in the session sidebar. To finish the library upgrade from a terminal,
run `ssg index` with the new version installed. `ssg update` installs the latest
SessionGraph version. See the [CLI update guide](cli.md#update).

The normalized library stores session/project columns and derived message facts,
turns, usage records, tool calls, file changes, and plans separately from conversation
payloads. Existing saved history is indexed in resumable per-session transactions;
new imports update history, derived facts, and keyword search together. See
[normalization coverage](import-coverage.md#normalized-history) for attribution rules.

### Attachments

Recognized media blocks retain names, MIME types, references, sizes, and hashes when
available. Embedded bytes are hashed but not saved by default. To keep available
inline bytes as deduplicated local blobs:

```sh
ssg attachments --store on
ssg sync
ssg attachments
```

Changing the setting applies on the next import. `--store off` stops saving bytes;
existing blobs can remain until the corresponding history is refreshed or purged.
Referenced URLs and local paths are never fetched. Unsupported formats and missing
source bytes remain unavailable; this is not a byte-for-byte media backup.

Native history is read-only; SQLite imports use private database/WAL copies.
App bundles never contain your library. SessionGraph does not encrypt saved
history or handoffs; use OS permissions, disk encryption, and appropriate backups.

Updates contact GitHub; npm installs contact its registry. Opt-in semantic search
downloads a model from Hugging Face without session content, then runs locally.
Publishing and opening a destination harness are separate explicit actions.
See [Privacy and local data](../PRIVACY.md) for sharing and deletion details.

## Explore

- Filter by source, project, directory/worktree, date, or children. Archived history
  is available in **Settings → Interface → Show archived sessions**.
- Time runs left to right. Session trails end at the latest saved message time,
  or creation when no message time is known—not the source's metadata update time.
  Recorded forks and child links are distinct from similarity.
- Click a session or message dot to focus it. Hover dots for previews;
  **Previous / Next** and arrow keys step through messages. Untimed messages remain readable.
- **Browse messages** shows user/assistant conversation text. File evidence in
  the inspector describes recorded historical edits, not today's Git diff.
- Click empty graph space to deselect. **H** hides/restores cards; **F** fits the view.
- **Play** follows the timeline. Interacting with the graph pauses playback;
  **Esc** restores panels. Token counters use available recorded totals from any
  supported source, not estimates between messages; unknown usage stays unknown.
- The timeline calendar supports presets and custom ranges with inclusive local dates.

### Sharing

**Share SessionGraph** offers **Publish** and **Video**:

- Publishing uploads an explicitly confirmed metadata snapshot. GitHub sign-in
  alone uploads nothing. Inspect the preview and exact JSON before confirming.
- Video renders a local MP4 with project aliases instead of original names and
  paths. **Save MP4** saves it; **Share…** uses your chosen sharing destination.
  Browser support depends on WebCodecs encoding.
- With semantic search on, **Similar sessions** can publish anonymous similarity
  scores—not prompts or vectors. Turn that field off to omit them.

See [privacy details](../PRIVACY.md#what-a-public-graph-shares) for included fields,
work-pattern disclosure, and unpublishing.

### Sound and appearance

**Settings** controls interface density/transparency, motion, sound and mute,
graphics quality, focus dimming, trails, relationship links, and playback speed.
Changes apply live and persist locally. **Restore defaults** resets preferences.
Reduced motion is respected; interaction audio is generated locally.

## Continue in another harness

Select **Open session**, choose a destination and existing working folder.
Eligible same-harness sessions resume natively. Unsupported resume cases,
custom-root/relocated histories, and cross-harness continuation use a **new session
with saved context**. The chooser explains which route applies and its coverage.

- A handoff contains a bounded selection of saved conversation, not files,
  credentials, tool state, or a migrated native session identity.
- Preparing/copying the command does not start an agent. Install the destination
  CLI before running it; **Copy command** is available when terminal launch is unavailable.
- Handoffs remain in `handoffs/` beside the library so copied commands work later.
  They contain private conversation text; remove them when no longer needed.
- A destination harness may send handoff content to its model provider under its
  own settings. Native T3 resume is not a launch destination.

## Search

Press **/** or **⌘/Ctrl+K**. Use **↑/↓**, **Page Up/Down**, **Enter**, and **Esc**
to navigate; **All history / Current view** changes scope (**Alt+S**).

- Filters include `source:codex`, `project:app`, `dir:worktree`, `model:claude`,
  `is:fork|child|root|archived`, `after:YYYY-MM-DD`, and `before:YYYY-MM-DD`.
- Fields include `in:title`, `in:files`, `in:messages` (prompts and replies),
  and `in:tools` (tool activity and harness-injected system messages);
  quoted phrases require adjacent words within one message field.
- Results rank evidence for the whole query: title matches first, then file
  paths, then prompts and replies. Nearby words rank above scattered matches.
  Multi-word searches that rely on tool output or system messages require the
  query words near each other in one message field; those matches come last,
  labeled **Tool** or **System**. Use `in:tools` for session-wide tool searches.
- SQLite full-text search indexes every saved prompt, reply, and file path.
  Matching uses accent-insensitive word prefixes, with typo fallback for longer
  unmatched words. It does not do arbitrary substring matching.
- Tool text is indexed up to 4,000 characters per fragment. Older imports are
  backfilled while the app is open; coverage shows pending sessions. Run
  `ssg index` to finish that work from the CLI.
- **Filters → Clear saved index** rebuilds keyword search from saved history,
  without deleting conversations or semantic data.
- **Semantic search** is opt-in under **Settings → Search**. It downloads a pinned,
  hash-verified model once, then indexes saved prompts locally in the background.
  Import does not run the model. **Pause** stops indexing; **Delete semantic data**
  removes models/vectors/topics, not imported history.
- Meaning-only hits are labeled **Similar meaning**. Quoted phrases, `in:` fields,
  and session IDs remain keyword-only.
- **Similar sessions**, topic grouping, and similarity constellations describe
  prompt similarity; fork and child links show recorded ancestry.
- Hover a similarity arc in the graph to see its score; click it to compare the
  two sessions in a small **Similarity** panel.
- **Preview shortened. Full content is saved locally.** indicates read-time clipping,
  not missing source content. **Partial history** describes actual coverage gaps.

## Contributing

Start with [development commands and invariants](../AGENTS.md) and
[workspace boundaries](../packages/README.md). To add a source, implement
[SessionAdapter](../server/adapters/types.ts), register it in the
[adapter registry](../server/adapters/index.ts), and add synthetic regression
fixtures. Tests and types define the contract; launch destinations are separate.

For an opt-in live-source audit, run:

```sh
pnpm exec tsx scripts/audit-history.ts opencode,t3-code,cursor,claude-code,codex,hermes
```

This reads sources into a private scratch library without changing your normal
library, launching harnesses, inference, or uploads. It writes aggregate results
beside the scratch library. The scratch database contains private conversations
and is not automatically deleted; keep it private and remove it when done.
