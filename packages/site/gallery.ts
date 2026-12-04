export type GallerySort = 'updated' | 'tokens' | 'sessions';
export type GalleryQuery = { q: string; sort: GallerySort; page: number };
export type GalleryEntry = { username: string; updatedAt: string; sessionCount: number | null; tokenCount: number | null; tokensPartial: boolean; revision: string | null; thumbnail?: string };
export type GalleryResult = { graphs: GalleryEntry[]; nextPage: number | null; showControls: boolean; previewsPending?: boolean };
export const DEFAULT_GALLERY_SORT: GallerySort = 'tokens';

export function galleryParams(query: GalleryQuery) {
  const params = new URLSearchParams();
  if (query.q) params.set('q', query.q);
  if (query.sort !== DEFAULT_GALLERY_SORT) params.set('sort', query.sort);
  if (query.page) params.set('page', String(query.page));
  return params.toString();
}

const escape = (value: string) => value.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
export function galleryCard(entry: GalleryEntry, index: number) {
  const username = escape(entry.username), path = encodeURIComponent(entry.username);
  const tokens = entry.tokenCount === null ? '' : `<span title="${entry.tokenCount.toLocaleString('en')} recorded tokens${entry.tokensPartial ? '; some sessions have unknown usage' : ''}">${compact.format(entry.tokenCount)} tokens</span>`;
  const sessions = entry.sessionCount === null ? '' : `<span>${entry.sessionCount.toLocaleString('en')} sessions</span>`;
  // SVGs stay isolated as images, including when their bytes arrive with the page.
  const source = entry.thumbnail?.startsWith('data:image/svg+xml;base64,') ? entry.thumbnail : `/api/profiles/${path}/thumbnail.svg?v=${encodeURIComponent(entry.revision ?? '')}`;
  const image = entry.revision === null ? '' : `<img src="${escape(source)}" width="640" height="360" loading="${index < 3 ? 'eager' : 'lazy'}" decoding="async"${index === 0 ? ' fetchpriority="high"' : ''} alt="Graph preview for @${username}">`;
  return `<a class="graph-card" href="/@${path}" aria-label="Explore @${username}'s graph">
    <div class="graph-card-preview">${image}<span class="graph-thumbnail-fallback"${image ? ' hidden' : ''}>Open graph to explore</span></div>
    <header class="graph-card-caption"><h2>@${username}<span aria-hidden="true">↗</span></h2><p class="graph-card-stats">${sessions}${tokens}</p></header>
  </a>`;
}

export function galleryMessage(count: number, query: GalleryQuery) {
  return count ? '' : query.page ? 'No graphs on this page.' : query.q ? `No public graphs match “${query.q}”.` : 'No public graphs yet.';
}
