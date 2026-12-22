import * as THREE from 'three';
import {
  DEFAULT_SQUISHY_CONFIG,
  type AsmrSettings,
  type HealingEvent,
  type IAsmrAudioEngine,
  type InteractionTool,
  type PouchStyle,
  type SquishyConfig,
  type SquishyControllerAPI,
  type SquishyStats,
} from '../types/squishy';
import { SoftBodySolver } from './physics/SoftBodySolver';
import { createSquishyShape, syncDecals, type SquishyShapeBundle } from './shapes/ShapeFactory';
import { SquishyMaterial } from './rendering/SquishyMaterial';
import { StudioScene } from './rendering/StudioScene';
import { PouchRenderer } from './rendering/PouchRenderer';
import { InclusionsSystem, type BobaPopEvent } from './rendering/InclusionsSystem';
import { PourDemoldEffect } from './rendering/PourDemoldEffect';

const HEALING_SQUISH_QUOTES = [
  '软乎乎的烦恼都被捏走啦 ~',
  '手心满是奶油果冻的治愈感 ✨',
  '再捏一下，今天也要元气满满！',
  '慢一点，感受这一刻的 Q 弹解压 🍓',
  '所有小情绪都揉进软糯糯里吧 ~',
  '手感太上头了，根本停不下来！',
];

const HEALING_POP_QUOTES = [
  '啵！压力瞬间清零 ✨',
  '清脆爆珠连击！太解压啦 ~',
  '哇，藏在里面的爆珠被你戳破啦！',
  '啵啵啵！多巴胺飙升中 🫧',
];

const HEALING_FEVER_QUOTES = [
  '✨ 治愈心流时刻！烦恼全散退 ~',
  '🫧 解压值拉满！进入软糯梦幻时刻 ✨',
  '🍓 100% 治愈达成，你值得这一刻放松！',
];

const FEVER_DURATION = 6.5;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

class SquishyAppControllerImpl implements SquishyControllerAPI {
  private readonly audio: IAsmrAudioEngine;
  private config: SquishyConfig;
  private tool: InteractionTool = 'knead';

  private container: HTMLElement | null = null;
  private studio: StudioScene | null = null;
  private bodyGroup: THREE.Group | null = null;
  private bodyMesh: THREE.Mesh<THREE.BufferGeometry, SquishyMaterial> | null = null;
  private bundle: SquishyShapeBundle | null = null;
  private solver: SoftBodySolver | null = null;
  private material: SquishyMaterial | null = null;
  private pouch: PouchRenderer | null = null;
  private inclusions: InclusionsSystem | null = null;
  private demold: PourDemoldEffect | null = null;

  private rafId: number | null = null;
  private lastFrameMs = 0;
  private elapsedSeconds = 0;
  private fpsAccumTime = 0;
  private fpsFrames = 0;
  private currentFps = 60;
  private disposed = false;

  // Pointer interaction state
  private activePointerId: number | null = null;
  private lastClientX = 0;
  private lastClientY = 0;
  private lastDragSoundAt = 0;
  private lastCrinkleSoundAt = 0;
  private lastStretchSoundAt = 0;
  private activeLocalPoint = new THREE.Vector3();
  private stretchPlaneAnchor = new THREE.Vector3();
  private hasActiveLocalPoint = false;
  private dragAccumDistance = 0;

  // Scratch vectors (zero per-frame allocations)
  private readonly tmpLocal = new THREE.Vector3();
  private readonly tmpWorld = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpSway = new THREE.Vector2();

  // Stats & healing state
  private stats: SquishyStats;
  private feverRemaining = 0;
  private lastStatsEmitMs = 0;
  private healingEventId = 1;
  private lastHealingAt = 0;
  private nextSquishMilestone = 5;
  private pouchWasHiddenForDemold = false;

  private readonly statsListeners = new Set<(stats: SquishyStats) => void>();
  private readonly healingListeners = new Set<(event: HealingEvent) => void>();

  constructor(audioEngine: IAsmrAudioEngine, initialConfig?: Partial<SquishyConfig>) {
    this.audio = audioEngine;
    this.config = { ...DEFAULT_SQUISHY_CONFIG, ...initialConfig };
    this.stats = {
      squishCount: 0,
      poppedCount: 0,
      stressRelief: 0,
      feverActive: false,
      currentDeformation: 0,
      remainingBobas: this.config.bobaCount,
      totalBobas: this.config.bobaCount,
      pouchIntact: this.config.pouchStyle !== 'none',
      isDemolding: false,
      fps: 60,
    };
  }

  mount(container: HTMLElement): void {
    if (this.studio) this.dispose();
    this.disposed = false;
    this.container = container;

    const studio = new StudioScene(container, {
      theme: this.config.studioTheme,
      maxPixelRatio: 2,
      pointerOrbit: true,
    });
    this.studio = studio;

    const bodyGroup = new THREE.Group();
    bodyGroup.name = 'squishyBodyGroup';
    studio.toyRoot.add(bodyGroup);
    this.bodyGroup = bodyGroup;

    const material = new SquishyMaterial({
      preset: this.config.material,
      primaryColor: this.config.primaryColor,
      secondaryColor: this.config.secondaryColor,
      translucency: this.config.translucency,
      glitterDensity: this.config.glitterDensity,
      shapeHeight: 1.2,
    });
    this.material = material;

    const pouch = new PouchRenderer({ clearance: 0.22 });
    studio.toyRoot.add(pouch.getGroup());
    this.pouch = pouch;

    const inclusions = new InclusionsSystem({
      onBobaPop: this.handleBobaPop,
      popStrainThreshold: 0.22,
      comboWindow: 1.8,
      renderOrder: 0,
    });
    bodyGroup.add(inclusions.getGroup());
    this.inclusions = inclusions;

    const demold = new PourDemoldEffect({ feverCount: 44 });
    studio.toyRoot.add(demold.getGroup());
    this.demold = demold;

    // Build initial shape
    this.loadShape(this.config.shape, false);

    // Apply initial pouch state
    if (this.config.pouchStyle !== 'none') {
      pouch.setStyle(this.config.pouchStyle);
    }

    // Override StudioScene's hit test so clicks on body OR intact pouch engage squish tools
    // instead of orbiting the camera (and ignore fever particles / decals).
    studio.setToyHitTest((clientX, clientY) => this.pickInteractive(clientX, clientY) !== null);

    // Attach our pointer handlers directly to the WebGL canvas
    const dom = studio.domElement;
    dom.addEventListener('pointerdown', this.onPointerDown);
    dom.addEventListener('pointermove', this.onPointerMove);
    dom.addEventListener('pointerup', this.onPointerUp);
    dom.addEventListener('pointercancel', this.onPointerUp);
    dom.addEventListener('dblclick', this.onDoubleClick);

    this.syncBobaStats();
    this.emitStats(true);

    this.lastFrameMs = performance.now();
    this.rafId = requestAnimationFrame(this.tick);
  }

  dispose(): void {
    this.disposed = true;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }

    if (this.studio) {
      const dom = this.studio.domElement;
      dom.removeEventListener('pointerdown', this.onPointerDown);
      dom.removeEventListener('pointermove', this.onPointerMove);
      dom.removeEventListener('pointerup', this.onPointerUp);
      dom.removeEventListener('pointercancel', this.onPointerUp);
      dom.removeEventListener('dblclick', this.onDoubleClick);
    }

    this.activePointerId = null;
    this.hasActiveLocalPoint = false;

    this.inclusions?.dispose();
    this.inclusions = null;

    this.pouch?.dispose();
    this.pouch = null;

    this.demold?.dispose();
    this.demold = null;

    this.bundle?.dispose();
    this.bundle = null;

    this.material?.dispose();
    this.material = null;

    this.bodyMesh = null;
    this.bodyGroup = null;
    this.solver = null;

    this.studio?.dispose();
    this.studio = null;
    this.container = null;
  }

  // -------------------------------------------------------------------------
  // Configuration & Public Actions
  // -------------------------------------------------------------------------

  getConfig(): SquishyConfig {
    return { ...this.config };
  }

  updateConfig(partial: Partial<SquishyConfig>): void {
    const prev = this.config;
    const next: SquishyConfig = {
      ...prev,
      ...partial,
      softness: clamp(partial.softness ?? prev.softness, 0.2, 1.0),
      reboundSpeed: clamp(partial.reboundSpeed ?? prev.reboundSpeed, 0.15, 1.0),
      translucency: clamp(partial.translucency ?? prev.translucency, 0.0, 1.0),
      glitterDensity: clamp(partial.glitterDensity ?? prev.glitterDensity, 0.0, 1.0),
      bobaCount: Math.round(clamp(partial.bobaCount ?? prev.bobaCount, 0, 12)),
    };
    this.config = next;

    const shapeChanged = next.shape !== prev.shape;
    const themeChanged = next.studioTheme !== prev.studioTheme;
    const pouchChanged = next.pouchStyle !== prev.pouchStyle;
    const physicsChanged =
      next.softness !== prev.softness || next.reboundSpeed !== prev.reboundSpeed;
    const sparkleTriggered =
      next.inclusionType !== prev.inclusionType ||
      next.bobaCount > prev.bobaCount ||
      next.glitterDensity > prev.glitterDensity + 0.15;

    if (themeChanged && this.studio) {
      this.studio.setTheme(next.studioTheme);
    }

    if (shapeChanged) {
      this.loadShape(next.shape, true);
    } else {
      if (this.material) {
        this.material.setOptions({
          preset: next.material,
          primaryColor: next.primaryColor,
          secondaryColor: next.secondaryColor,
          translucency: next.translucency,
          glitterDensity: next.glitterDensity,
          shapeHeight: this.bundle?.height ?? 1.2,
        });
      }
      if (this.studio) {
        this.studio.setShadowTint(next.primaryColor, next.translucency);
      }
      if (physicsChanged && this.solver) {
        this.solver.setParams({
          softness: next.softness,
          reboundSpeed: next.reboundSpeed,
        });
      }
      if (this.inclusions && this.bundle) {
        this.inclusions.rebuild(
          next,
          { radius: this.bundle.boundingRadius, height: this.bundle.height, centerY: this.bundle.height * 0.5 },
          (out) => this.bundle!.sampleInteriorPoint(out, 0.16),
        );
      }
    }

    if (pouchChanged && this.pouch) {
      this.applyPouchStyleInternal(next.pouchStyle);
    }

    if (sparkleTriggered && !shapeChanged) {
      this.audio.trigger({ type: 'sprinkle' });
    }

    this.syncBobaStats();
    this.emitStats(true);
  }

  setTool(tool: InteractionTool): void {
    if (this.tool === tool) return;
    if (this.solver?.isInteracting()) {
      this.solver.endInteraction();
    }
    this.activePointerId = null;
    this.hasActiveLocalPoint = false;
    this.tool = tool;
  }

  setPouchStyle(style: PouchStyle): void {
    if (this.config.pouchStyle === style && (style === 'none' || this.pouch?.isIntact())) {
      return;
    }
    this.config = { ...this.config, pouchStyle: style };
    this.applyPouchStyleInternal(style);
    this.emitStats(true);
  }

  tearPouch(): void {
    if (!this.pouch || !this.pouch.isIntact()) return;
    const started = this.pouch.tearOpen(() => {
      if (this.disposed) return;
      this.config = { ...this.config, pouchStyle: 'none' };
      this.stats.pouchIntact = false;
      this.emitStats(true);
    });
    if (!started) return;

    this.stats.pouchIntact = false;
    this.audio.trigger({ type: 'pouch-tear' });
    this.addStressRelief(14);
    this.emitHealing('撕袋成功！丝滑裸捏手感已解锁 ✨', 'tear', true);
    this.solver?.slap(null, 0.35);
    this.emitStats(true);
  }

  refillBobas(): void {
    if (!this.inclusions || !this.bundle) return;
    if (this.config.bobaCount <= 0) {
      this.config = { ...this.config, bobaCount: 8, inclusionType: 'boba-pop' };
      this.inclusions.rebuild(
        this.config,
        { radius: this.bundle.boundingRadius, height: this.bundle.height, centerY: this.bundle.height * 0.5 },
        (out) => this.bundle!.sampleInteriorPoint(out, 0.16),
        true,
      );
    } else {
      const refilled = this.inclusions.refillBobas();
      if (refilled === 0) {
        this.inclusions.rebuild(
          this.config,
          { radius: this.bundle.boundingRadius, height: this.bundle.height, centerY: this.bundle.height * 0.5 },
          (out) => this.bundle!.sampleInteriorPoint(out, 0.16),
          true,
        );
      }
    }
    this.audio.trigger({ type: 'sprinkle' });
    this.solver?.slap(null, 0.25);
    this.syncBobaStats();
    this.emitHealing('爆爆珠已装满！快戳破它们 🫧', 'pop', true);
    this.emitStats(true);
  }

  triggerDemoldReplay(): void {
    if (!this.demold || !this.bundle || !this.bodyGroup) return;
    if (this.demold.isPlaying()) return;

    // End any active drag cleanly
    if (this.solver?.isInteracting()) {
      this.solver.endInteraction();
    }
    this.activePointerId = null;
    this.hasActiveLocalPoint = false;
    this.solver?.reset();
    if (this.bundle) syncDecals(this.bundle);

    // Temporarily tuck pouch away during mold pour/peel so they don't overlap
    if (this.pouch && this.pouch.getGroup().visible) {
      this.pouchWasHiddenForDemold = true;
      this.pouch.getGroup().visible = false;
    } else {
      this.pouchWasHiddenForDemold = false;
    }

    this.stats.isDemolding = true;
    this.emitStats(true);

    this.demold.play(
      { radius: this.bundle.boundingRadius, height: this.bundle.height, centerY: this.bundle.height * 0.5 },
      this.config.primaryColor,
      this.config.secondaryColor,
      {
        onPourStart: () => {
          if (this.disposed || !this.bodyGroup) return;
          this.bodyGroup.visible = false;
          this.audio.trigger({ type: 'pour-start' });
        },
        onDemoldPop: () => {
          if (this.disposed || !this.bodyGroup) return;
          this.bodyGroup.visible = true;
          this.audio.trigger({ type: 'demold-pop' });
          this.solver?.slap(null, 0.62);
          this.addStressRelief(12);
          this.emitHealing('啵！新鲜硅胶 Q 弹脱模 ✨', 'demold', true);
        },
        onComplete: () => {
          if (this.disposed) return;
          if (this.bodyGroup) this.bodyGroup.visible = true;
          if (this.pouchWasHiddenForDemold && this.pouch && this.config.pouchStyle !== 'none') {
            this.pouch.getGroup().visible = true;
          }
          this.pouchWasHiddenForDemold = false;
          this.stats.isDemolding = false;
          this.emitStats(true);
        },
      },
    );
  }

  triggerSlap(): void {
    if (!this.solver || this.stats.isDemolding) return;
    this.audio.unlock();
    const inPouch = Boolean(this.pouch?.isIntact());
    this.solver.slap(null, 0.88);
    this.audio.trigger({
      type: 'slap',
      power: 0.88,
      material: this.config.material,
      inPouch,
    });
    if (inPouch && this.pouch && this.bundle) {
      this.tmpLocal.set(0, this.bundle.height * 0.75, 0);
      this.pouch.applyInteraction(this.tmpLocal, 0.85);
      this.audio.trigger({ type: 'pouch-crinkle', intensity: 0.7 });
    }
    if (this.inclusions && this.bundle) {
      this.tmpLocal.set(0, this.bundle.height * 0.5, 0);
      this.inclusions.popNearest(this.tmpLocal, 0.55);
    }
    this.recordSquish(9);
  }

  resetDeformation(): void {
    this.solver?.reset();
    if (this.bundle) syncDecals(this.bundle);
    this.studio?.resetCamera();
    this.emitStats(true);
  }

  captureSnapshot(): string | null {
    if (!this.studio) return null;
    return this.studio.captureSnapshot('image/png');
  }

  setAsmrSettings(settings: Partial<AsmrSettings>): void {
    this.audio.updateSettings(settings);
  }

  unlockAudio(): void {
    this.audio.unlock();
  }

  subscribeStats(listener: (stats: SquishyStats) => void): () => void {
    this.statsListeners.add(listener);
    listener({ ...this.stats });
    return () => {
      this.statsListeners.delete(listener);
    };
  }

  subscribeHealing(listener: (event: HealingEvent) => void): () => void {
    this.healingListeners.add(listener);
    return () => {
      this.healingListeners.delete(listener);
    };
  }

  // -------------------------------------------------------------------------
  // Shape & Pouch Setup
  // -------------------------------------------------------------------------

  private loadShape(shapeId: SquishyConfig['shape'], withBounce: boolean): void {
    if (!this.studio || !this.bodyGroup || !this.material) return;

    // Clean up previous shape meshes
    if (this.bodyMesh) {
      this.bodyGroup.remove(this.bodyMesh);
      this.bodyMesh = null;
    }
    if (this.bundle) {
      for (const decal of this.bundle.decals) {
        this.bodyGroup.remove(decal.mesh);
      }
      this.bundle.dispose();
      this.bundle = null;
    }

    const bundle = createSquishyShape(shapeId);
    this.bundle = bundle;

    this.material.setOptions({
      preset: this.config.material,
      primaryColor: this.config.primaryColor,
      secondaryColor: this.config.secondaryColor,
      translucency: this.config.translucency,
      glitterDensity: this.config.glitterDensity,
      shapeHeight: bundle.height,
    });

    const bodyMesh = new THREE.Mesh(bundle.geometry, this.material);
    bodyMesh.name = `squishy:${shapeId}`;
    bodyMesh.castShadow = true;
    bodyMesh.receiveShadow = false;
    // Keep body below pouch (20–24) and above opaque internal inclusions (0)
    bodyMesh.renderOrder = 1;
    this.bodyMesh = bodyMesh;

    this.bodyGroup.add(bodyMesh);
    for (const decal of bundle.decals) {
      this.bodyGroup.add(decal.mesh);
    }

    const solver = new SoftBodySolver(bundle, {
      softness: this.config.softness,
      reboundSpeed: this.config.reboundSpeed,
    });
    this.solver = solver;

    this.studio.frameToy(bundle.boundingRadius, bundle.height);
    this.studio.setShadowTint(this.config.primaryColor, this.config.translucency);

    if (this.pouch) {
      this.pouch.setBounds(bundle.boundingRadius, bundle.height, bundle.height * 0.5);
      this.pouch.setBoxiness(shapeId === 'cheese-toast' ? 10 : 2.6);
      this.pouch.setFloorY(0);
    }

    if (this.inclusions) {
      this.inclusions.rebuild(
        this.config,
        { radius: bundle.boundingRadius, height: bundle.height, centerY: bundle.height * 0.5 },
        (out) => bundle.sampleInteriorPoint(out, 0.16),
        true,
      );
    }

    if (this.demold) {
      this.demold.setFeverArea({
        innerRadius: bundle.boundingRadius * 1.15,
        outerRadius: bundle.boundingRadius * 2.5,
        baseY: 0.12,
        height: bundle.height * 2.1,
      });
    }

    if (withBounce) {
      solver.slap(null, 0.34);
      this.audio.trigger({
        type: 'release',
        elasticity: clamp(this.config.reboundSpeed, 0.25, 1),
        material: this.config.material,
        inPouch: Boolean(this.pouch?.isIntact()),
      });
    }
  }

  private applyPouchStyleInternal(style: PouchStyle): void {
    if (!this.pouch) return;
    if (this.demold?.isPlaying()) {
      this.demold.stop(false);
      if (this.bodyGroup) this.bodyGroup.visible = true;
      this.stats.isDemolding = false;
    }
    this.pouch.getGroup().visible = true;
    this.pouch.setStyle(style);
    this.stats.pouchIntact = this.pouch.isIntact();
    if (style !== 'none') {
      this.audio.trigger({ type: 'pouch-wrap' });
      this.emitHealing('已套上透明 OPP 袋，隔袋搓捏超脆响 ~', 'squish', true);
    }
  }

  // -------------------------------------------------------------------------
  // Pointer Interaction
  // -------------------------------------------------------------------------

  private pickInteractive(clientX: number, clientY: number): THREE.Intersection | null {
    if (!this.studio || !this.bodyMesh || this.stats.isDemolding) return null;
    const bodyHit = this.studio.pickToy(clientX, clientY, this.bodyMesh);
    if (bodyHit) return bodyHit;
    if (this.pouch && this.pouch.isIntact()) {
      return this.studio.pickToy(clientX, clientY, this.pouch.getGroup());
    }
    return null;
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    if (!this.studio || !this.solver || !this.bodyMesh || this.stats.isDemolding) return;
    if (this.studio.isOrbiting()) return;

    this.audio.unlock();

    const hit = this.pickInteractive(event.clientX, event.clientY);
    if (!hit) return;

    const ray = this.studio.getPointerRay(event.clientX, event.clientY);
    this.tmpLocal.copy(hit.point);
    this.studio.toyRoot.worldToLocal(this.tmpLocal);

    // Compute ray direction in toy-local space
    this.tmpWorld.copy(hit.point).add(ray.direction);
    this.studio.toyRoot.worldToLocal(this.tmpWorld);
    this.tmpDir.subVectors(this.tmpWorld, this.tmpLocal).normalize();

    const pressure = event.pressure > 0 && event.pointerType !== 'mouse' ? clamp(event.pressure * 1.15, 0.45, 1) : 0.9;
    const inPouch = Boolean(this.pouch?.isIntact());

    this.activeLocalPoint.copy(this.tmpLocal);
    this.hasActiveLocalPoint = true;

    if (this.tool === 'slap') {
      this.solver.beginInteraction('slap', this.tmpLocal, this.tmpDir, pressure);
      this.audio.trigger({
        type: 'slap',
        power: pressure,
        material: this.config.material,
        inPouch,
      });
      if (inPouch && this.pouch) {
        const crinkle = this.pouch.applyInteraction(this.tmpLocal, 0.9);
        this.audio.trigger({ type: 'pouch-crinkle', intensity: Math.max(0.5, crinkle) });
      }
      this.inclusions?.popNearest(this.tmpLocal, 0.45);
      this.recordSquish(8);
      return;
    }

    this.activePointerId = event.pointerId;
    this.lastClientX = event.clientX;
    this.lastClientY = event.clientY;
    this.dragAccumDistance = 0;
    this.stretchPlaneAnchor.copy(hit.point);

    try {
      this.studio.domElement.setPointerCapture(event.pointerId);
    } catch {
      // Ignore pointer capture errors
    }

    this.solver.beginInteraction(this.tool, this.tmpLocal, this.tmpDir, pressure);

    if (this.tool === 'poke') {
      this.audio.trigger({
        type: 'poke',
        depth: pressure,
        material: this.config.material,
        inPouch,
      });
    } else if (this.tool === 'stretch') {
      this.audio.trigger({
        type: 'press',
        intensity: pressure * 0.7,
        material: this.config.material,
        inPouch,
      });
    } else {
      this.audio.trigger({
        type: 'press',
        intensity: pressure,
        material: this.config.material,
        inPouch,
      });
    }

    if (inPouch && this.pouch) {
      const crinkle = this.pouch.applyInteraction(this.tmpLocal, pressure * 0.85);
      this.audio.trigger({ type: 'pouch-crinkle', intensity: Math.max(0.35, crinkle) });
      this.lastCrinkleSoundAt = performance.now();
    }

    this.recordSquish(5);
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (event.pointerId !== this.activePointerId) return;
    if (!this.studio || !this.solver || !this.bodyMesh) return;

    // Stand down if second finger starts pinch-zooming
    if (this.studio.isOrbiting()) {
      this.finishActivePointer(event.pointerId);
      return;
    }

    const dx = event.clientX - this.lastClientX;
    const dy = event.clientY - this.lastClientY;
    const pixelStep = Math.hypot(dx, dy);
    this.lastClientX = event.clientX;
    this.lastClientY = event.clientY;
    this.dragAccumDistance += pixelStep;

    const pressure = event.pressure > 0 && event.pointerType !== 'mouse' ? clamp(event.pressure * 1.15, 0.45, 1) : 0.9;
    const inPouch = Boolean(this.pouch?.isIntact());
    const now = performance.now();

    if (this.tool === 'stretch') {
      const worldDrag = this.studio.intersectViewPlane(
        event.clientX,
        event.clientY,
        this.stretchPlaneAnchor,
        this.tmpWorld,
      );
      if (worldDrag) {
        this.tmpLocal.copy(worldDrag);
        this.studio.toyRoot.worldToLocal(this.tmpLocal);
        this.solver.updateInteraction(this.tmpLocal, pressure);
        this.activeLocalPoint.copy(this.tmpLocal);

        const tension = this.solver.getToolIntensity();
        if (pixelStep > 2 && now - this.lastStretchSoundAt > 95) {
          this.audio.trigger({
            type: 'stretch',
            tension: clamp(tension, 0.15, 1),
            material: this.config.material,
          });
          this.lastStretchSoundAt = now;
        }
        if (inPouch && this.pouch && pixelStep > 2) {
          const crinkle = this.pouch.applyInteraction(this.tmpLocal, clamp(tension, 0.25, 0.9));
          if (now - this.lastCrinkleSoundAt > 85) {
            this.audio.trigger({ type: 'pouch-crinkle', intensity: crinkle });
            this.lastCrinkleSoundAt = now;
          }
        }
      }
    } else {
      const hit = this.pickInteractive(event.clientX, event.clientY);
      if (hit) {
        this.tmpLocal.copy(hit.point);
        this.studio.toyRoot.worldToLocal(this.tmpLocal);
      } else {
        const worldPlane = this.studio.intersectViewPlane(
          event.clientX,
          event.clientY,
          this.stretchPlaneAnchor,
          this.tmpWorld,
        );
        if (!worldPlane) return;
        this.tmpLocal.copy(worldPlane);
        this.studio.toyRoot.worldToLocal(this.tmpLocal);
      }

      this.solver.updateInteraction(this.tmpLocal, pressure);
      this.activeLocalPoint.copy(this.tmpLocal);

      const speed = clamp(pixelStep / 24, 0, 1);
      if (pixelStep > 2.5 && now - this.lastDragSoundAt > 90) {
        this.audio.trigger({
          type: 'drag',
          speed,
          pressure,
          material: this.config.material,
          inPouch,
        });
        this.lastDragSoundAt = now;
      }

      if (inPouch && this.pouch && pixelStep > 1.5) {
        const crinkle = this.pouch.applyInteraction(this.tmpLocal, clamp(0.3 + speed * 0.65, 0.25, 1));
        if (now - this.lastCrinkleSoundAt > 78) {
          this.audio.trigger({ type: 'pouch-crinkle', intensity: crinkle });
          this.lastCrinkleSoundAt = now;
        }
      }
    }

    if (this.dragAccumDistance > 85) {
      this.dragAccumDistance = 0;
      this.addStressRelief(3.2);
    }
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    if (event.pointerId !== this.activePointerId) return;
    this.finishActivePointer(event.pointerId);
  };

  private readonly onDoubleClick = (event: MouseEvent): void => {
    if (!this.studio || !this.solver || this.stats.isDemolding) return;
    const hit = this.pickInteractive(event.clientX, event.clientY);
    if (!hit) return;
    this.audio.unlock();
    this.tmpLocal.copy(hit.point);
    this.studio.toyRoot.worldToLocal(this.tmpLocal);
    const inPouch = Boolean(this.pouch?.isIntact());
    this.solver.slap(this.tmpLocal, 0.82);
    this.audio.trigger({
      type: 'slap',
      power: 0.82,
      material: this.config.material,
      inPouch,
    });
    if (inPouch && this.pouch) {
      const crinkle = this.pouch.applyInteraction(this.tmpLocal, 0.85);
      this.audio.trigger({ type: 'pouch-crinkle', intensity: Math.max(0.45, crinkle) });
    }
    this.inclusions?.popNearest(this.tmpLocal, 0.5);
    this.recordSquish(8);
  };

  private finishActivePointer(pointerId: number): void {
    if (this.studio) {
      try {
        this.studio.domElement.releasePointerCapture(pointerId);
      } catch {
        // Ignore if already released
      }
    }
    this.activePointerId = null;
    this.hasActiveLocalPoint = false;

    if (!this.solver) return;
    const releaseEnergy = this.solver.endInteraction();
    if (releaseEnergy > 0.08) {
      this.audio.trigger({
        type: 'release',
        elasticity: releaseEnergy,
        material: this.config.material,
        inPouch: Boolean(this.pouch?.isIntact()),
      });
    }
  }

  // -------------------------------------------------------------------------
  // Boba & Healing Events
  // -------------------------------------------------------------------------

  private readonly handleBobaPop = (event: BobaPopEvent): void => {
    this.stats.poppedCount += 1;
    this.stats.remainingBobas = event.remaining;
    this.stats.totalBobas = event.total;

    this.audio.trigger({
      type: 'boba-pop',
      pitchOffset: event.pitchOffset,
      combo: event.combo,
    });

    this.addStressRelief(event.allCleared ? 18 : 10);

    if (event.allCleared) {
      this.emitHealing('全部爆珠捏完啦！点右上角一键补珠 🫧', 'pop', true);
    } else if (event.combo >= 3) {
      this.emitHealing(`啵 ×${event.combo} 连击！超级解压 ✨`, 'pop', true);
    } else {
      const msg = HEALING_POP_QUOTES[(this.stats.poppedCount - 1) % HEALING_POP_QUOTES.length];
      this.emitHealing(msg, 'pop', false);
    }

    this.emitStats(true);
  };

  private recordSquish(reliefGain: number): void {
    this.stats.squishCount += 1;
    this.addStressRelief(reliefGain);

    if (this.stats.squishCount >= this.nextSquishMilestone) {
      const idx = Math.floor(this.stats.squishCount / 7) % HEALING_SQUISH_QUOTES.length;
      this.emitHealing(HEALING_SQUISH_QUOTES[idx], 'squish', false);
      this.nextSquishMilestone = this.stats.squishCount + 9;
    }

    this.emitStats(true);
  }

  private addStressRelief(amount: number): void {
    if (this.stats.feverActive) return;
    this.stats.stressRelief = clamp(this.stats.stressRelief + amount, 0, 100);
    if (this.stats.stressRelief >= 100) {
      this.stats.feverActive = true;
      this.feverRemaining = FEVER_DURATION;
      this.demold?.setFeverMode(true);
      this.audio.trigger({ type: 'fever' });
      const msg = HEALING_FEVER_QUOTES[Math.floor(Math.random() * HEALING_FEVER_QUOTES.length)];
      this.emitHealing(msg, 'fever', true);
      this.emitStats(true);
    }
  }

  private emitHealing(text: string, kind: HealingEvent['kind'], force: boolean): void {
    const now = performance.now();
    if (!force && now - this.lastHealingAt < 2600) return;
    this.lastHealingAt = now;
    const event: HealingEvent = {
      id: this.healingEventId++,
      text,
      kind,
    };
    this.healingListeners.forEach((listener) => listener(event));
  }

  private syncBobaStats(): void {
    if (!this.inclusions) return;
    const counts = this.inclusions.getBobaCounts();
    this.stats.remainingBobas = counts.remaining;
    this.stats.totalBobas = counts.total;
  }

  private emitStats(force = false): void {
    const now = performance.now();
    if (!force && now - this.lastStatsEmitMs < 66) return;
    this.lastStatsEmitMs = now;
    const snapshot: SquishyStats = { ...this.stats };
    this.statsListeners.forEach((listener) => listener(snapshot));
  }

  // -------------------------------------------------------------------------
  // Animation Loop
  // -------------------------------------------------------------------------

  private readonly tick = (nowMs: number): void => {
    if (this.disposed) return;
    this.rafId = requestAnimationFrame(this.tick);

    const dt = clamp((nowMs - this.lastFrameMs) / 1000, 0.0001, 0.05);
    this.lastFrameMs = nowMs;
    this.elapsedSeconds += dt;

    // FPS tracking
    this.fpsAccumTime += dt;
    this.fpsFrames += 1;
    if (this.fpsAccumTime >= 0.5) {
      this.currentFps = Math.round(this.fpsFrames / this.fpsAccumTime);
      this.stats.fps = this.currentFps;
      this.fpsAccumTime = 0;
      this.fpsFrames = 0;
    }

    // Fever timer
    if (this.stats.feverActive) {
      this.feverRemaining -= dt;
      this.stats.stressRelief = clamp((this.feverRemaining / FEVER_DURATION) * 100, 0, 100);
      if (this.feverRemaining <= 0) {
        this.stats.feverActive = false;
        this.stats.stressRelief = 0;
        this.demold?.setFeverMode(false);
        this.emitStats(true);
      }
    }

    // Step soft-body simulation
    const solver = this.solver;
    const bundle = this.bundle;
    if (solver && bundle) {
      const changed = solver.step(dt);
      if (changed) {
        syncDecals(bundle);
      }

      const deformation = solver.getGlobalDeformation();
      this.stats.currentDeformation = deformation;

      if (this.studio) {
        solver.getSway(this.tmpSway);
        this.studio.setContactShadow({
          radius: bundle.boundingRadius,
          spread: solver.getContactSpread(),
          deformation,
          x: this.tmpSway.x * 0.25,
          z: this.tmpSway.y * 0.25,
        });
      }

      // Sync internal glitter & popping boba with soft-body deformation
      if (this.inclusions) {
        const isInteracting = solver.isInteracting();
        this.inclusions.update(dt, {
          isInteracting,
          localPointerPos: this.hasActiveLocalPoint ? this.activeLocalPoint : null,
          tool: this.tool,
          sampleDeformation: (restPos, outPos) => solver.samplePoint(restPos, outPos),
          pressure: solver.getToolIntensity(),
        });
      }
    }

    this.material?.update(this.elapsedSeconds);
    this.pouch?.update(dt);
    this.demold?.update(dt);

    if (this.studio) {
      this.studio.update(dt);
      this.studio.render();
    }

    this.emitStats(false);
  };
}

export function createSquishyController(
  audioEngine: IAsmrAudioEngine,
  initialConfig?: Partial<SquishyConfig>,
): SquishyControllerAPI {
  return new SquishyAppControllerImpl(audioEngine, initialConfig);
}
