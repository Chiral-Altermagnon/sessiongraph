import type { SemanticStatus } from './search/types';

const headers = { 'Content-Type': 'application/json', 'X-SessionGraph-Action': 'semantic' };
async function request(method: string, body?: object): Promise<SemanticStatus> {
  const response = await fetch('/api/sessiongraph/semantic', { method, headers: method === 'GET' ? undefined : headers, body: body ? JSON.stringify(body) : undefined });
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error((value as { error?: string }).error || 'Semantic search is unavailable.');
  return value as SemanticStatus;
}
/** Local backend controls for opt-in semantic search. */
export const semanticApi = {
  status: () => request('GET'),
  configure: (change: { enabled?: boolean; paused?: boolean }) => request('POST', change),
  clear: () => request('DELETE'),
};

const duration = (seconds: number) => seconds < 90 ? 'about a minute' : seconds < 5400 ? `about ${Math.round(seconds / 60)} min` : `about ${Math.round(seconds / 3600)} h`;
const megabytes = (bytes: number) => `${Math.round(bytes / 1e6).toLocaleString()} MB`;
/** Compact line for the graph's corner indicator; undefined when there is nothing in progress. */
export function semanticProgress(status: SemanticStatus): { label: string; progress: number } | undefined {
  if (!status.enabled || status.state === 'ready' || status.state === 'off') return undefined;
  const count = `${status.indexed.toLocaleString()} / ${status.total.toLocaleString()}`;
  if (status.state === 'downloading' && status.download) return { label: `Downloading search model · ${Math.round(100 * status.download.received / Math.max(1, status.download.total))}%`, progress: status.download.received / Math.max(1, status.download.total) };
  if (status.state === 'error') return { label: 'Semantic index paused by an error', progress: status.indexed / Math.max(1, status.total) };
  if (status.state === 'paused') return { label: `Semantic index paused · ${count}`, progress: status.indexed / Math.max(1, status.total) };
  return { label: `Indexing meaning · ${count}${status.etaSeconds !== undefined ? ` · ${duration(status.etaSeconds).replace('about ', '~')}` : ''}`, progress: status.indexed / Math.max(1, status.total) };
}
/** One status sentence shared by Settings and the search panel. */
export function describeSemantic(status: SemanticStatus): { text: string; progress?: number; short: string } {
  const sessions = `${status.indexed.toLocaleString()} / ${status.total.toLocaleString()} sessions`;
  if (!status.enabled) return { text: status.indexed ? `Off. ${status.indexed.toLocaleString()} sessions keep saved vectors until you delete them.` : 'Off. Nothing is downloaded or indexed.', short: 'Meaning · off' };
  if (status.state === 'error') return { text: `Paused by an error: ${status.error || 'unknown error'}. Retrying shortly.`, short: 'Meaning · error' };
  if (status.state === 'downloading' && status.download) return { text: `Downloading model · ${megabytes(status.download.received)} of ${megabytes(status.download.total)}`, progress: status.download.received / Math.max(1, status.download.total), short: 'Meaning · downloading model' };
  if (status.state === 'paused') return { text: `Paused · ${sessions} indexed.`, progress: status.indexed / Math.max(1, status.total), short: 'Meaning · paused' };
  if (status.state === 'indexing') return { text: `Indexing · ${sessions}${status.etaSeconds !== undefined ? ` · ${duration(status.etaSeconds)} left` : ''}. Search improves as it goes.`, progress: status.indexed / Math.max(1, status.total), short: `Meaning · ${status.indexed.toLocaleString()} / ${status.total.toLocaleString()}` };
  return { text: `Ready · ${sessions} · ${status.topics.toLocaleString()} topics.`, short: 'Meaning · ready' };
}
