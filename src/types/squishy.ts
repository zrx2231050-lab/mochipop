export type SquishyShapeId =
  | 'cat-paw'
  | 'capybara'
  | 'cheese-toast'
  | 'strawberry-mochi'
  | 'nebula-pudding';

export type MaterialPresetId =
  | 'water-jelly'
  | 'mochi-cream'
  | 'flocked-sugar'
  | 'aurora-pearl';

export type InteractionTool = 'knead' | 'poke' | 'stretch' | 'slap';

export type InclusionType = 'glitter' | 'pearls' | 'hearts' | 'boba-pop';

export type PouchStyle = 'none' | 'lucky-opp' | 'paw-opp';

export type StudioThemeId = 'cream-day' | 'peach-sunset' | 'lavender-dream';

export interface SquishyConfig {
  shape: SquishyShapeId;
  material: MaterialPresetId;
  primaryColor: string;
  secondaryColor: string;
  softness: number; // 0.2 (firm) -> 1.0 (ultra squishy)
  reboundSpeed: number; // 0.15 (slow rebound memory) -> 1.0 (bouncy jelly)
  translucency: number; // 0.0 -> 1.0
  glitterDensity: number; // 0.0 -> 1.0
  inclusionType: InclusionType;
  bobaCount: number; // 0 -> 12 interactive popping pearls inside
  pouchStyle: PouchStyle;
  studioTheme: StudioThemeId;
}

export interface AsmrSettings {
  enabled: boolean;
  masterVolume: number; // 0 -> 1
  squishVolume: number; // 0 -> 1
  pouchVolume: number; // 0 -> 1
  popVolume: number; // 0 -> 1
  ambientChime: boolean;
}

export interface SquishyStats {
  squishCount: number;
  poppedCount: number;
  stressRelief: number; // 0 -> 100
  feverActive: boolean;
  currentDeformation: number; // 0 -> 1
  remainingBobas: number;
  totalBobas: number;
  pouchIntact: boolean;
  isDemolding: boolean;
  fps: number;
}

export interface HealingEvent {
  id: number;
  text: string;
  kind: 'squish' | 'pop' | 'fever' | 'tear' | 'demold';
}

export type AsmrEvent =
  | { type: 'press'; intensity: number; material: MaterialPresetId; inPouch: boolean }
  | { type: 'drag'; speed: number; pressure: number; material: MaterialPresetId; inPouch: boolean }
  | { type: 'release'; elasticity: number; material: MaterialPresetId; inPouch: boolean }
  | { type: 'poke'; depth: number; material: MaterialPresetId; inPouch: boolean }
  | { type: 'stretch'; tension: number; material: MaterialPresetId }
  | { type: 'slap'; power: number; material: MaterialPresetId; inPouch: boolean }
  | { type: 'pouch-crinkle'; intensity: number }
  | { type: 'pouch-wrap' }
  | { type: 'pouch-tear' }
  | { type: 'boba-pop'; pitchOffset: number; combo: number }
  | { type: 'pour-start' }
  | { type: 'demold-pop' }
  | { type: 'sprinkle' }
  | { type: 'fever' };

export interface ShapePresetMeta {
  id: SquishyShapeId;
  name: string;
  subtitle: string;
  badge: string;
  defaultPrimary: string;
  defaultSecondary: string;
  defaultMaterial: MaterialPresetId;
}

export interface MaterialPresetMeta {
  id: MaterialPresetId;
  name: string;
  subtitle: string;
  tagline: string;
  softness: number;
  reboundSpeed: number;
  translucency: number;
  glitterDensity: number;
}

const ASSET_BASE = import.meta.env.BASE_URL ?? './';

export const TEXTURE_ASSETS = {
  pouchStickerLucky: `${ASSET_BASE}assets/textures/pouch-sticker-lucky.png`,
  pouchStickerPaw: `${ASSET_BASE}assets/textures/pouch-sticker-paw.png`,
  decalCapybaraFace: `${ASSET_BASE}assets/textures/decal-capybara-face.png`,
  decalMochiFace: `${ASSET_BASE}assets/textures/decal-mochi-face.png`,
  decalToastCrust: `${ASSET_BASE}assets/textures/decal-toast-crust.png`,
  decalPawBlush: `${ASSET_BASE}assets/textures/decal-paw-blush.png`,
  tableMatPattern: `${ASSET_BASE}assets/textures/table-mat-pattern.png`,
  uiBadgeLogo: `${ASSET_BASE}assets/textures/ui-badge-logo.png`,
} as const;

export const SHAPE_PRESETS: ShapePresetMeta[] = [
  {
    id: 'cat-paw',
    name: '草莓猫爪',
    subtitle: '饱满肉垫 · 透亮爆款',
    badge: '招牌',
    defaultPrimary: '#ffd6e2',
    defaultSecondary: '#ff7fa3',
    defaultMaterial: 'water-jelly',
  },
  {
    id: 'capybara',
    name: '卡皮巴拉',
    subtitle: '头顶小橘 · 情绪稳定',
    badge: '人气',
    defaultPrimary: '#d9b08c',
    defaultSecondary: '#ff9642',
    defaultMaterial: 'mochi-cream',
  },
  {
    id: 'cheese-toast',
    name: '奶酪吐司',
    subtitle: '慢回弹吐司 · 融化黄油',
    badge: '慢回弹',
    defaultPrimary: '#f7d89c',
    defaultSecondary: '#ffe566',
    defaultMaterial: 'flocked-sugar',
  },
  {
    id: 'strawberry-mochi',
    name: '爆浆大福',
    subtitle: '白胖糯叽 · 鲜甜草莓',
    badge: '软糯',
    defaultPrimary: '#fff3f6',
    defaultSecondary: '#ff5d7d',
    defaultMaterial: 'mochi-cream',
  },
  {
    id: 'nebula-pudding',
    name: '星云布丁',
    subtitle: '花瓣裙边 · 超Q弹晃动',
    badge: '极光',
    defaultPrimary: '#c9e8ff',
    defaultSecondary: '#c7a4ff',
    defaultMaterial: 'aurora-pearl',
  },
];

export const MATERIAL_PRESETS: MaterialPresetMeta[] = [
  {
    id: 'water-jelly',
    name: '超透水捏',
    subtitle: '晶莹果冻 · 高透闪粉',
    tagline: 'Q弹杜昂',
    softness: 0.78,
    reboundSpeed: 0.86,
    translucency: 0.92,
    glitterDensity: 0.65,
  },
  {
    id: 'mochi-cream',
    name: '奶霜慢回弹',
    subtitle: '柔雾奶感 · 留指印',
    tagline: '治愈回弹',
    softness: 0.88,
    reboundSpeed: 0.24,
    translucency: 0.45,
    glitterDensity: 0.2,
  },
  {
    id: 'flocked-sugar',
    name: '植绒糖霜',
    subtitle: '微绒柔光 · 细腻磨砂',
    tagline: '温润毛绒',
    softness: 0.72,
    reboundSpeed: 0.48,
    translucency: 0.25,
    glitterDensity: 0.35,
  },
  {
    id: 'aurora-pearl',
    name: '极光流沙',
    subtitle: '彩虹偏光 · 梦幻细闪',
    tagline: '珠光流沙',
    softness: 0.8,
    reboundSpeed: 0.74,
    translucency: 0.78,
    glitterDensity: 0.95,
  },
];

export const COLOR_SWATCHES: Array<{ name: string; primary: string; secondary: string }> = [
  { name: '草莓牛奶', primary: '#ffd6e2', secondary: '#ff7fa3' },
  { name: '白桃乌龙', primary: '#ffe0cc', secondary: '#ff9671' },
  { name: '海盐气泡', primary: '#c9ecff', secondary: '#77c2ff' },
  { name: '芋泥波波', primary: '#e3d1ff', secondary: '#b28dff' },
  { name: '抹茶奶冻', primary: '#d5f2d0', secondary: '#7ac77b' },
  { name: '焦糖布丁', primary: '#f8e2b5', secondary: '#d98a4e' },
  { name: '卡皮巴拉', primary: '#dbb38f', secondary: '#ff943b' },
  { name: '清透冰块', primary: '#eef9ff', secondary: '#b9e3ff' },
];

export const DEFAULT_SQUISHY_CONFIG: SquishyConfig = {
  shape: 'cat-paw',
  material: 'water-jelly',
  primaryColor: '#ffd6e2',
  secondaryColor: '#ff7fa3',
  softness: 0.8,
  reboundSpeed: 0.82,
  translucency: 0.9,
  glitterDensity: 0.65,
  inclusionType: 'boba-pop',
  bobaCount: 8,
  pouchStyle: 'none',
  studioTheme: 'cream-day',
};

export const DEFAULT_ASMR_SETTINGS: AsmrSettings = {
  enabled: true,
  masterVolume: 0.8,
  squishVolume: 0.85,
  pouchVolume: 0.9,
  popVolume: 0.95,
  ambientChime: true,
};

export interface IAsmrAudioEngine {
  unlock(): void;
  updateSettings(partial: Partial<AsmrSettings>): void;
  getSettings(): AsmrSettings;
  trigger(event: AsmrEvent): void;
  dispose(): void;
}

export interface SquishyControllerAPI {
  mount(container: HTMLElement): void;
  dispose(): void;
  updateConfig(partial: Partial<SquishyConfig>): void;
  getConfig(): SquishyConfig;
  setTool(tool: InteractionTool): void;
  setPouchStyle(style: PouchStyle): void;
  tearPouch(): void;
  refillBobas(): void;
  triggerDemoldReplay(): void;
  triggerSlap(): void;
  resetDeformation(): void;
  captureSnapshot(): string | null;
  setAsmrSettings(settings: Partial<AsmrSettings>): void;
  unlockAudio(): void;
  subscribeStats(listener: (stats: SquishyStats) => void): () => void;
  subscribeHealing(listener: (event: HealingEvent) => void): () => void;
}
