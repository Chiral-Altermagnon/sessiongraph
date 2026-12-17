# Import coverage

This is a user-facing summary of supported local history, not a specification of
every producer version. The [adapter registry](../server/adapters/index.ts),
adapter implementations, and their tests define extraction behavior. Use
`ssg sources --json` or **Settings → Sources** for source IDs, detected locations,
and path hints. See the [guide](guide.md#source-coverage) for common sources.

## Imported data by harness

✅ = decoded in a supported format; ⚠️ = conditional or partial; ❌ = not extracted.
Even ✅ requires the source to have saved the field. “Files” means confirmed
recorded changes, not reads or proposed edits. “Links” means explicit session
forks/children, not Git branches, similarity, or chronological proximity.

| Harness | Messages | Tool calls/results | Changed files | Commit index | Workspace directory | Session links |
| --- | --- | --- | --- | --- | --- | --- |
| OpenCode V1 / V2 SQLite | ✅ | ✅ | ✅ snapshots / edits | ⚠️ confirmed executions | ✅; V2 move events | ✅ recorded parents; V2 explicit forks |
| Claude Code | ⚠️ SDK-visible chain | ✅ | ⚠️ successful edits | ⚠️ executions / native Git result | ✅ recorded cwd | ⚠️ recorded forks / children |
| Codex | ✅ local rollouts | ✅ | ✅ completed patches | ⚠️ confirmed executions | ✅ header / turn cwd | ✅ forks / children |
| T3 Code | ⚠️ V2 activity; V1 text | ⚠️ V2 only | ⚠️ actual-path changes | ⚠️ V2 executions | ✅ thread/worktree; per-command cwd conditional | ✅ explicit links + provider bindings |
| Cursor | ⚠️ representation-dependent | ⚠️ missing results in exports | ❌ | ❌ | ⚠️ metadata / verified workspace | ⚠️ explicit native fields |
| Gemini CLI | ✅ | ✅ | ⚠️ successful edits | ❌ | ⚠️ project-root marker | ⚠️ children |
| Qwen Code | ✅ | ✅ | ⚠️ successful edits | ❌ | ⚠️ recorded cwd | ✅ forks / children |
| Pi | ✅ retained tree | ✅ | ⚠️ successful edits | ❌ | ✅ header cwd | ❌ |
| GitHub Copilot CLI | ✅ | ✅ | ✅ applied fileEdits | ❌ | ⚠️ session context | ⚠️ children |
| GitHub Copilot Chat | ⚠️ saved VS Code chat | ✅ saved invocations | ⚠️ accepted edits | ❌ | ⚠️ single-folder local workspace | ❌ |
| Cline | ⚠️ API snapshots | ⚠️ retained blocks | ⚠️ successful edits | ❌ | ⚠️ matching metadata | ⚠️ recorded task/CLI links |
| Roo Code | ⚠️ API snapshots | ⚠️ retained blocks | ⚠️ successful edits | ❌ | ⚠️ matching metadata | ⚠️ task parents |
| Kilo Code extension | ⚠️ API snapshots | ⚠️ retained blocks | ⚠️ successful edits | ❌ | ⚠️ matching metadata | ⚠️ task parents |
| Continue | ⚠️ conversation snapshots | ⚠️ retained blocks | ❌ | ❌ | ⚠️ workspaceDirectory | ❌ |
| Prime Agent | ✅ Pi format | ✅ Pi format | ⚠️ successful edits | ❌ | ⚠️ header cwd | ❌ |
| Oh My Pi | ✅ Pi format | ✅ Pi format | ⚠️ successful edits | ❌ | ⚠️ header cwd | ❌ |
| Senpi / OmO Native | ✅ Pi format | ✅ Pi format | ⚠️ successful edits | ❌ | ⚠️ header cwd | ❌ |
| Kimchi | ✅ Pi format | ✅ Pi format | ⚠️ successful edits | ❌ | ⚠️ header cwd | ❌ |
| Gajae-Code | ✅ Pi format | ✅ Pi format | ⚠️ successful edits | ❌ | ⚠️ header cwd | ❌ |
| OpenClaw | ⚠️ DB / Pi export | ⚠️ retained message events | ⚠️ Pi export only | ❌ | ⚠️ Pi header only | ❌ |
| Hermes Agent | ✅ saved rows / summaries | ⚠️ retained blocks | ❌ | ❌ | ✅ native cwd | ✅ explicit forks / subagents |
| Amp | ⚠️ local / exported messages | ⚠️ retained blocks | ❌ | ❌ | ⚠️ recorded cwd | ❌ |
| Factory Droid | ⚠️ envelopes | ⚠️ retained blocks | ❌ | ❌ | ⚠️ recorded cwd | ❌ |
| Codebuff | ⚠️ chat snapshots | ⚠️ retained blocks | ❌ | ❌ | ❌ | ❌ |
| Freebuff | ⚠️ chat snapshots | ⚠️ retained blocks | ❌ | ❌ | ❌ | ❌ |
| Kimi CLI / Code | ⚠️ retained context; untimed | ⚠️ context tool messages | ❌ | ❌ | ❌ | ❌ |
| Grok Build | ⚠️ ACP chunks | ⚠️ basic events, not full executions | ❌ | ❌ | ❌ | ❌ |
| Jcode | ⚠️ snapshot + journal | ⚠️ retained blocks | ❌ | ❌ | ⚠️ recorded metadata | ❌ |
| Cherry Studio (agent mode) | ⚠️ Claude envelopes | ⚠️ retained blocks | ❌ | ❌ | ⚠️ recorded cwd | ❌ |
| Command Code | ⚠️ envelopes | ⚠️ retained blocks | ❌ | ❌ | ⚠️ recorded cwd | ❌ |
| ZCode | ⚠️ legacy envelopes | ⚠️ retained blocks | ❌ | ❌ | ⚠️ recorded cwd | ❌ |
| CodeBuddy | ⚠️ envelopes | ⚠️ retained blocks | ❌ | ❌ | ⚠️ recorded cwd | ⚠️ sub-agent parents |
| Qoder / Qoder CN | ⚠️ envelopes | ⚠️ retained blocks | ❌ | ❌ | ⚠️ recorded cwd | ⚠️ sub-agent parents |
| WorkBuddy | ⚠️ envelopes | ⚠️ retained blocks | ❌ | ❌ | ⚠️ recorded cwd | ❌ |
| Proma | ⚠️ Pi / legacy envelopes | ⚠️ retained blocks | ⚠️ Pi format only | ❌ | ⚠️ header / recorded cwd | ❌ |
| DeepSeek Harness | ⚠️ final saved messages | ⚠️ retained blocks | ❌ | ❌ | ⚠️ recorded metadata | ❌ |
| Aside | ⚠️ envelopes | ⚠️ retained blocks | ❌ | ❌ | ⚠️ recorded cwd | ❌ |
| Mistral Vibe | ⚠️ saved context | ⚠️ retained blocks | ❌ | ❌ | ⚠️ recorded metadata | ❌ |
| Goose | ⚠️ saved rows | ⚠️ content variants | ❌ | ❌ | ✅ working_dir | ⚠️ explicit subagents |
| Zed Agent | ⚠️ native threads; untimed | ⚠️ tool-use blocks | ❌ | ❌ | ⚠️ single folder | ❌ |
| Devin CLI | ⚠️ retained message nodes | ⚠️ retained blocks | ❌ | ❌ | ✅ working_directory | ❌ |
| Devin Desktop | ⚠️ ACP notifications | ⚠️ basic events | ❌ | ❌ | ❌ | ❌ |
| Crush | ⚠️ saved parts / summaries | ⚠️ retained blocks | ❌ | ❌ | ⚠️ project registry | ❌ |
| Octofriend | ⚠️ native IR | ⚠️ supported IR blocks | ❌ | ❌ | ✅ native cwd | ❌ |
| Kilo CLI | ⚠️ native parts | ✅ tool states | ❌ | ❌ | ✅ native directory | ❌ |
| MiMo Code | ⚠️ native parts | ✅ tool states | ❌ | ❌ | ✅ native directory | ❌ |
| Xiaomi MiMo AI desktop | ⚠️ native parts | ✅ tool states | ❌ | ❌ | ✅ native directory | ❌ |
| Unsloth Studio | ⚠️ saved content | ⚠️ supported blocks | ❌ | ❌ | ❌ | ⚠️ explicit forks |
| Kiro | ⚠️ CLI / IDE / SQLite | ⚠️ representation-dependent | ❌ | ❌ | ⚠️ recorded metadata | ❌ |
| Mux | ⚠️ archive + active chat | ⚠️ retained blocks | ❌ | ❌ | ❌ | ❌ |
| MiniMax Code | ✅ active transcript + compaction snapshots | ✅ tool calls/results | ❌ | ❌ | ⚠️ runtime database workspace | ⚠️ runtime database parents |
| Muse Code | ⚠️ recognized event bodies | ⚠️ recognized blocks | ❌ | ❌ | ✅ workspace_root | ❌ |
| Junie | ⚠️ basic events only | ❌ full executions | ❌ | ❌ | ❌ | ❌ |
| Augment Code | ⚠️ response text only | ❌ | ❌ | ❌ | ❌ | ❌ |
| OpenCodeReview | ⚠️ review responses only | ❌ | ❌ | ❌ | ⚠️ header cwd | ❌ |
| Fx | ❌ metadata only | ❌ | ❌ | ❌ | ✅ workspace_root | ❌ |
| Antigravity CLI | ❌ opaque conversations | ❌ | ❌ | ❌ | ⚠️ protobuf workspace | ❌ |
| Antigravity extension | ❌ opaque conversations | ❌ | ❌ | ❌ | ⚠️ protobuf workspace | ❌ |

## Coverage limitations

- History coverage describes the saved conversation. T3 Code attachment metadata
  and Cursor Composer tool or thinking records can accompany complete text.
  Attachment-only prompts, skipped Composer messages, and Hermes compression
  summaries can leave the conversation partial. Cursor IDE transcripts may
  also omit earlier turns.
- This is not a byte-for-byte backup. Compacted/deleted text, encrypted reasoning,
  unsupported blocks, unavailable attachment bytes, and cloud-only stores may be absent.
- **Metadata only** means session identities and dates without conversation messages.
  Usage-only inputs that cannot establish sessions are not import sources.
- Missing message times, workspace paths, usage, and relationships stay unknown.
  A disclosed fallback date can place a session without inventing message timestamps.
- File evidence is historical, not today's Git diff. Most sources do not provide
  full before/after snapshots.
- Claude Code follows the SDK-visible conversation chain; alternate chains and
  pre-compaction text may be absent. Cursor's coverage depends on the saved format.
- MiniMax Code restores retained compaction snapshots as well as the active
  transcript. Unavailable snapshots are disclosed as partial history.
- T3 and explicitly linked provider sessions remain saved separately, even when
  grouped into one visible conversation. Their usage and commits are not silently summed.

## Normalized history

Every adapter feeds the same derived tables for message facts, human-prompt turns,
usage records, paired tool calls, confirmed file changes, plans, and attachments.
Fields are populated only when the saved representation supports them:

| Source | Additional native metadata |
| --- | --- |
| OpenCode | V2 fork sequence boundaries and copied-message attribution; diff totals; native todos; tool-to-child IDs; inline files and blob references |
| Claude Code | Per-row `forkedFrom` attribution; native prompt IDs; subagent call IDs and structured child results; supported media blocks |
| Codex | Native turn IDs; supported media blocks alongside recorded usage and execution metadata |
| T3 Code | V2 run IDs, explicit inherited/local visibility, subagent call records, todo lists, and attachment metadata |
| Cursor | Request/turn IDs where recorded; Composer plans and added/removed-line totals; media blocks in supported message representations |
| Copilot CLI | Recorded turn IDs and per-message model/usage metadata |
| Cline / Roo / Kilo extension | Saved task todos plus recognized shared message blocks |
| Other readable formats | Shared normalization of retained events, usage, todo-tool updates, and Claude/OpenAI/Pi/Google media blocks where supplied |

- Turns begin with saved human prompts. Native run IDs keep late results attached
  to their recorded turn. Active duration ends at the first gap longer than 30
  minutes; explicit tool end times can extend a recorded execution across that gap.
  Untimed or prompt-only turns have unknown duration, not zero.
- Usage records deduplicate native response identities. Cumulative session usage
  is kept separately and is not added as per-turn usage. Missing usage is counted.
- Inherited messages are excluded only when a recorded boundary identifies them.
  Fork inheritance without a boundary is unknown; similarity never establishes it.
- Tool requests and results pair by native call ID. Unknown status, timing,
  exit code, and child identity stay unknown. Plans use native lists or successful
  recognized todo-tool writes.
- File changes remain confirmed historical evidence. Diff totals are recorded
  summaries, not reconstructed Git diffs or before/after snapshots.
- Attachments retain metadata and available hashes. Saving inline bytes is opt-in
  with `ssg attachments --store on`; references are never fetched.

The schema and derivation rules are defined in
[history-derive.ts](../server/history-derive.ts) and
[session-rows.ts](../server/session-rows.ts). Existing libraries backfill from saved
messages; Refresh is needed to obtain newly supported native fields.

## Recorded commits

The index includes **created**, **amended**, and **cherry-picked** actions supported
by saved execution evidence. Chat claims, pushes, starting HEADs, and internal
checkpoints are not commit-creation evidence. No Git command, repository scan,
or network enrichment runs during import or reads.

Check each result's coverage: an indexed result is not a complete audit of all
commits, and zero recorded actions may mean missing evidence. Abbreviated SHAs
stay abbreviated. See [commit history](guide.md#recorded-commit-history) and the
[CLI workflow](cli.md#recorded-commits).

## Recorded usage and metadata

Playback and node sizing can use recorded totals from any source that supplies
them. A readable conversation does not guarantee token counts, costs, or timing.

- Missing values stay unknown; known zero stays zero.
- Cache/reasoning counters can overlap input/output. Use the normalized total
  rather than adding all buckets. Usage is not estimated from conversation text.
- Partial usage is labeled. A session total does not guarantee complete messages,
  a complete breakdown, or complete cost coverage.
- Costs are imported, not recalculated from pricing tables. Harness estimates
  are labeled; recorded cost is not a verified invoice amount.
- Forked, child, and linked-provider histories retain separate attribution.
  This is not an account-level billing ledger.
- Per-message metadata is included only when recorded and supported; the final
  session cwd/model does not establish earlier turns' values. Private metadata
  is not automatically included in anonymous sharing.

Exact normalization rules live in [server/usage.ts](../server/usage.ts) and
[usage fixtures](../tests/usage.test.ts).

## Overrides, bounds, and retention

Use **History location** in Settings or
`ssg sources setup <source-id> --path <history-root>`. `ssg sources --json`
describes the expected layout. See [custom paths](cli.md#custom-paths) for common
sources and [Claude discovery](guide.md#computer-wide-claude-history-discovery)
for its computer-wide default.

Additional sources accept
`SESSIONGRAPH_<SOURCE_ID_UPPERCASE_WITH_UNDERSCORES>_HISTORY_DIR`, such as
`SESSIONGRAPH_HERMES_HISTORY_DIR`. Native home-variable handling and default paths
are defined by the [adapters](../server/adapters/), not this document.

Imports are read-only. SQLite sources use private database/WAL snapshots; full
copies need enough temporary disk space. Resource guards and unsupported formats
can prevent imports, with warnings. Failed updates retain saved history.

Saved history is not truncated to search or preview limits. Keyword search indexes
all saved prompts, replies, and paths, with a 4,000-character limit per tool-text
fragment. Pending indexing and shortened previews are distinct from missing source content.
Differing payloads with the same native message ID can be retained as source
variants, not extra turns or ancestry.

Deselecting or losing a source does not delete saved sessions. New sources are
not selected automatically. See [explicit deletion](cli.md#delete-imported-history)
to remove an imported copy without changing native history.

## Format references

These upstream schemas inform adapters; they do not guarantee coverage:

- [OpenCode V1 SQLite schema](https://github.com/anomalyco/opencode/blob/v1.2.0/packages/opencode/src/session/session.sql.ts)
- [OpenCode V2 SQLite schema](https://github.com/anomalyco/opencode/blob/5410c21e3ea8a2e910157ba876ca1c41d3d798d9/packages/core/src/session/sql.ts)
- [Tokscale format parsers](https://github.com/junhoyeo/tokscale/tree/8d9b509c4d719f3385e3c2464b770dc5257cb354/crates/tokscale-core/src/sessions)
