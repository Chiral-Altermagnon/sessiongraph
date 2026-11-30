import type { Project, Session } from '@sessiongraph/core/types';

export interface Fragment { text: string; kind: 'You' | 'Assistant' | 'Tool' | 'File'; time: number }
export interface ContentPage {
  id: string;
  fragments: Fragment[];
  messages: number;
  nextCursor: string | null;
  truncated: boolean;
}
export interface SearchHit { id: string; score: number; source: string; excerpt: string; terms: string[] }
export interface IndexStatus { indexed: number; complete: number; total: number; characters: number; active: boolean; limited: boolean; failed: number; restored: number; storage: 'restoring' | 'local' | 'memory' }
export type SearchRequest =
  | { type: 'data'; sessions: Session[]; projects: Project[]; sourceID?: string }
  | { type: 'scope'; ids: string[] }
  | { type: 'query'; request: number; text: string; viewOnly: boolean; limit: number }
  | { type: 'warm'; enabled: boolean }
  | { type: 'clear-cache' };
export type SearchResponse =
  | { type: 'results'; request: number; hits: SearchHit[]; total: number; elapsed: number; error?: string }
  | { type: 'status'; status: IndexStatus }
  | { type: 'error'; message: string };
/** Local embedding index state. Semantic search is opt-in and never part of import. */
export interface SemanticStatus {
  enabled: boolean;
  paused: boolean;
  state: 'off' | 'downloading' | 'indexing' | 'ready' | 'paused' | 'error';
  model: { name: string; license: string; bytes: number; downloaded: boolean };
  download?: { received: number; total: number };
  indexed: number;
  total: number;
  topics: number;
  etaSeconds?: number;
  error?: string;
}
/** A session whose saved prompts are close in meaning to the query; not a keyword match. */
export interface SemanticHit { id: string; score: number; excerpt: string }
