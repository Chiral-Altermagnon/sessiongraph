# Extended import coverage

The comparison uses [Tokscale at `b265e83`](https://github.com/junhoyeo/tokscale/tree/b265e83), especially its scanner and session parsers. Tokscale is a format reference, not a runtime dependency. Its usage inventory includes providers, account aggregates, and opaque metadata; those are not equivalent to conversation history.

The source picker includes harnesses that can provide session identities and dates, including explicitly disclosed inferred placement dates. **Metadata only** imports a session without conversation messages. Usage-only inputs that cannot establish a session list and dates are excluded. Other sources import the recognized conversation/event formats below; this is not a guarantee of every historical version or complete pre-compaction context. The existing core sources are documented in the [guide](guide.md#source-coverage).

## Imported data by harness

This table describes **the current importer**, not every capability of the harness. ✅ = explicitly decoded in the supported format; ⚠️ = conditional, partial, or representation-dependent; ❌ = not extracted from the supported inputs. Even ✅ does not guarantee that every session recorded the field. Missing data stays unknown. “Files” means confirmed recorded changes, not reads, mentions, or proposed edits. “Links” means explicit session forks/children, not Git branches or chronological proximity.

| Harness | Messages | Tool calls/results | Changed files | Commit index | Workspace directory | Session links |
| --- | --- | --- | --- | --- | --- | --- |
| OpenCode V1 / V2 SQLite | ✅ | ✅ | ✅ snapshots / edits | ⚠️ confirmed executions | ✅; V2 move events | ✅ recorded parents; V2 explicit forks |
| Claude Code | ⚠️ SDK-visible chain | ✅ | ⚠️ successful edits | ⚠️ executions / native Git result | ✅ recorded cwd | ⚠️ children |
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

Session identity, title, source, recorded creation/update dates, and available model/provider metadata accompany imported sessions. Message timestamps, usage, reasoning, and attachments are independently conditional; a readable conversation does not imply complete timing or token/cost totals. Unsupported/binary blocks remain disclosed omissions. Recorded native usage is never estimated from text.

### Native Git data versus the commit index

| Harness | Native evidence available | Current treatment |
| --- | --- | --- |
| OpenCode V2 | ✅ shell input/result, optional exit/truncation metadata and explicit workdir; ✅ location-switch events | Preserve execution metadata and index conservative confirmed Git operations. Directory moves are retained as events and normalized location details. |
| Claude Code | ✅ Bash calls/results and envelope cwd; ⚠️ SDK declares `gitOperation.commit`; ⚠️ recorded `gitBranch` | Correlate calls/results across the full import. Enrich the SDK-visible UUID chain from raw envelopes; accept validated native commit results when present. Native Git persistence is contract/fixture-tested, not confirmed by the small audited live sample. Branch observations are not indexed. |
| Codex | ✅ tool calls/results; ⚠️ turn cwd; ⚠️ header `git.commit_hash`, branch and repository URL | Preserve execution cwd and parse recognized result envelopes. Starting HEAD is never creation evidence; header Git observations are not indexed. |
| T3 Code | ✅ V2 command input/output/status; ⚠️ exit code/native call ID/per-call cwd; ✅ thread branch/worktree and separate checkpoint records | Preserve execution metadata. Commands need explicit execution context or absolute `cd` / `git -C`; the thread's latest directory is not substituted. Branch/checkpoint data remains outside this lean index. |
| Hermes | ✅ native cwd; ⚠️ mutable `git_branch` / `git_repo_root` | Import cwd; branch/repository observations and commit extraction are not implemented. |
| Other harnesses | ⚠️ tool-result formats may contain more Git evidence | No validated commit extraction yet. A ❌ in the index column is an importer limitation, not proof that the harness lacks Git data. |

The index stores only **created**, **amended**, and **cherry-picked** actions with saved execution evidence. Pushes, `git log`, starting HEADs, chat claims, and internal harness checkpoints are excluded. A commit creator need not be the author of every included change. The parser accepts a deliberately small shell grammar: direct Git operations, optional `cd` / `git -C`, and `&&` chains of add/commit/push. Scripts, substitutions, heredocs, pipelines, redirects, ambiguous output, and missing/truncated evidence remain partial. Full SHAs stay full; abbreviated SHAs stay abbreviated. No Git command, repository scan, or network enrichment runs during import or reads.

`session.commits` reports `pending`, `indexed`, `partial`, or `unavailable`, extraction version, recorded count (nullable), and explanatory coverage. `indexed` means the supported extraction completed on the available records—not a complete audit of all real-world commits. Upgraded libraries start pending and refresh even when source revisions are unchanged. Failed refreshes retain the previous index. T3 and linked provider histories keep separate attribution; they are not summed or silently merged. See [commit history](guide.md#recorded-commit-history) for the UI/API and [CLI reference](cli.md).

## Recorded usage and metadata audit

Audit date: **2026-11-27**. This is a code/schema and synthetic-fixture audit, not a claim that every installed harness version has been tested against live history. References are the pinned [Tokscale format parsers](https://github.com/junhoyeo/tokscale/tree/8d9b509c4d719f3385e3c2464b770dc5257cb354/crates/tokscale-core/src/sessions), the [OpenCode V1 SQLite schema](https://github.com/anomalyco/opencode/blob/v1.2.0/packages/opencode/src/session/session.sql.ts), the [OpenCode V2 SQLite schema](https://github.com/anomalyco/opencode/blob/5410c21e3ea8a2e910157ba876ca1c41d3d798d9/packages/core/src/session/sql.ts), and its [OpenAPI schema](https://opencode.ai/docs/openapi.json).

### Usage now retained

Recorded totals are available to playback and node sizing for **every source**, not an OpenCode/Continue allowlist. Availability still depends on the actual input:

| Input family | Decoded usage | Important limits |
| --- | --- | --- |
| OpenCode V1 / V2 SQLite | V2 session totals and V1/V2 assistant input/output/cache/reasoning and native cost | Private read-only database and WAL snapshots. V1 step-finish counters are not added to assistant totals. Reasoning is not added twice. |
| Claude Code | Raw assistant-envelope usage, including retained records outside the SDK-visible chain | Native response IDs deduplicate repeated envelopes. Separately attributed subagents are excluded from the parent. No USD cost is calculated from pricing tables. |
| Codex | Latest recorded cumulative `total_token_usage`, plus response usage when present | Cumulative snapshots are not summed. Usage-only clocks do not extend conversation activity. Earlier totals are marked partial if the latest parsed snapshot has only a breakdown. |
| Gemini / Qwen | Recorded native totals, cached input, thoughts/reasoning and tool-token counters | Late Gemini patches are retained. Qwen zero-total placeholders remain unknown; provider-dependent overlaps are not guessed. |
| Pi and Pi-compatible sources | Assistant input/output/cache and native totals; saved cost with estimate provenance | Includes Prime, Oh My Pi, Senpi, Kimchi, Gajae, OpenClaw exports and Pi-format Proma. |
| Claude-envelope clients | Recognized structured assistant usage | Droid, Cherry Studio agent mode, Command Code, ZCode legacy, CodeBuddy, WorkBuddy, Qoder, Aside and legacy Proma; this does not add unsupported databases or log variants. |
| Cline extension / CLI-SDK | UI request billing rows or SDK message metrics | UI rows remain session aggregates, not extra turns. SDK gross input already includes caches. |
| Roo / Kilo extensions | UI request breakdowns and cost; explicit totals or unambiguous zero-cache totals | Historical nonzero-cache overlap is ambiguous. Such breakdowns are retained without inventing a total. |
| Continue | Session prompt/completion breakdown and recorded cost; recognized message usage | Session totals take precedence over message sums. |
| Copilot Chat | Saved request prompt/output counts and resolved model | Separate Copilot CLI billing/telemetry reconciliation is not implemented. |
| Amp / Jcode | Structured per-message usage | Amp credits are not USD; the usage ledger is not merged. Jcode journals replace repeated native message IDs with their corrected records. |
| Hermes | Per-model aggregates, falling back to session counters; native or estimated cost | Per-model and session totals are never added together. Available session cost can fill absent per-model cost. Per-model identity breakdowns are not exposed separately. |
| Goose / Vibe | Accumulated lifetime counters or saved session statistics | Goose current-context counters are a partial fallback, not extra lifetime usage. |
| Zed | Cumulative thread usage, with request-usage fallback | Remains session-level; message clocks are not manufactured. |
| Unsloth | Message `contextUsage` and response-specific model/provider | Content-free API usage and training metrics are excluded. |
| Kilo CLI / MiMo Code / MiMo desktop | Structured native message tokens and cost | Separate extension Kilo data is not combined. Part-only usage variants are not reconstructed. |
| Mux / Fx | Session usage sidecar or snapshot | Sidecar-only changes trigger refresh. Fx still has no conversation messages. |
| Cursor / T3 and other generic message readers | Recognized structured usage on imported message bodies, when present | Not a guarantee of native usage support. Cursor Composer's text projection and T3 provider bindings do not supply missing counters. Linked provider totals are not copied into T3. |

`Session.usage` retains a breakdown, source (`session`, `messages`, or `unavailable`), partial flag, and reported/missing-message counts. Session aggregates have no message attribution; their message counts are zero. API-facing saved messages retain their own usage and bounded metadata.

- Missing or invalid counters stay `null`; real zero stays zero. Totals must be nonnegative safe integers; overflow remains unknown.
- Cache and reasoning buckets may overlap input/output. Consumers must use `total`, not blindly add all fields. Native totals take precedence.
- Message-based totals with missing reports or partial history are labeled partial. A native session total can be available even when conversation history is incomplete. A complete total does not imply a complete breakdown or complete cost coverage.
- Usage deduplicates only within one session using recorded API/message identities, never equal text. Forked, child, and linked-provider histories retain separate attribution; this is not an account-level billing ledger.
- Costs are imported, not recomputed. Known harness estimates are labeled; “recorded cost” is not a verified invoice amount. Incomplete cost sums remain unknown unless a session cost is available.
- The importer metadata version forces a one-time re-read of unchanged selected sources on their next refresh. Usage, messages, events, coverage and search invalidation commit together. A failed refresh retains the previous saved snapshot.

### Other dropped data recovered in this change

- Bounded per-message model/provider/agent, stop/native-finish reason, recorded cwd, and explicit or recorded-clock duration/first-token timing where the adapter supplies them. Session-latest cwd/model is not backfilled into earlier messages.
- Gemini late token/model/thought/timestamp patches and tool-result status updates.
- OpenCode recorded directory changes in session details, in addition to their timeline events.
- OpenClaw SQLite non-message events, including retained compaction summaries and native event-parent links. Those links do not establish session ancestry.

These new private metadata fields are not added to anonymous graph or video payloads. They are deliberately allowlisted; importing a whole raw metadata envelope could copy credentials or large binary payloads.

### Remaining completeness gaps

The following are importer limitations or unresolved schema questions, **not** proof the harness lacks the data. They are not closed by adding usage:

| Priority / area | What is still missing | Safe follow-up |
| --- | --- | --- |
| High: conversation trees | Claude conversation text still follows the SDK-visible chain; alternate retained chains are not exposed. Compacted/deleted context cannot always be recovered. Pi retains its tree as events, not a branch-switching UI. | Preserve native message-parent edges and explicitly represent alternate chains; do not flatten them into invented sequential turns. |
| High: native tool variants | Cursor Composer imports text/thoughts, not full tool executions. ACP, Junie, Augment, Kiro and several IR/block variants retain only partial event content. | Add versioned fixtures for native calls, results, errors and cancellation; correlate by call IDs, not proximity. |
| High: attachments | Images, audio, documents, attachment references, MIME/size metadata and embedded resources lack a shared attachment model. Unsupported blocks may have only a placeholder. | Import bounded descriptors first; keep payloads lazy and local. Do not follow remote URLs, fetch linked files, or include them in sharing by default. |
| High: file evidence | Most extra harnesses have no confirmed-change extraction. Even supported sources usually keep paths/step counts, not full diffs, rename/delete semantics, line statistics, or before/after content. | Decode authoritative snapshots or successful native results, preserving origin and partial coverage. Never turn reads or proposed edits into changes. |
| High: usage side channels | Amp ledger-only calls; Kimi wire usage; Copilot CLI telemetry/billing; billing-only DeepSeek/OpenCodeReview records and other captured ledgers remain unnormalized. | Establish native request/session keys and overlap rules first. Keep credits, context-size estimates, and USD separate; do not synthesize messages or apportion totals over turns. |
| Medium: execution context | Permissions, sandbox/approval mode, context windows, model settings, per-turn environment, tool timing and retries are not normalized consistently. | Add explicit bounded fields with recorded provenance. Do not import credentials, environment dumps, or assume the final cwd applies throughout. |
| Medium: outcomes and workflow | Native interruption/error/completion events often survive only as timeline events. Session outcome, plans/todos, approvals and checkpoints lack a common model across adapters. | Normalize only explicit native state and keep checkpoint state distinct from user-created Git commits. |
| Medium: Git observations | Branch/repository/start-HEAD observations and richer Git metadata remain outside the conservative commit index. Most harnesses have no validated commit extractor. | Retain observations separately from commit-creation evidence; extend confirmed execution fixtures. |
| Medium: alternate stores | OpenClaw `session_transcript_archives` (deleted/reset sessions); BB thread events; OpenCode `claude-agent` turns that also exist as Claude Code transcripts (an explicit `native.sessionID` link, not yet represented); Kimi Work desktop; WorkBuddy SQLite; CodeBuddy extension logs; ZCode v2 usage DB; legacy Kiro IDE snapshots; Proma index/journal reconciliation; opaque Antigravity protobuf conversation bodies remain unsupported. | Add read-only, bounded native adapters with explicit representation precedence, rather than silently mixing stale exports. |
| Ongoing: schema drift and bounds | Historical producer versions, unknown blocks, missing timestamps, encrypted reasoning and records above import limits can remain incomplete. | Keep omissions visible, add real redacted regression fixtures, and bump the import metadata version whenever normalized extraction changes. |

Coverage is tested in `tests/usage.test.ts` alongside the per-adapter, import-retention, timeline, and privacy suites. No live user library is refreshed by those fixtures.

## Local conversation formats

Paths below use `~` for the user's home. XDG data/config locations respect their environment overrides. Application-data paths use Application Support on macOS, APPDATA on Windows, and XDG config on Linux unless noted.

| Source ID / display name | Default local input | Coverage |
| --- | --- | --- |
| `prime-agent` / Prime Agent | `~/.prime/agent/{sessions,session-artifacts}/` | Pi-format session/message entries; explicit native IDs; child artifact history without guessed ancestry. |
| `omp` / Oh My Pi | `~/.omp/agent/sessions/` | Pi-format entries, reasoning, tools, compaction and branch events. |
| `senpi` / Senpi / OmO Native | `~/.senpi/agent/sessions/`, `~/.omo/agent/sessions/`, `~/.omo/agent/projects/*/senpi-task/children/`, `~/.omo/memory/agents/*/runtime/transcripts/` | Pi-format entries, including OmO home-agent task children and memory-agent runs. Project-local task children need an explicit history directory override. |
| `kimchi` / Kimchi | `~/.config/kimchi/harness/sessions/` | Pi-format entries. |
| `gajae` / Gajae-Code | `~/.gjc/agent/sessions/`, XDG `gjc/sessions/` | Pi-format entries. |
| `openclaw` / OpenClaw | `~/.openclaw/agents/*/{sessions/,agent/openclaw-agent.sqlite}`; `.clawdbot`, `.moltbot`, `.moldbot` equivalents | SQLite transcript events take precedence over overlapping JSONL/zstd exports. Non-message events and summaries are retained. Rollover and event-parent links do not imply ancestry. |
| `hermes` / Hermes Agent | `~/.hermes/state.db`, `profiles/*/state.db` | Native messages and retained summaries. Structured content uses Hermes's explicit NUL + `json:` marker; ordinary JSON-looking text stays text. Only `source=subagent` establishes a child link; `_branched_from` establishes a fork. Compression/reset parents are not ancestry. |
| `amp` / Amp | XDG `amp/threads/`, Tokscale `amp-cache/threads/` | Local/exported thread messages. No sync is invoked. Usage-ledger times are not assigned to prompts. |
| `droid` / Factory Droid | `~/.factory/sessions/` | Saved conversation envelopes; excludes usage apportionment. |
| `codebuff`, `freebuff` / Codebuff, Freebuff | XDG config `manicode`, `manicode-dev`, `manicode-staging` chat messages | A positive `free` root-agent segment (`base2-free`, `base3-free-*`, `base3-fast-free-*`) assigns Freebuff; shared storage is not imported into both sources. No text-based token estimates. |
| `kimi` / Kimi CLI / Code | `~/.kimi/sessions/`, `~/.kimi-code/sessions/` | `context.jsonl` and optional wire-log session date. Untimed context stays untimed; pre-compaction and wire-only content may be absent. Desktop Kimi Work discovery is not implemented. |
| `grok` / Grok Build | `~/.grok/sessions/**/updates.jsonl` | ACP text chunks and basic events. Adjacent chunks are grouped; complete turn/tool reconstruction is unavailable. |
| `jcode` / Jcode | `~/.jcode/sessions/session_*.json` with `.journal.jsonl` | Snapshots plus append-message journals, deduplicated by message ID. |
| `cherry-studio` / Cherry Studio | Application `CherryStudio/{Data/Agents/.claude,.claude}/projects/` | Agent/Claude-mode transcripts only. Built-in chat `ai_usage_record` ledgers lack conversation text. |
| `command-code` / Command Code | `~/.commandcode/projects/` | Claude-style conversation envelopes. In Claude-style project trees, `<session>/subagents/agent-<id>.jsonl` becomes a child session linked to its recorded parent; sub-agent `journal.jsonl` and `*.checkpoints.jsonl` logs are not transcripts. |
| `zcode` / ZCode | `~/.zcode/projects/` | Legacy transcript envelopes; v2 usage database is not a conversation import. |
| `codebuddy` / CodeBuddy | `~/.codebuddy/projects/` | Transcript envelopes; extension log variants are not yet decoded. |
| `qoder` / Qoder, Qoder CN | `$QODER_CONFIG_DIR` or `~/.qoder`, and `$QODERCN_CONFIG_DIR` or `~/.qoder-cn`, then `projects/` | Claude-style transcript envelopes. Managed models may scrub usage; no text-based token estimates are made. |
| `workbuddy` / WorkBuddy | `~/.workbuddy-ai/projects/`, `~/.workbuddy/projects/` | Transcript envelopes; SQLite fallback is not yet decoded. |
| `proma` / Proma | `~/.proma/{agent-sessions,sdk-config/sessions,sdk-config/projects}/` and `.proma-dev` equivalents | Native Pi and legacy Claude envelopes. Matching native session IDs deduplicate copies. UI-journal/native-index reconciliation is not implemented. |
| `deepseek-harness` / DeepSeek Harness | `~/.dsh/sessions/**/session[.vN].jsonl[.zstd]` | Final saved message records. Streaming attempts and billing-only records are not turns. |
| `aside` / Aside | `~/.aside/u/*/sessions/*/messages.jsonl` | Conversation envelopes, identity scoped by account and native session. |
| `vibe` / Mistral Vibe | `~/.vibe/logs/session/*/{meta.json,messages.jsonl}` and legacy JSON | Saved context and metadata; no spreading cumulative token totals over turns. |
| `goose` / Goose | XDG/application `goose/sessions/sessions.db`, legacy `Block/goose` equivalents | Saved conversation rows. Unsupported content variants remain partial. |
| `zed` / Zed Agent | XDG `zed/threads/threads.db`; macOS Application `Zed/threads/threads.db`; Windows LOCALAPPDATA equivalent | JSON/zstd native thread blobs and externally tagged messages. Message times are unavailable. Imported threads are excluded; external ACP stores are separate. |
| `devin` / Devin CLI | XDG `devin/cli/sessions.db` | Native message nodes including retained in-session branches; node-parent edges are not session ancestry. |
| `devin-desktop` / Devin Desktop | Application `Devin/User/acp-events/` | Saved ACP notifications. Titles never merge desktop and CLI sessions. |
| `crush` / Crush | XDG `crush/projects.json` → registered project `crush.db` | Saved message parts and recorded session cost; unreliable token totals stay unknown. No recursive project scan. |
| `octofriend` / Octofriend | `~/.local/share/octofriend/sqlite.db` | Native trees, nodes and `octo-llm-ir/v1` messages. Nested subagent trajectories and unfamiliar IR variants are partial. |
| `kilo-cli` / Kilo CLI | XDG `kilo/kilo.db` | Native session/message/part tables, separate from extension Kilo Code. |
| `mimo-code`, `mimo-desktop` / MiMo Code, Xiaomi MiMo AI | XDG `mimocode/mimocode.db` | Native session/message/part tables. `session.version` starting `desktop-` selects desktop; shared records count once. |
| `unsloth` / Unsloth Studio | `~/.unsloth/studio/studio.db` | Chat threads and content, including explicit thread forks. Content-free API usage and training metrics are excluded. |
| `kiro` / Kiro | `~/.kiro/sessions/`; application/XDG `kiro-cli/data.sqlite3` | CLI header/JSONL, IDE `sess_*/session.json` plus messages, and `conversations_v2` tagged turns. Legacy IDE execution/chat snapshots are not yet decoded. |
| `mux` / Mux | `~/.mux/sessions/*/{chat-archive.jsonl,chat.jsonl,session-usage.json}` | Durable archive followed by active chat, deduplicated by message ID, plus session usage. In-flight partials and workspace ancestry are unavailable. |
| `minimax-code` / MiniMax Code | `$MINIMAX_DATA_DIR` or `$MAVIS_DATA_DIR` or `~/.minimax`, then `v2/sessions/YYYY/MM/DD/*-session_*/{messages.jsonl,manifest.json}` | Native runtime transcripts with user, assistant, tool-result, and usage records, identified by the manifest `sessionId` (falling back to the folder's base64url ID). Turns that compaction moved into `snapshots/` are shown only as their compaction summary. Profile stores (`.minimax-*`, legacy `.mavis`, `.mavis-*`) are read once each. History that compaction moved into `snapshots/g<generation>--*.jsonl` is restored oldest generation first, counting each message ID once; snapshots beyond a 24 MB budget remain summarized and the session is marked partial. Titles, non-default workspaces, and explicit sub-agent parents come from a private snapshot of `v2/sqlite/runtime-state.sqlite`. No harness command is executed. |

## Partial event and metadata formats

| Source | Input | Coverage |
| --- | --- | --- |
| `muse` / Muse Code | XDG `muse/sessions/**/session.jsonl` | Recorded runtime events and recognized message envelopes; microsecond clocks normalized. Unknown bodies remain partial. |
| `junie` / Junie | `~/.junie/sessions/*/events.jsonl` | Basic agent events; state snapshots and unknown bodies omitted. Events are not counted as user prompts. |
| `augment` / Augment Code | `~/.augment/sessions/*.json` | Exchange completion records and available response text; typed response nodes and absent prompts are not reconstructed. |
| `opencodereview` / OpenCodeReview | `~/.opencodereview/sessions/**/*.jsonl` | Saved review response events; usage-only payloads do not establish prompts. |
| `fx` / Fx | `~/.fx/sessions/*/{usage-v2.json,session.json}` | **Metadata only.** Native session identity/date/workspace; usage snapshots contain no conversation. |
| `antigravity-cli`, `antigravity-extension` | `~/.gemini/{antigravity-cli,antigravity}/conversations/*.db` | **Metadata only.** Bounded protobuf trajectory creation/workspace metadata. Conversation protobufs remain opaque; unknown timestamps are not guessed. |

**Excluded usage-only inputs:** Reasonix statistics, Trae and Warp/Oz usage caches, LM Studio server logs, and Hindsight memory-operation usage cannot establish supported session lists with dates. They are not offered as import sources. The schema v6 upgrade removes their obsolete selections, custom paths, status records, and active source filters; saved sessions and other source settings are retained. Fx and Antigravity remain available because their supported metadata formats provide session identities and dates.

**Excluded third-party caches:** Sources must be a harness's own persisted session store. Tokscale's Antigravity usage cache and MiniMax Code headless captures are copies made by another tool, so they are not offered as import sources. The schema v9 upgrade removes their selections, custom paths, status records, and active source filters; previously saved `antigravity` sessions are retained and can be purged explicitly. `minimax-code` returned as a source for MiniMax Code's own runtime store; a native transcript replaces a previously saved headless capture with the same session ID.

**Provider attribution:** Sakana Fugu rollouts remain Codex sessions. Synthetic remains the provider of its originating harness; Octofriend has its own source. They do not create duplicate source identities.

## Overrides, bounds, and retention

Every additional source accepts `SESSIONGRAPH_<SOURCE_ID_UPPERCASE_WITH_UNDERSCORES>_HISTORY_DIR`. For example, `SESSIONGRAPH_HERMES_HISTORY_DIR` points to a directory containing `state.db`; `SESSIONGRAPH_MUX_HISTORY_DIR` contains session directories with `chat.jsonl`. Directory layout matchers still apply. Core-source overrides remain documented in the guide.

Defaults also honor the implemented native home variables: `HERMES_HOME`, `OPENCLAW_STATE_DIR`, `FACTORY_HOME`, `KIMI_HOME`, `KIMI_CODE_HOME`, `GROK_HOME`, `JCODE_HOME`, `DSH_HOME`, `VIBE_HOME`, `MUX_ROOT`, `UNSLOTH_STUDIO_HOME`, `GOOSE_PATH_ROOT`, `CRUSH_GLOBAL_DATA`, `CODEBUFF_DATA_DIR`, `FREEBUFF_DATA_DIR`, Pi-family home/session overrides, `GEMINI_CLI_HOME`, `TOKSCALE_CONFIG_DIR`, and `TOKSCALE_HEADLESS_DIR`. Nothing reads or executes source configuration or credentials.

File imports have a 512 MB combined expanded-snapshot safety guard and a 64 MB source-record guard, without a message-count quota. Generic SQLite readers query private DB/WAL copies with no fixed database size cap, and check available disk space before making a full copy. Discovery iterates SQLite metadata without a whole-library byte quota. Individual parsed histories still have 64 MB field and 512 MB snapshot safeguards shared by nested queries and expanded blobs. Oversized or unsupported sessions retain previously saved history. Database revisions include WAL changes; source changes during copying abort the snapshot. At most two private copies are retained and cleaned on eviction/exit. Failed authoritative database representations block fallback to stale exports.

OpenCode and T3 Code have no fixed database/WAL size or session/thread-count limit. They prefer copy-on-write clones (native APFS clones on macOS); where unavailable, a full temporary copy requires enough free space and runs asynchronously. History pages stay on the verified discovery snapshot while the live server continues writing. T3 items have a 64 MB per-record safety guard and byte-targeted 8 MB pages; PR links remain limited to 100 per thread, and attachments/checkpoint file snapshots are not copied. OpenCode guards individual JSON records at 64 MB and source pages at 512 MB.

The shared importer stages pages on disk without cumulative message, character, page, event-count, or timeline-byte quotas. Supported text, reasoning, and tool inputs/results are saved without search/preview clipping or the old 200-block limit. UI event reads return bounded previews and separately disclose preview truncation; the saved payload remains intact. Search sampling remains bounded independently. Existing imports are re-read once on source refresh after the import-version upgrade. This removes retention quotas, not format-coverage gaps: Claude's SDK-visible chain, unsupported native variants, missing/deleted content, filtered credentials, binary attachments, and encrypted reasoning remain subject to the coverage described above.

When a source retains differing payloads under the same native message ID (observed in Cursor and Hermes), the canonical message remains deduplicated and the additional payloads are saved in `message_variants`. Variant identity uses the native message ID plus a content hash; variants are not extra timeline turns and do not establish ancestry. They commit, roll back, and purge with their owning saved message.

Missing message timestamps remain unknown. Native dates place database sessions; undated database histories are skipped with a warning. File histories can fall back to file dates and disclose this. Unsupported message blocks, binary attachments, missing tools, and absent snapshots remain partial. Token counts are never estimated from text; usage aggregates are not converted into conversations. No new harness is enabled automatically, and continuing a session remains an explicit user action through supported launch destinations.

Fixture tests cover duplicate representations, compressed archives, SQLite snapshot consistency, partial events, and saved-history retention.
