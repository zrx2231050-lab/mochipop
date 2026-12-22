import * as THREE from 'three';
import type { MaterialPresetId } from '../../types/squishy';

/**
 * SquishyMaterial — silicone / jelly shading for the MochiPop toys.
 *
 * A `MeshPhysicalMaterial` (clearcoat, transmission, sheen, iridescence) with
 * GLSL injected through `onBeforeCompile` (Three.js r176 chunk names):
 *
 *   - two-colour blend driven by the `aSecondaryWeight` vertex attribute,
 *     plus a soft height tint (pigment settles toward the base);
 *   - fake subsurface scattering: wrap lighting, view-dependent back
 *     transmission, a translucent rim, and backlight from the environment;
 *   - strain-driven thin spots: where `aStrain` is high the silicone turns
 *     paler, optically thinner and glows, like pinched jelly held to the light;
 *   - per-preset surface detail: flocking micro-grain, sugar / pearl
 *     micro-sparkle, and a flowing iridescent colour shift.
 *
 * Expected geometry attributes (all provided by `ShapeFactory`):
 * `aSecondaryWeight` (float), `aStrain` (float), `aRestPosition` (vec3).
 * Missing attributes read as zero, so the material degrades to a plain look.
 */

export interface SquishyMaterialOptions {
  preset: MaterialPresetId;
  /** Main body colour (any CSS colour string). */
  primaryColor: string;
  /** Accent colour used where `aSecondaryWeight` is 1. */
  secondaryColor: string;
  /** 0 (opaque) .. 1 (clear). */
  translucency: number;
  /** 0 .. 1 amount of surface micro-sparkle. */
  glitterDensity: number;
  /** Height of the toy in local units (`bundle.height`); scales the height tint. */
  shapeHeight: number;
}

/** Everything that differs between the four tactile surfaces. */
interface PresetLook {
  roughness: number;
  clearcoat: number;
  clearcoatRoughness: number;
  sheen: number;
  sheenRoughness: number;
  /** 0 = sheen takes the body colour, 1 = white sheen. */
  sheenWhiteness: number;
  /** Transmission at translucency 1. */
  transmissionScale: number;
  /** Extra roughness as translucency drops (frosting). */
  frosting: number;
  ior: number;
  thickness: number;
  specularIntensity: number;
  iridescence: number;
  envMapIntensity: number;
  /** x: wrap lighting, y: back transmission, z: rim glow, w: strain glow. */
  sss: [number, number, number, number];
  /** Flocking / sugar micro-grain strength. */
  grain: number;
  /** Micro-sparkle strength at glitter density 1. */
  sparkle: number;
  /** Sparkle cell frequency (cells per local unit). */
  sparkleScale: number;
  /** Iridescent colour shift strength. */
  pearl: number;
  /** Height tint strength. */
  heightTint: number;
}

const PRESET_LOOKS: Record<MaterialPresetId, PresetLook> = {
  // Glossy wet jelly: clear, refractive, mirror clearcoat.
  'water-jelly': {
    roughness: 0.07,
    clearcoat: 1,
    clearcoatRoughness: 0.025,
    sheen: 0,
    sheenRoughness: 0.5,
    sheenWhiteness: 0.5,
    transmissionScale: 0.94,
    frosting: 0.3,
    ior: 1.41,
    thickness: 0.85,
    specularIntensity: 1,
    iridescence: 0,
    envMapIntensity: 1.25,
    sss: [0.55, 0.75, 0.42, 0.85],
    grain: 0,
    sparkle: 0.55,
    sparkleScale: 46,
    pearl: 0,
    heightTint: 0.5,
  },
  // Silky warm milk-satin: soft highlights, deep creamy scattering.
  'mochi-cream': {
    roughness: 0.48,
    clearcoat: 0.22,
    clearcoatRoughness: 0.42,
    sheen: 0.55,
    sheenRoughness: 0.62,
    sheenWhiteness: 0.75,
    transmissionScale: 0.34,
    frosting: 0.12,
    ior: 1.38,
    thickness: 1.1,
    specularIntensity: 0.6,
    iridescence: 0,
    envMapIntensity: 0.95,
    sss: [1.0, 0.5, 0.6, 0.75],
    grain: 0,
    sparkle: 0.2,
    sparkleScale: 60,
    pearl: 0,
    heightTint: 0.35,
  },
  // Velvety flocking dusted with sugar: matte, fuzzy rim, crystalline glints.
  'flocked-sugar': {
    roughness: 0.92,
    clearcoat: 0,
    clearcoatRoughness: 0.6,
    sheen: 1,
    sheenRoughness: 0.42,
    sheenWhiteness: 0.6,
    transmissionScale: 0.1,
    frosting: 0,
    ior: 1.3,
    thickness: 0.6,
    specularIntensity: 0.25,
    iridescence: 0,
    envMapIntensity: 0.85,
    sss: [0.9, 0.22, 0.3, 0.5],
    grain: 1,
    sparkle: 0.9,
    sparkleScale: 82,
    pearl: 0,
    heightTint: 0.3,
  },
  // Aurora pearl: thin-film rainbow, flowing colour shift, dense pearl sparkle.
  'aurora-pearl': {
    roughness: 0.17,
    clearcoat: 1,
    clearcoatRoughness: 0.07,
    sheen: 0.35,
    sheenRoughness: 0.3,
    sheenWhiteness: 0.3,
    transmissionScale: 0.72,
    frosting: 0.25,
    ior: 1.45,
    thickness: 0.9,
    specularIntensity: 1,
    iridescence: 1,
    envMapIntensity: 1.3,
    sss: [0.6, 0.65, 0.55, 0.9],
    grain: 0,
    sparkle: 1.15,
    sparkleScale: 64,
    pearl: 1,
    heightTint: 0.4,
  },
};

const DEFAULT_OPTIONS: SquishyMaterialOptions = {
  preset: 'water-jelly',
  primaryColor: '#ffd6e2',
  secondaryColor: '#ff7fa3',
  translucency: 0.9,
  glitterDensity: 0.65,
  shapeHeight: 1.2,
};

const HSL = { h: 0, s: 0, l: 0 };

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

// ---------------------------------------------------------------------------
// GLSL
// ---------------------------------------------------------------------------

const VERTEX_PARS = /* glsl */ `
attribute float aSecondaryWeight;
attribute float aStrain;
attribute vec3 aRestPosition;
varying float vSqSecondary;
varying float vSqStrain;
varying vec3 vSqRest;
`;

const VERTEX_MAIN = /* glsl */ `
vSqSecondary = aSecondaryWeight;
vSqStrain = aStrain;
vSqRest = aRestPosition;
`;

const FRAGMENT_PARS = /* glsl */ `
uniform vec3 uSqSecondary;
uniform float uSqHeight;
uniform float uSqTime;
uniform vec4 uSqSss;      // x: wrap, y: back transmission, z: rim glow, w: strain glow
uniform vec4 uSqSurface;  // x: micro-grain, y: sparkle, z: pearl shift, w: height tint
uniform vec2 uSqSparkle;  // x: cell frequency, y: fraction of cells holding a flake
varying float vSqSecondary;
varying float vSqStrain;
varying vec3 vSqRest;

vec3 sqHash33( vec3 p ) {
	p = fract( p * vec3( 0.1031, 0.1030, 0.0973 ) );
	p += dot( p, p.yxz + 33.33 );
	return fract( ( p.xxy + p.yxx ) * p.zyx );
}

float sqNoise( vec3 p ) {
	vec3 i = floor( p );
	vec3 f = fract( p );
	f = f * f * ( 3.0 - 2.0 * f );
	float n000 = sqHash33( i ).x;
	float n100 = sqHash33( i + vec3( 1.0, 0.0, 0.0 ) ).x;
	float n010 = sqHash33( i + vec3( 0.0, 1.0, 0.0 ) ).x;
	float n110 = sqHash33( i + vec3( 1.0, 1.0, 0.0 ) ).x;
	float n001 = sqHash33( i + vec3( 0.0, 0.0, 1.0 ) ).x;
	float n101 = sqHash33( i + vec3( 1.0, 0.0, 1.0 ) ).x;
	float n011 = sqHash33( i + vec3( 0.0, 1.0, 1.0 ) ).x;
	float n111 = sqHash33( i + vec3( 1.0, 1.0, 1.0 ) ).x;
	return mix(
		mix( mix( n000, n100, f.x ), mix( n010, n110, f.x ), f.y ),
		mix( mix( n001, n101, f.x ), mix( n011, n111, f.x ), f.y ),
		f.z );
}

vec3 sqPalette( float t ) {
	return 0.5 + 0.5 * cos( 6.28318 * ( t + vec3( 0.0, 0.33, 0.67 ) ) );
}
`;

/** Runs after <color_fragment>: two-colour blend, height tint, pale thin spots. */
const FRAGMENT_COLOR = /* glsl */ `
float sqStrain = clamp( vSqStrain, 0.0, 1.0 );
float sqHeight01 = clamp( vSqRest.y / max( uSqHeight, 0.001 ), 0.0, 1.0 );
vec3 sqPearlGlow = vec3( 0.0 );
{
	float sqAccent = smoothstep( 0.06, 0.94, vSqSecondary );
	vec3 sqBase = mix( diffuseColor.rgb, uSqSecondary, sqAccent );
	// Pigment settles: richer toward the base, milky at the crown.
	vec3 sqDeep = sqBase * mix( vec3( 1.0 ), sqBase, 0.85 );
	sqBase = mix( sqBase, sqDeep, uSqSurface.w * ( 1.0 - smoothstep( 0.0, 0.85, sqHeight01 ) ) );
	sqBase = mix( sqBase, vec3( 1.0 ), 0.1 * uSqSurface.w * smoothstep( 0.55, 1.0, sqHeight01 ) );
	// Stretched silicone carries less pigment per area.
	sqBase = mix( sqBase, vec3( 1.0 ), 0.3 * smoothstep( 0.05, 1.0, sqStrain ) * min( uSqSss.w, 1.0 ) );
	diffuseColor.rgb = sqBase;
}
`;

/** Runs after <normal_fragment_maps>: micro-grain and the iridescent colour shift. */
const FRAGMENT_SURFACE = /* glsl */ `
{
	vec3 sqViewDir = normalize( vViewPosition );
	float sqNdV = clamp( dot( normal, sqViewDir ), 0.0, 1.0 );
	float sqFresnel = pow( 1.0 - sqNdV, 3.0 );

	if ( uSqSurface.x > 0.001 ) {
		// Flocking fibres: fine normal jitter, albedo speckle and a fuzzy pale rim.
		vec3 sqGp = vSqRest * 190.0;
		float sqFade = 1.0 - smoothstep( 0.5, 2.0, length( fwidth( sqGp ) ) );
		vec3 sqGrain = vec3( sqNoise( sqGp ), sqNoise( sqGp + 17.3 ), sqNoise( sqGp - 9.1 ) ) - 0.5;
		float sqCoarse = sqNoise( vSqRest * 38.0 ) - 0.5;
		normal = normalize( normal + sqGrain * ( 0.5 * uSqSurface.x * sqFade ) );
		diffuseColor.rgb *= 1.0 + ( sqGrain.x * 0.2 * sqFade + sqCoarse * 0.07 ) * uSqSurface.x;
		diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 1.0 ), sqFresnel * 0.22 * uSqSurface.x );
		// Pressed flocking lies flat and reads slightly darker and smoother.
		diffuseColor.rgb *= 1.0 - 0.12 * sqStrain * uSqSurface.x;
		roughnessFactor = clamp( roughnessFactor - 0.12 * sqStrain * uSqSurface.x, 0.0, 1.0 );
	}

	if ( uSqSurface.z > 0.001 ) {
		// Flowing pearl film: hue follows view angle, a slow drift and the local strain.
		float sqFlow = sqNoise( vSqRest * 2.3 + vec3( 0.0, uSqTime * 0.07, 0.0 ) );
		float sqHue = sqNdV * 0.85 + sqFlow * 0.7 + vSqRest.y * 0.22 + uSqTime * 0.02 + sqStrain * 0.55;
		vec3 sqPearl = sqPalette( sqHue );
		diffuseColor.rgb = mix( diffuseColor.rgb, diffuseColor.rgb * ( 0.55 + 0.9 * sqPearl ), 0.55 * uSqSurface.z );
		sqPearlGlow = sqPearl * ( 0.22 + 0.78 * sqFresnel ) * uSqSurface.z;
	}
}
`;

/** Runs after <lights_physical_fragment>: uneven thin-film thickness for livelier iridescence. */
const FRAGMENT_IRIDESCENCE = /* glsl */ `
#ifdef USE_IRIDESCENCE
	material.iridescenceThickness *= 0.55 + 0.9 * sqNoise( vSqRest * 3.1 + vec3( uSqTime * 0.05 ) ) + 0.5 * sqStrain;
#endif
`;

/**
 * Runs after <lights_fragment_end>: subsurface scattering, thin-spot glow and
 * micro-sparkle. Everything is added as emitted light so that transmission
 * (which replaces the diffuse term) cannot wash it out.
 */
const FRAGMENT_SCATTER = /* glsl */ `
{
	vec3 sqN = geometryNormal;
	vec3 sqV = geometryViewDir;
	float sqNdV = clamp( dot( sqN, sqV ), 0.0, 1.0 );
	float sqRim = pow( 1.0 - sqNdV, 2.5 );
	vec3 sqAlbedo = material.diffuseColor;
	// Light that travelled through silicone picks up a deeper, more saturated tint.
	vec3 sqScatter = pow( sqAlbedo, vec3( 1.6 ) ) * 1.3 + vec3( 0.05, 0.02, 0.012 );
	float sqThin = clamp( 0.3 + 0.7 * smoothstep( 0.03, 0.85, sqStrain ) + 0.25 * sqRim, 0.0, 1.0 );
	vec3 sqLight = vec3( 0.0 );
	vec3 sqGlint = vec3( 0.0 );

	// Micro-flake setup (sugar crystals / pearl dust), anchored to the rest pose.
	vec3 sqCellPos = vSqRest * uSqSparkle.x;
	vec3 sqCell = floor( sqCellPos );
	vec3 sqRand = sqHash33( sqCell );
	vec3 sqRand2 = sqHash33( sqCell + 19.19 );
	float sqFlake = 0.0;
	vec3 sqFlakeN = sqN;
	if ( uSqSurface.y > 0.001 ) {
		float sqDist = length( fract( sqCellPos ) - 0.5 - ( sqRand2 - 0.5 ) * 0.45 );
		sqFlake = step( sqRand.x, uSqSparkle.y ) * smoothstep( 0.3, 0.1, sqDist );
		sqFlake *= 1.0 - smoothstep( 0.55, 1.5, length( fwidth( sqCellPos ) ) );
		sqFlakeN = normalize( sqN + ( vec3( sqRand.y, sqRand.z, sqRand2.x ) - 0.5 ) * 1.15 );
	}

	#if ( NUM_DIR_LIGHTS > 0 )
	for ( int sqI = 0; sqI < NUM_DIR_LIGHTS; sqI ++ ) {
		vec3 sqL = directionalLights[ sqI ].direction;
		vec3 sqC = directionalLights[ sqI ].color;
		float sqNdL = dot( sqN, sqL );
		// Wrap lighting: light bleeds around the terminator.
		float sqWrap = uSqSss.x * 0.5;
		float sqWrapped = clamp( ( sqNdL + sqWrap ) / ( 1.0 + sqWrap ), 0.0, 1.0 );
		sqLight += sqC * ( sqWrapped - clamp( sqNdL, 0.0, 1.0 ) ) * uSqSss.x;
		// Back transmission: looking toward the light through a thin part.
		float sqBack = pow( clamp( dot( sqV, - normalize( sqL + sqN * 0.4 ) ), 0.0, 1.0 ), 3.0 );
		sqLight += sqC * sqBack * sqThin * uSqSss.y * 1.6;
		if ( sqFlake > 0.0 ) {
			vec3 sqH = normalize( sqL + sqV );
			sqGlint += sqC * pow( clamp( dot( sqFlakeN, sqH ), 0.0, 1.0 ), 180.0 ) * 2.2;
		}
	}
	#endif

	#if defined( USE_ENVMAP ) && defined( ENVMAP_TYPE_CUBE_UV )
		vec3 sqEnvBack = getIBLIrradiance( - sqN );
		vec3 sqEnvThrough = getIBLIrradiance( - sqV );
		vec3 sqEnvFront = getIBLIrradiance( sqN );
		// Rim translucency: studio light wrapping in from behind the silhouette.
		sqLight += sqEnvBack * sqRim * uSqSss.z * 1.2;
		sqLight += sqEnvThrough * sqThin * uSqSss.y * 0.35;
		// Thin spots glow as if backlit.
		sqLight += ( sqEnvFront + sqEnvBack ) * smoothstep( 0.04, 0.9, sqStrain ) * uSqSss.w * 0.55;
		if ( sqFlake > 0.0 ) {
			vec3 sqEnvGlint = getIBLRadiance( sqV, sqFlakeN, 0.06 );
			float sqLum = dot( sqEnvGlint, vec3( 0.2126, 0.7152, 0.0722 ) );
			sqGlint += sqEnvGlint * smoothstep( 1.1, 3.2, sqLum ) * 0.9;
		}
		totalEmissiveRadiance += sqPearlGlow * sqEnvFront * RECIPROCAL_PI * 0.55;
	#else
		sqLight += ambientLightColor * ( sqRim * uSqSss.z + sqThin * uSqSss.y * 0.3 );
	#endif

	totalEmissiveRadiance += sqScatter * sqLight * RECIPROCAL_PI;

	if ( sqFlake > 0.0 ) {
		vec3 sqFlakeTint = mix( vec3( 1.0 ), sqPalette( sqRand2.y + sqNdV * 0.6 ), 0.22 + 0.6 * uSqSurface.z );
		// Flakes twinkle a little more where the skin is being worked.
		totalEmissiveRadiance += sqGlint * sqFlakeTint * sqFlake * uSqSurface.y * ( 1.0 + 0.6 * sqStrain );
	}
}
`;

function inject(source: string, anchor: string, code: string, where: 'before' | 'after'): string {
  if (!source.includes(anchor)) {
    console.warn(`SquishyMaterial: shader anchor ${anchor} not found; skipping one enhancement.`);
    return source;
  }
  return source.replace(anchor, where === 'after' ? `${anchor}\n${code}` : `${code}\n${anchor}`);
}

// ---------------------------------------------------------------------------
// Material
// ---------------------------------------------------------------------------

export class SquishyMaterial extends THREE.MeshPhysicalMaterial {
  /** Uniforms shared with the compiled program; updated in place. */
  readonly squishyUniforms = {
    uSqSecondary: { value: new THREE.Color('#ff7fa3') },
    uSqHeight: { value: 1.2 },
    uSqTime: { value: 0 },
    uSqSss: { value: new THREE.Vector4(0.5, 0.5, 0.4, 0.8) },
    uSqSurface: { value: new THREE.Vector4(0, 0.5, 0, 0.4) },
    uSqSparkle: { value: new THREE.Vector2(48, 0.3) },
  };

  private readonly options: SquishyMaterialOptions;
  private readonly primary = new THREE.Color();
  private readonly secondary = new THREE.Color();
  private readonly white = new THREE.Color(1, 1, 1);

  constructor(options: Partial<SquishyMaterialOptions> = {}) {
    super();
    this.name = 'SquishyMaterial';
    this.options = { ...DEFAULT_OPTIONS, ...options };
    this.metalness = 0;
    this.specularColor.set(0xffffff);
    this.iridescenceIOR = 1.32;
    this.iridescenceThicknessRange = [160, 520];
    this.side = THREE.FrontSide;
    this.apply();
  }

  /** Current options (a copy). */
  getOptions(): SquishyMaterialOptions {
    return { ...this.options };
  }

  /** Updates any subset of the look. Cheap; no shader recompilation for colour / slider changes. */
  setOptions(partial: Partial<SquishyMaterialOptions>): void {
    Object.assign(this.options, partial);
    this.apply();
  }

  setPreset(preset: MaterialPresetId): void {
    this.setOptions({ preset });
  }

  setColors(primaryColor: string, secondaryColor: string): void {
    this.setOptions({ primaryColor, secondaryColor });
  }

  setTranslucency(translucency: number): void {
    this.setOptions({ translucency });
  }

  setGlitterDensity(glitterDensity: number): void {
    this.setOptions({ glitterDensity });
  }

  /** Advances time-based effects (pearl flow). Call once per frame with elapsed seconds. */
  update(elapsedSeconds: number): void {
    this.squishyUniforms.uSqTime.value = elapsedSeconds % 3600;
  }

  private apply(): void {
    const options = this.options;
    const look = PRESET_LOOKS[options.preset] ?? PRESET_LOOKS['water-jelly'];
    const translucency = clamp01(options.translucency);
    const glitter = clamp01(options.glitterDensity);

    this.primary.set(options.primaryColor);
    this.secondary.set(options.secondaryColor);
    this.color.copy(this.primary);
    this.squishyUniforms.uSqSecondary.value.copy(this.secondary);
    this.squishyUniforms.uSqHeight.value = Math.max(options.shapeHeight, 0.01);

    // Less translucent silicone is frosted: rougher, with shorter light paths.
    this.roughness = Math.min(1, look.roughness + look.frosting * (1 - translucency));
    this.clearcoat = look.clearcoat;
    this.clearcoatRoughness = look.clearcoatRoughness + 0.1 * look.frosting * (1 - translucency);
    this.sheen = look.sheen;
    this.sheenRoughness = look.sheenRoughness;
    this.sheenColor.copy(this.primary).lerp(this.white, look.sheenWhiteness);
    this.transmission = look.transmissionScale * Math.pow(translucency, 1.15);
    this.ior = look.ior;
    this.thickness = look.thickness;
    // Light crossing the body picks up a deeper, more saturated version of the pigment.
    this.attenuationColor.copy(this.primary).lerp(this.secondary, 0.35);
    this.attenuationColor.getHSL(HSL);
    this.attenuationColor.setHSL(HSL.h, Math.min(1, HSL.s * 1.15 + 0.1), HSL.l * 0.9);
    this.attenuationDistance = look.thickness * (0.55 + 0.75 * translucency);
    this.specularIntensity = look.specularIntensity;
    this.iridescence = look.iridescence;
    this.envMapIntensity = look.envMapIntensity;

    const depth = 0.45 + 0.55 * translucency;
    this.squishyUniforms.uSqSss.value.set(
      look.sss[0] * (0.7 + 0.3 * translucency),
      look.sss[1] * depth,
      look.sss[2] * depth,
      look.sss[3] * (0.6 + 0.4 * translucency),
    );
    this.squishyUniforms.uSqSurface.value.set(
      look.grain,
      look.sparkle * Math.sqrt(glitter),
      look.pearl,
      look.heightTint,
    );
    this.squishyUniforms.uSqSparkle.value.set(look.sparkleScale, 0.04 + 0.5 * glitter);
  }

  override onBeforeCompile(shader: THREE.WebGLProgramParametersWithUniforms): void {
    Object.assign(shader.uniforms, this.squishyUniforms);

    let vertex = shader.vertexShader;
    vertex = inject(vertex, '#include <common>', VERTEX_PARS, 'after');
    vertex = inject(vertex, '#include <begin_vertex>', VERTEX_MAIN, 'after');
    shader.vertexShader = vertex;

    let fragment = shader.fragmentShader;
    fragment = inject(fragment, '#include <common>', FRAGMENT_PARS, 'after');
    fragment = inject(fragment, '#include <color_fragment>', FRAGMENT_COLOR, 'after');
    fragment = inject(fragment, '#include <normal_fragment_maps>', FRAGMENT_SURFACE, 'after');
    fragment = inject(fragment, '#include <lights_physical_fragment>', FRAGMENT_IRIDESCENCE, 'after');
    fragment = inject(fragment, '#include <lights_fragment_end>', FRAGMENT_SCATTER, 'after');
    shader.fragmentShader = fragment;
  }

  override customProgramCacheKey(): string {
    return 'mochipop-squishy-v1';
  }
}

/** Convenience factory mirroring `new SquishyMaterial(options)`. */
export function createSquishyMaterial(options: Partial<SquishyMaterialOptions> = {}): SquishyMaterial {
  return new SquishyMaterial(options);
}

/** Ids of every material preset, in menu order. */
export const SQUISHY_MATERIAL_PRESET_IDS: readonly MaterialPresetId[] = [
  'water-jelly',
  'mochi-cream',
  'flocked-sugar',
  'aurora-pearl',
];
