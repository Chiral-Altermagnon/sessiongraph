import { parseQuery, semanticEligible } from './engine';
import type { IndexStatus, SearchHit, SearchRequest, SearchResponse } from './types';

const headers = { 'Content-Type': 'application/json', 'X-SessionGraph-Action': 'search' };
/**
 * The search dialog's link to the local backend's full-text index. It keeps the
 * message protocol the dialog used with its former in-browser index: keyword
 * results return immediately, meaning-based results follow once typing pauses.
 */
export class SearchClient {
  onmessage: ((event: { data: SearchResponse }) => void) | null = null;
  onerror: (() => void) | null = null;
  private scope: string[] = [];
  private controller?: AbortController;
  private semanticTimer?: ReturnType<typeof setTimeout>;
  private statusTimer?: ReturnType<typeof setTimeout>;
  private currentQuery?: Extract<SearchRequest, { type: 'query' }>;
  private indexStatus?: Pick<IndexStatus, 'indexed' | 'total'>;
  private statusRequest = 0;
  private closed = false;
  private emit(data: SearchResponse) { if (!this.closed) this.onmessage?.({ data }); }
  postMessage(message: SearchRequest) {
    if (this.closed) return;
    if (message.type === 'scope') { this.scope = message.ids; if (this.currentQuery?.viewOnly) this.refresh(); }
    else if (message.type === 'data') { this.refresh(); void this.status(); }
    else if (message.type === 'warm') void this.status();
    else if (message.type === 'clear-cache') void this.status('/rebuild');
    else { this.currentQuery = message; void this.query(message); }
  }
  private refresh() { if (this.currentQuery && !this.closed) void this.query(this.currentQuery); }
  private async query(message: Extract<SearchRequest, { type: 'query' }>) {
    this.controller?.abort(); clearTimeout(this.semanticTimer);
    const controller = this.controller = new AbortController();
    await this.request(message, 'keyword', controller);
    if (!controller.signal.aborted && !this.closed && semanticEligible(parseQuery(message.text)))
      this.semanticTimer = setTimeout(() => void this.request(message, 'hybrid', controller), 160);
  }
  private async request(message: Extract<SearchRequest, { type: 'query' }>, mode: 'keyword' | 'hybrid', controller: AbortController) {
    if (controller.signal.aborted) return;
    try {
      const response = await fetch('/api/sessiongraph/search', { method: 'POST', headers, signal: controller.signal,
        body: JSON.stringify({ query: message.text, ids: message.viewOnly ? this.scope : undefined, limit: message.limit, mode }) });
      const value = await response.json() as { hits: SearchHit[]; total: number; elapsed: number; error?: string; status: Omit<IndexStatus, 'active'> };
      if (!response.ok) throw new Error((value as { error?: string }).error || 'Search unavailable.');
      if (controller.signal.aborted) return;
      this.indexStatus = value.status;
      this.emit({ type: 'results', request: message.request, hits: value.hits, total: value.total, elapsed: value.elapsed, error: value.error });
      if (value.status.indexed < value.status.total) void this.status();
    } catch (error) {
      if (!controller.signal.aborted && mode === 'keyword') this.emit({ type: 'results', request: message.request, hits: [], total: 0, elapsed: 0, error: error instanceof Error ? error.message : 'Search unavailable.' });
    }
  }
  /** Coverage of the keyword index, polled while older sessions are still being indexed. */
  private async status(action = '') {
    clearTimeout(this.statusTimer);
    const request = ++this.statusRequest;
    try {
      const response = await fetch(`/api/sessiongraph/search/${action ? action.slice(1) : 'status'}`, action ? { method: 'POST', headers } : undefined);
      if (!response.ok) throw new Error('Search status unavailable.');
      const status = await response.json() as IndexStatus;
      if (this.closed || request !== this.statusRequest) return;
      const changed = this.indexStatus && (this.indexStatus.indexed !== status.indexed || this.indexStatus.total !== status.total);
      this.indexStatus = status;
      this.emit({ type: 'status', status });
      if (changed || action) this.refresh();
      if (status.active && !this.closed) this.statusTimer = setTimeout(() => void this.status(), 2_000);
    } catch { if (!this.closed && request === this.statusRequest) this.onerror?.(); }
  }
  terminate() { this.closed = true; this.controller?.abort(); clearTimeout(this.semanticTimer); clearTimeout(this.statusTimer); }
}
