import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { ContactShadows } from './ContactShadows';
import { PhasePlayback } from './PhasePlayback';
import { HumanRig, sampleTransition } from './HumanRig';
import { fetchModelBytes } from './modelBytes';
import { loadHumanSurface } from './HumanSurface';
import { MuscleWindowPass } from './MuscleWindowPass';
import { MuscleSystem } from './MuscleSystem';
import { Overlays3D } from './Overlays3D';
import { PropSystem } from './PropSystem';
import type { AnatomyAtlas } from './AnatomyAtlas';
import type { CameraPreset, PnfPhaseId, PoseAngles, Stretch3DSpec } from './types';

export type AnatomyMode = 'skin' | 'muscle' | 'skeleton';
export type AnatomyState = 'loading' | 'ready' | 'fallback';

// Choose once per atlas so orientation changes never request a second copy.
// Keep the same skin and joint correctives on all devices.
function useCompactAtlas(mobile: boolean) {
  const hints = navigator as Navigator & { deviceMemory?: number; connection?: { saveData?: boolean } };
  if (hints.connection?.saveData || (hints.deviceMemory ?? Infinity) <= 2) return true;
  if (!mobile) return false;
  const highDensity = window.devicePixelRatio >= 2;
  return !highDensity || (hints.deviceMemory ?? 0) < 8 || hints.hardwareConcurrency < 8;
}

export interface StageTelemetry {
  phase: PnfPhaseId;
  phaseIndex: number;
  part: PhasePlayback['part'];
  phaseRemainingSec: number;
  phaseDurationSec: number;
  relaxing: boolean;
  phaseProgress: number;
  angleDeg: number;
  strainRatio: number;
  elongationPct: number;
  isPlaying: boolean;
  isMistake: boolean;
}

interface StageOptions {
  model?: Promise<ArrayBuffer | null>;
  mobile?: boolean;
  onFirstFrame?: () => void;
  onContextLost?: () => void;
  onContextRestored?: () => void;
  onRenderError?: (error: unknown) => void;
  onAnatomyChange?: (mode: AnatomyMode, state: AnatomyState) => void;
}

const PHASE_ORDER: PnfPhaseId[] = ['setup', 'stretch', 'resist', 'deepen'];

const BODY_EXTENT_SOCKETS: ReadonlyArray<{ name: string; radius: number; yBias?: number }> = [
  { name: 'vertex', radius: 0.08, yBias: 0.04 },
  { name: 'forehead', radius: 0.055 },
  { name: 'occiput', radius: 0.055 },
  { name: 'acromionR', radius: 0.07 },
  { name: 'acromionL', radius: 0.07 },
  { name: 'elbow_jointR', radius: 0.05 },
  { name: 'elbow_jointL', radius: 0.05 },
  { name: 'handR', radius: 0.06 },
  { name: 'handL', radius: 0.06 },
  { name: 'pelvis_center', radius: 0.095 },
  { name: 'ischial_tuberosityR', radius: 0.06 },
  { name: 'ischial_tuberosityL', radius: 0.06 },
  { name: 'knee_jointR', radius: 0.06 },
  { name: 'knee_jointL', radius: 0.06 },
  { name: 'calcaneusR', radius: 0.045, yBias: -0.015 },
  { name: 'calcaneusL', radius: 0.045, yBias: -0.015 },
  { name: 'forefootR', radius: 0.05, yBias: -0.015 },
  { name: 'forefootL', radius: 0.05, yBias: -0.015 },
];

interface BodyExtentSample {
  pos: THREE.Vector3;
  radius: number;
}

export class Stage3D {
  private readonly options: StageOptions;
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private rig: HumanRig;
  private muscles: MuscleSystem;
  private readonly windowPass: MuscleWindowPass;
  private hasSurface = false;
  private fallbackTimer = 0;
  private waitingForModel = true;
  private props: PropSystem;
  private overlays: Overlays3D;
  private readonly contactShadows: ContactShadows;

  private container: HTMLElement;
  private currentSpec: Stretch3DSpec | null = null;
  private activePreset: CameraPreset | null = null;
  private actionBodySamples: BodyExtentSample[] = [];
  private actionSampleCount = 0;
  private actionBodyBox = new THREE.Box3();
  private userMovedCamera = false;
  private mobile: boolean;

  private playback?: PhasePlayback;
  private isPlaying = true;
  private playbackSuspended = false;
  private speed = 1.0;
  private isMistake = false;
  private showLabels: boolean;

  private camTransition: {
    fromPos: THREE.Vector3;
    toPos: THREE.Vector3;
    fromTarget: THREE.Vector3;
    toTarget: THREE.Vector3;
    t: number;
  } | null = null;

  private rafId = 0;

  private stageDirty = true;
  private lastPose?: PoseAngles;
  private lastPath?: PhasePlayback['cursor'];
  private lastEffort = NaN;
  private lastPhase?: PnfPhaseId;
  private lastPart?: PhasePlayback['part'];
  private mistakeElapsed = 0;
  private atlas?: AnatomyAtlas;
  private anatomyMode: AnatomyMode = 'skin';
  private renderedMode: AnatomyMode = 'skin';
  private atlasVisible = false;
  private atlasTimer = 0;
  private viewRequest = 0;
  private reportAtlasFrame = false;
  private muscleReading = { strainRatio: 0, elongationPct: 0 };
  private lastTime = 0;

  private viewportWidth = 0;
  private viewportHeight = 0;
  private viewportPortrait = false;
  private disposed = false;
  private contextLost = false;
  private renderFailed = false;
  private hasRendered = false;
  private resizeObserver: ResizeObserver;
  public onTelemetry?: (t: StageTelemetry) => void;

  constructor(
    canvasContainer: HTMLElement,
    private readonly overlayContainer: HTMLElement,
    options: StageOptions = {},
  ) {
    const { model, ...callbacks } = options;
    this.options = callbacks;
    this.container = canvasContainer;
    this.mobile = options.mobile ?? false;
    this.showLabels = !this.mobile;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x101827);

    this.camera = new THREE.PerspectiveCamera(36, 1, 0.08, 28);
    this.camera.position.set(0.95, 1.25, 2.25);

    // Three starts at 1×. Avoid allocating a 300×150 buffer only to
    // discard it on the first resize. Higher densities are set in one pass below.
    const canvas = document.createElement('canvas');
    if (window.devicePixelRatio === 1) {
      canvas.width = canvasContainer.clientWidth || canvas.width;
      canvas.height = canvasContainer.clientHeight || canvas.height;
    }
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: this.mobile ? 'default' : 'high-performance',
    });
    this.renderer.setClearAlpha(0);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.02;
    Object.assign(canvas.style, { display: 'block', width: '100%', height: '100%' });
    canvasContainer.appendChild(canvas);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.minDistance = 0.65;
    this.controls.maxDistance = this.mobile ? 10 : 6.5;
    this.controls.target.set(0, 0.9, 0);
    this.controls.addEventListener('change', this.handleOrbitChange);
    this.controls.addEventListener('start', () => {
      this.userMovedCamera = true;
      this.camTransition = null;
    });

    canvas.addEventListener('dblclick', this.handleDoubleClick);
    canvas.addEventListener('webglcontextlost', this.handleContextLost);
    canvas.addEventListener('webglcontextrestored', this.handleContextRestored);

    // Studio lighting
    const hemi = new THREE.HemisphereLight(0xf5f8ff, 0x64748f, 1.23);
    this.scene.add(hemi);

    const keyLight = new THREE.DirectionalLight(0xfff1e6, 1.58);
    keyLight.position.set(2.2, 3.4, 2.6);
    this.scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0xc4e1ff, 1.16);
    rimLight.position.set(-2.4, 2.0, -2.2);
    this.scene.add(rimLight);

    // Floor platform & subtle anatomical alignment grid
    const floorDisc = new THREE.Mesh(
      new THREE.CircleGeometry(1.75, 48),
      new THREE.MeshStandardMaterial({ color: 0x172232, roughness: 1 })
    );
    floorDisc.rotation.x = -Math.PI / 2;
    floorDisc.position.y = -0.002;
    this.scene.add(floorDisc);

    const grid = new THREE.GridHelper(2.4, 12, 0x526075, 0x3b4a60);
    grid.position.y = 0.001;
    grid.renderOrder = -2;
    grid.material.transparent = true;
    grid.material.opacity = 0.22;
    grid.material.depthWrite = false;
    this.scene.add(grid);

    this.contactShadows = new ContactShadows();
    this.props = new PropSystem();
    this.windowPass = new MuscleWindowPass(this.camera, [hemi, keyLight, rimLight]);
    this.rig = new HumanRig(this.windowPass);
    this.muscles = new MuscleSystem();
    this.overlays = new Overlays3D(overlayContainer);

    // Allocate the muscle pass before the floor and grid begin linking.
    // A first framebuffer allocation during linking can stall the main thread.
    this.handleResize();
    if (this.viewportWidth && this.viewportHeight) {
      try {
        this.windowPass.target.setSize(canvas.width, canvas.height);
        this.renderer.initRenderTarget(this.windowPass.target);
      } catch (error) {
        console.warn('肌肉图层预分配失败，将在绘制时重试。', error);
      }
    }
    this.renderer.compile(this.scene, this.camera);
    this.scene.add(this.props.group);
    this.scene.add(this.contactShadows.group);
    this.scene.add(this.rig.root);
    this.scene.add(this.muscles.group);
    this.scene.add(this.overlays.group);

    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(canvasContainer);
    document.addEventListener('visibilitychange', this.handleVisibilityChange);
    // Avoid compiling the entire fallback skeleton for one frame on a cache hit.
    this.fallbackTimer = window.setTimeout(this.startFallback, 180);
    void this.attachModel(loadHumanSurface(model ?? fetchModelBytes()));
  }

  public loadStretch(spec: Stretch3DSpec, initialPhase: PnfPhaseId = 'setup', mistake = false): void {
    this.currentSpec = spec;
    this.isMistake = mistake;
    this.playback = new PhasePlayback(spec, initialPhase, this.isPlaying);
    this.lastPath = undefined;
    this.lastEffort = NaN;
    this.userMovedCamera = false;

    this.lastPose = undefined;
    this.lastPhase = undefined;
    this.lastPart = undefined;
    this.mistakeElapsed = this.isPlaying ? 0 : 1.2;
    this.lastTime = performance.now();
    this.invalidate();
    this.rig.setTargetMuscles(spec.fascicles);
    this.props.setProps(spec.props);
    this.muscles.loadFascicles(spec.fascicles, this.rig);
    this.updateMuscleView();
    if (this.anatomyMode !== 'skin') this.setAnatomyMode(this.anatomyMode);

    this.sampleAction(spec);

    this.overlays.loadStretch(spec, this.isMistake);

    this.activePreset = spec.cameras[0] ?? null;
    if (this.activePreset) {
      this.applyCameraPreset(this.activePreset, true);
    } else {
      this.fitFullBody(true);
    }
  }

  public getActivePreset(): CameraPreset | null {
    return this.activePreset;
  }

  /**
   * Samples key anatomical sockets with spherical silhouette envelopes across key poses,
   * reusing a pre-allocated sample pool to eliminate per-switch heap/GC churn.
   */
  private sampleAction(spec: Stretch3DSpec): void {
    this.actionSampleCount = 0;
    this.actionBodyBox.makeEmpty();
    const { setup, stretch, resist, deepen, mistake } = spec.poses;
    const poses = [
      setup,
      stretch,
      resist,
      deepen,
      mistake,
      sampleTransition(spec, 'setup', 'stretch', 0.5),
      sampleTransition(spec, 'resist', 'deepen', 0.5),
    ];
    const tmp = new THREE.Vector3();
    const boxMin = new THREE.Vector3();
    const boxMax = new THREE.Vector3();

    // The camera needs both calibration poses. Measure in this pass so
    // hand constraints and auxiliary joints are solved just once per pose.
    let setupLengths: Record<string, number> | undefined;
    for (const p of poses) {
      this.rig.applyPose(p);
      if (p === setup) setupLengths = this.muscles.measureAll(this.rig);
      if (p === deepen && setupLengths) {
        this.muscles.calibrateLengths(this.rig, setupLengths, this.muscles.measureAll(this.rig));
      }
      for (const sSpec of BODY_EXTENT_SOCKETS) {
        this.rig.getSocketWorldPos(sSpec.name, tmp);
        if (sSpec.yBias) tmp.y += sSpec.yBias;

        let sample = this.actionBodySamples[this.actionSampleCount];
        if (!sample) {
          sample = { pos: new THREE.Vector3(), radius: sSpec.radius };
          this.actionBodySamples.push(sample);
        }
        sample.pos.copy(tmp);
        sample.radius = sSpec.radius;
        this.actionSampleCount++;

        boxMin.set(tmp.x - sSpec.radius, tmp.y - sSpec.radius, tmp.z - sSpec.radius);
        boxMax.set(tmp.x + sSpec.radius, tmp.y + sSpec.radius, tmp.z + sSpec.radius);
        this.actionBodyBox.expandByPoint(boxMin);
        this.actionBodyBox.expandByPoint(boxMax);
      }
    }
  }

  /**
   * Computes an aspect-aware, HUD-safe camera position and target along `viewDir`
   * so that every sampled anatomical envelope fits cleanly inside the viewport safe zone.
   */
  private computeFramedCamera(
    viewDirInput: THREE.Vector3,
    anchorTarget?: THREE.Vector3,
    blendCenter = 0.72
  ): { pos: THREE.Vector3; target: THREE.Vector3 } {
    const viewDir = viewDirInput.clone().normalize();
    const boxCenter = new THREE.Vector3();
    this.actionBodyBox.getCenter(boxCenter);

    const target = anchorTarget
      ? anchorTarget.clone().lerp(boxCenter, blendCenter)
      : boxCenter.clone();

    // Orthonormal camera basis: forward = -viewDir, right = forward x worldUp, camUp = right x forward
    const forward = viewDir.clone().negate();
    const right = new THREE.Vector3().crossVectors(forward, this.camera.up);
    if (right.lengthSq() < 1e-12) right.set(1, 0, 0);
    right.normalize();
    const camUp = new THREE.Vector3().crossVectors(right, forward).normalize();

    // Desktop has floating controls. The mobile controls are outside the canvas.
    const safeFracY = this.mobile ? 0.9 : Math.max(0.56, 1.0 - 135 / Math.max(1, this.viewportHeight));
    const safeFracX = this.mobile ? 0.88 : Math.max(0.66, 1.0 - 110 / Math.max(1, this.viewportWidth));

    const halfFovV = THREE.MathUtils.degToRad(this.camera.fov * 0.5);
    const tanV = Math.tan(halfFovV) * safeFracY;
    const tanH = Math.tan(halfFovV) * this.camera.aspect * safeFracX;
    const rel = new THREE.Vector3();

    // Iteratively refine target along camUp/right so body sits centered in the safe box at minimal distance
    for (let iter = 0; iter < 2; iter++) {
      let minU = Infinity;
      let maxU = -Infinity;
      let minR = Infinity;
      let maxR = -Infinity;

      for (let i = 0; i < this.actionSampleCount; i++) {
        const sample = this.actionBodySamples[i];
        rel.copy(sample.pos).sub(target);
        const u = rel.dot(camUp);
        const r = rel.dot(right);
        if (u - sample.radius < minU) minU = u - sample.radius;
        if (u + sample.radius > maxU) maxU = u + sample.radius;
        if (r - sample.radius < minR) minR = r - sample.radius;
        if (r + sample.radius > maxR) maxR = r + sample.radius;
      }

      if (Number.isFinite(minU) && Number.isFinite(maxU)) {
        const midU = (minU + maxU) * 0.5;
        const midR = (minR + maxR) * 0.5;
        target.addScaledVector(camUp, midU * 0.85);
        target.addScaledVector(right, midR * 0.65);
      }
    }

    let requiredDist = 1.15;
    const minimumTangent = this.mobile ? 0.08 : 0.12;
    for (let i = 0; i < this.actionSampleCount; i++) {
      const sample = this.actionBodySamples[i];
      rel.copy(sample.pos).sub(target);
      const depthTowardsCam = rel.dot(viewDir) + sample.radius;
      const u = Math.abs(rel.dot(camUp)) + sample.radius;
      const r = Math.abs(rel.dot(right)) + sample.radius;
      const dV = u / Math.max(minimumTangent, tanV) + depthTowardsCam;
      const dH = r / Math.max(minimumTangent, tanH) + depthTowardsCam;
      requiredDist = Math.max(requiredDist, dV, dH);
    }

    // Add 6% breathing room so force arrows and floating callouts have comfortable clearance
    requiredDist = Math.min(requiredDist * 1.06, this.mobile ? 8.5 : 5.2);

    const pos = target.clone().addScaledVector(viewDir, requiredDist);
    if (pos.y < 0.16) pos.y = 0.16;
    return { pos, target };
  }

  public setCameraPreset(preset: CameraPreset, instant = false): void {
    this.activePreset = preset;
    this.userMovedCamera = false;
    this.applyCameraPreset(preset, instant);
  }

  private applyCameraPreset(preset: CameraPreset, instant: boolean): void {
    const rawPos = new THREE.Vector3(...preset.position);
    const rawTarget = new THREE.Vector3(...preset.target);
    const viewDir = rawPos.clone().sub(rawTarget);

    const isPrimaryPreset = preset === this.currentSpec?.cameras[0];
    const isFocusedCloseup =
      !isPrimaryPreset && (preset.label.includes('特写') || viewDir.length() < 1.52);
    let finalPos: THREE.Vector3;
    let finalTarget: THREE.Vector3;

    if (this.actionSampleCount > 0 && !isFocusedCloseup) {
      const framed = this.computeFramedCamera(viewDir, rawTarget, 0.75);
      finalPos = framed.pos;
      finalTarget = framed.target;
    } else if (this.actionSampleCount > 0 && isFocusedCloseup) {
      // Compensate narrow portrait aspect or short landscape height so close-ups never clip shoulders/hands
      const narrowComp = this.camera.aspect < 0.88 ? 0.88 / Math.max(0.45, this.camera.aspect) : 1.0;
      const shortComp = this.viewportHeight > 0 && this.viewportHeight < 440 ? 440 / this.viewportHeight : 1.0;
      const distScale = THREE.MathUtils.clamp(Math.max(narrowComp, shortComp) * 1.04, 1.0, 1.48);
      finalTarget = rawTarget;
      finalPos = rawTarget.clone().addScaledVector(viewDir, distScale);
    } else {
      finalPos = rawPos;
      finalTarget = rawTarget;
    }

    this.moveCamera(finalPos, finalTarget, instant);
  }

  private moveCamera(pos: THREE.Vector3, target: THREE.Vector3, instant: boolean): void {
    this.invalidate();
    if (instant) {
      this.camera.position.copy(pos);
      this.controls.target.copy(target);
      this.controls.update();
      this.camTransition = null;
      return;
    }

    this.camTransition = {
      fromPos: this.camera.position.clone(),
      toPos: pos,
      fromTarget: this.controls.target.clone(),
      toTarget: target,
      t: 0,
    };
  }

  /**
   * Re-frames the full body cleanly along the current camera viewing angle (or active preset).
   */
  public fitFullBody(instant = false): void {
    if (this.actionSampleCount === 0) return;
    this.activePreset = null;
    this.userMovedCamera = false;
    const curDir = this.camera.position.clone().sub(this.controls.target);
    if (curDir.lengthSq() < 1e-4) curDir.set(0.8, 0.4, 1.4);
    const framed = this.computeFramedCamera(curDir);
    this.moveCamera(framed.pos, framed.target, instant);
  }

  public setPhase(phase: PnfPhaseId): void {
    if (!this.playback) return;
    const single = !this.isPlaying;
    // Use the last presented sample even when a second click precedes the next RAF.
    this.playback.select(phase, single, this.lastPath ?? this.playback.cursor);
    this.isPlaying = true;
    this.lastTime = performance.now();
    this.invalidate();
  }

  public setPlaying(playing: boolean): void {
    this.lastTime = performance.now();
    this.isPlaying = playing;
    if (!this.isMistake) this.playback?.setPlaying(playing);
    this.invalidate();
  }

  public setPlaybackSuspended(suspended: boolean): void {
    this.captureTime();
    this.playbackSuspended = suspended;
    this.invalidate();
  }

  public togglePlaying(): boolean {
    this.setPlaying(!this.isPlaying);
    return this.isPlaying;
  }

  public setSpeed(speed: number): void {
    this.captureTime();
    this.speed = speed;
    this.invalidate();
  }

  public setMistakeMode(mistake: boolean): void {
    if (this.isMistake === mistake) return;
    this.isMistake = mistake;
    if (!mistake && this.playback) this.playback.setPlaying(this.isPlaying);
    this.mistakeElapsed = this.isPlaying ? 0 : 1.2;
    this.lastPose = undefined;
    this.invalidate();
    this.overlays.rebuildCallouts(mistake);
  }

  public setShowLabels(show: boolean): void {
    this.showLabels = show;
    this.invalidate();
  }

  public setAnatomyMode(mode: AnatomyMode): void {
    const spec = this.currentSpec;
    this.anatomyMode = mode;
    const request = ++this.viewRequest;
    this.reportAtlasFrame = false;
    clearTimeout(this.atlasTimer);
    if (!spec) return;
    if (mode === 'skin') {
      // show('skin') also invalidates any pending decode in the atlas itself.
      void this.atlas?.show('skin', spec);
      this.applyView('skin', false);
      this.options.onAnatomyChange?.(mode, 'ready');
      return;
    }
    this.options.onAnatomyChange?.(mode, 'loading');
    if (mode === 'skeleton' && !this.atlasVisible) {
      this.atlasTimer = window.setTimeout(() => {
        if (request === this.viewRequest) this.applyView('skeleton', false);
      }, 250);
    }
    void this.loadAtlas(mode, spec, request);
  }

  private async loadAtlas(mode: Exclude<AnatomyMode, 'skin'>, spec: Stretch3DSpec, request: number) {
    try {
      if (!this.atlas) {
        const { AnatomyAtlas } = await import('./AnatomyAtlas');
        if (request !== this.viewRequest) return;
        this.atlas = new AnatomyAtlas(this.rig, useCompactAtlas(this.mobile));
      }
      await this.atlas.show(mode, spec);
      if (request !== this.viewRequest) return;
      this.applyView(mode, true);
      this.reportAtlasFrame = true;
    } catch (error) {
      if (request !== this.viewRequest) return;
      console.warn('解剖图层加载失败，已切换至备用视图。', error);
      void this.atlas?.show('skin', spec);
      this.applyView(mode === 'skeleton' ? 'skeleton' : 'skin', false);
      this.options.onAnatomyChange?.(mode, 'fallback');
    } finally {
      if (request === this.viewRequest) clearTimeout(this.atlasTimer);
    }
  }

  private applyView(mode: AnatomyMode, atlas: boolean): void {
    this.renderedMode = mode;
    this.atlasVisible = atlas;
    this.rig.setAtlasVisible(atlas);
    this.rig.setXrayMode(mode === 'skeleton');
    this.updateMuscleView();
    this.lastPose = undefined;
    this.invalidate();
  }

  private updateMuscleView(): void {
    const local = this.hasSurface && this.renderedMode === 'skin';
    (local ? this.windowPass.scene : this.scene).add(this.muscles.group);
    this.muscles.setAnatomyDetail(this.renderedMode === 'skeleton', this.atlasVisible);
  }

  private startFallback = (): void => {
    if (this.disposed || !this.waitingForModel) return;
    if (!this.atlasVisible) this.rig.setXrayMode(this.renderedMode === 'skeleton');
    this.waitingForModel = false;
    this.lastTime = performance.now();
    this.invalidate();
  };

  private prepareSkinPrograms(skin: THREE.Object3D): void {
    // Compile just the visible skin and its muscle pass before CPU fitting.
    // Use the actual linear render target so Three can reuse both programs.
    const { renderer, camera, windowPass } = this;
    const { width, height } = renderer.domElement;
    if (!width || !height) return;
    try {
      renderer.compile(skin, camera, this.scene);
      windowPass.target.setSize(width, height);
      renderer.setRenderTarget(windowPass.target);
      renderer.compile(windowPass.scene, camera);
      renderer.getContext().flush();
    } catch (error) {
      // Keep the normal render and its error/retry path available.
      console.warn('着色器预编译未完成，将在首帧绘制时重试。', error);
    } finally {
      renderer.setRenderTarget(null);
    }
  }

  private async attachModel(request: ReturnType<typeof loadHumanSurface>): Promise<void> {
    try {
      const surface = await request;
      if (!surface) {
        this.startFallback();
        return;
      }
      if (this.disposed || !this.rig.attachSurface(surface)) {
        surface.geometry.dispose();
        this.startFallback();
        return;
      }
      if (this.waitingForModel) this.lastTime = performance.now();
      this.waitingForModel = false;
      this.hasSurface = true;
      if (this.atlasVisible) this.rig.setAtlasVisible(true);
      // Mark the actual mesh submission, independent of topology or triangle count.
      const skin = this.rig.root.getObjectByName('HumanSurface')!;
      skin.onAfterRender = () => {
        if (!this.currentSpec) return;
        performance.mark('stretch-skin-drawn');
        skin.onAfterRender = THREE.Object3D.prototype.onAfterRender;
      };
      this.updateMuscleView();
      this.lastPose = undefined;
      if (this.canRender() && this.renderedMode === 'skin' && this.currentSpec) {
        this.prepareSkinPrograms(skin);
      }
      if (this.currentSpec && this.canRender() && !this.rafId) {
        this.stageDirty = true;
        this.animate(performance.now());
      } else this.invalidate();
    } catch (error) {
      console.warn('人体网格加载失败，已启用简化模型。', error);
      this.startFallback();
    } finally {
      clearTimeout(this.fallbackTimer);
    }
  }

  public setMobile(mobile: boolean): void {
    if (this.mobile === mobile) return;
    this.mobile = mobile;
    this.controls.maxDistance = mobile ? 10 : 6.5;
    this.handleResize(true);
  }

  private handleResize(forceRefit = false): void {
    if (this.disposed || this.contextLost || this.renderFailed) return;
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    if (w === 0 || h === 0) return;
    const ratio = Math.min(window.devicePixelRatio || 1, this.mobile ? 1.5 : 2);
    const densityChanged = ratio !== this.renderer.getPixelRatio();

    const activeEl = document.activeElement;
    const isTextInputFocused =
      activeEl instanceof HTMLInputElement ||
      activeEl instanceof HTMLTextAreaElement ||
      (activeEl instanceof HTMLElement && activeEl.isContentEditable);
    const widthUnchanged = this.viewportWidth > 0 && Math.abs(w - this.viewportWidth) <= 2;
    const keyboardResize = this.mobile && isTextInputFocused && widthUnchanged && h < this.viewportHeight;

    const portrait = keyboardResize ? this.viewportPortrait : window.innerWidth <= window.innerHeight;
    const orientationChanged = !keyboardResize && portrait !== this.viewportPortrait;
    const resized = w !== this.viewportWidth || h !== this.viewportHeight;
    if (!forceRefit && !orientationChanged && !densityChanged && !resized) return;

    this.viewportWidth = w;
    this.viewportHeight = h;
    this.viewportPortrait = portrait;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    // setPixelRatio() also resizes the canvas. Update size and density in
    // one allocation, skipping a no-op refit on an unchanged drawing buffer.
    const canvas = this.renderer.domElement;
    if (densityChanged || canvas.width !== Math.floor(w * ratio) || canvas.height !== Math.floor(h * ratio)) {
      this.renderer.setDrawingBufferSize(w, h, ratio);
    }
    this.invalidate();

    // Avoid resetting camera while soft keyboard is open or drawer has suspended playback without width change
    if (keyboardResize || (this.mobile && this.playbackSuspended && widthUnchanged && !forceRefit)) {
      return;
    }

    if (this.userMovedCamera) {
      if (this.mobile && (forceRefit || orientationChanged)) this.fitFullBody(true);
    } else if (this.activePreset) {
      this.applyCameraPreset(this.activePreset, true);
    } else {
      this.fitFullBody(true);
    }
  }

  private handleDoubleClick = (): void => {
    this.fitFullBody(false);
  };

  private handleContextLost = (event: Event): void => {
    event.preventDefault();
    this.contextLost = true;
    this.hasRendered = false;
    this.stopFrames();
    this.options.onContextLost?.();
  };

  private handleContextRestored = (): void => {
    this.contextLost = false;
    this.options.onContextRestored?.();
    this.handleResize();
    this.lastTime = performance.now();
    this.invalidate();
  };

  private handleVisibilityChange = (): void => {
    if (document.hidden) this.stopFrames();
    else {
      this.lastTime = performance.now();
      this.invalidate();
    }
  };

  private canRender(): boolean {
    return !this.disposed && !this.contextLost && !this.renderFailed && !document.hidden;
  }

  private stopFrames(): void {
    cancelAnimationFrame(this.rafId);
    this.rafId = 0;
  }

  private invalidate = (): void => {
    this.stageDirty = true;
    this.resumeFrames();
  };

  private orbitChanged = false;
  private handleOrbitChange = (): void => {
    this.orbitChanged = true;
    this.invalidate();
  };

  private resumeFrames(): void {
    if (this.waitingForModel || this.rafId || !this.canRender()) return;
    this.rafId = requestAnimationFrame(this.animate);
  }

  private animate = (now: number): void => {
    this.rafId = 0;
    if (!this.canRender()) return;
    const dt = this.lastTime ? Math.max(0, (now - this.lastTime) / 1000) : 0;
    this.lastTime = now;

    try {
      this.drawFrame(dt);
    } catch (error) {
      this.renderFailed = true;
      this.options.onRenderError?.(error);
      return;
    }

    if (!this.hasRendered && this.currentSpec && this.viewportWidth > 0 && !this.renderer.getContext().isContextLost()) {
      this.hasRendered = true;
      this.options.onFirstFrame?.();
    }

  };

  private advanceClock(dt: number): void {
    if (!this.isPlaying || this.playbackSuspended || !this.currentSpec) return;
    if (this.isMistake) {
      this.mistakeElapsed += dt * this.speed;
    } else if (this.playback) {
      this.playback.advance(dt * this.speed);
      this.isPlaying = this.playback.playing;
    }
  }

  private captureTime(): void {
    const now = performance.now();
    if (!this.waitingForModel && this.lastTime && this.canRender()) this.advanceClock(Math.max(0, now - this.lastTime) / 1000);
    this.lastTime = now;
  }

  private drawFrame(dt: number): void {
    const advancing = this.isPlaying && !this.playbackSuspended;
    this.advanceClock(dt);
    let redraw = this.stageDirty;
    let refreshMuscles = redraw;
    this.stageDirty = false;

    const updateCamera = this.orbitChanged || !!this.camTransition;
    if (this.camTransition) {
      this.camTransition.t = Math.min(1, this.camTransition.t + dt * 3.0);
      const s = this.camTransition.t * this.camTransition.t * (3 - 2 * this.camTransition.t);
      this.camera.position.lerpVectors(this.camTransition.fromPos, this.camTransition.toPos, s);
      this.controls.target.lerpVectors(this.camTransition.fromTarget, this.camTransition.toTarget, s);
      if (this.camTransition.t >= 1) {
        this.camTransition = null;
      }
    }
    // OrbitControls retains a small damping delta after its last change event.
    // A layer or label redraw must not resume that completed camera gesture.
    this.orbitChanged = false;
    const cameraMoved = updateCamera && this.controls.update();
    redraw ||= cameraMoved;

    if (this.currentSpec && this.playback) {
      const timeline = this.playback;
      const phaseIndex = PHASE_ORDER.indexOf(timeline.phase);
      const phase = timeline.phase;
      const part = timeline.part;
      const relaxing = !this.isMistake && part === '放松';
      const phaseChanged = this.lastPhase !== phase || part !== this.lastPart;
      this.lastPart = part;
      const time = this.isMistake ? this.mistakeElapsed : timeline.time;
      let path = timeline.cursor;
      if (this.isMistake) {
        const t = time % 5;
        path = { from: 'setup', to: 'mistake', t: t < 1.2 ? t / 1.2 : t < 3.5 ? 1 : Math.max(0, 1 - (t - 3.5) / 1.2) };
      }
      const poseChanged = !this.lastPose || path.from !== this.lastPath?.from ||
        path.to !== this.lastPath?.to || path.t !== this.lastPath?.t;
      const breathChanged = this.rig.setBreathing(this.isMistake ? 0 : timeline.breath);
      if (poseChanged) {
        this.lastPose = timeline.sample(path);
        this.rig.applyPose(this.lastPose);
        if (this.atlasVisible) this.atlas!.update();
        else if (this.renderedMode === 'skin') this.rig.updateFolds();
        this.contactShadows.update(this.rig);
      }
      this.lastPath = path;
      const effort = this.isMistake ? 0 : timeline.effort;
      const effortChanged = effort !== this.lastEffort;
      const overlayChanged = redraw || poseChanged || phaseChanged || effortChanged || (advancing && this.isMistake);
      if (overlayChanged) this.props.updateDynamicProps(this.rig, this.camera, poseChanged);
      if (poseChanged || phaseChanged || effortChanged || (advancing && this.isMistake)) {
        this.muscleReading = this.muscles.update(this.rig, relaxing ? 'stretch' : phase, this.isMistake, time, poseChanged, effort);
      }
      const angleDeg = overlayChanged ? this.overlays.update(
        this.rig, this.camera, this.viewportWidth, this.viewportHeight, phase,
        this.isMistake, time, this.showLabels, this.renderedMode === 'skeleton', this.mobile, relaxing || part === '就位' || part === '完成', poseChanged, effort
      ) : this.overlays.angleDeg;
      this.lastPhase = phase;
      this.lastEffort = effort;
      // Breathing moves the skin only. Reuse the previous muscle image when
      // camera, muscle geometry and contraction uniforms are unchanged.
      refreshMuscles ||= overlayChanged;
      redraw ||= overlayChanged || breathChanged;
      if (this.camTransition || cameraMoved || (this.isPlaying && !this.playbackSuspended)) this.resumeFrames();

      this.onTelemetry?.({
        phase, phaseIndex, part, phaseRemainingSec: timeline.remaining,
        phaseDurationSec: this.currentSpec.phases[phaseIndex].durationSec,
        phaseProgress: timeline.progress, relaxing, angleDeg, ...this.muscleReading,
        isPlaying: this.isPlaying, isMistake: this.isMistake,
      });
    }

    if (redraw) {
      if (refreshMuscles && this.hasSurface && this.renderedMode === 'skin') this.windowPass.render(this.renderer, this.camera);
      this.renderer.render(this.scene, this.camera);
      if (this.reportAtlasFrame) {
        this.reportAtlasFrame = false;
        const mark = 'stretch-' + this.renderedMode + '-drawn';
        performance.clearMarks(mark);
        performance.mark(mark);
        this.options.onAnatomyChange?.(this.renderedMode, 'ready');
      }
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    ++this.viewRequest;
    clearTimeout(this.atlasTimer);
    this.atlas?.dispose();
    clearTimeout(this.fallbackTimer);
    this.stopFrames();
    this.resizeObserver.disconnect();
    document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    const canvas = this.renderer.domElement;
    canvas.removeEventListener('dblclick', this.handleDoubleClick);
    canvas.removeEventListener('webglcontextlost', this.handleContextLost);
    canvas.removeEventListener('webglcontextrestored', this.handleContextRestored);
    this.controls.removeEventListener('change', this.handleOrbitChange);
    this.controls.dispose();
    this.props.dispose();
    this.rig.disposeSurface();
    this.muscles.dispose();
    this.windowPass.dispose();

    const geometries = new Set<THREE.BufferGeometry>();
    const materials = new Set<THREE.Material>();
    this.scene.traverse((object) => {
      if (!(object instanceof THREE.Mesh || object instanceof THREE.Line)) return;
      geometries.add(object.geometry);
      const meshMaterials = Array.isArray(object.material) ? object.material : [object.material];
      meshMaterials.forEach((material) => materials.add(material));
    });
    geometries.forEach((geometry) => geometry.dispose());
    materials.forEach((material) => material.dispose());
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    canvas.remove();
    this.overlayContainer.replaceChildren();
  }
}
