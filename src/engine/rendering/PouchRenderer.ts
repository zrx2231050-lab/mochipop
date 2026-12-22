import * as THREE from 'three';
import { TEXTURE_ASSETS, type PouchStyle } from '../../types/squishy';

/**
 * PouchRenderer — glossy transparent OPP cellophane pouch that wraps the squishy.
 *
 * The pouch is a parametric pillow envelope evaluated entirely in the vertex shader
 * (two film halves × front/back sheets + crimped serrated heat-seal strips), so
 * `setBounds` only touches uniforms and may be called every frame.
 *
 * Space convention: everything lives in the local space of `getGroup()`. Parent the
 * group to the same node as the toy so "local" means toy-local.
 */

export interface PouchRendererOptions {
  /** Minimum air gap between the toy bounds and the film. Default 0.22. */
  clearance?: number;
  /** Sticker size relative to the smaller pouch half extent. Default 0.5. */
  stickerScale?: number;
  /** Sticker centre height as a fraction of the pouch half height. Default -0.06. */
  stickerOffsetY?: number;
  /**
   * Superellipsoid exponent assumed for the toy silhouette inside (radius, height).
   * 2 = ellipsoid, 4 = rounded cylinder (default), 8+ = nearly a box/cylinder.
   */
  boxiness?: number;
  /** Texture anisotropy for the sticker decal. Default 8. */
  anisotropy?: number;
}

export interface PouchEnvelope {
  halfWidth: number;
  halfDepth: number;
  halfHeight: number;
  sealTop: number;
  sealBottom: number;
  centerY: number;
}

type PouchState = 'hidden' | 'wrapping' | 'intact' | 'tearing' | 'unwrapping';

const PROF_M = 2.6;
const PROF_E = 0.6;
const WRAP_DURATION = 0.55;
const UNWRAP_DURATION = 0.16;
const TEAR_DURATION = 1.2;
const MAX_RIPPLES = 4;

const SPARKLE_PALETTE = ['#ffffff', '#ffd3e6', '#ffe8a3', '#cfe6ff', '#e3d4ff', '#c8f4e2', '#ffc2d4'];

/* -------------------------------------------------------------------------- */
/*  GLSL                                                                      */
/* -------------------------------------------------------------------------- */

const POUCH_SURFACE_GLSL = /* glsl */ `
uniform float uTime;
uniform float uHalfW;
uniform float uHalfD;
uniform float uHalfH;
uniform float uSealTop;
uniform float uSealBottom;
uniform float uInflate;
uniform float uTear;
uniform float uFloorY;
uniform vec4 uPress;
uniform vec3 uRipplePos[${MAX_RIPPLES}];
uniform vec2 uRippleInfo[${MAX_RIPPLES}];

float pouchProfile(float v) {
  return pow(max(1.0 - pow(abs(v), ${PROF_M.toFixed(2)}), 0.0), ${PROF_E.toFixed(2)});
}

float pouchHalfWidth(float v) {
  return uHalfW * (1.0 + 0.06 * (1.0 - pouchProfile(clamp(v, -1.0, 1.0))));
}

// xn: signed normalized width coordinate, v: -1..1 body, 1..2 seal strips, face: +1 front / -1 back
vec3 pouchPoint(float xn, float v, float face) {
  float vb = clamp(v, -1.0, 1.0);
  float k = max(abs(v) - 1.0, 0.0);
  float prof = pouchProfile(vb);
  float a = uHalfW * (1.0 + 0.06 * (1.0 - prof));
  float b = uHalfD * prof * uInflate + 0.005;
  float xa = min(abs(xn), 1.0);
  float sect = pow(max(1.0 - pow(xa, 2.5), 0.0), 0.4);
  float seal = v > 0.0 ? uSealTop : uSealBottom;
  return vec3(a * xn, vb * uHalfH + sign(v) * k * seal, face * b * sect);
}

// edge: 0 at the outer side seam, 1 at the centre tear line
vec3 deformPouch(vec3 pos, float edge, float side, float face) {
  float bodyMask = smoothstep(0.02, 0.3, abs(pos.z) / max(uHalfD, 0.001));

  // finger dent + travelling crinkle ripples
  vec3 dpr = pos - uPress.xyz;
  float dent = uPress.w * exp(-dot(dpr, dpr) / 0.14);
  float bulge = 0.0;
  for (int i = 0; i < ${MAX_RIPPLES}; i++) {
    float age = uTime - uRippleInfo[i].x;
    float str = uRippleInfo[i].y;
    float live = step(0.0, age) * step(age, 2.5) * str;
    float ring = distance(pos, uRipplePos[i]) - age * 2.4;
    bulge += live * exp(-ring * ring * 14.0) * exp(-age * 3.0) * sin(ring * 22.0);
  }
  pos.z += face * bodyMask * (bulge * 0.024 - dent * 0.07);

  if (uTear > 0.0) {
    // the rip zips down from the hang hole to the bottom seal
    float rip = (1.0 - clamp(pos.y / (uHalfH + uSealTop) * 0.5 + 0.5, 0.0, 1.0)) * 0.14;
    float open = smoothstep(0.0, 0.42, uTear - rip);
    float fly = smoothstep(0.26, 1.0, uTear);
    fly *= fly;

    // each half opens like a clam shell around its outer seam and curls up
    float curl = side * face * (open * 0.55 + fly * 2.1) * edge * edge;
    float px = side * uHalfW;
    float qx = pos.x - px;
    float c = cos(curl);
    float s = sin(curl);
    pos = vec3(px + c * qx + s * pos.z, pos.y, -s * qx + c * pos.z);

    // V-split hinged at the bottom seal
    float ang = -side * (open * 0.34 + fly * 1.0);
    float py = -(uHalfH + uSealBottom);
    vec2 r = vec2(pos.x, pos.y - py);
    c = cos(ang);
    s = sin(ang);
    pos.xy = vec2(c * r.x - s * r.y, s * r.x + c * r.y + py);

    // drift away with a little flutter
    pos.x += side * fly * uHalfW * 1.5;
    pos.y += fly * uHalfH * 0.35 + sin(uTime * 7.0 + side * 1.3) * 0.05 * fly;
    pos.z += face * open * 0.08 + fly * 0.4;
  }

  // optional table plane: whatever hangs below it folds flat toward the viewer
  float over = max(uFloorY + 0.012 - pos.y, 0.0) * (1.0 - smoothstep(0.0, 0.3, uTear));
  pos.y += over;
  pos.z += over * 0.8;
  return pos;
}
`;

const FILM_VERT = /* glsl */ `
attribute vec2 aFS; // x: face (+1 front, -1 back), y: side (+1 right, -1 left)

varying vec3 vViewPos;
varying vec3 vN;
varying vec3 vTu;
varying vec3 vTv;
varying vec3 vRest;
varying vec2 vFilm;
varying float vSeal;

${POUCH_SURFACE_GLSL}

float tearJag(float v) {
  return 0.045 * (abs(fract(v * 2.3 + 0.2) - 0.5) * 2.0 - 0.5) + 0.012 * sin(v * 19.0);
}

vec3 evalFilm(float p, float v, out vec3 rest) {
  float pc = clamp(p, 0.0, 1.0);
  float xn = aFS.y * sin(pc * 1.5707963) + tearJag(v) * pow(1.0 - pc, 3.0);
  rest = pouchPoint(xn, v, aFS.x);
  return deformPouch(rest, 1.0 - pc, aFS.y, aFS.x);
}

void main() {
  float p = position.x;
  float v = position.y;
  float dp = p > 0.5 ? -0.012 : 0.012;
  float dv = v > 0.0 ? -0.012 : 0.012;

  vec3 rest;
  vec3 scratch;
  vec3 P = evalFilm(p, v, rest);
  vec3 Tu = (evalFilm(p + dp, v, scratch) - P) / dp;
  vec3 Tv = (evalFilm(p, v + dv, scratch) - P) / dv;
  vec3 N = cross(Tu, Tv) * (aFS.x * aFS.y) + vec3(0.0, 0.0, 1e-6 * aFS.x);

  vec4 mv = modelViewMatrix * vec4(P, 1.0);
  vViewPos = mv.xyz;
  vN = normalMatrix * normalize(N);
  vTu = mat3(modelViewMatrix) * Tu;
  vTv = mat3(modelViewMatrix) * Tv;
  vRest = rest;
  float arc = aFS.y * clamp(p, 0.0, 1.0) * (uHalfW + 0.55 * uHalfD);
  vFilm = vec2(arc * 1.1 + aFS.x * 7.31, rest.y + aFS.x * 3.17);
  vSeal = sign(v) * max(abs(v) - 1.0, 0.0);
  gl_Position = projectionMatrix * mv;
}
`;

const FILM_FRAG = /* glsl */ `
uniform float uTime;
uniform float uOpacity;
uniform float uCrinkle;
uniform float uCrinklePhase;
uniform float uSealTop;
uniform float uTear;
uniform float uTeeth;
uniform vec4 uPress;
uniform vec3 uRipplePos[${MAX_RIPPLES}];
uniform vec2 uRippleInfo[${MAX_RIPPLES}];

varying vec3 vViewPos;
varying vec3 vN;
varying vec3 vTu;
varying vec3 vTv;
varying vec3 vRest;
varying vec2 vFilm;
varying float vSeal;

vec2 hash2(vec2 p) {
  p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)));
  return fract(sin(p) * 43758.5453);
}

// Crumpled-cellophane facets: xy = per-facet tilt, z = crease line weight
vec3 crinkleFacets(vec2 uv, float t) {
  vec2 g = floor(uv);
  vec2 f = fract(uv);
  float d1 = 8.0;
  float d2 = 8.0;
  vec2 id = vec2(0.0);
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      vec2 o = vec2(float(i), float(j));
      vec2 r = o + hash2(g + o) - f;
      float d = dot(r, r);
      if (d < d1) {
        d2 = d1;
        d1 = d;
        id = g + o;
      } else if (d < d2) {
        d2 = d;
      }
    }
  }
  vec2 h = hash2(id + 17.0);
  float ang = h.x * 6.2831853 + t * (0.6 + h.y);
  float crease = 1.0 - smoothstep(0.0, 0.14, sqrt(d2) - sqrt(d1));
  return vec3(vec2(cos(ang), sin(ang)) * (0.35 + 0.65 * h.y), crease);
}

float softbox(vec3 r, vec3 l, float a, float b) {
  return smoothstep(a, b, dot(r, l));
}

void main() {
  vec3 V = normalize(-vViewPos);
  vec3 N = normalize(vN);
  if (dot(N, V) < 0.0) N = -N;
  vec3 Tu = vTu / max(length(vTu), 1e-5);
  vec3 Tv = vTv / max(length(vTv), 1e-5);

  // local crinkle energy from kneading
  float energy = uCrinkle;
  for (int i = 0; i < ${MAX_RIPPLES}; i++) {
    float age = uTime - uRippleInfo[i].x;
    float str = uRippleInfo[i].y * step(0.0, age) * step(age, 2.5);
    float d = distance(vRest, uRipplePos[i]);
    float ring = d - age * 2.4;
    energy += str * (exp(-d * d * 1.6) * exp(-age * 1.8) + 0.8 * exp(-ring * ring * 10.0) * exp(-age * 2.5));
  }
  vec3 dpr = vRest - uPress.xyz;
  energy += uPress.w * exp(-dot(dpr, dpr) * 3.0);
  energy = clamp(energy, 0.0, 1.6);

  float sealK = abs(vSeal);
  float sealAmt = smoothstep(0.0, 0.08, sealK);

  vec3 f1 = crinkleFacets(vFilm * 2.6, uCrinklePhase);
  vec3 f2 = crinkleFacets(vFilm * 6.3 + 9.1, uCrinklePhase * 1.7 + 3.0);
  vec2 tilt = f1.xy * 0.65 + f2.xy * 0.35;
  float crease = max(f1.z, f2.z * 0.6) * (1.0 - sealAmt);
  float strength = (0.1 + 0.42 * energy) * (1.0 - sealAmt);
  N = normalize(N + (Tu * tilt.x + Tv * tilt.y) * strength);

  // crimped heat-seal ribs
  float rib = sin(vFilm.y * 95.0);
  N = normalize(N + Tv * rib * 0.45 * sealAmt);

  // serrated zig-zag edge + euro hang hole
  float tooth = abs(fract(vRest.x * uTeeth) - 0.5) * 2.0;
  float edge = 0.74 + 0.26 * tooth;
  float fw = fwidth(sealK) + 1e-4;
  float cut = 1.0 - smoothstep(edge - fw, edge + fw, sealK);
  vec2 hc = vec2(vRest.x, (vSeal - 0.42) * uSealTop);
  float hr = 0.22 * uSealTop;
  float hd = length(hc);
  float hfw = fwidth(hd) + 1e-4;
  float hole = vSeal > 0.0 ? smoothstep(hr - hfw, hr + hfw, hd) : 1.0;
  float holeRim = vSeal > 0.0 ? (1.0 - smoothstep(0.0, 0.035, abs(hd - hr * 1.18))) : 0.0;
  float vis = uOpacity * cut * hole * (1.0 - smoothstep(0.6, 1.0, uTear));
  if (vis < 0.004) discard;

  float ndv = clamp(dot(N, V), 0.0, 1.0);
  float fres = pow(1.0 - ndv, 3.5);
  vec3 R = reflect(-V, N);
  vec3 keyL = normalize(vec3(-0.45, 0.72, 0.53));
  float key = softbox(R, keyL, 0.8, 0.9);
  float fill = softbox(R, normalize(vec3(0.72, 0.22, 0.66)), 0.9, 0.96) * 0.5;
  float rimL = softbox(R, normalize(vec3(0.1, -0.55, 0.83)), 0.9, 0.97) * 0.3;
  float glint = pow(max(dot(R, keyL), 0.0), 220.0) * 2.0 * (0.4 + energy);
  float spec = (key + fill + rimL) * (0.5 + 0.5 * fres + 0.3 * energy) + glint;
  float band = sin((vFilm.x * 0.9 + vFilm.y * 0.45) * 2.4 + ndv * 2.5);
  float streak = smoothstep(0.55, 0.95, band) * (1.0 - sealAmt) * (0.1 + 0.1 * fres);
  spec += streak;

  // while tearing, a bright sheen sweeps over the two halves so they gleam as they fly
  float tearing = sin(clamp(uTear, 0.0, 1.0) * 3.14159);
  float sweepPos = vRest.y / max(uSealTop * 3.0, 0.3) - (uTear * 5.0 - 2.0);
  float sweep = exp(-sweepPos * sweepPos * 1.5);
  spec += tearing * (0.1 + 0.55 * sweep) * (1.0 - sealAmt * 0.5);

  vec3 iri = 0.5 + 0.5 * cos(6.2831853 * (ndv * 1.2 + crease * 0.2 + vec3(0.0, 0.33, 0.67)));
  vec3 tint = mix(vec3(0.8, 0.87, 1.0), iri, 0.22 + 0.2 * min(energy, 1.0));
  float body = 0.045 + fres * 0.4 + crease * (0.05 + 0.16 * energy) + sealAmt * 0.26 + holeRim * 0.3;
  vec3 bodyCol = mix(tint, vec3(1.0), sealAmt * 0.7);

  vec3 col = bodyCol * body + vec3(1.0, 0.99, 0.97) * spec + iri * spec * 0.12;
  float alpha = clamp(body + spec * 0.9, 0.0, 1.0);

  // encode the straight (un-premultiplied) colour, then premultiply again
  gl_FragColor = vec4(min(col / max(alpha, 1e-3), vec3(4.0)), 1.0);
  #include <colorspace_fragment>
  gl_FragColor = vec4(gl_FragColor.rgb * alpha * vis, alpha * vis);
}
`;

const STICKER_VERT = /* glsl */ `
attribute float aSide;

uniform vec4 uStickerRect; // cx, cy, half size, unused

varying vec2 vUv;
varying vec3 vViewPos;
varying vec3 vN;

${POUCH_SURFACE_GLSL}

vec3 evalSticker(vec2 st) {
  vec2 o = st * uStickerRect.z;
  float v = clamp((uStickerRect.y + o.y) / uHalfH, -0.98, 0.98);
  float xn = aSide * clamp(aSide * (uStickerRect.x + o.x) / pouchHalfWidth(v), 0.0, 0.97);
  vec3 rest = pouchPoint(xn, v, 1.0);
  float edge = 1.0 - asin(abs(xn)) / 1.5707963;
  return deformPouch(rest, edge, aSide, 1.0);
}

void main() {
  vec2 st = position.xy;
  vec3 P = evalSticker(st);
  float ds = aSide * (st.x * aSide > 0.5 ? -0.02 : 0.02);
  vec3 Ts = (evalSticker(st + vec2(ds, 0.0)) - P) / ds;
  vec3 Tt = (evalSticker(st + vec2(0.0, 0.02)) - P) / 0.02;
  vec3 N = normalize(cross(Ts, Tt) + vec3(0.0, 0.0, 1e-6));
  P += N * 0.012;

  vec4 mv = modelViewMatrix * vec4(P, 1.0);
  vUv = uv;
  vViewPos = mv.xyz;
  vN = normalMatrix * N;
  gl_Position = projectionMatrix * mv;
}
`;

const STICKER_FRAG = /* glsl */ `
uniform sampler2D uMap;
uniform float uOpacity;
uniform float uTear;

varying vec2 vUv;
varying vec3 vViewPos;
varying vec3 vN;

void main() {
  vec4 tex = texture2D(uMap, vUv);
  float a = tex.a * uOpacity * (1.0 - smoothstep(0.6, 1.0, uTear));
  if (a < 0.01) discard;

  vec3 V = normalize(-vViewPos);
  vec3 N = normalize(vN);
  float back = dot(N, V) < 0.0 ? 1.0 : 0.0;
  if (back > 0.5) N = -N;

  float ndv = clamp(dot(N, V), 0.0, 1.0);
  vec3 R = reflect(-V, N);
  float gloss = smoothstep(0.82, 0.92, dot(R, normalize(vec3(-0.45, 0.72, 0.53)))) * 0.32;
  gloss += pow(1.0 - ndv, 3.0) * 0.18;

  vec3 col = tex.rgb * mix(1.0, 0.72, back) * (0.9 + 0.1 * ndv) + vec3(gloss);
  gl_FragColor = vec4(col, 1.0);
  #include <colorspace_fragment>
  gl_FragColor = vec4(gl_FragColor.rgb * a, a);
}
`;

const SPARKLE_VERT = /* glsl */ `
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

void main() {
  float age = uTime - aTiming.x;
  float t = age / max(aTiming.y, 0.001);
  vUv = position.xy;
  vColor = aColor;
  vFade = 0.0;
  if (age < 0.0 || t >= 1.0) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float k = (1.0 - exp(-uDrag * age)) / uDrag;
  vec3 c = aOrigin + aVelocity * k + vec3(0.0, -0.5 * uGravity * age * age, 0.0);
  float tw = 0.62 + 0.38 * sin(age * (14.0 + aTiming.w * 22.0) + aTiming.w * 40.0);
  vFade = smoothstep(0.0, 0.08, t) * (1.0 - t * t);
  vec4 mv = modelViewMatrix * vec4(c, 1.0);
  mv.xy += position.xy * aTiming.z * tw * (0.45 + 0.55 * vFade);
  gl_Position = projectionMatrix * mv;
}
`;

const SPARKLE_FRAG = /* glsl */ `
varying vec2 vUv;
varying vec3 vColor;
varying float vFade;

void main() {
  float d = length(vUv);
  float glow = exp(-d * d * 7.0);
  float ray = pow(max(0.0, 1.0 - abs(vUv.x * vUv.y) * 38.0), 6.0) * smoothstep(1.0, 0.15, d);
  float a = clamp(glow * 0.75 + ray, 0.0, 1.0) * vFade;
  if (a < 0.004) discard;
  vec3 col = mix(vColor, vec3(1.0), clamp(glow * glow * 0.9 + ray * 0.5, 0.0, 1.0));
  gl_FragColor = vec4(col, 1.0);
  #include <colorspace_fragment>
  gl_FragColor = vec4(gl_FragColor.rgb * a, a * 0.9);
}
`;

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                   */
/* -------------------------------------------------------------------------- */

const clamp01 = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);
const smooth01 = (x: number): number => {
  const t = clamp01(x);
  return t * t * (3 - 2 * t);
};
const pouchProfile = (v: number): number =>
  Math.pow(Math.max(1 - Math.pow(Math.abs(v), PROF_M), 0), PROF_E);

/** Ring-buffer pool of camera-facing four-point sparkles, simulated on the GPU. */
class SparklePool {
  readonly mesh: THREE.Mesh;
  private readonly geometry: THREE.InstancedBufferGeometry;
  private readonly material: THREE.ShaderMaterial;
  private readonly origin: THREE.InstancedBufferAttribute;
  private readonly velocity: THREE.InstancedBufferAttribute;
  private readonly timing: THREE.InstancedBufferAttribute;
  private readonly color: THREE.InstancedBufferAttribute;
  private cursor = 0;
  private aliveUntil = 0;

  constructor(private readonly capacity: number, gravity: number, drag: number) {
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
      vertexShader: SPARKLE_VERT,
      fragmentShader: SPARKLE_FRAG,
      transparent: true,
      premultipliedAlpha: true,
      depthWrite: false,
      toneMapped: false,
    });

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
  }

  emit(
    time: number,
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    life: number,
    size: number,
    color: THREE.Color,
    delay = 0,
  ): void {
    const i = this.cursor;
    this.cursor = (this.cursor + 1) % this.capacity;
    this.origin.setXYZ(i, x, y, z);
    this.velocity.setXYZ(i, vx, vy, vz);
    this.timing.setXYZW(i, time + delay, life, size, Math.random());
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

/** Builds the (p, v) parameter grid for the two film halves of one sheet. */
function buildFilmGeometry(face: 1 | -1): THREE.BufferGeometry {
  const P_SEG = 36;
  const BODY_SEG = 56;
  const SEAL_SEG = 5;

  const vs: number[] = [];
  for (let i = 0; i < SEAL_SEG; i++) vs.push(-2 + i / SEAL_SEG);
  for (let i = 0; i <= BODY_SEG; i++) vs.push(Math.sin((i / BODY_SEG - 0.5) * Math.PI));
  for (let i = 1; i <= SEAL_SEG; i++) vs.push(1 + i / SEAL_SEG);

  const positions: number[] = [];
  const faceSide: number[] = [];
  const indices: number[] = [];
  const cols = P_SEG + 1;

  for (const side of [1, -1]) {
    const base = positions.length / 3;
    for (let j = 0; j < vs.length; j++) {
      for (let i = 0; i <= P_SEG; i++) {
        positions.push(i / P_SEG, vs[j], 0);
        faceSide.push(face, side);
      }
    }
    for (let j = 0; j < vs.length - 1; j++) {
      for (let i = 0; i < P_SEG; i++) {
        const a = base + j * cols + i;
        const b = a + 1;
        const c = a + cols;
        const d = c + 1;
        indices.push(a, b, d, a, d, c);
      }
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('aFS', new THREE.Float32BufferAttribute(faceSide, 2));
  geometry.setIndex(indices);
  return geometry;
}

/** Sticker quad split down the tear line so each half travels with its film half. */
function buildStickerGeometry(): THREE.BufferGeometry {
  const X_SEG = 12;
  const Y_SEG = 20;
  const positions: number[] = [];
  const uvs: number[] = [];
  const sides: number[] = [];
  const indices: number[] = [];
  const cols = X_SEG + 1;

  for (const side of [1, -1]) {
    const base = positions.length / 3;
    for (let j = 0; j <= Y_SEG; j++) {
      for (let i = 0; i <= X_SEG; i++) {
        const x = (side * i) / X_SEG;
        const y = (j / Y_SEG) * 2 - 1;
        positions.push(x, y, 0);
        uvs.push(x * 0.5 + 0.5, y * 0.5 + 0.5);
        sides.push(side);
      }
    }
    for (let j = 0; j < Y_SEG; j++) {
      for (let i = 0; i < X_SEG; i++) {
        const a = base + j * cols + i;
        const b = a + 1;
        const c = a + cols;
        const d = c + 1;
        indices.push(a, b, d, a, d, c);
      }
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setAttribute('aSide', new THREE.Float32BufferAttribute(sides, 1));
  geometry.setIndex(indices);
  return geometry;
}

/* -------------------------------------------------------------------------- */
/*  PouchRenderer                                                             */
/* -------------------------------------------------------------------------- */

export class PouchRenderer {
  private readonly group = new THREE.Group();
  private readonly root = new THREE.Group();
  private readonly backFilm: THREE.Mesh;
  private readonly frontFilm: THREE.Mesh;
  private readonly sticker: THREE.Mesh;
  private readonly filmMaterial: THREE.ShaderMaterial;
  private readonly stickerMaterial: THREE.ShaderMaterial;
  private readonly sparkles = new SparklePool(160, 1.1, 2.4);
  private readonly loader = new THREE.TextureLoader();
  private readonly textures = new Map<PouchStyle, THREE.Texture>();
  private readonly sparkleColors = SPARKLE_PALETTE.map((hex) => new THREE.Color(hex));

  private readonly shared = {
    uTime: { value: 0 },
    uHalfW: { value: 1.5 },
    uHalfD: { value: 1.3 },
    uHalfH: { value: 1.5 },
    uSealTop: { value: 0.36 },
    uSealBottom: { value: 0.2 },
    uInflate: { value: 1 },
    uTear: { value: 0 },
    uFloorY: { value: -1e6 },
    uPress: { value: new THREE.Vector4(0, 0, 0, 0) },
    uRipplePos: { value: Array.from({ length: MAX_RIPPLES }, () => new THREE.Vector3()) },
    uRippleInfo: { value: Array.from({ length: MAX_RIPPLES }, () => new THREE.Vector2(-100, 0)) },
  };

  private readonly clearance: number;
  private readonly anisotropy: number;
  private readonly stickerScale: number;
  private readonly stickerOffsetY: number;
  private boxiness: number;

  private style: PouchStyle = 'none';
  private state: PouchState = 'hidden';
  private stateTime = 0;
  private time = 0;
  private disposed = false;

  private boundsRadius = 1;
  private boundsHeight = 2;
  private centerY = 0;
  private floorY: number | null | 'auto' = 'auto';

  private crinkle = 0;
  private crinklePhase = 0;
  private press = 0;
  private rippleCursor = 0;
  private lastRippleTime = -10;
  private readonly lastRipplePos = new THREE.Vector3(1e3, 1e3, 1e3);
  private readonly scratch = new THREE.Vector3();
  private tearCallback: (() => void) | undefined;

  constructor(options: PouchRendererOptions = {}) {
    this.clearance = options.clearance ?? 0.22;
    this.boxiness = Math.max(2, options.boxiness ?? 4);
    this.anisotropy = options.anisotropy ?? 8;
    this.stickerScale = options.stickerScale ?? 0.5;
    this.stickerOffsetY = options.stickerOffsetY ?? -0.06;

    this.filmMaterial = new THREE.ShaderMaterial({
      uniforms: {
        ...this.shared,
        uOpacity: { value: 0 },
        uCrinkle: { value: 0 },
        uCrinklePhase: { value: 0 },
        uTeeth: { value: 9 },
      },
      vertexShader: FILM_VERT,
      fragmentShader: FILM_FRAG,
      transparent: true,
      premultipliedAlpha: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    });

    this.stickerMaterial = new THREE.ShaderMaterial({
      uniforms: {
        ...this.shared,
        uStickerRect: { value: new THREE.Vector4(0, 0, 0.8, 0) },
        uMap: { value: null as THREE.Texture | null },
        uOpacity: { value: 0 },
      },
      vertexShader: STICKER_VERT,
      fragmentShader: STICKER_FRAG,
      transparent: true,
      premultipliedAlpha: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    });

    this.backFilm = new THREE.Mesh(buildFilmGeometry(-1), this.filmMaterial);
    this.frontFilm = new THREE.Mesh(buildFilmGeometry(1), this.filmMaterial);
    this.sticker = new THREE.Mesh(buildStickerGeometry(), this.stickerMaterial);
    this.backFilm.visible = false;
    this.frontFilm.visible = false;
    this.sticker.visible = false;

    const layers: Array<[THREE.Mesh, number]> = [
      [this.backFilm, 20],
      [this.frontFilm, 22],
      [this.sticker, 23],
      [this.sparkles.mesh, 24],
    ];
    for (const [mesh, order] of layers) {
      mesh.frustumCulled = false;
      mesh.renderOrder = order;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      mesh.raycast = () => {};
      this.root.add(mesh);
    }

    this.group.name = 'PouchRenderer';
    this.group.add(this.root);
    this.group.visible = false;
    this.applyEnvelope();
  }

  /* ------------------------------ public API ------------------------------ */

  getGroup(): THREE.Group {
    return this.group;
  }

  /**
   * Toy bounds in the local space of the group: `radius` is the largest horizontal
   * extent from the vertical axis of the toy, `height` the full height, `centerY` the
   * vertical centre. Cheap enough to call every frame with the live deformed bounds.
   */
  setBounds(radius: number, height: number, centerY = 0): void {
    const r = Math.max(0.05, radius);
    const h = Math.max(0.05, height);
    this.centerY = centerY;
    this.root.position.y = centerY;
    this.syncFloor();
    if (Math.abs(r - this.boundsRadius) < 1e-4 && Math.abs(h - this.boundsHeight) < 1e-4) return;
    this.boundsRadius = r;
    this.boundsHeight = h;
    this.applyEnvelope();
  }

  /**
   * How boxy the toy silhouette is (2 = ellipsoid, 4 = rounded, 10+ = slab/cylinder).
   * Boxier toys get a deeper pillow so their top and bottom rims keep full clearance.
   */
  setBoxiness(boxiness: number): void {
    const n = Math.max(2, boxiness);
    if (n === this.boxiness) return;
    this.boxiness = n;
    this.applyEnvelope();
  }

  /**
   * Table plane in group-local y. Film that would hang below it folds flat instead of
   * clipping through the table. 'auto' (default) uses the bottom of the toy bounds;
   * `null` disables folding for a toy held in mid-air.
   */
  setFloorY(y: number | null | 'auto'): void {
    this.floorY = y;
    this.syncFloor();
  }

  /**
   * 'lucky-opp' / 'paw-opp' shrink-wrap the toy with a crisp pop-in; 'none' removes
   * the pouch. Re-applying the style of an intact pouch is a no-op.
   */
  setStyle(style: PouchStyle): void {
    if (this.disposed) return;
    if (style === 'none') {
      this.style = 'none';
      if (this.state === 'intact' || this.state === 'wrapping') this.enter('unwrapping');
      return;
    }
    if (style === this.style && this.isIntact()) return;

    if (this.state === 'tearing') this.finishTear();
    this.style = style;
    this.bindSticker(style);
    this.shared.uTear.value = 0;
    this.enter('wrapping');
    this.group.visible = true;
    this.backFilm.visible = true;
    this.frontFilm.visible = true;
    this.crinkle = 1;
    this.press = 0;

    const env = this.getEnvelope();
    this.spawnRipple(this.scratch.set(0, 0, env.halfDepth), 1);
    for (let i = 0; i < 26; i++) {
      const a = (i / 26) * Math.PI * 2 + Math.random() * 0.2;
      const cx = Math.cos(a);
      const sy = Math.sin(a);
      const speed = 1.3 + Math.random() * 1.2;
      this.sparkles.emit(
        this.time,
        cx * env.halfWidth * 0.95,
        sy * env.halfHeight * 0.95,
        env.halfDepth * 0.25,
        cx * speed,
        sy * speed + 0.3,
        0.5 + Math.random() * 0.7,
        0.45 + Math.random() * 0.35,
        0.05 + Math.random() * 0.06,
        this.pickSparkleColor(),
        0.05 + Math.random() * 0.08,
      );
    }
  }

  getStyle(): PouchStyle {
    return this.style;
  }

  /** True while a pouch is wrapped around the toy (including the pop-in). */
  isIntact(): boolean {
    return this.state === 'intact' || this.state === 'wrapping';
  }

  isTearing(): boolean {
    return this.state === 'tearing';
  }

  /** Current crinkle energy 0..1, handy for driving the `pouch-crinkle` ASMR event. */
  getCrinkleEnergy(): number {
    return this.crinkle;
  }

  getEnvelope(): PouchEnvelope {
    return {
      halfWidth: this.shared.uHalfW.value,
      halfDepth: this.shared.uHalfD.value,
      halfHeight: this.shared.uHalfH.value,
      sealTop: this.shared.uSealTop.value,
      sealBottom: this.shared.uSealBottom.value,
      centerY: this.centerY,
    };
  }

  /**
   * Feed kneading/poking contact. `localPoint` is in the local space of the group (a
   * toy surface point is fine, it gets projected onto the film). `intensity` is 0..1.
   * Returns the resulting crinkle energy 0..1.
   */
  applyInteraction(localPoint: THREE.Vector3, intensity: number): number {
    if (!this.isIntact() || !(intensity > 0)) return this.crinkle;
    const amount = clamp01(intensity);
    const point = this.projectToFilm(localPoint, this.scratch);

    const pressUniform = this.shared.uPress.value;
    if (this.press < 0.05) {
      pressUniform.set(point.x, point.y, point.z, pressUniform.w);
    } else {
      pressUniform.x += (point.x - pressUniform.x) * 0.5;
      pressUniform.y += (point.y - pressUniform.y) * 0.5;
      pressUniform.z += (point.z - pressUniform.z) * 0.5;
    }
    this.press = Math.max(this.press, amount);
    this.crinkle = Math.min(1, this.crinkle + 0.1 + amount * 0.3);

    const sinceRipple = this.time - this.lastRippleTime;
    const moved = point.distanceTo(this.lastRipplePos);
    if (sinceRipple > 0.4 || (sinceRipple > 0.09 && moved > 0.22)) {
      this.spawnRipple(point, 0.45 + amount * 0.55);
    }
    return this.crinkle;
  }

  /**
   * Splits the pouch down the middle into two film halves that curl and drift away.
   * Returns false (and does nothing) when there is no intact pouch. `onComplete`
   * fires once the halves are gone; `isIntact()` turns false immediately.
   */
  tearOpen(onComplete?: () => void): boolean {
    if (this.disposed || !this.isIntact()) return false;
    this.tearCallback = onComplete;
    this.enter('tearing');
    this.crinkle = 1;
    this.press = 0;
    this.root.scale.setScalar(1);

    const env = this.getEnvelope();
    const SEAM_SPARKLES = 64;
    for (let i = 0; i < SEAM_SPARKLES; i++) {
      // the rip travels from the hang hole down to the bottom seal
      const v = 1.15 - (i / (SEAM_SPARKLES - 1)) * 2.2 + (Math.random() - 0.5) * 0.06;
      const vb = Math.max(-1, Math.min(1, v));
      const y = vb * env.halfHeight + Math.max(v - 1, 0) * env.sealTop;
      const z = env.halfDepth * pouchProfile(vb) + 0.02;
      const side = Math.random() < 0.5 ? -1 : 1;
      this.sparkles.emit(
        this.time,
        (Math.random() - 0.5) * 0.08,
        y,
        z,
        side * (0.5 + Math.random() * 1.9),
        0.4 + Math.random() * 1.6,
        0.6 + Math.random() * 1.5,
        0.55 + Math.random() * 0.55,
        0.05 + Math.random() * 0.085,
        this.pickSparkleColor(),
        ((1.15 - v) / 2.2) * 0.2,
      );
    }
    // a second shower shed by the halves as they flutter off
    for (let i = 0; i < 44; i++) {
      const side = i % 2 === 0 ? -1 : 1;
      this.sparkles.emit(
        this.time,
        side * env.halfWidth * (0.5 + Math.random() * 0.7),
        (Math.random() * 2 - 1) * env.halfHeight * 0.9,
        env.halfDepth * (0.3 + Math.random() * 0.7),
        side * (0.6 + Math.random() * 1.2),
        0.2 + Math.random() * 1.1,
        0.2 + Math.random() * 0.9,
        0.6 + Math.random() * 0.5,
        0.04 + Math.random() * 0.07,
        this.pickSparkleColor(),
        0.3 + Math.random() * 0.4,
      );
    }
    return true;
  }

  update(dt: number): void {
    if (this.disposed) return;
    const step = Math.min(Math.max(dt, 0), 0.1);
    this.time += step;
    this.stateTime += step;
    this.sparkles.update(this.time);

    if (this.state === 'hidden') {
      if (this.group.visible && !this.sparkles.mesh.visible) this.group.visible = false;
      return;
    }

    this.crinkle *= Math.exp(-step * 2.4);
    this.press *= Math.exp(-step * 7);
    this.crinklePhase += step * (0.3 + this.crinkle * 9);

    const film = this.filmMaterial.uniforms;
    const shared = this.shared;
    const t = this.stateTime;
    let scale = 1;
    let opacity = 1;
    let inflate = 1 + 0.012 * (1 + Math.sin(this.time * 1.3)) + 0.05 * this.press;

    switch (this.state) {
      case 'wrapping': {
        // shrink-wrap snap: drops in oversized, overshoots a touch, settles
        scale = Math.max(0.965, 1 + 0.32 * Math.exp(-8 * t) * Math.cos(15 * t));
        inflate += 0.25 * Math.exp(-6 * t) * Math.cos(13 * t);
        opacity = smooth01(t / 0.12);
        if (t >= WRAP_DURATION) this.enter('intact');
        break;
      }
      case 'unwrapping': {
        const k = clamp01(t / UNWRAP_DURATION);
        scale = 1 + 0.1 * k;
        opacity = 1 - smooth01(k);
        if (k >= 1) this.hide();
        break;
      }
      case 'tearing': {
        const k = clamp01(t / TEAR_DURATION);
        shared.uTear.value = k;
        this.crinkle = Math.max(this.crinkle, 0.85 * (1 - k));
        inflate = 1 + 0.1 * smooth01(k / 0.12);
        if (k >= 1) this.finishTear();
        break;
      }
      default:
        break;
    }

    shared.uTime.value = this.time;
    shared.uPress.value.w = this.press;
    shared.uInflate.value = inflate;
    film.uCrinkle.value = this.crinkle;
    film.uCrinklePhase.value = this.crinklePhase;
    film.uOpacity.value = opacity;
    this.stickerMaterial.uniforms.uOpacity.value = opacity;
    this.root.scale.setScalar(scale);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.tearCallback = undefined;
    this.group.removeFromParent();
    this.backFilm.geometry.dispose();
    this.frontFilm.geometry.dispose();
    this.sticker.geometry.dispose();
    this.filmMaterial.dispose();
    this.stickerMaterial.dispose();
    this.sparkles.dispose();
    for (const texture of this.textures.values()) texture.dispose();
    this.textures.clear();
  }

  /* ------------------------------- internals ------------------------------ */

  private enter(state: PouchState): void {
    this.state = state;
    this.stateTime = 0;
  }

  private hide(): void {
    this.enter('hidden');
    this.backFilm.visible = false;
    this.frontFilm.visible = false;
    this.sticker.visible = false;
    this.shared.uTear.value = 0;
    this.crinkle = 0;
    this.press = 0;
    for (const info of this.shared.uRippleInfo.value) info.set(-100, 0);
  }

  private finishTear(): void {
    this.style = 'none';
    this.hide();
    const callback = this.tearCallback;
    this.tearCallback = undefined;
    callback?.();
  }

  private pickSparkleColor(): THREE.Color {
    return this.sparkleColors[Math.floor(Math.random() * this.sparkleColors.length)];
  }

  private spawnRipple(point: THREE.Vector3, strength: number): void {
    const i = this.rippleCursor;
    this.rippleCursor = (this.rippleCursor + 1) % MAX_RIPPLES;
    this.shared.uRipplePos.value[i].copy(point);
    this.shared.uRippleInfo.value[i].set(this.time, strength);
    this.lastRippleTime = this.time;
    this.lastRipplePos.copy(point);
  }

  /** Projects a group-local point onto the rest pose of the nearest film sheet. */
  private projectToFilm(localPoint: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const halfW = this.shared.uHalfW.value;
    const halfD = this.shared.uHalfD.value;
    const halfH = this.shared.uHalfH.value;
    const v = Math.max(-1, Math.min(1, (localPoint.y - this.centerY) / halfH));
    const prof = pouchProfile(v);
    const a = halfW * (1 + 0.06 * (1 - prof));
    const xn = Math.max(-0.97, Math.min(0.97, localPoint.x / a));
    const sect = Math.pow(Math.max(1 - Math.pow(Math.abs(xn), 2.5), 0), 0.4);
    const face = localPoint.z >= 0 ? 1 : -1;
    return out.set(a * xn, v * halfH, face * (halfD * prof * sect + 0.005));
  }

  /**
   * Sizes the pillow so a superellipsoid toy of (radius, height) keeps at least
   * `clearance` of air everywhere, including during the tightest pop-in frame.
   */
  private applyEnvelope(): void {
    const c = this.clearance;
    const R = this.boundsRadius;
    const H = this.boundsHeight * 0.5;
    const n = this.boxiness;
    const maxDepth = (R + c) * 1.45;

    let halfH = (H + c) * 1.22 + 0.08;
    let halfD = R + c;
    for (let attempt = 0; attempt < 10; attempt++) {
      halfD = R + c;
      for (let i = 0; i <= 40; i++) {
        const y = (i / 40) * H;
        const rho = R * Math.pow(Math.max(1 - Math.pow(y / H, n), 0), 1 / n);
        const prof = pouchProfile(y / halfH);
        halfD = Math.max(halfD, (rho + c) / Math.max(prof, 1e-3));
      }
      if (halfD <= maxDepth) break;
      halfH *= 1.07;
    }

    const halfW = R + c + 0.1;
    const shared = this.shared;
    shared.uHalfW.value = halfW;
    shared.uHalfD.value = halfD;
    shared.uHalfH.value = halfH;
    shared.uSealTop.value = Math.min(0.24 + 0.1 * halfH, 0.52);
    shared.uSealBottom.value = Math.min(0.13 + 0.05 * halfH, 0.3);
    this.filmMaterial.uniforms.uTeeth.value = Math.max(4, Math.round(halfW * 2 * 6.5)) / (halfW * 2);

    const rect = this.stickerMaterial.uniforms.uStickerRect.value as THREE.Vector4;
    rect.set(0, this.stickerOffsetY * halfH, this.stickerScale * Math.min(halfW, halfH), 0);
    this.syncFloor();
  }

  private syncFloor(): void {
    this.shared.uFloorY.value =
      this.floorY === null
        ? -1e6
        : this.floorY === 'auto'
          ? -this.boundsHeight * 0.5
          : this.floorY - this.centerY;
  }

  private bindSticker(style: PouchStyle): void {
    const url =
      style === 'lucky-opp'
        ? TEXTURE_ASSETS.pouchStickerLucky
        : style === 'paw-opp'
          ? TEXTURE_ASSETS.pouchStickerPaw
          : null;
    this.sticker.visible = false;
    if (!url) return;

    const show = (texture: THREE.Texture): void => {
      if (this.disposed || this.style !== style || this.state === 'hidden') return;
      this.stickerMaterial.uniforms.uMap.value = texture;
      this.sticker.visible = true;
    };

    const cached = this.textures.get(style);
    if (cached) {
      if (cached.image) show(cached);
      return;
    }
    const texture = this.loader.load(
      url,
      (loaded) => {
        if (this.disposed) {
          loaded.dispose();
          return;
        }
        show(loaded);
      },
      undefined,
      () => {
        // sticker is decorative: the pouch still works without it
        this.textures.delete(style);
      },
    );
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = this.anisotropy;
    texture.wrapS = THREE.ClampToEdgeWrapping;
    texture.wrapT = THREE.ClampToEdgeWrapping;
    this.textures.set(style, texture);
  }
}
