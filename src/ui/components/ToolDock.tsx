import { useEffect, useRef, useState } from 'react';
import { Hand, MoveDiagonal, Pointer, Zap, type LucideIcon } from 'lucide-react';
import type { InteractionTool } from '../../types/squishy';

interface ToolMeta {
  id: InteractionTool;
  name: string;
  hint: string;
  Icon: LucideIcon;
}

const TOOLS: ToolMeta[] = [
  { id: 'knead', name: '揉捏', hint: '按住揉搓·体积鼓起', Icon: Hand },
  { id: 'poke', name: '戳戳', hint: '深戳凹陷·戳破爆珠', Icon: Pointer },
  { id: 'stretch', name: '拉扯', hint: '拉长弹回·Q弹拉丝', Icon: MoveDiagonal },
  { id: 'slap', name: '拍拍', hint: '连拍震荡·果冻狂晃', Icon: Zap },
];

/** How long the hint chip stays up after a tool is picked. */
const HINT_MS = 2600;

interface ToolDockProps {
  activeTool: InteractionTool;
  onSelect: (tool: InteractionTool) => void;
}

export function ToolDock({ activeTool, onSelect }: ToolDockProps) {
  const [hintTool, setHintTool] = useState<InteractionTool | null>(null);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  const flashHint = (tool: InteractionTool) => {
    window.clearTimeout(timer.current);
    setHintTool(tool);
    timer.current = window.setTimeout(() => setHintTool(null), HINT_MS);
  };

  return (
    <div
      role="toolbar"
      aria-label="手感工具"
      aria-orientation="vertical"
      className="cream-glass pointer-events-auto flex flex-col gap-0.5 rounded-[20px] p-1 roomy:gap-1 roomy:rounded-[26px] roomy:p-1.5"
    >
      {TOOLS.map(({ id, name, hint, Icon }) => {
        const active = id === activeTool;
        return (
          <div key={id} className="relative">
            <button
              type="button"
              aria-pressed={active}
              aria-label={`${name}:${hint}`}
              onClick={() => {
                onSelect(id);
                flashHint(id);
              }}
              onPointerEnter={(e) => {
                if (e.pointerType !== 'mouse') return;
                window.clearTimeout(timer.current);
                setHintTool(id);
              }}
              onPointerLeave={(e) => {
                if (e.pointerType !== 'mouse') return;
                setHintTool((current) => (current === id ? null : current));
              }}
              className={`jelly-btn flex h-10 w-10 flex-col items-center justify-center gap-0.5 rounded-2xl tiny:h-9 tiny:w-9 roomy:h-14 roomy:w-14 roomy:rounded-[20px] ${
                active ? 'jelly-active text-berry-600' : 'text-cocoa-500 hover:bg-white/60'
              }`}
            >
              <Icon className="h-[18px] w-[18px] roomy:h-5 roomy:w-5" strokeWidth={2.2} />
              <span className="hidden text-[11px] font-medium leading-none roomy:block">{name}</span>
            </button>
            <span
              aria-hidden="true"
              className={`cream-glass-strong pointer-events-none absolute left-full top-1/2 ml-2 -translate-y-1/2 whitespace-nowrap rounded-full px-3 py-1 text-[11px] text-cocoa-700 transition-opacity duration-300 ${
                hintTool === id ? 'opacity-100' : 'opacity-0'
              }`}
            >
              <b className="mr-1.5 font-semibold text-berry-600 roomy:hidden">{name}</b>
              {hint}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** One-line gesture tip. Fades out once `visible` goes false. */
export function GestureTip({ visible }: { visible: boolean }) {
  return (
    <p
      aria-hidden={!visible}
      className={`cream-glass pointer-events-none m-0 max-w-full truncate rounded-full px-3 py-0.5 text-[10px] text-cocoa-500 transition-all duration-700 roomy:px-4 roomy:py-1 roomy:text-xs ${
        visible ? 'translate-y-0 opacity-100' : 'translate-y-1 opacity-0'
      }`}
    >
      拖动空白处可旋转视角 · 双击或切换工具体验不同手感
    </p>
  );
}
