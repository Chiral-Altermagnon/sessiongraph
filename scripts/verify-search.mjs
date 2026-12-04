import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { EventEmitter, once } from 'node:events';
import { build } from 'esbuild';
import { chromium, webkit } from 'playwright';

// Exercise the real dialog and HTTP client with invented history and controlled
// response ordering. No library, importer, model or source connections are used.
const { outputFiles } = await build({
  stdin: { contents: `
    import { createSessionSearch } from './src/search/ui.ts';
    window.chosen = [];
    window.search = createSessionSearch(id => window.chosen.push(id));
    window.search.setData({
      sessions: ['Recent session', 'This is the matching session'].map((title, i) => ({
        id: String(i), title, source: 'codex', projectID: 'demo', directory: '/demo',
        created: 1, updated: 2, model: 'demo', provider: 'demo', agent: 'demo',
        tokens: null, cost: null, archived: false
      })),
      projects: [], loadedAt: 1, warnings: []
    });
    window.search.open();
  `, resolveDir: process.cwd() },
  bundle: true, write: false, format: 'esm',
});
const server = createServer((req, res) => {
  if (req.url === '/app.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(outputFiles[0].text); }
  else res.end('<!doctype html><style>#search-results {height:300px;overflow:auto}.search-results-inner{position:relative}.search-result{position:absolute;height:86px}</style><script type="module" src="/app.js"></script>');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
  const engine = process.env.SEARCH_BROWSER === 'webkit' ? webkit : chromium;
  browser = await engine.launch({ headless: true });
  const page = await browser.newPage();
  const errors = [], previews = [], routes = new EventEmitter();
  const nextSearch = () => once(routes, 'search', { signal: AbortSignal.timeout(10_000) }).then(([request]) => request);
  page.on('pageerror', error => errors.push(error.message));
  const status = { indexed: 2, total: 2, active: false };
  const hit = (id, source = 'Recent') => ({ id, score: 1, source, excerpt: '', terms: source === 'Recent' ? [] : ['this', 'is'] });
  const results = (hits, extra = {}) => ({ hits, total: hits.length, elapsed: 1, status, semanticAvailable: false, ...extra });
  const fulfill = (route, body, code = 200) => route.fulfill({ status: code, contentType: 'application/json', body: JSON.stringify(body) });
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/search/status')) return fulfill(route, status);
    if (path.endsWith('/semantic')) return fulfill(route, { enabled: false, state: 'off', indexed: 0, total: 2, topics: 0 });
    if (path.endsWith('/search')) {
      const body = route.request().postDataJSON();
      if (!body.query) return fulfill(route, results([hit('0'), hit('1')]));
      routes.emit('search', { route, body });
      return;
    }
    if (path.endsWith('/content')) { previews.push(route); routes.emit('preview'); return; }
    return fulfill(route, {});
  });
  const initialPreview = once(routes, 'preview', { signal: AbortSignal.timeout(10_000) });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.waitForFunction(() => document.querySelectorAll('[role="option"]').length === 2);
  await page.locator('#session-query').press('ArrowDown');
  await page.waitForFunction(() => document.querySelector('#search-preview h2')?.textContent === 'This is the matching session');
  await initialPreview;
  const firstRequest = nextSearch();
  await page.locator('#session-query').pressSequentially('this is', { delay: 40 });
  const pending = await page.evaluate(() => ({
    footer: document.querySelector('#search-result-status').textContent,
    rows: document.querySelectorAll('[role="option"]').length,
    preview: document.querySelector('#search-preview').textContent,
    busy: document.querySelector('#session-query').getAttribute('aria-busy'),
  }));
  assert.deepEqual(pending, { footer: 'Searching…', rows: 0, preview: '', busy: 'true' },
    'new input must replace recent results and the previous selection immediately');
  await page.locator('#session-query').press('Enter');
  assert.deepEqual(await page.evaluate(() => window.chosen), [], 'Enter cannot open an old result while searching');
  const first = await firstRequest;
  assert.equal(first.body.query, 'this is');
  // Return an old preview while the new query is waiting.
  for (const route of previews.splice(0)) await fulfill(route, { fragments: [{ kind: 'You', text: 'Old preview', time: 1 }], messages: 1, truncated: false, nextCursor: null });
  assert.equal(await page.locator('#search-preview').textContent(), '');
  await fulfill(first.route, results([hit('1', 'Title')]));
  await page.waitForFunction(() => document.querySelector('#session-query').getAttribute('aria-busy') === 'false');
  assert.equal(await page.locator('.search-result-title').textContent(), 'This is the matching session');
  assert.match(await page.locator('#search-result-status').textContent(), /^1 matches/);
  const absent = nextSearch();
  await page.locator('#session-query').fill('"absent"');
  const absentRequest = await absent;
  assert.equal(absentRequest.body.query, '"absent"');
  await fulfill(absentRequest.route, results([]));
  await page.waitForFunction(() => document.querySelector('.search-empty')?.textContent === 'No matching sessions');
  const failure = nextSearch();
  await page.locator('#session-query').fill('"failure"');
  const failureRequest = await failure;
  assert.equal(failureRequest.body.query, '"failure"');
  await fulfill(failureRequest.route, { error: 'Search failed' }, 500);
  await page.waitForFunction(() => document.querySelector('#search-result-status').textContent === 'Search failed');
  assert.equal(await page.locator('.search-empty').textContent(), 'Search failed');
  assert.equal(await page.locator('#session-query').getAttribute('aria-busy'), 'false');
  await page.locator('#session-query').fill('');
  await page.waitForFunction(() => document.querySelectorAll('[role="option"]').length === 2);
  await page.locator('#session-query').press('Enter');
  assert.deepEqual(await page.evaluate(() => window.chosen), ['0']);
  assert.deepEqual(errors, []);
  console.log(`Search dialog verified (${engine.name()}): pending state, stale previews, results, empty results, errors, clear and open.`);
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
