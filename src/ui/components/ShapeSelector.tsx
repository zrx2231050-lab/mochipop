import { useEffect, useRef } from 'react';
import { SHAPE_PRESETS, type SquishyShapeId } from '../../types/squishy';

interface ShapeSelectorProps {
  activeShape: SquishyShapeId;
  onSelect: (shape: SquishyShapeId) => void;
  customizeOpen: boolean;
  onToggleCustomize: () => void;
}

export function ShapeSelector({
  activeShape,
  onSelect,
  customizeOpen,
  onToggleCustomize,
}: ShapeSelectorProps) {
  const barRef = useRef<HTMLDivElement | null>(null);
  const activeRef = useRef<HTMLButtonElement | null>(null);

  // Keep the active shape centred when the bar scrolls (phones). This scrolls the bar
  // itself: scrollIntoView would also scroll the HUD's clipped ancestors.
  useEffect(() => {
    const bar = barRef.current;
    const button = activeRef.current;
    if (!bar || !button || bar.scrollWidth <= bar.clientWidth) return;
    const offset =
      button.getBoundingClientRect().left - bar.getBoundingClientRect().left + bar.scrollLeft;
    bar.scrollTo({ left: offset - (bar.clientWidth - button.offsetWidth) / 2, behavior: 'smooth' });
  }, [activeShape, customizeOpen]);

  return (
    <div className="flex w-full max-w-full items-center justify-center gap-2">
      <div
        ref={barRef}
        role="radiogroup"
        aria-label="捏捏造型"
        className="cream-glass no-scrollbar pointer-events-auto flex min-w-0 items-center gap-1 overflow-x-auto rounded-full p-1 roomy:p-1.5"
      >
        {SHAPE_PRESETS.map((shape) => {
          const active = shape.id === activeShape;
          return (
            <button
              key={shape.id}
              ref={active ? activeRef : undefined}
              type="button"
              role="radio"
              aria-checked={active}
              title={shape.subtitle}
              onClick={() => onSelect(shape.id)}
              className={`jelly-btn flex shrink-0 items-center gap-1.5 rounded-full py-1.5 pl-1.5 pr-2.5 roomy:gap-2 roomy:py-2 roomy:pl-2 roomy:pr-3 ${
                active ? 'jelly-active text-cocoa-900' : 'text-cocoa-500 hover:bg-white/60'
              }`}
            >
              <span
                aria-hidden="true"
                className="relative h-6 w-6 shrink-0 rounded-full border border-white/90 shadow-[0_2px_5px_rgba(168,108,96,0.28)] roomy:h-7 roomy:w-7"
                style={{
                  background: `linear-gradient(145deg, ${shape.defaultPrimary} 30%, ${shape.defaultSecondary} 100%)`,
                }}
              >
                <span className="absolute left-[18%] top-[14%] h-[30%] w-[38%] rounded-full bg-white/75 blur-[0.5px]" />
              </span>
              <span className="whitespace-nowrap text-xs font-medium roomy:text-[13px]">
                {shape.name}
              </span>
              <span
                className={`hidden whitespace-nowrap rounded-full px-1.5 py-px text-[10px] font-medium roomy:inline ${
                  active ? 'bg-berry-400 text-white' : 'bg-cream-200 text-cocoa-500'
                }`}
              >
                {shape.badge}
              </span>
            </button>
          );
        })}
      </div>

      <button
        type="button"
        aria-expanded={customizeOpen}
        aria-controls="material-customize-drawer"
        onClick={onToggleCustomize}
        className="jelly-btn jelly-berry pointer-events-auto shrink-0 whitespace-nowrap rounded-full px-3.5 py-2.5 text-xs font-semibold roomy:px-5 roomy:py-3.5 roomy:text-sm"
      >
        ✨ 材质调色
      </button>
    </div>
  );
}
