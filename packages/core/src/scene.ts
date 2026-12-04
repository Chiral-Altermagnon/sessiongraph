import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { SceneRenderPass } from './scene-render-pass';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { SMAAPass } from 'three/addons/postprocessing/SMAAPass.js';
import { connectionPositions, hash, headPosition, orbPosition, progressX, timeX } from './layout';
import { monthTicks } from './month-ticks';
import { cometTrails } from './comet-trails';
import { ForkLinks, branchPath } from './fork-links';
import { Constellations, type SimilarityLink } from './constellations';

/** Similarity links shown on an idle graph in the default Highlights mode. */
const HIGHLIGHTS = 32;
import { orbArrivals } from './orb-arrivals';
import { SceneParticles } from './scene-particles';
import { graphFamily } from './particle-motion';
import { overviewTurn } from './playback';
import { focusArea } from './focus-area';
import { spiralPosition, spiralTangent } from './spiral';
import { createNodeMaterial, nodeColor, nodeEmphasisShader } from './node-appearance';
import { DEFAULT_PREFERENCES, motionEnabled, type Preferences } from './preferences';
import type { Graph, GraphNode } from './types';
import { isConversationMessage, type TimelineItem, type TimelineSummary } from './timeline';
import { ScreenGrid } from './screen-grid';
import { eventIcon } from './event-icons';

type Label = { element: HTMLDivElement; point: THREE.Vector3; priority?: boolean; month?: boolean; constellation?: boolean; visible?: boolean; transform?: string; x?: number; y?: number };
const gridY = -105, gridDepth = 70;
// Look back along time (+X) from the recent end: new branches in front,
// older sessions receding to screen right.
const heroOverviewYaw = THREE.MathUtils.degToRad(132);
const heroOverviewElevation = THREE.MathUtils.degToRad(9);
const heroOverviewTime = .69;

function clearGroup(group: THREE.Group) {
  group.traverse((object) => {
    const drawable = object as THREE.Mesh;
    if (object instanceof THREE.InstancedMesh) object.dispose();
    drawable.geometry?.dispose();
    if (drawable.material) {
      const materials = Array.isArray(drawable.material) ? drawable.material : [drawable.material];
      materials.forEach((material) => material.dispose());
    }
  });
  group.clear();
}

export class TimelineScene {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(45, 1, 0.1, 2500);
  private controls: OrbitControls;
  private composer: EffectComposer;
  private scenePass: SceneRenderPass;
  private bloom: UnrealBloomPass;
  private smaa: SMAAPass;
  private dirty = true;
  private cameraDirty = true;
  private cameraSettlesAt = 0;
  private graphGroup = new THREE.Group();
  private selectionGroup = new THREE.Group();
  private labels: Label[] = [];
  private labelLayer: HTMLDivElement;
  private graph: Graph = { nodes: [], edges: [], lanes: [], start: 0, end: 0 };
  private nodeMesh?: THREE.InstancedMesh<THREE.SphereGeometry, THREE.MeshBasicMaterial>;
  private nodeByID = new Map<string, GraphNode>();
  private nodeIndices = new Map<string, number>();
  private focusUniforms = { uSelected: { value: -1 }, uHovered: { value: -1 }, uFocus: { value: 0 }, uFamilyTime: { value: 0 } };
  private familyDepth?: THREE.InstancedBufferAttribute;
  private familyGlowDepth?: THREE.BufferAttribute;
  private selectionBorn = 0;
  private particles = new SceneParticles();
  private raycaster = new THREE.Raycaster();
  private nodeGrid = new ScreenGrid<{ index: number; x: number; y: number }>();
  private markerGrid = new ScreenGrid<{ index: number; x: number; y: number }>();
  private pickingDirty = true;
  private pickingView = new THREE.Matrix4();
  private pickingProjection = new THREE.Matrix4();
  private pickMesh?: THREE.Mesh<THREE.SphereGeometry, THREE.MeshBasicMaterial>;
  private pickMatrix = new THREE.Matrix4();
  private pickHits: THREE.Intersection[] = [];
  private width = 1;
  private height = 1;
  private pointer = new THREE.Vector2();
  private pointerDown = new THREE.Vector2();
  private pointerID: number | null = null;
  private pointerDragged = false;
  private selected: string | null = null;
  private hovered: string | null = null;
  private cutoff = 1;
  private clipPlane = new THREE.Plane(new THREE.Vector3(-1, 0, 0), 151);
  private motion = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  private suspended = false;
  private frame = 0;
  private resizeObserver: ResizeObserver;
  private targetPosition?: THREE.Vector3;
  private targetLook?: THREE.Vector3;
  private frameTrails: { start: number; end: THREE.Vector3 }[] = [];
  private framePoint = new THREE.Vector3();
  private manualFraming = false;
  private playing = false;
  private playbackPath?: THREE.CatmullRomCurve3;
  private playbackRadii: number[] = [];
  private playbackSphere = new THREE.Spherical();
  private playbackFocus = new THREE.Vector3();
  private playbackOffset = new THREE.Vector3();
  private playbackOutro: number | null = null;
  private playbackOrbit?: { theta: number; phi: number; radius: number; focus: THREE.Vector3; incomingTurnsPerSecond: number };
  private playbackYawSpeed = 0;
  private captureDistanceScale = 1;
  private glowMaterial?: THREE.ShaderMaterial;
  private glowPositions?: THREE.BufferAttribute;
  private time = 0;
  private previousFrame = performance.now();
  private nodeReveal = new Float32Array();
  private nodeBorn = new Float64Array();
  private arrivals?: ReturnType<typeof orbArrivals>;
  private comets?: ReturnType<typeof cometTrails>;
  private selectedComets?: ReturnType<typeof cometTrails>;
  private links?: ForkLinks;
  private selectedLinks?: ForkLinks;
  /** Similarity arcs: never recorded ancestry. Inputs are kept so filters and refreshes rebuild them. */
  private constellation?: Constellations;
  private constellationRequest?: { id: string; items: { id: string; score: number; title: string }[] };
  private constellationBorn = 0;
  private constellationFrame = 0;
  private strongLinks?: Constellations;
  private strongPairs: [string, string, number][] = [];
  /** Pointer and click state for similarity arcs, by session pair so rebuilds keep it. */
  private hoveredLink: SimilarityLink | null = null;
  private activeLink: Pick<SimilarityLink, 'from' | 'to'> | null = null;
  private headDirection = new THREE.Vector3();
  private revealAttribute?: THREE.BufferAttribute;
  private revealsActive = false;
  private graphBorn = 0;
  private eventMarkers: { item: TimelineSummary; position: THREE.Vector3 }[] = [];
  private selectedEvent: string | null = null;
  private focusedEvent?: TimelineSummary;
  private focusedSession: string | null = null;
  private eventIcons: { element: HTMLDivElement; marker: number; visible: boolean; transform: string }[] = [];
  private iconPoint = new THREE.Vector3();
  private markerUniforms = { uPixelRatio: { value: 1 }, uSelected: { value: -1 }, uHovered: { value: -1 } };
  private lineUniforms = { uCutoff: { value: 160 }, uReveal: { value: 1 } };
  private preferences: Preferences = { ...DEFAULT_PREFERENCES };
  private trailUniforms = { uTrailTime: { value: 0 }, uTrailFlow: { value: 0 }, uTrailSpeed: { value: .5 }, uTrailOpacity: { value: 1 } };
  private cometUniforms = { uHeadX: { value: 150 }, uPixelScale: { value: 1000 }, uNodeScale: { value: 1 } };
  private stars?: THREE.Points;
  private transform = new THREE.Object3D();
  private onSelect: (id: string | null) => void;
  private onHover: (node: GraphNode | null, x: number, y: number) => void;
  private onEvent: (id: string) => void;
  private onEventHover: (item: TimelineSummary | null, count: number, x: number, y: number) => void;
  private onLinkHover?: (link: SimilarityLink | null, x: number, y: number) => void;
  private onLink?: (link: SimilarityLink) => void;

  constructor(private container: HTMLElement, callbacks: {
    onSelect: (id: string | null) => void;
    onHover: (node: GraphNode | null, x: number, y: number) => void;
    onPlaybackInterrupt: () => void;
    onEvent: (id: string) => void;
    onEventHover: (item: TimelineSummary | null, count: number, x: number, y: number) => void;
    /** Similarity arcs are interactive only when these are provided. */
    onLinkHover?: (link: SimilarityLink | null, x: number, y: number) => void;
    onLink?: (link: SimilarityLink) => void;
  }, private options: { manual?: boolean; panels?: HTMLElement[]; focusTop?: number; transparent?: boolean; boundedCamera?: boolean } = {}) {
    this.onSelect = callbacks.onSelect;
    this.onHover = callbacks.onHover;
    this.onEvent = callbacks.onEvent;
    this.onEventHover = callbacks.onEventHover;
    this.onLinkHover = callbacks.onLinkHover;
    this.onLink = callbacks.onLink;
    // Only a fullscreen output triangle reaches the canvas; geometry AA is offscreen.
    this.renderer = new THREE.WebGLRenderer({ antialias: false, alpha: true, powerPreference: 'high-performance' });
    // Supersample thin filaments on 1x displays; cap retina rendering at 2x.
    this.renderer.setPixelRatio(Math.min(Math.max(devicePixelRatio, 1.5), 2));
    this.renderer.localClippingEnabled = true;
    // Linear background stays below bloom and matches the dark surrounding UI.
    this.renderer.setClearColor(options.transparent ? 0 : new THREE.Color().setRGB(0.001, 0.0017, 0.0024), options.transparent ? 0 : 1);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.domElement.setAttribute('aria-label', 'Interactive 3D session timeline. Drag to orbit, scroll to zoom. Sessions are also available in the list.');
    this.renderer.domElement.tabIndex = 0;
    container.append(this.renderer.domElement);
    this.labelLayer = document.createElement('div');
    this.labelLayer.className = 'scene-labels';
    this.labelLayer.dataset.motion = String(this.motion);
    container.append(this.labelLayer);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.065;
    this.controls.rotateSpeed = 0.5;
    this.controls.zoomSpeed = 0.8;
    // Wheel/touch handlers update OrbitControls before the animation frame.
    // A second update() can return false even though the camera has moved.
    this.controls.addEventListener('change', () => { this.cameraDirty = true; });
    this.controls.addEventListener('start', () => {
      this.manualFraming = true;
      this.targetPosition = undefined; this.targetLook = undefined;
      this.focusedSession = null;
      if (this.playing) callbacks.onPlaybackInterrupt();
    });
    this.camera.position.set(20, 70, 320);
    this.scene.add(this.graphGroup, this.selectionGroup, this.particles.group);
    // Resolve geometry MSAA once, before the single-sample effects pipeline.
    // Three's SMAA operates in linear color, before the final output transform.
    const samples = Math.min(2, this.renderer.capabilities.maxSamples);
    const renderTarget = new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.HalfFloatType,
      depthBuffer: samples === 0,
    });
    this.composer = new EffectComposer(this.renderer, renderTarget);
    this.scenePass = new SceneRenderPass(this.scene, this.camera);
    this.scenePass.setSamples(samples);
    this.composer.addPass(this.scenePass);
    this.bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.23, 0.4, 0.9);
    // The blur pyramid is fullscreen image processing, with no depth testing.
    for (const target of [this.bloom.renderTargetBright, ...this.bloom.renderTargetsHorizontal, ...this.bloom.renderTargetsVertical]) target.depthBuffer = false;
    this.composer.addPass(this.bloom);
    this.smaa = new SMAAPass();
    this.composer.addPass(this.smaa);
    const output = new OutputPass();
    if (options.transparent) {
      // Bloom writes opaque black around its glow. Reconstruct coverage from
      // the final display color for the browser's premultiplied-alpha canvas.
      output.material.fragmentShader = `#define main outputColor\n${output.material.fragmentShader}\n#undef main
        void main() {
          outputColor();
          gl_FragColor.a = max(gl_FragColor.r, max(gl_FragColor.g, gl_FragColor.b));
        }`;
    }
    this.composer.addPass(output);
    // SMAA lookup images are embedded in the module and decode asynchronously.
    // r180 renamed these fields before the corresponding typings were updated.
    const lookups = this.smaa as SMAAPass & { _areaTexture?: THREE.Texture; _searchTexture?: THREE.Texture };
    for (const texture of [lookups._areaTexture ?? lookups.areaTexture, lookups._searchTexture ?? lookups.searchTexture]) {
      texture?.image?.addEventListener('load', () => { this.dirty = true; }, { once: true });
    }
    this.addStars();
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.renderer.domElement.addEventListener('pointermove', this.pointerMove);
    this.renderer.domElement.addEventListener('pointerdown', this.pointerStart);
    this.renderer.domElement.addEventListener('pointerup', this.pointerEnd);
    this.renderer.domElement.addEventListener('pointercancel', () => { this.pointerID = null; });
    this.renderer.domElement.addEventListener('pointerleave', this.pointerLeave);
    this.renderer.domElement.addEventListener('webglcontextlost', this.contextLost);
    this.resize();
    if (!options.manual) this.animate();
  }

  private contextLost = (event: Event) => {
    event.preventDefault();
    this.container.dispatchEvent(new CustomEvent('scene-error', { detail: 'The graphics context was lost. Reload to restore the 3D view; the session list is still available.' }));
  };

  private addStars() {
    const positions: number[] = [];
    for (let i = 0; i < 280; i++) positions.push((hash(`sx${i}`) - 0.5) * 1100, (hash(`sy${i}`) - 0.5) * 700, -120 - hash(`sz${i}`) * 500);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    this.stars = new THREE.Points(geometry, new THREE.PointsMaterial({ color: '#7b9fa9', size: 0.4, transparent: true, opacity: 0.18, sizeAttenuation: true }));
    this.scene.add(this.stars);
  }

  applyPreferences(values: Preferences) {
    const previous = this.preferences;
    this.preferences = { ...values };
    this.particles.configure(values);
    const motion = motionEnabled(values, matchMedia('(prefers-reduced-motion: reduce)').matches);
    if (motion !== this.motion) this.setMotion(motion);
    if (values.quality !== previous.quality) {
      const samples = values.quality === 'performance' ? 0 : Math.min(values.quality === 'high' ? 4 : 2, this.renderer.capabilities.maxSamples);
      this.scenePass.setSamples(samples);
      // With MSAA off, render geometry directly into the composer's input.
      for (const target of [this.composer.renderTarget1, this.composer.renderTarget2]) {
        target.depthBuffer = samples === 0; target.dispose();
      }
      this.smaa.enabled = values.quality !== 'performance';
      this.resize();
    }
    this.bloom.strength = values.bloom / 100; this.bloom.enabled = values.quality !== 'performance' && values.bloom > 0;
    if (this.stars) this.stars.visible = values.stars;
    this.labelLayer.hidden = !values.labels;
    this.trailUniforms.uTrailOpacity.value = values.trailOpacity / 42;
    this.trailUniforms.uTrailSpeed.value = values.trailSpeed / 100;
    this.cometUniforms.uNodeScale.value = values.nodeScale / 100;
    for (const group of [this.graphGroup, this.selectionGroup]) for (const object of group.children) {
      if (object.userData.kind === 'lifetime') object.visible = values.trails === 'all' || (values.trails === 'selected' && group === this.selectionGroup);
      if (object.userData.kind === 'relationship') object.visible = values.relationships;
    }
    const markers = this.selectionGroup.getObjectByName('event-markers'); if (markers) markers.visible = values.messageDots;
    if (values.constellations !== previous.constellations) { this.buildStrongLinks(); this.buildConstellation(); }
    if (this.nodeMesh && previous.nodeScale !== values.nodeScale) { this.nodeMesh.boundingSphere = null; this.revealsActive = true; }
    if (previous.messageDots !== values.messageDots) this.revealsActive = true;
    this.dirty = true;
  }

  setGraph(graph: Graph, fit = false, preserve = false) {
    const births = preserve ? new Map(this.graph.nodes.map((node, index) => [node.session.id, this.nodeBorn[index]])) : undefined;
    this.pickingDirty = true;
    this.dirty = true;
    clearGroup(this.graphGroup);
    clearGroup(this.selectionGroup);
    this.eventMarkers = [];
    this.eventIcons = [];
    this.labels = [];
    this.labelLayer.replaceChildren();
    this.graph = graph;
    this.particles.setGraph(graph);
    if (!preserve || !this.playing) { this.playbackPath = undefined; this.playbackRadii = []; }
    this.nodeByID = new Map(graph.nodes.map((node) => [node.session.id, node]));
    this.nodeIndices = new Map(graph.nodes.map((node, index) => [node.session.id, index]));
    this.focusUniforms.uSelected.value = this.selected ? this.nodeIndices.get(this.selected) ?? -1 : -1;
    this.focusUniforms.uHovered.value = -1;
    this.hovered = null;
    this.nodeMesh = undefined;
    this.pickMesh = undefined;
    this.glowMaterial = undefined;
    this.glowPositions = undefined;
    this.arrivals = undefined; this.links = undefined; this.selectedLinks = undefined; this.constellation = undefined; this.strongLinks = undefined;
    this.comets = undefined; this.selectedComets = undefined;
    this.graphBorn = preserve ? this.time - 1 : this.time;
    this.nodeBorn = Float64Array.from(graph.nodes, node => births?.get(node.session.id) ?? NaN);
    this.nodeReveal = new Float32Array(graph.nodes.length);
    this.revealsActive = this.motion && graph.nodes.length > 0;
    this.familyDepth = undefined; this.familyGlowDepth = undefined;
    if (!graph.nodes.length) return;
    const geometry = new THREE.SphereGeometry(1, 32, 20);
    const indices = Float32Array.from(graph.nodes, (_, index) => index);
    geometry.setAttribute('nodeIndex', new THREE.InstancedBufferAttribute(indices, 1));
    const familyDepths = new Float32Array(graph.nodes.length).fill(-1);
    this.familyDepth = new THREE.InstancedBufferAttribute(familyDepths, 1).setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('familyDepth', this.familyDepth);
    const mesh = new THREE.InstancedMesh(geometry, createNodeMaterial(this.focusUniforms), graph.nodes.length);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    const transform = new THREE.Object3D();
    const glowPositions: number[] = [], glowColors: number[] = [], glowSizes: number[] = [];
    graph.nodes.forEach((node, index) => {
      transform.position.fromArray(node.position);
      transform.scale.setScalar(node.radius * this.preferences.nodeScale / 100);
      transform.updateMatrix();
      mesh.setMatrixAt(index, transform.matrix);
      const color = nodeColor(node);
      mesh.setColorAt(index, color);
      glowPositions.push(...node.position);
      glowColors.push(...color.toArray());
      glowSizes.push(node.radius * 11);
    });
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    this.nodeMesh = mesh;
    this.pickMesh = new THREE.Mesh(geometry, mesh.material);
    this.graphGroup.add(mesh);
    const glowGeometry = new THREE.BufferGeometry();
    this.glowPositions = new THREE.Float32BufferAttribute(glowPositions, 3).setUsage(THREE.DynamicDrawUsage);
    glowGeometry.setAttribute('position', this.glowPositions);
    glowGeometry.setAttribute('color', new THREE.Float32BufferAttribute(glowColors, 3));
    glowGeometry.setAttribute('size', new THREE.Float32BufferAttribute(glowSizes, 1));
    glowGeometry.setAttribute('nodeIndex', new THREE.BufferAttribute(indices, 1));
    this.familyGlowDepth = new THREE.BufferAttribute(familyDepths, 1).setUsage(THREE.DynamicDrawUsage);
    glowGeometry.setAttribute('familyDepth', this.familyGlowDepth);
    this.revealAttribute = new THREE.BufferAttribute(this.nodeReveal, 1).setUsage(THREE.DynamicDrawUsage);
    glowGeometry.setAttribute('reveal', this.revealAttribute);
    this.glowMaterial = new THREE.ShaderMaterial({
      uniforms: { ...this.focusUniforms, uCutoff: { value: 151 }, uScale: { value: this.container.clientHeight * this.renderer.getPixelRatio() * 0.9 }, uGlowSize: { value: 1 }, uGlowIntensity: { value: 1 } },
      vertexShader: `${nodeEmphasisShader}
        attribute float size; attribute float reveal; varying vec3 vColor; varying float vVisible; uniform float uScale; uniform float uCutoff; uniform float uGlowSize;
        void main() { vColor = color; vVisible = reveal; vNodeEmphasis = nodeEmphasis(); vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_PointSize = clamp(size * uGlowSize * uScale / max(.1,-mv.z), 2.0, 100.0); gl_Position = projectionMatrix * mv; }`,
      fragmentShader: `varying vec3 vColor; varying float vVisible; varying float vNodeEmphasis; uniform float uGlowIntensity;
        void main() { float d = length(gl_PointCoord - .5) * 2.0; if (d > 1.0) discard;
         float a = pow(max(0., 1.0 - d), 3.1) * .25 * uGlowIntensity * vVisible * vNodeEmphasis; gl_FragColor = vec4(vColor * 1.15, a); }`,
      vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    });
    const glows = new THREE.Points(glowGeometry, this.glowMaterial); glows.frustumCulled = false;
    this.graphGroup.add(glows);
    this.arrivals = orbArrivals(graph.nodes, this.glowPositions.array as Float32Array, this.nodeReveal, { ...this.focusUniforms, ...this.cometUniforms, uPixelRatio: this.markerUniforms.uPixelRatio });
    this.graphGroup.add(this.arrivals.mesh);

    this.comets = this.addComets(graph.nodes, this.graphGroup);
    graph.lanes.forEach((lane, index) => {
      const firstX = Math.min(...lane.nodes.map((node) => node.startPosition[0]));
      if (index < 12) this.addLabel(lane.label, new THREE.Vector3(firstX - 4, lane.y + 8, lane.z), lane.color);
    });

    this.links = this.addForks(graph.edges, this.graphGroup);
    this.buildStrongLinks();

    // Time reference marks sit below the main trunk, with real linear spacing.
    const gridPositions: number[] = [], gridColors: number[] = [];
    const months = monthTicks(graph);
    const gridColor = new THREE.Color('#314149');
    const marks = months.length > 1 ? months.map(tick => tick.x) : Array.from({ length: 9 }, (_, i) => progressX(i / 8, graph));
    for (const x of marks) {
      this.appendSegments([new THREE.Vector3(x, gridY, -gridDepth), new THREE.Vector3(x, gridY, gridDepth)], gridColor, gridPositions, gridColors);
    }
    for (const { x, label } of months) {
      if (months.length === 1 && x !== marks[0]) this.appendSegments([new THREE.Vector3(x, gridY, -gridDepth), new THREE.Vector3(x, gridY, gridDepth)], gridColor, gridPositions, gridColors);
      this.addLabel(label, new THREE.Vector3(x, gridY, gridDepth), '#9ab9b3', false, true);
    }
    this.addLines(gridPositions, gridColors, 0.23);
    this.setCutoff(this.cutoff);
    if (this.selected) this.select(this.selected);
    if (fit) this.reset();
  }

  private appendSegments(points: THREE.Vector3[], color: THREE.Color, positions: number[], colors: number[]) {
    for (let i = 1; i < points.length; i++) {
      positions.push(...points[i - 1].toArray(), ...points[i].toArray());
      colors.push(color.r, color.g, color.b, color.r, color.g, color.b);
    }
  }

  private addComets(nodes: GraphNode[], group: THREE.Group) {
    const selected = group === this.selectionGroup;
    const trails = cometTrails(nodes, {
      ...this.trailUniforms, ...this.cometUniforms,
      uGraphReveal: this.lineUniforms.uReveal,
      uContextFocus: selected ? { value: 0 } : this.focusUniforms.uFocus,
    }, this.nodeIndices, selected);
    trails.group.visible = this.preferences.trails === 'all' || (selected && this.preferences.trails === 'selected');
    trails.update(this.nodeReveal); group.add(trails.group); return trails;
  }

  private drawnRadius(node: GraphNode) {
    const reveal = this.nodeReveal[this.nodeIndices.get(node.session.id)!] ?? 1;
    return node.radius * this.preferences.nodeScale / 100 * reveal;
  }

  private orbCenter(node: GraphNode): [number, number, number] {
    const frontier = progressX(this.cutoff, this.graph), x = headPosition(node, frontier)[0], point = spiralPosition(node, x);
    const view = this.camera.matrixWorldInverse.elements;
    const depth = -(view[2] * point[0] + view[6] * point[1] + view[10] * point[2] + view[14]);
    const pixelSize = Math.max(.001, depth) * 2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)) / (this.height * this.camera.zoom);
    // A screen-sized gap keeps even a selected 12px message dot outside the
    // sphere at every zoom. Offset in the view plane along projected time.
    const gap = this.selected === node.session.id && this.preferences.messageDots ? Math.max(.06, pixelSize * 8) : .02;
    const tangent = spiralTangent(node, x);
    const dx = view[0] * tangent[0] + view[4] * tangent[1] + view[8] * tangent[2];
    const dy = view[1] * tangent[0] + view[5] * tangent[1] + view[9] * tangent[2];
    const direction = this.headDirection.set(dx, dy, 0);
    if (direction.lengthSq() < .0001) direction.set(1, 0, 0);
    direction.normalize().applyQuaternion(this.camera.quaternion);
    const center = orbPosition(node, frontier, this.drawnRadius(node), gap, direction.toArray());
    center[1] += point[1] - node.position[1]; center[2] += point[2] - node.position[2];
    return center;
  }

  private buildPlaybackPath() {
    this.playbackPath = undefined;
    this.playbackRadii = [];
    if (!this.graph.nodes.length) return;
    const points = this.graph.nodes.flatMap((node) => [new THREE.Vector3(...node.position), new THREE.Vector3(...node.startPosition)]);
    const overview = new THREE.Box3().setFromPoints(points).getBoundingSphere(new THREE.Sphere());
    if (this.options.boundedCamera) overview.center.x = progressX(heroOverviewTime, this.graph);
    const centers: THREE.Vector3[] = [];
    const span = Math.max(1, progressX(1, this.graph) - progressX(0, this.graph));
    // Sample the activity frontier once per graph. Recency-weighted framing
    // follows spawning clusters, with a small look-ahead to prepare for branches.
    // The spline and per-frame damping prevent individual nodes jerking the view.
    for (let step = 0; step <= 100; step++) {
      const progress = step / 100, frontier = progressX(progress, this.graph);
      const center = new THREE.Vector3(), bounds = new THREE.Box3();
      let total = 0;
      for (const node of this.graph.nodes) {
        if (node.startPosition[0] > frontier) continue;
        const point = new THREE.Vector3(...spiralPosition(node, headPosition(node, frontier)[0]));
        const distance = (point.x - frontier) * 300 / span;
        const weight = Math.exp(-(((distance + 6) / 24) ** 2));
        center.addScaledVector(point, weight); total += weight;
        if (distance >= -38 && distance <= 12) bounds.expandByPoint(point);
      }
      if (total > 0) center.divideScalar(total); else center.copy(overview.center);
      const cluster = bounds.isEmpty() ? new THREE.Sphere(center, 0) : bounds.getBoundingSphere(new THREE.Sphere());
      const radius = Math.max(50, cluster.radius + cluster.center.distanceTo(center));
      // Pull back gently for the closing wide shot as the last nodes arrive.
      const outro = this.options.boundedCamera ? THREE.MathUtils.smoothstep(progress, .72, .95) : THREE.MathUtils.smoothstep(progress, .86, 1);
      center.lerp(overview.center, outro);
      centers.push(center);
      this.playbackRadii.push(THREE.MathUtils.lerp(radius, overview.radius + 20, outro));
    }
    this.playbackPath = new THREE.CatmullRomCurve3(centers);
  }

  setPlaying(playing: boolean) {
    if (this.playing === playing) return;
    this.playing = playing;
    this.playbackOutro = null; this.playbackOrbit = undefined;
    this.playbackYawSpeed = 0;
    if (!playing) { this.playbackPath = undefined; this.playbackRadii = []; this.camera.clearViewOffset(); }
    if (playing) { this.focusedSession = null; this.camera.clearViewOffset(); }
    if (playing) this.manualFraming = false;
    if (playing && this.cutoff === 0) { this.nodeBorn.fill(NaN); this.nodeReveal.fill(0); this.revealsActive = true; }
    if (playing && this.motion) {
      if (!this.playbackPath) this.buildPlaybackPath();
      this.targetPosition = undefined; this.targetLook = undefined;
      this.playbackSphere.setFromVector3(this.camera.position.clone().sub(this.controls.target));
      this.framePlayback();
    }
    this.dirty = true;
  }

  setPlaybackOutro(progress: number | null) {
    const value = progress === null ? null : THREE.MathUtils.clamp(progress, 0, 1);
    if (value === this.playbackOutro) return;
    if (value !== null && this.playbackOutro === null) {
      this.playbackSphere.setFromVector3(this.camera.position.clone().sub(this.controls.target));
      this.playbackOrbit = { theta: this.playbackSphere.theta, phi: this.playbackSphere.phi, radius: this.playbackSphere.radius, focus: this.controls.target.clone(), incomingTurnsPerSecond: this.playbackYawSpeed / (2 * Math.PI) };
    }
    if (value === null) this.playbackOrbit = undefined;
    this.playbackOutro = value; this.dirty = true;
  }

  private animatePlaybackCamera(delta: number) {
    if (!this.playing || !this.motion || !this.playbackPath) return false;
    const verticalFov = THREE.MathUtils.degToRad(this.camera.fov) / 2;
    const framingFov = Math.min(verticalFov, Math.atan(Math.tan(verticalFov) * this.camera.aspect));
    if (this.playbackOutro !== null && this.playbackOrbit) {
      const orbit = this.playbackOrbit, progress = this.playbackOutro;
      // Unwrapped angles guarantee one whole turn; shortest-angle damping would
      // skip part of the orbit and keep drifting during the final hold.
      this.playbackSphere.theta = orbit.theta + overviewTurn(progress, orbit.incomingTurnsPerSecond) * Math.PI * 2;
      this.playbackSphere.phi = orbit.phi;
      this.playbackSphere.radius = orbit.radius;
      this.controls.target.copy(orbit.focus);
      this.playbackFocus.copy(this.controls.target);
      this.camera.position.copy(this.controls.target).add(this.playbackOffset.setFromSpherical(this.playbackSphere));
      return true;
    }
    this.playbackPath.getPoint(this.cutoff, this.playbackFocus);
    const sample = this.cutoff * (this.playbackRadii.length - 1);
    const first = Math.floor(sample), last = Math.min(first + 1, this.playbackRadii.length - 1);
    const radius = THREE.MathUtils.lerp(this.playbackRadii[first], this.playbackRadii[last], sample - first);
    // Frame the hero more tightly; video capture can independently bring the graph closer.
    const shotScale = this.options.boundedCamera ? .62 : .84;
    const distance = THREE.MathUtils.clamp(radius / Math.sin(framingFov) * shotScale, 110, 1100) * this.captureDistanceScale;
    // Sweep a half-turn around the activity frontier, ending on the far side.
    const turn = this.options.boundedCamera ? THREE.MathUtils.smoothstep(this.cutoff, 0, .96) : this.cutoff;
    const yaw = this.options.boundedCamera ? THREE.MathUtils.lerp(-.3, heroOverviewYaw, turn) : -.3 + turn * Math.PI;
    const elevation = (this.options.boundedCamera ? heroOverviewElevation : .16) + Math.sin(this.cutoff * Math.PI) * .12;
    const angle = Math.atan2(Math.sin(yaw - this.playbackSphere.theta), Math.cos(yaw - this.playbackSphere.theta));
    const yawStep = angle * -Math.expm1(-3 * delta);
    this.playbackSphere.theta += yawStep;
    if (delta > 0) this.playbackYawSpeed = yawStep / delta;
    this.playbackSphere.phi = THREE.MathUtils.damp(this.playbackSphere.phi, Math.PI / 2 - elevation, 1.5, delta);
    this.playbackSphere.radius = THREE.MathUtils.damp(this.playbackSphere.radius, distance, 1.25, delta);
    this.controls.target.lerp(this.playbackFocus, 1 - Math.exp(-2.1 * delta));
    this.camera.position.copy(this.controls.target).add(this.playbackOffset.setFromSpherical(this.playbackSphere));
    return true;
  }

  private addLines(positions: number[], colors: number[], opacity: number, group = this.graphGroup, kind = 'grid', times?: number[]) {
    if (!positions.length) return;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    if (times) geometry.setAttribute('timelineTime', new THREE.Float32BufferAttribute(times, 1));
    const material = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity, depthWrite: false, blending: THREE.AdditiveBlending, clippingPlanes: kind === 'grid' ? [this.clipPlane] : [] });
    material.onBeforeCompile = (shader) => {
      shader.uniforms.uTimelineCutoff = this.lineUniforms.uCutoff;
      shader.uniforms.uGraphReveal = this.lineUniforms.uReveal;
      shader.uniforms.uContextFocus = group === this.graphGroup ? this.focusUniforms.uFocus : { value: 0 };
      // A curved link is revealed at the recorded child start, not wherever its
      // decorative control points happen to bend across the time axis.
      shader.vertexShader = `${times ? 'attribute float timelineTime;' : ''} varying float vTimelineX;\n${shader.vertexShader}`.replace('#include <begin_vertex>', `#include <begin_vertex>\nvTimelineX = ${times ? 'timelineTime' : 'position.x'};`);
      shader.fragmentShader = `varying float vTimelineX; uniform float uTimelineCutoff; uniform float uGraphReveal; uniform float uContextFocus;\n${shader.fragmentShader}`.replace('#include <color_fragment>', `#include <color_fragment>\ndiffuseColor.a *= ${times ? 'step(vTimelineX, uTimelineCutoff)' : 'smoothstep(0.0, .6, uTimelineCutoff - vTimelineX)'} * uGraphReveal * mix(1.0, .16, uContextFocus);`);
    };
    material.customProgramCacheKey = () => kind;
    const lines = new THREE.LineSegments(geometry, material); lines.userData.kind = kind;
    lines.visible = kind !== 'relationship' || this.preferences.relationships;
    group.add(lines);
  }

  /** Leaves the parent's trail at the recorded attachment point and hands off to the child's own trail. */
  private branchPath(from: GraphNode, to: GraphNode, kind: Graph['edges'][number]['kind']) {
    const [a, b] = connectionPositions(from, to);
    const start = new THREE.Vector3(...spiralPosition(from, a[0])), end = new THREE.Vector3(...spiralPosition(to, b[0]));
    // Subagent links leave straight; forks peel forward out of the parent.
    return branchPath(start, end, (x) => new THREE.Vector3(...spiralPosition(to, x)), to.position[0], kind === 'fork');
  }

  private addForks(edges: Graph['edges'], group: THREE.Group, depths?: number[]) {
    if (!edges.length) return;
    const selected = group === this.selectionGroup;
    const links = new ForkLinks(edges.map((edge, index) => {
      const from = this.nodeByID.get(edge.from)!, to = this.nodeByID.get(edge.to)!;
      return { path: this.branchPath(from, to, edge.kind), child: this.nodeIndices.get(edge.to)!, delay: (depths?.[index] || 0) * .12, color: new THREE.Color(edge.kind === 'fork' ? '#edbc8d' : '#bda6ef'), from: nodeColor(from), to: nodeColor(to) };
    }), { uPixelScale: this.cometUniforms.uPixelScale, uPixelRatio: this.markerUniforms.uPixelRatio, uHeadX: this.cometUniforms.uHeadX, uContextFocus: selected ? { value: 0 } : this.focusUniforms.uFocus }, selected);
    links.group.visible = this.preferences.relationships;
    links.update(this.nodeReveal, selected && this.motion ? 0 : Infinity); group.add(links.group); return links;
  }

  private addLabel(text: string, point: THREE.Vector3, color: string, priority = false, month = false) {
    const element = document.createElement('div');
    element.className = priority ? 'scene-label selected-label' : month ? 'scene-label month-label' : 'scene-label';
    element.textContent = text;
    element.style.setProperty('--label-color', color);
    this.labelLayer.append(element);
    const label = { element, point, priority, month };
    if (priority) this.labels.unshift(label); else this.labels.push(label);
  }

  select(id: string | null) {
    this.pickingDirty = true;
    this.revealsActive = true;
    this.dirty = true;
    if (this.selected !== id) { this.selectedEvent = null; this.focusedEvent = undefined; }
    this.selected = id;
    this.selectionBorn = this.time;
    this.focusUniforms.uFamilyTime.value = this.preferences.relationships ? this.motion ? 0 : 1e6 : -1e6;
    if (this.familyDepth) { (this.familyDepth.array as Float32Array).fill(-1); this.familyDepth.needsUpdate = true; }
    if (this.familyGlowDepth) this.familyGlowDepth.needsUpdate = true;
    this.focusUniforms.uSelected.value = id ? this.nodeIndices.get(id) ?? -1 : -1;
    // Idle highlights step aside once a session is selected; its own matches take over.
    if (this.strongLinks) this.strongLinks.group.visible = this.preferences.constellations === 'all' || !id;
    clearGroup(this.selectionGroup);
    this.selectedLinks = undefined;
    this.selectedComets = undefined;
    this.eventMarkers = [];
    this.clearEventIcons();
    this.constellation = undefined;
    this.labels = this.labels.filter((label) => { if (label.priority || label.constellation) label.element.remove(); return !label.priority && !label.constellation; });
    const node = id ? this.nodeByID.get(id) : undefined;
    this.particles.select(node);
    if (!node) return;
    const family = graphFamily(this.graph, node.session.id);
    for (const [member, depth] of family.depths) this.familyDepth?.setX(this.nodeIndices.get(member)!, depth);
    const ring = new THREE.Mesh(new THREE.RingGeometry(node.radius * 1.45, node.radius * 1.55, 96), new THREE.MeshBasicMaterial({ color: '#e1fff4', side: THREE.DoubleSide, transparent: true, opacity: 0.65, depthTest: false }));
    ring.position.fromArray(this.orbCenter(node));
    ring.name = 'selection-ring';
    this.selectionGroup.add(ring);
    this.selectedComets = this.addComets([node], this.selectionGroup);
    this.selectedLinks = this.addForks(family.edges.map(item => item.edge), this.selectionGroup, family.edges.map(item => item.depth));
    this.addLabel(node.session.title.slice(0, 52), new THREE.Vector3(...node.position).add(new THREE.Vector3(0, 6, 0)), '#e6f3ef', true);
    if (this.constellationRequest?.id === id) this.buildConstellation(false);
    this.setCutoff(this.cutoff);
  }

  /** Similar sessions for the selected node (already filtered of recorded relationships). */
  setConstellations(id: string, items: { id: string; score: number; title: string }[]) {
    this.constellationRequest = { id, items };
    if (this.selected === id) this.buildConstellation();
  }
  /** Strong similar pairs across the library, drawn faintly when "All strong links" is chosen. */
  setStrongLinks(pairs: [string, string, number][]) { this.strongPairs = pairs; this.buildStrongLinks(); }

  private buildConstellation(animate = true) {
    if (this.constellation) { this.constellation.group.removeFromParent(); clearGroup(this.constellation.group); this.constellation = undefined; }
    this.labels = this.labels.filter((label) => { if (label.constellation) label.element.remove(); return !label.constellation; });
    this.dirty = true;
    const request = this.constellationRequest, from = this.selected ? this.nodeByID.get(this.selected) : undefined;
    if (!request || !from || request.id !== this.selected || this.preferences.constellations === 'off') return;
    const items = request.items.flatMap((item) => { const to = this.nodeByID.get(item.id); return to && to !== from ? [{ ...item, to }] : []; }).slice(0, 5);
    if (!items.length) return;
    this.constellation = new Constellations(items.map((item) => ({ from, to: item.to, score: item.score })),
      { uCutoff: this.lineUniforms.uCutoff, uPixelRatio: this.markerUniforms.uPixelRatio, uContextFocus: { value: 0 } }, 'selected');
    this.selectionGroup.add(this.constellation.group);
    this.pickingDirty = true; this.highlightLinks();
    if (animate) this.constellationBorn = this.time;
    items.forEach((item, index) => {
      this.addLabel(`${Math.round(item.score * 100)}% · ${item.title}`, this.constellation!.targets[index].clone().add(new THREE.Vector3(0, -3.5, 0)), '#7dffc4');
      // Place similarity labels right after the selected title so lane names yield to them.
      const label = this.labels.pop()!; label.constellation = true;
      this.labels.splice(this.labels.filter((other) => other.priority || other.constellation).length, 0, label);
    });
  }
  private buildStrongLinks() {
    if (this.strongLinks) { this.strongLinks.group.removeFromParent(); clearGroup(this.strongLinks.group); this.strongLinks = undefined; }
    this.dirty = true;
    const mode = this.preferences.constellations;
    if (mode === 'off' || !this.graph.nodes.length) return;
    // Cross-lane only: these show similar work in different places. Pairs arrive strongest first.
    const lane = new Map(this.graph.lanes.flatMap((item) => item.nodes.map((node) => [node.session.id, item.key] as const)));
    const candidates = this.strongPairs.flatMap(([a, b, score]) => {
      const from = this.nodeByID.get(a), to = this.nodeByID.get(b);
      return from && to && lane.get(a) !== lane.get(b) ? [{ from, to, score }] : [];
    });
    let links = candidates.slice(0, 600);
    if (mode === 'selected') {
      // Idle highlights: a stable, diverse set. Each session appears once, each pair of lanes at
      // most twice; near-identical copies (usually repeated automation) are skipped.
      const sessions = new Set<string>(), lanes = new Map<string, number>();
      links = [];
      for (const link of candidates) {
        const a = link.from.session.id, b = link.to.session.id, lanePair = [lane.get(a), lane.get(b)].sort().join('\0');
        if (link.score > .97 || sessions.has(a) || sessions.has(b) || (lanes.get(lanePair) ?? 0) >= 2) continue;
        sessions.add(a); sessions.add(b); lanes.set(lanePair, (lanes.get(lanePair) ?? 0) + 1); links.push(link);
        if (links.length === HIGHLIGHTS) break;
      }
    }
    if (!links.length) return;
    this.strongLinks = new Constellations(links, { uCutoff: this.lineUniforms.uCutoff, uPixelRatio: this.markerUniforms.uPixelRatio, uContextFocus: this.focusUniforms.uFocus }, mode === 'all' ? 'all' : 'highlights');
    this.strongLinks.group.visible = mode === 'all' || !this.selected;
    this.graphGroup.add(this.strongLinks.group);
    this.pickingDirty = true; this.highlightLinks();
  }

  setEvents(items: TimelineSummary[], refocus = false) {
    this.particles.events(items);
    this.pickingDirty = true;
    const old = this.selectionGroup.getObjectByName('event-markers');
    if (old) { clearGroup(old as THREE.Group); old.removeFromParent(); }
    this.eventMarkers = [];
    this.clearEventIcons();
    this.dirty = true;
    const node = this.selected ? this.nodeByID.get(this.selected) : undefined;
    if (!node) return;
    const positions: number[] = [];
    const shown = items.filter(item => isConversationMessage(item) || item.kind === 'commit');
    // A selected message may arrive before its marker snapshot finishes loading.
    if (this.focusedEvent && isConversationMessage(this.focusedEvent) && !shown.some((item) => item.id === this.focusedEvent!.id)) shown.push(this.focusedEvent);
    for (const item of shown) {
      if (item.time === null) continue;
      const x = timeX(item.time, this.graph);
      if (!Number.isFinite(x) || x < node.startPosition[0] || x > node.position[0]) continue;
      const position = new THREE.Vector3(...spiralPosition(node, x));
      this.eventMarkers.push({ item, position }); positions.push(...position.toArray());
    }
    if (!positions.length) return;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('markerIndex', new THREE.Float32BufferAttribute(this.eventMarkers.map((_, i) => i), 1));
    geometry.setAttribute('isCommit', new THREE.Float32BufferAttribute(this.eventMarkers.map(marker => Number(marker.item.kind === 'commit')), 1));
    this.markerUniforms.uPixelRatio.value = this.renderer.getPixelRatio();
    this.markerUniforms.uHovered.value = -1;
    this.selectEvent(this.selectedEvent);
    const uniforms = { uCutoff: this.lineUniforms.uCutoff, uTint: { value: new THREE.Color(node.color) }, ...this.markerUniforms };
    const vertexShader = `uniform float uPixelRatio; uniform float uPointScale; uniform float uSelected; uniform float uHovered; attribute float markerIndex; attribute float isCommit; varying float vCommit; varying float vTimeX; varying float vActive;
      void main() { vCommit = isCommit; vTimeX = position.x; vActive = float(abs(markerIndex-uSelected)<.1 || abs(markerIndex-uHovered)<.1); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); gl_PointSize = mix(7.5,12.0,max(vActive,vCommit*.5)) * uPixelRatio * uPointScale; }`;
    const material = new THREE.ShaderMaterial({
      uniforms: { ...uniforms, uPointScale: { value: 1 } },
      transparent: true, depthWrite: false, depthTest: false,
      vertexShader,
      fragmentShader: `uniform float uCutoff; uniform vec3 uTint; varying float vTimeX; varying float vActive; varying float vCommit;
        void main() { float d = length(gl_PointCoord - .5) * 2.0; if (d > 1.0 || vTimeX > uCutoff) discard;
         gl_FragColor = vec4(mix(mix(vec3(1.0), uTint, .08), vec3(1.0,.66,.2),vCommit) * (1.5 + vActive * .3), 1.0 - smoothstep(.55, 1.0, d)); }`,
    });
    const group = new THREE.Group(); group.name = 'event-markers'; group.visible = this.preferences.messageDots;
    // Draw all soft auras before the white cores so neighboring halos cannot
    // wash out their centers. This also works with postprocessing bloom disabled.
    const aura = new THREE.Points(geometry.clone(), new THREE.ShaderMaterial({
      uniforms: { ...uniforms, uPointScale: { value: 3 } },
      transparent: true, depthWrite: false, depthTest: false, blending: THREE.AdditiveBlending,
      vertexShader,
      fragmentShader: `uniform float uCutoff; uniform vec3 uTint; varying float vTimeX; varying float vActive;
        void main() { float d = length(gl_PointCoord - .5) * 2.0; if (d > 1.0 || vTimeX > uCutoff) discard;
          float alpha = exp(-d*d*5.0) * (1.0-smoothstep(.6,1.0,d)) * mix(.2,.32,vActive);
          gl_FragColor = vec4(mix(vec3(1.0), uTint, .65), alpha); }`,
    }));
    aura.renderOrder = 9;
    const points = new THREE.Points(geometry, material); points.renderOrder = 10;
    group.add(aura, points); this.selectionGroup.add(group);
    // Keep DOM icons bounded even when all saved message dots are loaded.
    const recent = this.eventMarkers.length - 1, chosen = new Set<number>();
    for (let i = recent; i >= Math.max(0, recent - 31); i--) chosen.add(i);
    for (let i = 0; i < 32 && recent > 31; i++) chosen.add(Math.floor(i * (recent - 32) / 31));
    for (const marker of this.eventMarkers.map((item, index) => ({ ...item, index })).filter(marker => marker.item.kind === 'commit').slice(-32)) chosen.add(marker.index);
    for (const marker of [...chosen].sort((a, b) => b - a)) {
      const element = document.createElement('div'); element.className = 'event-marker-icon'; element.setAttribute('aria-hidden', 'true');
      element.style.color = this.eventMarkers[marker].item.kind === 'commit' ? '#ffd580' : '#ffffff';
      element.append(eventIcon(this.eventMarkers[marker].item)); this.labelLayer.append(element);
      this.eventIcons.push({ element, marker, visible: false, transform: '' });
    }
    if (refocus && this.focusedSession === this.selected && this.selected) this.focus(this.selected);
  }

  private clearEventIcons() { for (const icon of this.eventIcons) icon.element.remove(); this.eventIcons = []; }

  selectEvent(id: string | null) { this.selectedEvent = id; if (!id) this.focusedEvent = undefined; this.markerUniforms.uSelected.value = this.eventMarkers.findIndex((marker) => marker.item.id === id); this.dirty = true; }

  focusEvent(item: TimelineItem | TimelineSummary) {
    this.focusedSession = null;
    const node = this.selected ? this.nodeByID.get(this.selected) : undefined;
    if (!node || item.time === null || !isConversationMessage(item) && item.kind !== 'commit') return;
    const x = timeX(item.time, this.graph);
    if (!Number.isFinite(x) || x < node.startPosition[0] || x > node.position[0]) return;
    this.focusedEvent = { ...item, preview: 'preview' in item ? item.preview : (item.text || item.input || item.output || '').slice(0, 180) };
    if (!this.eventMarkers.some((marker) => marker.item.id === item.id)) this.setEvents(this.eventMarkers.map((marker) => marker.item));
    this.selectEvent(item.id);
    this.focusPoint(new THREE.Vector3(...spiralPosition(node, x)), 8);
  }

  focus(id: string) {
    const node = this.nodeByID.get(id);
    if (!node) return;
    if (this.selected !== id) this.select(id);
    this.focusedSession = id;
    const radius = node.radius * this.preferences.nodeScale / 100;
    const distance = Math.max(8, radius * this.height / (2 * Math.tan(Math.PI / 8) * 24));
    const x = headPosition(node, progressX(this.cutoff, this.graph))[0];
    const target = new THREE.Vector3(...spiralPosition(node, x));
    const normal = this.focusDirection();
    const tangent = new THREE.Vector3(...spiralTangent(node, x));
    tangent.projectOnPlane(normal);
    if (tangent.lengthSq() < .0001) tangent.set(1, 0, 0).applyQuaternion(this.camera.quaternion);
    tangent.normalize();
    // Frame the drawn orb itself, accounting for its final screen-sized dot gap.
    const gap = this.preferences.messageDots ? Math.max(.06, distance * 2 * Math.tan(Math.PI / 8) / this.height * 8) : .02;
    target.addScaledVector(tangent, radius + gap);
    this.focusPoint(target, distance);
  }

  private focusPoint(target: THREE.Vector3, distance: number) {
    this.frameFocus();
    const direction = this.focusDirection();
    this.targetLook = target;
    this.targetPosition = target.clone().addScaledVector(direction, distance);
    this.dirty = true;
  }

  private focusDirection() {
    const direction = this.camera.position.clone().sub(this.controls.target);
    return direction.lengthSq() > .000001 ? direction.normalize() : this.camera.getWorldDirection(direction).negate();
  }

  private focusArea() {
    const panels = (this.options.panels ?? []).filter(panel => !panel.hidden && panel.getClientRects().length && getComputedStyle(panel).visibility !== 'hidden').map(panel => panel.getBoundingClientRect());
    return focusArea(this.container.getBoundingClientRect(), panels, this.options.focusTop ?? (this.width >= 760 ? 92 : 72));
  }

  private frameFocus() {
    const width = this.container.clientWidth, height = this.container.clientHeight;
    const { x, y } = this.focusArea();
    const offsetX = width / 2 - x, offsetY = height / 2 - y, view = this.camera.view;
    if (view?.enabled && view.fullWidth === width && view.fullHeight === height && view.offsetX === offsetX && view.offsetY === offsetY) return;
    this.camera.setViewOffset(width, height, offsetX, offsetY, width, height);
    this.dirty = true;
  }

  private framePlayback() {
    if (this.options.boundedCamera) return;
    // Keep the closer graph above the compact date/counters without changing zoom controls.
    this.camera.setViewOffset(this.width, this.height, 0, Math.min(70, this.height * .08), this.width, this.height);
  }

  reset() {
    this.focusedSession = null;
    this.camera.clearViewOffset();
    if (!this.graph.nodes.length) return;
    const bounds = new THREE.Box3().setFromPoints(this.graph.nodes.flatMap((node) => [new THREE.Vector3(...node.startPosition), new THREE.Vector3(...node.position)]));
    if (!this.options.boundedCamera && this.preferences.labels && this.labels.some(label => label.month)) bounds.min.y = Math.min(bounds.min.y, gridY - 12);
    const size = bounds.getSize(new THREE.Vector3());
    const center = bounds.getCenter(new THREE.Vector3());
    const tangent = 2 * Math.tan(THREE.MathUtils.degToRad(22.5));
    const vertical = (size.y + 30) / tangent;
    const horizontal = (size.x + 50) / (tangent * this.camera.aspect);
    const distance = Math.max(vertical, horizontal, 100) + size.z / 2 + 20;
    this.targetLook = center;
    this.targetPosition = center.clone().add(new THREE.Vector3(18, 45, distance));
    if (this.options.boundedCamera) {
      this.manualFraming = false;
      center.x = progressX(heroOverviewTime, this.graph);
      this.targetPosition.setFromSphericalCoords(distance * .68, Math.PI / 2 - heroOverviewElevation, heroOverviewYaw).add(center);
      this.frameTrails = this.graph.nodes.map(node => ({
        start: node.startPosition[0], end: new THREE.Vector3(...node.position),
      }));
      // Keep the hero explorable around its fitted center, even after a long pan.
      const fitDistance = center.distanceTo(this.targetPosition);
      this.controls.cursor.copy(center);
      this.controls.maxTargetRadius = size.length() * .5;
      this.controls.minDistance = fitDistance * .15;
      this.controls.maxDistance = fitDistance * 1.7;
    }
  }

  /** Fit actual trails, rather than backing away from empty corners of their bounding box. */
  private containGraph() {
    this.camera.updateMatrixWorld();
    const tanY = Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)) * .97;
    const tanX = tanY * this.camera.aspect;
    const frontier = this.playing ? this.clipPlane.constant : Infinity;
    // Ease forthcoming branches into the fit before they appear, so an outlying
    // session doesn't force the camera backward on its first visible frame.
    const lookAhead = (progressX(1, this.graph) - progressX(0, this.graph)) * .06;
    // Leave clearance around each trail for fork curves and glowing heads.
    const padX = 8 * Math.hypot(1, 1 / tanX), padY = 8 * Math.hypot(1, 1 / tanY);
    let retreat = 0;
    for (const { start, end } of this.frameTrails) {
      if (start > frontier + lookAhead) continue;
      const weight = start <= frontier ? 1 : THREE.MathUtils.smoothstep(frontier, start - lookAhead, start);
      for (let i = 0; i < 2; i++) {
        const p = this.framePoint.set(i === 0 ? start : Math.max(start, Math.min(end.x, frontier)), end.y, end.z)
          .applyMatrix4(this.camera.matrixWorldInverse);
        retreat = Math.max(retreat, weight * Math.max(Math.abs(p.x) / tanX + p.z + padX, Math.abs(p.y) / tanY + p.z + padY));
      }
    }
    if (retreat > .0001) this.camera.translateZ(retreat);
  }

  setMotion(enabled: boolean) {
    this.motion = enabled;
    if (!enabled) this.particles.reset();
    if (enabled && this.playing && !this.playbackPath) this.buildPlaybackPath();
    if (enabled && this.playing) this.playbackSphere.setFromVector3(this.camera.position.clone().sub(this.controls.target));
    this.labelLayer.dataset.motion = String(enabled);
    this.revealsActive = this.graph.nodes.length > 0;
    this.dirty = true;
  }

  setSuspended(suspended: boolean) { this.suspended = suspended; this.previousFrame = performance.now(); this.dirty = true; }

  diagnostics() {
    return {
      camera: this.camera.position.toArray(), target: this.controls.target.toArray(),
      cameraZoom: this.camera.zoom,
      constellations: { selected: this.constellation?.targets.length ?? 0, requested: this.constellationRequest?.items.length ?? 0, strong: this.strongPairs.length, drawn: this.strongLinks ? 1 : 0, mode: this.preferences.constellations },
      zoomRestricted: this.controls.minDistance > 0 || Number.isFinite(this.controls.maxDistance),
      cameraMoving: Boolean(this.targetPosition || this.targetLook),
      timeFrame: this.graph.timeFrame, timeRange: [this.graph.start, this.graph.end],
      cutoffX: this.clipPlane.constant,
      nodes: this.graph.nodes.length, edges: this.graph.edges.length,
      lanes: this.graph.lanes.map(lane => ({ key: lane.key, label: lane.label, kind: lane.kind, color: lane.color, sessions: lane.nodes.length, sources: [...new Set(lane.nodes.map(node => node.session.source || 'opencode'))] })),
      xRange: [Math.min(...this.graph.nodes.map((n) => n.position[0])), Math.max(...this.graph.nodes.map((n) => n.position[0]))],
      yRange: [Math.min(...this.graph.nodes.map((n) => n.position[1])), Math.max(...this.graph.nodes.map((n) => n.position[1]))],
      calls: this.renderer.info.render.calls,
      geometries: this.renderer.info.memory.geometries,
      msaaSamples: this.composer.renderTarget1.samples,
      smaa: this.smaa.enabled,
      pixelRatio: this.renderer.getPixelRatio(),
      bloomSize: [this.bloom.renderTargetBright.width, this.bloom.renderTargetBright.height],
      forkReveals: this.links?.samples() || [],
      cutoff: this.cutoff,
      selectedVisible: this.selectionGroup.visible,
      selectedNode: this.selected,
      selectedPosition: this.selected && this.nodeByID.has(this.selected) ? this.orbCenter(this.nodeByID.get(this.selected)!) : undefined,
      selectedEndpoint: this.selected && this.nodeByID.has(this.selected) ? (() => { const node = this.nodeByID.get(this.selected)!; return spiralPosition(node, headPosition(node, progressX(this.cutoff, this.graph))[0]); })() : undefined,
      selectedRadius: this.selected && this.nodeByID.has(this.selected) ? this.drawnRadius(this.nodeByID.get(this.selected)!) : undefined,
      headSamples: this.graph.nodes.slice(0, 32).map((node, index) => {
        const matrix = new THREE.Matrix4(); this.nodeMesh?.getMatrixAt(index, matrix);
        const point = new THREE.Vector3(...this.orbCenter(node)); point.project(this.camera);
        return { id: node.session.id, start: node.startPosition[0], end: node.position[0], x: matrix.elements[12], glowX: this.glowPositions?.getX(index), reveal: this.nodeReveal[index], screen: [(point.x + 1) / 2 * this.width, (1 - point.y) / 2 * this.height] };
      }),
      focusDimming: this.focusUniforms.uFocus.value,
      nodeSegments: this.nodeMesh?.geometry.parameters.widthSegments,
      eventMarkers: this.eventMarkers.length,
      eventIcons: this.eventIcons.filter((icon) => icon.visible).length,
      focusArea: this.focusArea(),
      selectedScreen: this.selected && this.nodeByID.has(this.selected) ? (() => { const point = new THREE.Vector3(...this.orbCenter(this.nodeByID.get(this.selected)!)); point.project(this.camera); return [(point.x + 1) / 2 * this.width, (1 - point.y) / 2 * this.height]; })() : undefined,
      selectedEvent: this.selectedEvent,
      selectedEventPosition: this.eventMarkers.find((marker) => marker.item.id === this.selectedEvent)?.position.toArray(),
      markerSamples: this.eventMarkers.slice(-30).map(({ item, position }) => { const p = position.clone(); p.project(this.camera); return { id: item.id, kind: item.kind, time: item.time, position: position.toArray(), x: (p.x + 1) / 2 * this.container.clientWidth, y: (1 - p.y) / 2 * this.container.clientHeight }; }),
      sessionTrails: this.graph.nodes.filter((node) => node.position[0] > node.startPosition[0]).length,
      renderedFrames: this.renderer.info.render.frame,
      revealingNodes: this.revealsActive,
      revealedNodes: this.nodeReveal.filter((value) => value > 0.95).length,
      motion: this.motion,
      suspended: this.suspended,
      particles: this.particles.diagnostics(),
      playbackFollowing: this.playing && this.motion && Boolean(this.playbackPath),
      playbackOutro: this.playbackOutro,
      playbackOrbitAngle: this.playbackOrbit ? this.playbackSphere.theta - this.playbackOrbit.theta : 0,
      playbackFocus: this.playbackFocus.toArray(),
      preferences: { ...this.preferences },
    };
  }

  setCutoff(ratio: number, scrubbing = false) {
    this.dirty = true;
    const previousX = progressX(this.cutoff, this.graph);
    this.cutoff = THREE.MathUtils.clamp(ratio, 0, 1);
    this.particles.seek(previousX, progressX(this.cutoff, this.graph), this.playing && this.motion, scrubbing && this.motion);
    if (!this.nodeMesh) return;
    const cutoffX = progressX(this.cutoff, this.graph) + 0.001;
    this.cometUniforms.uHeadX.value = progressX(this.cutoff, this.graph);
    this.clipPlane.constant = cutoffX;
    this.lineUniforms.uCutoff.value = this.cutoff >= 1 ? cutoffX + 10 : cutoffX;
    this.revealsActive = true;
    const selected = this.selected ? this.nodeByID.get(this.selected) : undefined;
    this.selectionGroup.visible = !selected || selected.startPosition[0] <= cutoffX;
    const ring = this.selectionGroup.getObjectByName('selection-ring');
    if (ring && selected) { ring.position.fromArray(this.orbCenter(selected)); ring.visible = selected.startPosition[0] <= cutoffX; }
    if (this.glowMaterial) this.glowMaterial.uniforms.uCutoff.value = cutoffX;
  }

  private animateNodes() {
    if (!this.nodeMesh || !this.revealsActive) return;
    this.pickingDirty = true;
    let active = false;
    const births: GraphNode[] = [];
    const frontier = progressX(this.cutoff, this.graph);
    for (let i = 0; i < this.graph.nodes.length; i++) {
      const node = this.graph.nodes[i];
      const visible = node.startPosition[0] <= frontier;
      if (!visible) this.nodeBorn[i] = NaN;
      else if (!Number.isFinite(this.nodeBorn[i])) { this.nodeBorn[i] = this.time; if (this.motion) births.push(node); }
      const value = visible ? this.motion ? THREE.MathUtils.smoothstep(this.time - this.nodeBorn[i], 0, .45) : 1 : 0;
      if (visible && value < 1) active = true;
      this.nodeReveal[i] = value;
      const position = this.orbCenter(node);
      this.transform.position.fromArray(position);
      this.glowPositions?.setXYZ(i, ...position);
      this.transform.scale.setScalar(this.drawnRadius(node));
      this.transform.updateMatrix();
      this.nodeMesh.setMatrixAt(i, this.transform.matrix);
    }
    this.nodeMesh.instanceMatrix.needsUpdate = true;
    if (this.revealAttribute) this.revealAttribute.needsUpdate = true;
    if (this.glowPositions) this.glowPositions.needsUpdate = true;
    if (this.arrivals) { this.arrivals.mesh.visible = this.motion && active; this.arrivals.update(); }
    this.links?.update(this.nodeReveal);
    this.comets?.update(this.nodeReveal); this.selectedComets?.update(this.nodeReveal);
    this.particles.births(births, this.time);
    this.revealsActive = active;
  }

  private updatePicking() {
    if (!this.pickingDirty && this.pickingView.equals(this.camera.matrixWorldInverse) && this.pickingProjection.equals(this.camera.projectionMatrix)) return;
    this.pickingView.copy(this.camera.matrixWorldInverse); this.pickingProjection.copy(this.camera.projectionMatrix);
    this.nodeGrid.clear(); this.markerGrid.clear();
    const point = new THREE.Vector3(), view = new THREE.Vector3();
    this.graph.nodes.forEach((node, index) => {
      // Pick the transforms actually drawn. Re-evaluating each spiral and its
      // camera-facing offset here duplicates the preceding frame's node work.
      if (!this.nodeMesh) return;
      point.fromArray(this.nodeMesh.instanceMatrix.array, index * 16 + 12).applyMatrix4(this.nodeMesh.matrixWorld);
      view.copy(point).applyMatrix4(this.camera.matrixWorldInverse); point.project(this.camera);
      if (point.z < -1 || point.z > 1) return;
      const radius = this.drawnRadius(node);
      // Conservative perspective bounds include off-axis spheres, not just their centers.
      const depth = -view.z, denominator = Math.max(.001, depth - radius);
      const rx = this.width / 2 * Math.abs(this.camera.projectionMatrix.elements[0]) * radius * (1 + Math.abs(view.x) / depth) / denominator;
      const ry = this.height / 2 * Math.abs(this.camera.projectionMatrix.elements[5]) * radius * (1 + Math.abs(view.y) / depth) / denominator;
      const x = (point.x + 1) / 2 * this.width, y = (1 - point.y) / 2 * this.height;
      this.nodeGrid.add({ index, x, y }, x, y, Math.max(12, rx, ry), this.width, this.height);
    });
    this.eventMarkers.forEach(({ position }, index) => {
      point.copy(position); point.project(this.camera);
      if (point.z < -1 || point.z > 1) return;
      const x = (point.x + 1) / 2 * this.width, y = (1 - point.y) / 2 * this.height;
      this.markerGrid.add({ index, x, y }, x, y, 22, this.width, this.height);
    });
    if (this.onLink) for (const links of [this.constellation, this.strongLinks]) links?.project(this.camera, this.width, this.height);
    this.pickingDirty = false;
  }

  private pick(event: PointerEvent): GraphNode | null {
    if (!this.nodeMesh || !this.pickMesh) return null;
    this.updatePicking();
    const rect = this.renderer.domElement.getBoundingClientRect(), x = event.clientX - rect.left, y = event.clientY - rect.top;
    this.pointer.set(x / this.width * 2 - 1, -y / this.height * 2 + 1);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    let hit: GraphNode | null = null, nearest = Infinity, closest: GraphNode | null = null;
    let distance = event.pointerType === 'touch' ? 12 : 6;
    for (const candidate of this.nodeGrid.at(x, y)) {
      const node = this.graph.nodes[candidate.index];
      if (node.startPosition[0] > this.clipPlane.constant || this.nodeReveal[candidate.index] < .05) continue;
      // Test the original full-resolution sphere only for nearby candidates.
      this.nodeMesh.getMatrixAt(candidate.index, this.pickMatrix);
      this.pickMesh.matrixWorld.multiplyMatrices(this.nodeMesh.matrixWorld, this.pickMatrix);
      this.pickHits.length = 0; this.pickMesh.raycast(this.raycaster, this.pickHits);
      for (const intersection of this.pickHits) if (intersection.distance < nearest) { nearest = intersection.distance; hit = node; }
      const d = Math.hypot(candidate.x - x, candidate.y - y);
      if (d < distance) { closest = node; distance = d; }
    }
    return hit || closest;
  }

  /** The similarity arc under the pointer; the selected session's own matches win ties. */
  private pickLink(event: PointerEvent): SimilarityLink | null {
    if (!this.onLink) return null;
    this.updatePicking();
    const rect = this.renderer.domElement.getBoundingClientRect(), x = event.clientX - rect.left, y = event.clientY - rect.top;
    const radius = event.pointerType === 'touch' ? 14 : 6, cutoff = this.lineUniforms.uCutoff.value;
    const own = this.selectionGroup.visible ? this.constellation?.nearest(x, y, radius, cutoff) : null;
    const strong = this.strongLinks?.nearest(x, y, radius, cutoff);
    if (own && (!strong || own.distance <= strong.distance + 2)) return this.constellation!.link(own.index) ?? null;
    return strong ? this.strongLinks!.link(strong.index) ?? null : null;
  }

  private highlightLinks() {
    for (const links of [this.constellation, this.strongLinks]) {
      if (!links) continue;
      const hover = this.hoveredLink ? links.indexOf(this.hoveredLink.from, this.hoveredLink.to) : -1;
      const active = this.activeLink ? links.indexOf(this.activeLink.from, this.activeLink.to) : -1;
      if (links.highlight(hover, active)) this.dirty = true;
    }
  }

  /** Keep a similarity arc lit while its details are open; null releases it. */
  setActiveLink(link: Pick<SimilarityLink, 'from' | 'to'> | null) {
    this.activeLink = link;
    this.highlightLinks();
  }

  private setHoveredLink(link: SimilarityLink | null) {
    if (link?.from === this.hoveredLink?.from && link?.to === this.hoveredLink?.to) return;
    this.hoveredLink = link;
    this.highlightLinks();
  }

  private pointerStart = (event: PointerEvent) => {
    this.pointerID = event.isPrimary && event.button === 0 ? event.pointerId : null;
    this.pointerDragged = false;
    this.pointerDown.set(event.clientX, event.clientY); this.onHover(null, 0, 0);
  };
  private pickEvent(event: PointerEvent) {
    if (!this.preferences.messageDots || !this.selectionGroup.visible) return null;
    this.updatePicking();
    const rect = this.renderer.domElement.getBoundingClientRect(), x = event.clientX - rect.left, y = event.clientY - rect.top;
    let nearest = Infinity, selected = -1, count = 0;
    for (const candidate of this.markerGrid.at(x, y)) {
      if (this.eventMarkers[candidate.index].position.x > this.lineUniforms.uCutoff.value) continue;
      const distance = Math.hypot(candidate.x - x, candidate.y - y);
      if (distance > (event.pointerType === 'touch' ? 22 : 10)) continue;
      count++;
      if (distance < nearest) { nearest = distance; selected = candidate.index; }
    }
    return selected >= 0 ? { index: selected, item: this.eventMarkers[selected].item, count } : null;
  }
  private pointerEnd = (event: PointerEvent) => {
    const click = event.button === 0 && this.pointerID === event.pointerId && !this.pointerDragged;
    this.pointerID = null;
    if (!click || this.pointerDown.distanceTo(new THREE.Vector2(event.clientX, event.clientY)) > 5) return;
    const marker = this.pickEvent(event);
    if (marker) { this.selectEvent(marker.item.id); this.onEvent(marker.item.id); this.focusEvent(marker.item); return; }
    const node = this.pick(event);
    const link = node ? null : this.pickLink(event);
    if (link) { this.setHoveredLink(null); this.setActiveLink(link); this.onLinkHover?.(null, 0, 0); this.onLink?.(link); return; }
    this.onSelect(node?.session.id || null);
  };
  private pointerMove = (event: PointerEvent) => {
    if (this.pointerID === event.pointerId && this.pointerDown.distanceTo(new THREE.Vector2(event.clientX, event.clientY)) > 5) this.pointerDragged = true;
    if (event.buttons) { this.particles.leave(); return; }
    const canvas = this.renderer.domElement.getBoundingClientRect();
    this.particles.pointer(event.clientX - canvas.left, event.clientY - canvas.top, this.width, this.height);
    if (this.motion && this.preferences.stars) this.dirty = true;
    const marker = this.pickEvent(event);
    if (this.markerUniforms.uHovered.value !== (marker?.index ?? -1)) { this.markerUniforms.uHovered.value = marker?.index ?? -1; this.dirty = true; }
    const node = marker ? null : this.pick(event);
    const link = marker || node ? null : this.pickLink(event);
    this.setHoveredLink(link);
    const hovered = node?.session.id || null;
    if (hovered !== this.hovered) {
      this.hovered = hovered;
      this.focusUniforms.uHovered.value = hovered ? this.nodeIndices.get(hovered) ?? -1 : -1;
      this.dirty = true;
    }
    this.renderer.domElement.style.cursor = node || marker || link ? 'pointer' : 'grab';
    const rect = this.container.getBoundingClientRect();
    if (marker) this.onEventHover(marker.item, marker.count, event.clientX - rect.left, event.clientY - rect.top);
    else if (link) this.onLinkHover?.(link, event.clientX - rect.left, event.clientY - rect.top);
    else this.onHover(node, event.clientX - rect.left, event.clientY - rect.top);
  };
  private pointerLeave = () => { this.particles.leave(); this.setHoveredLink(null); this.hovered = null; this.focusUniforms.uHovered.value = -1; this.markerUniforms.uHovered.value = -1; this.dirty = true; this.onHover(null, 0, 0); };

  private resize() {
    this.dirty = true;
    this.pickingDirty = true;
    this.revealsActive = true;
    const width = this.container.clientWidth, height = this.container.clientHeight;
    if (!width || !height) return;
    this.width = width; this.height = height;
    const quality = this.preferences.quality;
    const desired = this.options.manual ? 1 : quality === 'performance' ? 1 : quality === 'high' ? Math.min(Math.max(devicePixelRatio, 2), 2.5) : Math.min(Math.max(devicePixelRatio, 1.5), 2);
    // Bound HDR/MSAA memory on large retina windows; preserve every rendering pass.
    const budget = quality === 'high' ? 5_000_000 : 3_000_000;
    const ratio = Math.min(desired, Math.sqrt(budget / (width * height)), this.renderer.capabilities.maxTextureSize / Math.max(width, height));
    if (this.renderer.getPixelRatio() !== ratio) { this.renderer.setPixelRatio(ratio); this.composer.setPixelRatio(ratio); }
    this.camera.aspect = width / height;
    if (this.options.boundedCamera && !this.playing && !this.manualFraming) this.reset();
    if (this.playing && this.motion) this.framePlayback();
    else if (this.camera.view?.enabled) this.frameFocus();
    this.camera.updateProjectionMatrix();
    // The embedded canvas follows its CSS box immediately during a live resize.
    this.renderer.setSize(width, height, !this.options.boundedCamera);
    this.composer.setSize(width, height);
    // Bloom is low frequency. Its blur pyramid does not need full retina resolution.
    const bloomRatio = Math.min(ratio, quality === 'high' ? 1.5 : 1);
    this.bloom.setSize(Math.max(32, width * bloomRatio), Math.max(32, height * bloomRatio));
    this.markerUniforms.uPixelRatio.value = this.renderer.getPixelRatio();
    this.cometUniforms.uPixelScale.value = height * this.renderer.getPixelRatio() / (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)));
    if (this.glowMaterial) this.glowMaterial.uniforms.uScale.value = height * this.renderer.getPixelRatio() * 0.9;
  }

  private animate = () => {
    this.frame = requestAnimationFrame(this.animate);
    const now = performance.now();
    const delta = this.suspended ? 0 : Math.min(.05, (now - this.previousFrame) / 1000);
    this.previousFrame = now;
    if (document.hidden || (this.suspended && !this.dirty)) return;
    this.renderFrame(delta);
  };

  private renderFrame(delta: number) {
    this.time += delta;
    const followingPlayback = this.animatePlaybackCamera(delta);
    const animatingCamera = followingPlayback || Boolean(this.targetPosition);
    if (this.targetPosition && this.targetLook) {
      const ease = this.motion && !this.suspended ? 1 - Math.exp(-4.7 * delta) : 1;
      this.camera.position.lerp(this.targetPosition, ease);
      this.controls.target.lerp(this.targetLook, ease);
      if (this.camera.position.distanceTo(this.targetPosition) < 0.05) { this.targetPosition = undefined; this.targetLook = undefined; }
    }
    this.controls.update();
    // Keep the intro and fitted view in frame; let deliberate close-ups extend past the edges.
    if (this.options.boundedCamera && !this.manualFraming && (this.cameraDirty || animatingCamera || this.dirty)) this.containGraph();
    const changed = this.cameraDirty;
    if (changed || animatingCamera) this.cameraSettlesAt = this.time + .15;
    // Balanced navigation retains geometry MSAA, supersampling, and node halos.
    // Defer fullscreen glow/SMAA until damping settles, with one final idle draw.
    // High quality and fixed-step video capture always keep their chosen effects.
    const navigating = !this.options.manual && this.preferences.quality === 'balanced' && !this.playing && this.time < this.cameraSettlesAt;
    const smaa = this.preferences.quality !== 'performance' && !navigating;
    if (this.smaa.enabled !== smaa) { this.smaa.enabled = smaa; this.dirty = true; }
    const bloom = this.preferences.quality !== 'performance' && this.preferences.bloom > 0 && !navigating;
    if (this.bloom.enabled !== bloom) { this.bloom.enabled = bloom; this.dirty = true; }
    if (!this.playing && this.camera.view?.enabled && (this.focusedSession || this.focusedEvent)) this.frameFocus();
    // Project labels with the same camera matrix used for this frame's nodes,
    // including immediate reset jumps when reduced motion is enabled.
    this.camera.updateMatrixWorld();
    const selected = this.selected ? this.nodeByID.get(this.selected) : undefined;
    const focusTarget = !this.playing && this.preferences.focusDimming && selected && selected.startPosition[0] <= this.clipPlane.constant ? 1 : 0;
    const focusing = Math.abs(this.focusUniforms.uFocus.value - focusTarget) > .001;
    this.focusUniforms.uFocus.value = focusing && this.motion && !this.suspended ? THREE.MathUtils.damp(this.focusUniforms.uFocus.value, focusTarget, 10, delta) : focusTarget;
    this.focusUniforms.uFamilyTime.value = this.preferences.relationships ? this.motion ? this.time - this.selectionBorn : 1e6 : -1e6;
    const flow = this.motion && (this.playing || this.preferences.trailFlow) && this.preferences.trails !== 'off';
    this.trailUniforms.uTrailTime.value = this.time; this.trailUniforms.uTrailFlow.value = Number(flow);
    const hovered = this.hovered ? this.nodeByID.get(this.hovered) : undefined;
    const particleMotion = this.particles.update(this.time, this.suspended ? 0 : delta, this.camera, this.nodeReveal, {
      motion: this.motion, suspended: this.suspended, playing: this.playing, pixelScale: this.cometUniforms.uPixelScale.value,
      pixelRatio: this.renderer.getPixelRatio(), width: this.width, height: this.height,
      selectedCenter: selected && this.selectionGroup.visible ? this.orbCenter(selected) : undefined,
      hoverCenter: hovered ? this.orbCenter(hovered) : undefined,
    });
    // Ambient constellations shimmer at a reduced frame rate so an idle graph stays cheap.
    const constellating = this.motion && Boolean(this.strongLinks?.group.visible) && this.time - this.constellationFrame >= 1 / 24;
    if (!this.dirty && !changed && !animatingCamera && !focusing && !this.revealsActive && !flow && !particleMotion && !constellating && !(this.motion && this.selected && this.selectionGroup.visible)) return;
    // Hover, labels, and focus dimming only change uniforms. Rebuild instance
    // transforms when geometry, reveal state, or the camera actually changes.
    if (changed || animatingCamera) this.revealsActive = true;
    this.animateNodes();
    this.selectedLinks?.update(this.nodeReveal, this.motion ? this.time - this.selectionBorn : Infinity);
    if (selected) {
      const center = this.orbCenter(selected);
      for (const label of this.labels) if (label.priority) label.point.set(center[0], center[1] + 6, center[2]);
    }
    this.constellation?.update(this.time, this.time - this.constellationBorn, this.motion, this.camera, this.clipPlane.constant);
    if (this.strongLinks?.group.visible) { this.strongLinks.update(this.time, Infinity, this.motion, this.camera, this.clipPlane.constant); this.constellationFrame = this.time; }
    this.lineUniforms.uReveal.value = this.motion ? THREE.MathUtils.smoothstep(this.time - this.graphBorn, 0, .9) : 1;
    const ring = this.selectionGroup.getObjectByName('selection-ring');
    if (ring) {
      if (selected) ring.position.fromArray(this.orbCenter(selected));
      ring.quaternion.copy(this.camera.quaternion);
      ring.scale.setScalar(this.preferences.nodeScale / 100 * (this.motion ? 1 + Math.sin(this.time * 2) * 0.07 : 1));
    }
    const width = this.width, height = this.height;
    const occupied: { x: number; y: number; width: number }[] = [];
    for (const label of this.labels) {
      const world = label.point.clone();
      const point = world.project(this.camera);
      const labelWidth = label.priority ? Math.min(260, width - 24) : label.month ? (label.element.textContent!.length > 3 ? 62 : 32) : this.options.manual ? 235 : 155;
      const projectedX = (point.x * 0.5 + 0.5) * width;
      const x = label.priority ? THREE.MathUtils.clamp(projectedX - labelWidth / 2, 12, width - labelWidth - 12) : label.month ? projectedX - labelWidth / 2 : projectedX;
      const y = (-point.y * 0.5 + 0.5) * height + (label.priority ? -24 : label.month ? 4 : 0);
      const overlaps = occupied.some((box) => x < box.x + box.width + 8 && x + labelWidth + 8 > box.x && Math.abs(y - box.y) < 26);
      const inTime = label.priority && selected ? selected.startPosition[0] <= this.clipPlane.constant : label.point.x <= this.clipPlane.constant;
      const visible = (width > 600 || label.priority || label.month) && !overlaps && (!label.month || x >= 12) && x + labelWidth <= width - 12 && inTime && point.z < 1 && point.z > -1 && Math.abs(point.x) < 0.95 && Math.abs(point.y) < 0.9;
      if (label.visible !== visible) { label.element.classList.toggle('visible', visible); label.visible = visible; }
      if (visible) {
        label.x = x; label.y = y;
        const transform = `translate(${x}px, ${y}px)${label.month ? ` translateX(${labelWidth / 2}px) translateX(-50%)` : ''}`;
        if (label.transform !== transform) { label.element.style.transform = transform; label.transform = transform; }
        occupied.push({ x, y, width: labelWidth });
      }
    }
    for (const icon of this.eventIcons) {
      const marker = this.eventMarkers[icon.marker], point = this.iconPoint.copy(marker.position);
      point.project(this.camera);
      const x = (point.x + 1) / 2 * width - 6, y = (1 - point.y) / 2 * height - 25;
      const visible = this.preferences.messageDots && this.selectionGroup.visible && marker.position.x <= this.clipPlane.constant && point.z > -1 && point.z < 1 && x > 12 && x < width - 24 && y > 12 && y < height - 30 && !occupied.some((box) => x < box.x + box.width + 12 && x + 24 > box.x && Math.abs(y - box.y) < 24);
      if (visible !== icon.visible) { icon.element.classList.toggle('visible', visible); icon.visible = visible; }
      if (visible) {
        const transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
        if (transform !== icon.transform) { icon.element.style.transform = transform; icon.transform = transform; }
        occupied.push({ x, y, width: 12 });
      }
    }
    this.composer.render();
    this.cameraDirty = false;
    this.dirty = false;
  }

  /** A separate manual scene uses fixed simulation steps, never wall-clock recording. */
  prepareCapture() {
    this.setPlaying(false);
    this.captureDistanceScale = .8;
    this.time = 0; this.graphBorn = 0;
    this.particles.reset();
    // Wide HDR bloom and overlapping halos wash out dense libraries.
    // Keep video-export glow small and local.
    this.bloom.strength = Math.min(this.bloom.strength, .08);
    this.bloom.radius = 0; this.bloom.threshold = 1.2;
    this.trailUniforms.uTrailOpacity.value = Math.min(this.trailUniforms.uTrailOpacity.value, .5);
    if (this.glowMaterial) {
      this.glowMaterial.uniforms.uGlowSize.value = .7;
      this.glowMaterial.uniforms.uGlowIntensity.value = .45;
    }
    this.reset();
    if (this.targetPosition && this.targetLook) { this.camera.position.copy(this.targetPosition); this.controls.target.copy(this.targetLook); }
    this.camera.position.sub(this.controls.target).multiplyScalar(this.captureDistanceScale).add(this.controls.target);
    this.targetPosition = undefined; this.targetLook = undefined;
    this.controls.enableDamping = false; this.controls.update();
    this.setCutoff(0); this.setPlaying(true);
  }

  captureFrame(progress: number, delta: number, context: CanvasRenderingContext2D, outro: number | null = null) {
    this.setCutoff(progress); this.setPlaybackOutro(outro); this.renderFrame(delta);
    context.drawImage(this.renderer.domElement, 0, 0, this.width, this.height);
    if (!this.preferences.labels) return;
    context.save(); context.font = '11px "IBM Plex Mono", monospace'; context.textBaseline = 'top';
    for (const label of this.labels) if (label.visible && !label.priority) {
      context.fillStyle = label.element.style.getPropertyValue('--label-color'); context.globalAlpha = .8;
      const text = label.element.textContent || '';
      const x = (label.x || 0) + (label.month ? ((text.length > 3 ? 62 : 32) - context.measureText(text).width) / 2 : 8);
      context.fillText(text, x, (label.y || 0) + 5);
    }
    context.restore();
  }

  dispose() {
    cancelAnimationFrame(this.frame);
    this.resizeObserver.disconnect();
    this.controls.dispose();
    this.particles.dispose();
    this.scene.traverse((object) => {
      const drawable = object as THREE.Mesh;
      if (object instanceof THREE.InstancedMesh) object.dispose();
      drawable.geometry?.dispose();
      if (drawable.material) (Array.isArray(drawable.material) ? drawable.material : [drawable.material]).forEach((material) => material.dispose());
    });
    for (const pass of this.composer.passes) pass.dispose();
    this.composer.dispose();
    this.renderer.dispose();
    this.renderer.domElement.removeEventListener('webglcontextlost', this.contextLost);
    this.renderer.forceContextLoss();
    this.renderer.domElement.remove();
    this.labelLayer.remove();
  }
}
