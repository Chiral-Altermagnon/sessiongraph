import { basename } from 'node:path';
import { sessionEnd } from '@sessiongraph/core/layout';
import type { Session } from '@sessiongraph/core/types';
import type { SessionSelection } from './library-catalog';
import { invalid, page, relationshipOf, type PageOptions, type SessionFilters } from './library-query';

function groupKey(groupBy: string): (session: Session) => string | undefined {
  switch (groupBy) {
    case 'project': return s => s.projectID;
    case 'repository': return s => s.checkout?.repository;
    case 'relationship': return relationshipOf;
    case 'source': case 'model': case 'directory': case 'origin': return s => s[groupBy];
    default: return invalid('Unknown stats grouping.');
  }
}

const emptyMetric = () => ({ knownTotal: 0 as number | null, knownSessions: 0, unknownSessions: 0 });
function record(metric: ReturnType<typeof emptyMetric>, value: number | null | undefined) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    metric.knownTotal = (metric.knownTotal ?? 0) + value;
    metric.knownSessions++;
  } else {
    // An empty selection totals zero. A nonempty selection with no measurements is unknown.
    if (!metric.knownSessions) metric.knownTotal = null;
    metric.unknownSessions++;
  }
}

const emptyTotals = () => ({
  sessions: 0, tokens: emptyMetric(), cost: emptyMetric(), userMessages: emptyMetric(),
  coverage: { complete: 0, partial: 0, pending: 0 },
  firstCreated: null as number | null, lastActivity: null as number | null,
});
function add(totals: ReturnType<typeof emptyTotals>, session: Session, end: number) {
  totals.sessions++;
  record(totals.tokens, session.tokens);
  record(totals.cost, session.cost);
  record(totals.userMessages, session.activity?.userMessages);
  totals.coverage[session.coverage?.history ?? 'pending']++;
  if (session.created > 0) totals.firstCreated = Math.min(totals.firstCreated ?? Infinity, session.created);
  if (end > 0) totals.lastActivity = Math.max(totals.lastActivity ?? 0, end);
}

function newGroup(groupBy: string, key: string, first: Session, names: Map<string, string>) {
  let label = key;
  if (groupBy === 'project') label = names.get(key) || basename(first.directory) || 'Unknown project';
  if (groupBy === 'repository') label = first.checkout?.repositoryLabel || 'Unverified repository';
  return {
    key, label, totals: emptyTotals(),
    worktrees: groupBy === 'repository' ? new Set<string>() : undefined,
    origins: groupBy === 'relationship' ? { human: 0, automated: 0, unknown: 0 } : undefined,
  };
}

/** Accumulate both levels in session order so grouped and overall sums retain their precision. */
export function summarize(data: SessionSelection, filters: SessionFilters, groupBy: string, options: PageOptions) {
  const keyOf = groupKey(groupBy), totals = emptyTotals();
  const buckets = new Map<string, ReturnType<typeof newGroup>>();
  for (const session of data.sessions) {
    const key = keyOf(session) || 'unknown';
    let group = buckets.get(key);
    if (!group) {
      group = newGroup(groupBy, key, session, data.names);
      buckets.set(key, group);
    }
    const end = sessionEnd(session);
    add(totals, session, end);
    add(group.totals, session, end);
    if (session.checkout?.worktree) group.worktrees?.add(session.checkout.worktree);
    if (group.origins) group.origins[session.origin ?? 'unknown']++;
  }
  const groups = [...buckets.values()].sort((a, b) => a.key.localeCompare(b.key)).map(group => ({
    key: group.key, label: group.label,
    ...(group.worktrees ? { worktrees: [...group.worktrees].sort() } : {}),
    ...(group.origins ? { origins: group.origins } : {}),
    ...group.totals,
  }));
  return {
    totals, groupBy, groups: page(groups, data.cursor('stats', [filters, groupBy, groups]), options), filters,
    ...(filters.origin || groupBy === 'origin' || groupBy === 'relationship' ? {
      interpretation: 'Origin identifies launcher type, not a specific person. Report unknown origins separately. If any are unknown, the actual number personally started is undetermined; zero confirmed human launches is not a personal count of zero.',
    } : {}),
    note: 'Totals use matched sessions’ lifetime usage. Unknown usage is reported separately. userMessages also counts lifetime messages.',
  };
}
