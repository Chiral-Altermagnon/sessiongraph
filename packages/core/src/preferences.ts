export type GraphGrouping = 'repository' | 'worktree' | 'topic';

export interface Preferences {
  autoImport: boolean;
  muted: boolean;
  clickSounds: boolean;
  clickVolume: number;
  motion: 'system' | 'on' | 'off';
  grouping: GraphGrouping;
  density: 'comfortable' | 'compact';
  panelOpacity: number;
  quality: 'performance' | 'balanced' | 'high';
  bloom: number;
  stars: boolean;
  labels: boolean;
  nodeScale: number;
  focusDimming: boolean;
  trails: 'all' | 'selected' | 'off';
  trailOpacity: number;
  trailFlow: boolean;
  trailSpeed: number;
  relationships: boolean;
  /** Arcs between sessions with similar prompts (semantic search). Never ancestry. */
  constellations: 'selected' | 'all' | 'off';
  messageDots: boolean;
  playbackSpeed: number;
  /** Which default set saved values were written against; enables one-time default migrations. */
  defaultsRevision: number;
}

export const DEFAULT_PREFERENCES: Readonly<Preferences> = Object.freeze({
  autoImport: false,
  muted: false, clickSounds: true, clickVolume: 35,
  motion: 'system', grouping: 'worktree', density: 'comfortable', panelOpacity: 90,
  quality: 'balanced', bloom: 10, stars: true, labels: true, nodeScale: 75, focusDimming: true,
  trails: 'all', trailOpacity: 34, trailFlow: false, trailSpeed: 25, relationships: true, constellations: 'selected', messageDots: true, playbackSpeed: 1, defaultsRevision: 3,
});
export const PREFERENCES_KEY = 'sessiongraph.preferences';
const choices = { motion: ['system', 'on', 'off'], grouping: ['repository', 'worktree', 'topic'], density: ['comfortable', 'compact'], quality: ['performance', 'balanced', 'high'], trails: ['all', 'selected', 'off'], constellations: ['selected', 'all', 'off'] };
const ranges = { clickVolume: [0, 100], panelOpacity: [55, 100], bloom: [0, 75], nodeScale: [60, 180], trailOpacity: [0, 100], trailSpeed: [10, 100], playbackSpeed: [.25, 3] };

export function normalizePreferences(value: unknown): Preferences {
  const result = { ...DEFAULT_PREFERENCES };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
  const input = value as Record<string, unknown>;
  for (const key of Object.keys(result) as (keyof Preferences)[]) {
    const item = input[key];
    if (key in choices) {
      if ((choices[key as keyof typeof choices] as readonly unknown[]).includes(item)) Object.assign(result, { [key]: item });
    } else if (key in ranges) {
      const [min, max] = ranges[key as keyof typeof ranges];
      if (typeof item === 'number' && Number.isFinite(item)) Object.assign(result, { [key]: Math.max(min, Math.min(max, item)) });
    } else if (typeof item === 'boolean') Object.assign(result, { [key]: item });
  }
  // Revisions 2 and 3 made orbs smaller and glow softer. Saved values equal to an
  // earlier default were never chosen deliberately, so they follow the new ones.
  const revision = typeof input.defaultsRevision === 'number' ? input.defaultsRevision : 1;
  if (revision < 2 && result.nodeScale === 100) result.nodeScale = DEFAULT_PREFERENCES.nodeScale;
  if ((revision < 2 && result.bloom === 32) || (revision === 2 && result.bloom === 18)) result.bloom = DEFAULT_PREFERENCES.bloom;
  return result;
}

export function loadPreferences(storage: Pick<Storage, 'getItem'>): Preferences {
  try { const saved = JSON.parse(storage.getItem(PREFERENCES_KEY) || storage.getItem('session-atlas.preferences') || 'null'); return normalizePreferences(saved?.version === 1 ? saved.values : undefined); }
  catch { return { ...DEFAULT_PREFERENCES }; }
}
export function savePreferences(storage: Pick<Storage, 'setItem'>, values: Preferences): boolean {
  try { storage.setItem(PREFERENCES_KEY, JSON.stringify({ version: 1, values: normalizePreferences(values) })); return true; }
  catch { return false; }
}
export const motionEnabled = (values: Preferences, reduced: boolean) => values.motion === 'on' || (values.motion === 'system' && !reduced);
