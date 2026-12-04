import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';
import { handle } from '../server/handler';
import { digest, randomToken, unseal } from '../server/security';
import { DEFAULT_PUBLISHING, publishableGraph } from '@sessiongraph/core/public-graph';
import { blankSession } from '../../../server/adapters/common';
import { gzipSync } from 'node:zlib';
import { backfillPublicationPreviews } from '../server/publication-preview';

test('public API authentication, ownership, publication and organization lifecycle', { skip: !process.env.TEST_DATABASE_URL }, async t => {
  const connectionString = process.env.TEST_DATABASE_URL!;
  const url = new URL(connectionString);
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname) && url.pathname === '/sessiongraph_test', 'Tests require a dedicated local sessiongraph_test database.');
  const pool = new pg.Pool({ connectionString });
  await pool.query('DROP SCHEMA IF EXISTS sessiongraph CASCADE');
  for (const table of ['Account', 'LoginSession', 'DeviceGrant', 'Publication', 'RateLimit', 'Organization', 'Membership', 'Invitation']) await pool.query(`DROP TABLE IF EXISTS public."${table}"`);
  const migrations = await readdir(new URL('../prisma/migrations/', import.meta.url), { withFileTypes: true });
  for (const migration of migrations.filter(entry => entry.isDirectory()).map(entry => entry.name).sort()) {
    const sql = await readFile(new URL(`../prisma/migrations/${migration}/migration.sql`, import.meta.url), 'utf8');
    await pool.query(sql.replaceAll('INDEX ASYNC', 'INDEX'));
  }
  const queries: string[] = [];
  const db = new PrismaClient({ adapter: new PrismaPg(pool, { schema: 'sessiongraph' }), log: [{ level: 'query', emit: 'event' }] });
  db.$on('query', event => queries.push(event.query));
  process.env.AUTH_SECRET = 'test-only-secret-with-at-least-32-characters';
  process.env.GITHUB_CLIENT_ID = 'test-client'; process.env.GITHUB_CLIENT_SECRET = 'test-secret';
  const originalFetch = globalThis.fetch;
  const tokens: Record<string, string> = {};
  const graph = publishableGraph([{ ...blankSession('opencode', 'private-id'), model: 'gpt-6-astra', created: 1700000000000, tokens: 123 }], DEFAULT_PUBLISHING);
  const request = (path: string, method = 'GET', body?: unknown, actor?: string, extra: Record<string, string> = {}) => handle(new Request(`https://sessiongraph.ai/api/${path}`, {
    method, headers: { 'Content-Type': 'application/json', 'x-sessiongraph-action': '1', 'x-real-ip': 'test', ...(actor ? { Authorization: `Bearer ${tokens[actor]}` } : {}), ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), db);
  async function seed(name: string, id: string, kind = 'desktop') {
    tokens[name] = randomToken();
    await db.account.create({ data: { id, username: name } });
    await db.loginSession.create({ data: { hash: digest(tokens[name]), accountId: id, kind, expiresAt: new Date(Date.now() + 86400_000) } });
  }
  try {
    await seed('alice', '101'); await seed('bob', '102'); await seed('eve', '103'); await seed('browser', '104', 'web');
    await t.test('anonymous writes, wrong credential types, expired sessions, CSRF and unknown payloads are rejected', async () => {
      assert.equal((await request('publication', 'PUT', { confirmed: true, graph })).status, 401);
      assert.equal((await request('publication', 'PUT', { confirmed: true, graph }, 'browser')).status, 401);
      assert.equal((await request('publication', 'PUT', { confirmed: true, graph }, undefined, { Cookie: `__Host-sessiongraph=${tokens.browser}`, Origin: 'https://evil.example' })).status, 403);
      assert.equal((await request('publication', 'PUT', { confirmed: false, graph }, 'alice')).status, 400);
      const bad = structuredClone(graph) as any; bad.sessions[0].title = 'private';
      assert.equal((await request('publication', 'PUT', { confirmed: true, graph: bad }, 'alice')).status, 400);
      assert.equal(await db.publication.count(), 0);
      await db.loginSession.update({ where: { hash: digest(tokens.eve) }, data: { expiresAt: new Date(0) } });
      assert.equal((await request('account', 'GET', undefined, 'eve')).status, 401);
      await db.loginSession.update({ where: { hash: digest(tokens.eve) }, data: { expiresAt: new Date(Date.now() + 86400_000) } });
    });
    await t.test('publishing replaces only the authenticated account; disabled fields disappear and unpublish removes the public API', async () => {
      assert.equal((await request('publication', 'PUT', { confirmed: true, graph }, 'alice')).status, 200);
      const saved = await db.publication.findUniqueOrThrow({ where: { accountId: '101' } });
      const preview = await db.publicationPreview.findUniqueOrThrow({ where: { accountId: '101' } });
      assert.equal(preview.updatedAt.getTime(), saved.updatedAt.getTime());
      assert.equal(preview.sessionCount, graph.sessions.length);
      assert.match(preview.thumbnail, /^<svg/);
      const publicResponse = await request('profiles/ALICE'); assert.equal(publicResponse.status, 200); assert.equal(publicResponse.headers.get('cache-control'), 'public, max-age=0, must-revalidate');
      assert.equal(publicResponse.headers.get('vercel-cdn-cache-control'), 'public, max-age=300');
      assert.equal(publicResponse.headers.get('vercel-cache-tag'), 'public-profile:alice');
      assert.equal(publicResponse.headers.get('set-cookie'), null);
      const etag = publicResponse.headers.get('etag')!;
      assert.equal((await request('profiles/alice', 'GET', undefined, undefined, { 'If-None-Match': etag })).status, 304);
      assert.deepEqual((await publicResponse.json()).graph, graph);
      assert.equal((await request('publication', 'DELETE', undefined, 'bob')).status, 200);
      assert.equal((await request('profiles/alice')).status, 200);
      const hidden = publishableGraph([blankSession('opencode', 'private')], { ...DEFAULT_PUBLISHING, tokens: false, timestamps: false, model: false });
      assert.equal((await request('publication', 'PUT', { confirmed: true, graph: hidden }, 'alice')).status, 200);
      assert.equal((await request('profiles/alice', 'GET', undefined, undefined, { 'If-None-Match': etag })).status, 200);
      const updated = (await (await request('profiles/alice')).json()).graph;
      assert.equal('tokens' in updated.sessions[0], false); assert.equal('timestamps' in updated.sessions[0], false); assert.equal('messageTimes' in updated.sessions[0], false);
      await request('publication', 'DELETE', undefined, 'alice'); assert.equal((await request('profiles/alice')).status, 404);
      assert.equal((await request('profiles/alice', 'GET', undefined, undefined, { 'If-None-Match': etag })).status, 404);
      assert.equal(await db.publicationPreview.count(), 0);
    });
    await t.test('gallery pagination and thumbnails expose only current public snapshots and honor disabled fields', async () => {
      assert.deepEqual(await (await request('graphs')).json(), { graphs: [], nextPage: null, showControls: false });
      const partial = publishableGraph([{ ...blankSession('opencode', 'secret-a'), tokens: 123 }, { ...blankSession('codex', 'secret-b'), tokens: null }], DEFAULT_PUBLISHING);
      const hidden = publishableGraph([blankSession('opencode', 'private')], { tokens: false, timestamps: false, messageCounts: false, messageTimestamps: false, model: false, harness: false, similarity: false });
      await request('publication', 'PUT', { confirmed: true, graph: partial }, 'alice');
      await request('publication', 'PUT', { confirmed: true, graph: hidden }, 'bob');
      for (let i = 0; i < 11; i++) {
        await db.account.create({ data: { id: `gallery-${i}`, username: `gallery-${i}` } });
        await db.publication.create({ data: { accountId: `gallery-${i}`, graph: gzipSync(JSON.stringify(graph)) } });
      }
      const beforeBackfill = await db.publication.findMany({ orderBy: { accountId: 'asc' }, select: { accountId: true, updatedAt: true } });
      await backfillPublicationPreviews(db);
      assert.deepEqual(await db.publication.findMany({ orderBy: { accountId: 'asc' }, select: { accountId: true, updatedAt: true } }), beforeBackfill);
      assert.equal(await db.publicationPreview.count(), 13);
      assert.equal(await backfillPublicationPreviews(db), 0, 'backfill is idempotent');
      queries.length = 0;
      const first = await request('graphs'); assert.equal(first.headers.get('vercel-cache-tag'), 'public-gallery');
      const a = await first.json(), b = await (await request(`graphs?page=${a.nextPage}`)).json();
      assert.equal(a.graphs.length, 12); assert.equal(a.nextPage, 1); assert.equal(b.graphs.length, 1); assert.equal(b.nextPage, null);
      assert.equal(a.showControls, false); assert.equal(b.showControls, false);
      const rows = [...a.graphs, ...b.graphs]; assert.equal(new Set(rows.map(r => r.username)).size, 13);
      for (const row of rows) {
        assert.deepEqual(Object.keys(row).sort(), ['revision', 'sessionCount', 'thumbnail', 'tokenCount', 'tokensPartial', 'updatedAt', 'username']);
        assert.match(row.thumbnail, /^data:image\/svg\+xml;base64,/);
      }
      assert.equal(rows.find(r => r.username === 'alice').tokenCount, 123); assert.equal(rows.find(r => r.username === 'alice').tokensPartial, true);
      assert.equal(rows.find(r => r.username === 'bob').tokenCount, null);
      assert.doesNotMatch(JSON.stringify(rows), /secret-a|secret-b|private|accountId|graph"|hash/);
      const image = await request('profiles/alice/thumbnail.svg'); assert.equal(image.status, 200); assert.equal(image.headers.get('vercel-cache-tag'), 'public-profile:alice');
      assert.equal(image.headers.get('content-type'), 'image/svg+xml');
      const svg = await image.text(); assert.match(svg, /^<svg/);
      assert.equal(Buffer.from(rows.find(r => r.username === 'alice').thumbnail.split(',')[1], 'base64').toString(), svg);
      assert.equal(queries.some(sql => /\."graph"/.test(sql)), false, 'gallery and thumbnail reads never fetch compressed graphs');
      const search = await (await request('graphs?q=%40ALIce')).json();
      assert.deepEqual(search.graphs.map((r: any) => r.username), ['alice']);
      assert.deepEqual((await (await request('graphs?q=lice')).json()).graphs.map((r: any) => r.username), ['alice']);
      assert.equal((await (await request('graphs?q=missing')).json()).graphs.length, 0);
      const bySessions = await (await request('graphs?sort=sessions')).json();
      assert.equal(bySessions.graphs[0].username, 'alice');
      const byTokens = await (await request('graphs?sort=tokens')).json();
      assert.deepEqual(a, byTokens, 'token count is the default order');
      const lastTokens = await (await request(`graphs?sort=tokens&page=${byTokens.nextPage}`)).json();
      assert.equal(lastTokens.graphs.at(-1).username, 'bob', 'unknown token totals sort after known totals');
      const secondTokens = await (await request('graphs?sort=tokens')).json();
      assert.deepEqual(byTokens, secondTokens, 'ties are deterministic');
      const sparseSearch = await (await request('graphs?q=bob&sort=sessions')).json();
      assert.equal(sparseSearch.graphs[0].username, 'bob', 'search runs before pagination');
      for (const page of ['-1', 'abc', '1.5', '999999']) assert.equal((await request(`graphs?page=${page}`)).status, 400);
      for (const query of ['q=%25', 'q=a_b', `q=${'a'.repeat(40)}`, 'sort=arbitrary']) assert.equal((await request(`graphs?${query}`)).status, 400);
      await request('publication', 'DELETE', undefined, 'alice');
      assert.equal((await request('profiles/alice/thumbnail.svg')).status, 404);
      assert.equal((await (await request('graphs')).json()).graphs.some((r: any) => r.username === 'alice'), false);
      for (let i = 11; i < 19; i++) {
        await db.account.create({ data: { id: `gallery-${i}`, username: `gallery-${i}` } });
        await db.publication.create({ data: { accountId: `gallery-${i}`, graph: gzipSync(JSON.stringify(graph)) } });
        if (i >= 17) assert.equal((await (await request('graphs?q=bob')).json()).showControls, i === 18, 'the threshold uses all public graphs, not search matches');
      }
      await db.publication.deleteMany(); await db.publicationPreview.deleteMany(); await db.account.deleteMany({ where: { id: { startsWith: 'gallery-' } } });
    });
    await t.test('missing, stale, or unavailable previews never hide published graphs or serve stale statistics', async () => {
      await db.rateLimit.deleteMany();
      await request('publication', 'PUT', { confirmed: true, graph }, 'alice');
      await request('publication', 'PUT', { confirmed: true, graph }, 'bob');
      await db.publicationPreview.delete({ where: { accountId: '101' } });
      await db.publicationPreview.update({ where: { accountId: '102' }, data: { updatedAt: new Date(0), tokenCount: 999_999n } });
      for (const sort of ['updated', 'sessions', 'tokens']) {
        const response = await request(`graphs?sort=${sort}`);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('vercel-cdn-cache-control'), 'no-store');
        const data = await response.json();
        assert.equal(data.graphs.length, 2);
        assert.equal(data.previewsPending, true);
        for (const row of data.graphs) {
          assert.equal(row.sessionCount, null); assert.equal(row.tokenCount, null); assert.equal(row.revision, null);
          assert.equal(row.thumbnail, undefined);
        }
      }
      const thumbnail = await request('profiles/alice/thumbnail.svg');
      assert.equal(thumbnail.status, 200);
      assert.equal(thumbnail.headers.get('vercel-cdn-cache-control'), 'no-store');
      assert.match(await thumbnail.text(), /Open graph to explore/);
      assert.deepEqual((await (await request('profiles/alice')).json()).graph, graph);

      // Simulate an old schema during rollout. The primary data remains readable.
      await pool.query('ALTER TABLE sessiongraph."PublicationPreview" RENAME TO "UnavailablePreview"');
      try {
        const response = await request('graphs?q=ali&sort=tokens');
        assert.equal(response.status, 200);
        const data = await response.json();
        assert.deepEqual(data.graphs.map((row: any) => row.username), ['alice']);
        assert.equal(data.graphs[0].sessionCount, null);
        assert.equal(data.graphs[0].thumbnail, undefined);
        assert.equal((await request('profiles/alice/thumbnail.svg')).status, 200);
        assert.equal((await request('profiles/missing/thumbnail.svg')).status, 404);
        assert.deepEqual((await (await request('profiles/alice')).json()).graph, graph);
        const before = await db.publication.findUniqueOrThrow({ where: { accountId: '101' } });
        assert.equal((await request('publication', 'PUT', { confirmed: true, graph }, 'alice')).status, 503);
        const after = await db.publication.findUniqueOrThrow({ where: { accountId: '101' } });
        assert.equal(after.updatedAt.getTime(), before.updatedAt.getTime(), 'a failed preview write rolls back the upload');
        assert.deepEqual(after.graph, before.graph);
      } finally { await pool.query('ALTER TABLE sessiongraph."UnavailablePreview" RENAME TO "PublicationPreview"'); }
      assert.equal(await backfillPublicationPreviews(db), 2);
      assert.equal((await request('graphs')).headers.get('vercel-cdn-cache-control'), 'public, max-age=300');
      await request('publication', 'DELETE', undefined, 'alice');
      await request('publication', 'DELETE', undefined, 'bob');
      assert.equal((await request('profiles/alice/thumbnail.svg')).status, 404);
      assert.equal(await db.publicationPreview.count(), 0);
    });
    await t.test('desktop exchange requires browser approval, consumes grants once and persists only token hashes', async () => {
      const verifier = randomToken(), challenge = digest(verifier);
      assert.equal((await request('auth/device', 'POST', { verifier })).status, 202);
      assert.equal((await request('auth/device/approve', 'POST', { challenge }, 'alice')).status, 403);
      assert.equal((await request('auth/device/approve', 'POST', { challenge }, undefined, { Cookie: `__Host-sessiongraph=${tokens.browser}`, Origin: 'https://sessiongraph.ai' })).status, 200);
      const exchanges = await Promise.all([request('auth/device', 'POST', { verifier }), request('auth/device', 'POST', { verifier })]);
      assert.deepEqual(exchanges.map(r => r.status).sort(), [200, 202]);
      const credentials = await exchanges.find(r => r.status === 200)!.json();
      assert.equal(credentials.username, 'browser'); assert.match(credentials.token, /^[\w-]{43}$/);
      const stored = await db.loginSession.findUnique({ where: { hash: digest(credentials.token) } });
      assert.equal(stored?.kind, 'desktop'); assert.equal(await db.deviceGrant.count(), 0);
      assert.equal((await request('auth/device', 'POST', { verifier })).status, 202);
    });
    await t.test('organizations isolate tenants and enforce owner/admin/member roles and invitation identity', async () => {
      const created = await request('organizations', 'POST', { name: 'Test organization', slug: 'test-org' }, 'alice'); assert.equal(created.status, 201);
      const org = await created.json();
      assert.equal((await request(`organizations/${org.id}`, 'GET', undefined, 'bob')).status, 403);
      globalThis.fetch = async input => { assert.equal(String(input), 'https://api.github.com/users/bob'); return Response.json({ id: 102, login: 'bob' }); };
      assert.equal((await request(`organizations/${org.id}/invitations`, 'POST', { username: 'bob', role: 'member' }, 'alice')).status, 201);
      globalThis.fetch = originalFetch;
      const invitations = (await (await request('organizations', 'GET', undefined, 'bob')).json()).invitations;
      assert.equal(invitations.length, 1);
      assert.equal((await request(`invitations/${invitations[0].id}`, 'POST', {}, 'eve')).status, 404);
      assert.equal((await request(`invitations/${invitations[0].id}`, 'POST', {}, 'bob')).status, 200);
      assert.equal((await request(`organizations/${org.id}`, 'GET', undefined, 'bob')).status, 200);
      assert.equal((await request(`organizations/${org.id}/members/102`, 'PATCH', { role: 'admin' }, 'bob')).status, 403);
      assert.equal((await request(`organizations/${org.id}/members/102`, 'PATCH', { role: 'admin' }, 'alice')).status, 200);
      assert.equal((await request(`organizations/${org.id}/members/101`, 'DELETE', undefined, 'bob')).status, 403);
      assert.equal((await request(`organizations/${org.id}`, 'DELETE', undefined, 'bob')).status, 403);
      assert.equal((await request(`organizations/${org.id}/members/101`, 'DELETE', undefined, 'alice')).status, 403);
      assert.equal((await request(`organizations/${org.id}`, 'DELETE', undefined, 'alice')).status, 200);
      assert.equal(await db.membership.count(), 0); assert.equal(await db.invitation.count(), 0);
    });
    await t.test('OAuth binds state/PKCE to the browser and reassigns reused usernames without exposing the previous graph', async () => {
      await seed('reused-name', '200');
      await request('publication', 'PUT', { confirmed: true, graph }, 'reused-name');
      const start = await request('auth/github'); assert.equal(start.status, 303);
      const location = new URL(start.headers.get('location')!);
      assert.equal(location.searchParams.get('scope'), ''); assert.equal(location.searchParams.get('code_challenge_method'), 'S256');
      const cookie = start.headers.getSetCookie()[0].split(';')[0];
      const state = unseal(cookie.slice(cookie.indexOf('=') + 1)) as any;
      assert.equal(location.searchParams.get('state'), state.state);
      const bad = await request('auth/callback?state=bad&code=fake', 'GET', undefined, undefined, { Cookie: cookie });
      assert.match(bad.headers.get('location')!, /error=login/);
      globalThis.fetch = async (input, init) => {
        if (String(input).includes('access_token')) { assert.equal(new URLSearchParams(String(init?.body)).get('code_verifier'), state.verifier); return Response.json({ access_token: 'discarded-provider-token' }); }
        assert.equal(String(input), 'https://api.github.com/user'); return Response.json({ id: 201, login: 'reused-name' });
      };
      const callback = await request(`auth/callback?state=${state.state}&code=fake`, 'GET', undefined, undefined, { Cookie: cookie });
      globalThis.fetch = originalFetch;
      assert.equal(callback.status, 303);
      const sessionCookie = callback.headers.getSetCookie().find(c => c.startsWith('__Host-sessiongraph='))!;
      assert.ok(sessionCookie.includes('HttpOnly') && sessionCookie.includes('Secure') && sessionCookie.includes('SameSite=Lax'));
      assert.equal((await db.account.findUnique({ where: { id: '200' } }))?.username, null);
      assert.equal((await request('profiles/reused-name')).status, 404);
      assert.equal(await db.publication.count(), 0);
      assert.equal(await db.publicationPreview.count(), 0);
    });
    await t.test('logout revokes server credentials immediately', async () => {
      assert.equal((await request('auth/logout', 'POST', {}, 'alice')).status, 200);
      assert.equal((await request('account', 'GET', undefined, 'alice')).status, 401);
    });
  } finally {
    globalThis.fetch = originalFetch;
    await db.$disconnect(); await pool.query('DROP SCHEMA IF EXISTS sessiongraph CASCADE'); await pool.end();
  }
});
