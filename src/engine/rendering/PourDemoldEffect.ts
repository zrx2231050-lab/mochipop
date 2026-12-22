import * as THREE from 'three';

/**
 * PourDemoldEffect — the 灌胶脱模 (pour & peel-off demold) sequence plus the ambient
 * Healing Fever bokeh emitter.
 *
 * Timeline of `play()` (1.6 s total):
 *   0.00 – 0.65  pour   frosted silicone mold pops in, glossy liquid swirls up inside
 *   0.65 – 1.30  peel   mold stretches (anticipation), snaps off at 0.81 s with a
 *                       confetti burst (`onDemoldPop`), then peels upward and fades
 *   1.30 – 1.60  fade   leftovers fade out, `onComplete`
 *
 * Space convention: everything lives in the local space of `getGroup()`; `bounds`
 * passed to `play()` are in that space. The bottom of the bounds is treated as the
 * table surface.
 */

export interface DemoldBounds {
  /** Largest horizontal extent from the vertical axis of the toy. */
  radius: number;
  /** Full height of the toy. */
  height: number;
  /** Vertical centre in group-local space. Default 0. */
  centerY?: number;
}

export interface PourDemoldCallbacks {
  /** Fired synchronously from `play()`. */
  onPourStart?: () => void;
  /** Fired the frame the mold snaps off: un-hide / jiggle the toy here. */
  onDemoldPop?: () => void;
  /** Fired when the whole sequence has finished and everything is hidden. */
  onComplete?: () => void;
}

export interface FeverArea {
  /** Bokeh keeps this far away from the vertical axis so the toy stays readable. */
  innerRadius: number;
  outerRadius: number;
  baseY: number;
  height: number;
}

export interface PourDemoldEffectOptions {
  /** Number of fever bokeh particles. Default 84. */
  feverCount?: number;
  /** Fixed fever area. By default it is derived from the last `play()` bounds. */
  feverArea?: FeverArea;
}

export type PourDemoldPhase = 'idle' | 'pour' | 'peel' | 'fade';

const POUR_DURATION = 0.65;
const PEEL_DURATION = 0.65;
const FADE_DURATION = 0.3;
const TOTAL_DURATION = POUR_DURATION + PEEL_DURATION + FADE_DURATION;
const POP_TIME = POUR_DURATION + 0.16;
/** The shape is cut flat at this fraction of its lower half height (the table). */
const FLOOR_CUT = 0.93;

const CONFETTI_PASTELS = ['#ffffff', '#ffd3e6', '#ffe8a3', '#cfe6ff', '#e3d4ff', '#c8f4e2', '#ffc9b5'];
const BOKEH_PASTELS = ['#ffb7d2', '#ffd89a', '#b9dcff', '#d6c2ff', '#b4efd6', '#ffc4b0', '#fff2c2'];

/* -------------------------------------------------------------------------- */
/*  GLSL                                                                      */
/* -------------------------------------------------------------------------- */

/** Superellipsoid dome: rounded top, nearly straight walls, flat cut at the table. */
const MOLD_SHAPE_GLSL = /* glsl */ `
uniform vec3 uShape; // radius, top half height, bottom half height (before the cut)

float moldFloor() {
  return -uShape.z * ${FLOOR_CUT.toFixed(2)};
}

float moldRadiusAt(float y) {
  float n = y >= 0.0 ? 3.0 : 7.0;
  float b = y >= 0.0 ? uShape.y : uShape.z;
  return uShape.x * pow(max(1.0 - pow(min(abs(y) / b, 1.0), n), 0.0), 1.0 / n);
}

vec3 moldPoint(vec3 d, out vec3 nrm) {
  float n = d.y >= 0.0 ? 3.0 : 7.0;
  float b = d.y >= 0.0 ? uShape.y : uShape.z;
  float rx = length(d.xz);
  float t = pow(pow(rx / uShape.x, n) + pow(abs(d.y) / b, n), -1.0 / n);
  vec3 p = d * t;
  vec2 dir = rx > 1e-5 ? d.xz / rx : vec2(0.0);
  float gr = pow(rx * t / uShape.x, n - 1.0) / uShape.x;
  float gy = pow(abs(p.y) / b, n - 1.0) / b * sign(d.y);
  nrm = normalize(vec3(dir.x * gr, gy, dir.y * gr) + vec3(0.0, 1e-6, 0.0));
  return p;
}
`;

const MOLD_VERT = /* glsl */ `
uniform float uTime;
uniform float uStretch;
uniform float uPeel;
uniform float uLip;

varying vec3 vN;
varying vec3 vViewPos;
varying vec3 vRest;
varying float vFlange;

${MOLD_SHAPE_GLSL}

void main() {
  vec3 d = normalize(position);
  vec3 nrm;
  vec3 p = moldPoint(d, nrm);
  float floorY = moldFloor();
  float span = uShape.y - floorY;
  vFlange = 0.0;

  // the bottom cap is turned inside out into a flange resting on the table
  if (p.y < floorY) {
    float rc = moldRadiusAt(floorY);
    float k = 1.0 - clamp(length(p.xz) / rc, 0.0, 1.0);
    vec2 dir = normalize(d.xz + vec2(1e-6, 0.0));
    float rr = rc + uLip * min(k * 3.0, 1.0);
    p = vec3(dir.x * rr, floorY + 0.004, dir.y * rr);
    nrm = vec3(0.0, 1.0, 0.0);
    vFlange = 1.0;
  }
  vRest = p;
  float h = clamp((p.y - floorY) / span, 0.0, 1.0);

  // anticipation: the silicone stretches tall, pinches its waist and trembles
  p.y = floorY + (p.y - floorY) * (1.0 + 0.16 * uStretch);
  p.xz *= 1.0 - 0.06 * uStretch * sin(h * 3.14159);
  p.x += sin(uTime * 58.0) * 0.012 * uShape.x * uStretch * h;

  // peel: the skirt flares and rolls up while the whole shell flies off
  float pe = uPeel;
  float skirt = 1.0 - h;
  p.xz *= 1.0 + pe * (0.12 + 0.6 * skirt);
  float ang = pe * 0.7 * skirt;
  float ca = cos(ang);
  float sa = sin(ang);
  p.xz = vec2(ca * p.x - sa * p.z, sa * p.x + ca * p.z);
  p.y += pe * skirt * span * 0.42 + pe * pe * span * 1.7 + pe * span * 0.18;
  p.y += sin(pe * 3.14159) * 0.1 * span * h;

  // gentle tumble around the shell centre
  float tilt = pe * 0.38;
  float ct = cos(tilt);
  float st = sin(tilt);
  float cy = floorY + span * 0.5 + pe * pe * span * 1.7;
  vec2 r = vec2(p.x, p.y - cy);
  p.x = ct * r.x - st * r.y;
  p.y = st * r.x + ct * r.y + cy;
  nrm.xy = vec2(ct * nrm.x - st * nrm.y, st * nrm.x + ct * nrm.y);

  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  vViewPos = mv.xyz;
  vN = normalMatrix * nrm;
  gl_Position = projectionMatrix * mv;
}
`;

const MOLD_FRAG = /* glsl */ `
uniform vec3 uTint;
uniform float uOpacity;
uniform float uHole;

varying vec3 vN;
varying vec3 vViewPos;
varying vec3 vRest;
varying float vFlange;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

void main() {
  // pour hole on top with a thick moulded lip
  float rTop = length(vRest.xz);
  float fw = fwidth(rTop) + 1e-4;
  float top = step(0.0, vRest.y);
  float hole = mix(1.0, smoothstep(uHole - fw, uHole + fw, rTop), top);
  float lip = top * (1.0 - smoothstep(0.0, uHole * 0.55, abs(rTop - uHole * 1.25)));

  vec3 V = normalize(-vViewPos);
  vec3 N = normalize(vN);
  float back = dot(N, V) < 0.0 ? 1.0 : 0.0;
  if (back > 0.5) N = -N;

  float ndv = clamp(dot(N, V), 0.0, 1.0);
  float fres = pow(1.0 - ndv, 2.2);
  vec3 L = normalize(vec3(-0.45, 0.72, 0.53));
  float wrap = clamp(dot(N, L) * 0.5 + 0.5, 0.0, 1.0);
  float grain = hash(floor(gl_FragCoord.xy * 0.5)) - 0.5;

  // frosted silicone: broad soft highlight, milky scattering, no mirror glints
  vec3 R = reflect(-V, N);
  float sheen = pow(max(dot(R, L), 0.0), 9.0) * 0.4;
  vec3 milky = mix(uTint, vec3(1.0), 0.62);
  vec3 col = milky * (0.74 + 0.3 * wrap) + vec3(sheen) + vec3(fres * 0.22) + grain * 0.035;
  col += vec3(0.12) * lip + vec3(0.06) * vFlange;

  float alpha = 0.4 + 0.42 * fres + 0.2 * lip + 0.14 * vFlange + grain * 0.05;
  alpha *= mix(1.0, 0.45, back) * hole * uOpacity;
  if (alpha < 0.004) discard;

  gl_FragColor = vec4(col, 1.0);
  #include <colorspace_fragment>
  gl_FragColor = vec4(gl_FragColor.rgb * alpha, alpha);
}
`;

const LIQUID_VERT = /* glsl */ `
uniform float uTime;
uniform float uLevel;
uniform float uSlosh;
uniform float uSwell;

varying vec3 vN;
varying vec3 vViewPos;
varying vec3 vRest;
varying float vCap;

${MOLD_SHAPE_GLSL}

float sloshWave(vec2 xz) {
  float r = length(xz) / uShape.x;
  float ripple = sin(xz.x * 7.0 / uShape.x + uTime * 10.0) + cos(xz.y * 6.0 / uShape.x - uTime * 8.0);
  // vortex dimple under the pour stream with a raised outer rim
  float vortex = -1.6 * exp(-r * r * 9.0) + 0.9 * r * r;
  return (ripple * 0.35 + vortex) * 0.045 * uShape.x * uSlosh;
}

void main() {
  vec3 d = normalize(position);
  vec3 nrm;
  vec3 p = moldPoint(d, nrm);
  float floorY = moldFloor();
  if (p.y < floorY) {
    p.y = floorY;
    nrm = vec3(0.0, -1.0, 0.0);
  }

  vCap = 0.0;
  float level = uLevel + sloshWave(p.xz);
  if (p.y > level) {
    // everything above the surface collapses onto it and becomes the liquid top
    float rc = moldRadiusAt(clamp(uLevel, floorY, uShape.y));
    float r = length(p.xz);
    if (r > rc) p.xz *= rc / r;
    float e = 0.02 * uShape.x;
    float hx = sloshWave(p.xz + vec2(e, 0.0)) - sloshWave(p.xz - vec2(e, 0.0));
    float hz = sloshWave(p.xz + vec2(0.0, e)) - sloshWave(p.xz - vec2(0.0, e));
    p.y = max(uLevel + sloshWave(p.xz), floorY);
    nrm = normalize(vec3(-hx, 2.0 * e, -hz));
    vCap = 1.0;
  }
  vRest = p;
  p.xz *= uSwell;
  p.y = floorY + (p.y - floorY) * uSwell;

  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  vViewPos = mv.xyz;
  vN = normalMatrix * nrm;
  gl_Position = projectionMatrix * mv;
}
`;

const LIQUID_FRAG = /* glsl */ `
uniform float uTime;
uniform float uOpacity;
uniform vec3 uShape;
uniform vec3 uColorA;
uniform vec3 uColorB;

varying vec3 vN;
varying vec3 vViewPos;
varying vec3 vRest;
varying float vCap;

void main() {
  if (uOpacity < 0.004) discard;
  vec3 V = normalize(-vViewPos);
  vec3 N = normalize(vN);
  if (dot(N, V) < 0.0) N = -N;

  // two-tone marbled swirl spiralling around the pour axis
  float ang = atan(vRest.z, vRest.x);
  float rad = length(vRest.xz) / uShape.x;
  float y = vRest.y / uShape.x;
  float warp = 1.4 * sin(y * 4.0 + uTime * 3.0) + 0.8 * sin(ang * 3.0 - uTime * 2.0);
  float swirl = sin(ang * 2.0 + rad * 7.0 - uTime * 7.0 + y * 5.0 + warp);
  float streak = sin(ang * 3.0 - rad * 10.0 + uTime * 5.5 + y * 9.0 - warp);
  vec3 base = mix(uColorA, uColorB, smoothstep(-0.4, 0.4, swirl) * 0.8);
  base = mix(base, vec3(1.0), smoothstep(0.72, 0.96, streak) * 0.5);

  vec3 L = normalize(vec3(-0.45, 0.72, 0.53));
  float ndv = clamp(dot(N, V), 0.0, 1.0);
  float wrap = clamp(dot(N, L) * 0.5 + 0.5, 0.0, 1.0);
  vec3 R = reflect(-V, N);
  float spec = smoothstep(0.84, 0.93, dot(R, L));
  spec += 0.45 * smoothstep(0.93, 0.98, dot(R, normalize(vec3(0.62, 0.3, 0.72))));
  float fres = pow(1.0 - ndv, 3.0);

  vec3 col = base * (0.62 + 0.5 * wrap) + vec3(spec * 0.85) + vec3(1.0, 0.97, 0.98) * fres * 0.35;
  col += base * vCap * 0.12;

  gl_FragColor = vec4(col, 1.0);
  #include <colorspace_fragment>
  gl_FragColor = vec4(gl_FragColor.rgb * uOpacity, uOpacity);
}
`;

const STREAM_VERT = /* glsl */ `
uniform float uTime;
uniform vec4 uStream; // top y, bottom y, radius, unused

varying vec3 vN;
varying vec3 vViewPos;
varying float vAlong;

void main() {
  float along = position.y + 0.5; // 0 bottom, 1 top
  float y = mix(uStream.y, uStream.x, along);
  // thin thread that fattens where it lands
  float radius = uStream.z * (0.75 + 0.2 * sin(y * 9.0 / max(uStream.z, 1e-3) * 0.12 - uTime * 26.0));
  radius *= 1.0 + 1.6 * pow(max(1.0 - along, 0.0), 6.0);
  vec3 p = vec3(position.x * radius, y, position.z * radius);
  p.x += sin(uTime * 13.0 + along * 5.0) * uStream.z * 0.35 * (1.0 - along);

  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  vViewPos = mv.xyz;
  vN = normalMatrix * vec3(position.x, 0.0, position.z);
  vAlong = along;
  gl_Position = projectionMatrix * mv;
}
`;

const STREAM_FRAG = /* glsl */ `
uniform float uTime;
uniform float uOpacity;
uniform vec3 uColorA;
uniform vec3 uColorB;

varying vec3 vN;
varying vec3 vViewPos;
varying float vAlong;

void main() {
  if (uOpacity < 0.004) discard;
  vec3 V = normalize(-vViewPos);
  vec3 N = normalize(vN);
  float ndv = clamp(dot(N, V), 0.0, 1.0);
  vec3 base = mix(uColorA, uColorB, 0.5 + 0.5 * sin(vAlong * 30.0 + uTime * 24.0));
  float spec = smoothstep(0.55, 0.8, dot(N, normalize(vec3(-0.5, 0.2, 0.84))));
  vec3 col = base * (0.7 + 0.3 * ndv) + vec3(spec * 0.7) + vec3(pow(1.0 - ndv, 2.0) * 0.3);
  gl_FragColor = vec4(col, 1.0);
  #include <colorspace_fragment>
  gl_FragColor = vec4(gl_FragColor.rgb * uOpacity, uOpacity);
}
`;

const CONFETTI_VERT = /* glsl */ `
attribute vec3 aOrigin;
attribute vec3 aVelocity;
attribute vec4 aTiming; // birth, life, size, look
attribute vec3 aColor;

uniform float uTime;
uniform float uGravity;
uniform float uDrag;

varying vec2 vUv;
varying vec3 vColor;
varying float vFade;
varying float vLook;
varying float vFlip;

void main() {
  float age = uTime - aTiming.x;
  float t = age / max(aTiming.y, 0.001);
  float look = aTiming.w;
  vUv = position.xy;
  vColor = aColor;
  vLook = look;
  vFade = 0.0;
  vFlip = 1.0;
  if (age < 0.0 || t >= 1.0) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float k = (1.0 - exp(-uDrag * age)) / uDrag;
  vec3 c = aOrigin + aVelocity * k + vec3(0.0, -0.5 * uGravity * age * age, 0.0);
  float seed = fract(look * 37.7);
  vec2 q = position.xy;
  float size = aTiming.z;
  if (look < 0.55) {
    // paper confetti: tumbles and flips as it falls
    float flip = cos(age * (9.0 + seed * 13.0) + seed * 6.0);
    float ang = seed * 6.2831853 + age * (4.0 + seed * 9.0);
    q = vec2(q.x * flip, q.y * 0.55);
    q = vec2(cos(ang) * q.x - sin(ang) * q.y, sin(ang) * q.x + cos(ang) * q.y);
    vFlip = flip;
    vFade = 1.0 - smoothstep(0.7, 1.0, t);
  } else if (look < 0.95) {
    float tw = 0.65 + 0.35 * sin(age * (15.0 + seed * 20.0) + seed * 40.0);
    size *= tw;
    vFade = smoothstep(0.0, 0.06, t) * (1.0 - t * t);
  } else {
    // soft flash glow
    size *= 0.6 + 0.4 * t;
    vFade = (1.0 - t) * (1.0 - t);
  }
  vec4 mv = modelViewMatrix * vec4(c, 1.0);
  mv.xy += q * size;
  gl_Position = projectionMatrix * mv;
}
`;

const CONFETTI_FRAG = /* glsl */ `
varying vec2 vUv;
varying vec3 vColor;
varying float vFade;
varying float vLook;
varying float vFlip;

void main() {
  float d = length(vUv);
  float a;
  vec3 col = vColor;
  if (vLook < 0.55) {
    a = 1.0;
    // the back of the paper is lighter, plus a satin sheen when edge-on
    col = mix(vColor, vec3(1.0), (vFlip < 0.0 ? 0.35 : 0.0) + 0.45 * pow(1.0 - abs(vFlip), 3.0));
  } else if (vLook < 0.8) {
    a = 1.0 - smoothstep(0.55, 0.7, d);
    vec2 h = vUv - vec2(-0.2, 0.22);
    col = mix(vColor, vec3(1.0), exp(-dot(h, h) * 14.0) * 0.8);
  } else if (vLook < 0.95) {
    float glow = exp(-d * d * 7.0);
    float ray = pow(max(0.0, 1.0 - abs(vUv.x * vUv.y) * 38.0), 6.0) * smoothstep(1.0, 0.15, d);
    a = clamp(glow * 0.75 + ray, 0.0, 1.0);
    col = mix(vColor, vec3(1.0), clamp(glow * glow * 0.9 + ray * 0.5, 0.0, 1.0));
  } else {
    a = exp(-d * d * 3.5) * 0.5 * (1.0 - smoothstep(0.7, 1.0, d));
    col = mix(vColor, vec3(1.0), 0.7);
  }
  a *= vFade;
  if (a < 0.004) discard;
  gl_FragColor = vec4(col, 1.0);
  #include <colorspace_fragment>
  gl_FragColor = vec4(gl_FragColor.rgb * a, a * (vLook < 0.8 ? 1.0 : 0.75));
}
`;

const RING_VERT = /* glsl */ `
varying vec2 vUv;

void main() {
  vUv = position.xy;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const RING_FRAG = /* glsl */ `
uniform float uT;
uniform vec3 uColor;

varying vec2 vUv;

void main() {
  float d = length(vUv);
  float radius = 0.25 + 0.7 * (1.0 - pow(1.0 - uT, 3.0));
  float w = mix(0.1, 0.03, uT);
  float rd = (d - radius) / w;
  float ring = exp(-rd * rd);
  float inner = (1.0 - smoothstep(0.0, radius, d)) * 0.14 * (1.0 - uT);
  float a = (ring * 0.6 + inner) * pow(1.0 - uT, 1.4);
  if (a < 0.004) discard;
  gl_FragColor = vec4(mix(uColor, vec3(1.0), 0.6), 1.0);
  #include <colorspace_fragment>
  gl_FragColor = vec4(gl_FragColor.rgb * a, a * 0.6);
}
`;

const BOKEH_VERT = /* glsl */ `
attribute vec4 aSeed; // angle, radius 0..1, phase, speed
attribute vec4 aLook; // size, kind, sway, twinkle
attribute vec3 aColor;

uniform float uTime;
uniform float uIntensity;
uniform float uScale;
uniform vec4 uArea; // inner radius, outer radius, base y, height

varying vec2 vUv;
varying vec3 vColor;
varying float vFade;
varying float vKind;

void main() {
  float u = fract(aSeed.z + uTime * aSeed.w);
  float ang = aSeed.x * 6.2831853 + uTime * 0.06 * (aSeed.y - 0.5);
  float radius = mix(uArea.x, uArea.y, sqrt(aSeed.y));
  vec3 c = vec3(cos(ang) * radius, uArea.z + u * uArea.w, sin(ang) * radius);
  c.x += sin(uTime * 0.7 + aSeed.z * 30.0) * aLook.z * uScale;
  c.z += cos(uTime * 0.55 + aSeed.x * 30.0) * aLook.z * uScale;

  float fade = smoothstep(0.0, 0.16, u) * (1.0 - smoothstep(0.72, 1.0, u));
  float twinkle = 0.72 + 0.28 * sin(uTime * (1.5 + aLook.w * 4.0) + aSeed.x * 50.0);

  vec4 mv = modelViewMatrix * vec4(c, 1.0);
  // keep the toy readable: bokeh that drifts in front of it thins out
  vec4 axis = modelViewMatrix * vec4(0.0, c.y, 0.0, 1.0);
  float clear = smoothstep(uArea.x * 0.45, uArea.x * 1.05, length(mv.xy - axis.xy));
  fade *= mix(clear, 1.0, step(mv.z, axis.z));

  vUv = position.xy;
  vColor = aColor;
  vKind = aLook.y;
  vFade = fade * twinkle * uIntensity;
  mv.xy += position.xy * aLook.x * uScale * (0.6 + 0.4 * uIntensity) * (aLook.y > 0.5 ? twinkle : 1.0);
  gl_Position = projectionMatrix * mv;
}
`;

const BOKEH_FRAG = /* glsl */ `
varying vec2 vUv;
varying vec3 vColor;
varying float vFade;
varying float vKind;

void main() {
  float d = length(vUv);
  float a;
  vec3 col;
  if (vKind < 0.5) {
    // out-of-focus disc: soft fill with a brighter rim
    float disc = 1.0 - smoothstep(0.82, 1.0, d);
    float rim = smoothstep(0.55, 0.9, d);
    a = disc * (0.42 + 0.4 * rim);
    col = mix(vColor, vec3(1.0), 0.05 + 0.3 * rim);
  } else {
    float glow = exp(-d * d * 7.0);
    float ray = pow(max(0.0, 1.0 - abs(vUv.x * vUv.y) * 38.0), 6.0) * smoothstep(1.0, 0.15, d);
    a = clamp(glow * 0.7 + ray, 0.0, 1.0);
    col = mix(vColor, vec3(1.0), clamp(glow + ray * 0.6, 0.0, 1.0));
  }
  a *= vFade;
  if (a < 0.003) discard;
  gl_FragColor = vec4(col, 1.0);
  #include <colorspace_fragment>
  gl_FragColor = vec4(gl_FragColor.rgb * a, a * (vKind < 0.5 ? 0.8 : 0.6));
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
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const rand = (min: number, max: number): number => min + Math.random() * (max - min);

const QUAD_POSITIONS = [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0];
const QUAD_INDEX = [0, 1, 2, 0, 2, 3];

const BLEND_OVERLAY = {
  transparent: true,
  premultipliedAlpha: true,
  depthWrite: false,
  toneMapped: false,
} as const;

/** Ring-buffer pool of confetti / sparkle billboards animated on the GPU. */
class ConfettiPool {
  readonly mesh: THREE.Mesh;
  private readonly geometry: THREE.InstancedBufferGeometry;
  private readonly material: THREE.ShaderMaterial;
  private readonly origin: THREE.InstancedBufferAttribute;
  private readonly velocity: THREE.InstancedBufferAttribute;
  private readonly timing: THREE.InstancedBufferAttribute;
  private readonly color: THREE.InstancedBufferAttribute;
  private cursor = 0;
  private aliveUntil = 0;

  constructor(private readonly capacity: number) {
    this.geometry = new THREE.InstancedBufferGeometry();
    this.geometry.setAttribute('position', new THREE.Float32BufferAttribute(QUAD_POSITIONS, 3));
    this.geometry.setIndex(QUAD_INDEX);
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
      uniforms: { uTime: { value: 0 }, uGravity: { value: 3 }, uDrag: { value: 2.6 } },
      vertexShader: CONFETTI_VERT,
      fragmentShader: CONFETTI_FRAG,
      side: THREE.DoubleSide,
      ...BLEND_OVERLAY,
    });
    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.raycast = () => {};
  }

  setGravity(gravity: number): void {
    this.material.uniforms.uGravity.value = gravity;
  }

  /** `look`: [0, .55) paper confetti, [.55, .8) dot, [.8, .95) sparkle, [.95, 1] glow. */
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
    look: number,
    color: THREE.Color,
    delay = 0,
  ): void {
    const i = this.cursor;
    this.cursor = (this.cursor + 1) % this.capacity;
    this.origin.setXYZ(i, x, y, z);
    this.velocity.setXYZ(i, vx, vy, vz);
    this.timing.setXYZW(i, time + delay, life, size, look);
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

/* -------------------------------------------------------------------------- */
/*  PourDemoldEffect                                                          */
/* -------------------------------------------------------------------------- */

export class PourDemoldEffect {
  private readonly group = new THREE.Group();
  private readonly sequence = new THREE.Group();
  private readonly moldBack: THREE.Mesh;
  private readonly moldFront: THREE.Mesh;
  private readonly liquid: THREE.Mesh;
  private readonly stream: THREE.Mesh;
  private readonly ring: THREE.Mesh;
  private readonly fever: THREE.Mesh;
  private readonly confetti = new ConfettiPool(260);

  private readonly moldUniforms = {
    uTime: { value: 0 },
    uShape: { value: new THREE.Vector3(1, 1, 1) },
    uStretch: { value: 0 },
    uPeel: { value: 0 },
    uLip: { value: 0.1 },
    uHole: { value: 0.2 },
    uTint: { value: new THREE.Color('#ffd6e2') },
    uOpacity: { value: 0 },
  };
  private readonly liquidUniforms = {
    uTime: { value: 0 },
    uShape: { value: new THREE.Vector3(1, 1, 1) },
    uLevel: { value: 0 },
    uSlosh: { value: 0 },
    uSwell: { value: 1 },
    uOpacity: { value: 0 },
    uColorA: { value: new THREE.Color('#ffd6e2') },
    uColorB: { value: new THREE.Color('#ff7fa3') },
  };
  private readonly streamUniforms = {
    uTime: this.liquidUniforms.uTime,
    uStream: { value: new THREE.Vector4(1, 0, 0.05, 0) },
    uOpacity: { value: 0 },
    uColorA: this.liquidUniforms.uColorA,
    uColorB: this.liquidUniforms.uColorB,
  };
  private readonly ringUniforms = {
    uT: { value: 1 },
    uColor: { value: new THREE.Color('#ffffff') },
  };
  private readonly feverUniforms = {
    uTime: { value: 0 },
    uIntensity: { value: 0 },
    uScale: { value: 1 },
    uArea: { value: new THREE.Vector4(1.8, 5.5, -1, 4.5) },
  };

  private readonly confettiColors = CONFETTI_PASTELS.map((hex) => new THREE.Color(hex));
  private readonly burstColors: THREE.Color[] = [];
  private readonly white = new THREE.Color('#ffffff');

  private time = 0;
  private playing = false;
  private t = 0;
  private popped = false;
  private callbacks: PourDemoldCallbacks = {};
  private splashDebt = 0;
  private disposed = false;

  private feverActive = false;
  private feverIntensity = 0;
  private feverAreaFixed: boolean;

  // mold dimensions of the current run, relative to the sequence origin (toy centre)
  private moldRadius = 1;
  private moldTop = 1;
  private moldBottom = 1;
  private floorY = -1;

  constructor(options: PourDemoldEffectOptions = {}) {
    const moldGeometry = new THREE.SphereGeometry(1, 64, 48);
    const moldMaterial = (side: THREE.Side): THREE.ShaderMaterial =>
      new THREE.ShaderMaterial({
        uniforms: this.moldUniforms,
        vertexShader: MOLD_VERT,
        fragmentShader: MOLD_FRAG,
        side,
        ...BLEND_OVERLAY,
      });
    this.moldBack = new THREE.Mesh(moldGeometry, moldMaterial(THREE.BackSide));
    this.moldFront = new THREE.Mesh(moldGeometry, moldMaterial(THREE.FrontSide));

    this.liquid = new THREE.Mesh(
      new THREE.SphereGeometry(1, 56, 40),
      new THREE.ShaderMaterial({
        uniforms: this.liquidUniforms,
        vertexShader: LIQUID_VERT,
        fragmentShader: LIQUID_FRAG,
        transparent: true,
        premultipliedAlpha: true,
        toneMapped: false,
      }),
    );

    this.stream = new THREE.Mesh(
      new THREE.CylinderGeometry(1, 1, 1, 14, 20, true),
      new THREE.ShaderMaterial({
        uniforms: this.streamUniforms,
        vertexShader: STREAM_VERT,
        fragmentShader: STREAM_FRAG,
        transparent: true,
        premultipliedAlpha: true,
        toneMapped: false,
      }),
    );

    const ringGeometry = new THREE.BufferGeometry();
    ringGeometry.setAttribute('position', new THREE.Float32BufferAttribute(QUAD_POSITIONS, 3));
    ringGeometry.setIndex(QUAD_INDEX);
    this.ring = new THREE.Mesh(
      ringGeometry,
      new THREE.ShaderMaterial({
        uniforms: this.ringUniforms,
        vertexShader: RING_VERT,
        fragmentShader: RING_FRAG,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
        ...BLEND_OVERLAY,
      }),
    );
    this.ring.rotation.x = -Math.PI / 2;
    this.ring.visible = false;

    const layers: Array<[THREE.Mesh, number]> = [
      [this.ring, 39],
      [this.moldBack, 40],
      [this.liquid, 41],
      [this.stream, 42],
      [this.moldFront, 43],
    ];
    for (const [mesh, order] of layers) {
      mesh.frustumCulled = false;
      mesh.renderOrder = order;
      mesh.raycast = () => {};
      this.sequence.add(mesh);
    }
    this.sequence.visible = false;

    this.confetti.mesh.renderOrder = 45;
    this.fever = this.buildFever(Math.max(0, Math.round(options.feverCount ?? 84)));
    this.feverAreaFixed = options.feverArea !== undefined;
    if (options.feverArea) this.applyFeverArea(options.feverArea);

    this.group.name = 'PourDemoldEffect';
    this.group.add(this.fever, this.sequence, this.confetti.mesh);
  }

  /* ------------------------------ public API ------------------------------ */

  getGroup(): THREE.Group {
    return this.group;
  }

  /**
   * Starts (or restarts) the pour & demold sequence around `bounds`. `onPourStart`
   * fires synchronously, `onDemoldPop` 0.81 s in, `onComplete` after 1.6 s.
   * The liquid fully covers the toy from ~0.6 s until the pop, so the toy can be
   * hidden in `onPourStart` and revealed in `onDemoldPop`, or simply left visible.
   */
  play(
    bounds: DemoldBounds,
    primaryColor: THREE.ColorRepresentation,
    secondaryColor: THREE.ColorRepresentation,
    callbacks: PourDemoldCallbacks = {},
  ): void {
    if (this.disposed) return;
    const radius = Math.max(0.05, bounds.radius);
    const half = Math.max(0.05, bounds.height) * 0.5;
    const centerY = bounds.centerY ?? 0;

    this.moldRadius = radius * 1.1 + 0.08;
    this.moldTop = half * 1.2 + 0.08;
    this.moldBottom = half / FLOOR_CUT;
    this.floorY = -half;
    this.sequence.position.set(0, centerY, 0);

    const primary = new THREE.Color(primaryColor);
    const secondary = new THREE.Color(secondaryColor);
    this.moldUniforms.uTint.value.copy(primary);
    this.moldUniforms.uLip.value = this.moldRadius * 0.14;
    this.moldUniforms.uHole.value = this.moldRadius * 0.2;
    this.liquidUniforms.uColorA.value.copy(primary).lerp(secondary, 0.12);
    this.liquidUniforms.uColorB.value.copy(secondary).lerp(this.white, 0.12);
    this.liquidUniforms.uShape.value.set(this.moldRadius * 0.92, this.moldTop * 0.94, this.moldBottom);
    this.ringUniforms.uColor.value.copy(secondary);

    this.burstColors.length = 0;
    this.burstColors.push(
      ...this.confettiColors,
      primary.clone(),
      secondary.clone(),
      secondary.clone().lerp(this.white, 0.4),
      primary.clone().lerp(secondary, 0.5),
    );
    this.confetti.setGravity(3.2 * this.moldRadius);

    const ringSize = this.moldRadius * 3.4;
    this.ring.scale.set(ringSize, ringSize, 1);
    this.ring.position.set(0, this.floorY + 0.012, 0);
    this.ring.visible = false;

    if (!this.feverAreaFixed) this.applyFeverArea(this.deriveFeverArea(radius, half, centerY));

    this.callbacks = callbacks;
    this.playing = true;
    this.popped = false;
    this.t = 0;
    this.splashDebt = 0;
    this.sequence.visible = true;
    this.applyTimeline();
    callbacks.onPourStart?.();
  }

  isPlaying(): boolean {
    return this.playing;
  }

  getPhase(): PourDemoldPhase {
    if (!this.playing) return 'idle';
    if (this.t < POUR_DURATION) return 'pour';
    return this.t < POUR_DURATION + PEEL_DURATION ? 'peel' : 'fade';
  }

  /** Sequence progress 0..1 (1 when idle). */
  getProgress(): number {
    return this.playing ? clamp01(this.t / TOTAL_DURATION) : 1;
  }

  /**
   * Ends a running sequence immediately. With `fireCallbacks` (default) the pending
   * `onDemoldPop` / `onComplete` still fire, so the host state never gets stuck.
   */
  stop(fireCallbacks = true): void {
    if (!this.playing) return;
    const callbacks = this.callbacks;
    const popped = this.popped;
    this.finish();
    if (fireCallbacks) {
      if (!popped) callbacks.onDemoldPop?.();
      callbacks.onComplete?.();
    }
  }

  /** Ambient pastel bokeh + sparkles floating up around the studio (Healing Fever). */
  setFeverMode(active: boolean): void {
    this.feverActive = active;
  }

  isFeverMode(): boolean {
    return this.feverActive;
  }

  /** Overrides where the fever bokeh floats; `null` goes back to following the toy. */
  setFeverArea(area: FeverArea | null): void {
    this.feverAreaFixed = area !== null;
    if (area) this.applyFeverArea(area);
  }

  update(dt: number): void {
    if (this.disposed) return;
    const step = Math.min(Math.max(dt, 0), 0.1);
    this.time += step;
    this.confetti.update(this.time);

    // fever eases in over ~0.6 s and out over ~1 s
    const target = this.feverActive ? 1 : 0;
    const rate = this.feverActive ? 5 : 3;
    this.feverIntensity += (target - this.feverIntensity) * (1 - Math.exp(-rate * step));
    if (!this.feverActive && this.feverIntensity < 0.004) this.feverIntensity = 0;
    this.fever.visible = this.feverIntensity > 0;
    this.feverUniforms.uIntensity.value = this.feverIntensity;
    this.feverUniforms.uTime.value = this.time;

    if (!this.playing) return;
    this.t += step;

    if (this.t < POUR_DURATION) this.emitSplash(step);
    if (!this.popped && this.t >= POP_TIME) {
      this.popped = true;
      this.emitPopBurst();
      this.callbacks.onDemoldPop?.();
      if (!this.playing) return; // the callback restarted or stopped the effect
    }
    if (this.t >= TOTAL_DURATION) {
      const callbacks = this.callbacks;
      this.finish();
      callbacks.onComplete?.();
      return;
    }
    this.applyTimeline();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.playing = false;
    this.callbacks = {};
    this.group.removeFromParent();
    for (const mesh of [this.moldBack, this.moldFront, this.liquid, this.stream, this.ring, this.fever]) {
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
    this.confetti.dispose();
  }

  /* ------------------------------- internals ------------------------------ */

  private finish(): void {
    this.playing = false;
    this.callbacks = {};
    this.sequence.visible = false;
    this.ring.visible = false;
    this.moldUniforms.uOpacity.value = 0;
    this.liquidUniforms.uOpacity.value = 0;
    this.streamUniforms.uOpacity.value = 0;
  }

  /** Drives every uniform of the sequence from the current timeline position. */
  private applyTimeline(): void {
    const t = this.t;
    const mold = this.moldUniforms;
    const liquid = this.liquidUniforms;
    const stream = this.streamUniforms;
    mold.uTime.value = this.time;
    liquid.uTime.value = this.time;

    // mold: springy pop-in, stretch before the snap, peel away after it
    const popIn = 1 - 0.38 * Math.exp(-11 * t) * Math.cos(19 * t);
    const sincePop = t - POP_TIME;
    let stretch: number;
    let peel = 0;
    if (sincePop < 0) {
      stretch = smooth01((t - POUR_DURATION) / (POP_TIME - POUR_DURATION));
    } else {
      stretch = Math.exp(-16 * sincePop) * Math.cos(34 * sincePop);
      const k = clamp01(sincePop / (TOTAL_DURATION - POP_TIME));
      peel = 1 - Math.pow(1 - k, 2.2);
    }
    const fadeStart = POUR_DURATION + PEEL_DURATION - 0.2;
    mold.uShape.value.set(this.moldRadius * popIn, this.moldTop * popIn, this.moldBottom);
    mold.uStretch.value = stretch;
    mold.uPeel.value = peel;
    mold.uOpacity.value = smooth01(t / 0.1) * (1 - smooth01((t - fadeStart) / (TOTAL_DURATION - 0.06 - fadeStart)));

    // liquid: swirls up to the brim, then sets and melts into the toy at the snap
    const top = liquid.uShape.value.y;
    const fill = smooth01((t - 0.04) / (POUR_DURATION - 0.09));
    liquid.uLevel.value = lerp(this.floorY, top * 1.03, fill);
    liquid.uSlosh.value = 1 - smooth01((t - 0.42) / 0.2);
    liquid.uSwell.value = 1 + 0.07 * smooth01(sincePop / 0.14);
    const liquidOpacity = smooth01(t / 0.06) * (1 - smooth01(sincePop / 0.14));
    liquid.uOpacity.value = liquidOpacity;
    (this.liquid.material as THREE.Material).depthWrite = liquidOpacity > 0.98;
    this.liquid.visible = liquidOpacity > 0.004;

    // pour stream: drops in through the hole, thins out as the mold fills
    const streamOpacity = smooth01(t / 0.05) * (1 - smooth01((t - (POUR_DURATION - 0.17)) / 0.1));
    const streamTop = this.moldTop + this.moldRadius * 1.15;
    const reach = smooth01(t / 0.07);
    stream.uStream.value.set(
      streamTop,
      lerp(streamTop, liquid.uLevel.value - 0.02, reach),
      this.moldRadius * 0.075 * (0.55 + 0.45 * streamOpacity),
      0,
    );
    stream.uOpacity.value = streamOpacity;
    this.stream.visible = streamOpacity > 0.004;

    // landing ripple ring on the table
    const ringT = sincePop / 0.5;
    this.ring.visible = ringT >= 0 && ringT < 1;
    this.ringUniforms.uT.value = clamp01(ringT);
  }

  private pickBurstColor(): THREE.Color {
    return this.burstColors[Math.floor(Math.random() * this.burstColors.length)];
  }

  /** Little droplets kicked up where the stream lands. */
  private emitSplash(step: number): void {
    if (this.t < 0.06 || this.t > POUR_DURATION - 0.14) return;
    this.splashDebt += step * 46;
    const R = this.moldRadius;
    const y = this.sequence.position.y + this.liquidUniforms.uLevel.value;
    while (this.splashDebt >= 1) {
      this.splashDebt -= 1;
      const a = Math.random() * Math.PI * 2;
      const speed = rand(0.35, 1) * R;
      this.confetti.emit(
        this.time,
        Math.cos(a) * R * 0.06,
        y,
        Math.sin(a) * R * 0.06,
        Math.cos(a) * speed,
        rand(0.7, 1.7) * R,
        Math.sin(a) * speed,
        rand(0.22, 0.36),
        R * rand(0.022, 0.045),
        rand(0.56, 0.79),
        Math.random() < 0.5 ? this.liquidUniforms.uColorA.value : this.liquidUniforms.uColorB.value,
      );
    }
  }

  /** The crisp release: flash, confetti, sparkles, all flung off the mold surface. */
  private emitPopBurst(): void {
    const R = this.moldRadius;
    const cy = this.sequence.position.y;
    const span = this.moldTop - this.floorY;

    for (let i = 0; i < 2; i++) {
      this.confetti.emit(
        this.time,
        0,
        cy + this.floorY + span * (0.4 + 0.3 * i),
        R * 0.3,
        0,
        0,
        0,
        0.22 + i * 0.06,
        R * (0.95 + 0.3 * i),
        0.97,
        this.white,
      );
    }

    const COUNT = 120;
    for (let i = 0; i < COUNT; i++) {
      const a = (i / COUNT) * Math.PI * 2 + rand(0, 0.3);
      const h = Math.pow(Math.random(), 0.8);
      const y = this.floorY + span * h;
      const rim = R * (h > 0.8 ? 0.55 : 0.95);
      const roll = Math.random();
      const look = roll < 0.5 ? rand(0.02, 0.54) : roll < 0.68 ? rand(0.56, 0.79) : rand(0.81, 0.94);
      const speed = rand(1.5, 4.6) * R;
      const outward = rand(0.55, 1);
      this.confetti.emit(
        this.time,
        Math.cos(a) * rim,
        cy + y,
        Math.sin(a) * rim,
        Math.cos(a) * speed * outward,
        speed * rand(0.25, 0.95) + R * 0.6,
        Math.sin(a) * speed * outward,
        rand(0.48, 0.78),
        R * (look < 0.55 ? rand(0.035, 0.07) : look < 0.8 ? rand(0.022, 0.045) : rand(0.06, 0.12)),
        look,
        this.pickBurstColor(),
        rand(0, 0.035),
      );
    }
  }

  private deriveFeverArea(radius: number, half: number, centerY: number): FeverArea {
    return {
      innerRadius: radius * 1.35 + 0.25,
      outerRadius: radius * 4 + 1,
      baseY: centerY - half - 0.05,
      height: half * 4.4 + 1.2,
    };
  }

  private applyFeverArea(area: FeverArea): void {
    const inner = Math.max(0, area.innerRadius);
    const outer = Math.max(inner + 0.01, area.outerRadius);
    this.feverUniforms.uArea.value.set(inner, outer, area.baseY, Math.max(0.01, area.height));
    this.feverUniforms.uScale.value = outer / 5;
  }

  private buildFever(count: number): THREE.Mesh {
    const geometry = new THREE.InstancedBufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(QUAD_POSITIONS, 3));
    geometry.setIndex(QUAD_INDEX);
    geometry.instanceCount = count;

    const seed = new Float32Array(count * 4);
    const look = new Float32Array(count * 4);
    const color = new Float32Array(count * 3);
    const palette = BOKEH_PASTELS.map((hex) => new THREE.Color(hex));
    for (let i = 0; i < count; i++) {
      const sparkle = i % 3 === 2;
      seed.set([Math.random(), Math.random(), Math.random(), rand(0.035, 0.085)], i * 4);
      look.set(
        [sparkle ? rand(0.07, 0.15) : rand(0.12, 0.36), sparkle ? 1 : 0, rand(0.08, 0.3), Math.random()],
        i * 4,
      );
      const c = palette[Math.floor(Math.random() * palette.length)];
      color.set([c.r, c.g, c.b], i * 3);
    }
    geometry.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seed, 4));
    geometry.setAttribute('aLook', new THREE.InstancedBufferAttribute(look, 4));
    geometry.setAttribute('aColor', new THREE.InstancedBufferAttribute(color, 3));

    const mesh = new THREE.Mesh(
      geometry,
      new THREE.ShaderMaterial({
        uniforms: this.feverUniforms,
        vertexShader: BOKEH_VERT,
        fragmentShader: BOKEH_FRAG,
        ...BLEND_OVERLAY,
      }),
    );
    mesh.name = 'FeverBokeh';
    mesh.frustumCulled = false;
    mesh.renderOrder = 38;
    mesh.visible = false;
    mesh.raycast = () => {};
    return mesh;
  }
}
