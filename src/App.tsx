import { useCallback, useEffect, useRef, useState } from 'react';
import { AsmrAudioEngine } from './engine/audio/AsmrAudioEngine';
import { createSquishyController } from './engine/SquishyAppController';
import {
  DEFAULT_ASMR_SETTINGS,
  DEFAULT_SQUISHY_CONFIG,
  MATERIAL_PRESETS,
  SHAPE_PRESETS,
  type AsmrSettings,
  type InteractionTool,
  type PouchStyle,
  type SquishyConfig,
  type SquishyControllerAPI,
  type SquishyShapeId,
  type SquishyStats,
} from './types/squishy';
import { StudioHUD } from './ui/StudioHUD';

const INITIAL_STATS: SquishyStats = {
  squishCount: 0,
  poppedCount: 0,
  stressRelief: 0,
  feverActive: false,
  currentDeformation: 0,
  remainingBobas: DEFAULT_SQUISHY_CONFIG.bobaCount,
  totalBobas: DEFAULT_SQUISHY_CONFIG.bobaCount,
  pouchIntact: true,
  isDemolding: false,
  fps: 60,
};

/**
 * True when nothing the HUD displays has changed. The controller may emit stats
 * every frame (fps, deformation); re-rendering the HUD for those would be waste.
 */
function sameHudStats(a: SquishyStats, b: SquishyStats): boolean {
  return (
    a.squishCount === b.squishCount &&
    a.poppedCount === b.poppedCount &&
    Math.round(a.stressRelief) === Math.round(b.stressRelief) &&
    a.feverActive === b.feverActive &&
    a.remainingBobas === b.remainingBobas &&
    a.totalBobas === b.totalBobas &&
    a.pouchIntact === b.pouchIntact &&
    a.isDemolding === b.isDemolding
  );
}

function sameConfig(a: SquishyConfig, b: SquishyConfig): boolean {
  return (Object.keys(a) as Array<keyof SquishyConfig>).every((key) => a[key] === b[key]);
}

const UNLOCK_EVENTS = ['pointerdown', 'pointerup', 'touchend', 'keydown'] as const;

export default function App() {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [controller, setController] = useState<SquishyControllerAPI | null>(null);
  const [config, setConfig] = useState<SquishyConfig>(DEFAULT_SQUISHY_CONFIG);
  const [stats, setStats] = useState<SquishyStats>(INITIAL_STATS);
  const [asmr, setAsmr] = useState<AsmrSettings>(DEFAULT_ASMR_SETTINGS);
  const [tool, setTool] = useState<InteractionTool>('knead');
  const [bootError, setBootError] = useState<string | null>(null);

  // Latest UI state, so a re-created controller (StrictMode, HMR) starts from it.
  const latest = useRef({ config, asmr, tool });
  latest.current = { config, asmr, tool };

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const start = latest.current;
    const audio = new AsmrAudioEngine(start.asmr);
    const fail = (error: unknown) => {
      audio.dispose();
      setBootError(error instanceof Error ? error.message : String(error));
    };
    let live: SquishyControllerAPI;
    try {
      live = createSquishyController(audio, start.config);
    } catch (error) {
      fail(error);
      return;
    }
    try {
      live.mount(stage);
      live.setTool(start.tool);
    } catch (error) {
      try {
        live.dispose();
      } catch {
        /* nothing more to clean up */
      }
      fail(error);
      return;
    }

    // The controller is the source of truth for config: it may change it itself
    // (tearing the pouch, clamping values). Copy, in case it hands out its own object.
    const syncConfig = () => {
      const next = { ...live.getConfig() };
      setConfig((prev) => (sameConfig(prev, next) ? prev : next));
    };
    syncConfig();

    let shown: SquishyStats | null = null;
    const offStats = live.subscribeStats((next) => {
      if (shown && sameHudStats(shown, next)) return;
      shown = { ...next };
      setStats(shown);
      syncConfig();
    });

    // Browsers only start audio inside a user gesture, and for touch that means the
    // release, not the press. Keep trying on each gesture until the context runs.
    const unlock = () => {
      if (audio.isUnlocked) {
        removeUnlockListeners();
        return;
      }
      live.unlockAudio();
      audio.unlock();
    };
    const removeUnlockListeners = () => {
      UNLOCK_EVENTS.forEach((name) => window.removeEventListener(name, unlock, true));
    };
    UNLOCK_EVENTS.forEach((name) => window.addEventListener(name, unlock, true));

    setBootError(null);
    setController(live);

    return () => {
      removeUnlockListeners();
      offStats();
      setController(null);
      live.dispose();
      audio.dispose();
    };
  }, []);

  const handleConfigChange = useCallback(
    (partial: Partial<SquishyConfig>) => {
      if (!controller) return;
      controller.updateConfig(partial);
      const next = { ...controller.getConfig() };
      setConfig((prev) => (sameConfig(prev, next) ? prev : next));
    },
    [controller]
  );

  // Picking a shape gives it its signature colors and material.
  const handleShapeSelect = useCallback(
    (id: SquishyShapeId) => {
      if (id === latest.current.config.shape) return;
      const shape = SHAPE_PRESETS.find((preset) => preset.id === id);
      if (!shape) return;
      const material = MATERIAL_PRESETS.find((preset) => preset.id === shape.defaultMaterial);
      handleConfigChange({
        shape: id,
        primaryColor: shape.defaultPrimary,
        secondaryColor: shape.defaultSecondary,
        material: shape.defaultMaterial,
        ...(material && {
          softness: material.softness,
          reboundSpeed: material.reboundSpeed,
          translucency: material.translucency,
          glitterDensity: material.glitterDensity,
        }),
      });
    },
    [handleConfigChange]
  );

  const handlePouchSelect = useCallback(
    (style: PouchStyle) => {
      if (!controller) return;
      controller.setPouchStyle(style);
      const next = { ...controller.getConfig() };
      setConfig((prev) => (sameConfig(prev, next) ? prev : next));
    },
    [controller]
  );

  const handleToolSelect = useCallback(
    (next: InteractionTool) => {
      controller?.setTool(next);
      setTool(next);
    },
    [controller]
  );

  const handleAsmrChange = useCallback(
    (partial: Partial<AsmrSettings>) => {
      controller?.setAsmrSettings(partial);
      setAsmr((prev) => ({ ...prev, ...partial }));
    },
    [controller]
  );

  return (
    <div
      className="relative h-dvh w-full overflow-clip bg-[radial-gradient(120%_90%_at_50%_30%,#fffaf5_0%,#fdf0e6_55%,#f9e2d6_100%)]"
      onContextMenu={(e) => e.preventDefault()}
    >
      {/* 3D stage: the controller mounts its canvas here and owns all pointer input on it. */}
      <div ref={stageRef} className="absolute inset-0 touch-none" />

      {controller && (
        <StudioHUD
          controller={controller}
          config={config}
          stats={stats}
          asmr={asmr}
          tool={tool}
          onConfigChange={handleConfigChange}
          onShapeSelect={handleShapeSelect}
          onPouchSelect={handlePouchSelect}
          onToolSelect={handleToolSelect}
          onAsmrChange={handleAsmrChange}
        />
      )}

      {bootError && (
        <div className="absolute inset-0 z-50 flex items-center justify-center p-6">
          <div role="alert" className="cream-glass-strong max-w-sm rounded-[28px] p-6 text-center">
            <h2 className="m-0 text-base font-semibold text-cocoa-900">捏捏工坊没能启动</h2>
            <p className="mb-1 mt-2 text-sm text-cocoa-500">
              3D 画面初始化失败，可能是浏览器未开启 WebGL。
            </p>
            <p className="m-0 select-text break-words text-xs text-cocoa-400">{bootError}</p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="jelly-btn jelly-berry mt-4 rounded-full px-5 py-2.5 text-sm font-semibold"
            >
              刷新重试
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
