import type { Graph, GraphNode, Lane, Project, Session } from './types';
import type { GraphGrouping } from './preferences';

export const PALETTE = ['#b0e9d6', '#8eaff4', '#d7a1f1', '#eac594', '#8cdbdf', '#e7a3b8', '#a8ca91'];

export function hash(text: string): number {
  let value = 2166136261;
  for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 16777619);
  // Avalanche adjacent string seeds so nearby IDs don't form accidental stripes.
  value = Math.imul(value ^ (value >>> 16), 0x85ebca6b);
  value = Math.imul(value ^ (value >>> 13), 0xc2b2ae35);
  value ^= value >>> 16;
  return (value >>> 0) / 4294967295;
}

export function directoryLabel(directory: string): string {
  return directoryPath(directory).split('/').at(-1) || '/';
}

// Preserve case and distinct worktrees. Only normalize Windows separators and
// trailing separators; resolving symlinks or relative paths would guess identity.
const directoryPath = (directory: string) => (/^(?:[a-z]:[\\/]|\\\\)/i.test(directory) ? directory.replace(/\\/g, '/') : directory).replace(/\/+$/, '') || (directory.startsWith('/') ? '/' : '');
export const laneKey = (session: Session) => session.directory
  ? JSON.stringify(['directory', directoryPath(session.directory)])
  : JSON.stringify(['project', session.source || 'opencode', session.projectID || session.id]);

// Metadata updates can be title changes or filesystem writes, not messages.
// Unknown message times stay at creation until a timestamp is available.
export const sessionEnd = (session: Session) => Math.max(session.created, session.activity?.lastMessageAt || session.created);
export const timeX = (time: number, graph: Pick<Graph, 'start' | 'end' | 'timeFrame'>) => {
  const frame = graph.timeFrame || graph;
  return (time - frame.start) / Math.max(1, frame.end - frame.start) * 300 - 150;
};
export const progressX = (progress: number, graph: Pick<Graph, 'start' | 'end' | 'timeFrame'>) => timeX(graph.start + (graph.end - graph.start) * progress, graph);
export const trailPosition = (node: GraphNode, x: number): [number, number, number] => [x, node.position[1], node.position[2]];
/** A session is born at its start, travels with time, then rests at its last message. */
export const headPosition = (node: GraphNode, frontier: number) => trailPosition(node, Math.max(node.startPosition[0], Math.min(frontier, node.position[0])));
/** Offset only the drawn sphere; message times and lifetime endpoints stay exact. */
export const orbPosition = (node: GraphNode, frontier: number, radius: number, gap = 0, direction: [number, number, number] = [1, 0, 0]): [number, number, number] => {
  const point = headPosition(node, frontier);
  return [point[0] + direction[0] * (radius + gap), point[1] + direction[1] * (radius + gap), point[2] + direction[2] * (radius + gap)];
};
export const connectionPositions = (from: GraphNode, to: GraphNode) => [
  trailPosition(from, Math.max(from.startPosition[0], Math.min(to.startPosition[0], from.position[0]))), to.startPosition,
] as const;

function laneGroups(sessions: Session[], projects: Project[], grouping?: GraphGrouping) {
  const topicParents = grouping === 'topic' ? new Map(sessions.map((s) => [s.id, s])) : undefined;
  const projectNames = new Map<string, string>();
  const worktrees = new Set<string>();
  if (!grouping) for (const project of projects) {
    if (!projectNames.has(project.id)) projectNames.set(project.id, project.name);
    for (const path of project.worktrees) worktrees.add(directoryPath(path));
  }
  // Child sessions follow their recorded parent's topic so subagent trails stay beside it.
  const topicOf = (session: Session) => (session.parentID && !session.forkID && topicParents?.get(session.parentID)?.topic) || session.topic;
  const keyFor = (session: Session) => {
    if (!grouping) return laneKey(session);
    if (grouping === 'topic') return JSON.stringify(['topic', topicOf(session)?.id ?? null]);
    const checkout = grouping === 'repository' ? session.checkout?.repository : session.checkout?.worktree;
    if (checkout) return JSON.stringify([grouping, checkout]);
    return session.directory ? JSON.stringify(['directory', directoryPath(session.directory)]) : JSON.stringify([grouping, null]);
  };
  function labelFor(session: Session) {
    const { directory, checkout, projectID } = session;
    switch (grouping) {
      case 'topic': return topicOf(session)?.label || 'Not yet indexed';
      case 'repository': return checkout?.repositoryLabel || (directory ? directoryLabel(directory) : 'Unknown repository');
      case 'worktree': return checkout ? directoryLabel(checkout.worktree) : directory ? directoryLabel(directory) : 'Unknown worktree';
      default: return directory ? directoryLabel(directory) : projectNames.get(projectID) || projectID || 'Unknown directory';
    }
  }
  function isWorktree(session: Session) {
    return grouping === 'worktree' ? Boolean(session.checkout)
      : !grouping && Boolean(session.directory) && worktrees.has(directoryPath(session.directory));
  }
  const groups = new Map<string, Session[]>();
  for (const session of sessions) {
    const key = keyFor(session);
    const group = groups.get(key);
    if (group) group.push(session);
    else groups.set(key, [session]);
  }
  return { groups, labelFor, isWorktree };
}

function assignSlots(groups: Map<string, Session[]>, previous?: Graph) {
  const sortedGroups = [...groups].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  const slots = new Map<string, number>();
  let nextSlot = 0;
  previous?.lanes.forEach((lane, index) => {
    const slot = lane.slot ?? index;
    slots.set(lane.key, slot);
    nextSlot = Math.max(nextSlot, slot + 1);
  });
  for (const [key] of sortedGroups) if (!slots.has(key)) slots.set(key, nextSlot++);
  if (previous) sortedGroups.sort((a, b) => slots.get(a[0])! - slots.get(b[0])!);
  return { sortedGroups, slots };
}

interface Placement { node: GraphNode; lane: Lane; placed: boolean }

export function makeGraph(sessions: Session[], projects: Project[], previous?: Graph, grouping?: GraphGrouping): Graph {
  if (!sessions.length) return { nodes: [], edges: [], lanes: [], start: 0, end: 0 };
  const ordered = [...sessions].sort((a, b) => a.created - b.created || a.id.localeCompare(b.id));
  const start = ordered[0].created;
  const end = ordered.reduce((latest, session) => Math.max(latest, sessionEnd(session)), start + 3_600_000);
  const timeFrame = previous?.nodes.length ? previous.timeFrame || { start: previous.start, end: previous.end } : { start, end };
  const { groups, labelFor, isWorktree } = laneGroups(ordered, projects, grouping);
  const { sortedGroups, slots } = assignSlots(groups, previous);
  const lanes: Lane[] = [];
  const nodes: GraphNode[] = [];
  const byID = new Map<string, Placement>();
  sortedGroups.forEach(([key, group]) => {
    const index = slots.get(key)!;
    // The initially busiest directory is the central trunk. Imports retain
    // those slots; every node's X coordinate is its latest saved message.
    const angle = index * 2.399963;
    const distance = index === 0 ? 0 : 15 + Math.sqrt(index) * 14;
    const y = Math.cos(angle) * distance;
    const z = Math.sin(angle) * distance * 0.7;
    const color = PALETTE[index % PALETTE.length];
    const lane: Lane = {
      key, slot: index, color, label: labelFor(group[0]),
      kind: isWorktree(group[0]) ? 'worktree' : 'directory', y, z, nodes: [],
    };
    for (const session of group) {
      const x = timeX(sessionEnd(session), timeFrame);
      const startX = timeX(session.created, timeFrame);
      const seed = hash(session.id);
      const isBranch = Boolean(session.parentID || session.forkID);
      const spread = isBranch ? 12 : 6;
      const wave = Math.sin((startX + 150) / 65 + index * 0.7) * 3.5;
      const tokens = typeof session.tokens === 'number' && Number.isFinite(session.tokens) ? Math.max(0, session.tokens) : 0;
      const node: GraphNode = {
        session,
        position: [x, y + wave + (seed - 0.5) * spread, z + (hash(session.id + 'z') - 0.5) * spread],
        startPosition: [startX, 0, 0],
        color,
        // Usage adds a restrained cube-root weight without oversized outliers.
        // Keep an absolute scale across filters and cap the full radius at 1.4.
        radius: 0.35 + Math.min(1.05, Math.cbrt(tokens / 100_000) * 0.3),
      };
      nodes.push(node);
      lane.nodes.push(node);
      byID.set(session.id, { node, lane, placed: !isBranch });
    }
    lanes.push(lane);
  });
  placeBranches(ordered, byID, previous);
  const edges: Graph['edges'] = [];
  for (const session of ordered) {
    if (session.forkID && byID.has(session.forkID)) edges.push({ from: session.forkID, to: session.id, kind: 'fork' });
    else if (session.parentID && byID.has(session.parentID)) edges.push({ from: session.parentID, to: session.id, kind: 'child' });
  }
  nodes.forEach((node) => { node.startPosition = trailPosition(node, node.startPosition[0]); });
  return { nodes, edges, lanes, start, end, timeFrame };
}

function placeBranches(ordered: Session[], byID: Map<string, Placement>, previous?: Graph) {
  // Newly discovered ancestors can add links without moving an existing branch.
  for (const lane of previous?.lanes || []) for (const old of lane.nodes) {
    const entry = byID.get(old.session.id);
    if (entry && entry.lane.key === lane.key) {
      entry.node.position[1] = old.position[1];
      entry.node.position[2] = old.position[2];
      entry.placed = true;
    }
  }
  // Walk each same-lane chain once. Mark on descent to stop cycles; unwind
  // parent-first so children can precede their parents in recorded time.
  const chain: GraphNode[] = [];
  for (const session of ordered) {
    let current = byID.get(session.id)!;
    while (!current.placed) {
      current.placed = true;
      const { forkID, parentID } = current.node.session;
      const parent = byID.get((forkID || parentID)!);
      if (!parent || parent.lane !== current.lane) break;
      chain.push(current.node);
      current = parent;
    }
    let parent = current.node;
    while (chain.length) {
      const node = chain.pop()!;
      const id = node.session.id;
      const direction = hash(id + 'branch') > 0.5 ? 1 : -1;
      node.position[1] = parent.position[1] + direction * (9 + hash(id) * 15);
      node.position[2] = parent.position[2] + (hash(id + 'depth') - 0.5) * 18;
      parent = node;
    }
  }
}
