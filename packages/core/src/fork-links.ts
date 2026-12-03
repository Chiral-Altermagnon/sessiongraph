import * as THREE from 'three';

/**
 * A relationship ribbon in three joined pieces: a sweep out of the parent, a
 * rounded corner that turns into the child's direction of travel, and a short
 * run along the child's trail where the ribbon fades and the trail takes over.
 * `splits` are the ribbon parameters where the corner and the run begin.
 */
export type BranchPath = { sweep: THREE.CubicBezierCurve3; corner: THREE.CubicBezierCurve3; run: THREE.LineCurve3; splits: [number, number] };

/** `from`/`to` are the parent and child trail colors the ribbon blends out of and into. */
type Link = { path: BranchPath; color: THREE.Color; from?: THREE.Color; to?: THREE.Color; child: number; delay?: number };

const TIME = new THREE.Vector3(1, 0, 0);

/**
 * Ribbons usually leave the parent at the child's creation time, which is also
 * where the child's trail begins, so the ribbon must cross lanes without
 * running back in time. Forks lean forward out of the parent; subagent links
 * leave straight. Both turn through a rounded corner so they flow into the
 * child's trail in its direction of travel, then ride it until its faded tail
 * is visible, so the hand-off has no corner and no gap.
 *
 * @param trail the child's trail position at time coordinate x
 * @param trailEnd time coordinate of the child's latest message
 */
export function branchPath(a: THREE.Vector3, b: THREE.Vector3, trail: (x: number) => THREE.Vector3, trailEnd: number, lean = true): BranchPath {
  const lateral = Math.hypot(b.y - a.y, b.z - a.z), room = Math.max(0, trailEnd - b.x);
  // Corner size follows the span, but never takes more than half of the child's trail.
  const size = Math.min(THREE.MathUtils.clamp(lateral * .12, 1.2, 6), room * .5);
  // Trails fade in over their first ~6%; ride past that so the trail is visible where the ribbon ends.
  const reach = Math.min(room * .6, Math.max(size * 2, room * .08), 24);
  const approach = b.clone().sub(a);
  if (approach.lengthSq() < 1e-8) approach.copy(TIME); else approach.normalize();
  const turn = b.clone().addScaledVector(approach, -size), join = trail(b.x + size), end = trail(b.x + reach);
  const direction = trail(b.x + size + .01).sub(join);
  if (direction.lengthSq() < 1e-12) direction.copy(TIME); else direction.normalize();
  const forward = lean ? THREE.MathUtils.clamp(lateral * .3, 1, 8) : 0;
  const third = turn.clone().sub(a).divideScalar(3);
  const sweep = new THREE.CubicBezierCurve3(a.clone(), a.clone().add(third).addScaledVector(TIME, forward), turn.clone().sub(third), turn);
  // .55 of the corner size approximates a circular quarter turn.
  const corner = new THREE.CubicBezierCurve3(turn.clone(), turn.clone().addScaledVector(approach, size * .55), join.clone().addScaledVector(direction, -size * .55), join);
  const run = new THREE.LineCurve3(join.clone(), end);
  if (size < 1e-4) return { sweep, corner, run, splits: [1, 1] };
  // Ribbon vertices are spaced evenly in the parameter, so short pieces get a minimum share.
  const lengths = [turn.distanceTo(a), size * 1.6, join.distanceTo(end)], total = lengths[0] + lengths[1] + lengths[2];
  const runShare = Math.max(lengths[2] / total, .1), cornerShare = Math.max(lengths[1] / total, .2);
  const start = Math.max(.4, 1 - runShare - cornerShare);
  return { sweep, corner, run, splits: [start, Math.max(start, 1 - runShare)] };
}

/** The ribbon point at parameter t, matching the vertex shader. */
export function branchPoint(path: BranchPath, t: number, target = new THREE.Vector3()) {
  const [corner, run] = path.splits;
  if (t <= corner) return path.sweep.getPoint(t / Math.max(corner, 1e-4), target);
  if (t <= run) return path.corner.getPoint((t - corner) / Math.max(run - corner, 1e-4), target);
  return path.run.getPoint((t - run) / Math.max(1 - run, 1e-4), target);
}

/** Screen-width ribbons that grow out of the parent's trail color, carry the relationship color, and hand off to the child's trail. */
export class ForkLinks {
  readonly group = new THREE.Group();
  private progress: THREE.InstancedBufferAttribute;

  constructor(private links: Link[], uniforms: Record<string, THREE.IUniform>, selected = false) {
    this.group.userData.kind = 'relationship';
    const strip = new THREE.PlaneGeometry(1, 2, 96, 1);
    const geometry = new THREE.InstancedBufferGeometry();
    geometry.index = strip.index; geometry.attributes = strip.attributes; geometry.instanceCount = links.length;
    const points = (pick: (path: BranchPath) => THREE.Vector3) => Float32Array.from(links.flatMap(link => pick(link.path).toArray()));
    // Splits ride in the w of the first two control points to stay within vertex attribute limits.
    geometry.setAttribute('a', new THREE.InstancedBufferAttribute(Float32Array.from(links.flatMap(({ path }) => [...path.sweep.v0.toArray(), path.splits[0]])), 4));
    geometry.setAttribute('b', new THREE.InstancedBufferAttribute(Float32Array.from(links.flatMap(({ path }) => [...path.sweep.v1.toArray(), path.splits[1]])), 4));
    geometry.setAttribute('c', new THREE.InstancedBufferAttribute(points(path => path.sweep.v2), 3));
    geometry.setAttribute('d', new THREE.InstancedBufferAttribute(points(path => path.sweep.v3), 3));
    geometry.setAttribute('e', new THREE.InstancedBufferAttribute(points(path => path.corner.v1), 3));
    geometry.setAttribute('f', new THREE.InstancedBufferAttribute(points(path => path.corner.v2), 3));
    geometry.setAttribute('g', new THREE.InstancedBufferAttribute(points(path => path.corner.v3), 3));
    geometry.setAttribute('h', new THREE.InstancedBufferAttribute(points(path => path.run.v2), 3));
    geometry.setAttribute('color', new THREE.InstancedBufferAttribute(Float32Array.from(links.flatMap(link => link.color.toArray())), 3));
    geometry.setAttribute('fromColor', new THREE.InstancedBufferAttribute(Float32Array.from(links.flatMap(link => (link.from ?? link.color).toArray())), 3));
    geometry.setAttribute('toColor', new THREE.InstancedBufferAttribute(Float32Array.from(links.flatMap(link => (link.to ?? link.color).toArray())), 3));
    this.progress = new THREE.InstancedBufferAttribute(new Float32Array(links.length), 1).setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('reveal', this.progress);
    const ribbon = new THREE.Mesh(geometry, new THREE.ShaderMaterial({
      uniforms: { uHeadX: { value: 1e9 }, ...uniforms, uIntensity: { value: selected ? 1.15 : .65 } },
      vertexColors: true, transparent: true, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending,
      vertexShader: `attribute vec4 a,b; attribute vec3 c,d,e,f,g,h,fromColor,toColor; attribute float reveal; uniform float uPixelScale,uPixelRatio;
        varying vec3 vColor,vFrom,vTo; varying float vAcross,vAlong,vReveal,vT,vX; varying vec2 vSplits;
        vec3 bezier(vec3 p0, vec3 p1, vec3 p2, vec3 p3, float t) { float s=1.-t; return s*s*s*p0+3.*s*s*t*p1+3.*s*t*t*p2+t*t*t*p3; }
        vec3 path(float t) {
          if(t<=a.w) return bezier(a.xyz,b.xyz,c,d,t/max(a.w,1e-4));
          if(t<=b.w) return bezier(d,e,f,g,(t-a.w)/max(b.w-a.w,1e-4));
          return mix(g,h,(t-b.w)/max(1.-b.w,1e-4));
        }
        void main() {
          float t=uv.x*reveal; vec3 p=path(t);
          vec2 axis=(modelViewMatrix*vec4(path(min(1.,t+.001))-path(max(0.,t-.001)),0.)).xy;
          vec2 normal=length(axis)>.0001?normalize(vec2(-axis.y,axis.x)):vec2(0.,1.);
          vec4 mv=modelViewMatrix*vec4(p,1.);
          // Bud out of the parent's trail and narrow toward the child's trail through the corner.
          float taper=mix(.3,1.,smoothstep(0.,.15,t))*mix(1.,.45,smoothstep(a.w,b.w,t));
          mv.xy+=normal*position.y*max(.015,-mv.z/uPixelScale*5.5*uPixelRatio)*taper;
          gl_Position=projectionMatrix*mv; vColor=color; vFrom=fromColor; vTo=toColor; vAcross=position.y; vAlong=uv.x; vReveal=reveal; vT=t; vX=p.x; vSplits=vec2(a.w,b.w);
        }`,
      fragmentShader: `uniform float uIntensity,uContextFocus,uHeadX; varying vec3 vColor,vFrom,vTo; varying float vAcross,vAlong,vReveal,vT,vX; varying vec2 vSplits;
        void main() {
          // The hand-off never runs ahead of the child during playback.
          if(vReveal<=0. || (vT>vSplits.x && vX>uHeadX+.001)) discard;
          float core=exp(-vAcross*vAcross*100.), aura=exp(-vAcross*vAcross*4.)*(1.-smoothstep(.65,1.,abs(vAcross)));
          float distance=(1.-clamp(vAlong,0.,1.))*16.;
          float tip=exp(-distance*distance)*max(0.,sin(vReveal*3.14159));
          vec3 base=mix(mix(vFrom,vColor,smoothstep(0.,.25,vT)),vTo,smoothstep(vSplits.x-.12,vSplits.y,vT));
          vec3 tint=mix(base,vec3(1.),tip*.18);
          // Fade along the child's trail so the trail takes over without a seam.
          float handoff=1.-smoothstep(vSplits.y,1.,vT);
          float alpha=(core*.8+aura*.24+tip*aura*.7)*handoff*smoothstep(0.,.04,vReveal)*uIntensity*mix(1.,.16,uContextFocus);
          gl_FragColor=vec4(tint*(1.2+tip),alpha);
        }`,
    }));
    ribbon.frustumCulled = false; this.group.add(ribbon);
  }

  update(reveals: Float32Array, elapsed = Infinity) {
    this.links.forEach((link, index) => this.progress.setX(index, reveals[link.child] * (Number.isFinite(elapsed) ? THREE.MathUtils.smoothstep(elapsed - (link.delay || 0), 0, .4) : 1)));
    this.progress.needsUpdate = true;
  }

  samples() { return Array.from(this.progress.array).slice(0, 32); }
}
