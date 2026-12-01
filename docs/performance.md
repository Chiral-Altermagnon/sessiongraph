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
