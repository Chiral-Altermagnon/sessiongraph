# Privacy and local data

**Your library is local by default.** Import, search, and visualization run locally, without an account or app telemetry. Imports read selected sources without modifying them or starting an agent. The [privacy policy](https://sessiongraph.ai/privacy) covers the website and optional sharing.

## Private workspace sync

`ssg login` opens the browser to approve individual workspaces. The CLI exchanges a single-use code for a separate Sync token per workspace. It sends hashes of saved credentials to recognize existing connections. The backend saves each token in an unencrypted `<library>.<id>.cloud` file next to the database (owner-only permissions on Unix). `ssg logout SLUG` removes a saved login and revokes that device's token.

`ssg sync` guides you through choosing what to share. Later runs upload to every configured workspace, including manual ones. Use `ssg sync --local` for local import only, `ssg sync --dry-run` to preview saved histories and `ssg sync --configure` to change your choices. A project selection sends approved names and hashed IDs. `ssg projects --to SLUG --publish --yes` optionally sends local names and hashed IDs for your private picker. The picker keeps directory paths on your computer. **All sessions** includes personal projects, future projects and sessions without a project. Deselecting a project makes saved uploads private and revokes their public links. Reselecting restores team access according to your sharing settings.

Local auto-import and automatic uploads are separate opt-ins. Choosing automatic sync in the CLI enables both and installs a per-user login worker. The app or worker sends existing and future prompts, replies and session metadata from approved, selected sources. `ssg sync --to SLUG --no-auto` switches to manual sync. See [automatic sync](docs/cli.md#automatic-sync).

`ssg sources connect --to SLUG --yes` reports supported and selected source IDs and auto-import state to the sync token's workspace. The token owner can configure those settings and restrict future uploads. Local history paths stay on the device. Stop the command to stop receiving changes, or revoke the token in the dashboard.

`ssg sync --to SLUG --semantic` adds existing prompt embeddings and short excerpts to an explicit export. The workspace uses a private query worker for meaning-based search. Clearing local search data only clears local copies.

Uploads include conversation text and metadata (titles, times, source, model, usage, repository labels, hashed identifiers and links). `--tools` includes file and tool fragments. Workspace sharing settings control access for members and their read tokens. Public conversation links show the snapshot you shared. Later syncs update the workspace copy; revoke the link in **Share** to withdraw the snapshot. Text can contain secrets, paths and code even after common token patterns are masked. Local purge and narrower selections leave previously uploaded sessions in the workspace. See the [CLI guide](docs/cli.md#private-workspace-sync).

## What a public graph shares

GitHub sign-in alone does not publish anything. SessionGraph builds the preview locally and uploads only the metadata snapshot for the sessions you select, after you confirm. Subsequent imports do not update it. You can inspect the exact JSON before sharing.

- **Always included:** graph-specific numeric session IDs and groups, and recorded parent or fork links within the selection.
- **Optional:** token counts, session and message timestamps, message counts, recognized model names, and coding-tool names. Disabled fields are omitted.
- **Never included:** conversation text, code, tool inputs or outputs, project or session names, file paths, native session IDs, credentials, or costs.

If semantic search is on, a published snapshot can also include anonymous similarity scores between pairs of the selected sessions (the **Similar sessions** field). It contains no text or vectors and can be turned off before publishing.

Anyone can view a published graph at `/@<github_username>` or find it in **Explore graphs**. Anonymous session labels do not anonymize your profile; timestamps and activity can reveal work patterns. The site stores the latest confirmed snapshot. **Unpublish** in the app or on the [account page](https://sessiongraph.ai/account) removes the hosted copy, not copies others already saved. Signing out does not unpublish.

## Local files and network access

The SQLite library stores imported sessions, search data, and preferences on your device. See the [storage guide](docs/guide.md#local-storage-and-privacy) for paths and overrides. Handoff files and optional desktop login credentials also stay on your device. SessionGraph does not encrypt these files; use OS permissions and disk encryption as needed.

Recognized attachment metadata and available hashes are saved locally. Storing
inline attachment bytes is opt-in with `ssg attachments --store on`; URLs and
file references are never fetched. These blobs are not included in public graphs.

Removing or deselecting a source stops imports but keeps previously saved history,
including access through MCP. To delete that imported copy, use
`ssg sources purge codex --dry-run` to preview, then
`ssg sources purge codex --yes` to confirm. Purge disables the source, deletes its
saved database records, keyword index entries, and unreferenced attachment blobs,
and attempts to remove its
recognizable generated handoffs. Check cleanup warnings. Native harness files,
other libraries, separately imported T3 history, backups, exports, previously
published graphs, and text already copied by clients are unaffected. Re-enabling
imports can restore the sessions. This is logical deletion, not guaranteed secure
erasure of SQLite free pages, WAL files, disk snapshots, or backups. See
[deletion details](docs/cli.md#delete-imported-history).

Claude Code discovery searches accessible folders across the computer by default,
including other users' readable history locations and mounted drives. The search
reads directory names and filesystem metadata; conversations are read only when
Claude Code is selected for import. No permissions are changed and no administrator
access is requested. A saved custom source path or `CLAUDE_CONFIG_DIR` restricts
discovery to that home. See [discovery limits](docs/guide.md#computer-wide-claude-history-discovery).

Desktop releases install the `sessiongraph` and `ssg` commands on first launch.
Setup copies CLI files to a per-user application-data directory and adds it to
your shell profiles or Windows user PATH, preserving existing entries.
See [CLI installation](docs/cli.md#install).

Desktop updates contact GitHub, and npm installs contact the npm registry. Those requests do not include session history. Semantic search is off by default; enabling it downloads a pinned embedding model from Hugging Face once, without session content, and then embeds your saved prompts on this computer. Deleting semantic data removes the model and vectors and keeps your history. The hosted service handles optional GitHub sign-in, publishing, and organization features. Organizations do not share your local history. If you explicitly continue a conversation in another coding tool, that tool may send the handoff context to its model provider under its own settings.

To check local behavior, disconnect from the internet and browse or search an already imported library. You can also inspect the [source adapters](server/adapters/), [local API](server/standalone.ts), and [public graph format](packages/core/src/public-graph.ts).
