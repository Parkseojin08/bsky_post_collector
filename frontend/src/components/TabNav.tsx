import { animate } from "animejs";
import { useLayoutEffect, useRef } from "react";
import { TABS, type Tab } from "../lib/tabs";
import { reduceMotion } from "../lib/motion";
import { TabIcon } from "./BottomTabs";

/**
 * 탭 이동 (PC). vertical은 왼쪽 세로 막대(넓은 화면), 아니면 머리글 가로 줄.
 * 고른 탭 뒤의 바탕(표시)이 anime.js로 새 탭 자리까지 미끄러져 간다. 처음 그릴 때와 동작 줄이기에서는 바로 그 자리에 둔다.
 */
export function TabNav({ tab, onChange, vertical = false }: { tab: Tab; onChange: (tab: Tab) => void; vertical?: boolean }) {
  const indicator = useRef<HTMLSpanElement>(null);
  const buttons = useRef(new Map<Tab, HTMLButtonElement>());
  const placed = useRef(false);

  useLayoutEffect(() => {
    const el = indicator.current;
    const target = buttons.current.get(tab);
    if (!el || !target) return;
    const to = { x: target.offsetLeft, y: target.offsetTop, width: target.offsetWidth, height: target.offsetHeight };
    if (!placed.current || reduceMotion()) {
      placed.current = true;
      el.style.transform = `translate(${to.x}px, ${to.y}px)`;
      el.style.width = `${to.width}px`;
      el.style.height = `${to.height}px`;
      return;
    }
    const animation = animate(el, { x: to.x, y: to.y, width: to.width, height: to.height, duration: 520, ease: "outExpo" });
    return () => {
      animation.pause();
    };
  }, [tab]);

  return (
    <nav role="tablist" aria-label="화면" className={`relative ${vertical ? "flex flex-col gap-0.5" : "flex items-center gap-0.5"}`}>
      <span
        ref={indicator}
        aria-hidden
        className="pointer-events-none absolute top-0 left-0 rounded-lg bg-surface ring-1 ring-line"
      />
      {TABS.map((t) => {
        const active = tab === t.id;
        return (
          <button
            key={t.id}
            ref={(node) => {
              if (node) buttons.current.set(t.id, node);
              else buttons.current.delete(t.id);
            }}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(t.id)}
            className={`relative flex items-center gap-2.5 rounded-lg text-[14px] transition-colors ${
              vertical ? "h-10 px-3" : "h-8 px-3"
            } ${active ? "font-semibold text-ink" : "text-mist hover:text-ink"}`}
          >
            {vertical && (
              <span className={active ? "text-accent" : ""}>
                <TabIcon id={t.id} size={18} />
              </span>
            )}
            {t.label}
          </button>
        );
      })}
    </nav>
  );
}
