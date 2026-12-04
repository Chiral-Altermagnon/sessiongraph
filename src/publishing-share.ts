/** Share only a published profile, with the same caption in every destination. */
export function publishedGraphShare(username: string | null, published: boolean) {
  if (!username || !published) return;
  const url = `https://sessiongraph.ai/@${encodeURIComponent(username)}`;
  const text = `My coding sessions, visualized with SessionGraph.\n${url}`;
  return { url, text, xUrl: `https://x.com/intent/tweet?text=${encodeURIComponent(text)}` };
}
