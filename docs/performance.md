# Performance checks

Use repeatable benchmarks with synthetic data rather than timing assertions in
unit tests. The runners define fixtures, measurements, and supported options;
[recorded results](../benchmarks/performance.json) include their measurement context.
Write new results and screenshots to ignored `tmp/performance/`.

## Local app

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install chromium

pnpm benchmark:rendering tmp/performance/rendering.json
pnpm benchmark:navigation tmp/performance/navigation.json
pnpm benchmark:publishing tmp/performance/publishing.json
pnpm benchmark:library tmp/performance/library.json

pnpm test:rendering
pnpm test:navigation
```

- [Rendering runner](../scripts/benchmark-rendering.mjs): list/search interaction
  and CPU scene preparation. CPU-only measurements are not GPU frame times.
- [Navigation runner](../scripts/benchmark-navigation.mjs): orbit, pan, and zoom
  with GPU submission. GPU timings and animation-frame cadence are separate measures,
  neither a physical-display FPS guarantee.
- [Publishing runner](../scripts/benchmark-publishing.ts): snapshot preparation
  against a synthetic SQLite library.
- [Library runner](../scripts/benchmark-library.ts): session storage (import writes,
  library loads, message/event reads, unchanged sync, SQL aggregates, purge previews)
  against a synthetic library. On v12 it also measures full-text queries, derived
  aggregates, saved-history backfill, row counts, and database size. Common measurements
  can run in a baseline checkout; `PERF_MIGRATE_FROM` upgrades a library that checkout wrote and
  `PERF_COMPARE` checks every migrated session against its `PERF_DUMP` output.

For the larger storage case:

```sh
PERF_SESSIONS=20000 PERF_LIBRARY=tmp/performance/library-20000.sqlite \
  pnpm benchmark:library tmp/performance/library-20000.json
```

The library runner's initial import measurement covers **storage writes**, not
source discovery, snapshot copying, or adapter decoding. `ssg sync --json` reports
those separately as per-source discovery/read/staging/commit timings; total elapsed
also includes orchestration and yielding to I/O. Read measurements are warm medians
of seven runs, with 100 message/event pages per sample. Search returns 20 hits;
the broad queries match every synthetic session, while `"session 1234"` is selective.

Schema migration and saved-history backfill are different operations: v11 converts
session/project metadata, while v12 adds tables and queues derivation of saved
messages. The runner measures backfill through the app's `HistoryIndexer`, including
per-session transactions and yielding between sessions. Pending sessions are selected
in bounded queues and rechecked under each transaction. The app yields between
sessions, but an individual session still runs synchronously on the backend; very
large sessions can delay requests. These fixtures have three short turns per session.

### Normalized-history measurements (2026-12-02)

On Apple M3 Pro / Node 24.22.1, with seven warm read/query samples:

| Measurement | 5,000 sessions | 20,000 sessions |
| --- | ---: | ---: |
| v10 import writes | 4.23 s | 23.29 s |
| v11 import writes | 3.61 s | 14.49 s |
| v12 import writes, including facts and full-text indexes | 7.30 s | 38.84 s |
| v12 full saved-history reindex | 6.54 s | 37.25 s |
| v12 library load | 22.57 ms | 93.59 ms |
| v12 message pages ×100 | 4.53 ms | 4.63 ms |
| v12 event pages ×100 | 8.37 ms | 9.48 ms |
| v12 broad two-word search | 124.16 ms | 729.55 ms |
| v12 broad quoted phrase | 83.44 ms | 391.73 ms |
| v12 selective quoted phrase | 3.85 ms | 20.77 ms |
| v12 allocated database size after reindex | 92.3 MB | 364.0 MB |

v12 pays additional write and storage costs for derived facts and complete
conversation-text indexing. It is not a general import-speed improvement over
v11. Broad queries remain substantially slower than selective ones. Reindex
measurements force a rebuild of an existing index in batches of 25; they are not
first-launch schema-migration timings. Baseline runs predate the derived tables.
See [recorded results](../benchmarks/performance.json) for all metrics and context.

To compare a Git revision, set `PERF_BASELINE=<revision>` for rendering/publishing,
or `PERF_SCENE=<revision>` for navigation. The runners load baseline source from
Git without replacing the checkout or saved history. Check the runner for which
files are substituted; these are not necessarily whole-revision builds.

Compare repeated runs on the same machine and fixture, without competing builds
or tests. Keep fixture creation, cold initialization, CPU preparation, GPU work,
and network latency distinct. Local synthetic results are not production guarantees.

## Public pages

For read-only measurements of deployed pages:

```sh
SITE_PATHS='/,/explore,/@username' PERF_RUNS=3 \
  node scripts/benchmark-public-site.mjs
```

Choose a real public profile in place of `username`. These are lab measurements,
not field Core Web Vitals.

For browser correctness and synthetic API measurements, first start the
[local test database](../packages/site/README.md#local-postgresql), then run:

```sh
TEST_DATABASE_URL=postgresql://sessiongraph@127.0.0.1:55439/sessiongraph_test \
  pnpm --filter sessiongraph-site test:browser
```

This rebuilds the dedicated test database. Set `PERF_BASELINE=<revision>` for an
API comparison; see the [browser runner](../packages/site/tests/browser.ts) for
fixture and baseline scope. Local results exclude WAN latency and deployed CDN
behavior. Verify cache hits, revocation, and cold starts separately after deployment.
