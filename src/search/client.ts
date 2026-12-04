import { parseQuery, semanticEligible } from './engine';
import type { IndexStatus, SearchHit, SearchRequest, SearchResponse } from './types';

const headers = { 'Content-Type': 'application/json', 'X-SessionGraph-Action': 'search' };
type Query = Extract<SearchRequest, { type: 'query' }>;
type Job = { message: Query; generation: number; mode: 'keyword' | 'hybrid' };
/**
 * The search dialog's link to the local backend's full-text index. It keeps the
 * latest query while typing and runs one search at a time. Aborting fetch does
 * not interrupt synchronous SQLite work; sending every prefix queues stale work
 * on the backend. Keyword results arrive before optional meaning-based results.
 */
export class SearchClient {
  onmessage: ((event: { data: SearchResponse }) => void) | null = null;
  onerror: (() => void) | null = null;
  private scope: string[] = [];
  private controller?: AbortController;
  private queryTimer?: ReturnType<typeof setTimeout>;
  private semanticTimer?: ReturnType<typeof setTimeout>;
  private statusTimer?: ReturnType<typeof setTimeout>;
  private currentQuery?: Query;
  private queued?: Job;
  private generation = 0;
  private indexStatus?: Pick<IndexStatus, 'indexed' | 'total'>;
  private statusRequest = 0;
  private closed = false;
  private emit(data: SearchResponse) { if (!this.closed) this.onmessage?.({ data }); }
  postMessage(message: SearchRequest) {
    if (this.closed) return;
    if (message.type === 'scope') { this.scope = message.ids; if (this.currentQuery?.viewOnly) this.refresh(); }
    else if (message.type === 'data') { this.refresh(); void this.status(); }
    else if (message.type === 'warm') { if (message.enabled) void this.status(); else this.cancel(); }
    else if (message.type === 'clear-cache') void this.status('/rebuild');
    else { this.currentQuery = message; this.query(message, message.text.trim() ? 180 : 0); }
  }
  private refresh() { if (this.currentQuery && !this.closed) this.query(this.currentQuery, this.queryTimer ? 180 : 0); }
  private cancel() {
    ++this.generation;
    clearTimeout(this.queryTimer); clearTimeout(this.semanticTimer);
    this.queryTimer = undefined; this.queued = undefined; this.currentQuery = undefined;
  }
  private query(message: Query, delay = 0) {
    clearTimeout(this.queryTimer); clearTimeout(this.semanticTimer);
    this.queued = { message, generation: ++this.generation, mode: 'keyword' };
    this.queryTimer = delay ? setTimeout(() => { this.queryTimer = undefined; void this.flush(); }, delay) : undefined;
    void this.flush();
  }
  private async flush() {
    if (this.closed || this.controller || this.queryTimer || !this.queued) return;
    const job = this.queued;
    this.queued = undefined;
    const controller = this.controller = new AbortController();
    const semantic = await this.request(job, controller);
    this.controller = undefined;
    if (this.closed) return;
    if (job.generation === this.generation && job.mode === 'keyword' && semantic && semanticEligible(parseQuery(job.message.text)))
      this.semanticTimer = setTimeout(() => { this.queued = { ...job, mode: 'hybrid' }; void this.flush(); }, 160);
    void this.flush();
  }
  private async request({ message, mode, generation }: Job, controller: AbortController) {
    try {
      const response = await fetch('/api/sessiongraph/search', { method: 'POST', headers, signal: controller.signal,
        body: JSON.stringify({ query: message.text, ids: message.viewOnly ? this.scope : undefined, limit: message.limit, mode }) });
      const value = await response.json() as { hits: SearchHit[]; total: number; elapsed: number; error?: string; semanticAvailable?: boolean; status: Omit<IndexStatus, 'active'> };
      if (!response.ok) throw new Error((value as { error?: string }).error || 'Search unavailable.');
      if (this.closed || generation !== this.generation) return false;
      this.indexStatus = value.status;
      this.emit({ type: 'results', request: message.request, hits: value.hits, total: value.total, elapsed: value.elapsed, error: value.error });
      if (value.status.indexed < value.status.total) void this.status();
      return !value.error && value.semanticAvailable !== false;
    } catch (error) {
      if (!this.closed && generation === this.generation && mode === 'keyword') this.emit({ type: 'results', request: message.request, hits: [], total: 0, elapsed: 0, error: error instanceof Error ? error.message : 'Search unavailable.' });
      return false;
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
    } catch {
      if (!this.closed && request === this.statusRequest)
        this.emit({ type: 'status', status: { ...this.indexStatus ?? { indexed: 0, total: 0 }, active: false, error: 'Search status unavailable.' } });
    }
  }
  terminate() { this.closed = true; this.cancel(); this.controller?.abort(); clearTimeout(this.statusTimer); }
}
