import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionGraphStore } from '../server/store';
import { blankMessage, blankSession } from '../server/adapters/common';
import { agentQueries } from '../server/agent-queries';

test('app purge API validates confirmation and scope, retains origin protections and does not add MCP writes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sessiongraph-purge-api-')), previous = process.env.SESSIONGRAPH_DATA_DIR;
  process.env.SESSIONGRAPH_DATA_DIR = directory;
  const { library, sessionGraphMiddleware } = await import('../server/middleware');
  const { store, importer } = library();
  for (const adapter of importer.adapters) adapter.detect = async () => { throw new Error('Must not discover source histories'); };
  const server = createServer((req, res) => { void sessionGraphMiddleware(req, res, () => { res.statusCode = 404; res.end(); }); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/sessiongraph/sources/purge`;
  const post = (body: unknown, headers = {}) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SessionGraph-Action': 'purge', ...headers }, body: JSON.stringify(body) });
  try {
    const candidate = { session: blankSession('codex', 'fixture'), revision: 'r1', locator: {} };
    store.upsert(candidate); store.replace(candidate, [{ ...blankMessage('prompt', 100, 'user'), fragments: [{ kind: 'You', text: 'Synthetic private request', time: 100 }] }], false);
    store.setting('selected', ['codex']);
    for (const value of [null, [], {}, { sources: [] }, { sources: ['codex'] }, { sources: ['unknown'], confirmed: true }, { source: 'codex', confirmed: true },
      { sources: 'codex', confirmed: true }, { sources: [1], confirmed: true }, { sources: ['codex'], confirmed: 'true' }, { sources: ['codex'], dryRun: 'true' },
      { sources: ['codex'], all: true, confirmed: true }, { all: 'true', confirmed: true }, { sources: ['codex'], dryRun: true, confirmed: true }]) {
      assert.equal((await post(value)).status, 400, JSON.stringify(value));
      assert.ok(store.getSession(candidate.session.id));
    }
    const get = await fetch(url); assert.equal(get.status, 405); assert.equal(get.headers.get('Allow'), 'POST');
    assert.equal((await post({ sources: ['codex'], confirmed: true }, { Origin: 'https://example.com' })).status, 403);
    assert.equal((await fetch(url, { method: 'POST', body: '{"sources":["codex"],"confirmed":true}' })).status, 403);
    const preview = await (await post({ sources: ['codex'], dryRun: true })).json();
    assert.equal(preview.dryRun, true); assert.equal(preview.deleted.sessions, 1); assert.deepEqual(store.selected(), ['codex']);
    importer.status.running = true;
    assert.equal((await post({ sources: ['codex'], confirmed: true })).status, 409);
    importer.status.running = false;
    const other = new SessionGraphStore(store.path);
    try {
      other.acquireImport();
      const busy = await post({ all: true, confirmed: true });
      assert.equal(busy.status, 409); assert.equal((await busy.json()).code, 'IMPORT_BUSY');
      other.releaseImport();
    } finally { other.close(); }
    const purged = await (await post({ sources: ['codex'], confirmed: true })).json();
    assert.equal(purged.dryRun, false); assert.equal(purged.deleted.sessions, 1); assert.deepEqual(purged.warnings, []);
    assert.deepEqual(store.selected(), []); assert.equal(store.getSession(candidate.session.id), undefined);
    assert.equal((await (await post({ all: true, confirmed: true })).json()).deleted.sessions, 0);
    assert.equal(agentQueries.some(query => /purge|delete|remove/.test(query.name)), false);
  } finally {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); store.close();
    if (previous === undefined) delete process.env.SESSIONGRAPH_DATA_DIR; else process.env.SESSIONGRAPH_DATA_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
