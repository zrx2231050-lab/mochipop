import * as THREE from 'three';
import type { InteractionTool } from '../../types/squishy';
import type { SoftBodyPointSampler, SquishyShapeBundle } from '../shapes/ShapeFactory';

/**
 * SoftBodySolver — real-time viscoelastic soft body for one MochiPop toy.
 *
 * Model (all in toy-local space, rest pose resting on y = 0):
 *
 *   position_i = G( rest_i + u_i )
 *
 *   u_i   per-vertex displacement, a damped spring field coupled through the
 *         mesh Laplacian (so dents have soft shoulders and wobbles travel).
 *   m_i   viscoelastic memory: the imprint the silicone "remembers". Low
 *         `reboundSpeed` makes it creep under the finger and recover slowly,
 *         leaving a slow-rising dent. High `reboundSpeed` keeps it near zero
 *         and under-damps the springs, so the toy snaps back and jiggles.
 *   G     two whole-body modes: a volume-preserving squash/stretch and a
 *         top-heavy sway. They give the squash-and-stretch jelly wobble.
 *
 * Volume is preserved twice over: every press carries a displaced-volume
 * bulge ring around the dent, and a pressure term pushes the whole skin
 * outward in proportion to the volume the toy has lost.
 *
 * Per frame the solver writes `position`, `normal` and `aStrain` on the
 * bundle geometry. Nothing is allocated after construction.
 */

export interface SoftBodyParams {
  /** 0.2 (firm) .. 1.0 (ultra squishy). */
  softness: number;
  /** 0.15 (slow-rebound memory foam) .. 1.0 (bouncy jelly). */
  reboundSpeed: number;
}

const FLOOR_Y = 0.01;
const SUBSTEP = 1 / 120;
const MAX_SUBSTEPS = 5;
/** Extra stiffness and damping (critically damped) directly under the tool. */
const TOOL_STIFFNESS = 2600;
const TOOL_DAMPING = 92;
/** Support radius of the surface interpolation kernel used by `samplePoint`. */
const SURFACE_KERNEL = 0.11;
const HASH_CELL = SURFACE_KERNEL * 2;
const LATTICE_CELL = 0.17;
/** Lateral bulge profile of the squash mode: base amount plus extra around the waist. */
const WAIST_BASE = 0.6;
const WAIST_BULGE = 0.6;

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export class SoftBodySolver implements SoftBodyPointSampler {
  readonly vertexCount: number;

  // --- mesh -----------------------------------------------------------------
  private readonly geometry: THREE.BufferGeometry;
  private readonly rest: Float32Array;
  private readonly restNormal: Float32Array;
  private readonly indices: ArrayLike<number>;
  private readonly positionAttr: THREE.BufferAttribute;
  private readonly normalAttr: THREE.BufferAttribute;
  private readonly strainAttr: THREE.BufferAttribute | null;
  private readonly pos: Float32Array;
  private readonly nrm: Float32Array;
  private readonly strain: Float32Array;
  /** Analytic rest normal minus the face-averaged rest normal (keeps the rest pose pixel-identical). */
  private readonly normalCorrection: Float32Array;
  private readonly neighborStart: Uint32Array;
  private readonly neighbors: Uint32Array;
  private readonly restEdge: Float32Array;
  /** Rest area-weighted normal per vertex; `sum(areaNormal_i . u_i)` is the linearised volume change. */
  private readonly areaNormal: Float32Array;
  private readonly restVolume: number;
  /** 0 on the table, 1 above it: keeps the base from sliding when the toy is pulled. */
  private readonly grip: Float32Array;
  private readonly height: number;
  private readonly restRadius: number;

  // --- simulation state -----------------------------------------------------
  private readonly u: Float32Array;
  private readonly v: Float32Array;
  private readonly m: Float32Array;
  private readonly acc: Float32Array;
  private readonly toolWeight: Float32Array;
  private readonly toolTarget: Float32Array;
  private readonly dampScratch: Float32Array;
  private readonly lowVertices: Uint32Array;
  private readonly lowRestRadius: number;

  private squash = 0;
  private squashVel = 0;
  private swayX = 0;
  private swayZ = 0;
  private swayVelX = 0;
  private swayVelZ = 0;

  // --- interpolation structures for samplePoint -----------------------------
  private readonly hashMin = new THREE.Vector3();
  private readonly hashDim = new Int32Array(3);
  private readonly hashStart: Uint32Array;
  private readonly hashItems: Uint32Array;
  private readonly latMin = new THREE.Vector3();
  private readonly latDim = new Int32Array(3);
  private readonly lattice: Float32Array;
  private readonly latticeAcc: Float32Array;
  private readonly latticeWeight: Float32Array;

  // --- parameters -----------------------------------------------------------
  private softness = 0.8;
  private reboundSpeed = 0.8;
  private stiffness = 400;
  private damping = 6;
  private coupling = 3200;
  private viscosity = 10;
  private pressureGain = 480;
  private memoryCreep = 1;
  private memoryRecover = 10;
  private bounce = 1;
  private modeOmega = 16;
  private modeZeta = 0.2;

  // --- contact --------------------------------------------------------------
  private tool: InteractionTool | null = null;
  private readonly contactRest = new THREE.Vector3();
  private readonly contactGoal = new THREE.Vector3();
  private readonly pushDir = new THREE.Vector3(0, -1, 0);
  private readonly pushGoal = new THREE.Vector3(0, -1, 0);
  private readonly smear = new THREE.Vector3();
  private readonly grabOrigin = new THREE.Vector3();
  private readonly pull = new THREE.Vector3();
  private readonly pullGoal = new THREE.Vector3();
  private pressure = 1;
  private depth = 0;
  private engage = 0;
  private squashTarget = 0;
  private swayTargetX = 0;
  private swayTargetZ = 0;
  private holdTime = 0;
  private toolRadius = 0.4;
  private thickness = 1;
  private readonly scratch = new THREE.Vector3();
  private readonly signedDistance: (point: THREE.Vector3) => number;
  private latNode!: Uint32Array;
  private latFrac!: Float32Array;
  private meanU2 = 0;
  private meanV2 = 0;

  // --- bookkeeping ----------------------------------------------------------
  private accumulator = 0;
  private awake = true;
  private quietFrames = 0;
  private globalDeformation = 0;
  private contactSpread = 0;
  private footprintRadius: number;
  private wobble = 0;

  constructor(bundle: SquishyShapeBundle, params?: Partial<SoftBodyParams>) {
    const n = bundle.vertexCount;
    this.vertexCount = n;
    this.geometry = bundle.geometry;
    this.rest = bundle.restPositions;
    this.restNormal = bundle.restNormals;
    this.height = bundle.height;
    this.restRadius = bundle.boundingRadius;
    this.footprintRadius = bundle.boundingRadius;
    this.signedDistance = bundle.signedDistance;

    const index = bundle.geometry.getIndex();
    if (!index) throw new Error('SoftBodySolver: geometry must be indexed');
    this.indices = index.array;
    this.positionAttr = bundle.geometry.getAttribute('position') as THREE.BufferAttribute;
    this.normalAttr = bundle.geometry.getAttribute('normal') as THREE.BufferAttribute;
    this.strainAttr = (bundle.geometry.getAttribute('aStrain') as THREE.BufferAttribute | undefined) ?? null;
    this.pos = this.positionAttr.array as Float32Array;
    this.nrm = this.normalAttr.array as Float32Array;
    this.strain = this.strainAttr ? (this.strainAttr.array as Float32Array) : new Float32Array(n);

    this.u = new Float32Array(n * 3);
    this.v = new Float32Array(n * 3);
    this.m = new Float32Array(n * 3);
    this.acc = new Float32Array(n * 3);
    this.toolWeight = new Float32Array(n);
    this.toolTarget = new Float32Array(n * 3);
    this.dampScratch = new Float32Array(n);
    this.grip = new Float32Array(n);
    for (let i = 0; i < n; i++) this.grip[i] = smoothstep(0, 0.14, this.rest[i * 3 + 1]);

    // Vertices near the table define the footprint used for the contact shadow.
    const low: number[] = [];
    let lowRadius = 0;
    for (let i = 0; i < n; i++) {
      if (this.rest[i * 3 + 1] < bundle.height * 0.2) {
        low.push(i);
        lowRadius += Math.hypot(this.rest[i * 3], this.rest[i * 3 + 2]);
      }
    }
    this.lowVertices = Uint32Array.from(low);
    this.lowRestRadius = Math.max(lowRadius / Math.max(low.length, 1), 1e-3);

    // Adjacency (CSR) and rest edge lengths.
    const sets: Array<Set<number>> = Array.from({ length: n }, () => new Set<number>());
    const idx = this.indices;
    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t], b = idx[t + 1], c = idx[t + 2];
      sets[a].add(b).add(c);
      sets[b].add(a).add(c);
      sets[c].add(a).add(b);
    }
    this.neighborStart = new Uint32Array(n + 1);
    for (let i = 0; i < n; i++) this.neighborStart[i + 1] = this.neighborStart[i] + sets[i].size;
    this.neighbors = new Uint32Array(this.neighborStart[n]);
    this.restEdge = new Float32Array(this.neighborStart[n]);
    const rest = this.rest;
    for (let i = 0; i < n; i++) {
      let cursor = this.neighborStart[i];
      for (const j of sets[i]) {
        this.neighbors[cursor] = j;
        this.restEdge[cursor] = Math.max(
          Math.hypot(rest[j * 3] - rest[i * 3], rest[j * 3 + 1] - rest[i * 3 + 1], rest[j * 3 + 2] - rest[i * 3 + 2]),
          1e-5,
        );
        cursor++;
      }
    }

    // Rest volume, area normals and the analytic-normal correction.
    this.areaNormal = new Float32Array(n * 3);
    this.normalCorrection = new Float32Array(n * 3);
    this.restVolume = Math.max(this.accumulateFaceNormals(rest, this.areaNormal), 1e-3);
    for (let i = 0; i < n * 3; i += 3) {
      const ax = this.areaNormal[i], ay = this.areaNormal[i + 1], az = this.areaNormal[i + 2];
      const len = Math.hypot(ax, ay, az) || 1;
      this.normalCorrection[i] = this.restNormal[i] - ax / len;
      this.normalCorrection[i + 1] = this.restNormal[i + 1] - ay / len;
      this.normalCorrection[i + 2] = this.restNormal[i + 2] - az / len;
      // Each face contributes its full normal to three vertices; a third each
      // makes sum(areaNormal . u) the first-order volume change.
      this.areaNormal[i] = ax / 6;
      this.areaNormal[i + 1] = ay / 6;
      this.areaNormal[i + 2] = az / 6;
    }

    // Bounds shared by the spatial hash and the interior lattice.
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < n * 3; i += 3) {
      minX = Math.min(minX, rest[i]); maxX = Math.max(maxX, rest[i]);
      minY = Math.min(minY, rest[i + 1]); maxY = Math.max(maxY, rest[i + 1]);
      minZ = Math.min(minZ, rest[i + 2]); maxZ = Math.max(maxZ, rest[i + 2]);
    }

    // Spatial hash over rest vertices.
    this.hashMin.set(minX - HASH_CELL, minY - HASH_CELL, minZ - HASH_CELL);
    this.hashDim[0] = Math.ceil((maxX - minX) / HASH_CELL) + 3;
    this.hashDim[1] = Math.ceil((maxY - minY) / HASH_CELL) + 3;
    this.hashDim[2] = Math.ceil((maxZ - minZ) / HASH_CELL) + 3;
    const cellCount = this.hashDim[0] * this.hashDim[1] * this.hashDim[2];
    this.hashStart = new Uint32Array(cellCount + 1);
    this.hashItems = new Uint32Array(n);
    const cellOf = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      const cx = Math.floor((rest[i * 3] - this.hashMin.x) / HASH_CELL);
      const cy = Math.floor((rest[i * 3 + 1] - this.hashMin.y) / HASH_CELL);
      const cz = Math.floor((rest[i * 3 + 2] - this.hashMin.z) / HASH_CELL);
      cellOf[i] = cx + this.hashDim[0] * (cy + this.hashDim[1] * cz);
      this.hashStart[cellOf[i] + 1]++;
    }
    for (let c = 0; c < cellCount; c++) this.hashStart[c + 1] += this.hashStart[c];
    const fill = this.hashStart.slice(0, cellCount);
    for (let i = 0; i < n; i++) this.hashItems[fill[cellOf[i]]++] = i;

    // Interior lattice: displacement (xyz) + strain, diffused inward from the skin.
    this.latMin.set(minX - LATTICE_CELL, minY - LATTICE_CELL, minZ - LATTICE_CELL);
    this.latDim[0] = Math.ceil((maxX - minX) / LATTICE_CELL) + 3;
    this.latDim[1] = Math.ceil((maxY - minY) / LATTICE_CELL) + 3;
    this.latDim[2] = Math.ceil((maxZ - minZ) / LATTICE_CELL) + 3;
    const nodeCount = this.latDim[0] * this.latDim[1] * this.latDim[2];
    this.lattice = new Float32Array(nodeCount * 4);
    this.latticeAcc = new Float32Array(nodeCount * 4);
    this.latticeWeight = new Float32Array(nodeCount);

    this.buildLatticeWeights();
    this.setParams(params ?? {});
    this.footprintRadius = this.lowRestRadius;
    this.writeOutput();
  }

  // -------------------------------------------------------------------------
  // Parameters
  // -------------------------------------------------------------------------

  /** Updates the feel. Safe to call every frame (e.g. while a slider is dragged). */
  setParams(params: Partial<SoftBodyParams>): void {
    if (params.softness !== undefined) this.softness = Math.min(1, Math.max(0.2, params.softness));
    if (params.reboundSpeed !== undefined) this.reboundSpeed = Math.min(1, Math.max(0.15, params.reboundSpeed));
    const soft = (this.softness - 0.2) / 0.8;
    const rebound = (this.reboundSpeed - 0.15) / 0.85;

    this.stiffness = lerp(980, 300, soft);
    // Slow rebound is over-damped (no ringing); bouncy jelly is strongly under-damped.
    const zeta = lerp(1.15, 0.1, smoothstep(0, 0.8, rebound));
    this.damping = 2 * zeta * Math.sqrt(this.stiffness);
    this.coupling = lerp(2400, 3400, rebound);
    this.viscosity = lerp(16, 5, rebound);
    this.pressureGain = this.stiffness * 1.5;
    this.memoryCreep = lerp(7.5, 0.15, smoothstep(0, 0.7, rebound));
    this.memoryRecover = lerp(0.65, 16, Math.pow(rebound, 1.6));
    this.modeOmega = lerp(9, 19, rebound) * lerp(1.15, 0.88, soft);
    this.modeZeta = lerp(1.2, 0.08, smoothstep(0, 0.75, rebound));
    this.bounce = rebound;
  }

  getParams(): SoftBodyParams {
    return { softness: this.softness, reboundSpeed: this.reboundSpeed };
  }

  // -------------------------------------------------------------------------
  // Interaction
  // -------------------------------------------------------------------------

  /**
   * Starts a held interaction (`knead`, `poke` or `stretch`). `slap` is routed to `slap()`.
   *
   * @param tool          Tool being used.
   * @param localPoint    Where the pointer touches the toy, in toy-local space
   *                      (e.g. a raycast hit on the deformed mesh, transformed by `mesh.worldToLocal`).
   * @param rayDirection  Optional pointer ray direction in toy-local space; presses lean along it.
   * @param pressure      0..1 press strength (pointer pressure, or 1 for a mouse).
   */
  beginInteraction(
    tool: InteractionTool,
    localPoint: THREE.Vector3,
    rayDirection?: THREE.Vector3,
    pressure = 1,
  ): void {
    if (tool === 'slap') {
      this.slap(localPoint, pressure, rayDirection);
      return;
    }
    const vertex = this.nearestVertex(localPoint);
    this.tool = tool;
    this.contactRest.fromArray(this.rest, vertex * 3);
    this.contactGoal.copy(this.contactRest);
    this.grabOrigin.copy(localPoint);
    this.pull.set(0, 0, 0);
    this.pullGoal.set(0, 0, 0);
    this.smear.set(0, 0, 0);
    this.pressure = clamp01(pressure);
    this.engage = 0;
    this.holdTime = 0;

    // Press along the inward surface normal, leaning toward the pointer ray.
    this.pushGoal.fromArray(this.restNormal, vertex * 3).multiplyScalar(-0.6);
    if (rayDirection && rayDirection.lengthSq() > 1e-8) {
      this.pushGoal.addScaledVector(rayDirection, 0.4 / rayDirection.length());
    }
    if (this.pushGoal.lengthSq() < 1e-6) this.pushGoal.set(0, -1, 0);
    this.pushGoal.normalize();
    this.pushDir.copy(this.pushGoal);
    this.measureThickness();
    this.wake();
  }

  /**
   * Moves the active interaction.
   *  - `knead` / `poke`: `localPoint` is the current touch point; the dent glides after it and drags the skin.
   *  - `stretch`: `localPoint` is where the grabbed nub is being pulled to (pointer on the drag plane).
   */
  updateInteraction(localPoint: THREE.Vector3, pressure?: number): void {
    if (!this.tool) return;
    if (pressure !== undefined) this.pressure = clamp01(pressure);
    if (this.tool === 'stretch') {
      this.pullGoal.subVectors(localPoint, this.grabOrigin);
    } else {
      const vertex = this.nearestVertex(localPoint);
      this.contactGoal.fromArray(this.rest, vertex * 3);
      this.pushGoal.fromArray(this.restNormal, vertex * 3).multiplyScalar(-1);
      this.pushGoal.lerp(this.pushDir, 0.4).normalize();
      this.measureThickness();
    }
    this.wake();
  }

  /**
   * Releases the held interaction and returns the elastic energy let go (0..1),
   * handy for scaling the release sound.
   */
  endInteraction(): number {
    if (!this.tool) return 0;
    const intensity = this.getToolIntensity();
    // Jelly snaps past its rest shape; memory foam just lets go.
    this.squashVel -= intensity * this.bounce * 2.4 * Math.sign(this.squash || 1);
    this.tool = null;
    this.toolWeight.fill(0);
    this.wake();
    return clamp01(intensity * (0.35 + 0.65 * this.bounce));
  }

  /**
   * Open-palm slap: an impulse that flattens the toy and sets it wobbling.
   *
   * @param localPoint  Impact point in toy-local space; omit to slap the top.
   * @param power       0..1.
   * @param direction   Impact direction in toy-local space; defaults to straight down.
   */
  slap(localPoint?: THREE.Vector3 | null, power = 1, direction?: THREE.Vector3): void {
    const p = clamp01(power);
    let cx = 0, cy = this.height, cz = 0;
    if (localPoint) {
      const vertex = this.nearestVertex(localPoint) * 3;
      cx = this.rest[vertex];
      cy = this.rest[vertex + 1];
      cz = this.rest[vertex + 2];
    }
    let dx = 0, dy = -1, dz = 0;
    if (direction && direction.lengthSq() > 1e-8) {
      const inv = 1 / direction.length();
      dx = direction.x * inv;
      dy = Math.min(direction.y * inv, -0.25);
      dz = direction.z * inv;
      const len = Math.hypot(dx, dy, dz);
      dx /= len; dy /= len; dz /= len;
    }
    const radius = 0.78;
    const speed = p * lerp(2.2, 4.4, (this.softness - 0.2) / 0.8);
    const { rest, restNormal, v, grip } = this;
    for (let i = 0; i < this.vertexCount; i++) {
      const o = i * 3;
      const rx = rest[o] - cx, ry = rest[o + 1] - cy, rz = rest[o + 2] - cz;
      const x = (rx * rx + ry * ry + rz * rz) / (radius * radius);
      if (x > 9) continue;
      const hit = Math.exp(-x) * speed;
      // The palm drives the middle in while a shock ring is thrown outward.
      const ring = x * Math.exp(1 - x) * speed * 0.45 * grip[i];
      v[o] += dx * hit + restNormal[o] * ring;
      v[o + 1] += dy * hit + restNormal[o + 1] * ring;
      v[o + 2] += dz * hit + restNormal[o + 2] * ring;
    }
    this.squashVel += p * 5.2 * Math.max(0.3, -dy);
    this.swayVelX += dx * p * 2.6;
    this.swayVelZ += dz * p * 2.6;
    this.wake();
  }

  /** True while a held tool is deforming the toy. */
  isInteracting(): boolean {
    return this.tool !== null;
  }

  /** 0..1 how hard the held tool is working: press depth for knead / poke, tension for stretch. */
  getToolIntensity(): number {
    if (!this.tool) return 0;
    if (this.tool === 'stretch') return clamp01(this.pull.length() / this.maxPull());
    return clamp01(this.depth / 0.44);
  }

  /** Immediately restores the rest shape and clears all motion and memory. */
  reset(): void {
    this.tool = null;
    this.u.fill(0);
    this.v.fill(0);
    this.m.fill(0);
    this.toolWeight.fill(0);
    this.strain.fill(0);
    this.lattice.fill(0);
    this.squash = this.squashVel = 0;
    this.swayX = this.swayZ = this.swayVelX = this.swayVelZ = 0;
    this.depth = this.engage = 0;
    this.globalDeformation = this.contactSpread = this.wobble = 0;
    this.accumulator = 0;
    this.writeOutput();
    this.awake = false;
    this.quietFrames = 0;
  }

  // -------------------------------------------------------------------------
  // Readouts
  // -------------------------------------------------------------------------

  /** 0..1 how far the whole toy currently is from its rest shape. */
  getGlobalDeformation(): number {
    return this.globalDeformation;
  }

  /**
   * Fractional widening of the footprint on the table: 0 at rest, 0.25 when the
   * contact patch is 25% wider. Scale the contact shadow by `1 + getContactSpread()`.
   */
  getContactSpread(): number {
    return this.contactSpread;
  }

  /** Current mean radius of the footprint on the table, in local units. */
  getFootprintRadius(): number {
    return this.footprintRadius;
  }

  /** 0..1 how much the toy is currently jiggling (drives wobble sounds and sparkle). */
  getWobbleEnergy(): number {
    return this.wobble;
  }

  /** Horizontal lean of the top of the toy in local units (x, z); offsets the shadow slightly. */
  getSway(out: THREE.Vector2): THREE.Vector2 {
    return out.set(this.swayX, this.swayZ);
  }

  /** False once the toy has settled; `step` is then nearly free. */
  isAwake(): boolean {
    return this.awake;
  }

  private wake(): void {
    this.awake = true;
    this.quietFrames = 0;
  }

  private maxPull(): number {
    return lerp(0.7, 1.7, (this.softness - 0.2) / 0.8);
  }

  /** Index of the vertex whose current (deformed) position is closest to `point`. */
  private nearestVertex(point: THREE.Vector3): number {
    const pos = this.pos;
    const px = point.x, py = point.y, pz = point.z;
    let best = 0;
    let bestDistance = Infinity;
    for (let i = 0, o = 0; i < this.vertexCount; i++, o += 3) {
      const dx = pos[o] - px, dy = pos[o + 1] - py, dz = pos[o + 2] - pz;
      const d = dx * dx + dy * dy + dz * dz;
      if (d < bestDistance) {
        bestDistance = d;
        best = i;
      }
    }
    return best;
  }

  // -------------------------------------------------------------------------
  // Simulation
  // -------------------------------------------------------------------------

  /**
   * Advances the simulation and rewrites the geometry buffers.
   * Call once per frame with the frame delta in seconds.
   * Returns true if the geometry changed (false while the toy is asleep).
   */
  step(dt: number): boolean {
    if (!this.awake) return false;
    const delta = Math.min(Math.max(dt, 0), 0.05);
    if (this.tool) {
      this.updateTool(delta);
    } else {
      this.squashTarget = 0;
      this.swayTargetX = 0;
      this.swayTargetZ = 0;
      this.depth = 0;
    }

    this.accumulator += delta;
    let steps = 0;
    while (this.accumulator >= SUBSTEP && steps < MAX_SUBSTEPS) {
      this.substep(SUBSTEP);
      this.accumulator -= SUBSTEP;
      steps++;
    }
    if (steps === MAX_SUBSTEPS) this.accumulator = 0;
    if (steps === 0) return false;

    this.writeOutput();
    this.updateLattice();
    this.updateSleep();
    return true;
  }

  /** Distance from the contact point to the far side of the toy along the push direction. */
  private measureThickness(): void {
    const p = this.scratch;
    const step = 0.04;
    let t = 0.06;
    for (; t < 2.6; t += step) {
      p.copy(this.contactGoal).addScaledVector(this.pushGoal, t);
      if (this.signedDistance(p) > 0) break;
    }
    this.thickness = t;
  }

  /** Eases the tool state toward the pointer and rebuilds the per-vertex target field. */
  private updateTool(dt: number): void {
    const tool = this.tool;
    if (!tool) return;
    this.holdTime += dt;
    const soft = (this.softness - 0.2) / 0.8;
    const engageRate = tool === 'poke' ? 30 : tool === 'knead' ? 13 : 20;
    this.engage += (1 - this.engage) * (1 - Math.exp(-dt * engageRate));

    const { rest, restNormal, grip, toolWeight, toolTarget } = this;
    const n = this.vertexCount;

    if (tool === 'stretch') {
      const limit = this.maxPull();
      const goalLength = this.pullGoal.length();
      // Soft limit: the nub resists more and more as it is pulled out.
      const limited = goalLength > 1e-6 ? (limit * Math.tanh(goalLength / limit)) / goalLength : 0;
      const ease = 1 - Math.exp(-dt * 24);
      this.pull.x += (this.pullGoal.x * limited - this.pull.x) * ease;
      this.pull.y += (this.pullGoal.y * limited - this.pull.y) * ease;
      this.pull.z += (this.pullGoal.z * limited - this.pull.z) * ease;
      // Never pull the nub through the table.
      this.pull.y = Math.max(this.pull.y, -this.contactRest.y * 0.8);

      const px = this.pull.x, py = this.pull.y, pz = this.pull.z;
      const length = Math.hypot(px, py, pz);
      const tension = clamp01(length / limit);
      const inv = length > 1e-6 ? 1 / length : 0;
      const dx = px * inv, dy = py * inv, dz = pz * inv;
      const cx = this.contactRest.x, cy = this.contactRest.y, cz = this.contactRest.z;
      const radius = 0.4;
      const invR2 = 1 / (radius * radius);
      const engage = this.engage;
      // Undo the whole-body modes at the grab point so the nub stays under the pointer.
      const scaleY = 1 - this.squash;
      const fc = clamp01(cy / this.height);
      const widen = 1 + (1 / Math.sqrt(Math.max(scaleY, 0.3)) - 1) * (WAIST_BASE + WAIST_BULGE * Math.sin(Math.PI * fc));
      const lean = fc * Math.sqrt(fc);
      const ex = (cx + px - this.swayX * lean) / widen - cx;
      const ey = (cy + py) / scaleY - cy;
      const ez = (cz + pz - this.swayZ * lean) / widen - cz;
      for (let i = 0, o = 0; i < n; i++, o += 3) {
        const rx = rest[o] - cx, ry = rest[o + 1] - cy, rz = rest[o + 2] - cz;
        const x = (rx * rx + ry * ry + rz * rz) * invR2;
        if (x > 16) {
          toolWeight[i] = 0;
          continue;
        }
        const fall = Math.exp(-x);
        // A firm nub under the fingers plus a wide skirt the rest of the body follows with.
        const follow = (fall + 0.24 * Math.exp(-x / 7) * (1 - fall)) * grip[i] * engage;
        // Necking: the silicone thins around the pull axis as it lengthens.
        const axial = rx * dx + ry * dy + rz * dz;
        const neck = 0.5 * tension * Math.exp(-x / 3) * (1 - fall) * grip[i] * engage;
        toolTarget[o] = ex * follow - (rx - axial * dx) * neck;
        toolTarget[o + 1] = ey * follow - (ry - axial * dy) * neck;
        toolTarget[o + 2] = ez * follow - (rz - axial * dz) * neck;
        toolWeight[i] = Math.exp(-x / 3.5);
      }
      this.depth = 0;
      this.squashTarget = -Math.max(-0.22, Math.min(0.24, py * 0.2)) * engage;
      this.swayTargetX = px * 0.3 * engage;
      this.swayTargetZ = pz * 0.3 * engage;
      return;
    }

    // --- knead / poke -------------------------------------------------------
    const glide = 1 - Math.exp(-dt * 18);
    // The dent trails the finger; that lag is the skin being dragged along.
    this.smear.subVectors(this.contactGoal, this.contactRest);
    const smearLength = this.smear.length();
    if (smearLength > 0.26) this.smear.multiplyScalar(0.26 / smearLength);
    this.contactRest.lerp(this.contactGoal, glide);
    this.pushDir.lerp(this.pushGoal, 1 - Math.exp(-dt * 12));
    if (this.pushDir.lengthSq() < 1e-8) this.pushDir.copy(this.pushGoal);
    this.pushDir.normalize();

    const knead = tool === 'knead';
    const radius = knead ? 0.46 : 0.24;
    const ringScale = knead ? 1.55 : 1.6;
    const ringGain = knead ? 0.27 : 0.2;
    const smearGain = knead ? 0.85 : 0.3;
    // Memory foam keeps sinking a little while it is held.
    const sink = 1 + 0.14 * (1 - this.bounce) * (1 - Math.exp(-this.holdTime * 1.6));
    let depth = this.pressure * this.engage * sink * (knead ? lerp(0.17, 0.46, soft) : lerp(0.2, 0.44, soft));
    depth = Math.min(depth, this.thickness * (knead ? 0.6 : 0.78));
    this.depth = depth;

    const cx = this.contactRest.x, cy = this.contactRest.y, cz = this.contactRest.z;
    const dx = this.pushDir.x, dy = this.pushDir.y, dz = this.pushDir.z;
    const sx = this.smear.x * smearGain, sy = this.smear.y * smearGain, sz = this.smear.z * smearGain;
    const invR2 = 1 / (radius * radius);
    const invRing2 = 1 / (ringScale * ringScale);
    for (let i = 0, o = 0; i < n; i++, o += 3) {
      const rx = rest[o] - cx, ry = rest[o + 1] - cy, rz = rest[o + 2] - cz;
      const x = (rx * rx + ry * ry + rz * rz) * invR2;
      if (x > 16) {
        toolWeight[i] = 0;
        continue;
      }
      const fall = Math.exp(-x);
      // Displaced silicone has to go somewhere: a raised ring around the dent.
      const xr = x * invRing2;
      const ring = depth * ringGain * xr * Math.exp(1 - xr) * grip[i];
      const dent = depth * fall;
      const drag = fall * grip[i];
      toolTarget[o] = dx * dent + restNormal[o] * ring + sx * drag;
      toolTarget[o + 1] = dy * dent + restNormal[o + 1] * ring + sy * drag;
      toolTarget[o + 2] = dz * dent + restNormal[o + 2] * ring + sz * drag;
      toolWeight[i] = Math.exp(-x / 3.5);
    }

    const body = knead ? 1 : 0.35;
    this.squashTarget = depth * Math.max(0, -dy) * 0.55 * body;
    this.swayTargetX = (dx * depth * 0.6 + this.smear.x * 0.5) * body;
    this.swayTargetZ = (dz * depth * 0.6 + this.smear.z * 0.5) * body;
  }

  /** One fixed-size integration step (semi-implicit Euler). */
  private substep(h: number): void {
    const { u, v, m, acc, rest, restNormal, areaNormal, grip, toolWeight, toolTarget, neighbors, neighborStart } = this;
    const damp = this.dampScratch;
    const n = this.vertexCount;

    // Pressure from lost (or gained) volume: the whole skin pushes back.
    let volumeChange = 0;
    for (let o = 0; o < n * 3; o += 3) {
      volumeChange += areaNormal[o] * u[o] + areaNormal[o + 1] * u[o + 1] + areaNormal[o + 2] * u[o + 2];
    }
    const pressure = (-this.pressureGain * volumeChange) / this.restVolume;

    const k = this.stiffness;
    const c = this.damping;
    const coupling = this.coupling;
    const viscosity = this.viscosity;
    for (let i = 0, o = 0; i < n; i++, o += 3) {
      const start = neighborStart[i];
      const end = neighborStart[i + 1];
      let sdx = 0, sdy = 0, sdz = 0, svx = 0, svy = 0, svz = 0;
      for (let e = start; e < end; e++) {
        const j = neighbors[e] * 3;
        sdx += u[j] - m[j];
        sdy += u[j + 1] - m[j + 1];
        sdz += u[j + 2] - m[j + 2];
        svx += v[j];
        svy += v[j + 1];
        svz += v[j + 2];
      }
      const inv = 1 / (end - start);
      const ex = u[o] - m[o], ey = u[o + 1] - m[o + 1], ez = u[o + 2] - m[o + 2];
      const vx = v[o], vy = v[o + 1], vz = v[o + 2];
      const push = pressure * grip[i];
      let ax = -k * ex + coupling * (sdx * inv - ex) + viscosity * (svx * inv - vx) + restNormal[o] * push;
      let ay = -k * ey + coupling * (sdy * inv - ey) + viscosity * (svy * inv - vy) + restNormal[o + 1] * push;
      let az = -k * ez + coupling * (sdz * inv - ez) + viscosity * (svz * inv - vz) + restNormal[o + 2] * push;
      const w = toolWeight[i];
      let drag = c;
      if (w > 0.003) {
        ax += w * TOOL_STIFFNESS * (toolTarget[o] - u[o]);
        ay += w * TOOL_STIFFNESS * (toolTarget[o + 1] - u[o + 1]);
        az += w * TOOL_STIFFNESS * (toolTarget[o + 2] - u[o + 2]);
        drag += w * TOOL_DAMPING;
      }
      // Local damping is integrated implicitly, which keeps stiff presses stable.
      damp[i] = 1 / (1 + drag * h);
      acc[o] = ax;
      acc[o + 1] = ay;
      acc[o + 2] = az;
    }

    const creep = this.memoryCreep * h;
    const recover = this.memoryRecover * h;
    for (let i = 0, o = 0; i < n; i++, o += 3) {
      const d = damp[i];
      v[o] = (v[o] + acc[o] * h) * d;
      v[o + 1] = (v[o + 1] + acc[o + 1] * h) * d;
      v[o + 2] = (v[o + 2] + acc[o + 2] * h) * d;
      u[o] += v[o] * h;
      u[o + 1] += v[o + 1] * h;
      u[o + 2] += v[o + 2] * h;
      // Tabletop: nothing sinks below the rest plane.
      const floor = -rest[o + 1];
      if (u[o + 1] < floor) {
        u[o + 1] = floor;
        if (v[o + 1] < 0) v[o + 1] = 0;
      }
      // Viscoelastic memory: creeps toward the current shape, relaxes back to rest.
      m[o] += creep * (u[o] - m[o]) - recover * m[o];
      m[o + 1] += creep * (u[o + 1] - m[o + 1]) - recover * m[o + 1];
      m[o + 2] += creep * (u[o + 2] - m[o + 2]) - recover * m[o + 2];
    }

    // Whole-body squash/stretch and sway modes.
    const held = this.tool !== null;
    const omega = held ? Math.max(this.modeOmega, 15) : this.modeOmega;
    const zeta = held ? Math.max(this.modeZeta, 0.8) : this.modeZeta;
    const k2 = omega * omega;
    const c2 = 2 * zeta * omega;
    this.squashVel += (-k2 * (this.squash - this.squashTarget) - c2 * this.squashVel) * h;
    this.squash += this.squashVel * h;
    if (this.squash > 0.5) { this.squash = 0.5; this.squashVel = Math.min(this.squashVel, 0); }
    if (this.squash < -0.45) { this.squash = -0.45; this.squashVel = Math.max(this.squashVel, 0); }
    this.swayVelX += (-k2 * (this.swayX - this.swayTargetX) - c2 * this.swayVelX) * h;
    this.swayVelZ += (-k2 * (this.swayZ - this.swayTargetZ) - c2 * this.swayVelZ) * h;
    this.swayX += this.swayVelX * h;
    this.swayZ += this.swayVelZ * h;
  }

  // -------------------------------------------------------------------------
  // Output: positions, normals, strain, readouts
  // -------------------------------------------------------------------------

  /** Sums face normals (2 x area) onto their vertices and returns the enclosed volume. */
  private accumulateFaceNormals(positions: Float32Array, out: Float32Array): number {
    out.fill(0);
    const idx = this.indices;
    let volume = 0;
    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
      const ax = positions[a], ay = positions[a + 1], az = positions[a + 2];
      const bx = positions[b], by = positions[b + 1], bz = positions[b + 2];
      const cx = positions[c], cy = positions[c + 1], cz = positions[c + 2];
      const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
      const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
      const nx = e1y * e2z - e1z * e2y;
      const ny = e1z * e2x - e1x * e2z;
      const nz = e1x * e2y - e1y * e2x;
      out[a] += nx; out[a + 1] += ny; out[a + 2] += nz;
      out[b] += nx; out[b + 1] += ny; out[b + 2] += nz;
      out[c] += nx; out[c + 1] += ny; out[c + 2] += nz;
      volume += ax * nx + ay * ny + az * nz;
    }
    return volume / 6;
  }

  /** Applies the whole-body modes and the floor, then refreshes normals, strain and readouts. */
  private writeOutput(): void {
    const { rest, u, pos, nrm, strain, neighbors, neighborStart, restEdge, normalCorrection } = this;
    const n = this.vertexCount;
    const squash = this.squash;
    const scaleY = 1 - squash;
    const lateral = 1 / Math.sqrt(Math.max(scaleY, 0.3)) - 1;
    const invHeight = 1 / this.height;
    const swayX = this.swayX, swayZ = this.swayZ;

    let sumU2 = 0;
    let maxU2 = 0;
    for (let o = 0; o < n * 3; o += 3) {
      const ux = u[o], uy = u[o + 1], uz = u[o + 2];
      const u2 = ux * ux + uy * uy + uz * uz;
      sumU2 += u2;
      if (u2 > maxU2) maxU2 = u2;
      const f = clamp01(rest[o + 1] * invHeight);
      // Squash bulges most around the waist; sway leans the top over.
      const widen = 1 + lateral * (WAIST_BASE + WAIST_BULGE * Math.sin(Math.PI * f));
      const lean = f * Math.sqrt(f);
      const y = (rest[o + 1] + uy) * scaleY;
      pos[o] = (rest[o] + ux) * widen + swayX * lean;
      pos[o + 1] = y < FLOOR_Y ? FLOOR_Y : y;
      pos[o + 2] = (rest[o + 2] + uz) * widen + swayZ * lean;
    }
    this.meanU2 = sumU2 / n;

    // Smooth normals from the deformed faces, corrected so the rest pose keeps its analytic normals.
    this.accumulateFaceNormals(pos, nrm);
    for (let o = 0; o < n * 3; o += 3) {
      let nx = nrm[o], ny = nrm[o + 1], nz = nrm[o + 2];
      let len = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (len < 1e-12) {
        nx = this.restNormal[o]; ny = this.restNormal[o + 1]; nz = this.restNormal[o + 2];
        len = 1;
      }
      nx = nx / len + normalCorrection[o];
      ny = ny / len + normalCorrection[o + 1];
      nz = nz / len + normalCorrection[o + 2];
      len = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
      nrm[o] = nx / len;
      nrm[o + 1] = ny / len;
      nrm[o + 2] = nz / len;
    }

    // Local strain: stretched skin counts most (thin, glowing silicone), then compression and dent depth.
    for (let i = 0, o = 0; i < n; i++, o += 3) {
      const start = neighborStart[i];
      const end = neighborStart[i + 1];
      const px = pos[o], py = pos[o + 1], pz = pos[o + 2];
      let stretch = 0;
      for (let e = start; e < end; e++) {
        const j = neighbors[e] * 3;
        const dx = pos[j] - px, dy = pos[j + 1] - py, dz = pos[j + 2] - pz;
        stretch += Math.sqrt(dx * dx + dy * dy + dz * dz) / restEdge[e] - 1;
      }
      stretch /= end - start;
      const ux = u[o], uy = u[o + 1], uz = u[o + 2];
      const dent = Math.sqrt(ux * ux + uy * uy + uz * uz);
      const value = (stretch > 0 ? stretch * 2.4 : -stretch * 1.2) + dent * 0.55;
      strain[i] = value > 1 ? 1 : value;
    }

    this.positionAttr.needsUpdate = true;
    this.normalAttr.needsUpdate = true;
    if (this.strainAttr) this.strainAttr.needsUpdate = true;

    // Footprint on the table.
    const low = this.lowVertices;
    let radius = 0;
    for (let k = 0; k < low.length; k++) {
      const o = low[k] * 3;
      radius += Math.sqrt(pos[o] * pos[o] + pos[o + 2] * pos[o + 2]);
    }
    this.footprintRadius = low.length > 0 ? radius / low.length : this.restRadius;
    const spread = this.footprintRadius / this.lowRestRadius - 1;
    this.contactSpread = Math.max(-0.3, Math.min(1, spread));

    const sway = Math.hypot(swayX, swayZ);
    const deformation = Math.sqrt(maxU2) * 0.9 + Math.sqrt(this.meanU2) * 2.2 + Math.abs(squash) * 1.5 + sway * 0.7;
    this.globalDeformation = clamp01(deformation);

    let sumV2 = 0;
    const v = this.v;
    for (let o = 0; o < n * 3; o += 12) sumV2 += v[o] * v[o] + v[o + 1] * v[o + 1] + v[o + 2] * v[o + 2];
    this.meanV2 = sumV2 / Math.ceil(n / 4);
    const modeSpeed = Math.abs(this.squashVel) * 0.5 + Math.hypot(this.swayVelX, this.swayVelZ) * 0.5;
    this.wobble = clamp01(Math.sqrt(this.meanV2) * 0.9 + modeSpeed * 0.35);
  }

  /** Puts the toy to sleep once it has fully settled, so idle frames cost nothing. */
  private updateSleep(): void {
    if (this.tool) {
      this.quietFrames = 0;
      return;
    }
    const still =
      this.meanU2 < 4e-9 &&
      this.meanV2 < 4e-8 &&
      Math.abs(this.squash) < 2e-4 &&
      Math.abs(this.squashVel) < 2e-3 &&
      Math.hypot(this.swayX, this.swayZ) < 2e-4 &&
      Math.hypot(this.swayVelX, this.swayVelZ) < 2e-3;
    this.quietFrames = still ? this.quietFrames + 1 : 0;
    if (this.quietFrames > 20) this.reset();
  }

  // -------------------------------------------------------------------------
  // Point sampling (decals, glitter, boba)
  // -------------------------------------------------------------------------

  /** Precomputes which lattice cell each vertex splats into, and which nodes the skin pins. */
  private buildLatticeWeights(): void {
    const n = this.vertexCount;
    const rest = this.rest;
    const dimX = this.latDim[0], dimY = this.latDim[1];
    this.latNode = new Uint32Array(n);
    this.latFrac = new Float32Array(n * 3);
    this.latticeWeight.fill(0);
    for (let i = 0, o = 0; i < n; i++, o += 3) {
      const gx = (rest[o] - this.latMin.x) / LATTICE_CELL;
      const gy = (rest[o + 1] - this.latMin.y) / LATTICE_CELL;
      const gz = (rest[o + 2] - this.latMin.z) / LATTICE_CELL;
      const ix = Math.floor(gx), iy = Math.floor(gy), iz = Math.floor(gz);
      const fx = gx - ix, fy = gy - iy, fz = gz - iz;
      const base = ix + dimX * (iy + dimY * iz);
      this.latNode[i] = base;
      this.latFrac[o] = fx;
      this.latFrac[o + 1] = fy;
      this.latFrac[o + 2] = fz;
      for (let c = 0; c < 8; c++) {
        const cx = c & 1, cy = (c >> 1) & 1, cz = c >> 2;
        const w = (cx ? fx : 1 - fx) * (cy ? fy : 1 - fy) * (cz ? fz : 1 - fz);
        this.latticeWeight[base + cx + dimX * (cy + dimY * cz)] += w;
      }
    }
  }

  /**
   * Refreshes the interior displacement lattice: nodes next to the skin take the
   * skin's displacement, and everything else relaxes toward its neighbours, so
   * the inside of the toy follows the surface with a soft, slightly lagging flow.
   */
  private updateLattice(): void {
    const { lattice, latticeAcc, latticeWeight, latNode, latFrac, pos, rest, strain } = this;
    const dimX = this.latDim[0], dimY = this.latDim[1], dimZ = this.latDim[2];
    const n = this.vertexCount;
    latticeAcc.fill(0);
    for (let i = 0, o = 0; i < n; i++, o += 3) {
      const dx = pos[o] - rest[o], dy = pos[o + 1] - rest[o + 1], dz = pos[o + 2] - rest[o + 2];
      const s = strain[i];
      const fx = latFrac[o], fy = latFrac[o + 1], fz = latFrac[o + 2];
      const base = latNode[i];
      for (let c = 0; c < 8; c++) {
        const cx = c & 1, cy = (c >> 1) & 1, cz = c >> 2;
        const w = (cx ? fx : 1 - fx) * (cy ? fy : 1 - fy) * (cz ? fz : 1 - fz);
        const node = (base + cx + dimX * (cy + dimY * cz)) * 4;
        latticeAcc[node] += dx * w;
        latticeAcc[node + 1] += dy * w;
        latticeAcc[node + 2] += dz * w;
        latticeAcc[node + 3] += s * w;
      }
    }
    const nodeCount = dimX * dimY * dimZ;
    for (let node = 0; node < nodeCount; node++) {
      const w = latticeWeight[node];
      if (w > 1e-4) {
        const o = node * 4;
        const inv = 1 / w;
        lattice[o] = latticeAcc[o] * inv;
        lattice[o + 1] = latticeAcc[o + 1] * inv;
        lattice[o + 2] = latticeAcc[o + 2] * inv;
        lattice[o + 3] = latticeAcc[o + 3] * inv;
      }
    }
    // Gauss-Seidel relaxation of the free nodes (alternating sweep direction).
    const strideY = dimX * 4;
    const strideZ = dimX * dimY * 4;
    for (let sweep = 0; sweep < 4; sweep++) {
      const forward = (sweep & 1) === 0;
      for (let step = 0; step < nodeCount; step++) {
        const node = forward ? step : nodeCount - 1 - step;
        if (latticeWeight[node] > 1e-4) continue;
        const ix = node % dimX;
        const iy = ((node - ix) / dimX) % dimY;
        const iz = (node - ix - iy * dimX) / (dimX * dimY);
        const o = node * 4;
        const xm = ix > 0 ? o - 4 : o + 4;
        const xp = ix < dimX - 1 ? o + 4 : o - 4;
        const ym = iy > 0 ? o - strideY : o + strideY;
        const yp = iy < dimY - 1 ? o + strideY : o - strideY;
        const zm = iz > 0 ? o - strideZ : o + strideZ;
        const zp = iz < dimZ - 1 ? o + strideZ : o - strideZ;
        for (let ch = 0; ch < 4; ch++) {
          lattice[o + ch] =
            (lattice[xm + ch] + lattice[xp + ch] + lattice[ym + ch] + lattice[yp + ch] + lattice[zm + ch] + lattice[zp + ch]) / 6;
        }
      }
    }
  }

  /**
   * Maps a rest-pose point (toy-local) to where it currently is inside the deformed toy.
   * Points on or near the skin follow the surface exactly; interior points follow a
   * smooth interpolated flow. Writes the result to `outPos` and returns the local strain 0..1.
   * `restPos` and `outPos` may be the same vector.
   */
  samplePoint(restPos: THREE.Vector3, outPos: THREE.Vector3): number {
    const px = restPos.x, py = restPos.y, pz = restPos.z;
    if (!this.awake) {
      outPos.set(px, py < FLOOR_Y ? FLOOR_Y : py, pz);
      return 0;
    }

    // Interior flow: trilinear lattice lookup.
    const { lattice } = this;
    const dimX = this.latDim[0], dimY = this.latDim[1], dimZ = this.latDim[2];
    const gx = Math.min(Math.max((px - this.latMin.x) / LATTICE_CELL, 0), dimX - 1.001);
    const gy = Math.min(Math.max((py - this.latMin.y) / LATTICE_CELL, 0), dimY - 1.001);
    const gz = Math.min(Math.max((pz - this.latMin.z) / LATTICE_CELL, 0), dimZ - 1.001);
    const ix = Math.floor(gx), iy = Math.floor(gy), iz = Math.floor(gz);
    const fx = gx - ix, fy = gy - iy, fz = gz - iz;
    let dx = 0, dy = 0, dz = 0, s = 0;
    for (let c = 0; c < 8; c++) {
      const cx = c & 1, cy = (c >> 1) & 1, cz = c >> 2;
      const w = (cx ? fx : 1 - fx) * (cy ? fy : 1 - fy) * (cz ? fz : 1 - fz);
      const o = (ix + cx + dimX * (iy + cy + dimY * (iz + cz))) * 4;
      dx += lattice[o] * w;
      dy += lattice[o + 1] * w;
      dz += lattice[o + 2] * w;
      s += lattice[o + 3] * w;
    }

    // Near the skin: inverse-distance blend of the surrounding vertices.
    const { rest, pos, strain, hashStart, hashItems } = this;
    const hx = this.hashDim[0], hy = this.hashDim[1], hz = this.hashDim[2];
    const h2 = SURFACE_KERNEL * SURFACE_KERNEL;
    const x0 = Math.max(0, Math.floor((px - SURFACE_KERNEL - this.hashMin.x) / HASH_CELL));
    const x1 = Math.min(hx - 1, Math.floor((px + SURFACE_KERNEL - this.hashMin.x) / HASH_CELL));
    const y0 = Math.max(0, Math.floor((py - SURFACE_KERNEL - this.hashMin.y) / HASH_CELL));
    const y1 = Math.min(hy - 1, Math.floor((py + SURFACE_KERNEL - this.hashMin.y) / HASH_CELL));
    const z0 = Math.max(0, Math.floor((pz - SURFACE_KERNEL - this.hashMin.z) / HASH_CELL));
    const z1 = Math.min(hz - 1, Math.floor((pz + SURFACE_KERNEL - this.hashMin.z) / HASH_CELL));
    let wSum = 0, sx = 0, sy = 0, sz = 0, ss = 0, nearest = h2;
    for (let cz = z0; cz <= z1; cz++) {
      for (let cy = y0; cy <= y1; cy++) {
        for (let cx = x0; cx <= x1; cx++) {
          const cell = cx + hx * (cy + hy * cz);
          for (let k = hashStart[cell]; k < hashStart[cell + 1]; k++) {
            const i = hashItems[k];
            const o = i * 3;
            const rx = rest[o] - px, ry = rest[o + 1] - py, rz = rest[o + 2] - pz;
            const d2 = rx * rx + ry * ry + rz * rz;
            if (d2 >= h2) continue;
            if (d2 < nearest) nearest = d2;
            const t = 1 - d2 / h2;
            const w = (t * t) / (d2 + 1.5e-4);
            wSum += w;
            sx += (pos[o] - rest[o]) * w;
            sy += (pos[o + 1] - rest[o + 1]) * w;
            sz += (pos[o + 2] - rest[o + 2]) * w;
            ss += strain[i] * w;
          }
        }
      }
    }
    if (wSum > 0) {
      // Full surface tracking within ~0.05 of a vertex, fading to the interior flow.
      const blend = 1 - smoothstep(0.05, SURFACE_KERNEL, Math.sqrt(nearest));
      const inv = blend / wSum;
      const keep = 1 - blend;
      dx = dx * keep + sx * inv;
      dy = dy * keep + sy * inv;
      dz = dz * keep + sz * inv;
      s = s * keep + ss * inv;
    }

    const y = py + dy;
    outPos.set(px + dx, y < FLOOR_Y ? FLOOR_Y : y, pz + dz);
    return s < 0 ? 0 : s > 1 ? 1 : s;
  }
}
