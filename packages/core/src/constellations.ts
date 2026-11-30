import * as THREE from 'three';
import { hash } from './layout';
import { spiralPosition } from './spiral';
import type { GraphNode } from './types';

export type ConstellationLink = { from: GraphNode; to: GraphNode; score: number };

/** Where a session's orb rests once its full lifetime is revealed. */
const restingPoint = (node: GraphNode) => new THREE.Vector3(...spiralPosition(node, node.position[0]));

/**
 * Similarity "constellations": beaded plasma arcs that lift out of the lane
 * plane, so they never read as the flat fork/child ribbons. Beads twinkle,
 * drift, and carry pulses from the selected session toward similar ones.
 */
export class Constellations {
  readonly group = new THREE.Group();
  private uniforms: Record<string, THREE.IUniform>;
  private beacons: THREE.Mesh[] = [];
  readonly targets: THREE.Vector3[] = [];

  constructor(links: ConstellationLink[], shared: { uCutoff: THREE.IUniform; uPixelRatio: THREE.IUniform; uContextFocus: THREE.IUniform }, private selected: boolean) {
    this.group.userData.kind = selected ? 'constellation' : 'constellation-all';
    this.uniforms = { ...shared, uTime: { value: 0 }, uGrow: { value: selected ? 0 : 1 }, uMotion: { value: 1 }, uIntensity: { value: selected ? 1 : .62 }, uSize: { value: selected ? 1.3 : 1 } };
    const positions: number[] = [], along: number[] = [], seeds: number[] = [], scores: number[] = [], appear: number[] = [], segments: number[] = [];
    links.forEach((link, index) => {
      const a = restingPoint(link.from), b = restingPoint(link.to), span = a.distanceTo(b);
      // Lift toward the viewer and upward, with a slight twist: an arch, not a lane-parallel line.
      const lift = new THREE.Vector3(0, .8, 1).normalize().multiplyScalar(8 + span * .34);
      const twist = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3(0, 0, 1)).normalize().multiplyScalar(span * .08 * (hash(`${link.from.session.id}${link.to.session.id}`) - .5));
      const curve = new THREE.CubicBezierCurve3(a, a.clone().lerp(b, .25).add(lift).add(twist), a.clone().lerp(b, .75).add(lift).sub(twist), b);
      const beads = Math.round(THREE.MathUtils.clamp(curve.getLength() / (selected ? .6 : 2.2), selected ? 40 : 12, selected ? 320 : 70));
      const seed = hash(`${index}:${link.to.session.id}`);
      for (let i = 0; i <= beads; i++) {
        const t = i / beads;
        if (i) segments.push(along.length - 1, along.length);
        positions.push(...curve.getPoint(t).toArray());
        along.push(t); seeds.push(seed); scores.push(link.score);
        appear.push(Math.max(link.from.position[0], link.to.position[0]));
      }
      if (selected) this.targets.push(b);
    });
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('along', new THREE.Float32BufferAttribute(along, 1));
    geometry.setAttribute('seed', new THREE.Float32BufferAttribute(seeds, 1));
    geometry.setAttribute('score', new THREE.Float32BufferAttribute(scores, 1));
    geometry.setAttribute('appear', new THREE.Float32BufferAttribute(appear, 1));
    // A faint continuous trajectory under the beads makes each arc read as one path.
    const trail = new THREE.LineSegments(geometry.clone().setIndex(segments), new THREE.ShaderMaterial({
      uniforms: this.uniforms, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      vertexShader: `attribute float along, appear; varying float vAlong, vAppear; void main() { vAlong = along; vAppear = appear; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `uniform float uCutoff, uGrow, uIntensity, uContextFocus; varying float vAlong, vAppear;
        void main() { if (vAppear > uCutoff || vAlong > uGrow) discard;
          gl_FragColor = vec4(mix(vec3(.12, .55, 1.0), vec3(.2, 1.0, .58), sin(vAlong * 3.14159)), .16 * uIntensity * mix(1.0, .35, uContextFocus)); }`,
    }));
    trail.frustumCulled = false;
    this.group.add(trail);
    const beads = new THREE.Points(geometry, new THREE.ShaderMaterial({
      uniforms: this.uniforms, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      vertexShader: `attribute float along, seed, score, appear; uniform float uTime, uPixelRatio, uMotion, uGrow, uIntensity, uSize;
        varying float vAlong, vSeed, vScore, vAppear, vTwinkle;
        void main() {
          vAlong = along; vSeed = seed; vScore = score; vAppear = appear;
          float phase = seed * 61.0 + along * 37.0;
          // Beads hover like charged dust; reduced motion keeps them still.
          vec3 drift = uMotion * vec3(sin(uTime * .7 + phase), cos(uTime * .9 + phase * 1.3), sin(uTime * .5 + phase * .7)) * .18;
          vTwinkle = mix(1.0, .55 + .45 * sin(uTime * (2.2 + seed * 2.0) + phase * 3.1), uMotion);
          vec4 mv = modelViewMatrix * vec4(position + drift, 1.0);
          float size = uSize * mix(1.6, 3.4, smoothstep(.6, .95, score)) * (1.0 + .5 * sin(along * 3.14159));
          gl_PointSize = clamp(size * uPixelRatio * 420.0 / max(8.0, -mv.z), 2.2 * uPixelRatio, 11.0 * uPixelRatio) * mix(.8, 1.0, uIntensity);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `uniform float uTime, uCutoff, uGrow, uIntensity, uContextFocus, uMotion; varying float vAlong, vSeed, vScore, vAppear, vTwinkle;
        void main() {
          float d = length(gl_PointCoord - .5) * 2.0;
          if (d > 1.0 || vAppear > uCutoff || vAlong > uGrow) discard;
          // Deep-space blue at the ends, bioluminescent green across the arch, magenta glints.
          vec3 deep = vec3(.1, .5, 1.0), alien = vec3(.16, 1.0, .5), ion = vec3(1.0, .3, .95);
          float arc = sin(vAlong * 3.14159);
          vec3 color = mix(deep, alien, smoothstep(.15, .85, arc));
          color = mix(color, ion, pow(.5 + .5 * sin(vAlong * 21.0 - uTime * 1.7 + vSeed * 6.28), 6.0) * .55);
          // Energy packets travel from the selected session toward each similar one.
          float head = fract(uTime * .28 + vSeed);
          float pulse = uMotion * exp(-pow((vAlong - head) * 16.0, 2.0));
          float core = exp(-d * d * 7.0), halo = exp(-d * d * 2.2) * .35;
          float strength = mix(.55, 1.0, smoothstep(.62, .9, vScore));
          float alpha = ((core + halo) * vTwinkle * strength + pulse * core * .8) * uIntensity * mix(1.0, .35, uContextFocus) * .8;
          // Stay saturated under bloom and tone mapping; pulse heads brighten without going white.
          gl_FragColor = vec4(mix(color, vec3(.7, 1.0, .9), pulse * .3) * (.8 + pulse * .6), alpha);
        }`,
    }));
    beads.frustumCulled = false;
    this.group.add(beads);
    // Hexagonal beacons mark each similar session in the selected view.
    for (const target of this.targets) {
      const beacon = new THREE.Mesh(new THREE.RingGeometry(1.55, 1.75, 6), new THREE.MeshBasicMaterial({ color: '#8ff5d0', transparent: true, opacity: .75, side: THREE.DoubleSide, depthTest: false, blending: THREE.AdditiveBlending }));
      beacon.position.copy(target);
      this.beacons.push(beacon); this.group.add(beacon);
    }
  }

  /** Advance shimmer, growth, and beacon spin. Returns whether another frame is needed. */
  update(time: number, sinceSelection: number, motion: boolean, camera: THREE.Camera, cutoff: number) {
    this.uniforms.uTime.value = motion ? time : 0;
    this.uniforms.uMotion.value = Number(motion);
    if (this.selected) this.uniforms.uGrow.value = motion ? THREE.MathUtils.smoothstep(sinceSelection, .15, 1.2) : 1;
    this.beacons.forEach((beacon, index) => {
      beacon.visible = this.targets[index].x <= cutoff && this.uniforms.uGrow.value >= .98;
      beacon.quaternion.copy(camera.quaternion);
      if (motion) beacon.rotateZ(time * .6 + index);
      beacon.scale.setScalar(motion ? 1 + Math.sin(time * 2.4 + index) * .12 : 1);
    });
    return motion;
  }
}
