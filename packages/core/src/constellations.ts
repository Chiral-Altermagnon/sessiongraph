import * as THREE from 'three';
import { hash } from './layout';
import { spiralPosition } from './spiral';
import type { GraphNode } from './types';

export type ConstellationLink = { from: GraphNode; to: GraphNode; score: number };
/** A drawn similarity arc, by session ID. Similarity is never a recorded relationship. */
export type SimilarityLink = { from: string; to: string; score: number };
/** selected: the chosen session's matches. highlights: a few idle links. all: faint library-wide overlay. */
export type ConstellationKind = 'selected' | 'highlights' | 'all';

/** Where a session's orb rests once its full lifetime is revealed. */
const restingPoint = (node: GraphNode) => new THREE.Vector3(...spiralPosition(node, node.position[0]));
const INTENSITY: Record<ConstellationKind, number> = { selected: .85, highlights: .5, all: .38 };
/** 0 at 60% similarity, 1 at 92%: glow follows how similar two sessions are. */
export const similarityGlow = (score: number) => Math.pow(THREE.MathUtils.smoothstep(score, .6, .92), 1.3);
/** Points per arc used for pointer hit-testing; drawing uses many more beads. */
const PICK_SAMPLES = 32;

type Pick = { link: SimilarityLink; appear: number; points: THREE.Vector3[]; screen: Float32Array; box: [number, number, number, number] };

/** Distance from p to segment ab, in pixels. */
function segmentDistance(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax, dy = by - ay, length = dx * dx + dy * dy;
  const t = length ? THREE.MathUtils.clamp(((px - ax) * dx + (py - ay) * dy) / length, 0, 1) : 0;
  return Math.hypot(px - ax - dx * t, py - ay - dy * t);
}

/**
 * Similarity "constellations": beaded arcs that lift out of the lane plane,
 * so they never read as the flat fork/child ribbons. Brightness, bead size and
 * pulses scale with similarity; a weak match is only a faint trace. A hovered
 * or active arc is drawn at full strength.
 */
export class Constellations {
  readonly group = new THREE.Group();
  private uniforms: Record<string, THREE.IUniform>;
  private beacons: { mesh: THREE.Mesh; glow: number }[] = [];
  private picks: Pick[] = [];
  readonly targets: THREE.Vector3[] = [];

  constructor(links: ConstellationLink[], shared: { uCutoff: THREE.IUniform; uPixelRatio: THREE.IUniform; uContextFocus: THREE.IUniform }, private kind: ConstellationKind) {
    const selected = kind === 'selected';
    this.group.userData.kind = `constellation-${kind}`;
    this.uniforms = { ...shared, uTime: { value: 0 }, uGrow: { value: selected ? 0 : 1 }, uMotion: { value: 1 }, uIntensity: { value: INTENSITY[kind] }, uSize: { value: selected ? 1.1 : kind === 'highlights' ? 1 : .85 }, uHoverLink: { value: -1 }, uActiveLink: { value: -1 } };
    const positions: number[] = [], along: number[] = [], seeds: number[] = [], glows: number[] = [], appear: number[] = [], indices: number[] = [], segments: number[] = [];
    links.forEach((link, index) => {
      const a = restingPoint(link.from), b = restingPoint(link.to), span = a.distanceTo(b);
      // Lift toward the viewer and upward, with a slight twist: an arch, not a lane-parallel line.
      const lift = new THREE.Vector3(0, .8, 1).normalize().multiplyScalar(8 + span * .34);
      const twist = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3(0, 0, 1)).normalize().multiplyScalar(span * .08 * (hash(`${link.from.session.id}${link.to.session.id}`) - .5));
      const curve = new THREE.CubicBezierCurve3(a, a.clone().lerp(b, .25).add(lift).add(twist), a.clone().lerp(b, .75).add(lift).sub(twist), b);
      const glow = similarityGlow(link.score);
      const beads = Math.round(THREE.MathUtils.clamp(curve.getLength() / (kind === 'all' ? 2.2 : .8), kind === 'all' ? 12 : 30, kind === 'all' ? 70 : 240));
      const seed = hash(`${index}:${link.from.session.id}:${link.to.session.id}`);
      const visibleFrom = Math.max(link.from.position[0], link.to.position[0]);
      for (let i = 0; i <= beads; i++) {
        if (i) segments.push(along.length - 1, along.length);
        positions.push(...curve.getPoint(i / beads).toArray());
        along.push(i / beads); seeds.push(seed); glows.push(glow); indices.push(index);
        appear.push(visibleFrom);
      }
      this.picks.push({ link: { from: link.from.session.id, to: link.to.session.id, score: link.score }, appear: visibleFrom, points: curve.getPoints(PICK_SAMPLES), screen: new Float32Array((PICK_SAMPLES + 1) * 2), box: [0, 0, -1, -1] });
      if (selected) { this.targets.push(b); this.beacons.push({ mesh: this.beacon(b, glow), glow }); }
    });
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('along', new THREE.Float32BufferAttribute(along, 1));
    geometry.setAttribute('seed', new THREE.Float32BufferAttribute(seeds, 1));
    geometry.setAttribute('glow', new THREE.Float32BufferAttribute(glows, 1));
    geometry.setAttribute('appear', new THREE.Float32BufferAttribute(appear, 1));
    geometry.setAttribute('link', new THREE.Float32BufferAttribute(indices, 1));
    const lit = `float lit(float link) { return max(1.0 - step(.5, abs(link - uHoverLink)), 1.0 - step(.5, abs(link - uActiveLink))); }`;
    // A faint continuous trajectory under the beads makes each arc read as one path.
    const trail = new THREE.LineSegments(geometry.clone().setIndex(segments), new THREE.ShaderMaterial({
      uniforms: this.uniforms, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      vertexShader: `attribute float along, appear, glow, link; uniform float uHoverLink, uActiveLink; varying float vAlong, vAppear, vGlow, vLit; ${lit}
        void main() { vAlong = along; vAppear = appear; vGlow = glow; vLit = lit(link); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `uniform float uCutoff, uGrow, uIntensity, uContextFocus; varying float vAlong, vAppear, vGlow, vLit;
        void main() { if (vAppear > uCutoff || vAlong > uGrow) discard;
          float alpha = mix(mix(.02, .1, vGlow) * uIntensity * mix(1.0, .35, uContextFocus), .42, vLit);
          gl_FragColor = vec4(mix(vec3(.12, .55, 1.0), vec3(.2, 1.0, .58), sin(vAlong * 3.14159)), alpha); }`,
    }));
    trail.frustumCulled = false;
    this.group.add(trail);
    const beads = new THREE.Points(geometry, new THREE.ShaderMaterial({
      uniforms: this.uniforms, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      vertexShader: `attribute float along, seed, glow, appear, link; uniform float uTime, uPixelRatio, uMotion, uIntensity, uSize, uHoverLink, uActiveLink;
        varying float vAlong, vSeed, vGlow, vAppear, vTwinkle, vLit; ${lit}
        void main() {
          vAlong = along; vSeed = seed; vGlow = glow; vAppear = appear; vLit = lit(link);
          float phase = seed * 61.0 + along * 37.0;
          // Beads stay on the trail vertices so the arc reads as one path; only their brightness shimmers.
          vTwinkle = mix(1.0, .75 + .25 * sin(uTime * (1.1 + seed) + phase * 3.1), uMotion);
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          float size = uSize * mix(1.1, 2.6, glow) * (1.0 + .35 * sin(along * 3.14159)) * mix(1.0, 1.45, vLit);
          gl_PointSize = clamp(size * uPixelRatio * 380.0 / max(8.0, -mv.z), mix(1.6, 2.4, vLit) * uPixelRatio, mix(8.0, 10.0, vLit) * uPixelRatio);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `uniform float uTime, uCutoff, uGrow, uIntensity, uContextFocus, uMotion; varying float vAlong, vSeed, vGlow, vAppear, vTwinkle, vLit;
        void main() {
          float d = length(gl_PointCoord - .5) * 2.0;
          if (d > 1.0 || vAppear > uCutoff || vAlong > uGrow) discard;
          // Deep-space blue at the ends, bioluminescent green across the arch, rare magenta glints.
          vec3 deep = vec3(.1, .5, 1.0), alien = vec3(.16, 1.0, .5), ion = vec3(1.0, .3, .95);
          vec3 color = mix(deep, alien, smoothstep(.15, .85, sin(vAlong * 3.14159)));
          color = mix(color, ion, pow(.5 + .5 * sin(vAlong * 21.0 - uTime * .9 + vSeed * 6.28), 8.0) * .4);
          // Slow energy packets; stronger matches carry brighter ones.
          float head = fract(uTime * .16 + vSeed);
          float pulse = uMotion * vGlow * exp(-pow((vAlong - head) * 14.0, 2.0));
          float core = exp(-d * d * 7.0), halo = exp(-d * d * 2.4) * .25;
          float level = mix(mix(.12, 1.0, vGlow) * uIntensity * mix(1.0, .35, uContextFocus), 1.1, vLit);
          float alpha = ((core + halo) * vTwinkle * level + pulse * core * .5) * .7;
          gl_FragColor = vec4(mix(color, vec3(.7, 1.0, .9), pulse * .25 + vLit * .2) * (.75 + pulse * .4), alpha);
        }`,
    }));
    beads.frustumCulled = false;
    this.group.add(beads);
  }

  /** A hexagonal beacon on each matched session; opacity follows similarity. */
  private beacon(target: THREE.Vector3, glow: number) {
    const mesh = new THREE.Mesh(new THREE.RingGeometry(1.55, 1.7, 6), new THREE.MeshBasicMaterial({ color: '#8ff5d0', transparent: true, opacity: .15 + .45 * glow, side: THREE.DoubleSide, depthTest: false, blending: THREE.AdditiveBlending }));
    mesh.position.copy(target);
    this.group.add(mesh);
    return mesh;
  }

  /** Advance shimmer, growth, and beacon spin. */
  update(time: number, sinceSelection: number, motion: boolean, camera: THREE.Camera, cutoff: number) {
    this.uniforms.uTime.value = motion ? time : 0;
    this.uniforms.uMotion.value = Number(motion);
    if (this.kind === 'selected') this.uniforms.uGrow.value = motion ? THREE.MathUtils.smoothstep(sinceSelection, .15, 1.4) : 1;
    this.beacons.forEach(({ mesh, glow }, index) => {
      mesh.visible = this.targets[index].x <= cutoff && this.uniforms.uGrow.value >= .98;
      mesh.quaternion.copy(camera.quaternion);
      if (motion) mesh.rotateZ(time * .3 + index);
      mesh.scale.setScalar(motion ? 1 + Math.sin(time * 1.4 + index) * .06 * (.5 + glow) : 1);
    });
  }

  /** The drawn arc for an unordered session pair, or -1. */
  indexOf(a: string, b: string) {
    return this.picks.findIndex(({ link }) => (link.from === a && link.to === b) || (link.from === b && link.to === a));
  }
  link(index: number): SimilarityLink | undefined { return this.picks[index]?.link; }

  /** Brighten the hovered and active arcs (-1 for none). Returns whether anything changed. */
  highlight(hover: number, active: number) {
    if (this.uniforms.uHoverLink.value === hover && this.uniforms.uActiveLink.value === active) return false;
    this.uniforms.uHoverLink.value = hover; this.uniforms.uActiveLink.value = active;
    return true;
  }

  /** Cache each arc's screen polyline for the current camera. Points behind the camera break the line. */
  project(camera: THREE.Camera, width: number, height: number) {
    const point = new THREE.Vector3();
    for (const pick of this.picks) {
      const box = pick.box; box[0] = box[1] = Infinity; box[2] = box[3] = -Infinity;
      pick.points.forEach((source, index) => {
        point.copy(source).project(camera);
        const behind = point.z < -1 || point.z > 1;
        const x = behind ? NaN : (point.x + 1) / 2 * width, y = behind ? NaN : (1 - point.y) / 2 * height;
        pick.screen[index * 2] = x; pick.screen[index * 2 + 1] = y;
        if (!behind) { box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y); box[2] = Math.max(box[2], x); box[3] = Math.max(box[3], y); }
      });
    }
  }

  /** The visible arc nearest a screen point within `radius` pixels, using the last projection. */
  nearest(x: number, y: number, radius: number, cutoff: number) {
    if (!this.group.visible || this.uniforms.uGrow.value < .98) return null;
    let best: { index: number; distance: number } | null = null;
    this.picks.forEach((pick, index) => {
      const [minX, minY, maxX, maxY] = pick.box;
      if (pick.appear > cutoff || x < minX - radius || x > maxX + radius || y < minY - radius || y > maxY + radius) return;
      for (let i = 0; i < PICK_SAMPLES; i++) {
        const s = pick.screen, distance = segmentDistance(x, y, s[i * 2], s[i * 2 + 1], s[i * 2 + 2], s[i * 2 + 3]);
        if (distance <= radius && (!best || distance < best.distance)) best = { index, distance };
      }
    });
    return best as { index: number; distance: number } | null;
  }
}
