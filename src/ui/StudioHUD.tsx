import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  Camera,
  ChevronDown,
  CircleDot,
  Download,
  FlaskConical,
  RotateCcw,
  ShoppingBag,
  Volume2,
  VolumeX,
  Waves,
  X,
  type LucideIcon,
} from 'lucide-react';
import {
  MATERIAL_PRESETS,
  SHAPE_PRESETS,
  TEXTURE_ASSETS,
  type AsmrSettings,
  type InteractionTool,
  type PouchStyle,
  type SquishyConfig,
  type SquishyControllerAPI,
  type SquishyShapeId,
  type SquishyStats,
} from '../types/squishy';
import { HealingToast } from './components/HealingToast';
import { JellySlider, MaterialCustomizeDrawer } from './components/MaterialCustomizeDrawer';
import { ShapeSelector } from './components/ShapeSelector';
import { GestureTip, ToolDock } from './components/ToolDock';

/* -------------------------------------------------------------------------- */
/* Small shared pieces                                                         */
/* -------------------------------------------------------------------------- */

/** Calls `onDismiss` on Escape or on a pointer press outside `ref` while `active`. */
function useDismiss(
  ref: RefObject<HTMLElement | null>,
  active: boolean,
  onDismiss: () => void
): void {
  useEffect(() => {
    if (!active) return;
    const onPointerDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onDismiss();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onDismiss();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [ref, active, onDismiss]);
}

function PawFallback() {
  return (
    <svg viewBox="0 0 40 40" className="h-full w-full" role="img" aria-label="MochiPop">
      <circle cx="20" cy="20" r="20" fill="#ffe6ec" />
      <ellipse cx="20" cy="25.5" rx="8.6" ry="7.2" fill="#ff8fab" />
      <ellipse cx="9.6" cy="17.6" rx="3.3" ry="4.2" fill="#ff8fab" transform="rotate(-24 9.6 17.6)" />
      <ellipse cx="16" cy="11.6" rx="3.4" ry="4.4" fill="#ff8fab" transform="rotate(-8 16 11.6)" />
      <ellipse cx="24" cy="11.6" rx="3.4" ry="4.4" fill="#ff8fab" transform="rotate(8 24 11.6)" />
      <ellipse cx="30.4" cy="17.6" rx="3.3" ry="4.2" fill="#ff8fab" transform="rotate(24 30.4 17.6)" />
      <ellipse cx="17" cy="22.8" rx="3" ry="1.7" fill="#fff" opacity="0.55" transform="rotate(-18 17 22.8)" />
    </svg>
  );
}

function Switch({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className="flex w-full items-center justify-between gap-3 rounded-full py-1 text-xs font-medium text-cocoa-700"
    >
      {label}
      <span
        aria-hidden="true"
        className={`relative h-5 w-9 shrink-0 rounded-full shadow-[inset_0_1px_2px_rgba(168,108,96,0.3)] transition-colors duration-200 ${
          checked ? 'bg-berry-400' : 'bg-cream-300'
        }`}
      >
        <span
          className={`absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white shadow-[0_1px_3px_rgba(92,70,63,0.35)] transition-transform duration-200 ease-[cubic-bezier(0.34,1.56,0.64,1)] ${
            checked ? 'translate-x-4' : ''
          }`}
        />
      </span>
    </button>
  );
}

function ActionButton({
  label,
  hint,
  Icon,
  onClick,
  disabled,
  active,
  pressed,
  expanded,
  bounce,
  children,
}: {
  label: string;
  /** Tooltip and accessible name. Defaults to `label`. */
  hint?: string;
  Icon: LucideIcon;
  onClick: () => void;
  disabled?: boolean;
  active?: boolean;
  /** Set for toggle buttons. */
  pressed?: boolean;
  /** Set for buttons that open a popover. */
  expanded?: boolean;
  /** Increment to replay the icon's jelly bounce. */
  bounce?: number;
  children?: ReactNode;
}) {
  return (
    <button
      type="button"
      title={hint ?? label}
      aria-label={hint ?? label}
      aria-pressed={pressed}
      aria-expanded={expanded}
      disabled={disabled}
      onClick={onClick}
      className={`jelly-btn relative flex h-9 w-9 shrink-0 flex-col items-center justify-center gap-1 rounded-full roomy:h-12 roomy:w-12 roomy:rounded-2xl ${
        active ? 'jelly-active text-berry-600' : 'text-cocoa-700 hover:bg-white/70'
      }`}
    >
      <span key={bounce ?? 0} className={bounce ? 'animate-jelly-bounce block' : 'block'}>
        <Icon className="h-4 w-4 roomy:h-[18px] roomy:w-[18px]" strokeWidth={2.2} />
      </span>
      <span className="hidden whitespace-nowrap text-[10px] font-medium leading-none roomy:block">
        {label}
      </span>
      {children}
    </button>
  );
}

/* -------------------------------------------------------------------------- */
/* Top-left: brand + healing meter                                             */
/* -------------------------------------------------------------------------- */

function BrandPill({ stats }: { stats: SquishyStats }) {
  const [logoFailed, setLogoFailed] = useState(false);
  const relief = Math.min(100, Math.max(0, stats.stressRelief));
  const fever = stats.feverActive;

  return (
    <div className="cream-glass flex items-center gap-2 rounded-full py-1 pl-1 pr-3 roomy:gap-3 roomy:py-1.5 roomy:pl-1.5 roomy:pr-4">
      <span className="h-8 w-8 shrink-0 overflow-hidden rounded-full border border-white/90 shadow-[0_2px_6px_rgba(214,138,128,0.35)] roomy:h-11 roomy:w-11">
        {logoFailed ? (
          <PawFallback />
        ) : (
          <img
            src={TEXTURE_ASSETS.uiBadgeLogo}
            alt="MochiPop"
            draggable={false}
            onError={() => setLogoFailed(true)}
            className="h-full w-full object-cover"
          />
        )}
      </span>

      <div className="leading-none">
        <h1 className="m-0 text-sm font-semibold tracking-tight text-cocoa-900 roomy:text-base">
          MochiPop
        </h1>
        <p className="m-0 mt-1 whitespace-nowrap text-[9px] text-cocoa-400 roomy:text-[11px]">
          奶油果冻捏捏工坊
        </p>
      </div>

      <div className="w-24 tiny:w-20 roomy:w-36">
        <div className="flex items-baseline justify-between text-[9px] leading-none roomy:text-[11px]">
          <span className={fever ? 'font-semibold text-berry-600' : 'text-cocoa-500'}>
            {fever ? '心流爆棚 ✦' : '解压心流'}
          </span>
          <span className="font-semibold tabular-nums text-berry-600">{Math.round(relief)}%</span>
        </div>
        <div
          role="progressbar"
          aria-label="解压心流进度"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(relief)}
          className={`meter-track my-1 h-1.5 overflow-hidden rounded-full roomy:h-2 ${
            fever ? 'meter-glow' : ''
          }`}
        >
          <div
            className={`h-full rounded-full ${fever ? 'meter-fever' : 'meter-fill'}`}
            style={{ width: `${relief}%` }}
          />
        </div>
        <div className="flex justify-between whitespace-nowrap text-[9px] leading-none text-cocoa-400 roomy:text-[10px]">
          <span>
            捏捏 <b className="font-semibold tabular-nums text-cocoa-700">{stats.squishCount}</b>
          </span>
          <span>
            爆珠 <b className="font-semibold tabular-nums text-cocoa-700">{stats.poppedCount}</b>
          </span>
        </div>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Popovers                                                                    */
/* -------------------------------------------------------------------------- */

const POUCH_OPTIONS: Array<{ id: PouchStyle; name: string; note: string; emoji: string }> = [
  { id: 'none', name: '裸捏', note: '直接上手 · 原味手感', emoji: '🫧' },
  { id: 'lucky-opp', name: '今日好运袋', note: '透明 OPP 袋 · 好运贴纸', emoji: '🍀' },
  { id: 'paw-opp', name: '猫爪袋', note: '透明 OPP 袋 · 猫爪贴纸', emoji: '🐾' },
];

function PouchPopover({
  current,
  onPick,
}: {
  current: PouchStyle;
  onPick: (style: PouchStyle) => void;
}) {
  return (
    <div
      role="menu"
      aria-label="套袋方式"
      className="cream-glass-strong animate-pop-in pointer-events-auto absolute right-0 top-full z-40 mt-2 w-52 origin-top-right rounded-3xl p-1.5"
    >
      {POUCH_OPTIONS.map((option) => {
        const active = option.id === current;
        return (
          <button
            key={option.id}
            type="button"
            role="menuitemradio"
            aria-checked={active}
            onClick={() => onPick(option.id)}
            className={`jelly-btn flex w-full items-center gap-2.5 rounded-2xl px-2.5 py-2 text-left ${
              active ? 'jelly-active' : 'hover:bg-white/70'
            }`}
          >
            <span aria-hidden="true" className="text-lg leading-none">
              {option.emoji}
            </span>
            <span className="leading-tight">
              <span className="block text-xs font-semibold text-cocoa-900">{option.name}</span>
              <span className="block text-[10px] text-cocoa-400">{option.note}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

function MixerPopover({
  asmr,
  onChange,
}: {
  asmr: AsmrSettings;
  onChange: (partial: Partial<AsmrSettings>) => void;
}) {
  const percent = (v: number) => `${Math.round(v * 100)}`;
  return (
    <div
      role="group"
      aria-label="ASMR 调音台"
      className="cream-glass-strong animate-pop-in pointer-events-auto absolute right-0 top-full z-40 mt-2 w-60 origin-top-right space-y-2 rounded-3xl px-4 py-3"
    >
      <JellySlider
        label="Master 总音量"
        value={asmr.masterVolume}
        min={0}
        max={1}
        step={0.01}
        valueLabel={percent(asmr.masterVolume)}
        disabled={!asmr.enabled}
        onChange={(masterVolume) => onChange({ masterVolume })}
      />
      <JellySlider
        label="硅胶捏捏声"
        value={asmr.squishVolume}
        min={0}
        max={1}
        step={0.01}
        valueLabel={percent(asmr.squishVolume)}
        disabled={!asmr.enabled}
        onChange={(squishVolume) => onChange({ squishVolume })}
      />
      <JellySlider
        label="透明袋沙沙声"
        value={asmr.pouchVolume}
        min={0}
        max={1}
        step={0.01}
        valueLabel={percent(asmr.pouchVolume)}
        disabled={!asmr.enabled}
        onChange={(pouchVolume) => onChange({ pouchVolume })}
      />
      <JellySlider
        label="爆珠啵啵声"
        value={asmr.popVolume}
        min={0}
        max={1}
        step={0.01}
        valueLabel={percent(asmr.popVolume)}
        disabled={!asmr.enabled}
        onChange={(popVolume) => onChange({ popVolume })}
      />
      <Switch
        label="治愈风铃"
        checked={asmr.ambientChime}
        onChange={(ambientChime) => onChange({ ambientChime })}
      />
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Polaroid snapshot                                                           */
/* -------------------------------------------------------------------------- */

interface Polaroid {
  url: string;
  filename: string;
  /** True when `url` is an object URL that must be revoked. */
  isObjectUrl: boolean;
}

const pad2 = (n: number): string => String(n).padStart(2, '0');
const FONT_STACK = 'Fredoka, "Noto Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif';

/**
 * Draws the raw snapshot into a Polaroid frame (centre square crop, date stamp, caption)
 * and returns it as a PNG blob. The preview and the download use this same image.
 */
async function composePolaroid(rawUrl: string, caption: string, date: Date): Promise<Blob> {
  const img = new Image();
  img.src = rawUrl;
  await img.decode();
  const crop = Math.min(img.naturalWidth, img.naturalHeight);
  if (crop <= 0) throw new Error('empty snapshot');
  const side = Math.min(crop, 1600);
  const pad = Math.round(side * 0.06);
  const foot = Math.round(side * 0.23);

  const canvas = document.createElement('canvas');
  canvas.width = side + pad * 2;
  canvas.height = side + pad + foot;
  const g = canvas.getContext('2d');
  if (!g) throw new Error('2d canvas unavailable');

  const titleFont = `600 ${Math.round(side * 0.052)}px ${FONT_STACK}`;
  const noteFont = `400 ${Math.round(side * 0.032)}px ${FONT_STACK}`;
  const note = '今日份解压已完成 ♡';
  try {
    // Web fonts load per unicode range, so ask for the exact text. Do not wait long.
    await Promise.race([
      Promise.all([document.fonts.load(titleFont, caption), document.fonts.load(noteFont, note)]),
      new Promise((resolve) => window.setTimeout(resolve, 500)),
    ]);
  } catch {
    /* fall back to system fonts */
  }

  // Paper, with a faint warm edge.
  g.fillStyle = '#fffaf3';
  g.fillRect(0, 0, canvas.width, canvas.height);
  const edge = g.createLinearGradient(0, 0, 0, canvas.height);
  edge.addColorStop(0, 'rgba(255,255,255,0)');
  edge.addColorStop(1, 'rgba(240,214,196,0.28)');
  g.fillStyle = edge;
  g.fillRect(0, 0, canvas.width, canvas.height);

  // Photo. The cream fill shows through if the WebGL snapshot has transparency.
  g.fillStyle = '#fdf1e6';
  g.fillRect(pad, pad, side, side);
  g.drawImage(
    img,
    (img.naturalWidth - crop) / 2,
    (img.naturalHeight - crop) / 2,
    crop,
    crop,
    pad,
    pad,
    side,
    side
  );

  // Film-camera date stamp.
  const stamp = `${date.getFullYear()}.${pad2(date.getMonth() + 1)}.${pad2(date.getDate())}`;
  g.font = `700 ${Math.round(side * 0.034)}px "Courier New", monospace`;
  g.textAlign = 'right';
  g.textBaseline = 'alphabetic';
  g.shadowColor = 'rgba(255, 120, 40, 0.75)';
  g.shadowBlur = side * 0.012;
  g.fillStyle = '#ff9a4d';
  g.fillText(stamp, pad + side - side * 0.035, pad + side - side * 0.035);
  g.shadowBlur = 0;
  g.shadowColor = 'transparent';

  // Caption.
  const captionY = pad + side + foot * 0.45;
  g.textAlign = 'left';
  g.font = titleFont;
  g.fillStyle = '#5c463f';
  g.fillText(caption, pad, captionY, side);
  g.font = noteFont;
  g.fillStyle = '#a88a80';
  g.fillText(note, pad, captionY + foot * 0.3, side * 0.62);
  g.textAlign = 'right';
  g.font = `600 ${Math.round(side * 0.036)}px ${FONT_STACK}`;
  g.fillStyle = '#ff8fab';
  g.fillText('MochiPop', pad + side, captionY + foot * 0.3);

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('toBlob failed'))), 'image/png');
  });
}

function PolaroidModal({ photo, onClose }: { photo: Polaroid; onClose: () => void }) {
  const saveRef = useRef<HTMLAnchorElement | null>(null);

  useEffect(() => {
    saveRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="拍立得写真预览"
      onClick={onClose}
      className="animate-fade-in pointer-events-auto absolute inset-0 z-50 flex flex-col items-center justify-center gap-5 bg-[rgba(92,70,63,0.32)] p-4 backdrop-blur-sm"
    >
      <img
        src={photo.url}
        alt="捏捏写真"
        draggable={false}
        onClick={(e) => e.stopPropagation()}
        className={`animate-polaroid-in max-h-[66%] max-w-[min(88%,440px)] rounded-md shadow-[0_30px_70px_-20px_rgba(92,70,63,0.65),0_6px_18px_rgba(92,70,63,0.2)] ${
          photo.isObjectUrl ? '' : 'border-[10px] border-b-[44px] border-cream-50'
        }`}
      />
      <div className="flex items-center gap-2.5" onClick={(e) => e.stopPropagation()}>
        <a
          ref={saveRef}
          href={photo.url}
          download={photo.filename}
          className="jelly-btn jelly-berry flex items-center gap-2 rounded-full px-5 py-3 text-sm font-semibold no-underline"
        >
          <Download className="h-4 w-4" strokeWidth={2.4} />
          保存高清写真 PNG
        </a>
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭预览"
          className="jelly-btn cream-glass-strong flex h-11 w-11 items-center justify-center rounded-full text-cocoa-700"
        >
          <X className="h-4 w-4" strokeWidth={2.4} />
        </button>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* HUD                                                                         */
/* -------------------------------------------------------------------------- */

export interface StudioHUDProps {
  controller: SquishyControllerAPI;
  config: SquishyConfig;
  stats: SquishyStats;
  asmr: AsmrSettings;
  tool: InteractionTool;
  onConfigChange: (partial: Partial<SquishyConfig>) => void;
  onShapeSelect: (shape: SquishyShapeId) => void;
  onPouchSelect: (style: PouchStyle) => void;
  onToolSelect: (tool: InteractionTool) => void;
  onAsmrChange: (partial: Partial<AsmrSettings>) => void;
}

/**
 * Floating studio controls. The root ignores pointer input; only the controls
 * themselves take it, so everything between them reaches the 3D stage.
 */
export function StudioHUD({
  controller,
  config,
  stats,
  asmr,
  tool,
  onConfigChange,
  onShapeSelect,
  onPouchSelect,
  onToolSelect,
  onAsmrChange,
}: StudioHUDProps) {
  const [popover, setPopover] = useState<'pouch' | 'mixer' | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [photo, setPhoto] = useState<Polaroid | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [refillBounce, setRefillBounce] = useState(0);
  const [hudTop, setHudTop] = useState(84);
  const topRef = useRef<HTMLDivElement | null>(null);
  const actionsRef = useRef<HTMLDivElement | null>(null);
  const noticeTimer = useRef<number | undefined>(undefined);

  const closePopover = useCallback(() => setPopover(null), []);
  useDismiss(actionsRef, popover !== null, closePopover);

  // Toasts and the drawer start below the top bar, whatever height it wraps to.
  useEffect(() => {
    const el = topRef.current;
    if (!el) return;
    const measure = () => setHudTop(Math.round(el.offsetHeight));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => () => window.clearTimeout(noticeTimer.current), []);

  useEffect(
    () => () => {
      if (photo?.isObjectUrl) URL.revokeObjectURL(photo.url);
    },
    [photo]
  );

  const closePhoto = useCallback(() => setPhoto(null), []);

  const handleCapture = async () => {
    if (capturing) return;
    const raw = controller.captureSnapshot();
    if (!raw) {
      window.clearTimeout(noticeTimer.current);
      setNotice('写真没拍成，再试一次吧');
      noticeTimer.current = window.setTimeout(() => setNotice(null), 2400);
      return;
    }
    setCapturing(true);
    const now = new Date();
    const shapeName = SHAPE_PRESETS.find((s) => s.id === config.shape)?.name ?? '捏捏';
    const materialName = MATERIAL_PRESETS.find((m) => m.id === config.material)?.name;
    const caption = materialName ? `${shapeName} · ${materialName}` : shapeName;
    const stamp =
      `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}` +
      `-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
    const filename = `MochiPop-${config.shape}-${stamp}.png`;
    try {
      const blob = await composePolaroid(raw, caption, now);
      setPhoto({ url: URL.createObjectURL(blob), filename, isObjectUrl: true });
    } catch {
      // Framing failed; the unframed snapshot is still worth saving.
      setPhoto({ url: raw, filename, isObjectUrl: false });
    } finally {
      setCapturing(false);
    }
  };

  const wrapped = config.pouchStyle !== 'none' && stats.pouchIntact;
  const tipVisible = stats.squishCount === 0 && stats.poppedCount === 0;

  return (
    <div
      className="pointer-events-none absolute inset-0 z-10 overflow-clip"
      style={{ '--hud-top': `${hudTop}px` } as CSSProperties}
    >
      {/* Top: brand + healing meter on the left, quick actions on the right */}
      <div
        ref={topRef}
        className="absolute inset-x-0 top-0 flex flex-wrap items-start justify-between gap-x-2 gap-y-1.5 p-2 roomy:p-3"
      >
        <BrandPill stats={stats} />

        <div className="ml-auto flex flex-col items-end gap-1.5">
          <div ref={actionsRef} className="relative">
            <div className="cream-glass pointer-events-auto flex items-center gap-0.5 rounded-full p-1 tiny:gap-0 tiny:p-0.5 roomy:gap-1 roomy:rounded-[22px] roomy:p-1.5">
              <ActionButton
                label="套袋"
                hint="套袋：裸捏 / 今日好运袋 / 猫爪袋"
                Icon={ShoppingBag}
                active={wrapped}
                expanded={popover === 'pouch'}
                onClick={() => setPopover((p) => (p === 'pouch' ? null : 'pouch'))}
              />
              <ActionButton
                label="补爆珠"
                hint={`补充爆珠（剩余 ${stats.remainingBobas}/${stats.totalBobas}）`}
                Icon={CircleDot}
                bounce={refillBounce}
                onClick={() => {
                  controller.refillBobas();
                  setRefillBounce((n) => n + 1);
                }}
              >
                <span className="absolute -right-1 -top-1 rounded-full border border-white bg-berry-400 px-1 text-[9px] font-semibold leading-[13px] tabular-nums text-white roomy:-right-0.5 roomy:-top-0.5">
                  {stats.remainingBobas}/{stats.totalBobas}
                </span>
              </ActionButton>
              <ActionButton
                label="灌胶脱模"
                hint="重看灌胶脱模"
                Icon={FlaskConical}
                disabled={stats.isDemolding}
                onClick={() => controller.triggerDemoldReplay()}
              />
              <ActionButton
                label="拍拍"
                hint="拍一下"
                Icon={Waves}
                disabled={stats.isDemolding}
                onClick={() => controller.triggerSlap()}
              />
              <ActionButton
                label="复位"
                hint="恢复原状"
                Icon={RotateCcw}
                onClick={() => controller.resetDeformation()}
              />
              <ActionButton
                label="拍立得"
                hint="拍立得拍照"
                Icon={Camera}
                disabled={capturing}
                onClick={() => void handleCapture()}
              />
              <div className="flex items-center">
                <ActionButton
                  label={asmr.enabled ? '音效' : '静音'}
                  hint={asmr.enabled ? 'ASMR 音效：点击静音' : 'ASMR 音效：点击开启'}
                  Icon={asmr.enabled ? Volume2 : VolumeX}
                  pressed={!asmr.enabled}
                  onClick={() => onAsmrChange({ enabled: !asmr.enabled })}
                />
                <button
                  type="button"
                  title="ASMR 调音台"
                  aria-label="ASMR 调音台"
                  aria-expanded={popover === 'mixer'}
                  onClick={() => setPopover((p) => (p === 'mixer' ? null : 'mixer'))}
                  className={`jelly-btn flex h-9 w-5 shrink-0 items-center justify-center rounded-full roomy:h-12 roomy:w-6 roomy:rounded-xl ${
                    popover === 'mixer' ? 'jelly-active text-berry-600' : 'text-cocoa-500 hover:bg-white/70'
                  }`}
                >
                  <ChevronDown
                    className={`h-3.5 w-3.5 transition-transform duration-200 ${
                      popover === 'mixer' ? 'rotate-180' : ''
                    }`}
                    strokeWidth={2.6}
                  />
                </button>
              </div>
            </div>

            {popover === 'pouch' && (
              <PouchPopover
                current={wrapped ? config.pouchStyle : 'none'}
                onPick={(style) => {
                  onPouchSelect(style);
                  setPopover(null);
                }}
              />
            )}
            {popover === 'mixer' && <MixerPopover asmr={asmr} onChange={onAsmrChange} />}
          </div>

          {wrapped && (
            <button
              type="button"
              onClick={() => controller.tearPouch()}
              className="jelly-btn jelly-berry jelly-glow animate-pop-in pointer-events-auto rounded-full px-4 py-2 text-xs font-semibold roomy:px-5 roomy:py-2.5 roomy:text-sm"
            >
              ✂️ 撕开捏捏袋
            </button>
          )}

          {notice && (
            <p
              role="status"
              className="cream-glass animate-pop-in m-0 rounded-full px-3 py-1 text-xs text-cocoa-700"
            >
              {notice}
            </p>
          )}
        </div>
      </div>

      {/* Left: tool dock. On portrait phones it lifts clear of the drawer's bottom sheet. */}
      <div
        className={`absolute left-2 transition-[top,translate] duration-300 roomy:left-3 ${
          drawerOpen
            ? 'max-sm:top-[calc(58%-16px)] max-sm:-translate-y-full sm:top-1/2 sm:-translate-y-1/2'
            : 'top-1/2 -translate-y-1/2'
        }`}
      >
        <ToolDock activeTool={tool} onSelect={onToolSelect} />
      </div>

      <HealingToast controller={controller} />

      {/*
        Bottom: gesture tip + shape carousel. With the drawer open it moves left of the
        side panel, or steps aside for the bottom sheet on portrait phones.
      */}
      <div
        className={`absolute inset-x-0 bottom-0 flex flex-col items-center gap-1.5 p-2 transition-[padding,opacity,visibility] duration-300 roomy:p-3 ${
          drawerOpen ? 'max-sm:invisible max-sm:opacity-0 sm:pr-[304px] roomy:pr-[308px]' : ''
        }`}
      >
        <GestureTip visible={tipVisible} />
        <ShapeSelector
          activeShape={config.shape}
          onSelect={onShapeSelect}
          customizeOpen={drawerOpen}
          onToggleCustomize={() => setDrawerOpen((open) => !open)}
        />
      </div>

      <MaterialCustomizeDrawer
        open={drawerOpen}
        config={config}
        onChange={onConfigChange}
        onClose={() => setDrawerOpen(false)}
      />

      {photo && <PolaroidModal photo={photo} onClose={closePhoto} />}
    </div>
  );
}
