import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { makeGraph } from '@sessiongraph/core/layout';
import { Constellations } from '@sessiongraph/core/constellations';
import type { Session } from '@sessiongraph/core/types';

const hour = 3_600_000;
const session = (id: string, created: number, directory: string): Session => ({
  id, created, updated: created, title: id, projectID: 'p', directory, model: '', provider: '', agent: '',
  cost: null, tokens: null, archived: false,
  activity: { firstMessageAt: created, lastMessageAt: created + hour, userMessages: 3, untimedUserMessages: 0 },
});

function setup(kind: 'selected' | 'highlights' = 'highlights') {
  const graph = makeGraph([session('a', hour, '/one'), session('b', 30 * hour, '/two'), session('c', 60 * hour, '/three')], []);
  const node = (id: string) => graph.nodes.find((n) => n.session.id === id)!;
  const cutoff = { value: 1000 };
  const links = new Constellations([{ from: node('a'), to: node('b'), score: .8 }, { from: node('a'), to: node('c'), score: .7 }],
    { uCutoff: cutoff, uPixelRatio: { value: 1 }, uContextFocus: { value: 0 } }, kind);
  const camera = new THREE.PerspectiveCamera(45, 1.6, .1, 2500);
  camera.position.set(0, 40, 420); camera.lookAt(0, 0, 0); camera.updateMatrixWorld();
  links.project(camera, 960, 600);
  // A point on the first arc, projected the same way the scene does.
  const point = (index: number, t: number) => {
    const p = (links as unknown as { picks: { points: THREE.Vector3[] }[] }).picks[index].points[Math.round(t * 32)].clone().project(camera);
    return [(p.x + 1) / 2 * 960, (1 - p.y) / 2 * 600] as const;
  };
  return { links, camera, cutoff, point, dispose: () => links.group.traverse((object) => { const mesh = object as THREE.Mesh; mesh.geometry?.dispose(); if (mesh.material instanceof THREE.Material) mesh.material.dispose(); }) };
}

test('similarity arcs are picked on screen by session pair and score', () => {
  const { links, point, cutoff, dispose } = setup();
  try {
    const [x, y] = point(0, .5);
    const hit = links.nearest(x + 3, y, 6, cutoff.value);
    assert.equal(hit?.index, 0);
    assert.deepEqual(links.link(hit!.index), { from: 'a', to: 'b', score: .8 });
    assert.equal(links.nearest(x + 40, y + 40, 6, cutoff.value), null, 'misses beyond the radius');
    assert.equal(links.indexOf('b', 'a'), 0, 'pairs are unordered');
    assert.equal(links.indexOf('b', 'c'), -1);
  } finally { dispose(); }
});

test('hidden, not-yet-revealed, and still-growing arcs cannot be picked', () => {
  const idle = setup();
  try {
    const [x, y] = idle.point(0, .5);
    assert.equal(idle.links.nearest(x, y, 6, -1000), null, 'arc appears only once both sessions are revealed');
    idle.links.group.visible = false;
    assert.equal(idle.links.nearest(x, y, 6, idle.cutoff.value), null);
  } finally { idle.dispose(); }
  const selected = setup('selected');
  try {
    const [x, y] = selected.point(0, .5);
    assert.equal(selected.links.nearest(x, y, 6, selected.cutoff.value), null, 'selected arcs grow in first');
    selected.links.update(0, 5, true, selected.camera, selected.cutoff.value);
    assert.equal(selected.links.nearest(x, y, 6, selected.cutoff.value)?.index, 0);
  } finally { selected.dispose(); }
});

test('highlight reports changes only when the hovered or active arc changes', () => {
  const { links, dispose } = setup();
  try {
    assert.equal(links.highlight(-1, -1), false);
    assert.equal(links.highlight(0, -1), true);
    assert.equal(links.highlight(0, -1), false);
    assert.equal(links.highlight(0, 1), true);
  } finally { dispose(); }
});
