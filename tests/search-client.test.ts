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
    t.mock.timers.tick(180);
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

test('slow searches keep only the latest queued query instead of piling up aborted backend work', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = new SearchClient(), results: number[] = [];
  const pending: { query: string; signal: AbortSignal; resolve: (response: Response) => void }[] = [];
  t.mock.method(globalThis, 'fetch', (url: string, init?: RequestInit) => url.endsWith('/status')
    ? Promise.resolve(Response.json({ indexed: 1, total: 1, active: false }))
    : new Promise<Response>(resolve => pending.push({ query: JSON.parse(String(init!.body)).query, signal: init!.signal as AbortSignal, resolve })));
  client.onmessage = ({ data }) => { if (data.type === 'results') results.push(data.total); };
  const result = (total: number) => Response.json({ hits: [], total, elapsed: 1, status: { indexed: 1, total: 1 } });
  try {
    client.postMessage({ type: 'query', request: 1, text: '"old"', viewOnly: false, limit: 80 });
    t.mock.timers.tick(180);
    for (let i = 2; i <= 5; i++) {
      client.postMessage({ type: 'query', request: i, text: `"new ${i}"`, viewOnly: false, limit: 80 });
      t.mock.timers.tick(180);
    }
    assert.equal(pending.length, 1, 'only one search can reach the synchronous backend at a time');
    assert.equal(pending[0].signal.aborted, false, 'wait for real completion rather than assuming fetch abort cancelled SQLite');
    pending[0].resolve(result(1)); await setImmediate();
    assert.deepEqual(results, [], 'old results never replace the latest query');
    assert.equal(pending[1].query, '"new 5"');
    pending[1].resolve(result(5)); await setImmediate();
    assert.deepEqual(results, [5]);
    client.postMessage({ type: 'data', sessions: [], projects: [] });
    client.terminate();
    assert.equal(pending[2].signal.aborted, true);
    pending[2].resolve(result(3)); await setImmediate();
    assert.deepEqual(results, [5]);
  } finally { client.terminate(); }
});

test('typing is debounced, clearing is immediate, and unavailable semantics do not repeat keyword work', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = new SearchClient(), queries: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
    queries.push(JSON.parse(String(init!.body)).query);
    return Response.json({ hits: [], total: 0, elapsed: 1, semanticAvailable: false, status: { indexed: 1, total: 1 } });
  });
  try {
    for (const text of ['t', 'th', 'thi', 'this', 'this ', 'this i', 'this is']) {
      client.postMessage({ type: 'query', request: queries.length + 1, text, viewOnly: false, limit: 80 });
      t.mock.timers.tick(80);
    }
    assert.deepEqual(queries, []);
    t.mock.timers.tick(180); await setImmediate();
    assert.deepEqual(queries, ['this is']);
    t.mock.timers.tick(1_000); await setImmediate();
    assert.deepEqual(queries, ['this is'], 'semantic-off libraries only perform one keyword search');
    client.postMessage({ type: 'query', request: 9, text: 'pending', viewOnly: false, limit: 80 });
    client.postMessage({ type: 'query', request: 10, text: '', viewOnly: false, limit: 80 });
    await setImmediate();
    assert.deepEqual(queries, ['this is', '']);
    t.mock.timers.tick(1_000); await setImmediate();
    assert.deepEqual(queries, ['this is', ''], 'clearing cancels the pending typing timer');
  } finally { client.terminate(); }
});

test('keyword results arrive first and a stale hybrid response cannot displace newer input', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = new SearchClient(), results: number[] = [];
  const requests: { query: string; mode: string; resolve: (response: Response) => void }[] = [];
  const response = (total: number) => Response.json({ hits: [], total, elapsed: 1, semanticAvailable: true, status: { indexed: 1, total: 1 } });
  t.mock.method(globalThis, 'fetch', (_url: string, init?: RequestInit) => new Promise<Response>(resolve =>
    requests.push({ ...JSON.parse(String(init!.body)), resolve })));
  client.onmessage = ({ data }) => { if (data.type === 'results') results.push(data.total); };
  try {
    client.postMessage({ type: 'query', request: 1, text: 'old', viewOnly: false, limit: 80 });
    t.mock.timers.tick(180);
    requests[0].resolve(response(1)); await setImmediate();
    assert.deepEqual(results, [1]);
    t.mock.timers.tick(160);
    assert.equal(requests[1].mode, 'hybrid');
    client.postMessage({ type: 'query', request: 2, text: 'new', viewOnly: false, limit: 80 });
    t.mock.timers.tick(180);
    assert.equal(requests.length, 2);
    requests[1].resolve(response(2)); await setImmediate();
    assert.deepEqual(results, [1]);
    assert.equal(requests[2].query, 'new');
    requests[2].resolve(response(3)); await setImmediate();
    assert.deepEqual(results, [1, 3]);
    t.mock.timers.tick(160);
    requests[3].resolve(response(4)); await setImmediate();
    assert.deepEqual(results, [1, 3, 4]);
  } finally { client.terminate(); }
});

test('closing cancels queued searches and stale results, and reopening searches again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = new SearchClient(), results: number[] = [], requests: ((response: Response) => void)[] = [];
  t.mock.method(globalThis, 'fetch', (url: string) => url.endsWith('/status')
    ? Promise.resolve(Response.json({ indexed: 1, total: 1, active: false }))
    : new Promise<Response>(resolve => requests.push(resolve)));
  client.onmessage = ({ data }) => { if (data.type === 'results') results.push(data.total); };
  const result = () => Response.json({ hits: [], total: 1, elapsed: 1, status: { indexed: 1, total: 1 } });
  try {
    client.postMessage({ type: 'query', request: 1, text: '', viewOnly: false, limit: 80 });
    client.postMessage({ type: 'query', request: 2, text: 'pending', viewOnly: false, limit: 80 });
    client.postMessage({ type: 'warm', enabled: false });
    client.postMessage({ type: 'data', sessions: [], projects: [] });
    requests[0](result()); await setImmediate();
    t.mock.timers.tick(1_000); await setImmediate();
    assert.equal(requests.length, 1);
    assert.deepEqual(results, []);
    client.postMessage({ type: 'query', request: 3, text: '', viewOnly: false, limit: 80 });
    requests[1](result()); await setImmediate();
    assert.deepEqual(results, [1]);
  } finally { client.terminate(); }
});

test('coverage failures do not turn a successful search into an error', async (t) => {
  const client = new SearchClient(), results: SearchResponse[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/status')) throw new Error('status failed');
    return Response.json({ hits: [], total: 0, elapsed: 1, status: { indexed: 1, total: 1 } });
  });
  client.onmessage = ({ data }) => results.push(data);
  client.onerror = () => assert.fail('a coverage request must not fail the current query');
  try {
    client.postMessage({ type: 'query', request: 1, text: '', viewOnly: false, limit: 80 });
    client.postMessage({ type: 'warm', enabled: true });
    await setImmediate();
    assert.ok(results.some(result => result.type === 'status' && result.status.error === 'Search status unavailable.'));
    assert.ok(results.some(result => result.type === 'results' && !result.error));
  } finally { client.terminate(); }
});
