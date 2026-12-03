import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { SearchClient } from '../src/search/client';
import type { IndexStatus, SearchResponse } from '../src/search/types';

test('open search refreshes after backfill, data changes, scope changes and rebuilds without a polling loop', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = new SearchClient(), responses: SearchResponse[] = [], requests: { ids?: string[] }[] = [];
  const status: IndexStatus = { indexed: 0, total: 1, active: true };
  let visible = ['one', 'two'];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (!url.endsWith('/search')) return Response.json(status);
    const request = JSON.parse(String(init?.body)) as { ids?: string[] };
    requests.push(request);
    const ids = status.indexed ? visible.filter(id => !request.ids || request.ids.includes(id)) : [];
    return Response.json({ hits: ids.map(id => ({ id, source: 'Message', excerpt: 'needle', terms: ['needle'], score: 1 })),
      total: ids.length, elapsed: 1, status });
  });
  client.onmessage = ({ data }) => responses.push(data);
  const hits = () => responses.filter((r): r is Extract<SearchResponse, { type: 'results' }> => r.type === 'results').at(-1)!.hits.map(hit => hit.id);
  try {
    client.postMessage({ type: 'query', request: 1, text: '"needle"', viewOnly: true, limit: 80 });
    client.postMessage({ type: 'scope', ids: ['one'] });
    await setImmediate();
    assert.deepEqual(hits(), []);
    status.indexed = 1; status.active = false;
    t.mock.timers.tick(2_000);
    await setImmediate();
    assert.deepEqual(hits(), ['one']);
    const before = requests.length;
    client.postMessage({ type: 'warm', enabled: true });
    await setImmediate();
    assert.equal(requests.length, before, 'unchanged status does not repeat searches');
    client.postMessage({ type: 'scope', ids: ['two'] });
    await setImmediate();
    assert.deepEqual(hits(), ['two']);
    visible = [];
    client.postMessage({ type: 'data', sessions: [], projects: [] });
    await setImmediate();
    assert.deepEqual(hits(), []);
    visible = ['two'];
    client.postMessage({ type: 'clear-cache' });
    await setImmediate();
    assert.deepEqual(hits(), ['two'], 'rebuild refreshes even if status counts did not change');
  } finally { client.terminate(); }
});

test('refreshes discard stale responses and termination cancels pending search work', async (t) => {
  const client = new SearchClient(), results: number[] = [];
  const pending: { signal: AbortSignal; resolve: (response: Response) => void }[] = [];
  t.mock.method(globalThis, 'fetch', (url: string, init?: RequestInit) => url.endsWith('/status')
    ? Promise.resolve(Response.json({ indexed: 1, total: 1, active: false }))
    : new Promise<Response>(resolve => pending.push({ signal: init!.signal as AbortSignal, resolve })));
  client.onmessage = ({ data }) => { if (data.type === 'results') results.push(data.total); };
  const result = (total: number) => Response.json({ hits: [], total, elapsed: 1, status: { indexed: 1, total: 1 } });
  try {
    client.postMessage({ type: 'query', request: 1, text: '"old"', viewOnly: false, limit: 80 });
    client.postMessage({ type: 'query', request: 2, text: '"new"', viewOnly: false, limit: 80 });
    assert.equal(pending[0].signal.aborted, true);
    pending[1].resolve(result(2)); await setImmediate();
    pending[0].resolve(result(1)); await setImmediate();
    assert.deepEqual(results, [2]);
    client.postMessage({ type: 'data', sessions: [], projects: [] });
    client.terminate();
    assert.equal(pending[2].signal.aborted, true);
    pending[2].resolve(result(3)); await setImmediate();
    assert.deepEqual(results, [2]);
  } finally { client.terminate(); }
});
