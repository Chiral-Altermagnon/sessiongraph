export interface Session {
  source?: string;
  nativeID?: string;
  nativeResume?: boolean;
  revision?: string;
  /** Fingerprint of the saved, normalized history. Unlike the source revision it only changes with content. */
  historyRevision?: string;
  /** Version of normalized import metadata; source revisions alone cannot detect parser upgrades. */
  importVersion?: number;
  commits?: import('./commits').CommitIndex;
  coverage?: { history: 'complete' | 'partial' | 'pending'; note?: string; importedAt?: number };
  id: string;
  title: string;
  projectID: string;
  parentID?: string;
  /** Only set from explicit launcher provenance; a parent link or user-role message alone is insufficient. */
  origin?: 'human' | 'automated';
  forkID?: string;
  /** Explicit provider-native conversations recorded as part of this app thread. */
  linkedSessionIDs?: string[];
  directory: string;
  /** Verified against local Git metadata; never part of a public graph. */
  checkout?: { worktree: string; repository: string; repositoryLabel: string };
  /** Local semantic cluster of similar prompts. Derived per response; never a recorded relationship or part of a public graph. */
  topic?: { id: string; label: string };
  created: number;
  updated: number;
  activity?: { firstMessageAt: number | null; lastMessageAt: number | null; userMessages: number; untimedUserMessages: number };
  archived: boolean;
  model: string;
  provider: string;
  agent: string;
  cost: number | null;
  tokens: number | null;
  usage?: import('./usage').SessionUsage;
  outcome?: string;
  /** Source-recorded totals of the session's code changes. Null fields are unknown, never zero. */
  diff?: SessionDiff;
  /** Child-side record of the parent's call that started this session: that call's native ID in the parent's events. */
  spawnCallID?: string;
}

export interface SessionDiff { additions: number | null; deletions: number | null; files: number | null }

/** One entry of a recorded plan or todo list, normalized across harnesses. */
export interface TodoItem {
  content: string;
  /** pending, in_progress, completed, cancelled, or the source's own value. */
  status: string;
  priority?: string;
  id?: string;
}

export interface Project {
  id: string;
  name: string;
  directory: string;
  worktrees: string[];
}

export interface SessionGraphData {
  autoImport?: boolean;
  importRevision?: string;
  preferences?: import('./preferences').Preferences;
  viewState?: import('./view-state').ViewState;
  onboarding?: boolean;
  sources?: SourceStatus[];
  importing?: boolean;
  sourceID?: string;
  sessions: Session[];
  projects: Project[];
  loadedAt: number;
  warnings: string[];
}

export interface FileChange {
  path: string;
  source: "snapshot" | "edit tool" | "file change";
  steps: number;
}

export interface SessionPullRequest {
  host: string;
  repository: string;
  number: number;
  url: string;
  source: 'manual' | 'created' | 'agent' | 'stack';
}

export interface SessionDetail {
  revision?: string;
  note?: string;
  id: string;
  pullRequests?: SessionPullRequest[];
  files: FileChange[];
  tools: { name: string; count: number }[];
  locations: { directory: string; time: number }[];
  messagesScanned: number;
  snapshotSteps: number;
  partial: boolean;
  nextCursor: string | null;
  loadedAt: number;
}

export interface SessionTimeline {
  id: string;
  userMessages: { id: string; time: number }[];
  totalUserMessages: number;
  untimedUserMessages: number;
  earlierUserMessages: number;
  partial: boolean;
  note?: string;
}

export interface SourceStatus {
  id: string;
  name: string;
  available: boolean;
  selected: boolean;
  description: string;
  capabilities: { history: boolean; forks: boolean; children: boolean; files: boolean };
  sessions: number;
  lastImport?: number;
  error?: string;
  /** Saved per-library override; null/absent uses environment/default discovery. */
  path?: string | null;
  pathSupported?: boolean;
  pathHint?: string;
}

export interface ImportStatus {
  running: boolean;
  source?: string;
  /** Progress for the current source; the session total is unknown during discovery. */
  progress?: { sourceNumber: number; sourceCount: number; processed: number; total?: number };
  discovered: number;
  imported: number;
  unchanged: number;
  failed: number;
  errors: string[];
  warnings?: string[];
  /** Wall-clock milliseconds spent discovering, reading source pages, staging, and committing history. */
  timings?: { totalMs: number; sources: Record<string, { discoveryMs: number; readMs: number; stageMs: number; commitMs: number }> };
}

export interface GraphNode {
  session: Session;
  position: [number, number, number];
  startPosition: [number, number, number];
  color: string;
  radius: number;
}

export interface GraphEdge {
  from: string;
  to: string;
  kind: "fork" | "child";
}

export interface Lane {
  key: string;
  /** Stable placement slot while importing into the current view. */
  slot?: number;
  label: string;
  color: string;
  kind: "worktree" | "directory";
  y: number;
  z: number;
  nodes: GraphNode[];
}

export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  lanes: Lane[];
  start: number;
  end: number;
  /** Coordinate frame stays fixed across imports; start/end describe current data. */
  timeFrame?: { start: number; end: number };
  /** False when X encodes an anonymous sequence rather than real calendar dates. */
  calendarTime?: boolean;
}
