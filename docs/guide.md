# SessionGraph guide

**Explore & visualize all your LLM sessions**

A local-first galaxy of your LLM sessions. Import local agent histories, explore relationships and changed files, search conversations, and fly through their timeline. Core source coverage is listed below; the [extended format matrix](import-coverage.md) covers additional harnesses and metadata-only sources with session identities and dates.

## Open SessionGraph

### Desktop

The Tauri 2 app uses the operating system's WebView and bundles its local Node runtime. Installed apps need neither Node nor a running development server.

Build on your machine (Node 22.15.0+, pnpm, Rust, and [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/)):

```sh
pnpm install
pnpm desktop:build
```

Installers appear in `src-tauri/target/release/bundle/`. On macOS, open `macos/SessionGraph.app` or install using the DMG. `pnpm desktop:dev` builds and runs the native shell locally. The Rust toolchain is pinned in `rust-toolchain.toml`.

On first launch, desktop releases install the `sessiongraph` and `ssg` commands
and register their directory in your user PATH. Restart your terminal.
See the [CLI installation reference](cli.md#install) for paths and shell support.

### npm launcher

Install and open the public npm launcher with Node 22.15.0+:

```sh
npx sessiongraph
# Or use your browser with a local backend:
npx sessiongraph --browser
```

The default command opens the native desktop app from your matching OS/architecture package. `--browser` instead starts a local authenticated server and opens the explorer in your default browser; keep the terminal open and press Ctrl+C to stop it. Both modes share the same saved SQLite library.

`npm install --global sessiongraph` registers both `sessiongraph` and `ssg`
in npm's global executable directory.

### Desktop updates

The desktop app checks GitHub Releases in the background and automatically downloads and verifies the latest signed update. The lower-left indicator shows download progress, then an **Update** button when the package is ready. Click **Update** once to install it and restart the app—there is no separate Restart step. Installation and restart never happen automatically. Checks continue while an update is staged so newer releases can replace it. Failed downloads, installs, or restarts can be retried; offline checks stay quiet. Browser mode is updated by installing a newer launcher package.

To test installation before publishing:

```sh
pnpm package:desktop
# macOS Apple Silicon example:
npx --package ./release/sessiongraph-1.0.0.tgz \
    --package ./release/sessiongraph-app-darwin-arm64-1.0.0.tgz sessiongraph
```

The launcher requires Node 22.15.0+ for built-in SQLite and Zstandard decompression. Platform packages are optional dependencies selected by OS/architecture. The browser build is bundled into the launcher package. `scripts/package-desktop.mjs` builds both tarballs. Pushes to `main` build platform installers, create a version tag and GitHub release, and publish public npm packages. See [Releases](releases.md) for the workflow. macOS builds are ad-hoc signed but not notarized.

### Browser development

```sh
pnpm install
portless sessiongraph pnpm dev
# or: pnpm dev
pnpm typecheck
pnpm test
pnpm build
pnpm start
```

`pnpm start` opens the built app with an authenticated, loopback-only server. A static `dist/` deployment alone cannot access local session history.

## Import and update

On first launch, choose the apps to import. Change that selection in **Settings → Sources** or **Manage sources** next to the source filter, then click **Import selected sources** / **Import updates**. The compact options show each app's icon, detection status, and saved count; hover for source details. **Refresh sessions** imports updates from your selected sources.

Each harness has its own **History location** section in Sources and the first-launch chooser. Paste an absolute history path (or `~/…`), then click **Save path**. The desktop app also offers **Browse…** for folders. Each section explains the expected layout; choose the history root, not the harness executable or a project working directory. Where supported, a SQLite file path can be pasted directly. **Automatic** removes the saved override and restores environment/default discovery, including Claude Code's computer-wide search when no `CLAUDE_CONFIG_DIR` is set. Cursor's location selects its CLI home; its separate IDE data override remains `SESSIONGRAPH_CURSOR_USER_DATA_DIR`.

Locations are saved per harness in the current library and shared with the CLI. Saving a location does not select a source or start an import; it preserves source selections, other locations, auto-import settings, and saved history. Detection is refreshed for that harness. Missing or unreadable paths can still be saved for later; the UI reports when no readable history is detected. Imports remain subject to OS permissions and keep previous history on failure.

Turn on **Auto-import sessions** in **Settings → Sources** to check all selected sources on startup, when returning to the app, and every minute while the app is visible. It is off unless you enable it; manual refresh still works. Checks pause while hidden or a dialog is open, share a 30-second cooldown with recent imports, and never overlap an active import. Unchanged libraries do not rebuild the graph. Both manual and automatic refresh preserve your camera, zoom, playback, and selection. Existing layout positions stay stable as new history arrives; **Fit view (F)** recalculates the overview when you want to reframe it. Automatic imports do not select new sources for you.

The auto-import choice is saved in the local SQLite library, so it survives desktop restarts and is shared by browser and desktop instances using that library. Turning it off stops future automatic checks; an import already running can finish. Manual Refresh remains available. There is no background service after the app closes.

Time presets and custom date ranges, source/project/directory filters, the archived and child-session toggles, and Settings preferences are also saved in the library. They are restored before the first graph is shown, including when the desktop app starts on a different local port. Existing browser appearance preferences migrate to the library on first use.

Onboarding closes automatically after a successful import and library refresh. Import failures remain visible with retry controls.

- Source/native session IDs are the stable identity: importing the same session again updates its existing record. Duplicate source files and repeated message IDs do not create extra sessions/messages.
- Unchanged source revisions skip history reads unless an extraction version requires refresh. Changed sessions are reread and their normalized messages, timeline events, commit links, file evidence, and index version are replaced in one SQLite transaction.
- Failed or interrupted updates retain the previous saved history. Re-import retries unfinished sessions. Import status reports counts, failures, and coverage limitations.
- Forks and children remain distinct even if their text overlaps. Different harnesses' sessions are not merged based on matching titles, timestamps, or similar text.
- Deselecting a source stops future imports; saved sessions remain browsable offline. Missing source files are not treated as a request to erase SessionGraph's local copy.
- To explicitly delete a source's imported history instead, preview with `ssg sources purge codex --dry-run`, then confirm with `ssg sources purge codex --yes`. Purge disables that source and removes its local saved history and recognizable generated handoffs, not native Codex files. See [deletion scope, limits, and the app API](cli.md#delete-imported-history).
- Imported data contains normalized conversation text, structured tool calls/results, recorded reasoning or summaries, lifecycle events, and file evidence. This is not a byte-for-byte backup: binary content, encrypted reasoning, and shortened payloads are disclosed. Unfamiliar event types retain their native type in a generic event envelope where available.

### Source coverage

| Source | Read-only interface | Relationships and limitations |
| --- | --- | --- |
| OpenCode | Private read-only SQLite snapshot of `~/.local/share/opencode/opencode.db`, including WAL writes; V1 and V2 layouts | V2 split parts and earlier inline content are supported; migrated sessions are deduplicated by native identity. Recorded parent IDs, V2 fork IDs, usage, and authoritative snapshot paths are retained. V1 parent IDs do not distinguish forks from children. Pre-SQLite JSON-only history is not supported. |
| Claude Code | SDK conversation-chain parsing with read-only local transcript discovery; legacy `~/.claude/transcripts/` envelopes | CLI and VS Code extension sessions, including IDE-prefixed prompts omitted by the SDK listing. Project transcripts take precedence over overlapping legacy exports. Preserves recorded message times and explicit subagent metadata. SDK-visible history can omit pre-compaction text. No inferred fork ancestry. File evidence requires a successful matching edit-tool result. |
| Codex | Bounded streaming reads of active/archived JSONL, zstd/gzip archives, and suffixed rollout copies | Native session IDs deduplicate copies; active uncompressed rollouts take precedence. Explicit recorded fork/parent fields; completed file-change events. Mirrored event text is not imported twice. Store-only/cloud-only history and ordinary ChatGPT desktop/web chats are not imported. |
| T3 Code | Private read-only snapshot of the local server's `~/.t3/userdata/statev2.sqlite`; legacy `state.sqlite` fallback | T3 app threads retain their own titles, messages, ordered activity, recorded forks/children, and worktree paths. Strong recorded provider-thread IDs group uniquely linked Codex, Claude Code, and OpenCode histories under one T3 map entry once user messages are imported, including partial histories. The inspector opens each linked provider's saved messages separately and shows explicit PR links recorded by T3, not PR mentions in conversation. Empty, pending, or ambiguous bindings retain separate entries. Legacy V1 provides partial text history. Attachments and checkpoint file snapshots are omitted. |
| Cursor | IDE JSONL transcripts, CLI/ACP stores, and legacy Composer `state.vscdb` databases in application `User/globalStorage` and `User/workspaceStorage` | Inline conversations, conversation maps, and separate bubble records preserve native creation dates. Modern representations take precedence while retaining Composer's original start date. Missing bubble times stay unknown. Older `.txt` transcripts, cloud-only and SDK-only history are excluded. |
| Gemini CLI | `~/.gemini/tmp/*/chats/` JSON/JSONL; sandbox cache equivalent | Reconstructs append-only patches and rewinds. Explicit subagent directories form parent links. Workspace identity comes from `.project_root`; unknown directories stay unknown. |
| Qwen Code | `~/.qwen/projects/*/chats/*.jsonl` | Recorded forks and parent sessions remain distinct. Tool results retain call IDs and recorded execution status. Daemon-only histories are excluded. |
| Pi | `~/.pi/agent/sessions/**/*.jsonl` | Imports all recorded branches, reasoning, tools, and compaction entries. Entry parent IDs describe the in-file tree; parent-session file paths are not guessed into fork/child relationships. |
| GitHub Copilot CLI | `~/.copilot/session-state/**/events.jsonl` | Final persisted messages replace streaming mirrors. Explicit spawning-parent IDs form child links. Only committed `fileEdits` records establish changed files, including recorded partial-success edits. Cloud-only sessions are excluded. |
| GitHub Copilot Chat (VS Code) | VS Code / Insiders `User/workspaceStorage/*/chatSessions/*.{json,jsonl}` and `User/globalStorage/emptyWindowChatSessions/` | Replays JSONL state changes before importing messages; newer logs take precedence over legacy JSON. Preserves recorded reasoning and tool activity. `workspace.json` supplies single-folder projects; multi-root and remote workspace paths are not guessed into local folders. Only explicit accepted-edit records establish file evidence. No inferred ancestry. |
| Cline | Extension `tasks/*/api_conversation_history.json`; `~/.cline/data/sessions/*/*.messages.json` | Matching task metadata or `session.json` supplies workspace and lineage. Database-only metadata remains unknown. Extension snapshots can omit UI-only and pre-compaction messages. |
| Roo Code | Extension `tasks/*/api_conversation_history.json` and `history_item.json` | Recorded task parents; partial API-conversation snapshots. XML tool requests alone do not establish successful edits. |
| Kilo Code | Extension task JSON | Same snapshot limitations as Roo Code. Choose the separate **Kilo CLI** source for `~/.local/share/kilo/kilo.db`. |
| Continue | `~/.continue/sessions/*.json` and session index | IDE/CLI conversation snapshots and recorded tool messages. No inferred relationships or edit evidence. Missing message times stay unknown; attachments and transient tool UI state are omitted. |

Source roots respect `CLAUDE_CONFIG_DIR` and `CODEX_HOME`. OpenCode respects `XDG_DATA_HOME` and `OPENCODE_DB`; `SESSIONGRAPH_OPENCODE_HISTORY_DIR` or a saved source path can select a data directory or a specific SQLite file. A data directory includes `opencode.db` and channel-named `opencode-*.db` files. `SESSIONGRAPH_SERVICE_FILE` selects a local OpenCode service registration only for explicit launch/connection actions, not imports. Adapters never read authentication files or execute source configuration, hooks, or agents. Source formats can evolve: unsupported history is disclosed rather than fabricated.

T3 Code discovery respects `T3CODE_HOME`. `SESSIONGRAPH_T3_CODE_HISTORY_DIR` can point to a T3 base directory, its `userdata` directory, or a specific SQLite file. T3 history on another machine must be imported by SessionGraph running on that machine or from an accessible local copy. The T3 source does not start its server or provider. When both T3 and a bound provider source are imported, the T3 thread is the visible conversation; provider sessions remain saved in SessionGraph's library. Source filters for a bound provider include its T3 threads. Opening a T3 thread in another harness uses a saved-context handoff; native T3 resume is not currently a launch destination.

See [extended source coverage](import-coverage.md) for all additional harness locations, per-source overrides, the pinned Tokscale comparison, and explicit usage-only limitations. New sources are not selected automatically.

Claude Code's local VS Code extension uses the same transcript directory as its CLI: `~/.claude/projects` (`%USERPROFILE%\.claude\projects` on Windows), or `projects` under `CLAUDE_CONFIG_DIR`. A separate CLI installation is not required for import. History in WSL, SSH hosts, or dev containers must be accessible in the environment running SessionGraph.

#### Computer-wide Claude history discovery

By default, Claude Code discovery searches accessible folders across the computer, including other users' readable homes and mounted drives. It looks for `.claude` homes and renamed/custom homes with native `projects/<project>/<session UUID>.jsonl` layouts. Directory discovery reads names and filesystem metadata, not arbitrary file contents, settings, or credentials. Only selecting Claude Code for import reads the discovered conversations. Copies are deduplicated by native session ID; the newest transcript wins, with the current user's copy preferred on equal modification times. Other users' and relocated histories use saved-context handoffs rather than native resume.

The search advances in cached passes with a two-second or 100,000-entry budget, checked between filesystem operations; a slow OS operation can take longer. Refresh sessions (or enabled auto-import) continues an unfinished search while importing known locations. A completed search is cached for five minutes before restarting. Search progress lives only in the current process, so very large filesystems may need several refreshes in the running app. Limits of 100,000 directories, 1,000 history homes, and 128 directory levels prevent unbounded traversal; import file/message limits still apply. Symlinks, virtual Linux filesystems (`/dev`, `/proc`, `/sys`, `/run`), and macOS's duplicate `/System/Volumes` tree are not traversed. OS-protected or unreadable locations are skipped without administrator access or permission changes. **Import details** reports incomplete scans, permission skips, and limits; missing locations never erase saved history.

A saved custom source path or `CLAUDE_CONFIG_DIR` disables the computer-wide search and reads only that home. Use one to restrict discovery or import an accessible copy when permissions block the original. To set a path, see [custom source paths](cli.md#custom-paths). Arbitrarily named standalone exports outside a recognized Claude home are not automatically identified.

### Additional source locations

- Gemini respects `GEMINI_CLI_HOME` as a replacement home directory. `SESSIONGRAPH_GEMINI_HOME` selects a `.gemini`-style directory containing `tmp/`.
- Qwen respects `QWEN_RUNTIME_DIR`, then `QWEN_HOME`. `SESSIONGRAPH_QWEN_HOME` overrides both and contains `projects/`.
- Pi respects `PI_CODING_AGENT_DIR`; `SESSIONGRAPH_PI_SESSIONS_DIR` directly selects the sessions directory.
- `SESSIONGRAPH_COPILOT_HOME` selects a `.copilot`-style directory containing `session-state/`.
- Copilot Chat is a separate **GitHub Copilot Chat (VS Code)** source. Windows discovery covers `%APPDATA%\Code\User` and `%APPDATA%\Code - Insiders\User`; macOS uses `~/Library/Application Support/Code/User`, and Linux uses `$XDG_CONFIG_HOME/Code/User` (normally `~/.config/Code/User`). Local `.vscode-server` and `.vscode-server-insiders` data directories are also checked. `SESSIONGRAPH_COPILOT_CHAT_USER_DATA_DIR` selects an application data directory containing `User/`, for portable or custom `--user-data-dir` installations. VS Code need not be running. WSL, SSH, and container history must be accessible to the environment running SessionGraph. Visual Studio history, inline completions, cloud-only sessions, and old database-only chat history are not imported. Saved Chat UI history can include other participants; attachments and transient UI content may be omitted.
- Cline, Roo, and legacy Kilo discovery covers standard VS Code, Insiders, VSCodium, Cursor, Windsurf, and local VS Code Server extension storage. `SESSIONGRAPH_CLINE_HOME`, `SESSIONGRAPH_ROO_HOME`, and `SESSIONGRAPH_KILO_HOME` select storage directories containing `tasks/`. Cline's override can also contain `data/sessions/`; its normal CLI discovery respects `CLINE_DIR`, `CLINE_DATA_DIR`, and `CLINE_SESSION_DATA_DIR`.
- Continue respects `CONTINUE_GLOBAL_DIR`; `SESSIONGRAPH_CONTINUE_HOME` overrides it and contains `sessions/`.

These file adapters read stable snapshots with a 512 MB combined snapshot safety guard and a 64 MB source-record guard. There is no record/message-count quota. Discovery skips symlinks and retains a six-level directory-depth guard. Changing, unreadable, or oversized sources retain their saved imports. Missing message times remain unknown; session creation falls back to recorded metadata, the first recorded message, or file time. File snapshots are unavailable for these sources; successful matching edit results supply evidence where supported. Binary attachments and unsupported blocks are disclosed as omitted.

### Cursor details

- Select **Cursor** in **Manage sources**, then import. Cursor need not be running. This is a local-format adapter, not a supported Cursor history-export API; the [Cursor SDK](https://cursor.com/docs/sdk/typescript) documents its own local agent store.
- IDE exports are marked partial because tool results and pre-compaction context may be absent. Recorded message IDs are preserved; otherwise stable byte offsets or ordered blob occurrences retain repeated identical turns. Images and unsupported content are disclosed as omitted. A broken primary store never downgrades saved history to a shorter transcript export.
- Titles and human message text skip known leading context envelopes, including attached files, web results, and image scaffolding. Literal markup inside a user query is preserved. Native turn-end/error records remain source events even when no conversation started; lifecycle-only exports never erase a previously saved conversation. NULL Composer marker rows are ignored; genuinely oversized payloads still respect import bounds.
- Only recorded message timestamps and Cursor's leading timezone-qualified timestamp envelope place message dots. Missing timestamps remain unknown. When session creation is unavailable, placement uses the first recorded message or the file timestamp, with a coverage note.
- Working directories come from recorded metadata or an unambiguous forward match against Cursor's workspace folder metadata. Encoded project names are never reverse-decoded into guessed paths. Choose a folder in the launcher when the original directory is unknown.
- Store reads copy the database and its WAL into a temporary private directory, verify that the source stayed stable, and open only the copy with read-only SQLite. CLI/ACP and Composer records have a 64 MB safety guard, with a 512 MB parsed-conversation snapshot guard and no message/node/text-count quota. Cycles remain disclosed omissions. There is no fixed database or WAL size cap; a full copy checks available disk space. At most two legacy/database snapshots are cached; copies are removed on eviction or process exit. Changing or unsupported stores preserve previously saved history.
- Override discovery with `SESSIONGRAPH_CURSOR_HOME` (the `.cursor` directory) and `SESSIONGRAPH_CURSOR_USER_DATA_DIR` (Cursor's application data directory, containing `User/workspaceStorage`). These are SessionGraph settings. Custom-root histories use saved-context continuation.

## Recorded commit history

Select a session to see **Recorded commits**. Timed commit operations appear as gold markers on its trail; clicking a marker or commit opens the saved tool result and its related request. Untimed actions and actions outside the session's recorded lifetime remain in the list, without invented marker positions. The graph displays up to 2,000 commit markers per selected session; the list is paginated.

Commit extraction runs during import for supported OpenCode, T3 V2, Codex, and Claude Code execution formats. It requires a correlated recorded execution/result, a confirmed creation outcome, and explicit repository context. The operation distinguishes creation, amendment, and cherry-pick. A successful commit followed by a failed push can still qualify; overall process success alone never qualifies. Ambiguous/unsupported syntax, missing results, inherited pre-fork events, and shortened payloads are disclosed as partial. No messages are scanned to read commit history or render commit markers.

The local SQLite `session_commits` table contains `session_id`, `sha`, `repository_path`, `operation`, nullable `occurred_at`, and `evidence_event_id`. It reuses existing tool-event payloads. Paths are recorded Git execution directories, not independently verified repository roots. Short object IDs remain visibly abbreviated and are never expanded by guessing. The per-session `commits` summary stores extraction version, state, count, indexing time, and coverage notes. Unknown/unindexed coverage has a null count. Schema v5 leaves older imports pending until Refresh; missing sources retain their saved history.

Read indexed history with `GET /api/sessiongraph/session/:id/commits?limit=50&cursor=…` or `sessiongraph commits <session-id> --json`. Pages include coverage, revision, evidence IDs, and a revision-bound `nextCursor`. Use the existing events endpoint/command to inspect evidence. Linked T3/provider histories retain their own indices; selecting the T3 thread does not add the provider's commits to its count. Publication remains limited to the existing public graph payload.

See the [harness data matrix](import-coverage.md#imported-data-by-harness) for verified source coverage and current limitations.

## Local storage and privacy

**Your session content stays on this computer during import, search, and exploration.** No account is needed for local use. See [Privacy and local data](../PRIVACY.md) for what stays local and what optional publishing shares.

SessionGraph's own SQLite database stores source selection, the auto-import preference, session metadata, normalized messages and timeline events, evidence-linked commit history, file evidence, import revisions, bounded search checkpoints, and (when semantic search is enabled) prompt embeddings and topics. New installations use:

- macOS: `~/Library/Application Support/SessionGraph/sessiongraph.sqlite`
- Linux: `$XDG_DATA_HOME/sessiongraph/sessiongraph.sqlite` (default `~/.local/share/sessiongraph/sessiongraph.sqlite`)
- Windows: `%LOCALAPPDATA%/SessionGraph/sessiongraph.sqlite`
- Override with `SESSIONGRAPH_DATA_DIR`.

Existing installations reuse libraries from earlier app versions in place, including saved sessions, source selection, search checkpoints, WAL files, and import locks. A current `sessiongraph.sqlite` library takes precedence if one already exists. Explicit data-directory overrides search only that directory. Previous environment settings remain supported as aliases; `SESSIONGRAPH_*` settings take precedence. Browser preferences and the last launch target also accept their previous storage keys when using the same origin.

All parsing, deduplication, indexing, and visualization run on this computer. No telemetry, remote embeddings service, uploads, or remote fonts are used. Model inference runs only for opt-in semantic search, locally, on saved prompts. Source histories are read-only. OpenCode and Cursor databases are parsed only from temporary private copies; SQLite never opens the live source database. The native app binds its backend to `127.0.0.1` on a random port with an ephemeral authentication cookie; imports from other origins are rejected. Source credentials stay in the backend.

The database is a local plaintext copy of imported conversation text, protected by filesystem permissions. It uses WAL journaling, versioned migrations, atomic session replacement, and a cross-process import lock. App bundles and npm tarballs contain only application assets, never your database. Opening a session in a destination app is a separate, explicit action; that app controls its own network behavior.

Desktop update checks and downloads contact GitHub without session content; npm installation contacts its registry. Enabling semantic search downloads model files from Hugging Face once, without session content. Those services receive ordinary connection metadata, including your public IP address. SessionGraph does not encrypt stored history, search text, or saved-context handoff files. Your device permissions, disk encryption, and backups affect confidentiality.

## Explore

- Full-viewport, antialiased Three.js graph with floating, draggable, dismissible cards. **H** hides/restores cards; **F** fits the view.
- Source badges distinguish harnesses in the list, inspector, tooltips, and search. Filter by source, project, directory/worktree, date, or children. The default window is **All time**; archived sessions are hidden unless enabled in **Settings → Interface → Show archived sessions**. Previously saved choices remain honored.
- Selecting a session dims surrounding nodes, halos, and trails. Click or tap empty graph space to clear selection and restore the full graph brightness without moving the camera. Drags and right-clicks keep the selection; **Settings → Graphics → Focus dimming** controls the dimming effect.
- Time runs left to right. Each session orb appears at creation and travels with the playback frontier, leaving a tapered shooting-star trail and a subtle spiral particle wake. The trail ends at the latest saved message timestamp; the sphere sits just beyond it so message dots stay visible. Missing message timestamps leave the endpoint at creation; metadata update times are not substituted. Full directory paths share one colored stream across harnesses; unknown directories fall back to harness-scoped project IDs. Distinct directories and worktrees stay separate. Curved fork and child links retain recorded ancestry and attachment times. Date filters use session creation; the list and histogram follow session endpoints.
- Click a session for a close-up of its orb; click a message dot for a tighter close-up of that message. Focus preserves your current viewing side and angle; zoom and pinch remain unrestricted. All saved timed conversation markers load on selection, including the final message. File history scans automatically in cancellable batches. Bright white message dots follow the same subtle spiral as the comet trail, retaining their recorded X/time positions; small icons distinguish user and assistant messages. Icons are collision-culled and bounded to 64; all plotted dots remain interactive. Untimed and out-of-lifetime messages remain available in the message explorer, which loads message bodies on demand.
- Hover a marker to preview its message. Click to focus that marker and open message details below the session card, keeping the graph interactive. **Previous / Next** and **← / → / ↑ / ↓** step through user and assistant messages and focus their recorded positions. Untimed messages remain readable without inventing a graph location. Escape closes message details first; arrow keys on session cards or the graph navigate sessions when message details are closed. Form controls retain their own arrow-key behavior.
- **Browse messages** opens 60-message pages of the conversation. Details include message text, recorded time, and source provenance. Tool calls, reasoning, and other detailed events are excluded from the dots and message browser. Underlying imported history and file evidence remain saved. Source order is preserved even without timestamps. Nearby markers can overlap; step through them with the navigation controls.
- When upgrading an older library, events reconstructed from saved messages are marked partial. **Refresh sessions** can add structured events from the original sources. The explorer asks you to reload if an import changes the history you’re viewing.
- Click a session for its changed files and source evidence in the inspector. File details load in 120-message batches. Evidence describes historical edits, not today's Git diff.
- **Play** follows new sessions as they appear and ends with an overview. Dragging, zooming, scrubbing, fitting, or opening a dialog pauses playback. Reduced motion keeps the camera still.
- Playback hides the other panels and controls, leaving a borderless timeline, a compact approximate date, large **Sessions** and **Burnt tokens** counters, and a prominent **Share SessionGraph** button. The date shows month and year for histories spanning at least 90 days, and includes the day for shorter ranges; shared animations use the same date. Session counts include every filtered session as its orb appears, regardless of token coverage. Pausing or pressing **Esc** restores the panels immediately. Recorded token totals from OpenCode and Continue accumulate when each session reaches its latest saved message; cache is included where reported. Token counts skip missing/unsupported usage and include totals without message timestamps only at the end. Missing usage displays **—**; no usage is estimated between messages.
- **Share SessionGraph** has two options: **Publish** for an explicitly confirmed public snapshot, and **Video** for a private MP4 rendered locally. GitHub sign-in opens your browser; confirm the matching code to connect the app. If opening fails, copy the browser link from the dialog. Signing in does not upload your history.
- **Video** renders at 960×600 and 30 fps: 15 seconds of playback, a 5-second overview orbit, and a 1-second ending hold (630 frames). MP4 uses H.264 with fixed frame timestamps and requires WebCodecs encoding support. Each directory stream gets a unique random two-word alias such as **Project Cosmic Wombat**. A separate export model excludes original names, paths, session titles, native IDs, messages, and file details. Previews and saved videos contain the graph, aliases, timeline, date, session count, and known burnt-token totals. Closing the dialog or switching to Publish cancels unfinished rendering and releases its resources.
- **Save MP4** opens a file picker in the desktop app and supporting browsers; other browsers start a download with visible feedback. **Share…** opens system file sharing when supported, or a tray with save, caption-copy, and X options. **Share in X** opens a draft; attach the saved video there. Rendering stays local, and sharing happens only through your chosen destination.
- The timeline's calendar offers a styled range picker with presets, month/year navigation, typed ISO dates, and keyboard navigation. Date boundaries are inclusive in your local timezone. Select menus share keyboard/typeahead behavior and styling across filters, settings, search, and the launcher.
- **Open session** lets you choose one of eight CLI destinations and a working directory. See cross-harness continuation below.
- Unknown model/cost/token fields stay unknown. Session selection is encoded in a local permalink.
- Public graphs share only recognized model identifiers and selection aliases, including supported harness variants. Missing model metadata is shown as **Not recorded**; an unrecognized label is **Not shared**, and its original text stays private. Older published snapshots show **Unavailable** when the reason was not recorded. Model-recognition updates require a fresh publication; the website cannot recover labels omitted from an older snapshot.
- With semantic search on, **Similar sessions** (in **Shared details**, on by default) publishes anonymous similarity pairs between the selected sessions: two session numbers and a two-decimal score, at most 3,000 pairs. Public graphs render them as constellations. No prompts, titles, or vectors are shared; turn the field off to omit them.

### Sound and appearance

Open **Settings** using the gear button. Changes apply live and persist on this device:

- **Interface:** system/on/off motion, list density, archived-session visibility, and panel transparency.
- **Sound:** procedural interaction tones, volume, chime preview, and mute. Only control interactions produce sound; there is no ambient audio. The speaker button mutes feedback quickly; no audio is downloaded.
- **Graphics:** performance/balanced/high rendering, glow, node size, stars, labels, and focus dimming. Balanced and high retain antialiasing and bloom with bounded high-DPI buffers; the soft bloom pyramid uses a lower resolution to reduce GPU work.
- **Trails & playback:** all/selected/hidden lifetime trails, brightness, decorative flow and speed, relationship links, message dots, and 0.25×–3× playback. Flow respects reduced motion and never changes message timestamps or saved trail endpoints.

**Restore defaults** resets these preferences; they are saved in the local library, with an appearance cache in browser/WebView local storage.

## Continue in another harness

Select a session, click **Open session**, and choose **Open in → OpenCode / Claude Code / Codex / Cursor Agent / Gemini CLI / Qwen Code / Pi / GitHub Copilot CLI**. The original working folder is prefilled; choose an existing folder if it has moved.

- The same harness resumes the native session (`opencode --session`, `claude --resume`, `codex resume`). OpenCode also offers its local browser route. Claude subagent histories use a fresh context handoff because they cannot be resumed independently.
- Cursor CLI sessions from the default store can resume with [`cursor-agent --resume`](https://cursor.com/docs/cli/reference/parameters) in their verified original folder. Cursor IDE, ACP, subagent, custom-root, and relocated histories start a new Cursor Agent session with saved context. Install the Cursor Agent CLI to use this destination.
- Gemini, Qwen, and Copilot use `--resume <native ID>`; Pi uses `--session <native ID>`. Eligible local histories resume in their original working directory. SessionGraph-specific custom-root overrides, relocated directories, and child sessions use saved-context handoffs. Gemini sandbox-cache histories also use handoffs. No source agent installation is needed just to read its saved files.
- A different harness starts a **new session with saved context**. It reads a local Markdown handoff, recaps where the conversation left off, and asks what to do next. Preparing or copying the command does not start an agent. Saved context works even when the original source app is offline.
- Handoffs preserve the initial user request and up to 200 recent messages in conversation order, bounded to roughly 166,000 text characters. Long messages/tool outputs are shortened. The chooser displays coverage and the context file path. Files, credentials, tool state, and native session identities are not migrated.
- Context files live in `handoffs/` beside SessionGraph's database, with private filesystem permissions. Identical saved context reuses the same file. They stay on disk so a copied command can be used later; remove them when no longer needed.
- Installed CLIs are detected locally, including Codex's macOS app-bundled CLI. **Open in …** opens macOS Terminal, Windows PowerShell, or an available Linux terminal. **Copy command** is available when automatic opening is unavailable; install a missing target CLI before running it. Windows commands use PowerShell syntax.

## Search

Press **/** or **⌘/Ctrl+K**. MiniSearch runs in a worker with fuzzy, accent-insensitive, prefix matching and title-first ranking. Results are virtualized; search pauses graph rendering and playback.

- **↑/↓**, **Page Up/Down**, **Enter**, **Esc** navigate, explore, and close.
- **All history / Current view** changes scope (**Alt+S**).
- Filters: `source:codex`, `source:claude-code`, `project:app`, `dir:worktree`, `model:claude`, `is:fork|child|root|archived`, `after:2026-09-01`, `before:2026-10-31`.
- Fields: `in:title`, `in:files`, `in:messages`, `in:tools`; quoted phrases require adjacent words.
- Search documents and pagination checkpoints are saved incrementally in **SQLite**, shared by the browser and desktop builds. Reloading restores them locally and resumes unfinished indexing. Previous IndexedDB caches are retired after SQLite is reachable.
- Keyword indexing runs in the background whenever SessionGraph is open; after the first build only new or changed sessions are read. The search bar shows **Keywords** and, when semantic search is on, **Meaning** coverage. **Filters → Clear saved index** clears only keyword checkpoints and immediately rebuilds them from SQLite without rereading the source apps; imported sessions and the semantic index are kept.
- Indexing is bounded: 24 million characters overall, at most 48,000 per session, up to eight 60-message pages. Preview pages cap text at 64,000 characters and individual strings at 8,000. Coverage indicators disclose sampling and partial histories. The imported SQLite messages can contain more history than the searchable sample.
- **Semantic search** (opt-in, **Settings → Search**) adds results by meaning, across languages. It embeds each session's title and cleaned prompts (up to three ~1,800-character chunks; assistant replies, tool output, injected tags, and short acknowledgements are skipped) with a local EmbeddingGemma 300M model. Results found only by meaning are labeled **Similar meaning**; keyword hits keep their excerpts, and exact title matches stay first. Quoted phrases, `in:` fields, and session IDs stay keyword-only. All filters apply to both kinds of result.
- Enabling it downloads the pinned, hash-verified model (about 331 MB) from Hugging Face once, into a `models` folder beside the library; the request contains no session content. Indexing then runs in a background worker of the app's backend, newest sessions first, and resumes after restarts. The first pass on a large library can take about an hour (about 1,400 characters per second on a recent 12-core laptop); later imports re-embed only new or changed sessions. **Pause** stops indexing; **Delete semantic data** removes the model, vectors, and topics while keeping imported history. Import never runs the model.
- With semantic search on, the inspector lists **Similar sessions** separately from recorded connections, and **Settings → Interface → Cluster sessions by → Topic** groups the graph by prompt similarity. Child sessions follow their recorded parent's topic; similarity is never treated as ancestry. Topics are labeled by distinctive words and stay stable between updates.
- **Similarity constellations** (**Settings → Trails & playback**) draw beaded arcs between sessions with similar prompts; brightness, bead size, pulses, and beacons scale with similarity. **Highlights** (default) shows about 32 of the strongest cross-lane links while nothing is selected (each session once, each lane pair at most twice, near-identical copies skipped), then up to five matches of at least 65% for the selected session, each with a beacon and percentage. **All strong links** shows a faint graph-wide overlay of cross-lane pairs at 75% or more, computed in the background after each indexing pass. Arcs rise out of the lanes and never stand for recorded forks or children.
- Saved history has no cumulative message, character, page, or timeline-event quota. The importer stages pages in a connection-private disk-backed SQLite table, then atomically replaces messages, events, coverage, commit evidence, and search invalidation. Failed imports leave the previous snapshot readable. Long supported speech, reasoning, tool inputs/results, and messages with more than 200 blocks are preserved, independently of search sampling.
- Native-ID deduplication does not discard differing retained payloads. The canonical message keeps its original timeline position; additional source payloads with the same native ID are saved in `message_variants`, keyed by native message identity and content hash. These are source variants, not invented additional conversation turns or ancestry. Replacement and source purge include variants atomically.
- Resource guards remain at the source-reading boundary: typically 64 MB per source record and 512 MB for readers that parse a whole conversation or snapshot in memory. SQLite imports have no fixed database-size ceiling. OpenCode and T3 adapt page sizes to roughly 8 MB and continue until all pages are imported; OpenCode still guards the combined parts of an individual message at 512 MB. Claude transcript snapshots allow 512 MB without a record-count quota. Codex streams complete records across bounded byte pages rather than skipping records above 2 MB. Malformed, unsupported, encrypted, redacted, source-truncated, or unavailable content can still produce **Partial history**; this is not a raw backup of every native field or binary attachment.
- The message explorer returns bounded previews (64,000 characters for text/output, 32,000 for input). **Preview shortened. Full content is saved locally.** distinguishes read-time clipping from genuinely partial source content. An incomplete tool result no longer labels intact speech in the same native message partial. The upgraded importer re-reads unchanged selected sources on their next refresh to recover text omitted by previous import versions.

## Architecture / adding sources

```text
server/adapters/types.ts   SessionAdapter, Candidate, HistoryPage, ImportedMessage
server/adapters/index.ts   Source registry
server/adapters/*.ts       Source discovery, revisions, normalization, evidence
server/importer.ts        Selected-source import queue, deduplication, progress
server/store.ts           SessionGraph SQLite schema, migrations, atomic replacement
server/activity.ts        Saved-message timing and human-turn classification
server/events.ts          Harness-neutral event normalization and payload bounds
server/event-store.ts     Ordered event storage, coverage, snapshot-safe pagination
server/handoff.ts         Bounded saved-context documents and local persistence
server/launch.ts          Native resume and cross-harness terminal launches
server/middleware.ts      Same-origin local library/import/index endpoints
server/standalone.ts      Authenticated loopback server + bundled web assets
src/imports.ts            Onboarding and source management
src/search/               Worker search and SQLite checkpoint bridge
packages/core/src/        Shared graph, Three.js renderer, session/timeline types, and public viewer
packages/site/            Website, public profiles, accounts, organizations, and hosted API
src/event-explorer.ts     Lazy user/assistant message browsing and details
src/event-hover.ts        Bounded, cancellable message previews on marker hover
packages/core/src/preferences.ts  Validated, versioned local appearance/audio settings
src/settings.ts, audio.ts Settings dialog and offline procedural audio lifecycle
src-tauri/                Native WebView shell, owned backend lifecycle
bin/sessiongraph.mjs      npm desktop/browser launcher
scripts/                 Bundling and platform npm package staging
```

To add a harness, implement `SessionAdapter`: detection, metadata discovery, stable source-native identity, revision calculation, capabilities, and bounded history pages. Register it once; imports, SQLite persistence, source filters, and the graph consume the common model. Provide explicit parent/fork IDs only when the source records them. New launch destinations can be added separately in `src/launch-links.ts` and `server/launch.ts`.

Populate `ImportedMessage.events` with ordered `TimelineEvent` envelopes (`message`, `tool_call`, `tool_result`, `reasoning`, `compaction`, `file_change`, `error`, or `event`). Preserve native IDs/types, role, nullable time and provenance, explicit tool correlation/parent references, status, and full supported text/input/output. Apply preview/search limits only on reads, not to the saved payload. Keep credential/binary filtering and explicit source-coverage flags. Use `kind: 'event'` for unfamiliar source events. `undefined` events means a legacy flattened import; `[]` explicitly records no events. File evidence is normalized separately from requested edits. SQLite event IDs are scoped to a session and derived from native message/event identity; timestamp ties do not collapse items. Refreshing a snapshot replaces messages, events, coverage, and search invalidation atomically.

To audit large live sources without changing your normal library, run `pnpm exec tsx scripts/audit-history.ts opencode,t3-code,cursor,claude-code,codex,hermes`. This opt-in script creates a private scratch library in the OS temporary directory, verifies staged text/events against adapter output, checks SQLite integrity/foreign keys, and writes aggregate-only `report.json` results beside the scratch library. It does not launch harnesses, run inference, or upload history. Keep the scratch library private; it contains imported conversations and is intentionally not deleted automatically.

Tests cover identities, incremental imports, rollback/recovery, SQLite migrations/index invalidation, message timing, trail alignment, handoff coverage, command escaping, local API boundaries, file evidence, relationships, and search. Real-history diagnostics and screenshots stay in ignored `tmp/`.
