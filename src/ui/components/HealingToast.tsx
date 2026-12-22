import { useEffect, useRef, useState } from 'react';
import { CircleDot, Flame, Heart, Scissors, Sparkles, type LucideIcon } from 'lucide-react';
import type { HealingEvent, SquishyControllerAPI } from '../../types/squishy';

interface ToastItem extends HealingEvent {
  key: number;
}

const KIND_STYLE: Record<HealingEvent['kind'], { Icon: LucideIcon; bubble: string }> = {
  squish: { Icon: Heart, bubble: 'bg-berry-100 text-berry-500' },
  pop: { Icon: CircleDot, bubble: 'bg-[#dff1ff] text-[#4d9fe0]' },
  fever: { Icon: Flame, bubble: 'bg-peach-200 text-[#f0763c]' },
  tear: { Icon: Scissors, bubble: 'bg-taro-200 text-[#8d68e0]' },
  demold: { Icon: Sparkles, bubble: 'bg-[#dcf5e3] text-[#3fa866]' },
};

const MAX_TOASTS = 2;
/** Matches the toast-float animation in index.css. */
const TOAST_MS = 2600;

/** Floating pastel bubbles for healing events. Never intercepts pointer input. */
export function HealingToast({ controller }: { controller: SquishyControllerAPI }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const seq = useRef(0);

  useEffect(() => {
    const timers = new Set<number>();
    const unsubscribe = controller.subscribeHealing((event) => {
      const key = ++seq.current;
      setToasts((prev) => [...prev.slice(-(MAX_TOASTS - 1)), { ...event, key }]);
      const timer = window.setTimeout(() => {
        timers.delete(timer);
        setToasts((prev) => prev.filter((toast) => toast.key !== key));
      }, TOAST_MS);
      timers.add(timer);
    });
    return () => {
      unsubscribe();
      timers.forEach((timer) => window.clearTimeout(timer));
    };
  }, [controller]);

  return (
    <div
      aria-live="polite"
      className="pointer-events-none absolute inset-x-0 top-[calc(var(--hud-top,84px)+10px)] flex flex-col items-center gap-1.5 px-4"
    >
      {toasts.map(({ key, kind, text }) => {
        const { Icon, bubble } = KIND_STYLE[kind] ?? KIND_STYLE.squish;
        return (
          <div
            key={key}
            className="cream-glass animate-toast-float flex max-w-full items-center gap-1.5 rounded-full py-1 pl-1 pr-3.5 text-[13px] font-medium text-cocoa-700 roomy:text-sm"
          >
            <span
              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${bubble}`}
            >
              <Icon className="h-3.5 w-3.5" strokeWidth={2.4} />
            </span>
            <span className="truncate">{text}</span>
          </div>
        );
      })}
    </div>
  );
}
