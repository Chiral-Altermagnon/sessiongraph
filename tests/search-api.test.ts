import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { blankMessage, blankSession } from '../server/adapters/common';

test('app search validates requests, honors view scope and rebuilds saved history through HTTP', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ssg-search-api-')), previous = process.env.SESSIONGRAPH_DATA_DIR;
  process.env.SESSIONGRAPH_DATA_DIR = dir;
  const { library, sessionGraphMiddleware } = await import('../server/middleware');
  const { store, history, semantic } = library();
  const server = createServer((req, res) => { void sessionGraphMiddleware(req, res, () => { res.statusCode = 404; res.end(); }); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/sessiongraph/search`;
  const post = (path: string, body: unknown, headers = {}) => fetch(base + path, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-SessionGraph-Action': 'search', ...headers }, body: JSON.stringify(body) });
  try {
    for (const name of ['one', 'two']) {
      const candidate = { session: { ...blankSession('codex', name), title: name, created: 100, updated: 200 }, revision: 'r1', locator: {} };
      store.upsert(candidate);
      store.replace(candidate, [{ ...blankMessage('prompt', 100, 'user'), fragments: [{ kind: 'You', text: `Moonstone ${name}`, time: 100 }] }], false);
    }
    assert.equal((await fetch(base, { method: 'POST', body: '{}' })).status, 403);
    assert.equal((await post('', { query: 'moonstone' }, { Origin: 'https://example.org' })).status, 403);
    for (const value of [null, {}, { query: 'x', ids: [2] }, { query: 'x', limit: 251 }, { query: 'x', mode: 'invalid' }])
      assert.equal((await post('', value)).status, 400);
    const result = await (await post('', { query: 'moonstone', ids: ['codex:two'], mode: 'keyword' })).json();
    assert.deepEqual(result.hits.map((hit: { id: string }) => hit.id), ['codex:two']);
    assert.equal(result.total, 1); assert.equal(result.mode, 'keyword');
    assert.equal(result.semanticAvailable, false);
    assert.equal((await (await post('', { query: '', ids: [] })).json()).total, 0);
    assert.equal((await post('/rebuild', {})).status, 202);
    await history.idle();
    const status = await (await fetch(base + '/status')).json();
    assert.equal(status.indexed, 2); assert.equal(status.total, 2);
    assert.equal((await (await post('', { query: '"moonstone one"' })).json()).total, 1);
    assert.equal(store.messages('codex:one').messages.length, 1);
  } finally {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    history.close(); await history.idle(); semantic.close(); store.close();
    if (previous === undefined) delete process.env.SESSIONGRAPH_DATA_DIR; else process.env.SESSIONGRAPH_DATA_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
