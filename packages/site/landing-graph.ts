import { createPublicViewer } from '@sessiongraph/core/public-viewer';
import { DEFAULT_PUBLISHING, type PublicGraph } from '@sessiongraph/core/public-graph';

// The first experiments in an invented workspace. Times are hours from launch; relationship
// IDs refer to earlier entries, so alternate approaches and delegated work stay distinct.
const projects = ['atlas-api', 'field-notes', 'waypoint-web', 'relay-cli', 'trail-docs', 'tile-worker', 'route-index', 'map-kit', 'track-replay', 'geo-fixtures', 'style-lab', 'release-tools'];
const agents = {
  codex: 'gpt-5.4', 'claude-code': 'claude-sonnet-4-6', cursor: 'composer-2', opencode: 'deepseek-v3', gemini: 'gemini-2.5-pro',
};
type Entry = [title: string, group: number, agent: keyof typeof agents, start: number, duration: number, relation?: { fork: number } | { parent: number }];
const entries: Entry[] = [
  ['Design the map tile cache', 0, 'claude-code', 0, 29],
  ['Capture a field note offline', 1, 'codex', 1, 8],
  ['Lay out the map sidebar', 2, 'cursor', 2, 7],
  ['Try stale-while-revalidate', 0, 'claude-code', 3, 24, { fork: 0 }],
  ['Measure cold tile reads', 0, 'claude-code', 4, 2, { parent: 0 }],
  ['Queue notes in IndexedDB', 1, 'codex', 6, 23, { fork: 1 }],
  ['Sketch the import command', 3, 'opencode', 7, 1.5],
  ['Write the offline quickstart', 4, 'gemini', 23, 4],
  ['Keep map pins in sync', 2, 'cursor', 24, 28],
  ['Batch tile reads by region', 0, 'claude-code', 25, 26, { fork: 0 }],
  ['Compare cache hit rates', 0, 'claude-code', 26, 2.5, { parent: 3 }],
  ['Replay the pending note queue', 1, 'codex', 28, 22, { fork: 5 }],
  ['Stream GPX files on import', 3, 'opencode', 30, 25, { fork: 6 }],
  ['Preview a route before import', 2, 'cursor', 46, 6],
  ['Reconcile duplicate waypoints', 0, 'codex', 48, 30],
  ['Test interrupted uploads', 1, 'codex', 49, 3, { parent: 11 }],
  ['Surface skipped GPX rows', 3, 'opencode', 51, 3, { parent: 12 }],
  ['Explain tile expiry', 4, 'gemini', 54, 1.5],
  ['Add a distance scale', 2, 'claude-code', 69, 4],
  ['Compare waypoint IDs on merge', 0, 'codex', 71, 7, { fork: 14 }],
  ['Resolve edits made offline', 1, 'codex', 72, 25, { fork: 11 }],
  ['Show pending pins on the map', 2, 'cursor', 75, 23, { fork: 8 }],
  ['Document conflict recovery', 4, 'gemini', 94, 3, { fork: 7 }],
  ['Verify merge order on reconnect', 1, 'codex', 96, 2, { parent: 20 }],
];

// Daily starts, not last-message times: more concurrent projects and shorter
// experiments as the workspace gets busier. Seeded so reloads keep the same branches.
const dailyStarts = [2, 1, 3, 0, 2, 4, 3, 5, 2, 4, 6, 5, 3, 7, 6, 9, 5, 12, 9, 14, 12, 20, 26, 22, 31, 38, 52];
const topics = [
  ['tile expiry', 'waypoint merges', 'region queries', 'cursor pagination', 'cache invalidation', 'import retries', 'tile manifests', 'route revisions'],
  ['offline edits', 'note attachments', 'background sync', 'draft recovery'],
  ['map pins', 'route previews', 'sidebar shortcuts', 'layer toggles'],
  ['GPX imports', 'streamed exports', 'config discovery', 'progress output'],
  ['the offline guide', 'the GPX tutorial', 'the tile reference', 'migration examples'],
  ['tile eviction', 'prefetch limits', 'stale tiles', 'region warming'],
  ['route matching', 'distance ranking', 'index compaction', 'bounding boxes'],
  ['pin clustering', 'map gestures', 'label collisions', 'zoom thresholds'],
  ['track interpolation', 'replay speed'],
  ['coastal routes', 'sample tile sets'],
  ['terrain shading', 'night palettes'],
  ['build manifests', 'release notes'],
];
const actions = ['Prototype', 'Trace', 'Simplify', 'Test', 'Benchmark', 'Tune', 'Review', 'Refine'];
const harnesses = Object.keys(agents) as (keyof typeof agents)[];
let seed = 0xa71a5;
const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)];
const links: NonNullable<PublicGraph['links']> = [[5, 7, .89], [9, 17, .82], [12, 13, .94], [14, 20, .87], [20, 22, .91], [21, 23, .78]];
const threads = new Map<string, number[]>();
for (const [day, count] of dailyStarts.entries()) {
  const offsets = Array.from({ length: count }, () => (day + 5) * 24 + random() * 15).sort((a, b) => a - b);
  for (const offset of offsets) {
    // The layout places the busiest project on its central axis. Most starts
    // belong to atlas-api; a few regular companions and smaller tools ring it.
    const group = random() < .62 ? 0 : pick([1, 1, 1, 2, 2, 2, 3, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    const topic = pick(topics[group]);
    const history = threads.get(topic) ?? [], prior = pick(history.slice(-5));
    const roll = random();
    const relation = prior === undefined ? undefined : roll < .17 ? { fork: prior } : roll < .37 ? { parent: prior } : undefined;
    const id = entries.length;
    if (!relation && prior !== undefined && random() < .32) links.push([prior, id, pick([.82, .9, .94])]);
    const harness = relation && prior !== undefined ? entries[prior][2] : pick(harnesses);
    entries.push([`${pick(actions)} ${topic}`, group, harness, offset, .15 + random() ** 3 * 18, relation]);
    history.push(id); threads.set(topic, history);
  }
}

const hour = 3_600_000;
const start = Date.now() - Math.ceil(Math.max(...entries.map(e => e[3] + e[4])) * hour);
const graph: PublicGraph = {
  version: 1, settings: { ...DEFAULT_PUBLISHING, messageTimestamps: false },
  sessions: entries.map(([, group, harness, offset, duration, relation], id) => {
    const count = 4 + Math.round(duration * 1.6) + id % 7;
    return {
      id, group, parent: null, fork: null, ...relation, harness, model: agents[harness],
      timestamps: { created: start + Math.round(offset * hour), lastMessageAt: start + Math.round((offset + duration) * hour) },
      messages: { count, untimed: 0, partial: false }, tokens: count * (485 + id * 71 % 2300),
    };
  }),
  links,
};

export function mountLandingGraph(host: HTMLElement) {
  return createPublicViewer(host, graph, {
    compact: true, sourceIconBase: '/assets/sources',
    labels: { projects, sessions: entries.map(([title]) => title) },
  });
}
