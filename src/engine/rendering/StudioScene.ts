import * as THREE from 'three';
import { TEXTURE_ASSETS, type StudioThemeId } from '../../types/squishy';

/**
 * StudioScene — the macro "Douyin studio" stage the toy sits on.
 *
 *   - WebGL2 renderer: ACES filmic tone mapping, sRGB output, soft shadows,
 *     `preserveDrawingBuffer` for snapshots, device pixel ratio capped at 2.
 *   - Procedural softbox environment (PMREM): a paned key softbox, overhead
 *     softbox, fill, two rim strips and a low front strip, so glossy silicone
 *     picks up crisp studio reflections without any HDRI file.
 *   - Cream gingham tabletop (`tableMatPattern`, with a procedural fallback
 *     while it loads) that melts into a seamless backdrop.
 *   - Contact shadow rendered inside the table shader, so it is also visible
 *     when refracted through translucent jelly. It widens and deepens as the
 *     toy is squashed and takes a tint from translucent toys.
 *   - Three lighting themes with smooth cross-fades.
 *   - Damped orbit camera: drag empty space (or right-drag anywhere), wheel or
 *     pinch to zoom.
 *
 * Add toy meshes to `toyRoot`; set `castShadow = true` on the body mesh.
 */

export interface StudioSceneOptions {
  /** Initial lighting theme. Default `cream-day`. */
  theme?: StudioThemeId;
  /** Upper bound for the device pixel ratio. Default (and maximum) 2. */
  maxPixelRatio?: number;
  /**
   * Attach built-in pointer handling for orbit / zoom. Default true.
   * A left-button drag orbits only when it starts on empty space (not on anything in `toyRoot`).
   */
  pointerOrbit?: boolean;
}

interface ThemeSpec {
  backdropTop: string;
  backdropHorizon: string;
  tableTint: string;
  keyColor: string;
  keyIntensity: number;
  fillColor: string;
  fillIntensity: number;
  rimColor: string;
  rimIntensity: number;
  hemiSky: string;
  hemiGround: string;
  hemiIntensity: number;
  /** Softbox colours used to bake the environment map. */
  envKey: string;
  envFill: string;
  envRim: string;
  envRoom: string;
  envIntensity: number;
  exposure: number;
  /** Colour of the contact shadow under an opaque toy. */
  shadowColor: string;
}

const THEMES: Record<StudioThemeId, ThemeSpec> = {
  'cream-day': {
    backdropTop: '#fff8ee',
    backdropHorizon: '#fbe9d7',
    tableTint: '#fffaf3',
    keyColor: '#fff4e6',
    keyIntensity: 1.35,
    fillColor: '#e6f0ff',
    fillIntensity: 0.55,
    rimColor: '#ffffff',
    rimIntensity: 1.5,
    hemiSky: '#fffaf2',
    hemiGround: '#f3dcc4',
    hemiIntensity: 0.3,
    envKey: '#fff6ea',
    envFill: '#eaf2ff',
    envRim: '#ffffff',
    envRoom: '#d9cbbd',
    envIntensity: 1.0,
    exposure: 1.02,
    shadowColor: '#b08e78',
  },
  'peach-sunset': {
    backdropTop: '#ffe1cf',
    backdropHorizon: '#ffc4a8',
    tableTint: '#ffeadb',
    keyColor: '#ffd7b0',
    keyIntensity: 1.45,
    fillColor: '#d6c4ff',
    fillIntensity: 0.6,
    rimColor: '#ffa4bd',
    rimIntensity: 2.0,
    hemiSky: '#ffe3d0',
    hemiGround: '#f0b596',
    hemiIntensity: 0.3,
    envKey: '#ffdcb8',
    envFill: '#d9c8ff',
    envRim: '#ffb0c4',
    envRoom: '#d3a892',
    envIntensity: 1.0,
    exposure: 1.0,
    shadowColor: '#a8684f',
  },
  'lavender-dream': {
    backdropTop: '#efe6ff',
    backdropHorizon: '#d8caff',
    tableTint: '#f3ecff',
    keyColor: '#fbf0ff',
    keyIntensity: 1.3,
    fillColor: '#ffc2e8',
    fillIntensity: 0.65,
    rimColor: '#a6e0ff',
    rimIntensity: 2.0,
    hemiSky: '#f1e8ff',
    hemiGround: '#c2b0ee',
    hemiIntensity: 0.3,
    envKey: '#f8eeff',
    envFill: '#ffc8ea',
    envRim: '#b4e4ff',
    envRoom: '#b9add6',
    envIntensity: 1.0,
    exposure: 1.0,
    shadowColor: '#7a68a8',
  },
};

/** Colour fields of a theme, kept as live `THREE.Color`s so themes can cross-fade. */
type ThemeColorKey =
  | 'backdropTop' | 'backdropHorizon' | 'tableTint' | 'keyColor' | 'fillColor' | 'rimColor'
  | 'hemiSky' | 'hemiGround' | 'shadowColor';
type ThemeNumberKey =
  | 'keyIntensity' | 'fillIntensity' | 'rimIntensity' | 'hemiIntensity' | 'envIntensity' | 'exposure';

const THEME_COLOR_KEYS: ThemeColorKey[] = [
  'backdropTop', 'backdropHorizon', 'tableTint', 'keyColor', 'fillColor', 'rimColor',
  'hemiSky', 'hemiGround', 'shadowColor',
];
const THEME_NUMBER_KEYS: ThemeNumberKey[] = [
  'keyIntensity', 'fillIntensity', 'rimIntensity', 'hemiIntensity', 'envIntensity', 'exposure',
];

type LiveTheme = Record<ThemeColorKey, THREE.Color> & Record<ThemeNumberKey, number>;

function makeLiveTheme(spec: ThemeSpec): LiveTheme {
  const live = {} as LiveTheme;
  for (const key of THEME_COLOR_KEYS) live[key] = new THREE.Color(spec[key]);
  for (const key of THEME_NUMBER_KEYS) live[key] = spec[key];
  return live;
}

const TABLE_SIZE = 70;
/** World size of one repeat of the table pattern. */
const TABLE_TILE = 2.6;
const MIN_POLAR = 0.22;
const MAX_POLAR = 1.47;
const MIN_ZOOM = 0.58;
const MAX_ZOOM = 2.1;

const WHITE = new THREE.Color(1, 1, 1);

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

// ---------------------------------------------------------------------------
// Procedural softbox environment
// ---------------------------------------------------------------------------

/** Overall radiance scale of the baked studio; balances reflections against diffuse fill. */
const ENV_GAIN = 0.3;

function emissive(color: string, intensity: number): THREE.MeshBasicMaterial {
  const material = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, toneMapped: false });
  material.color.set(color).multiplyScalar(intensity * ENV_GAIN);
  return material;
}

/** Builds the softbox room that is baked into the PMREM environment. */
function buildSoftboxRoom(spec: ThemeSpec): THREE.Scene {
  const room = new THREE.Scene();

  // Walls: a soft vertical gradient, brighter overhead, table-coloured below.
  const shell = new THREE.SphereGeometry(30, 48, 24);
  const position = shell.getAttribute('position');
  const colors = new Float32Array(position.count * 3);
  const wall = new THREE.Color(spec.envRoom).multiplyScalar(0.9 * ENV_GAIN);
  const floor = new THREE.Color(spec.tableTint).multiplyScalar(1.3 * ENV_GAIN);
  const ceiling = new THREE.Color(spec.envKey).multiplyScalar(1.8 * ENV_GAIN);
  const mixed = new THREE.Color();
  for (let i = 0; i < position.count; i++) {
    const h = position.getY(i) / 30;
    if (h < 0) mixed.copy(wall).lerp(floor, Math.min(1, -h * 3));
    else mixed.copy(wall).lerp(ceiling, Math.pow(h, 1.5));
    mixed.toArray(colors, i * 3);
  }
  shell.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  room.add(new THREE.Mesh(shell, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide, toneMapped: false })));

  const panel = new THREE.PlaneGeometry(1, 1);
  const addPanel = (
    material: THREE.Material,
    x: number, y: number, z: number,
    width: number, height: number,
    parent: THREE.Object3D = room,
  ): THREE.Mesh => {
    const mesh = new THREE.Mesh(panel, material);
    mesh.position.set(x, y, z);
    mesh.scale.set(width, height, 1);
    parent.add(mesh);
    return mesh;
  };

  // Key softbox: four panes with thin gaps, the classic "window" highlight.
  const key = new THREE.Group();
  key.position.set(-7.5, 9.5, 7);
  key.lookAt(0, 0.6, 0);
  const keyMaterial = emissive(spec.envKey, 42);
  for (const px of [-1, 1]) {
    for (const py of [-1, 1]) addPanel(keyMaterial, px * 1.48, py * 1.48, 0, 2.7, 2.7, key);
  }
  room.add(key);

  // Large overhead softbox: broad, even top light.
  const top = addPanel(emissive(spec.envKey, 6.5), 1.5, 13, -1, 9, 7);
  top.lookAt(0, 0, 0);

  // Fill from camera right, tinted.
  const fill = addPanel(emissive(spec.envFill, 4.2), 11, 4.5, 4, 6, 8);
  fill.lookAt(0, 1, 0);

  // Two tall rim strips behind the toy for bright edge lines.
  const rimMaterial = emissive(spec.envRim, 30);
  addPanel(rimMaterial, -6.5, 5, -10, 1.5, 9).lookAt(0, 1, 0);
  addPanel(rimMaterial, 7.5, 5.5, -9, 1.5, 9).lookAt(0, 1, 0);

  // Low front strip: a thin highlight along the lower curve of the toy.
  addPanel(emissive(spec.envKey, 3.2), 0, 1.6, 12, 9, 1.3).lookAt(0, 1, 0);

  return room;
}

function disposeScene(scene: THREE.Scene): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  scene.traverse((object) => {
    const mesh = object as THREE.Mesh;
    if (!mesh.isMesh) return;
    geometries.add(mesh.geometry);
    for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) materials.add(material);
  });
  geometries.forEach((geometry) => geometry.dispose());
  materials.forEach((material) => material.dispose());
}

// ---------------------------------------------------------------------------
// Table
// ---------------------------------------------------------------------------

/** Soft gingham drawn on a canvas; shown until (or instead of) the real table texture. */
function createFallbackTableTexture(): THREE.Texture | null {
  if (typeof document === 'undefined') return null;
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const context = canvas.getContext('2d');
  if (!context) return null;
  context.fillStyle = '#fffaf0';
  context.fillRect(0, 0, size, size);
  context.fillStyle = 'rgba(240, 214, 180, 0.42)';
  const band = size / 4;
  for (let i = 0; i < 4; i += 2) {
    context.fillRect(i * band, 0, band, size);
    context.fillRect(0, i * band, size, band);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function configureTableTexture(texture: THREE.Texture, anisotropy: number): void {
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(TABLE_SIZE / TABLE_TILE, TABLE_SIZE / TABLE_TILE);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = anisotropy;
  texture.needsUpdate = true;
}

const TABLE_FRAGMENT_PARS = /* glsl */ `
uniform vec3 uStudioHorizon;
uniform vec2 uStudioFade;
uniform vec4 uStudioShadow;      // xy: centre (world xz), z: radius, w: strength
uniform vec3 uStudioShadowColor;
uniform float uStudioShadowSoftness;
varying vec3 vStudioWorld;
`;

/** Contact shadow: a tight dark core under the toy plus a wide soft penumbra. */
const TABLE_FRAGMENT_SHADOW = /* glsl */ `
{
	float sqR = length( vStudioWorld.xz - uStudioShadow.xy ) / max( uStudioShadow.z, 0.001 );
	float sqCore = 1.0 - smoothstep( 0.7 - 0.3 * uStudioShadowSoftness, 1.36 + 0.2 * uStudioShadowSoftness, sqR );
	float sqPenumbra = exp( - sqR * sqR * 0.5 );
	float sqOcclusion = clamp( uStudioShadow.w * ( 0.55 * sqCore + 0.45 * sqPenumbra ), 0.0, 1.0 );
	outgoingLight *= mix( vec3( 1.0 ), uStudioShadowColor, sqOcclusion );
}
`;

/** Melts the far table into the backdrop (in display space, so it matches the dome exactly). */
const TABLE_FRAGMENT_FADE = /* glsl */ `
{
	float sqFade = smoothstep( uStudioFade.x, uStudioFade.y, length( vStudioWorld.xz ) );
	gl_FragColor.rgb = mix( gl_FragColor.rgb, linearToOutputTexel( vec4( uStudioHorizon, 1.0 ) ).rgb, sqFade );
}
`;

const BACKDROP_VERTEX = /* glsl */ `
varying vec3 vDirection;
void main() {
	vDirection = normalize( position );
	vec4 mvPosition = viewMatrix * vec4( cameraPosition + position, 1.0 );
	gl_Position = projectionMatrix * mvPosition;
}
`;

const BACKDROP_FRAGMENT = /* glsl */ `
uniform vec3 uTop;
uniform vec3 uHorizon;
varying vec3 vDirection;
void main() {
	float h = normalize( vDirection ).y;
	vec3 color = mix( uHorizon, uTop, smoothstep( 0.0, 0.6, h ) );
	gl_FragColor = linearToOutputTexel( vec4( color, 1.0 ) );
}
`;

// ---------------------------------------------------------------------------
// StudioScene
// ---------------------------------------------------------------------------

/** What the contact shadow needs to know about the toy each frame. */
export interface ContactShadowState {
  /** World-space centre of the toy footprint. Default 0, 0. */
  x?: number;
  z?: number;
  /** Footprint radius at rest in world units (e.g. `bundle.boundingRadius`). */
  radius: number;
  /** `solver.getContactSpread()`: widens the shadow as the toy flattens. */
  spread?: number;
  /** `solver.getGlobalDeformation()`: deepens the shadow while the toy is pressed. */
  deformation?: number;
  /** Height the toy floats above the table (demold animation): widens and fades the shadow. */
  lift?: number;
  /** 0..1 overall shadow opacity. Default 1. */
  opacity?: number;
}

export interface OrbitState {
  /** Radians around the toy; 0 looks at its front (+Z). */
  azimuth: number;
  /** Radians from straight above. */
  polar: number;
  /** Distance multiplier; 1 is the default framing, smaller is closer. */
  zoom: number;
}

const DEFAULT_ORBIT: OrbitState = { azimuth: 0, polar: 1.1, zoom: 1 };

export class StudioScene {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(32, 1, 0.1, 200);
  /** Parent for the toy, its decals and inclusions. Sits at the table origin. */
  readonly toyRoot = new THREE.Group();
  /** The canvas. Attach toy interaction listeners here. */
  readonly domElement: HTMLCanvasElement;

  private readonly container: HTMLElement;
  private readonly maxPixelRatio: number;
  private readonly resizeObserver: ResizeObserver | null = null;
  private width = 1;
  private height = 1;

  // Theme
  private themeId: StudioThemeId;
  private readonly live: LiveTheme;
  private targetSpec: ThemeSpec;
  private readonly pmrem: THREE.PMREMGenerator;
  private readonly environments = new Map<ThemeSpec, THREE.WebGLRenderTarget>();

  // Lights
  private readonly keyLight = new THREE.DirectionalLight(0xffffff, 2);
  private readonly fillLight = new THREE.DirectionalLight(0xffffff, 0.5);
  private readonly rimLight = new THREE.DirectionalLight(0xffffff, 1.5);
  private readonly hemiLight = new THREE.HemisphereLight(0xffffff, 0xffffff, 0.3);

  // Table and backdrop
  private readonly tableMaterial: THREE.MeshStandardMaterial;
  private readonly tableUniforms = {
    uStudioHorizon: { value: new THREE.Color() },
    uStudioFade: { value: new THREE.Vector2(7.5, 21) },
    uStudioShadow: { value: new THREE.Vector4(0, 0, 1.2, 0) },
    uStudioShadowColor: { value: new THREE.Color(0.6, 0.5, 0.45) },
    uStudioShadowSoftness: { value: 0 },
  };
  private readonly backdropUniforms = {
    uTop: { value: new THREE.Color() },
    uHorizon: { value: new THREE.Color() },
  };
  private fallbackTableTexture: THREE.Texture | null = null;
  private tableTexture: THREE.Texture | null = null;

  // Contact shadow
  private readonly shadowTint = new THREE.Color(1, 1, 1);
  private shadowTranslucency = 0;
  private shadowOpacity = 1;
  private readonly scratchColor = new THREE.Color();

  // Orbit camera
  private readonly orbitTarget = new THREE.Vector3(0, 0.62, 0);
  private readonly orbit: OrbitState = { ...DEFAULT_ORBIT };
  private readonly orbitGoal: OrbitState = { ...DEFAULT_ORBIT };
  private orbitPointerId: number | null = null;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private lastPointerTime = 0;
  private frameRadius = 1.25;
  private screenOffsetX = 0;
  private screenOffsetY = 0;
  private toyHitTest: ((clientX: number, clientY: number) => boolean) | null = null;
  private flingAzimuth = 0;
  private flingPolar = 0;
  private readonly touches = new Map<number, { x: number; y: number }>();
  private pinchDistance = 0;
  private pointerOrbitEnabled: boolean;

  // Picking helpers
  private readonly raycaster = new THREE.Raycaster();
  private readonly ndc = new THREE.Vector2();
  private readonly plane = new THREE.Plane();
  private readonly planeNormal = new THREE.Vector3();
  private readonly hits: THREE.Intersection[] = [];

  private disposed = false;

  constructor(container: HTMLElement, options: StudioSceneOptions = {}) {
    this.container = container;
    this.maxPixelRatio = clamp(options.maxPixelRatio ?? 2, 0.5, 2);
    this.pointerOrbitEnabled = options.pointerOrbit ?? true;
    this.themeId = options.theme ?? 'cream-day';
    this.targetSpec = THEMES[this.themeId];
    this.live = makeLiveTheme(this.targetSpec);

    // Three.js r176 creates a WebGL2 context; it throws if WebGL2 is unavailable.
    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: false,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = this.live.exposure;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.VSMShadowMap;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, this.maxPixelRatio));
    this.renderer = renderer;
    this.domElement = renderer.domElement;
    this.domElement.style.display = 'block';
    this.domElement.style.width = '100%';
    this.domElement.style.height = '100%';
    this.domElement.style.touchAction = 'none';
    container.appendChild(this.domElement);

    this.pmrem = new THREE.PMREMGenerator(renderer);
    this.bakeEnvironment(this.targetSpec);

    // Backdrop dome: follows the camera, never tone-mapped, so it matches the theme colours exactly.
    const backdrop = new THREE.Mesh(
      new THREE.SphereGeometry(90, 32, 16),
      new THREE.ShaderMaterial({
        uniforms: this.backdropUniforms,
        vertexShader: BACKDROP_VERTEX,
        fragmentShader: BACKDROP_FRAGMENT,
        side: THREE.BackSide,
        depthWrite: false,
        depthTest: false,
        toneMapped: false,
      }),
    );
    backdrop.name = 'studio-backdrop';
    backdrop.renderOrder = -100;
    backdrop.frustumCulled = false;
    this.scene.add(backdrop);

    // Tabletop.
    this.fallbackTableTexture = createFallbackTableTexture();
    const anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    if (this.fallbackTableTexture) configureTableTexture(this.fallbackTableTexture, anisotropy);
    this.tableMaterial = new THREE.MeshStandardMaterial({
      color: this.live.tableTint,
      map: this.fallbackTableTexture,
      roughness: 0.86,
      metalness: 0,
      envMapIntensity: 0.55,
    });
    this.tableMaterial.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, this.tableUniforms);
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vStudioWorld;')
        .replace(
          '#include <project_vertex>',
          '#include <project_vertex>\nvStudioWorld = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;',
        );
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>\n${TABLE_FRAGMENT_PARS}`)
        .replace('#include <opaque_fragment>', `${TABLE_FRAGMENT_SHADOW}\n#include <opaque_fragment>`)
        .replace('#include <colorspace_fragment>', `#include <colorspace_fragment>\n${TABLE_FRAGMENT_FADE}`);
    };
    const table = new THREE.Mesh(new THREE.PlaneGeometry(TABLE_SIZE, TABLE_SIZE), this.tableMaterial);
    table.name = 'studio-table';
    table.rotation.x = -Math.PI / 2;
    table.receiveShadow = true;
    this.scene.add(table);

    new THREE.TextureLoader().load(
      TEXTURE_ASSETS.tableMatPattern,
      (texture) => {
        if (this.disposed) {
          texture.dispose();
          return;
        }
        configureTableTexture(texture, anisotropy);
        this.tableTexture = texture;
        this.tableMaterial.map = texture;
        this.tableMaterial.needsUpdate = true;
      },
      undefined,
      () => {
        // Keep the procedural gingham.
      },
    );

    // Lights mirror the softboxes of the environment so highlights and shading agree.
    this.keyLight.position.set(-4.4, 7.2, 4.6);
    this.keyLight.castShadow = true;
    this.keyLight.shadow.mapSize.set(1024, 1024);
    this.keyLight.shadow.camera.left = -3.4;
    this.keyLight.shadow.camera.right = 3.4;
    this.keyLight.shadow.camera.top = 3.4;
    this.keyLight.shadow.camera.bottom = -3.4;
    this.keyLight.shadow.camera.near = 1;
    this.keyLight.shadow.camera.far = 22;
    this.keyLight.shadow.radius = 7;
    this.keyLight.shadow.blurSamples = 16;
    this.keyLight.shadow.bias = -0.0004;
    this.fillLight.position.set(6.5, 3, 3.2);
    this.rimLight.position.set(-2.5, 4.2, -7);
    this.scene.add(this.keyLight, this.keyLight.target, this.fillLight, this.rimLight, this.hemiLight);

    this.scene.add(this.toyRoot);
    this.applyLiveTheme();
    this.applyShadowLook();

    this.domElement.addEventListener('pointerdown', this.onPointerDown);
    this.domElement.addEventListener('pointermove', this.onPointerMove);
    this.domElement.addEventListener('pointerup', this.onPointerUp);
    this.domElement.addEventListener('pointercancel', this.onPointerUp);
    this.domElement.addEventListener('wheel', this.onWheel, { passive: false });
    this.domElement.addEventListener('contextmenu', this.onContextMenu);

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.resize());
      this.resizeObserver.observe(container);
    }
    this.resize();
    this.placeCamera();
  }

  // -------------------------------------------------------------------------
  // Frame loop
  // -------------------------------------------------------------------------

  /** Advances camera damping and theme cross-fades. Call once per frame before `render()`. */
  update(dt: number): void {
    const delta = clamp(dt, 0, 0.1);

    // Camera: fling inertia, then critically damped follow.
    if (this.orbitPointerId === null) {
      this.orbitGoal.azimuth += this.flingAzimuth * delta;
      this.orbitGoal.polar = clamp(this.orbitGoal.polar + this.flingPolar * delta, MIN_POLAR, MAX_POLAR);
      const decay = Math.exp(-delta * 5);
      this.flingAzimuth *= decay;
      this.flingPolar *= decay;
    }
    const follow = 1 - Math.exp(-delta * 11);
    this.orbit.azimuth += (this.orbitGoal.azimuth - this.orbit.azimuth) * follow;
    this.orbit.polar += (this.orbitGoal.polar - this.orbit.polar) * follow;
    this.orbit.zoom += (this.orbitGoal.zoom - this.orbit.zoom) * follow;
    this.placeCamera();

    // Theme cross-fade.
    const blend = 1 - Math.exp(-delta * 4.5);
    for (const key of THEME_COLOR_KEYS) this.live[key].lerp(this.scratchColor.set(this.targetSpec[key]), blend);
    for (const key of THEME_NUMBER_KEYS) this.live[key] += (this.targetSpec[key] - this.live[key]) * blend;
    this.applyLiveTheme();
    this.applyShadowLook();
  }

  render(): void {
    if (this.disposed) return;
    this.renderer.render(this.scene, this.camera);
  }

  /** Re-reads the container size. Called automatically when the container resizes. */
  resize(): void {
    const width = Math.max(1, Math.floor(this.container.clientWidth));
    const height = Math.max(1, Math.floor(this.container.clientHeight));
    this.width = width;
    this.height = height;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, this.maxPixelRatio));
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.applyScreenOffset();
    this.camera.updateProjectionMatrix();
    this.placeCamera();
  }

  /** Renders a fresh frame and returns it as a data URL (null if the canvas cannot be read). */
  captureSnapshot(mimeType = 'image/png', quality?: number): string | null {
    try {
      this.render();
      return this.domElement.toDataURL(mimeType, quality);
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Themes
  // -------------------------------------------------------------------------

  /** Switches the lighting theme. Lights and colours cross-fade over about half a second. */
  setTheme(theme: StudioThemeId): void {
    if (theme === this.themeId || !THEMES[theme]) return;
    this.themeId = theme;
    this.targetSpec = THEMES[theme];
    this.bakeEnvironment(this.targetSpec);
  }

  getTheme(): StudioThemeId {
    return this.themeId;
  }

  /** Bakes (or reuses) the softbox environment for a theme and makes it current. */
  private bakeEnvironment(spec: ThemeSpec): void {
    let target = this.environments.get(spec);
    if (!target) {
      const room = buildSoftboxRoom(spec);
      target = this.pmrem.fromScene(room, 0.03, 0.1, 100);
      disposeScene(room);
      this.environments.set(spec, target);
    }
    this.scene.environment = target.texture;
  }

  private applyLiveTheme(): void {
    const live = this.live;
    this.keyLight.color.copy(live.keyColor);
    this.keyLight.intensity = live.keyIntensity;
    this.fillLight.color.copy(live.fillColor);
    this.fillLight.intensity = live.fillIntensity;
    this.rimLight.color.copy(live.rimColor);
    this.rimLight.intensity = live.rimIntensity;
    this.hemiLight.color.copy(live.hemiSky);
    this.hemiLight.groundColor.copy(live.hemiGround);
    this.hemiLight.intensity = live.hemiIntensity;
    this.scene.environmentIntensity = live.envIntensity;
    this.renderer.toneMappingExposure = live.exposure;
    this.tableMaterial.color.copy(live.tableTint);
    this.tableUniforms.uStudioHorizon.value.copy(live.backdropHorizon);
    this.backdropUniforms.uTop.value.copy(live.backdropTop);
    this.backdropUniforms.uHorizon.value.copy(live.backdropHorizon);
    this.renderer.setClearColor(live.backdropHorizon, 1);
  }

  // -------------------------------------------------------------------------
  // Contact shadow
  // -------------------------------------------------------------------------

  /**
   * Updates the soft contact shadow under the toy. Call every frame, e.g.
   * `studio.setContactShadow({ radius: bundle.boundingRadius, spread: solver.getContactSpread(), deformation: solver.getGlobalDeformation() })`.
   */
  setContactShadow(state: ContactShadowState): void {
    const lift = Math.max(0, state.lift ?? 0);
    const spread = clamp(state.spread ?? 0, -0.3, 1);
    const deformation = clamp(state.deformation ?? 0, 0, 1);
    const radius = Math.max(0.05, state.radius) * 1.06 * (1 + spread * 0.9) * (1 + lift * 0.45);
    this.shadowOpacity = (clamp(state.opacity ?? 1, 0, 1) * (0.74 + 0.22 * deformation)) / (1 + lift * 1.5);
    this.tableUniforms.uStudioShadow.value.set((state.x ?? 0) + radius * 0.1, (state.z ?? 0) - radius * 0.08, radius, 0);
    this.tableUniforms.uStudioShadowSoftness.value = clamp(lift * 1.2, 0, 1);
    this.applyShadowLook();
  }

  /**
   * Tells the shadow what the toy looks like: clear jelly throws a lighter,
   * coloured shadow, opaque mochi a darker neutral one.
   */
  setShadowTint(color: THREE.ColorRepresentation, translucency: number): void {
    this.shadowTint.set(color);
    this.shadowTranslucency = clamp(translucency, 0, 1);
    this.applyShadowLook();
  }

  private applyShadowLook(): void {
    const t = this.shadowTranslucency;
    // Light passing through tinted jelly lands on the table as a soft colour pool.
    const pool = this.scratchColor.copy(this.shadowTint).multiplyScalar(0.78);
    this.tableUniforms.uStudioShadowColor.value.copy(this.live.shadowColor).lerp(pool, t * 0.72);
    this.tableUniforms.uStudioShadow.value.w = this.shadowOpacity * (1 - 0.18 * t);
    this.keyLight.shadow.intensity = 0.62 - 0.4 * t;
  }

  // -------------------------------------------------------------------------
  // Orbit camera
  // -------------------------------------------------------------------------

  /** Frames a toy of the given size: sets the look-at height and base camera distance. */
  frameToy(boundingRadius: number, height: number): void {
    this.frameRadius = Math.max(0.3, boundingRadius);
    this.orbitTarget.set(0, Math.max(0.2, height * 0.42), 0);
    this.placeCamera();
  }

  /**
   * Shifts the toy on screen without changing perspective, as fractions of the
   * viewport (e.g. `(0, 0.08)` moves it up to clear a bottom drawer).
   */
  setScreenOffset(x: number, y: number): void {
    this.screenOffsetX = clamp(x, -0.5, 0.5);
    this.screenOffsetY = clamp(y, -0.5, 0.5);
    this.applyScreenOffset();
  }

  getOrbit(): OrbitState {
    return { ...this.orbit };
  }

  /** Moves the camera goal; the camera eases there. Pass `immediate` to jump. */
  setOrbit(partial: Partial<OrbitState>, immediate = false): void {
    if (partial.azimuth !== undefined) this.orbitGoal.azimuth = partial.azimuth;
    if (partial.polar !== undefined) this.orbitGoal.polar = clamp(partial.polar, MIN_POLAR, MAX_POLAR);
    if (partial.zoom !== undefined) this.orbitGoal.zoom = clamp(partial.zoom, MIN_ZOOM, MAX_ZOOM);
    this.flingAzimuth = this.flingPolar = 0;
    if (immediate) {
      Object.assign(this.orbit, this.orbitGoal);
      this.placeCamera();
    }
  }

  /** Eases the camera back to the default three-quarter view (taking the shortest way round). */
  resetCamera(): void {
    const turns = Math.round(this.orbit.azimuth / (Math.PI * 2));
    this.setOrbit({ ...DEFAULT_ORBIT, azimuth: DEFAULT_ORBIT.azimuth + turns * Math.PI * 2 });
  }

  /** Enables or disables the built-in pointer orbit / zoom handling. */
  setPointerOrbitEnabled(enabled: boolean): void {
    this.pointerOrbitEnabled = enabled;
    if (!enabled) this.endOrbit();
  }

  /** True while the user is orbiting or pinch-zooming; toy tools should stand down. */
  isOrbiting(): boolean {
    return this.orbitPointerId !== null || this.touches.size >= 2;
  }

  /**
   * Overrides how a left-button press is classified. Return true if the press
   * landed on the toy (so it should squish, not orbit). Default: raycast `toyRoot`.
   */
  setToyHitTest(test: ((clientX: number, clientY: number) => boolean) | null): void {
    this.toyHitTest = test;
  }

  private placeCamera(): void {
    const halfFov = THREE.MathUtils.degToRad(this.camera.fov * 0.5);
    // Keep the whole toy in frame on narrow (portrait) screens.
    const fitWidth = (this.frameRadius * 1.42) / (Math.tan(halfFov) * this.camera.aspect);
    const fitHeight = (this.frameRadius * 1.5) / Math.tan(halfFov);
    const distance = Math.max(6.6, fitWidth, fitHeight) * this.orbit.zoom;
    const sinPolar = Math.sin(this.orbit.polar);
    this.camera.position.set(
      this.orbitTarget.x + distance * sinPolar * Math.sin(this.orbit.azimuth),
      this.orbitTarget.y + distance * Math.cos(this.orbit.polar),
      this.orbitTarget.z + distance * sinPolar * Math.cos(this.orbit.azimuth),
    );
    this.camera.lookAt(this.orbitTarget);
    this.camera.updateMatrixWorld();
  }

  private applyScreenOffset(): void {
    if (this.screenOffsetX === 0 && this.screenOffsetY === 0) {
      this.camera.clearViewOffset();
    } else {
      this.camera.setViewOffset(
        this.width, this.height,
        -this.screenOffsetX * this.width, this.screenOffsetY * this.height,
        this.width, this.height,
      );
    }
  }

  private endOrbit(): void {
    if (this.orbitPointerId !== null) {
      try {
        this.domElement.releasePointerCapture(this.orbitPointerId);
      } catch {
        // The pointer may already be gone.
      }
    }
    this.orbitPointerId = null;
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (event.pointerType === 'touch') {
      this.touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (this.touches.size === 2 && this.pointerOrbitEnabled) {
        // Second finger: pinch-zoom takes over from any one-finger orbit.
        this.endOrbit();
        this.flingAzimuth = this.flingPolar = 0;
        this.pinchDistance = this.touchSpan();
        return;
      }
    }
    if (!this.pointerOrbitEnabled || this.orbitPointerId !== null || this.touches.size >= 2) return;
    const rightButton = event.button === 2;
    if (!rightButton) {
      if (event.button !== 0) return;
      const onToy = this.toyHitTest
        ? this.toyHitTest(event.clientX, event.clientY)
        : this.pickToy(event.clientX, event.clientY) !== null;
      if (onToy) return;
    }
    this.orbitPointerId = event.pointerId;
    this.lastPointerX = event.clientX;
    this.lastPointerY = event.clientY;
    this.lastPointerTime = event.timeStamp;
    this.flingAzimuth = this.flingPolar = 0;
    try {
      this.domElement.setPointerCapture(event.pointerId);
    } catch {
      // Capture is a nicety; orbit still works without it.
    }
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    const touch = this.touches.get(event.pointerId);
    if (touch) {
      touch.x = event.clientX;
      touch.y = event.clientY;
      if (this.touches.size >= 2 && this.pointerOrbitEnabled) {
        const span = this.touchSpan();
        if (this.pinchDistance > 0 && span > 0) {
          this.orbitGoal.zoom = clamp(this.orbitGoal.zoom * (this.pinchDistance / span), MIN_ZOOM, MAX_ZOOM);
        }
        this.pinchDistance = span;
        return;
      }
    }
    if (event.pointerId !== this.orbitPointerId) return;
    const dx = event.clientX - this.lastPointerX;
    const dy = event.clientY - this.lastPointerY;
    const dt = Math.max((event.timeStamp - this.lastPointerTime) / 1000, 1 / 240);
    this.lastPointerX = event.clientX;
    this.lastPointerY = event.clientY;
    this.lastPointerTime = event.timeStamp;
    // A full swipe across the shorter side turns the toy about 200 degrees.
    const speed = 3.5 / Math.min(this.width, this.height);
    const dAzimuth = -dx * speed;
    const dPolar = -dy * speed;
    this.orbitGoal.azimuth += dAzimuth;
    this.orbitGoal.polar = clamp(this.orbitGoal.polar + dPolar, MIN_POLAR, MAX_POLAR);
    this.flingAzimuth = this.flingAzimuth * 0.6 + (dAzimuth / dt) * 0.4;
    this.flingPolar = this.flingPolar * 0.6 + (dPolar / dt) * 0.4;
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    this.touches.delete(event.pointerId);
    if (this.touches.size < 2) this.pinchDistance = 0;
    if (event.pointerId !== this.orbitPointerId) return;
    // No fling if the pointer rested before letting go.
    if (event.timeStamp - this.lastPointerTime > 90) this.flingAzimuth = this.flingPolar = 0;
    this.flingAzimuth = clamp(this.flingAzimuth, -7, 7);
    this.flingPolar = clamp(this.flingPolar, -3, 3);
    this.endOrbit();
  };

  private readonly onWheel = (event: WheelEvent): void => {
    if (!this.pointerOrbitEnabled) return;
    event.preventDefault();
    const pixels = event.deltaMode === 1 ? event.deltaY * 32 : event.deltaMode === 2 ? event.deltaY * 400 : event.deltaY;
    this.orbitGoal.zoom = clamp(this.orbitGoal.zoom * Math.exp(clamp(pixels, -240, 240) * 0.0012), MIN_ZOOM, MAX_ZOOM);
  };

  private readonly onContextMenu = (event: Event): void => {
    if (this.pointerOrbitEnabled) event.preventDefault();
  };

  private touchSpan(): number {
    const points = [...this.touches.values()];
    if (points.length < 2) return 0;
    return Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
  }

  // -------------------------------------------------------------------------
  // Picking helpers
  // -------------------------------------------------------------------------

  /** Aims the shared raycaster through a client-space point and returns its world-space ray. */
  getPointerRay(clientX: number, clientY: number): THREE.Ray {
    const rect = this.domElement.getBoundingClientRect();
    this.ndc.set(
      ((clientX - rect.left) / Math.max(rect.width, 1)) * 2 - 1,
      -((clientY - rect.top) / Math.max(rect.height, 1)) * 2 + 1,
    );
    this.raycaster.setFromCamera(this.ndc, this.camera);
    return this.raycaster.ray;
  }

  /**
   * Nearest visible mesh hit under a client-space point, searching `target`
   * (default `toyRoot`) recursively. Returns null when nothing is hit.
   */
  pickToy(clientX: number, clientY: number, target: THREE.Object3D = this.toyRoot): THREE.Intersection | null {
    this.getPointerRay(clientX, clientY);
    this.hits.length = 0;
    this.raycaster.intersectObject(target, true, this.hits);
    for (const hit of this.hits) {
      const mesh = hit.object as THREE.Mesh;
      if (!mesh.isMesh) continue;
      let visible = true;
      for (let node: THREE.Object3D | null = mesh; node; node = node.parent) {
        if (!node.visible) {
          visible = false;
          break;
        }
      }
      if (visible) return hit;
    }
    return null;
  }

  /**
   * Intersects the pointer ray with a camera-facing plane through `worldPoint`
   * (the natural drag surface for the stretch tool). Returns `out`, or null if the ray misses.
   */
  intersectViewPlane(clientX: number, clientY: number, worldPoint: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 | null {
    const ray = this.getPointerRay(clientX, clientY);
    this.camera.getWorldDirection(this.planeNormal);
    this.plane.setFromNormalAndCoplanarPoint(this.planeNormal, worldPoint);
    return ray.intersectPlane(this.plane, out);
  }

  // -------------------------------------------------------------------------
  // Teardown
  // -------------------------------------------------------------------------

  /** Removes listeners, frees GPU resources and detaches the canvas. Toy meshes in `toyRoot` are left to their owner. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.resizeObserver?.disconnect();
    this.endOrbit();
    this.domElement.removeEventListener('pointerdown', this.onPointerDown);
    this.domElement.removeEventListener('pointermove', this.onPointerMove);
    this.domElement.removeEventListener('pointerup', this.onPointerUp);
    this.domElement.removeEventListener('pointercancel', this.onPointerUp);
    this.domElement.removeEventListener('wheel', this.onWheel);
    this.domElement.removeEventListener('contextmenu', this.onContextMenu);

    this.scene.remove(this.toyRoot);
    this.scene.environment = null;
    this.scene.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.geometry.dispose();
      for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) material.dispose();
    });
    this.keyLight.shadow.map?.dispose();
    this.fallbackTableTexture?.dispose();
    this.tableTexture?.dispose();
    this.environments.forEach((target) => target.dispose());
    this.environments.clear();
    this.pmrem.dispose();
    this.renderer.dispose();
    this.domElement.remove();
  }
}

/** Ids of every studio theme, in menu order. */
export const STUDIO_THEME_IDS: readonly StudioThemeId[] = ['cream-day', 'peach-sunset', 'lavender-dream'];
