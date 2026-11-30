import * as THREE from 'three';
import { hash } from './layout';
import { spiralPosition } from './spiral';
import type { GraphNode } from './types';

export type ConstellationLink = { from: GraphNode; to: GraphNode; score: number };
/** selected: the chosen session's matches. highlights: a few idle links. all: faint library-wide overlay. */
export type ConstellationKind = 'selected' | 'highlights' | 'all';

/** Where a session's orb rests once its full lifetime is revealed. */
const restingPoint = (node: GraphNode) => new THREE.Vector3(...spiralPosition(node, node.position[0]));
const INTENSITY: Record<ConstellationKind, number> = { selected: .85, highlights: .5, all: .38 };
/** 0 at 60% similarity, 1 at 92%: glow follows how similar two sessions are. */
export const similarityGlow = (score: number) => Math.pow(THREE.MathUtils.smoothstep(score, .6, .92), 1.3);

/**
 * Similarity "constellations": beaded arcs that lift out of the lane plane,
 * so they never read as the flat fork/child ribbons. Brightness, bead size and
 * pulses scale with similarity; a weak match is only a faint trace.
 */
export class Constellations {
  readonly group = new THREE.Group();
  private uniforms: Record<string, THREE.IUniform>;
  private beacons: { mesh: THREE.Mesh; glow: number }[] = [];
  readonly targets: THREE.Vector3[] = [];

  constructor(links: ConstellationLink[], shared: { uCutoff: THREE.IUniform; uPixelRatio: THREE.IUniform; uContextFocus: THREE.IUniform }, private kind: ConstellationKind) {
    const selected = kind === 'selected';
    this.group.userData.kind = `constellation-${kind}`;
    this.uniforms = { ...shared, uTime: { value: 0 }, uGrow: { value: selected ? 0 : 1 }, uMotion: { value: 1 }, uIntensity: { value: INTENSITY[kind] }, uSize: { value: selected ? 1.1 : kind === 'highlights' ? 1 : .85 } };
    const positions: number[] = [], along: number[] = [], seeds: number[] = [], glows: number[] = [], appear: number[] = [], segments: number[] = [];
    links.forEach((link, index) => {
      const a = restingPoint(link.from), b = restingPoint(link.to), span = a.distanceTo(b);
      // Lift toward the viewer and upward, with a slight twist: an arch, not a lane-parallel line.
      const lift = new THREE.Vector3(0, .8, 1).normalize().multiplyScalar(8 + span * .34);
      const twist = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3(0, 0, 1)).normalize().multiplyScalar(span * .08 * (hash(`${link.from.session.id}${link.to.session.id}`) - .5));
      const curve = new THREE.CubicBezierCurve3(a, a.clone().lerp(b, .25).add(lift).add(twist), a.clone().lerp(b, .75).add(lift).sub(twist), b);
      const glow = similarityGlow(link.score);
      const beads = Math.round(THREE.MathUtils.clamp(curve.getLength() / (kind === 'all' ? 2.2 : .8), kind === 'all' ? 12 : 30, kind === 'all' ? 70 : 240));
      const seed = hash(`${index}:${link.from.session.id}:${link.to.session.id}`);
      for (let i = 0; i <= beads; i++) {
        if (i) segments.push(along.length - 1, along.length);
        positions.push(...curve.getPoint(i / beads).toArray());
        along.push(i / beads); seeds.push(seed); glows.push(glow);
        appear.push(Math.max(link.from.position[0], link.to.position[0]));
      }
      if (selected) { this.targets.push(b); this.beacons.push({ mesh: this.beacon(b, glow), glow }); }
    });
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('along', new THREE.Float32BufferAttribute(along, 1));
    geometry.setAttribute('seed', new THREE.Float32BufferAttribute(seeds, 1));
    geometry.setAttribute('glow', new THREE.Float32BufferAttribute(glows, 1));
    geometry.setAttribute('appear', new THREE.Float32BufferAttribute(appear, 1));
    // A faint continuous trajectory under the beads makes each arc read as one path.
    const trail = new THREE.LineSegments(geometry.clone().setIndex(segments), new THREE.ShaderMaterial({
      uniforms: this.uniforms, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      vertexShader: `attribute float along, appear, glow; varying float vAlong, vAppear, vGlow;
        void main() { vAlong = along; vAppear = appear; vGlow = glow; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `uniform float uCutoff, uGrow, uIntensity, uContextFocus; varying float vAlong, vAppear, vGlow;
        void main() { if (vAppear > uCutoff || vAlong > uGrow) discard;
          gl_FragColor = vec4(mix(vec3(.12, .55, 1.0), vec3(.2, 1.0, .58), sin(vAlong * 3.14159)), mix(.02, .1, vGlow) * uIntensity * mix(1.0, .35, uContextFocus)); }`,
    }));
    trail.frustumCulled = false;
    this.group.add(trail);
    const beads = new THREE.Points(geometry, new THREE.ShaderMaterial({
      uniforms: this.uniforms, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      vertexShader: `attribute float along, seed, glow, appear; uniform float uTime, uPixelRatio, uMotion, uIntensity, uSize;
        varying float vAlong, vSeed, vGlow, vAppear, vTwinkle;
        void main() {
          vAlong = along; vSeed = seed; vGlow = glow; vAppear = appear;
          float phase = seed * 61.0 + along * 37.0;
          // Beads hover gently like charged dust; reduced motion keeps them still.
          vec3 drift = uMotion * vec3(sin(uTime * .35 + phase), cos(uTime * .45 + phase * 1.3), sin(uTime * .25 + phase * .7)) * .1;
          vTwinkle = mix(1.0, .75 + .25 * sin(uTime * (1.1 + seed) + phase * 3.1), uMotion);
          vec4 mv = modelViewMatrix * vec4(position + drift, 1.0);
          float size = uSize * mix(1.1, 2.6, glow) * (1.0 + .35 * sin(along * 3.14159));
          gl_PointSize = clamp(size * uPixelRatio * 380.0 / max(8.0, -mv.z), 1.6 * uPixelRatio, 8.0 * uPixelRatio);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `uniform float uTime, uCutoff, uGrow, uIntensity, uContextFocus, uMotion; varying float vAlong, vSeed, vGlow, vAppear, vTwinkle;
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
          float alpha = ((core + halo) * vTwinkle * mix(.12, 1.0, vGlow) + pulse * core * .5) * uIntensity * mix(1.0, .35, uContextFocus) * .7;
          gl_FragColor = vec4(mix(color, vec3(.7, 1.0, .9), pulse * .25) * (.75 + pulse * .4), alpha);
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
}
