# SessionGraph

## Development

- Node.js 22.15.0+ and the pnpm version in `package.json`; the website uses Node.js 24.
- Dev: `portless sessiongraph pnpm dev` (or `pnpm dev`). Vite includes the API; no separate backend.
- Validate: `pnpm typecheck && pnpm test && pnpm build`.
- Single test file: `pnpm exec tsx --test tests/import.test.ts`. Tests use temporary/in-memory stores, not live harnesses.
- Built app: `pnpm build && pnpm start`. Static `dist/` serving cannot access history.
- Desktop: `pnpm desktop:dev` / `pnpm desktop:build`. Both prepare bundled assets; desktop dev has no Vite HMR.

## Architecture

- Browser and desktop share `src/` and `server/`. Import shared code via `@sessiongraph/core/<module>`; the website lives in `packages/site/`.
- Reuse the existing library service, store, importer, and adapters for CLI/MCP/API work. `server/cli-schema.ts` defines CLI parsing and help; see `docs/cli.md`.
- Preserve Tauri's backend lifecycle, authenticated loopback access, origin checks, and backend-only source credentials.
- Preserve storage precedence and legacy aliases in `server/config.ts`. See `docs/guide.md` for storage and source coverage.

## Data safety and semantics

- Discovery/import is local and read-only: no inference, session resumption, or uploads. Harness launch/connection requires explicit user action.
- OpenCode imports must read private SQLite snapshots including the WAL, never open or mutate live source databases.
- Detect session changes with source-maintained markers or indexed columns, never full scans of payload tables. Walk only directories a source layout can contain.
- Semantic inference is opt-in, backend-worker-only, over saved prompts—not during import. Download pinned, hash-verified models into the library, not bundles; CLI/MCP/API only read vectors.
- Keep history and search checkpoints in SessionGraph's SQLite outside the repo. Never ship session data; put diagnostics/screenshots in ignored `tmp/`. Keep account-specific infrastructure out of this public repo.
- Deduplicate by native source/session/message IDs. Replace messages, events, coverage, and search invalidation atomically. Bump `HISTORY_REVISION_VERSION` (`server/store.ts`) when events or commits derived from saved messages change; identical history is not rewritten. Source failures, deselection, or disappearance must not erase saved history; clearing search must not erase it either.
- Pagination and preview limits must not truncate saved history. Disclose missing or partial coverage.
- Keep forks, subagents, worktrees, proximity, and similarity distinct. Never infer ancestry from time or text, or merge by similarity. Unknown metadata is not zero.
- Graph endpoints use latest saved message time, then session creation—not metadata `updated`. Do not invent times for untimed events. `ImportedMessage.events: undefined` is legacy flattened history; `[]` explicitly means no events.
- File details must be lazy and bounded. Prefer snapshots; fallback edit evidence requires successful tool results, not requests or reads.

## UI copy

- Say what things are and do. No negative framing or defensive disclaimers that answer a worry the reader never had ("Not a recorded connection", "never alters your history", "nothing is uploaded"); state the positive fact ("Based on saved prompts", "Saved on this computer") or cut the sentence.
- Negatives are fine for factual states: errors, missing values ("Not recorded"), and required coverage disclosures ("Partial history").

## Documentation

- Code, schemas, and tests are the primary source of truth. Keep docs focused on current user workflows, setup, safety, and non-obvious constraints; link to code or generated help instead of duplicating implementation details.
- Do not preserve conversation details, temporary approval notes, superseded decisions, implementation diaries, or speculative backlogs in docs. Use Git history and issues for those; keep release notes explicitly versioned.

## Git and releases

- Keep the main checkout on `main`; use worktrees for other branches. Use Conventional Commits.
- Every push to `main` publishes native builds, a GitHub release, and npm packages. No routine version bumps: CI derives versions from tags. Read `docs/releases.md` and `.github/workflows/release.yml` before changing releases.
