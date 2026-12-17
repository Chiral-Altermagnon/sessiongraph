import type { FileChange, Project, Session, SessionPullRequest, SourceStatus, TodoItem } from '@sessiongraph/core/types';
import type { Fragment } from '../../src/search/types';
import type { TimelineEvent } from '@sessiongraph/core/timeline';
import type { RecordedUsage, MessageMetadata } from '@sessiongraph/core/usage';

/** Native identity is independent of file locations, titles, and timestamps.
 * Adapters never execute an agent turn or modify the source's storage.
 */
export interface ImportedMessage {
  id: string;
  time: number;
  role: 'user' | 'assistant' | 'tool' | 'system';
  fragments: Fragment[];
  files: FileChange[];
  tools: string[];
  snapshots?: number;
  partial?: boolean;
  metadata?: MessageMetadata;
  usage?: RecordedUsage & { scope: 'message' | 'session'; id?: string };
  /** Pure lifecycle/usage records remain events, not conversation activity. */
  eventOnly?: boolean;
  locations?: { directory: string; time: number }[];
  /** Ordered source-neutral items. Undefined means a legacy flattened import. */
  events?: TimelineEvent[];
  /** Copied from the fork parent, according to the source's own fork record. Undefined is unknown. */
  inherited?: boolean;
  /** Source-recorded turn or run this message belongs to. */
  turnID?: string;
  /** Files attached to the message. Bytes never stay in the saved message payload. */
  attachments?: ImportedAttachment[];
}

/**
 * A recorded attachment. Adapters pass inline bytes (`data`, decoded or base64);
 * staging hashes them and keeps bytes only when the library opts in.
 */
export interface ImportedAttachment {
  name?: string;
  mime?: string;
  bytes?: number;
  sha256?: string;
  /** Set during staging when the library saved the bytes. */
  stored?: boolean;
  /** Remote or non-inline reference recorded by the source; never fetched. */
  uri?: string;
  data?: Uint8Array | string;
}
export interface Candidate {
  session: Session;
  /** Runtime import option; sources may load referenced attachment bytes only when enabled. */
  storeAttachments?: boolean;
  /** Undefined means unavailable; an empty array is an authoritative empty set. */
  pullRequests?: SessionPullRequest[];
  /** The source's own latest plan or todo list. Undefined means unavailable; [] means recorded as empty. */
  todos?: TodoItem[];
  revision: string;
  locator: Record<string, string>;
}
export interface Discovery {
  sessions: Candidate[];
  projects: Project[];
  warnings: string[];
  /** Read problems encountered during discovery; warnings describe coverage. */
  errors?: string[];
  /** An unreadable authoritative representation must not be replaced by a stale export. */
  blocked?: string[];
  unavailable?: boolean;
}
export interface HistoryPage { messages: ImportedMessage[]; cursor?: string; partial?: boolean; note?: string }
export interface SessionAdapter {
  id: string;
  name: string;
  description: string;
  capabilities: SourceStatus['capabilities'];
  /** Cheap filesystem change hint. Discovery still owns per-session revisions. */
  changeMarker?(): Promise<string>;
  detect(): Promise<boolean>;
  discover(): Promise<Discovery>;
  read(candidate: Candidate, cursor?: string): Promise<HistoryPage>;
}
