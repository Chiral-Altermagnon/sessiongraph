import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { renderExplorePage } from '../server/explore-page';
import { galleryCard, type GalleryEntry } from '../gallery';
import { publicResponse, purgePublicCache } from '../server/public-cache';
import { GALLERY_THUMBNAIL_BYTES, galleryQuery, readGallery } from '../server/publications';
import { handle } from '../server/handler';
import { errorResponse } from '../server/error-page';
import { HttpError } from '../server/security';
import type { DB } from '../server/db';

const entry: GalleryEntry = { username: 'sample', sessionCount: 25, tokenCount: 36_000_000_000, tokensPartial: false, updatedAt: '2026-11-27T12:00:00.000Z', revision: 'example-revision' };
test('Explore HTML includes usable cards, forms and paging before JavaScript runs', async () => {
  const source = await readFile(new URL('../explore.html', import.meta.url), 'utf8');
  const html = renderExplorePage(source, { graphs: [entry], nextPage: 1, showControls: true }, { q: 'sample', sort: 'tokens', page: 0 });
  assert.match(html, /id="graph-gallery"[^>]*aria-busy="false"><a class="graph-card"/);
  assert.match(html, /id="gallery-loading" hidden/);
  assert.match(html, /id="gallery-search" value="sample"/);
  assert.match(html, /value="tokens" selected/);
  assert.match(html, /href="\/explore\?q=sample&amp;page=1"/);
  assert.match(html, /id="gallery-controls" class=/);
  assert.match(html, /36B tokens/);
  assert.match(html, /fetchpriority="high"/);
  assert.match(html, /id="gallery-data"/);
  assert.match(galleryCard(entry, 4), /loading="lazy"/);
});

test('gallery cards show an overlay caption without an updated date or separate body', () => {
  const html = galleryCard(entry, 0);
  assert.match(html, /<header class="graph-card-caption"><h2>@sample/);
  assert.match(html, /25 sessions/);
  assert.match(html, /36B tokens/);
  assert.doesNotMatch(html, /graph-card-body|graph-card-date|Updated|<time|2026-11-27/);
});

test('gallery images arrive in the HTML once, isolated from the document, with metadata-only hydration', async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>"</script><script>alert(1)</script></text></svg>';
  const thumbnail = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
  const source = await readFile(new URL('../explore.html', import.meta.url), 'utf8');
  const html = renderExplorePage(source, { graphs: [{ ...entry, thumbnail }], nextPage: null, showControls: false }, { q: '', sort: 'tokens', page: 0 });
  assert.ok(html.includes(`<img src="${thumbnail}"`));
  assert.equal(html.split(thumbnail).length - 1, 1, 'image bytes are not duplicated in bootstrap data');
  assert.doesNotMatch(html, /<script>alert|\/api\/profiles\/sample\/thumbnail/);
  const bootstrap = JSON.parse(html.match(/<script type="application\/json" id="gallery-data">(.*?)<\/script>/s)![1]);
  assert.deepEqual(bootstrap.result.graphs, [entry]);
  assert.match(galleryCard({ ...entry, thumbnail: 'javascript:alert(1)' }, 0), /src="\/api\/profiles\/sample\/thumbnail\.svg/);
});

test('embedded previews respect a per-page byte budget, pagination and current publication revisions', async () => {
  const row = { ...entry, updatedAt: new Date(entry.updatedAt), tokenCount: 1n };
  const large = ' '.repeat(GALLERY_THUMBNAIL_BYTES);
  const rows = [
    { ...row, username: 'large', thumbnail: large },
    { ...row, username: 'overflow', thumbnail: '<svg/>' },
    ...Array.from({ length: 10 }, (_, i) => ({ ...row, username: `missing-${i}`, thumbnail: null })),
    { ...row, username: 'next-page', thumbnail: large },
  ];
  const db = { $queryRaw: async (query: { sql: string }) => query.sql.includes('SELECT EXISTS') ? [{ showControls: true }] : rows } as unknown as DB;
  const result = await readGallery(db, { q: '', sort: 'tokens', page: 0 });
  assert.equal(result.graphs.length, 12);
  assert.equal(result.nextPage, 1);
  assert.equal(Buffer.from(result.graphs[0].thumbnail!.split(',')[1], 'base64').byteLength, GALLERY_THUMBNAIL_BYTES);
  assert.ok(result.graphs.slice(1).every(graph => graph.thumbnail === undefined));
  assert.match(galleryCard(result.graphs[1], 1), /src="\/api\/profiles\/overflow\/thumbnail\.svg/);
  const oversized = { ...row, thumbnail: large + 'x' };
  const stale = { ...row, revision: null, thumbnail: '<svg/>' };
  const small = { ...row, thumbnail: '<svg/>' };
  const changed = { $queryRaw: async (query: { sql: string }) => query.sql.includes('SELECT EXISTS') ? [{ showControls: false }] : [oversized, stale, small] } as unknown as DB;
  const current = await readGallery(changed, { q: '', sort: 'tokens', page: 0 });
  assert.equal(current.graphs[0].thumbnail, undefined);
  assert.equal(current.graphs[1].thumbnail, undefined);
  assert.equal(current.previewsPending, true);
  assert.equal(Buffer.from(current.graphs[2].thumbnail!.split(',')[1], 'base64').toString(), '<svg/>');
});

test('small galleries hide search and sort, even when there is a second page', async () => {
  const source = await readFile(new URL('../explore.html', import.meta.url), 'utf8');
  const html = renderExplorePage(source, { graphs: [entry], nextPage: 1, showControls: false }, galleryQuery(new URL('https://example.com/explore')));
  assert.match(html, /id="gallery-controls" hidden/);
  assert.match(html, /value="tokens" selected/);
  assert.match(html, /href="\/explore\?page=1"/);
});

test('server-rendered content and bootstrap data cannot break out of HTML', async () => {
  const source = await readFile(new URL('../explore.html', import.meta.url), 'utf8');
  const hostile = { ...entry, username: '</script><img src=x onerror=alert(1)>' };
  const html = renderExplorePage(source, { graphs: [hostile], nextPage: null, showControls: true }, { q: '"><script>oops</script>', sort: 'updated', page: 0 });
  assert.doesNotMatch(html, /<img src=x|<script>oops|<\/script><img/);
  assert.match(html, /\\u003c\/script>/);
});

test('gallery inputs canonicalize usernames and reject invalid query shapes', () => {
  assert.deepEqual(galleryQuery(new URL('https://example.com/explore?q=%20%40Alice%20&sort=tokens&page=1')), { q: 'alice', sort: 'tokens', page: 1 });
  for (const query of ['q=%25', 'q=someone@example.com', 'page=-1', 'sort=garbage']) assert.throws(() => galleryQuery(new URL(`https://example.com/?${query}`)));
});

test('page failures return branded, uncached HTML even when the database is unavailable', async () => {
  const unavailable = { rateLimit: { upsert: async () => { throw new Error('private database credentials'); } } } as unknown as DB;
  const response = await handle(new Request('https://sessiongraph.ai/explore?q=alice'), unavailable);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
  for (const name of ['cache-control', 'cdn-cache-control', 'vercel-cdn-cache-control']) assert.equal(response.headers.get(name), 'no-store');
  const html = await response.text();
  assert.match(html, /SessionGraph/);
  assert.match(html, /Back in a moment/);
  assert.match(html, /href="\/explore\?q=alice"/);
  assert.match(html, /href="\/error.css"/);
  assert.doesNotMatch(html, /private database|<script|{"error"/);
  const api = await handle(new Request('https://sessiongraph.ai/api/graphs', { headers: { Accept: 'text/html' } }), unavailable);
  assert.equal(api.status, 503);
  assert.match(api.headers.get('content-type')!, /application\/json/);
  assert.deepEqual(await api.json(), { error: 'The service is temporarily unavailable. Please try again.' });
});

test('page input errors and throttling preserve status and offer safe recovery links', async () => {
  const db = { rateLimit: { upsert: async () => ({ count: 1 }) } } as unknown as DB;
  const invalid = await handle(new Request('https://sessiongraph.ai/explore?q=%3Cscript%3E'), db);
  assert.equal(invalid.status, 400);
  assert.match(await invalid.text(), /href="\/explore"/);
  const throttled = await handle(new Request('https://sessiongraph.ai/explore'), { rateLimit: { upsert: async () => ({ count: 121 }) } } as unknown as DB);
  assert.equal(throttled.status, 429);
  assert.equal(throttled.headers.get('retry-after'), '60');
  assert.match(await throttled.text(), /One moment/);
  const unsafe = errorResponse(new Request('https://sessiongraph.ai//evil.example/'), new Error());
  assert.doesNotMatch(await unsafe.text(), /href="\/\//);
  const missing = errorResponse(new Request('https://sessiongraph.ai/missing'), new HttpError(404, 'private'));
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /Page not found/);
  assert.equal(await errorResponse(new Request('https://sessiongraph.ai/explore', { method: 'HEAD' }), new Error()).text(), '');
});

test('missing preview data renders a usable card without fake counts or a broken image', () => {
  const html = galleryCard({ ...entry, sessionCount: null, tokenCount: null, revision: null }, 0);
  assert.match(html, /href="\/@sample"/);
  assert.match(html, /Open graph to explore/);
  assert.doesNotMatch(html, /<img|0 sessions|tokens|fallback" hidden/);
});

test('revocable responses revalidate at the browser and support conditional GET', async () => {
  const request = new Request('https://example.com/api/graphs');
  const response = publicResponse(request, '{"graphs":[]}', 'application/json', ['public-gallery']);
  assert.equal(response.headers.get('cdn-cache-control'), 'no-store');
  assert.equal(response.headers.get('cache-control'), 'public, max-age=0, must-revalidate');
  assert.doesNotMatch(response.headers.get('vercel-cdn-cache-control')!, /stale/);
  const conditional = new Request(request, { headers: { 'If-None-Match': `"other", W/${response.headers.get('etag')}` } });
  const unchanged = publicResponse(conditional, '{"graphs":[]}', 'application/json', ['public-gallery']);
  assert.equal(unchanged.status, 304); assert.equal(await unchanged.text(), '');
  assert.equal(publicResponse(conditional, '{"graphs":[1]}', 'application/json', ['public-gallery']).status, 200);
});

test('public mutations await foreground CDN eviction of the gallery and affected usernames', async () => {
  const previous = process.env.VERCEL;
  process.env.VERCEL = '1';
  try {
    const calls: unknown[][] = [];
    await purgePublicCache(['Old-Name', 'new-name', 'new-name'], async (...args: any[]) => { calls.push(args); });
    assert.deepEqual(calls, [[['public-gallery', 'public-profile:old-name', 'public-profile:new-name'], { revalidationDeadlineSeconds: 0 }]]);
    await assert.rejects(purgePublicCache(['sample'], async () => { throw new Error('purge unavailable'); }), /purge unavailable/);
  } finally {
    if (previous === undefined) delete process.env.VERCEL; else process.env.VERCEL = previous;
  }
});
