import { TABS, type Tab } from "../lib/tabs";

/** 휴대폰 아래쪽 탭 바 (엄지가 닿는 곳). PC에서는 숨긴다. */
export function BottomTabs({ tab, onChange }: { tab: Tab; onChange: (tab: Tab) => void }) {
  return (
    <nav
      role="tablist"
      aria-label="화면"
      className="fixed inset-x-0 bottom-0 z-20 grid grid-cols-4 border-t border-line bg-surface/95 pb-[env(safe-area-inset-bottom)] backdrop-blur sm:hidden"
    >
      {TABS.map((t) => {
        const active = tab === t.id;
        return (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(t.id)}
            className={`relative flex flex-col items-center gap-0.5 pt-2.5 pb-2 text-[11px] ${active ? "font-semibold text-ink" : "text-mist"}`}
          >
            {/* 고른 탭 위의 짧은 선 */}
            <span aria-hidden className={`absolute top-0 h-0.5 w-8 rounded-full ${active ? "bg-accent" : "bg-transparent"}`} />
            <span className={active ? "text-accent" : ""}>
              <TabIcon id={t.id} />
            </span>
            {t.label}
          </button>
        );
      })}
    </nav>
  );
}

/** 탭 아이콘 (선 아이콘, currentColor). 상태 탭은 수평선 위의 해. */
export function TabIcon({ id, size = 22 }: { id: Tab; size?: number }) {
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.8,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
  };
  if (id === "list")
    return (
      <svg {...common}>
        <path d="M9 6h11M9 12h11M9 18h11" />
        <path d="M4 6h1.5M4 12h1.5M4 18h1.5" />
      </svg>
    );
  if (id === "search")
    return (
      <svg {...common}>
        <circle cx="11" cy="11" r="6.5" />
        <path d="m20 20-4.2-4.2" />
      </svg>
    );
  if (id === "detail")
    return (
      <svg {...common}>
        <path d="M6 4h12v16H6z" />
        <path d="M9 9h6M9 13h6M9 17h3" />
      </svg>
    );
  return (
    <svg {...common}>
      <path d="M2.5 17h19" />
      <path d="M7 17a5 5 0 0 1 10 0" />
      <path d="M12 6.5V8M5.6 9.6l1 1M18.4 9.6l-1 1" />
    </svg>
  );
}
