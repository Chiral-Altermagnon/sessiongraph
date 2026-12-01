# SessionGraph

## Commands and runtime

- Use Node.js 22.15.0+ (the backend uses built-in SQLite and Zstandard decompression) and pnpm pinned by `package.json`. The separately deployed website targets Node.js 24. `pnpm-workspace.yaml` intentionally skips `sessiongraph-app-*` optional dependencies: these are release outputs, not source packages.
- Prefer `portless sessiongraph pnpm dev`; `pnpm dev` also works. Vite serves the local API in the same process; no separate backend command is needed.
- CI runs `pnpm typecheck && pnpm test && pnpm build`. Typecheck covers `src/`, `server/`, `tests/`, and `vite.config.ts`.
- Tests use `node:test` via tsx. One file: `pnpm exec tsx --test tests/import.test.ts`. One case: insert `--test-name-pattern='SQLite imports'` before the filename. Fixtures use temporary or in-memory stores; live harnesses are not required.
- `pnpm build && pnpm start` runs the built browser app with its local backend. Serving `dist/` statically cannot access session history.
- Both `pnpm desktop:dev` and `pnpm desktop:build` first build and run `scripts/prepare-desktop.mjs`, which copies web assets, backend, and the current Node executable into generated `src-tauri/resources/`. Desktop dev uses bundled assets, not Vite HMR. Rust is pinned in `rust-toolchain.toml`.

## Wiring

- Browser and desktop share the vanilla TypeScript/Three.js frontend in `src/main.ts` and API in `server/middleware.ts`. Tauri starts `server/standalone.ts` as a bundled Node child and opens its authenticated loopback URL; preserve backend lifecycle ownership and origin checks.
- Workspace source packages live in `packages/`: `@sessiongraph/core` holds the shared graph/renderer/types, and `sessiongraph-site` holds the website/API. Import shared code via `@sessiongraph/core/<module>`. The root package owns the local app and native release tooling. Keep cloud provisioning and account-specific infrastructure configuration outside this public repository.
- The headless CLI uses `server/library-service.ts`, the existing store/importer/adapters, and shared search modules. `server/cli-schema.ts` drives parsing, help, and `sessiongraph commands --json` for agent discovery. See `docs/cli.md`; after `pnpm build`, use `node bin/sessiongraph.mjs <command>`. Keep CLI documentation in the repo rather than adding it to the landing page or README yet.
- Add sources via `server/adapters/types.ts` and `server/adapters/index.ts`. `server/importer.ts` coordinates reads; `server/store.ts` owns SQLite migrations and snapshot replacement. Shared models live in `packages/core/src/types.ts` and `packages/core/src/timeline.ts`.
- Search runs in `src/search/worker.ts`; persisted checkpoints use SQLite through `src/search/sqlite-cache.ts`, not IndexedDB. Clearing the search index must preserve imported history.
- Storage resolution in `server/config.ts` honors `SESSIONGRAPH_DATA_DIR` and reuses legacy libraries in place. Preserve legacy environment aliases and database precedence. See `docs/guide.md` for source-specific coverage and storage details.

## History invariants

- Discovery and import must stay local and read-only: never run inference, resume sessions, or upload data. Launching a destination harness is a separate explicit user action.
- Semantic search (`server/semantic/`) is the only local inference: opt-in from Settings, run by the app backend's background indexer in a worker thread over saved prompts, never during discovery or import. Model files download from a pinned, hash-verified revision into the library directory, never into bundles. CLI/MCP/API only read vectors. Similarity is its own relationship: never infer ancestry from it or merge sessions by it.
- OpenCode imports use private read-only SQLite snapshots (including the WAL) of V1 and V2 history. Never open the live source database with SQLite or mutate it. Only explicit launch/connection actions use authenticated service discovery; keep source credentials in the backend.
- Imported history and search checkpoints belong in SessionGraph's own SQLite database outside the repository. Never put session data in Git, bundles, or npm artifacts. Keep temporary diagnostics and screenshots in ignored `tmp/`.
- Deduplicate by source/native session identity and native message IDs. Replace messages, events, coverage, and search invalidation atomically; retain saved history when sources disappear, are deselected, or fail to import.
- Import pagination and UI/search preview bounds must not truncate saved history. Prefer streaming or smaller pages over cumulative import quotas; disclose data the source or reader could not supply.
- Forks, child/subagent links, directory/worktree associations, and chronological proximity are distinct. Never infer ancestry from timestamps or merge sessions by similar text. Unknown metadata is not zero.
- Graph endpoints use the latest saved message time, falling back to session creation, not metadata `updated`. Preserve untimed events without inventing marker positions. `ImportedMessage.events: undefined` means legacy flattened history; `[]` means explicitly no source events.
- File details are lazy-loaded and bounded. Prefer authoritative snapshots; fallback edit evidence requires successful tool results, not requests or reads. Disclose partial history and absent snapshot coverage.

## Commits and releases

- Keep the main checkout on `main`. For other branches, use a worktree.
- Use Conventional Commits, such as `feat(updater): add signed desktop updates`.
- Every push to `main` triggers native builds, a GitHub release, and npm publication. CI derives versions from stable tags and stamps npm/Cargo/Tauri versions during builds; routine changes do not need a manual version bump. See `docs/releases.md` and `.github/workflows/release.yml` before changing release behavior.
