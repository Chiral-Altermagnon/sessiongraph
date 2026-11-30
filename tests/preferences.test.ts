import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_PREFERENCES, PREFERENCES_KEY, loadPreferences, savePreferences, normalizePreferences, motionEnabled } from '@sessiongraph/core/preferences';

test('preferences recover corrupt storage, reject invalid values, clamp rendering budgets and respect system motion', () => {
  assert.deepEqual(loadPreferences({ getItem: () => '{broken' }), DEFAULT_PREFERENCES);
  assert.deepEqual(loadPreferences({ getItem: () => JSON.stringify({ version: 99, values: { muted: true } }) }), DEFAULT_PREFERENCES);
  const old = loadPreferences({ getItem: () => JSON.stringify({ version: 1, values: { ambience: true, ambienceVolume: 100, clickVolume: 20 } }) });
  assert.equal('ambience' in old, false); assert.equal('ambienceVolume' in old, false); assert.equal(old.clickVolume, 20);
  assert.equal(old.autoImport, false);
  assert.equal(normalizePreferences({ autoImport: 'false' }).autoImport, false);
  assert.equal(normalizePreferences({ autoImport: true }).autoImport, true);
  let autoImportSaved = '';
  savePreferences({ setItem: (_key, value) => { autoImportSaved = value; } }, { ...old, autoImport: false });
  assert.equal(loadPreferences({ getItem: () => autoImportSaved }).autoImport, false);
  const values = normalizePreferences({ quality: 'ultra', muted: 'yes', bloom: Infinity, nodeScale: 5000, playbackSpeed: -1, motion: 'system', stars: false });
  assert.equal(values.quality, 'balanced'); assert.equal(values.muted, false); assert.equal(values.bloom, 10);
  assert.equal(values.nodeScale, 180); assert.equal(values.playbackSpeed, .25); assert.equal(values.stars, false);
  assert.equal(motionEnabled(values, true), false); assert.equal(motionEnabled({ ...values, motion: 'on' }, true), true);
  let saved = '';
  assert.equal(savePreferences({ setItem: (_key, value) => { saved = value; } }, values), true);
  assert.deepEqual(loadPreferences({ getItem: () => saved }), values);
  assert.equal(savePreferences({ setItem: () => { throw new Error('blocked'); } }, values), false);
});

test('SessionGraph restores legacy preferences and new saves take precedence', () => {
  const legacy = JSON.stringify({ version: 1, values: { muted: true, bloom: 18, trailFlow: true } });
  const entries = new Map([['session-atlas.preferences', legacy]]);
  const storage = { getItem: (key: string) => entries.get(key) ?? null, setItem: (key: string, value: string) => { entries.set(key, value); } };
  const values = loadPreferences(storage);
  assert.equal(values.muted, true); assert.equal(values.bloom, 18); assert.equal(values.trailFlow, true);
  assert.equal(savePreferences(storage, { ...values, muted: false }), true);
  assert.ok(entries.has(PREFERENCES_KEY));
  assert.equal(loadPreferences(storage).muted, false);
  assert.equal(entries.get('session-atlas.preferences'), legacy);
});

test('retired view modes are ignored when loading and saving preferences', () => {
  assert.equal('view' in DEFAULT_PREFERENCES, false);
  for (const view of ['2d', '3d']) {
    const legacy = { ...DEFAULT_PREFERENCES, view, muted: true, motion: 'off', panelOpacity: 75 };
    const expected = normalizePreferences({ muted: true, motion: 'off', panelOpacity: 75 });
    assert.deepEqual(normalizePreferences(legacy), expected);
    assert.deepEqual(loadPreferences({ getItem: () => JSON.stringify({ version: 1, values: legacy }) }), expected);
    let saved = '';
    const values = { ...expected, view };
    assert.equal(savePreferences({ setItem: (_key, value) => { saved = value; } }, values), true);
    assert.deepEqual(JSON.parse(saved).values, expected);
  }
});

test('untouched old orb and glow defaults move to the softer defaults once; chosen values stay', () => {
  const migrated = normalizePreferences({ nodeScale: 100, bloom: 32, quality: 'high' });
  assert.equal(migrated.nodeScale, 75); assert.equal(migrated.bloom, 10); assert.equal(migrated.quality, 'high');
  assert.equal(migrated.defaultsRevision, 3);
  assert.equal(normalizePreferences({ bloom: 18, defaultsRevision: 2 }).bloom, 10, 'the revision-2 default also moves');
  const chosen = normalizePreferences({ nodeScale: 140, bloom: 50 });
  assert.equal(chosen.nodeScale, 140); assert.equal(chosen.bloom, 50);
  // After migration, picking the old values on purpose sticks.
  const deliberate = normalizePreferences({ nodeScale: 100, bloom: 32, defaultsRevision: 3 });
  assert.equal(deliberate.nodeScale, 100); assert.equal(deliberate.bloom, 32);
});
