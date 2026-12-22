import * as THREE from 'three';
import { TEXTURE_ASSETS, type SquishyShapeId } from '../../types/squishy';

/**
 * ShapeFactory — procedural modelling for the five MochiPop toys.
 *
 * Every toy is described as a signed distance field (smooth unions of
 * ellipsoids, rounded boxes and a fluted pudding profile). A welded cube-sphere
 * is shrink-wrapped onto that field, which gives a watertight, evenly
 * tessellated mesh (~6–8k vertices) with analytic normals and a flat base that
 * rests on `y = 0`.
 *
 * Geometry attributes produced:
 *   position          deforming position (the solver overwrites it every frame)
 *   normal            deforming normal   (the solver overwrites it every frame)
 *   uv                loose cylindrical mapping
 *   aRestPosition     vec3  rest pose, used by the shader for stable patterns
 *   aSecondaryWeight  float 0 = body colour, 1 = accent (pads, tangerine, ...)
 *   aStrain           float 0..1 local strain, written by the solver
 */

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Anything that can map a rest-pose point to its deformed position. `SoftBodySolver` satisfies this. */
export interface SoftBodyPointSampler {
  /** Writes the deformed local position of `restPos` into `outPos`, returns local strain 0..1. */
  samplePoint(restPos: THREE.Vector3, outPos: THREE.Vector3): number;
}

/** A texture decal that hugs the toy surface and deforms with it. */
export interface SquishyDecal {
  /** Stable identifier, e.g. `capybara-face`. */
  id: string;
  /** Public URL of the decal texture. */
  textureUrl: string;
  /** Ready-to-add mesh. Hidden until its texture has loaded (and stays hidden if loading fails). */
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
  /** Rest-pose vertex positions (xyz triples) in toy-local space. */
  restPositions: Float32Array;
  /** For each decal vertex, the index of the body vertex it rides on. */
  sourceVertices: Uint32Array;
  /** Distance the decal floats above the body surface along the normal. */
  lift: number;
  /** True once the texture is loaded and the decal is visible. */
  ready: boolean;
}

export interface SquishyShapeBundle {
  id: SquishyShapeId;
  /** Main body geometry (indexed, watertight). Pair it with a `SquishyMaterial`. */
  geometry: THREE.BufferGeometry;
  /** Rest-pose vertex positions (xyz triples). Never mutated. */
  restPositions: Float32Array;
  /** Rest-pose vertex normals (xyz triples). Never mutated. */
  restNormals: Float32Array;
  vertexCount: number;
  /** Largest horizontal distance from the local Y axis. */
  boundingRadius: number;
  /** Top of the toy above the table (the base sits on y = 0). */
  height: number;
  /** Rough centre of mass in local space. */
  center: THREE.Vector3;
  /** Surface decals (faces, blush, crust). May be empty. */
  decals: SquishyDecal[];
  /** Signed distance to the rest-pose surface (negative inside). */
  signedDistance(point: THREE.Vector3): number;
  /**
   * Writes a random rest-pose point inside the toy into `out` and returns it.
   * `margin` is the minimum distance kept from the surface; `random` defaults to `Math.random`.
   * Feed the result to `solver.samplePoint` to make glitter / boba follow the squish.
   */
  sampleInteriorPoint(out: THREE.Vector3, margin?: number, random?: () => number): THREE.Vector3;
  /** Releases the geometry and decal materials (shared decal textures stay cached). */
  dispose(): void;
}

// ---------------------------------------------------------------------------
// Signed distance helpers (scalar maths, zero allocations)
// ---------------------------------------------------------------------------

type Sdf = (x: number, y: number, z: number) => number;
type V3 = readonly [number, number, number];

/** Polynomial smooth minimum: blends two solids with a fillet of size `k`. */
function smin(a: number, b: number, k: number): number {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
}

function smax(a: number, b: number, k: number): number {
  return -smin(-a, -b, k);
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

function sdSphere(x: number, y: number, z: number, cx: number, cy: number, cz: number, r: number): number {
  return Math.hypot(x - cx, y - cy, z - cz) - r;
}

function sdEllipsoid(
  x: number, y: number, z: number,
  cx: number, cy: number, cz: number,
  rx: number, ry: number, rz: number,
): number {
  const px = x - cx;
  const py = y - cy;
  const pz = z - cz;
  const k0 = Math.hypot(px / rx, py / ry, pz / rz);
  if (k0 < 1e-5) return -Math.min(rx, ry, rz);
  const k1 = Math.hypot(px / (rx * rx), py / (ry * ry), pz / (rz * rz));
  return (k0 * (k0 - 1)) / k1;
}

function sdRoundBox(
  x: number, y: number, z: number,
  cx: number, cy: number, cz: number,
  hx: number, hy: number, hz: number,
  r: number,
): number {
  const qx = Math.abs(x - cx) - hx + r;
  const qy = Math.abs(y - cy) - hy + r;
  const qz = Math.abs(z - cz) - hz + r;
  const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0));
  return outside + Math.min(Math.max(qx, qy, qz), 0) - r;
}

// ---------------------------------------------------------------------------
// Shape definitions
// ---------------------------------------------------------------------------

interface DecalDef {
  id: string;
  url: string;
  /** Point the decal image is centred on. */
  center: V3;
  /** Outward direction the decal faces; the image is projected along `-normal`. */
  normal: V3;
  /** Direction that maps to the top of the image. */
  up: V3;
  width: number;
  height: number;
  /** Lift above the surface along the normal. */
  lift: number;
  opacity: number;
  roughness: number;
  /** Alpha ramps from 0 to 1 as (surface normal · decal normal) goes from [0] to [1]. */
  facingFade: readonly [number, number];
  /** 0..1: how strongly the decal is hidden where the accent colour takes over (e.g. under the butter). */
  secondaryMask: number;
  /** Fraction of the decal (in UV units) over which its outer border feathers out. */
  edgeFade: number;
  /** Wrap mode: no border feathering; the image's edge texels continue down the sides (toast crust). */
  wrap: boolean;
}

interface ShapeDef {
  /** Solid before the table cut. */
  body: Sdf;
  /** Distance to the accent-coloured feature (<= 0 inside it). */
  secondary: Sdf;
  /** Width of the colour transition around the accent feature. */
  secondaryBand: number;
  /** Interior point the shrink-wrap rays converge on. */
  castCenter: V3;
  /** Anisotropic launch ellipsoid; evens out tessellation on flat shapes. */
  castScale: V3;
  /** Cube-sphere resolution. Vertex count is 6 n^2 + 2. */
  resolution: number;
  decals: DecalDef[];
}

const PAW_TILT = 0.38;
const PAW_COS = Math.cos(PAW_TILT);
const PAW_SIN = Math.sin(PAW_TILT);
const PAW_PIVOT_Y = 0.5;

/** Top surface height of the paw palm ellipsoid in paw-local space. */
function pawPalmTop(x: number, z: number): number {
  const q = 1 - (x / 1.0) ** 2 - ((z - 0.12) / 0.86) ** 2;
  return 0.56 * Math.sqrt(Math.max(q, 0.02));
}

function pawPads(x: number, y: number, z: number): number {
  // Heart-ish main pad: one centre lobe and two lower lobes.
  let d = sdEllipsoid(x, y, z, 0, pawPalmTop(0, 0.1) - 0.015, 0.1, 0.36, 0.1, 0.29);
  const sideY = pawPalmTop(0.3, 0.36) - 0.01;
  d = smin(d, sdEllipsoid(x, y, z, -0.3, sideY, 0.36, 0.27, 0.1, 0.25), 0.12);
  d = smin(d, sdEllipsoid(x, y, z, 0.3, sideY, 0.36, 0.27, 0.1, 0.25), 0.12);
  // Four toe beans.
  d = Math.min(d, sdEllipsoid(x, y, z, -0.33, 0.37, -0.72, 0.19, 0.085, 0.22));
  d = Math.min(d, sdEllipsoid(x, y, z, 0.33, 0.37, -0.72, 0.19, 0.085, 0.22));
  d = Math.min(d, sdEllipsoid(x, y, z, -0.83, 0.31, -0.34, 0.17, 0.085, 0.2));
  d = Math.min(d, sdEllipsoid(x, y, z, 0.83, 0.31, -0.34, 0.17, 0.085, 0.2));
  return d;
}

function pawLocal(fn: Sdf): Sdf {
  return (x, y, z) => {
    const py = y - PAW_PIVOT_Y;
    return fn(x, py * PAW_COS + z * PAW_SIN, -py * PAW_SIN + z * PAW_COS);
  };
}

const catPaw: ShapeDef = {
  body: pawLocal((x, y, z) => {
    let d = sdEllipsoid(x, y, z, 0, 0, 0.12, 1.0, 0.56, 0.86);
    d = smin(d, sdSphere(x, y, z, -0.33, 0.02, -0.74, 0.37), 0.22);
    d = smin(d, sdSphere(x, y, z, 0.33, 0.02, -0.74, 0.37), 0.22);
    d = smin(d, sdSphere(x, y, z, -0.84, 0.0, -0.36, 0.34), 0.22);
    d = smin(d, sdSphere(x, y, z, 0.84, 0.0, -0.36, 0.34), 0.22);
    return smin(d, pawPads(x, y, z), 0.05);
  }),
  secondary: pawLocal(pawPads),
  secondaryBand: 0.05,
  castCenter: [0, 0.46, 0],
  castScale: [1.2, 0.85, 1.15],
  resolution: 37,
  decals: [
    {
      id: 'paw-blush',
      url: TEXTURE_ASSETS.decalPawBlush,
      center: [0, 0.9, 0.1],
      normal: [0, PAW_COS, PAW_SIN],
      up: [0, PAW_SIN, -PAW_COS],
      width: 2.1,
      height: 2.1,
      lift: 0.004,
      opacity: 0.82,
      roughness: 0.3,
      facingFade: [0.05, 0.45],
      secondaryMask: 0,
      edgeFade: 0.1,
      wrap: false,
    },
  ],
};

function capyTangerine(x: number, y: number, z: number): number {
  const fruit = sdEllipsoid(x, y, z, 0, 1.5, 0, 0.3, 0.255, 0.3);
  const leaf = sdEllipsoid(x, y, z, 0.05, 1.76, 0.0, 0.085, 0.05, 0.06);
  return smin(fruit, leaf, 0.04);
}

const capybara: ShapeDef = {
  body: (x, y, z) => {
    let d = sdEllipsoid(x, y, z, 0, 0.66, -0.05, 1.02, 0.68, 0.98);
    d = smin(d, sdEllipsoid(x, y, z, 0, 0.4, -0.05, 1.09, 0.48, 1.04), 0.3);
    d = smin(d, sdEllipsoid(x, y, z, 0, 0.64, 0.8, 0.43, 0.33, 0.36), 0.24);
    const ax = Math.abs(x);
    d = smin(d, sdEllipsoid(ax, y, z, 0.57, 1.27, 0.04, 0.17, 0.17, 0.115), 0.09);
    d = smin(d, sdSphere(ax, y, z, 0.56, 0.1, 0.66, 0.21), 0.12);
    return smin(d, capyTangerine(x, y, z), 0.05);
  },
  secondary: capyTangerine,
  secondaryBand: 0.04,
  castCenter: [0, 0.86, 0],
  castScale: [1.05, 1.05, 1.0],
  resolution: 36,
  decals: [
    {
      id: 'capybara-face',
      url: TEXTURE_ASSETS.decalCapybaraFace,
      center: [0, 0.74, 1.0],
      normal: [0, 0.08, 1],
      up: [0, 1, 0],
      width: 1.78,
      height: 1.78,
      lift: 0.004,
      opacity: 1,
      roughness: 0.55,
      facingFade: [0.1, 0.45],
      secondaryMask: 1,
      edgeFade: 0.08,
      wrap: false,
    },
  ],
};

function toastButter(x: number, y: number, z: number): number {
  // Butter pat rotated ~25 degrees on top of a melted puddle with one drip lobe.
  const c = 0.906;
  const s = 0.423;
  const bx = x - 0.06;
  const bz = z - 0.08;
  const pat = sdRoundBox(bx * c + bz * s, y, -bx * s + bz * c, 0, 0.965, 0, 0.27, 0.075, 0.25, 0.05);
  let melt = sdEllipsoid(x, y, z, 0.0, 0.855, 0.1, 0.52, 0.06, 0.44);
  melt = smin(melt, sdEllipsoid(x, y, z, 0.4, 0.82, 0.38, 0.22, 0.055, 0.17), 0.1);
  return smin(pat, melt, 0.06);
}

const cheeseToast: ShapeDef = {
  body: (x, y, z) => {
    let d = sdRoundBox(x, y, z, 0, 0.4, 0.06, 0.92, 0.4, 0.84, 0.2);
    const ax = Math.abs(x);
    // Bread "shoulders" on the far edge and a puffy domed top.
    d = smin(d, sdEllipsoid(ax, y, z, 0.47, 0.4, -0.77, 0.54, 0.4, 0.33), 0.14);
    d = smin(d, sdEllipsoid(x, y, z, 0, 0.5, 0, 0.89, 0.36, 0.83), 0.22);
    return smin(d, toastButter(x, y, z), 0.07);
  },
  secondary: toastButter,
  secondaryBand: 0.045,
  castCenter: [0, 0.42, 0],
  castScale: [1.3, 0.62, 1.3],
  resolution: 36,
  decals: [
    {
      id: 'toast-crust',
      url: TEXTURE_ASSETS.decalToastCrust,
      center: [0, 0.9, -0.1],
      normal: [0, 1, 0],
      up: [0, 0, -1],
      width: 1.94,
      height: 2.06,
      lift: 0.004,
      opacity: 0.74,
      roughness: 0.85,
      facingFade: [-0.55, -0.15],
      secondaryMask: 1,
      edgeFade: 0.08,
      wrap: true,
    },
  ],
};

function mochiStrawberry(x: number, y: number, z: number): number {
  // Slightly tilted berry: fat shoulder blending into a rounded tip.
  const sx = x - (y - 1.4) * 0.12;
  const d = sdEllipsoid(sx, y, z, 0, 1.43, 0, 0.285, 0.25, 0.285);
  return smin(d, sdSphere(sx, y, z, 0, 1.68, 0, 0.12), 0.24);
}

const strawberryMochi: ShapeDef = {
  body: (x, y, z) => {
    let d = sdEllipsoid(x, y, z, 0, 0.6, 0, 1.17, 0.64, 1.17);
    d = smin(d, sdEllipsoid(x, y, z, 0, 0.32, 0, 1.24, 0.4, 1.24), 0.3);
    // Scalloped whipped-cream ring the berry nestles into.
    const theta = Math.atan2(z, x);
    const wave = Math.cos(theta * 7);
    const ring = Math.hypot(Math.hypot(x, z) - 0.3 * (1 + 0.1 * wave), y - 1.2) - 0.135 * (1 + 0.16 * wave);
    d = smin(d, ring, 0.09);
    return smin(d, mochiStrawberry(x, y, z), 0.035);
  },
  secondary: mochiStrawberry,
  secondaryBand: 0.035,
  castCenter: [0, 0.8, 0],
  castScale: [1.1, 1.0, 1.1],
  resolution: 36,
  decals: [
    {
      id: 'mochi-face',
      url: TEXTURE_ASSETS.decalMochiFace,
      center: [0, 0.6, 1.1],
      normal: [0, 0.12, 1],
      up: [0, 1, 0],
      width: 1.62,
      height: 1.62,
      lift: 0.004,
      opacity: 1,
      roughness: 0.5,
      facingFade: [0.1, 0.45],
      secondaryMask: 1,
      edgeFade: 0.08,
      wrap: false,
    },
  ],
};

const PUDDING_HEIGHT = 1.22;

/** Height of the caramel drip line around the pudding. */
function puddingDripLine(x: number, z: number): number {
  const theta = Math.atan2(z, x);
  return (
    PUDDING_HEIGHT - 0.25
    - 0.13 * (0.5 + 0.5 * Math.cos(theta * 5 + 0.7))
    - 0.07 * Math.cos(theta * 3 - 1.1)
    - 0.03 * Math.cos(theta * 11 + 2.0)
  );
}

function puddingGlaze(x: number, y: number, z: number): number {
  return (puddingDripLine(x, z) - y) * 0.8;
}

const nebulaPudding: ShapeDef = {
  body: (x, y, z) => {
    const r = Math.hypot(x, z);
    const theta = Math.atan2(z, x);
    const s = smoothstep(0, 1, Math.min(Math.max(y / PUDDING_HEIGHT, 0), 1));
    const taper = 1.12 + (0.74 - 1.12) * Math.pow(s, 0.85);
    // Eight petal flutes, strongest at the skirt and fading toward the top.
    const flute = 1 + 0.085 * Math.cos(theta * 8) * (1 - 0.6 * s);
    const side = (r - taper * flute) * 0.86;
    const top = y - (PUDDING_HEIGHT - 0.06 * (r / 0.74) ** 2);
    const d = smax(side, top, 0.16);
    // The caramel glaze is a thin raised film.
    return d - 0.03 * smoothstep(0, 0.06, y - puddingDripLine(x, z));
  },
  secondary: puddingGlaze,
  secondaryBand: 0.03,
  castCenter: [0, 0.6, 0],
  castScale: [1.1, 1.0, 1.1],
  resolution: 36,
  decals: [],
};

const SHAPE_DEFS: Record<SquishyShapeId, ShapeDef> = {
  'cat-paw': catPaw,
  capybara,
  'cheese-toast': cheeseToast,
  'strawberry-mochi': strawberryMochi,
  'nebula-pudding': nebulaPudding,
};

/** Cuts the solid with the table plane, rounding the contact edge slightly. */
function withTable(body: Sdf): Sdf {
  return (x, y, z) => smax(body(x, y, z), -y, 0.16);
}

// ---------------------------------------------------------------------------
// Meshing
// ---------------------------------------------------------------------------

interface CubeSphere {
  /** Unit directions, xyz triples. */
  directions: Float32Array;
  indices: Uint16Array;
  /** CSR adjacency: neighbours of vertex i are neighbors[neighborStart[i] .. neighborStart[i + 1]). */
  neighborStart: Uint32Array;
  neighbors: Uint16Array;
}

const cubeSphereCache = new Map<number, CubeSphere>();

/** Welded, tangent-warped cube-sphere: near-uniform triangles and no poles. */
function buildCubeSphere(n: number): CubeSphere {
  const cached = cubeSphereCache.get(n);
  if (cached) return cached;

  const side = n + 1;
  const lookup = new Map<number, number>();
  const dirs: number[] = [];
  const warp = (i: number) => Math.tan(((i / n) * 2 - 1) * (Math.PI / 4));

  const vertex = (a: number, b: number, c: number): number => {
    const key = a + b * side + c * side * side;
    let index = lookup.get(key);
    if (index === undefined) {
      index = dirs.length / 3;
      const x = warp(a);
      const y = warp(b);
      const z = warp(c);
      const len = Math.hypot(x, y, z);
      dirs.push(x / len, y / len, z / len);
      lookup.set(key, index);
    }
    return index;
  };

  const tris: number[] = [];
  const pushTri = (i0: number, i1: number, i2: number) => {
    // Orient every triangle outward so winding never depends on the cube face.
    const ax = dirs[i0 * 3], ay = dirs[i0 * 3 + 1], az = dirs[i0 * 3 + 2];
    const e1x = dirs[i1 * 3] - ax, e1y = dirs[i1 * 3 + 1] - ay, e1z = dirs[i1 * 3 + 2] - az;
    const e2x = dirs[i2 * 3] - ax, e2y = dirs[i2 * 3 + 1] - ay, e2z = dirs[i2 * 3 + 2] - az;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    if (nx * ax + ny * ay + nz * az >= 0) tris.push(i0, i1, i2);
    else tris.push(i0, i2, i1);
  };

  for (let face = 0; face < 6; face++) {
    const axis = face >> 1;
    const fixed = (face & 1) * n;
    const corner = (i: number, j: number): number => {
      if (axis === 0) return vertex(fixed, i, j);
      if (axis === 1) return vertex(i, fixed, j);
      return vertex(i, j, fixed);
    };
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        const a = corner(i, j);
        const b = corner(i + 1, j);
        const c = corner(i + 1, j + 1);
        const d = corner(i, j + 1);
        // Alternate the diagonal so the tessellation has no directional bias.
        if ((i + j) & 1) {
          pushTri(a, b, c);
          pushTri(a, c, d);
        } else {
          pushTri(a, b, d);
          pushTri(b, c, d);
        }
      }
    }
  }

  const vertexCount = dirs.length / 3;
  const sets: Array<Set<number>> = Array.from({ length: vertexCount }, () => new Set<number>());
  for (let t = 0; t < tris.length; t += 3) {
    const a = tris[t], b = tris[t + 1], c = tris[t + 2];
    sets[a].add(b).add(c);
    sets[b].add(a).add(c);
    sets[c].add(a).add(b);
  }
  const neighborStart = new Uint32Array(vertexCount + 1);
  for (let i = 0; i < vertexCount; i++) neighborStart[i + 1] = neighborStart[i] + sets[i].size;
  const neighbors = new Uint16Array(neighborStart[vertexCount]);
  for (let i = 0; i < vertexCount; i++) {
    let cursor = neighborStart[i];
    for (const j of sets[i]) neighbors[cursor++] = j;
  }

  const result: CubeSphere = {
    directions: new Float32Array(dirs),
    indices: new Uint16Array(tris),
    neighborStart,
    neighbors,
  };
  cubeSphereCache.set(n, result);
  return result;
}

const hitPoint = new Float64Array(3);

/**
 * Sphere-traces from an outside origin along a unit direction until the
 * surface is reached, then bisects for precision. The hit lands in `hitPoint`.
 */
function castToSurface(
  sdf: Sdf,
  ox: number, oy: number, oz: number,
  dx: number, dy: number, dz: number,
  maxT: number,
): boolean {
  let t = 0;
  let previous = 0;
  for (let i = 0; i < 400 && t <= maxT; i++) {
    const d = sdf(ox + dx * t, oy + dy * t, oz + dz * t);
    if (d < 0.0004) {
      if (d < 0) {
        let lo = previous;
        let hi = t;
        for (let k = 0; k < 12; k++) {
          const mid = (lo + hi) * 0.5;
          if (sdf(ox + dx * mid, oy + dy * mid, oz + dz * mid) > 0) lo = mid;
          else hi = mid;
        }
        t = (lo + hi) * 0.5;
      }
      hitPoint[0] = ox + dx * t;
      hitPoint[1] = oy + dy * t;
      hitPoint[2] = oz + dz * t;
      return true;
    }
    previous = t;
    t += Math.max(d * 0.6, 0.0015);
  }
  return false;
}

const gradient = new Float64Array(3);

/** Normalised SDF gradient (outward surface normal), written to `gradient`. */
function sdfNormal(sdf: Sdf, x: number, y: number, z: number): void {
  const e = 0.003;
  let gx = sdf(x + e, y, z) - sdf(x - e, y, z);
  let gy = sdf(x, y + e, z) - sdf(x, y - e, z);
  let gz = sdf(x, y, z + e) - sdf(x, y, z - e);
  const len = Math.hypot(gx, gy, gz);
  if (len < 1e-9) {
    gx = 0;
    gy = 1;
    gz = 0;
  } else {
    gx /= len;
    gy /= len;
    gz /= len;
  }
  gradient[0] = gx;
  gradient[1] = gy;
  gradient[2] = gz;
}

/** Immutable mesh data for one shape, computed once and shared by every bundle. */
interface ShapeBlueprint {
  def: ShapeDef;
  sdf: Sdf;
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  secondary: Float32Array;
  indices: Uint16Array;
  boundingRadius: number;
  height: number;
  boundsMin: V3;
  boundsMax: V3;
}

const blueprintCache = new Map<SquishyShapeId, ShapeBlueprint>();

const RELAX_ITERATIONS = 6;
/** Tilts ray density toward the visible upper surface instead of the hidden base. */
const UPWARD_BIAS = 0.28;

function buildBlueprint(id: SquishyShapeId): ShapeBlueprint {
  const cached = blueprintCache.get(id);
  if (cached) return cached;

  const def = SHAPE_DEFS[id];
  const sdf = withTable(def.body);
  const sphere = buildCubeSphere(def.resolution);
  const count = sphere.directions.length / 3;
  const positions = new Float32Array(count * 3);
  const [cx, cy, cz] = def.castCenter;
  const [sx, sy, sz] = def.castScale;
  const far = 4;

  // 1. Shrink-wrap: march every cube-sphere ray inward onto the surface.
  for (let i = 0; i < count; i++) {
    let dx = sphere.directions[i * 3] * sx;
    let dy = (sphere.directions[i * 3 + 1] + UPWARD_BIAS) * sy;
    let dz = sphere.directions[i * 3 + 2] * sz;
    const len = Math.hypot(dx, dy, dz);
    dx /= len;
    dy /= len;
    dz /= len;
    if (castToSurface(sdf, cx + dx * far, cy + dy * far, cz + dz * far, -dx, -dy, -dz, far - 0.02)) {
      positions[i * 3] = hitPoint[0];
      positions[i * 3 + 1] = hitPoint[1];
      positions[i * 3 + 2] = hitPoint[2];
    } else {
      positions[i * 3] = cx + dx * 0.05;
      positions[i * 3 + 1] = cy + dy * 0.05;
      positions[i * 3 + 2] = cz + dz * 0.05;
    }
  }

  // 2. Relax: tangential Laplacian smoothing + reprojection evens out the
  //    triangles wherever the surface runs nearly parallel to the cast rays.
  const scratch = new Float32Array(count * 3);
  for (let iteration = 0; iteration < RELAX_ITERATIONS; iteration++) {
    for (let i = 0; i < count; i++) {
      const start = sphere.neighborStart[i];
      const end = sphere.neighborStart[i + 1];
      let ax = 0, ay = 0, az = 0;
      for (let k = start; k < end; k++) {
        const j = sphere.neighbors[k] * 3;
        ax += positions[j];
        ay += positions[j + 1];
        az += positions[j + 2];
      }
      const inv = 1 / (end - start);
      let px = positions[i * 3] + (ax * inv - positions[i * 3]) * 0.55;
      let py = positions[i * 3 + 1] + (ay * inv - positions[i * 3 + 1]) * 0.55;
      let pz = positions[i * 3 + 2] + (az * inv - positions[i * 3 + 2]) * 0.55;
      sdfNormal(sdf, px, py, pz);
      const gx = gradient[0], gy = gradient[1], gz = gradient[2];
      for (let step = 0; step < 3; step++) {
        const d = sdf(px, py, pz);
        px -= gx * d;
        py -= gy * d;
        pz -= gz * d;
      }
      scratch[i * 3] = px;
      scratch[i * 3 + 1] = py;
      scratch[i * 3 + 2] = pz;
    }
    positions.set(scratch);
  }

  // 3. Seat the base exactly on y = 0 and gather bounds.
  let minY = Infinity;
  for (let i = 0; i < count; i++) minY = Math.min(minY, positions[i * 3 + 1]);
  let radius = 0;
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < count; i++) {
    const y = Math.max(positions[i * 3 + 1] - minY, 0);
    positions[i * 3 + 1] = y < 0.0015 ? 0 : y;
    const x = positions[i * 3];
    const z = positions[i * 3 + 2];
    radius = Math.max(radius, Math.hypot(x, z));
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, positions[i * 3 + 1]);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
  }

  // 4. Analytic normals, accent weights and loose cylindrical UVs.
  const normals = new Float32Array(count * 3);
  const secondary = new Float32Array(count);
  const uvs = new Float32Array(count * 2);
  for (let i = 0; i < count; i++) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    sdfNormal(sdf, x, y + minY, z);
    normals[i * 3] = gradient[0];
    normals[i * 3 + 1] = gradient[1];
    normals[i * 3 + 2] = gradient[2];
    // On the blended surface the accent distance is 0 on the feature itself and
    // grows through the fillet, so this ramp puts the colour edge in the crease.
    const accent = def.secondary(x, y + minY, z);
    secondary[i] = 1 - smoothstep(def.secondaryBand * 0.15, def.secondaryBand, accent);
    uvs[i * 2] = Math.atan2(x, z) / (Math.PI * 2) + 0.5;
    uvs[i * 2 + 1] = y / maxY;
  }

  const blueprint: ShapeBlueprint = {
    def,
    sdf: minY === 0 ? sdf : (x, y, z) => sdf(x, y + minY, z),
    positions,
    normals,
    uvs,
    secondary,
    indices: sphere.indices,
    boundingRadius: radius,
    height: maxY,
    boundsMin: [minX, 0, minZ],
    boundsMax: [maxX, maxY, maxZ],
  };
  blueprintCache.set(id, blueprint);
  return blueprint;
}

// ---------------------------------------------------------------------------
// Decals
// ---------------------------------------------------------------------------

const textureCache = new Map<string, Promise<THREE.Texture>>();

/** Loads (once) and caches a decal texture. Rejects if it cannot be loaded. */
function loadDecalTexture(url: string): Promise<THREE.Texture> {
  let pending = textureCache.get(url);
  if (!pending) {
    pending = new Promise<THREE.Texture>((resolve, reject) => {
      try {
        new THREE.TextureLoader().load(
          url,
          (texture) => {
            texture.colorSpace = THREE.SRGBColorSpace;
            texture.anisotropy = 4;
            resolve(texture);
          },
          undefined,
          () => reject(new Error(`MochiPop: decal texture failed to load: ${url}`)),
        );
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    // Drop failed entries so a later bundle can retry.
    pending.catch(() => textureCache.delete(url));
    textureCache.set(url, pending);
  }
  return pending;
}

function normalize3(v: V3): [number, number, number] {
  const len = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / len, v[1] / len, v[2] / len];
}

function cross3(a: V3, b: V3): [number, number, number] {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

const WRAP_BAND_INNER = 0.41;
const WRAP_BAND_OUTER = 0.49;

/** Reflects a distance from the image centre back and forth inside the border band once it passes the edge. */
function foldIntoBand(t: number): number {
  if (t <= WRAP_BAND_OUTER) return t;
  const span = WRAP_BAND_OUTER - WRAP_BAND_INNER;
  const e = (t - WRAP_BAND_OUTER) % (2 * span);
  return e < span ? WRAP_BAND_OUTER - e : WRAP_BAND_INNER + (e - span);
}

/**
 * Builds a decal as a copy of the body triangles it covers, lifted slightly
 * along the normals and textured by planar projection. Because every decal
 * vertex is a body vertex, the decal follows the soft body exactly.
 */
function buildDecal(blueprint: ShapeBlueprint, def: DecalDef): SquishyDecal | null {
  const normal = normalize3(def.normal);
  const right = normalize3(cross3(def.up, normal));
  const up = cross3(normal, right);
  const bodyPositions = blueprint.positions;
  const bodyNormals = blueprint.normals;
  const bodyCount = bodyPositions.length / 3;

  // Per body vertex: projected UV and how visible the decal is there.
  const alpha = new Float32Array(bodyCount);
  const bodyUv = new Float32Array(bodyCount * 2);
  for (let i = 0, o = 0; i < bodyCount; i++, o += 3) {
    const rx = bodyPositions[o] - def.center[0];
    const ry = bodyPositions[o + 1] - def.center[1];
    const rz = bodyPositions[o + 2] - def.center[2];
    let u = (rx * right[0] + ry * right[1] + rz * right[2]) / def.width + 0.5;
    let v = (rx * up[0] + ry * up[1] + rz * up[2]) / def.height + 0.5;
    if (def.wrap) {
      // Continue the image's border band down the flanks at close to its natural scale:
      // the distance travelled down the side is folded back and forth inside the band,
      // so the sides read as crust instead of smeared edge texels.
      const drop = Math.max(0, -(rx * normal[0] + ry * normal[1] + rz * normal[2]));
      const sideU = Math.abs(bodyNormals[o] * right[0] + bodyNormals[o + 1] * right[1] + bodyNormals[o + 2] * right[2]);
      const sideV = Math.abs(bodyNormals[o] * up[0] + bodyNormals[o + 1] * up[1] + bodyNormals[o + 2] * up[2]);
      const total = sideU + sideV;
      if (total > 1e-4) {
        u = 0.5 + Math.sign(u - 0.5) * foldIntoBand(Math.abs(u - 0.5) + (0.3 * drop * sideU) / (total * def.width));
        v = 0.5 + Math.sign(v - 0.5) * foldIntoBand(Math.abs(v - 0.5) + (0.3 * drop * sideV) / (total * def.height));
      }
    }
    bodyUv[i * 2] = u;
    bodyUv[i * 2 + 1] = v;
    const facing = bodyNormals[o] * normal[0] + bodyNormals[o + 1] * normal[1] + bodyNormals[o + 2] * normal[2];
    let fade = smoothstep(def.facingFade[0], def.facingFade[1], facing);
    if (!def.wrap) {
      // Feather the image border so its rectangle can never show.
      fade *= smoothstep(0, def.edgeFade, Math.min(u, 1 - u, v, 1 - v));
    }
    if (def.secondaryMask > 0) {
      const weight = smoothstep(0.1, 0.75, blueprint.secondary[i]);
      fade *= 1 - def.secondaryMask * weight;
    }
    alpha[i] = fade;
  }

  // Keep every body triangle the decal touches and compact the vertices.
  const remap = new Int32Array(bodyCount).fill(-1);
  const source: number[] = [];
  const indices: number[] = [];
  const bodyIndices = blueprint.indices;
  for (let t = 0; t < bodyIndices.length; t += 3) {
    const a = bodyIndices[t], b = bodyIndices[t + 1], c = bodyIndices[t + 2];
    if (alpha[a] + alpha[b] + alpha[c] < 0.004) continue;
    for (const vertex of [a, b, c]) {
      if (remap[vertex] < 0) {
        remap[vertex] = source.length;
        source.push(vertex);
      }
      indices.push(remap[vertex]);
    }
  }
  if (indices.length === 0) return null;

  const count = source.length;
  const positions = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);
  const uvs = new Float32Array(count * 2);
  const colors = new Float32Array(count * 4);
  for (let k = 0; k < count; k++) {
    const i = source[k];
    positions[k * 3] = bodyPositions[i * 3] + bodyNormals[i * 3] * def.lift;
    positions[k * 3 + 1] = bodyPositions[i * 3 + 1] + bodyNormals[i * 3 + 1] * def.lift;
    positions[k * 3 + 2] = bodyPositions[i * 3 + 2] + bodyNormals[i * 3 + 2] * def.lift;
    normals[k * 3] = bodyNormals[i * 3];
    normals[k * 3 + 1] = bodyNormals[i * 3 + 1];
    normals[k * 3 + 2] = bodyNormals[i * 3 + 2];
    uvs[k * 2] = bodyUv[i * 2];
    uvs[k * 2 + 1] = bodyUv[i * 2 + 1];
    colors[k * 4] = 1;
    colors[k * 4 + 1] = 1;
    colors[k * 4 + 2] = 1;
    colors[k * 4 + 3] = alpha[i];
  }

  const geometry = new THREE.BufferGeometry();
  const positionAttribute = new THREE.BufferAttribute(positions, 3);
  positionAttribute.setUsage(THREE.DynamicDrawUsage);
  const normalAttribute = new THREE.BufferAttribute(normals, 3);
  normalAttribute.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('position', positionAttribute);
  geometry.setAttribute('normal', normalAttribute);
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 4));
  geometry.setIndex(indices);
  geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, blueprint.height * 0.5, 0), 6);

  const material = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: def.opacity,
    vertexColors: true,
    roughness: def.roughness,
    metalness: 0,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });

  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = `decal:${def.id}`;
  mesh.visible = false;
  mesh.renderOrder = 2;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  // Decals are paint, not geometry: pointer rays should hit the body underneath.
  mesh.raycast = () => {};

  return {
    id: def.id,
    textureUrl: def.url,
    mesh,
    restPositions: positions.slice(),
    sourceVertices: Uint32Array.from(source),
    lift: def.lift,
    ready: false,
  };
}

/**
 * Moves every decal of `bundle` with the soft body by copying the deformed
 * body vertices it was cut from. Call once per frame after `solver.step()`
 * (only needed when `step` returned true). Decals that are not ready are skipped.
 */
export function syncDecals(bundle: SquishyShapeBundle): void {
  const bodyPosition = bundle.geometry.getAttribute('position').array as Float32Array;
  const bodyNormal = bundle.geometry.getAttribute('normal').array as Float32Array;
  for (const decal of bundle.decals) {
    if (!decal.ready) continue;
    const geometry = decal.mesh.geometry;
    const position = geometry.getAttribute('position') as THREE.BufferAttribute;
    const normal = geometry.getAttribute('normal') as THREE.BufferAttribute;
    const positions = position.array as Float32Array;
    const normals = normal.array as Float32Array;
    const source = decal.sourceVertices;
    const lift = decal.lift;
    for (let k = 0, o = 0; k < source.length; k++, o += 3) {
      const i = source[k] * 3;
      const nx = bodyNormal[i], ny = bodyNormal[i + 1], nz = bodyNormal[i + 2];
      positions[o] = bodyPosition[i] + nx * lift;
      positions[o + 1] = bodyPosition[i + 1] + ny * lift;
      positions[o + 2] = bodyPosition[i + 2] + nz * lift;
      normals[o] = nx;
      normals[o + 1] = ny;
      normals[o + 2] = nz;
    }
    position.needsUpdate = true;
    normal.needsUpdate = true;
  }
}

// ---------------------------------------------------------------------------
// Bundle assembly
// ---------------------------------------------------------------------------

/**
 * Builds a fresh, independently deformable bundle for `id`.
 * The heavy modelling work is cached per shape, so repeat calls are cheap.
 */
export function createSquishyShape(id: SquishyShapeId): SquishyShapeBundle {
  const blueprint = buildBlueprint(id);
  const vertexCount = blueprint.positions.length / 3;

  const geometry = new THREE.BufferGeometry();
  const position = new THREE.BufferAttribute(blueprint.positions.slice(), 3);
  position.setUsage(THREE.DynamicDrawUsage);
  const normal = new THREE.BufferAttribute(blueprint.normals.slice(), 3);
  normal.setUsage(THREE.DynamicDrawUsage);
  const strain = new THREE.BufferAttribute(new Float32Array(vertexCount), 1);
  strain.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('position', position);
  geometry.setAttribute('normal', normal);
  geometry.setAttribute('uv', new THREE.BufferAttribute(blueprint.uvs, 2));
  geometry.setAttribute('aRestPosition', new THREE.BufferAttribute(blueprint.positions, 3));
  geometry.setAttribute('aSecondaryWeight', new THREE.BufferAttribute(blueprint.secondary, 1));
  geometry.setAttribute('aStrain', strain);
  geometry.setIndex(new THREE.BufferAttribute(blueprint.indices, 1));
  // Generous static bounds: the toy stretches well beyond its rest pose.
  const reach = Math.max(blueprint.boundingRadius, blueprint.height) * 2.6;
  geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, blueprint.height * 0.5, 0), reach);
  geometry.boundingBox = new THREE.Box3(
    new THREE.Vector3(-reach, -0.1, -reach),
    new THREE.Vector3(reach, reach * 2, reach),
  );

  let disposed = false;
  const decals: SquishyDecal[] = [];
  for (const decalDef of blueprint.def.decals) {
    const decal = buildDecal(blueprint, decalDef);
    if (!decal) continue;
    decals.push(decal);
    loadDecalTexture(decalDef.url).then(
      (texture) => {
        if (disposed) return;
        decal.mesh.material.map = texture;
        decal.mesh.material.needsUpdate = true;
        decal.mesh.visible = true;
        decal.ready = true;
      },
      () => {
        // Texture missing or still unreachable: the toy simply renders without this decal.
      },
    );
  }

  const [minX, , minZ] = blueprint.boundsMin;
  const [maxX, maxY, maxZ] = blueprint.boundsMax;
  const center = new THREE.Vector3(0, blueprint.height * 0.45, 0);

  return {
    id,
    geometry,
    restPositions: blueprint.positions,
    restNormals: blueprint.normals,
    vertexCount,
    boundingRadius: blueprint.boundingRadius,
    height: blueprint.height,
    center,
    decals,
    signedDistance: (point) => blueprint.sdf(point.x, point.y, point.z),
    sampleInteriorPoint: (out, margin = 0.14, random = Math.random) => {
      let keep = margin;
      for (let attempt = 0; attempt < 96; attempt++) {
        // Relax the margin gradually so thin shapes still yield points.
        if (attempt === 48) keep *= 0.5;
        const x = minX + (maxX - minX) * random();
        const y = maxY * random();
        const z = minZ + (maxZ - minZ) * random();
        if (blueprint.sdf(x, y, z) < -keep) return out.set(x, y, z);
      }
      return out.copy(center);
    },
    dispose: () => {
      disposed = true;
      geometry.dispose();
      for (const decal of decals) {
        decal.ready = false;
        decal.mesh.visible = false;
        decal.mesh.geometry.dispose();
        decal.mesh.material.dispose();
      }
    },
  };
}

/** All shape ids, in menu order. */
export const SQUISHY_SHAPE_IDS: readonly SquishyShapeId[] = [
  'cat-paw',
  'capybara',
  'cheese-toast',
  'strawberry-mochi',
  'nebula-pudding',
];

/** Namespace-style access for callers that prefer `ShapeFactory.create(id)`. */
export const ShapeFactory = {
  create: createSquishyShape,
  syncDecals,
  shapeIds: SQUISHY_SHAPE_IDS,
} as const;
