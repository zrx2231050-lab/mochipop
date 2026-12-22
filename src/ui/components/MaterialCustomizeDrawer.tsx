import type { CSSProperties, ReactNode } from 'react';
import { Check, CircleDot, Gem, Heart, Sparkles, X, type LucideIcon } from 'lucide-react';
import {
  COLOR_SWATCHES,
  MATERIAL_PRESETS,
  type InclusionType,
  type MaterialPresetId,
  type SquishyConfig,
  type StudioThemeId,
} from '../../types/squishy';

/* -------------------------------------------------------------------------- */
/* Shared slider (also used by the ASMR mixer in StudioHUD)                    */
/* -------------------------------------------------------------------------- */

interface JellySliderProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
  /** Text shown at the right of the label row. Defaults to a 0–100 reading of the range. */
  valueLabel?: string;
  minHint?: string;
  maxHint?: string;
  disabled?: boolean;
}

export function JellySlider({
  label,
  value,
  min,
  max,
  step,
  onChange,
  valueLabel,
  minHint,
  maxHint,
  disabled,
}: JellySliderProps) {
  const fraction = max > min ? Math.min(1, Math.max(0, (value - min) / (max - min))) : 0;
  return (
    <label className={`block ${disabled ? 'opacity-50' : ''}`}>
      <span className="flex items-baseline justify-between text-xs">
        <span className="font-medium text-cocoa-700">{label}</span>
        <span className="tabular-nums text-cocoa-400">
          {valueLabel ?? Math.round(fraction * 100)}
        </span>
      </span>
      <input
        type="range"
        className="jelly-range mt-0.5 block"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(Number(e.target.value))}
        style={{ '--fill': `${fraction * 100}%` } as CSSProperties}
      />
      {(minHint || maxHint) && (
        <span className="-mt-0.5 flex justify-between text-[10px] text-cocoa-400">
          <span>{minHint}</span>
          <span>{maxHint}</span>
        </span>
      )}
    </label>
  );
}

/* -------------------------------------------------------------------------- */
/* Drawer content                                                              */
/* -------------------------------------------------------------------------- */

/** Thumbnail gradient for each material card. */
const MATERIAL_LOOK: Record<MaterialPresetId, string> = {
  'water-jelly':
    'radial-gradient(circle at 30% 25%, rgba(255,255,255,0.95) 0 12%, transparent 30%), linear-gradient(145deg, #ffe3ea, #ffb3c8 60%, #ffd7c2)',
  'mochi-cream': 'linear-gradient(145deg, #fffaf3, #ffe9d6 70%, #f8d9c4)',
  'flocked-sugar':
    'radial-gradient(circle at 1px 1px, rgba(255,255,255,0.9) 0.8px, transparent 1.2px) 0 0 / 5px 5px, linear-gradient(145deg, #fbe6b4, #f4cf8c)',
  'aurora-pearl': 'linear-gradient(135deg, #c9e8ff, #d9c2ff 45%, #ffd0e6 75%, #d0fff0)',
};

const INCLUSIONS: Array<{ id: InclusionType; name: string; Icon: LucideIcon }> = [
  { id: 'boba-pop', name: '爆爆珠', Icon: CircleDot },
  { id: 'glitter', name: '细闪星尘', Icon: Sparkles },
  { id: 'pearls', name: '奶白珍珠', Icon: Gem },
  { id: 'hearts', name: '糖果爱心', Icon: Heart },
];

const THEMES: Array<{ id: StudioThemeId; name: string; look: string }> = [
  { id: 'cream-day', name: '奶油日光', look: 'linear-gradient(160deg, #fffdf8, #ffeed9 60%, #ffe0c2)' },
  { id: 'peach-sunset', name: '蜜桃落日', look: 'linear-gradient(160deg, #ffd9c7, #ffb199 55%, #ff8fa0)' },
  { id: 'lavender-dream', name: '芋泥梦境', look: 'linear-gradient(160deg, #efe6ff, #d6c1ff 55%, #bfa3f5)' },
];

const HEX6 = /^#[0-9a-f]{6}$/i;
const sameColor = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();
const percent = (v: number): string => `${Math.round(v * 100)}%`;

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="m-0 mb-2 text-xs font-semibold tracking-wide text-cocoa-500">{title}</h3>
      {children}
    </section>
  );
}

function ColorPicker({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (color: string) => void;
}) {
  const safe = HEX6.test(value) ? value : '#ffffff';
  return (
    <label className="jelly-btn flex flex-1 cursor-pointer items-center gap-2 rounded-2xl bg-white/60 py-1.5 pl-1.5 pr-3">
      <span
        className="relative h-7 w-7 shrink-0 overflow-hidden rounded-full border-2 border-white shadow-[0_2px_5px_rgba(168,108,96,0.3)]"
        style={{ background: safe }}
      >
        <input
          type="color"
          value={safe}
          onChange={(e) => onChange(e.target.value)}
          aria-label={`自定义${label}`}
          className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
        />
      </span>
      <span className="leading-tight">
        <span className="block text-xs font-medium text-cocoa-700">{label}</span>
        <span className="block text-[10px] uppercase tabular-nums text-cocoa-400">{safe}</span>
      </span>
    </label>
  );
}

interface MaterialCustomizeDrawerProps {
  open: boolean;
  config: SquishyConfig;
  onChange: (partial: Partial<SquishyConfig>) => void;
  onClose: () => void;
}

/**
 * Non-modal customize panel: a right slide-over from 640px wide, a bottom sheet on
 * portrait phones. There is no backdrop, so the toy stays squishable while sliders are tweaked.
 */
export function MaterialCustomizeDrawer({
  open,
  config,
  onChange,
  onClose,
}: MaterialCustomizeDrawerProps) {
  return (
    <aside
      id="material-customize-drawer"
      aria-label="材质调色"
      inert={!open}
      className={`cream-glass-strong absolute inset-x-2 bottom-2 z-30 flex max-h-[42%] flex-col rounded-[26px] transition-[transform,opacity,visibility] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] sm:inset-x-auto sm:right-2 sm:top-[var(--hud-top,84px)] sm:max-h-none sm:w-[288px] ${
        open
          ? 'pointer-events-auto visible translate-x-0 translate-y-0 opacity-100'
          : 'pointer-events-none invisible translate-y-[108%] opacity-0 sm:translate-x-[108%] sm:translate-y-0'
      }`}
    >
      <header className="flex shrink-0 items-center justify-between py-2.5 pl-4 pr-2.5">
        <div className="leading-tight">
          <h2 className="m-0 text-sm font-semibold text-cocoa-900">材质调色台</h2>
          <p className="m-0 text-[11px] text-cocoa-400">边捏边调 · 实时生效</p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="收起材质调色"
          className="jelly-btn flex h-8 w-8 items-center justify-center rounded-full bg-white/70 text-cocoa-500 hover:bg-white"
        >
          <X className="h-4 w-4" strokeWidth={2.4} />
        </button>
      </header>

      <div className="soft-scroll min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 pb-4">
        <Section title="网红材质预设">
          <div className="grid grid-cols-2 gap-2">
            {MATERIAL_PRESETS.map((preset) => {
              const active = preset.id === config.material;
              return (
                <button
                  key={preset.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() =>
                    onChange({
                      material: preset.id,
                      softness: preset.softness,
                      reboundSpeed: preset.reboundSpeed,
                      translucency: preset.translucency,
                      glitterDensity: preset.glitterDensity,
                    })
                  }
                  className={`jelly-btn relative rounded-2xl p-2 text-left ${
                    active ? 'jelly-active' : 'bg-white/55 hover:bg-white/80'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className="mb-1.5 block h-8 rounded-xl border border-white/90 shadow-[inset_0_-3px_6px_rgba(168,108,96,0.12)]"
                    style={{ background: MATERIAL_LOOK[preset.id] }}
                  />
                  <span className="block text-xs font-semibold text-cocoa-900">{preset.name}</span>
                  <span className="block truncate text-[10px] text-cocoa-400">{preset.subtitle}</span>
                  <span
                    className={`absolute right-1.5 top-1.5 rounded-full px-1.5 py-px text-[9px] font-medium ${
                      active ? 'bg-berry-400 text-white' : 'bg-white/85 text-cocoa-500'
                    }`}
                  >
                    {preset.tagline}
                  </span>
                </button>
              );
            })}
          </div>
        </Section>

        <Section title="INS 配色方案">
          <div className="grid grid-cols-4 gap-1.5">
            {COLOR_SWATCHES.map((swatch) => {
              const active =
                sameColor(swatch.primary, config.primaryColor) &&
                sameColor(swatch.secondary, config.secondaryColor);
              return (
                <button
                  key={swatch.name}
                  type="button"
                  aria-pressed={active}
                  onClick={() =>
                    onChange({ primaryColor: swatch.primary, secondaryColor: swatch.secondary })
                  }
                  className={`jelly-btn flex flex-col items-center gap-1 rounded-2xl px-0.5 py-1.5 ${
                    active ? 'jelly-active' : 'hover:bg-white/70'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className="relative flex h-7 w-10 items-center justify-center rounded-full border-2 border-white shadow-[0_2px_5px_rgba(168,108,96,0.28)]"
                    style={{
                      background: `linear-gradient(115deg, ${swatch.primary} 0 52%, ${swatch.secondary} 52% 100%)`,
                    }}
                  >
                    {active && <Check className="h-3.5 w-3.5 text-white drop-shadow-[0_1px_1px_rgba(92,70,63,0.6)]" strokeWidth={3.2} />}
                  </span>
                  <span className="whitespace-nowrap text-[10px] text-cocoa-700">{swatch.name}</span>
                </button>
              );
            })}
          </div>
          <div className="mt-2 flex gap-2">
            <ColorPicker
              label="主色"
              value={config.primaryColor}
              onChange={(primaryColor) => onChange({ primaryColor })}
            />
            <ColorPicker
              label="配色"
              value={config.secondaryColor}
              onChange={(secondaryColor) => onChange({ secondaryColor })}
            />
          </div>
        </Section>

        <Section title="手感与通透微调">
          <div className="space-y-2.5">
            <JellySlider
              label="软硬度"
              value={config.softness}
              min={0.2}
              max={1}
              step={0.01}
              valueLabel={percent(config.softness)}
              minHint="扎实"
              maxHint="超软"
              onChange={(softness) => onChange({ softness })}
            />
            <JellySlider
              label="回弹速度"
              value={config.reboundSpeed}
              min={0.15}
              max={1}
              step={0.01}
              valueLabel={percent(config.reboundSpeed)}
              minHint="慢回弹"
              maxHint="Q弹"
              onChange={(reboundSpeed) => onChange({ reboundSpeed })}
            />
            <JellySlider
              label="通透果冻感"
              value={config.translucency}
              min={0}
              max={1}
              step={0.01}
              valueLabel={percent(config.translucency)}
              minHint="奶雾"
              maxHint="透亮"
              onChange={(translucency) => onChange({ translucency })}
            />
            <JellySlider
              label="闪粉浓度"
              value={config.glitterDensity}
              min={0}
              max={1}
              step={0.01}
              valueLabel={percent(config.glitterDensity)}
              minHint="素净"
              maxHint="满闪"
              onChange={(glitterDensity) => onChange({ glitterDensity })}
            />
            <JellySlider
              label="爆珠数量"
              value={config.bobaCount}
              min={0}
              max={12}
              step={1}
              valueLabel={`${config.bobaCount} 颗`}
              onChange={(bobaCount) => onChange({ bobaCount })}
            />
          </div>
        </Section>

        <Section title="内嵌小料">
          <div className="grid grid-cols-2 gap-2">
            {INCLUSIONS.map(({ id, name, Icon }) => {
              const active = id === config.inclusionType;
              return (
                <button
                  key={id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onChange({ inclusionType: id })}
                  className={`jelly-btn flex items-center gap-1.5 rounded-full px-3 py-2 text-xs font-medium ${
                    active ? 'jelly-active text-berry-600' : 'bg-white/55 text-cocoa-700 hover:bg-white/80'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" strokeWidth={2.3} />
                  {name}
                </button>
              );
            })}
          </div>
        </Section>

        <Section title="摄影棚灯光氛围">
          <div className="grid grid-cols-3 gap-2">
            {THEMES.map((theme) => {
              const active = theme.id === config.studioTheme;
              return (
                <button
                  key={theme.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onChange({ studioTheme: theme.id })}
                  className={`jelly-btn rounded-2xl p-1.5 text-center ${
                    active ? 'jelly-active' : 'bg-white/55 hover:bg-white/80'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className="mb-1 block h-9 rounded-xl border border-white/90"
                    style={{ background: theme.look }}
                  />
                  <span className="block whitespace-nowrap text-[11px] font-medium text-cocoa-700">
                    {theme.name}
                  </span>
                </button>
              );
            })}
          </div>
        </Section>
      </div>
    </aside>
  );
}
