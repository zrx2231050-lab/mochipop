import * as THREE from 'three';
import type { InclusionType, InteractionTool } from '../../types/squishy';

/**
 * InclusionsSystem — glitter / pearls / hearts suspended inside the silicone volume,
 * plus the interactive popping boba pearls (爆爆珠).
 *
 * Zero coupling to the soft-body solver: the host passes two plain callbacks.
 *  - `sampleInterior(out)` writes a random rest-space point inside the toy.
 *  - `sampleDeformation(restPos, outPos)` maps a rest-space point to its current
 *    deformed position and returns the local strain 0..1.
 *
 * Space convention: everything lives in the local space of `getGroup()`. Parent the
 * group to the toy node so "local" means toy-local rest space.
 *
 * Draw order: inclusions and bobas are opaque, depth-writing meshes, so they show up
 * through a transmissive shell (they land in the transmission buffer) and through an
 * alpha-blended shell (they are drawn first). Pop bursts are blended overlays drawn
 * without depth test so the shell can never hide them.
 */

export type DeformationSampler = (restPos: THREE.Vector3, outPos: THREE.Vector3) => number;
export type InteriorSampler = (out: THREE.Vector3) => void;

export interface InclusionBounds {
  /** Largest horizontal extent from the vertical axis of the toy. */
  radius: number;
  /** Full height of the toy. */
  height: number;
  /** Vertical centre in group-local space. Default 0. */
  centerY?: number;
}

/** Structural subset of `SquishyConfig`; the full config can be passed as is. */
export interface InclusionsConfig {
  inclusionType: InclusionType;
  glitterDensity: number;
  bobaCount: number;
  primaryColor: string;
  secondaryColor: string;
  translucency?: number;
  /** When present, a shape change forces a fresh layout. */
  shape?: string;
}

export interface BobaPopEvent {
  remaining: number;
  total: number;
  /** Consecutive pops inside the combo window, starting at 1. */
  combo: number;
  /** Semitone detune for the pop sound (bigger pearls sit slightly lower). */
  pitchOffset: number;
  /** Where it popped, in group-local space. */
  position: THREE.Vector3;
  /** True when this pop emptied the toy. */
  allCleared: boolean;
}

export interface BobaCounts {
  remaining: number;
  total: number;
  popped: number;
}

export interface InclusionsUpdateContext {
  isInteracting: boolean;
  /** Pointer contact point in group-local space, or null when not touching. */
  localPointerPos?: THREE.Vector3 | null;
  tool?: InteractionTool;
  sampleDeformation?: DeformationSampler;
  /** Optional press pressure 0..1. Default 1 while interacting. */
  pressure?: number;
}

export interface InclusionsSystemOptions {
  onBobaPop?: (event: BobaPopEvent) => void;
  /** Strain at which a boba starts building pop pressure. Default 0.28. */
  popStrainThreshold?: number;
  /** Seconds between consecutive pops that still count as a combo. Default 1.8. */
  comboWindow?: number;
  /** renderOrder for the opaque inclusion meshes. Default 0. */
  renderOrder?: number;
}

type FillerKind = 'glitter' | 'pearls' | 'hearts' | 'bubbles';

const KEY_LIGHT = 'normalize(vec3(-0.45, 0.72, 0.53))';
const FILL_LIGHT = 'normalize(vec3(0.62, 0.3, 0.72))';
const MIN_POP_GAP = 0.075;

const TOOL_POP: Record<InteractionTool, { reach: number; proximity: number; strain: number }> = {
  knead: { reach: 0.62, proximity: 5.5, strain: 5 },
  poke: { reach: 0.5, proximity: 16, strain: 7 },
  stretch: { reach: 0.4, proximity: 1.5, strain: 6.5 },
  slap: { reach: 0.85, proximity: 12, strain: 9 },
};

/* -------------------------------------------------------------------------- */
/*  GLSL                                                                      */
/* -------------------------------------------------------------------------- */

const INSTANCED_VERT = /* glsl */ `
attribute vec3 aColor;
attribute vec2 aState; // filler: (seed, unused) — boba: (pop pressure, flash)

varying vec3 vN;
varying vec3 vViewPos;
varying vec3 vColor;
varying vec2 vState;
varying vec2 vFlake;

void main() {
  vec4 mv = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
  vN = normalMatrix * mat3(instanceMatrix) * normal;
  vViewPos = mv.xyz;
  vColor = aColor;
  vState = aState;
  vFlake = position.xy;
  gl_Position = projectionMatrix * mv;
}
`;

/** Pearls, candy hearts and juice bubbles: creamy body, pearlescent rim, wet highlight. */
const GLOSSY_FRAG = /* glsl */ `
uniform float uBoost;
uniform float uPearl;

varying vec3 vN;
varying vec3 vViewPos;
varying vec3 vColor;
varying vec2 vState;

void main() {
  vec3 N = normalize(vN);
  vec3 V = normalize(-vViewPos);
  vec3 L = ${KEY_LIGHT};
  float ndv = clamp(dot(N, V), 0.0, 1.0);
  float wrap = clamp(dot(N, L) * 0.5 + 0.5, 0.0, 1.0);
  float fres = pow(1.0 - ndv, 2.5);

  vec3 base = vColor * (0.5 + 0.62 * wrap * wrap);
  vec3 iri = 0.5 + 0.5 * cos(6.2831853 * (ndv * 0.9 + vState.x + vec3(0.0, 0.33, 0.67)));
  base = mix(base, base * 0.62 + iri * 0.5, uPearl * (0.22 + 0.6 * fres));

  vec3 R = reflect(-V, N);
  float spec = smoothstep(0.86, 0.95, dot(R, L)) + 0.35 * smoothstep(0.93, 0.98, dot(R, ${FILL_LIGHT}));
  vec3 col = base + vec3(spec * 0.9) + vec3(1.0, 0.96, 0.98) * fres * 0.32;

  gl_FragColor = vec4(col * uBoost, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

/** Iridescent glitter flakes cut out of a quad: hexagons, four-point stars, dots. */
const GLITTER_FRAG = /* glsl */ `
uniform float uBoost;
uniform float uTime;

varying vec3 vN;
varying vec3 vViewPos;
varying vec3 vColor;
varying vec2 vState;
varying vec2 vFlake;

void main() {
  float seed = vState.x;
  vec2 p = abs(vFlake);
  float kind = fract(seed * 7.13);
  float shape;
  if (kind < 0.55) {
    shape = max(p.x * 0.866 + p.y * 0.5, p.y) - 0.86;
  } else if (kind < 0.85) {
    shape = sqrt(p.x) + sqrt(p.y) - 1.0;
  } else {
    shape = length(p) - 0.62;
  }
  if (shape > 0.0) discard;

  vec3 N = normalize(vN);
  vec3 V = normalize(-vViewPos);
  float ndv = abs(dot(N, V));
  vec3 iri = 0.5 + 0.5 * cos(6.2831853 * (ndv * 1.6 + seed * 3.0 + uTime * 0.05 + vec3(0.0, 0.33, 0.67)));
  vec3 base = mix(vColor, iri, 0.55);

  vec3 H1 = normalize(${KEY_LIGHT} + V);
  vec3 H2 = normalize(${FILL_LIGHT} + V);
  float glint = pow(abs(dot(N, H1)), 36.0) + 0.7 * pow(abs(dot(N, H2)), 48.0);
  float twinkle = 0.7 + 0.3 * sin(uTime * (3.0 + seed * 5.0) + seed * 40.0);

  vec3 col = base * (0.5 + 0.5 * ndv) + (vec3(0.8) + iri * 0.6) * glint * 3.2 * twinkle;
  gl_FragColor = vec4(col * uBoost, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

/** Jewel-like boba: dark juicy core, bright scattering rim, transmitted-light crescent. */
const BOBA_FRAG = /* glsl */ `
uniform float uBoost;
uniform float uTime;

varying vec3 vN;
varying vec3 vViewPos;
varying vec3 vColor;
varying vec2 vState;

void main() {
  vec3 N = normalize(vN);
  vec3 V = normalize(-vViewPos);
  vec3 L = ${KEY_LIGHT};
  float ndv = clamp(dot(N, V), 0.0, 1.0);
  float rim = pow(1.0 - ndv, 1.6);

  vec3 deep = vColor * vColor * 0.6;
  vec3 bright = mix(vColor, vec3(1.0), 0.38);
  vec3 col = mix(deep, bright, 0.14 + 0.86 * rim);

  // light focused through the pearl lands on the side facing away from the key light
  float through = pow(clamp(dot(N, -L) * 0.5 + 0.5, 0.0, 1.0), 3.0);
  col += vColor * through * 0.95;

  vec3 R = reflect(-V, N);
  float spec = smoothstep(0.9, 0.96, dot(R, L)) + 0.5 * smoothstep(0.95, 0.985, dot(R, ${FILL_LIGHT}));
  col += vec3(spec) + vec3(1.0, 0.97, 0.98) * pow(1.0 - ndv, 4.0) * 0.5;

  // swelling glow while pressure builds, white flash on spawn and pop
  float pressure = vState.x;
  col += vColor * (0.08 + 0.05 * sin(uTime * 2.2 + vColor.r * 20.0));
  col += vColor * pressure * 0.65 + vec3(pressure * pressure * 0.3);
  col = mix(col, vec3(1.25), clamp(vState.y, 0.0, 1.0) * 0.75);

  gl_FragColor = vec4(col * uBoost, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const BURST_VERT = /* glsl */ `
attribute vec3 aOrigin;
attribute vec3 aVelocity;
attribute vec4 aTiming; // birth, life, size, seed
attribute vec3 aColor;

uniform float uTime;
uniform float uGravity;
uniform float uDrag;

varying vec2 vUv;
varying vec3 vColor;
varying float vFade;
varying float vSeed;

void main() {
  float age = uTime - aTiming.x;
  float t = age / max(aTiming.y, 0.001);
  vUv = position.xy;
  vColor = aColor;
  vSeed = aTiming.w;
  vFade = 0.0;
  if (age < 0.0 || t >= 1.0) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float k = (1.0 - exp(-uDrag * age)) / uDrag;
  vec3 c = aOrigin + aVelocity * k + vec3(0.0, -0.5 * uGravity * age * age, 0.0);
  float tw = 0.7 + 0.3 * sin(age * (16.0 + aTiming.w * 20.0) + aTiming.w * 40.0);
  vFade = smoothstep(0.0, 0.06, t) * (1.0 - t * t);
  vec4 mv = modelViewMatrix * vec4(c, 1.0);
  mv.xy += position.xy * aTiming.z * tw * (0.4 + 0.6 * vFade);
  gl_Position = projectionMatrix * mv;
}
`;

/** Liquid micro-droplets (round, glassy) mixed with four-point sparkles. */
const BURST_FRAG = /* glsl */ `
varying vec2 vUv;
varying vec3 vColor;
varying float vFade;
varying float vSeed;

void main() {
  float d = length(vUv);
  float a;
  vec3 col;
  if (vSeed < 0.6) {
    float body = 1.0 - smoothstep(0.42, 0.5, d);
    float halo = exp(-d * d * 5.0) * 0.45;
    float hi = exp(-dot(vUv - vec2(-0.14, 0.16), vUv - vec2(-0.14, 0.16)) * 60.0);
    a = clamp(body * 0.85 + halo, 0.0, 1.0);
    col = mix(vColor, vec3(1.0), clamp(hi + (1.0 - body) * 0.3, 0.0, 1.0));
  } else {
    float glow = exp(-d * d * 7.0);
    float ray = pow(max(0.0, 1.0 - abs(vUv.x * vUv.y) * 38.0), 6.0) * smoothstep(1.0, 0.15, d);
    a = clamp(glow * 0.75 + ray, 0.0, 1.0);
    col = mix(vColor, vec3(1.0), clamp(glow * glow * 0.9 + ray * 0.5, 0.0, 1.0));
  }
  a *= vFade;
  if (a < 0.004) discard;
  gl_FragColor = vec4(col, 1.0);
  #include <colorspace_fragment>
  gl_FragColor = vec4(gl_FragColor.rgb * a, a * 0.8);
}
`;

const RING_VERT = /* glsl */ `
attribute vec3 aOrigin;
attribute vec4 aTiming; // birth, life, max radius, unused
attribute vec3 aColor;

uniform float uTime;

varying vec2 vUv;
varying vec3 vColor;
varying float vT;

void main() {
  float age = uTime - aTiming.x;
  float t = age / max(aTiming.y, 0.001);
  vUv = position.xy * 1.2;
  vColor = aColor;
  vT = t;
  if (age < 0.0 || t >= 1.0) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float grow = 1.0 - pow(1.0 - t, 3.0);
  float radius = aTiming.z * (0.22 + 0.78 * grow);
  vec4 mv = modelViewMatrix * vec4(aOrigin, 1.0);
  mv.xy += position.xy * radius * 1.2;
  gl_Position = projectionMatrix * mv;
}
`;

const RING_FRAG = /* glsl */ `
varying vec2 vUv;
varying vec3 vColor;
varying float vT;

void main() {
  float d = length(vUv);
  float w = mix(0.2, 0.05, vT);
  float rd = (d - 1.0) / w;
  float ring = exp(-rd * rd) * pow(max(1.0 - vT, 0.0), 1.5);
  float flash = exp(-d * d * 5.0) * (1.0 - smoothstep(0.0, 0.4, vT));
  float a = clamp(ring * 0.8 + flash * 0.9, 0.0, 1.0);
  if (a < 0.004) discard;
  gl_FragColor = vec4(mix(vColor, vec3(1.0), 0.45 + 0.5 * flash), 1.0);
  #include <colorspace_fragment>
  gl_FragColor = vec4(gl_FragColor.rgb * a, a * 0.7);
}
`;

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                   */
/* -------------------------------------------------------------------------- */

const clamp01 = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);
const rand = (min: number, max: number): number => min + Math.random() * (max - min);
const WHITE = new THREE.Color('#ffffff');

function shiftedColor(base: THREE.Color, hueShift: number, minSat: number, light: number): THREE.Color {
  const hsl = { h: 0, s: 0, l: 0 };
  base.getHSL(hsl);
  return new THREE.Color().setHSL((hsl.h + hueShift + 1) % 1, Math.max(hsl.s, minSat), light);
}

/** Plump candy heart: a sphere sheared by |x|^(2/3), the classic heart curve in 3D. */
function buildHeartGeometry(): THREE.BufferGeometry {
  const geometry = new THREE.SphereGeometry(1, 28, 18);
  const pos = geometry.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    pos.setXYZ(i, x * 0.95, y * 0.78 + 0.62 * Math.pow(Math.abs(x), 0.67) - 0.3, z * 0.56);
  }
  geometry.computeVertexNormals();
  return geometry;
}

/** Ring-buffer pool of camera-facing billboards animated entirely on the GPU. */
class FxPool {
  readonly mesh: THREE.Mesh;
  private readonly geometry: THREE.InstancedBufferGeometry;
  private readonly material: THREE.ShaderMaterial;
  private readonly origin: THREE.InstancedBufferAttribute;
  private readonly velocity: THREE.InstancedBufferAttribute;
  private readonly timing: THREE.InstancedBufferAttribute;
  private readonly color: THREE.InstancedBufferAttribute;
  private cursor = 0;
  private aliveUntil = 0;

  constructor(
    private readonly capacity: number,
    vertexShader: string,
    fragmentShader: string,
    gravity: number,
    drag: number,
  ) {
    this.geometry = new THREE.InstancedBufferGeometry();
    this.geometry.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3),
    );
    this.geometry.setIndex([0, 1, 2, 0, 2, 3]);
    this.geometry.instanceCount = capacity;

    const timing = new Float32Array(capacity * 4);
    for (let i = 0; i < capacity; i++) {
      timing[i * 4] = -1000;
      timing[i * 4 + 1] = 0.001;
    }
    this.origin = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
    this.velocity = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
    this.timing = new THREE.InstancedBufferAttribute(timing, 4);
    this.color = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
    for (const attr of [this.origin, this.velocity, this.timing, this.color]) {
      attr.setUsage(THREE.DynamicDrawUsage);
    }
    this.geometry.setAttribute('aOrigin', this.origin);
    this.geometry.setAttribute('aVelocity', this.velocity);
    this.geometry.setAttribute('aTiming', this.timing);
    this.geometry.setAttribute('aColor', this.color);

    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uGravity: { value: gravity },
        uDrag: { value: drag },
      },
      vertexShader,
      fragmentShader,
      transparent: true,
      premultipliedAlpha: true,
      depthWrite: false,
      depthTest: false,
      toneMapped: false,
    });

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.raycast = () => {};
  }

  setGravity(gravity: number): void {
    this.material.uniforms.uGravity.value = gravity;
  }

  /** `sizeOrRadius` is the billboard half size; `seed` picks the look in the shader. */
  emit(
    time: number,
    origin: THREE.Vector3,
    vx: number,
    vy: number,
    vz: number,
    life: number,
    sizeOrRadius: number,
    seed: number,
    color: THREE.Color,
    delay = 0,
  ): void {
    const i = this.cursor;
    this.cursor = (this.cursor + 1) % this.capacity;
    this.origin.setXYZ(i, origin.x, origin.y, origin.z);
    this.velocity.setXYZ(i, vx, vy, vz);
    this.timing.setXYZW(i, time + delay, life, sizeOrRadius, seed);
    this.color.setXYZ(i, color.r, color.g, color.b);
    this.origin.needsUpdate = true;
    this.velocity.needsUpdate = true;
    this.timing.needsUpdate = true;
    this.color.needsUpdate = true;
    this.aliveUntil = Math.max(this.aliveUntil, time + delay + life);
    this.mesh.visible = true;
  }

  update(time: number): void {
    this.material.uniforms.uTime.value = time;
    if (this.mesh.visible && time > this.aliveUntil) this.mesh.visible = false;
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}

type BobaState = 'spawning' | 'idle' | 'popping' | 'popped';

interface Boba {
  rest: THREE.Vector3;
  pos: THREE.Vector3;
  radius: number;
  sizeNorm: number;
  color: THREE.Color;
  state: BobaState;
  /** Seconds in the current state (negative while waiting for a staggered spawn). */
  t: number;
  pressure: number;
  strain: number;
  phase: number;
  placed: boolean;
}

interface FillerLayer {
  kind: FillerKind;
  mesh: THREE.InstancedMesh;
  material: THREE.ShaderMaterial;
  count: number;
  rest: Float32Array;
  cur: Float32Array;
  target: Float32Array;
  strain: Float32Array;
  axis: Float32Array;
  baseQuat: Float32Array;
  /** Per item: scale, follow rate, spin speed, phase, angle. */
  params: Float32Array;
  placed: boolean;
}

const FILLER_STRIDE = 5;
const MAX_BOBAS = 12;
const SPAWN_DURATION = 0.7;
const POPPING_DURATION = 0.085;

/* -------------------------------------------------------------------------- */
/*  InclusionsSystem                                                          */
/* -------------------------------------------------------------------------- */

export class InclusionsSystem {
  private readonly group = new THREE.Group();
  private readonly layers: FillerLayer[] = [];
  private readonly bobas: Boba[] = [];
  private readonly bobaMesh: THREE.InstancedMesh;
  private readonly bobaMaterial: THREE.ShaderMaterial;
  private readonly bobaColor: THREE.InstancedBufferAttribute;
  private readonly bobaState: THREE.InstancedBufferAttribute;
  private readonly burst = new FxPool(360, BURST_VERT, BURST_FRAG, 1.4, 3.2);
  private readonly rings = new FxPool(32, RING_VERT, RING_FRAG, 0, 1);

  private readonly popStrainThreshold: number;
  private readonly comboWindow: number;
  private readonly renderOrder: number;
  private onBobaPop: ((event: BobaPopEvent) => void) | undefined;

  private config: InclusionsConfig | null = null;
  private fillerKey = '';
  private bobaKey = '';
  private size = 1;
  private centerY = 0;
  private time = 0;
  private frame = 0;
  private combo = 0;
  private lastPopTime = -100;
  private disposed = false;

  private readonly vRest = new THREE.Vector3();
  private readonly vOut = new THREE.Vector3();
  private readonly vScale = new THREE.Vector3();
  private readonly vAxis = new THREE.Vector3();
  private readonly qBase = new THREE.Quaternion();
  private readonly qSpin = new THREE.Quaternion();
  private readonly qIdentity = new THREE.Quaternion();
  private readonly matrix = new THREE.Matrix4();

  constructor(options: InclusionsSystemOptions = {}) {
    this.onBobaPop = options.onBobaPop;
    this.popStrainThreshold = options.popStrainThreshold ?? 0.28;
    this.comboWindow = options.comboWindow ?? 1.8;
    this.renderOrder = options.renderOrder ?? 0;

    const bobaGeometry = new THREE.SphereGeometry(1, 28, 20);
    this.bobaColor = new THREE.InstancedBufferAttribute(new Float32Array(MAX_BOBAS * 3), 3);
    this.bobaState = new THREE.InstancedBufferAttribute(new Float32Array(MAX_BOBAS * 2), 2);
    this.bobaColor.setUsage(THREE.DynamicDrawUsage);
    this.bobaState.setUsage(THREE.DynamicDrawUsage);
    bobaGeometry.setAttribute('aColor', this.bobaColor);
    bobaGeometry.setAttribute('aState', this.bobaState);

    this.bobaMaterial = new THREE.ShaderMaterial({
      uniforms: { uBoost: { value: 1 }, uTime: { value: 0 } },
      vertexShader: INSTANCED_VERT,
      fragmentShader: BOBA_FRAG,
    });
    this.bobaMesh = new THREE.InstancedMesh(bobaGeometry, this.bobaMaterial, MAX_BOBAS);
    this.bobaMesh.name = 'PoppingBobas';
    this.bobaMesh.count = 0;
    this.bobaMesh.visible = false;
    this.bobaMesh.frustumCulled = false;
    this.bobaMesh.renderOrder = this.renderOrder;
    this.bobaMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.bobaMesh.raycast = () => {};

    this.rings.mesh.renderOrder = 30;
    this.burst.mesh.renderOrder = 31;
    this.group.name = 'InclusionsSystem';
    this.group.add(this.bobaMesh, this.rings.mesh, this.burst.mesh);
  }

  /* ------------------------------ public API ------------------------------ */

  getGroup(): THREE.Group {
    return this.group;
  }

  setOnBobaPop(callback: ((event: BobaPopEvent) => void) | undefined): void {
    this.onBobaPop = callback;
  }

  /**
   * Call whenever the config or the toy changes. Layout is only regenerated when
   * something structural changed (inclusion type, density, shape, bounds, boba
   * count); pure colour/translucency edits just recolour, so popped bobas stay popped.
   * Pass `force` when the interior changed without any of those changing.
   */
  rebuild(
    config: InclusionsConfig,
    bounds: InclusionBounds,
    sampleInterior?: InteriorSampler,
    force = false,
  ): void {
    if (this.disposed) return;
    const radius = Math.max(0.05, bounds.radius);
    const height = Math.max(0.05, bounds.height);
    const centerY = bounds.centerY ?? 0;
    const density = clamp01(config.glitterDensity);
    const bobaCount = Math.max(0, Math.min(MAX_BOBAS, Math.round(config.bobaCount)));
    const shapeKey = `${config.shape ?? ''}|${radius.toFixed(3)}|${height.toFixed(3)}|${centerY.toFixed(3)}`;
    const fillerKey = `${config.inclusionType}|${Math.round(density * 50)}|${shapeKey}`;
    const bobaKey = `${bobaCount}|${shapeKey}`;

    this.config = { ...config, glitterDensity: density, bobaCount };
    this.size = Math.min(radius, height * 0.5);
    this.centerY = centerY;
    this.burst.setGravity(1.4 * this.size);

    const half = height * 0.5;
    const sampler: InteriorSampler =
      sampleInterior ??
      ((out) => {
        // uniform point in the bounds ellipsoid, kept clear of the skin
        do {
          out.set(Math.random() * 2 - 1, Math.random() * 2 - 1, Math.random() * 2 - 1);
        } while (out.lengthSq() > 1);
        out.set(out.x * radius * 0.82, centerY + out.y * half * 0.82, out.z * radius * 0.82);
      });

    if (force || fillerKey !== this.fillerKey) {
      this.fillerKey = fillerKey;
      this.buildFillers(sampler);
    }
    if (force || bobaKey !== this.bobaKey) {
      this.bobaKey = bobaKey;
      this.buildBobas(bobaCount, sampler, radius);
    }
    this.applyColors();
  }

  /**
   * Pops every burst pearl back in with a staggered springy bounce.
   * Returns how many pearls were refilled (0 when none were popped).
   */
  refillBobas(): number {
    let refilled = 0;
    for (const boba of this.bobas) {
      if (boba.state !== 'popped' && boba.state !== 'popping') continue;
      boba.state = 'spawning';
      boba.t = -refilled * 0.055;
      boba.pressure = 0;
      boba.placed = false;
      refilled++;
    }
    if (refilled > 0) {
      this.combo = 0;
      this.bobaMesh.visible = true;
    }
    return refilled;
  }

  getBobaCounts(): BobaCounts {
    let remaining = 0;
    for (const boba of this.bobas) {
      if (boba.state === 'idle' || boba.state === 'spawning') remaining++;
    }
    return { remaining, total: this.bobas.length, popped: this.bobas.length - remaining };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.onBobaPop = undefined;
    this.group.removeFromParent();
    this.clearFillers();
    this.bobaMesh.geometry.dispose();
    this.bobaMaterial.dispose();
    this.bobaMesh.dispose();
    this.burst.dispose();
    this.rings.dispose();
    this.bobas.length = 0;
  }

  /* ------------------------------- building ------------------------------- */

  private clearFillers(): void {
    for (const layer of this.layers) {
      this.group.remove(layer.mesh);
      layer.mesh.geometry.dispose();
      layer.material.dispose();
      layer.mesh.dispose();
    }
    this.layers.length = 0;
  }

  private buildFillers(sampler: InteriorSampler): void {
    this.clearFillers();
    const config = this.config;
    if (!config) return;
    const d = config.glitterDensity;
    const plan: Array<[FillerKind, number]> = [];
    switch (config.inclusionType) {
      case 'glitter':
        plan.push(['glitter', Math.round(420 * d)]);
        break;
      case 'pearls':
        plan.push(['pearls', Math.round(8 + 70 * d)], ['glitter', Math.round(80 * d)]);
        break;
      case 'hearts':
        plan.push(['hearts', Math.round(6 + 46 * d)], ['glitter', Math.round(80 * d)]);
        break;
      case 'boba-pop':
        plan.push(['bubbles', Math.round(10 + 46 * d)], ['glitter', Math.round(110 * d)]);
        break;
    }
    for (const [kind, count] of plan) {
      if (count > 0) this.layers.push(this.createLayer(kind, count, sampler));
    }
  }

  private createLayer(kind: FillerKind, count: number, sampler: InteriorSampler): FillerLayer {
    const S = this.size;
    let geometry: THREE.BufferGeometry;
    let fragmentShader = GLOSSY_FRAG;
    let pearl = 0;
    let sizeMin: number;
    let sizeMax: number;
    let shrink = 0.9;
    switch (kind) {
      case 'glitter':
        geometry = new THREE.PlaneGeometry(2, 2);
        fragmentShader = GLITTER_FRAG;
        sizeMin = 0.016;
        sizeMax = 0.046;
        shrink = 0.93;
        break;
      case 'pearls':
        geometry = new THREE.SphereGeometry(1, 18, 12);
        pearl = 1;
        sizeMin = 0.034;
        sizeMax = 0.074;
        break;
      case 'hearts':
        geometry = buildHeartGeometry();
        pearl = 0.15;
        sizeMin = 0.05;
        sizeMax = 0.088;
        break;
      default:
        geometry = new THREE.SphereGeometry(1, 14, 10);
        pearl = 0.45;
        sizeMin = 0.016;
        sizeMax = 0.042;
        break;
    }

    const material = new THREE.ShaderMaterial({
      uniforms: { uBoost: { value: 1 }, uPearl: { value: pearl }, uTime: { value: 0 } },
      vertexShader: INSTANCED_VERT,
      fragmentShader,
      side: kind === 'glitter' ? THREE.DoubleSide : THREE.FrontSide,
    });

    const rest = new Float32Array(count * 3);
    const axis = new Float32Array(count * 3);
    const baseQuat = new Float32Array(count * 4);
    const params = new Float32Array(count * FILLER_STRIDE);
    const state = new Float32Array(count * 2);
    const p = this.vRest;
    const q = this.qBase;
    const euler = new THREE.Euler();

    for (let i = 0; i < count; i++) {
      sampler(p);
      p.y = this.centerY + (p.y - this.centerY) * shrink;
      p.x *= shrink;
      p.z *= shrink;
      rest.set([p.x, p.y, p.z], i * 3);

      if (kind === 'hearts') {
        // mostly upright and facing the camera, with a playful tilt
        euler.set(rand(-0.35, 0.35), rand(-0.9, 0.9), rand(-0.55, 0.55));
        this.vAxis.set(rand(-0.3, 0.3), 1, rand(-0.3, 0.3)).normalize();
      } else {
        euler.set(rand(0, Math.PI * 2), rand(0, Math.PI * 2), rand(0, Math.PI * 2));
        this.vAxis.set(rand(-1, 1), rand(-1, 1), rand(-1, 1));
        if (this.vAxis.lengthSq() < 1e-4) this.vAxis.set(0, 1, 0);
        this.vAxis.normalize();
      }
      q.setFromEuler(euler);
      baseQuat.set([q.x, q.y, q.z, q.w], i * 4);
      axis.set([this.vAxis.x, this.vAxis.y, this.vAxis.z], i * 3);

      const k = Math.random();
      params[i * FILLER_STRIDE] = S * (sizeMin + (sizeMax - sizeMin) * k * k);
      params[i * FILLER_STRIDE + 1] = rand(9, 20);
      params[i * FILLER_STRIDE + 2] = kind === 'glitter' ? rand(0.25, 1.1) : rand(0.5, 1.3);
      params[i * FILLER_STRIDE + 3] = rand(0, Math.PI * 2);
      params[i * FILLER_STRIDE + 4] = 0;
      state[i * 2] = Math.random();
    }

    geometry.setAttribute('aColor', new THREE.InstancedBufferAttribute(new Float32Array(count * 3), 3));
    geometry.setAttribute('aState', new THREE.InstancedBufferAttribute(state, 2));

    const mesh = new THREE.InstancedMesh(geometry, material, count);
    mesh.name = `Inclusions:${kind}`;
    mesh.frustumCulled = false;
    mesh.renderOrder = this.renderOrder;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.raycast = () => {};
    this.group.add(mesh);

    return {
      kind,
      mesh,
      material,
      count,
      rest,
      cur: new Float32Array(rest),
      target: new Float32Array(rest),
      strain: new Float32Array(count),
      axis,
      baseQuat,
      params,
      placed: false,
    };
  }

  private buildBobas(count: number, sampler: InteriorSampler, radius: number): void {
    this.bobas.length = 0;
    this.combo = 0;
    const S = this.size;
    const baseRadius = Math.max(0.04, Math.min(0.2, S * 0.135));
    const candidate = new THREE.Vector3();

    for (let i = 0; i < count; i++) {
      // best-candidate sampling: well separated, biased toward the camera-facing side
      let bestScore = -Infinity;
      const best = new THREE.Vector3(0, this.centerY, 0);
      for (let attempt = 0; attempt < 28; attempt++) {
        sampler(candidate);
        candidate.x *= 0.74;
        candidate.z *= 0.74;
        candidate.y = this.centerY + (candidate.y - this.centerY) * 0.74;
        let nearest = Infinity;
        for (const other of this.bobas) {
          nearest = Math.min(nearest, candidate.distanceTo(other.rest));
        }
        const score = Math.min(nearest, radius) + 0.3 * candidate.z;
        if (score > bestScore) {
          bestScore = score;
          best.copy(candidate);
        }
      }
      const sizeNorm = Math.random();
      this.bobas.push({
        rest: best,
        pos: best.clone(),
        radius: baseRadius * (0.82 + 0.36 * sizeNorm),
        sizeNorm,
        color: new THREE.Color(),
        state: 'idle',
        t: 0,
        pressure: 0,
        strain: 0,
        phase: rand(0, Math.PI * 2),
        placed: false,
      });
    }
    this.bobaMesh.count = count;
    this.bobaMesh.visible = count > 0;
  }

  private applyColors(): void {
    const config = this.config;
    if (!config) return;
    const primary = new THREE.Color(config.primaryColor);
    const secondary = new THREE.Color(config.secondaryColor);
    const mix = (a: THREE.Color, b: THREE.Color, t: number): THREE.Color => a.clone().lerp(b, t);
    const boost = 1.25 - 0.25 * clamp01(config.translucency ?? 1);

    const palettes: Record<FillerKind, THREE.Color[]> = {
      glitter: [
        WHITE.clone(),
        mix(primary, WHITE, 0.35),
        shiftedColor(secondary, 0, 0.6, 0.72),
        shiftedColor(secondary, 0.09, 0.6, 0.76),
        shiftedColor(secondary, -0.1, 0.6, 0.76),
        new THREE.Color('#ffe9a8'),
      ],
      pearls: [
        new THREE.Color('#fff7ec'),
        mix(WHITE, primary, 0.3),
        mix(WHITE, secondary, 0.22),
        new THREE.Color('#fdeef4'),
      ],
      hearts: [
        shiftedColor(secondary, 0, 0.7, 0.68),
        shiftedColor(secondary, -0.03, 0.75, 0.6),
        shiftedColor(secondary, 0.04, 0.7, 0.76),
        mix(secondary, WHITE, 0.45),
      ],
      bubbles: [mix(WHITE, secondary, 0.25), mix(WHITE, primary, 0.2), WHITE.clone()],
    };

    for (const layer of this.layers) {
      const palette = palettes[layer.kind];
      const colors = layer.mesh.geometry.getAttribute('aColor') as THREE.InstancedBufferAttribute;
      const seeds = layer.mesh.geometry.getAttribute('aState') as THREE.InstancedBufferAttribute;
      for (let i = 0; i < layer.count; i++) {
        // the seed picks the colour, so recolouring never reshuffles the look
        const c = palette[Math.floor(seeds.getX(i) * palette.length) % palette.length];
        colors.setXYZ(i, c.r, c.g, c.b);
      }
      colors.needsUpdate = true;
      layer.material.uniforms.uBoost.value = boost;
    }

    const hueSteps = [0, 0.06, -0.06, 0.12, -0.11, 0.03];
    this.bobas.forEach((boba, i) => {
      boba.color.copy(shiftedColor(secondary, hueSteps[i % hueSteps.length], 0.72, 0.56));
      this.bobaColor.setXYZ(i, boba.color.r, boba.color.g, boba.color.b);
    });
    this.bobaColor.needsUpdate = true;
    this.bobaMaterial.uniforms.uBoost.value = boost;
  }

  /* -------------------------------- update -------------------------------- */

  update(dt: number, ctx: InclusionsUpdateContext = { isInteracting: false }): void {
    if (this.disposed) return;
    const step = Math.min(Math.max(dt, 0), 0.1);
    this.time += step;
    this.frame++;
    this.burst.update(this.time);
    this.rings.update(this.time);
    if (this.time - this.lastPopTime > this.comboWindow) this.combo = 0;

    const sample = ctx.sampleDeformation;
    this.updateFillers(step, sample);
    const events = this.updateBobas(step, ctx, sample);
    // fire after the loop so a callback may safely refill or rebuild
    for (const event of events) this.onBobaPop?.(event);
  }

  /**
   * Pops the live boba nearest to `localPoint` (within `maxDistance`), e.g. for a
   * slap. Returns false when no boba qualified.
   */
  popNearest(localPoint: THREE.Vector3, maxDistance = Infinity): boolean {
    let best: Boba | null = null;
    let bestDistance = maxDistance;
    for (const boba of this.bobas) {
      if (boba.state !== 'idle') continue;
      const d = boba.pos.distanceTo(localPoint);
      if (d <= bestDistance) {
        bestDistance = d;
        best = boba;
      }
    }
    if (!best) return false;
    const event = this.popBoba(best);
    this.onBobaPop?.(event);
    return true;
  }

  private updateFillers(step: number, sample: DeformationSampler | undefined): void {
    const S = this.size;
    const rest = this.vRest;
    const out = this.vOut;
    for (const layer of this.layers) {
      const { count, cur, target, strain, params, axis, baseQuat } = layer;
      // big glitter clouds resample the solver on alternating frames; the laggy
      // follow below hides the difference
      const stride = count > 200 ? 2 : 1;
      for (let i = 0; i < count; i++) {
        const i3 = i * 3;
        const ip = i * FILLER_STRIDE;
        if (!layer.placed || (i + this.frame) % stride === 0) {
          rest.fromArray(layer.rest, i3);
          let s = 0;
          if (sample) s = sample(rest, out);
          else out.copy(rest);
          target[i3] = out.x;
          target[i3 + 1] = out.y;
          target[i3 + 2] = out.z;
          strain[i] = Number.isFinite(s) ? clamp01(s) : 0;
        }

        // slow suspended drift so the interior never looks frozen
        const phase = params[ip + 3];
        const drift = 0.012 * S;
        const tx = target[i3] + Math.sin(this.time * 0.6 + phase) * drift;
        const ty = target[i3 + 1] + Math.sin(this.time * 0.45 + phase * 1.7) * drift;
        const tz = target[i3 + 2] + Math.cos(this.time * 0.5 + phase * 0.6) * drift;

        const follow = layer.placed ? 1 - Math.exp(-params[ip + 1] * step) : 1;
        const dx = (tx - cur[i3]) * follow;
        const dy = (ty - cur[i3 + 1]) * follow;
        const dz = (tz - cur[i3 + 2]) * follow;
        cur[i3] += dx;
        cur[i3 + 1] += dy;
        cur[i3 + 2] += dz;

        // tumble with strain and with how fast the gel carries the piece along
        const travel = Math.sqrt(dx * dx + dy * dy + dz * dz) / S;
        params[ip + 4] += params[ip + 2] * (step * (0.22 + strain[i] * 5) + travel * 9);

        this.vAxis.fromArray(axis, i3);
        this.qSpin.setFromAxisAngle(this.vAxis, params[ip + 4]);
        this.qBase.fromArray(baseQuat, i * 4).premultiply(this.qSpin);
        const scale = params[ip] * (1 + 0.2 * strain[i]);
        out.set(cur[i3], cur[i3 + 1], cur[i3 + 2]);
        this.matrix.compose(out, this.qBase, this.vScale.setScalar(scale));
        this.matrix.toArray(layer.mesh.instanceMatrix.array, i * 16);
      }
      layer.placed = true;
      layer.mesh.instanceMatrix.needsUpdate = true;
      layer.material.uniforms.uTime.value = this.time;
    }
  }

  private updateBobas(
    step: number,
    ctx: InclusionsUpdateContext,
    sample: DeformationSampler | undefined,
  ): BobaPopEvent[] {
    const events: BobaPopEvent[] = [];
    if (this.bobas.length === 0) return events;

    const tool = TOOL_POP[ctx.tool ?? 'knead'];
    const pointer = ctx.isInteracting ? (ctx.localPointerPos ?? null) : null;
    const press = clamp01(ctx.pressure ?? 1);
    const threshold = this.popStrainThreshold;
    const out = this.vOut;
    let anyVisible = false;

    for (let i = 0; i < this.bobas.length; i++) {
      const boba = this.bobas[i];
      const before = boba.t;
      boba.t += step;

      let strain = 0;
      if (sample) strain = sample(boba.rest, out);
      else out.copy(boba.rest);
      boba.strain = Number.isFinite(strain) ? clamp01(strain) : 0;
      if (boba.state !== 'popped' && boba.state !== 'popping') {
        if (boba.placed) boba.pos.lerp(out, 1 - Math.exp(-32 * step));
        else boba.pos.copy(out);
        boba.placed = true;
      }

      if (boba.state === 'spawning' && before < 0 && boba.t >= 0) this.emitSpawnFx(boba);
      if (boba.state === 'spawning' && boba.t >= SPAWN_DURATION) {
        boba.state = 'idle';
        boba.t = 0;
      }
      if (boba.state === 'popping' && boba.t >= POPPING_DURATION) {
        boba.state = 'popped';
        boba.t = 0;
      }

      if (boba.state === 'idle') {
        if (ctx.isInteracting) {
          let gain = (Math.max(0, boba.strain - threshold) / (1 - threshold)) * tool.strain;
          if (pointer) {
            const reach = tool.reach * this.size + boba.radius;
            const near = clamp01(1 - boba.pos.distanceTo(pointer) / reach);
            gain += near * near * tool.proximity * press;
          }
          boba.pressure = gain > 0 ? boba.pressure + gain * step : boba.pressure - step * 1.2;
        } else {
          boba.pressure -= step * 1.8;
        }
        boba.pressure = Math.max(0, boba.pressure);
        if (boba.pressure >= 1 && this.time - this.lastPopTime >= MIN_POP_GAP) {
          events.push(this.popBoba(boba));
        }
      }

      // instance transform + shader state
      let scale = 0;
      let flash = 0;
      let squash = 0;
      if (boba.state === 'spawning' && boba.t >= 0) {
        const x = boba.t / SPAWN_DURATION;
        scale = 1 - Math.exp(-6 * x) * Math.cos(11 * x);
        flash = (1 - x) * 0.85;
      } else if (boba.state === 'idle') {
        const p = Math.min(boba.pressure, 1);
        const tremble = p * p * 0.05 * Math.sin(this.time * 46 + boba.phase);
        scale = 1 + 0.035 * Math.sin(this.time * 2 + boba.phase) + 0.26 * p + tremble;
        squash = boba.strain;
      } else if (boba.state === 'popping') {
        const x = boba.t / POPPING_DURATION;
        scale = 1.3 + 0.5 * x;
        flash = 1;
      }
      if (scale > 0) anyVisible = true;
      const r = boba.radius * scale;
      this.vScale.set(r * (1 + 0.16 * squash), r * (1 - 0.24 * squash), r * (1 + 0.16 * squash));
      this.matrix.compose(boba.pos, this.qIdentity, this.vScale);
      this.matrix.toArray(this.bobaMesh.instanceMatrix.array, i * 16);
      this.bobaState.setXY(i, Math.min(boba.pressure, 1), flash);
    }

    this.bobaMesh.visible = anyVisible;
    this.bobaMesh.instanceMatrix.needsUpdate = true;
    this.bobaState.needsUpdate = true;
    this.bobaMaterial.uniforms.uTime.value = this.time;
    return events;
  }

  private popBoba(boba: Boba): BobaPopEvent {
    boba.state = 'popping';
    boba.t = 0;
    boba.pressure = 0;
    this.combo = this.time - this.lastPopTime <= this.comboWindow ? this.combo + 1 : 1;
    this.lastPopTime = this.time;

    const { remaining, total } = this.getBobaCounts();
    const S = this.size;
    const pale = boba.color.clone().lerp(WHITE, 0.55);
    const juicy = boba.color.clone().lerp(WHITE, 0.15);

    // juice droplets + sparkles; bigger combos splash harder
    const count = 20 + Math.min(this.combo, 8) * 3;
    const power = 1 + Math.min(this.combo, 8) * 0.07;
    for (let i = 0; i < count; i++) {
      const z = Math.random() * 2 - 1;
      const a = Math.random() * Math.PI * 2;
      const xy = Math.sqrt(1 - z * z);
      const speed = rand(0.7, 2.6) * S * power;
      const droplet = Math.random() < 0.6;
      this.burst.emit(
        this.time,
        boba.pos,
        Math.cos(a) * xy * speed,
        Math.sin(a) * xy * speed + 0.5 * S,
        z * speed * 0.7 + 0.45 * S,
        rand(0.4, 0.85),
        boba.radius * (droplet ? rand(0.2, 0.46) : rand(0.34, 0.74)),
        droplet ? Math.random() * 0.59 : rand(0.61, 1),
        Math.random() < 0.3 ? WHITE : droplet ? juicy : pale,
      );
    }
    this.rings.emit(this.time, boba.pos, 0, 0, 0, 0.42, boba.radius * 3.8, 0, pale);
    this.rings.emit(this.time, boba.pos, 0, 0, 0, 0.55, boba.radius * 4.6, 0, pale, 0.05);

    // the shockwave nudges close neighbours toward popping: chain reactions
    for (const other of this.bobas) {
      if (other === boba || other.state !== 'idle') continue;
      const near = clamp01(1 - other.pos.distanceTo(boba.pos) / (boba.radius * 4.5));
      other.pressure = Math.min(0.92, other.pressure + near * 0.4);
    }

    const allCleared = remaining === 0 && total > 0;
    if (allCleared) this.emitClearFx();

    return {
      remaining,
      total,
      combo: this.combo,
      pitchOffset: (0.5 - boba.sizeNorm) * 4,
      position: boba.pos.clone(),
      allCleared,
    };
  }

  private emitSpawnFx(boba: Boba): void {
    const pale = boba.color.clone().lerp(WHITE, 0.6);
    this.rings.emit(this.time, boba.pos, 0, 0, 0, 0.32, boba.radius * 2.2, 0, pale);
    for (let i = 0; i < 5; i++) {
      const a = Math.random() * Math.PI * 2;
      const speed = rand(0.4, 1) * this.size;
      this.burst.emit(
        this.time,
        boba.pos,
        Math.cos(a) * speed,
        Math.sin(a) * speed + 0.3 * this.size,
        0.3 * this.size,
        rand(0.3, 0.5),
        boba.radius * rand(0.3, 0.55),
        rand(0.61, 1),
        pale,
      );
    }
  }

  /** Celebration shower when the last pearl bursts. */
  private emitClearFx(): void {
    const S = this.size;
    const center = this.vRest.set(0, this.centerY, 0);
    this.rings.emit(this.time, center, 0, 0, 0, 0.8, S * 1.5, 0, WHITE, 0.06);
    for (let i = 0; i < 36; i++) {
      const a = (i / 36) * Math.PI * 2 + rand(0, 0.2);
      const speed = rand(1.6, 3) * S;
      this.vOut.set(Math.cos(a) * S * 0.5, this.centerY + Math.sin(a) * S * 0.5, S * 0.4);
      this.burst.emit(
        this.time,
        this.vOut,
        Math.cos(a) * speed,
        Math.sin(a) * speed + 0.6 * S,
        rand(0.2, 0.9) * S,
        rand(0.6, 1),
        S * rand(0.045, 0.085),
        rand(0.61, 1),
        this.bobas[i % this.bobas.length].color.clone().lerp(WHITE, 0.5),
        0.06 + rand(0, 0.12),
      );
    }
  }
}
