# CLI reference

Use `sessiongraph` or `ssg` to read your local session library.
Use `sync` to import updates.

## Install

With Node.js 22.15.0+:

```sh
npm install --global sessiongraph
ssg --help
```

Global npm installs register both commands in npm's global executable directory.
With a custom npm prefix, include that directory in PATH (`<prefix>/bin` on
macOS/Linux, `<prefix>` on Windows).

Desktop releases install both commands on first launch using their bundled
runtime. Restart your terminal after opening the app.

| Platform | CLI directory |
| --- | --- |
| macOS | `~/Library/Application Support/SessionGraph/cli/bin` |
| Windows | `%LOCALAPPDATA%\SessionGraph\cli\bin` |
| Linux | `$XDG_DATA_HOME/sessiongraph/cli/bin`, defaulting to `~/.local/share/sessiongraph/cli/bin` |

Desktop setup adds this directory to the current user's PATH: zsh, bash, and sh
profiles; fish's `conf.d`; or Windows' user environment. Existing PATH entries and
profile content are preserved. Other shells need the directory added manually.
Versioned CLI files stay outside the app bundle so AppImage commands work after
the app closes. Development builds leave PATH unchanged.
To remove the desktop CLI, delete its `cli` directory and its marked shell PATH
block or Windows user PATH entry.

## Start

```sh
sessiongraph sources setup --detected
sessiongraph sync
sessiongraph sessions --directory .
```

Use `npx sessiongraph <command>` for a one-off run. In a source checkout,
run `pnpm build`, then `node bin/sessiongraph.mjs <command>`.
Running `sessiongraph` alone opens the desktop app; `--browser` opens the web app.

## Commands

### Query from an agent

`ssg mcp` serves saved sessions over stdio. In OpenCode, register it once:

```sh
opencode mcp add sessiongraph --global -- ssg mcp
opencode mcp list
```

For clients with an `mcpServers` configuration:

```json
{ "mcpServers": { "sessiongraph": { "command": "ssg", "args": ["mcp"] } } }
```

Use the full `ssg` executable path if a GUI client cannot find it. The client
launches the process as your OS user and owns the connection. Start with
`search_sessions` or `list_sessions`, then pass a returned `id` to `list_messages`,
`list_events`, `list_commits`, `list_files`, `get_timeline`, `list_relationships`,
`find_similar_sessions`, or `get_session`. `get_stats` returns aggregate usage.

### Semantic search

Semantic search is opt-in and enabled in the app (**Settings → Search**); the app
downloads the model and indexes saved prompts in the background. The CLI, MCP
server, and REST API never download models or write vectors. Once vectors exist,
`search` (and `search_sessions`) use `--mode hybrid` by default: keyword results are
fused with sessions whose prompts match by meaning, labeled `"Similar meaning"`, and
`data.mode` reports which mode ran. Quoted phrases, `in:` fields, and session IDs stay
keyword-only. `similar` / `find_similar_sessions` returns cosine scores between saved
prompts and excludes recorded parents, children, forks, and provider links;
similarity is not ancestry. The first query in a process loads the model (a few
seconds); long-lived `mcp` and `serve` processes keep it warm for five minutes.

Keyword search starts from the search checkpoints the app saves, so a cold search
takes a few seconds even on large libraries; sessions without a checkpoint are read
from saved messages. Long-lived `mcp` and `serve` processes keep the index and, when
the library changes, re-index only the sessions whose content changed.
`semantic status` reports whether it is enabled, the model is downloaded, and how
many sessions are indexed.

### Local REST API

Set `SESSIONGRAPH_SERVER_PASSWORD` in the server and client environments. The
default username is `sessiongraph`; override it with `SESSIONGRAPH_SERVER_USERNAME`.
Start the API in the foreground:

```sh
ssg serve                         # http://127.0.0.1:4783
```

From another terminal with the same credentials:

```sh
ssg api /api/info
ssg api '/v1/sessions?source=codex&limit=10'
ssg api '/v1/search?query=invoice'
ssg api /openapi.json
```

All HTTP endpoints require Basic authentication, including discovery. Use
`curl --user sessiongraph http://127.0.0.1:4783/v1/sessions` to enter the
password interactively. `--port` selects another port; `ssg serve --port 0 --json`
prints the OS-assigned URL. Ctrl+C stops the server.

Both transports query the same local library. Pass `--data-dir` to `serve` or
`mcp` to select another. Use `ssg sync` separately to refresh saved history.
Filters and limits are listed by `/openapi.json` and MCP `tools/list`.
`since` and `until` are inclusive: pass Unix milliseconds, ISO timestamps with a
timezone, or `YYYY-MM-DD` (whole UTC days). URL-encode session IDs as one path segment.
Use `nextCursor` with the original filters for the next page; restart on
`STALE_CURSOR`. Search reuses the index between queries on the same selection.

For “How many sessions did I start on May 13?”, call `get_stats` with
`{"dateField":"created","since":"2026-05-13","until":"2026-05-13"}`.
`totals.sessions` counts all matching saved sessions, regardless of page size.
Use `lastActivity` for the latest saved message (creation fallback), `message`
for any timed saved message in the window, or `overlap` (default) for
lifetimes intersecting the window, including idle gaps. Usage is lifetime.

`list_sessions` returns compact rows with IDs for `get_session`. For a breakdown,
use `groupBy: "project"` for labeled source-specific IDs, or `"repository"` to
combine verified local checkouts across tools and worktrees. Unverified
checkouts share an **unknown** bucket, not a verified repository.
`relationship` (root/child/fork) and `origin` (human/automated/unknown) can be
filtered or grouped independently. Root means no recorded parent/fork.
Origins require explicit evidence; titles, user messages and interactive tools
do not prove personal initiation. Sync after updating to pick up native provenance.

### Reference

| Command | Description |
| --- | --- |
| `sources` | List session sources and their status |
| `sources setup [source...]` | Configure sources |
| `sources remove [source...]` | Disable sources; keep saved history |
| `sources purge [source...]` | Disable sources and delete their imported history |
| `sync [source...]` | Refresh sessions from configured sources |
| `sessions` | List sessions, newest activity first |
| `search <query>` | Search titles, messages, files, and tools |
| `show <session-id>` | Show session details |
| `messages <session-id>` | Show messages, newest first |
| `timeline <session-id>` | Show user-message times and coverage |
| `events <session-id>` | Inspect messages, tool calls, results, and events |
| `files <session-id>` | Show verified file changes and tool counts |
| `commits <session-id>` | Show recorded Git commit actions and evidence |
| `relationships <session-id>` | Show recorded parents, children, forks, and provider links |
| `similar <session-id>` | Find sessions with similar prompts (semantic search) |
| `semantic status` | Show semantic search status and indexing progress |
| `stats` | Summarize session counts and lifetime usage |
| `graph` | Export a session graph |
| `doctor` | Check library health and source availability |

Use full session IDs from `sessions` or `search`, such as `codex:SESSION_ID`.
Add `--json` for structured output.

```sh
sessiongraph sessions --directory . --since 7d
sessiongraph search '"OAuth callback" in:messages' --source codex
sessiongraph search 'in:files invoice' --directory .
sessiongraph search 'cobrar con tarjeta guardada'      # adds meaning-based hits when enabled
sessiongraph search 'payment retries' --mode keyword    # exact terms only
sessiongraph similar codex:SESSION_ID
sessiongraph show codex:SESSION_ID
sessiongraph messages codex:SESSION_ID --limit 20
sessiongraph events codex:SESSION_ID --filter tools
sessiongraph events codex:SESSION_ID --item EVENT_ID --revision REVISION
sessiongraph stats --since 7d --group-by source
sessiongraph graph --directory . --json
```

For help and command schemas:

```sh
sessiongraph sources setup --help
sessiongraph commands --json       # Command and result schemas
sessiongraph help search --json    # Schema for one command
sessiongraph docs                  # Generated Markdown reference
sessiongraph docs sources setup    # Reference for one command
sessiongraph --version
```

## Sources

```sh
sessiongraph sources setup claude-code codex
sessiongraph sync codex
sessiongraph sources setup codex --path /archives/codex-home
sessiongraph sources setup codex --default-path
sessiongraph sources setup --auto-import off
sessiongraph sources remove codex
sessiongraph sources remove --all
sessiongraph sources purge codex --dry-run
sessiongraph sources purge codex --yes
```

- `sources setup` enables sources. Run `sync` to import them.
  `--detected` enables all detected sources, including metadata-only sources.
- `sync`, `sources sync`, and `import` are aliases. Sync waits for completion and
  reports discovered, imported, unchanged, and failed counts. A discovery error
  counts as one failure per affected source; coverage warnings do not affect
  `doctor` or the exit status. `--json` reports these separately in `errors` and
  `warnings`. Source IDs select an enabled subset without changing the selection.
- `sources remove` disables imports and clears custom paths. Saved sessions,
  messages, and search history remain available. Re-enable a source to import again.
- `sources purge` explicitly deletes a source's imported copy. See
  [deleting imported history](#delete-imported-history) before using it.
- `--auto-import` controls automatic refresh while the app is running.
- Source changes and imports share the app's import lock. Retry `IMPORT_BUSY` after
  the other import finishes. Failed imports preserve saved history.

### Delete imported history

Removing a source is not deleting its saved conversations or revoking MCP access
to them. To delete imported Codex history from the current SessionGraph library:

```sh
ssg sources purge codex --dry-run       # Preview only
ssg sources purge codex                # Preview, then ask for confirmation
ssg sources purge codex --yes           # Confirm without prompting
ssg sources purge codex claude-code --yes
ssg sources purge --all --dry-run
ssg sources purge --all --yes           # All sources, including retired sources
```

Choose source IDs or `--all`, never both. Empty selections are rejected. JSON and
noninteractive execution require `--yes` unless using `--dry-run`. Do not combine
`--dry-run` with `--yes`. Use `--data-dir` to target a different library.

Purge disables the chosen sources, clears their custom paths and import-status
records, and deletes their sessions, messages, timeline events and coverage,
recorded commit evidence, pull-request links, and saved search checkpoints.
Unreferenced project metadata owned by those sources is removed too. These
database changes commit atomically under the import lock. A running import
returns `IMPORT_BUSY`; retry when it finishes. Other sources, general preferences,
and the global auto-import setting are preserved.

Deletion matches each session's stored native source, not the source filter's
linked-provider display behavior. Purging Codex does not also delete a separately
imported T3 thread, even when that thread links to a Codex session.

Generated Markdown handoffs for the chosen sources are identified from their
headers in this library's `handoffs/` directory, including older revisions and
recognizable interrupted temporary files. File cleanup happens after the database
commit. Scans inspect at most 20,000 directory entries and 64 KB per candidate
header; symlinks and unidentifiable files are not
followed or deleted. Check `warnings` for skipped files or failed cleanup. A retry
can clean remaining recognizable handoffs even if no sessions remain. Filesystem
cleanup cannot roll back the committed database deletion.

`--json` returns `{ dryRun, sources, deleted, warnings }` inside the normal
versioned envelope. `deleted` contains `sessions`, `messages`, `events`, `commits`,
`pullRequests`, `searchCheckpoints`, `semanticSessions`, `projects`, and `handoffFiles` counts. During a
dry run these are proposed counts; confirmed execution recounts the current data.
Warnings return exit code 1 while retaining the result for inspection. A cancelled
interactive command changes nothing and exits 0.

Purge affects only this library and its recognized generated handoffs:

- Native Codex files and other harness histories are never changed. Explicitly
  setting the source up and syncing again can import the same sessions again.
- Other libraries, backups, exported files, and text already retrieved or copied
  by an MCP client are not erased. Reload open app windows to discard stale views.
- An already published graph is a separate snapshot; use **Unpublish** to remove
  its hosted copy.
- This is logical deletion, not guaranteed forensic erasure. SQLite free pages,
  WAL files, disk snapshots, and backups may retain recoverable bytes.

#### App API

The desktop/browser app API supports `POST /api/sessiongraph/sources/purge` with
the app's existing authentication, same-origin protections, and
`X-SessionGraph-Action: purge` header. Its JSON body is one of:

```json
{ "sources": ["codex"], "dryRun": true }
```

```json
{ "sources": ["codex"], "confirmed": true }
```

Use `{ "all": true, "confirmed": true }` for all sources. Explicit confirmation is
required for execution; a dry run and confirmation cannot be combined. The
response is the same result object as CLI `data`. Cleanup warnings are returned
in a successful HTTP 200 response because database deletion has already committed;
clients must inspect `warnings`. Invalid requests return 400, an import conflict
returns 409, and methods other than POST return 405.

This is not an endpoint on `ssg serve`: `/v1`, `ssg api`, and MCP remain read-only.
There is no purge button in the app yet; use the CLI for interactive deletion.

### Custom paths

`--path` saves an absolute path for one filesystem source, overriding its
environment/default path. `--default-path` restores automatic detection.
Paths can be configured before they become available.

| Source | Path |
| --- | --- |
| Codex | Home containing `sessions/` |
| Claude Code | Home containing `projects/` |
| Pi | The `sessions/` directory |
| Cursor | CLI home; IDE data uses `SESSIONGRAPH_CURSOR_USER_DATA_DIR` |
| OpenCode | Data directory or SQLite file, normally `~/.local/share/opencode/opencode.db`; V1 and V2 work offline |

Other sources describe their paths in `sources --json` under `pathHint`.
Without a saved path or `CLAUDE_CONFIG_DIR`, Claude Code searches accessible
filesystem locations across the computer in cached, resumable passes. `sync`
continues an unfinished search; keep the app running and refresh to advance
through very large filesystems. A custom Claude path restricts discovery to that
home. Permission skips and scan limits are reported as warnings, not erased
history. See [computer-wide discovery](guide.md#computer-wide-claude-history-discovery).
Custom-path sessions use a saved-context handoff when opened from the app.
See the [source guide](guide.md#source-coverage) for format coverage.

## Filters

`sessions`, `search`, `stats`, and `graph` accept:

| Option | Match |
| --- | --- |
| `--source <id>` | Source ID; repeat for multiple sources |
| `--directory <path>` | Directory and descendants at path boundaries; relative paths use the current directory |
| `--project <id>` | Exact project ID |
| `--model <name>` | Exact model name |
| `--since <date>` | Sessions overlapping this window start |
| `--until <date>` | Sessions overlapping this inclusive window end |
| `--archived include\|exclude\|only` | Archived history; default `include` |
| `--raw` | Include linked provider sessions separately; may double-count usage |

Dates accept durations (`30m`, `24h`, `7d`, `2w`), `today`, `yesterday`,
`YYYY-MM-DD` (UTC), or ISO timestamps with a timezone. Date-only `--until` values
include the full UTC day. Session lifetimes end at the latest saved message time,
falling back to creation time. Relative windows stay fixed across cursor pages.

Search supports quoted phrases, `source:`, `project:`, `dir:`, `model:`,
`is:fork|child|root|archived`, `in:title|messages|files|tools`, and
`after:YYYY-MM-DD` / `before:YYYY-MM-DD`. Quote the query as one shell argument.
Search `after:` / `before:` filter creation dates in local time; `--since` /
`--until` select overlapping lifetimes in UTC.

### Usage totals

Stats report **lifetime usage for matched sessions**, including activity outside
the date window. Group by primary source, model, project, or directory.
Each measure includes `knownTotal`, `knownSessions`, and `unknownSessions`.
An entirely unknown measure is `null`; known zero stays zero. Empty selections
return zero totals. Results also report complete, partial, and pending history counts.

## Pagination and coverage

Use `nextCursor` with the same command, session, query, and filters. Cursors depend
on the saved snapshot; restart on `STALE_CURSOR`. Session lists sort by latest
saved message time, falling back to creation time, then ID.

| Command | Limits |
| --- | --- |
| `sessions`, `search`, `messages`, `commits`, `relationships` | 50 items by default; `--limit` accepts 1–200 |
| `stats` | Paginated groups; totals cover all matched sessions |
| `messages` | 64,000 text characters per page; 200 fragments, file entries, and tool entries per message |
| `search` | 8 content pages and 48,000 characters per session, sharing a 24-million-character budget |
| `timeline` | 2,000 timed user-message markers, plus untimed and missing-history counts |
| `events` | 60 summaries per page; payloads have size limits |
| `files` | Evidence from 120 saved messages per page |
| `graph` | 5,000 sessions |

`partial` and `coverage` describe missing or truncated history. With partial search
coverage, unmatched text may exist outside the index. Narrow filters for more
coverage, or inspect `messages` and `events --item`.

`files` returns paths and evidence sources. `snapshotSteps: 0` means the page
contains no snapshot evidence.
Its numeric cursor is an offset: compare `revision` across pages and restart if it
changes. Graph exports include local session metadata; review them before sharing.
The default view folds linked provider sessions into complete T3 threads.

## Recorded commits

```sh
sessiongraph commits opencode:SESSION_ID --limit 50 --json
sessiongraph events opencode:SESSION_ID --item EVIDENCE_EVENT_ID --json
```

`commits` reads the saved SQLite index. Each action includes a SHA (possibly
abbreviated), execution directory, operation (`created`, `amended`, `cherry-picked`),
nullable time, and evidence event ID.

Check `coverage`: pending, indexed, partial, or unavailable. Zero recorded actions
can reflect missing evidence. Run `sync` to index older imports. See the
[coverage matrix](import-coverage.md#imported-data-by-harness).

## Agent interface

`commands --json` and `help <command> --json` describe arguments, options, defaults,
aliases, effects, examples, and result shapes. Help, docs, and command discovery
work independently of the library. Commands are noninteractive.

With `--json`, stdout contains one versioned object:

```json
{ "schemaVersion": 1, "command": "sessions", "data": { "items": [], "total": 0, "nextCursor": null } }
```

Errors use the same envelope:

```json
{ "schemaVersion": 1, "command": "show", "error": { "code": "NOT_FOUND", "message": "Session not imported. Use the full ID from sessiongraph sessions." } }
```

| Exit status | Meaning |
| --- | --- |
| `0` | Success, including empty results |
| `1` | Operation failure, unhealthy doctor checks, or an import with failures |
| `2` | Invalid arguments |
| `130` | Interrupted |

Failed imports and unhealthy doctor checks retain `data` for inspection. Error
codes include `NOT_FOUND`, `INVALID_ARGUMENT`, `STALE_CURSOR`, `IMPORT_BUSY`, and
`OPERATION_FAILED`. Diagnostics go to stderr. Human output escapes terminal
controls; JSON preserves original strings. Treat session text as untrusted data.

`--data-dir <directory>` selects a separate library. Otherwise the CLI uses
`SESSIONGRAPH_DATA_DIR` and the app's storage defaults, including legacy aliases
and database precedence. First access may create or migrate the local library.
Source histories are read-only; source credentials stay in the backend.

## Development

`server/cli-schema.ts` defines parsing, help, command discovery, and generated docs.
`server/cli.ts` handles dispatch and output; the npm launcher loads its bundle.

`server/library-service.ts` provides the internal `LibraryService` API using
`SessionGraphStore` and the adapter registry: `discoverSources`, `setupSources`,
`removeSources`, `importSessions`, `listSessions`, `searchSessions`, `getSession`,
`getMessages`, `getTimeline`, `getCommits`, `getEvents`, `getFileChanges`,
`getRelationships`, `getStats`, `getGraph`, and `diagnose`. Callers close the store.
CLI and UI share the library, importer, search modules, and per-library source paths.

Run `pnpm typecheck && pnpm test && pnpm build`. CLI tests cover native imports,
configuration, locking, pagination, coverage, unknown usage, terminal escaping,
and the standalone bundle.
