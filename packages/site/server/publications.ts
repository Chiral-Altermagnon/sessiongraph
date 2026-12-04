import { Prisma } from '../generated/prisma/client';
import type { DB } from './db';
import { DEFAULT_GALLERY_SORT, type GalleryEntry, type GalleryQuery, type GalleryResult } from '../gallery';
import { HttpError, validUsername } from './security';
import { decodePublication } from './publication-preview';
import { galleryTag, profileTag, publicResponse } from './public-cache';
import { explorePage } from './explore-page';

// Include ready-to-paint images within one bounded gallery response. Larger
// pages keep using the individual thumbnail route after this byte budget.
export const GALLERY_THUMBNAIL_BYTES = 512 * 1024;

export function galleryQuery(url: URL): GalleryQuery {
  const raw = url.searchParams.get('page') ?? '0';
  const q = (url.searchParams.get('q') || '').trim().replace(/^@/, '').toLowerCase();
  const sort = url.searchParams.get('sort') || DEFAULT_GALLERY_SORT;
  if (!/^\d{1,5}$/.test(raw)) throw new HttpError(400, 'Invalid page.');
  if (!/^[a-z\d-]{0,39}$/.test(q)) throw new HttpError(400, 'Search for a GitHub username.');
  if (sort !== 'updated' && sort !== 'tokens' && sort !== 'sessions') throw new HttpError(400, 'Invalid sort order.');
  return { q, sort, page: Number(raw) };
}

export async function readGallery(db: DB, query: GalleryQuery): Promise<GalleryResult> {
  const size = 12;
  const [rows, [catalog]] = await Promise.all([
    readGalleryRows(db, query, size),
    // Only ask whether a twentieth public graph exists, independent of search and pagination.
    db.$queryRaw<{ showControls: boolean }[]>(Prisma.sql`
      SELECT EXISTS (
        SELECT 1 FROM "sessiongraph"."Publication" p
        JOIN "sessiongraph"."Account" a ON a."id" = p."accountId"
        WHERE a."username" IS NOT NULL LIMIT 1 OFFSET 19
      ) AS "showControls"
    `),
  ]);
  let remaining = GALLERY_THUMBNAIL_BYTES;
  const graphs = rows.slice(0, size).map(({ thumbnail, ...row }) => {
    const entry: GalleryEntry = { ...row, updatedAt: row.updatedAt.toISOString(), tokenCount: row.tokenCount === null ? null : Number(row.tokenCount) };
    if (row.revision !== null && thumbnail) {
      const bytes = Buffer.byteLength(thumbnail);
      if (bytes <= remaining) {
        entry.thumbnail = `data:image/svg+xml;base64,${Buffer.from(thumbnail).toString('base64')}`;
        remaining -= bytes;
      }
    }
    return entry;
  });
  return {
    graphs,
    nextPage: rows.length > size ? query.page + 1 : null,
    showControls: catalog.showControls,
    ...(rows.some(row => row.revision === null) ? { previewsPending: true } : {}),
  };
}

async function readGalleryRows(db: DB, query: GalleryQuery, size: number) {
  const order = query.sort === 'tokens' ? Prisma.sql`s."tokenCount" DESC NULLS LAST`
    : query.sort === 'sessions' ? Prisma.sql`s."sessionCount" DESC NULLS LAST` : Prisma.sql`p."updatedAt" DESC`;
  // Join immutable account ownership to the current username. Sort and paginate
  // in SQL, returning stored previews with the page rather than fetching each
  // image through another API call. Full graph blobs remain off this read path.
  type Row = Omit<GalleryEntry, 'updatedAt' | 'tokenCount' | 'thumbnail'> & { updatedAt: Date; tokenCount: bigint | null; thumbnail: string | null };
  let rows: Row[];
  try {
    rows = await db.$queryRaw<Row[]>(Prisma.sql`
      SELECT a."username", p."updatedAt", s."sessionCount", s."tokenCount", COALESCE(s."tokensPartial", false) AS "tokensPartial", s."revision", s."thumbnail"
      FROM "sessiongraph"."Publication" p
      JOIN "sessiongraph"."Account" a ON a."id" = p."accountId"
      LEFT JOIN "sessiongraph"."PublicationPreview" s ON p."accountId" = s."accountId" AND p."updatedAt" = s."updatedAt"
      WHERE a."username" IS NOT NULL AND a."username" LIKE ${`%${query.q}%`}
      ORDER BY ${order}, p."accountId" ASC LIMIT ${size + 1} OFFSET ${query.page * size}
    `);
  } catch (error) {
    // Derived data can be unavailable during a rollout. Keep the live catalog
    // searchable without loading graph blobs or presenting unknown counts as zero.
    console.warn('[sessiongraph-public] Gallery previews unavailable', (error as { code?: string })?.code ?? '');
    const publications = await db.$queryRaw<{ username: string; updatedAt: Date }[]>(Prisma.sql`
      SELECT a."username", p."updatedAt" FROM "sessiongraph"."Publication" p
      JOIN "sessiongraph"."Account" a ON a."id" = p."accountId"
      WHERE a."username" IS NOT NULL AND a."username" LIKE ${`%${query.q}%`}
      ORDER BY ${query.sort === 'updated' ? Prisma.sql`p."updatedAt" DESC,` : Prisma.empty} p."accountId" ASC
      LIMIT ${size + 1} OFFSET ${query.page * size}
    `);
    rows = publications.map(row => ({ ...row, sessionCount: null, tokenCount: null, tokensPartial: false, revision: null, thumbnail: null }));
  }
  return rows;
}

export async function publicRoute(request: Request, db: DB, path: string) {
  if (request.method !== 'GET') return null;
  if (path === '/api/graphs' || path === '/explore') {
    const query = galleryQuery(new URL(request.url));
    const result = await readGallery(db, query);
    return path === '/explore' ? explorePage(request, result, query)
      : publicResponse(request, JSON.stringify(result), 'application/json', [galleryTag], { cache: !result.previewsPending });
  }
  const profile = /^\/api\/profiles\/([^/]+)(\/thumbnail\.svg)?$/.exec(path);
  if (!profile) return null;
  if (!validUsername(profile[1])) throw new HttpError(404, 'Profile not found.');
  const username = profile[1].toLowerCase(), tags = [profileTag(username)];
  if (profile[2]) {
    let rows: { thumbnail: string | null }[];
    try {
      rows = await db.$queryRaw<typeof rows>(Prisma.sql`
        SELECT s."thumbnail" FROM "sessiongraph"."Publication" p
        JOIN "sessiongraph"."Account" a ON a."id" = p."accountId"
        LEFT JOIN "sessiongraph"."PublicationPreview" s ON p."accountId" = s."accountId" AND p."updatedAt" = s."updatedAt"
        WHERE a."username" = ${username} LIMIT 1
      `);
    } catch (error) {
      console.warn('[sessiongraph-public] Thumbnail unavailable', (error as { code?: string })?.code ?? '');
      rows = await db.$queryRaw<typeof rows>(Prisma.sql`
        SELECT NULL::text AS "thumbnail" FROM "sessiongraph"."Publication" p
        JOIN "sessiongraph"."Account" a ON a."id" = p."accountId" WHERE a."username" = ${username} LIMIT 1
      `);
    }
    if (!rows.length) throw new HttpError(404, 'This profile has no published graph.');
    return publicResponse(request, rows[0].thumbnail ?? '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360"><rect width="640" height="360" fill="#0a141b"/><text x="320" y="185" text-anchor="middle" font-family="system-ui,sans-serif" font-size="16" fill="#94a69f">Open graph to explore</text></svg>', 'image/svg+xml', tags, { cache: rows[0].thumbnail !== null });
  }
  const rows = await db.$queryRaw<{ username: string; graph: Uint8Array; updatedAt: Date }[]>(Prisma.sql`
    SELECT a."username", p."graph", p."updatedAt" FROM "sessiongraph"."Publication" p
    JOIN "sessiongraph"."Account" a ON a."id" = p."accountId" WHERE a."username" = ${username} LIMIT 1
  `);
  if (!rows.length) throw new HttpError(404, 'This profile has no published graph.');
  return publicResponse(request, JSON.stringify({ username: rows[0].username, graph: decodePublication(rows[0].graph), updatedAt: rows[0].updatedAt }), 'application/json', tags);
}
