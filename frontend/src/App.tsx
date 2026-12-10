import { useEffect, useState } from "react";
import {
  ApiError,
  COLLECTOR_PORTS,
  SUPERVISOR_ENABLED,
  getCollectorStatus,
  getManagedCollectors,
  type ManagedCollector,
  type PostFilter,
} from "./api";
import { countKinds, type CollectorSnapshot } from "./collectors";
import { errorText } from "./format";
import { PostDetail } from "./PostDetail";
import { PostList } from "./PostList";
import { SearchView } from "./SearchView";
import { StatusView } from "./StatusView";

// 탭 4개(목록/검색/상세/상태). 세 화면은 늘 렌더하고 보이지 않는 탭만 숨겨, 탭을 오가도 목록의 필터·불러온 페이지가 남는다.
// 목록 필터와 선택한 글은 App이 가진다 (상세에서 did를 누르면 목록 필터를 바꾸기 때문).

type Tab = "list" | "search" | "detail" | "status";

const TABS: { id: Tab; label: string }[] = [
  { id: "list", label: "목록" },
  { id: "search", label: "검색" },
  { id: "detail", label: "상세" },
  { id: "status", label: "상태" },
];

const STATUS_POLL_MS = 5000;

/** 선택한 글. 같은 글을 다시 눌러도 다시 읽도록 key를 함께 둔다. */
export interface Selection {
  uri: string;
  key: number;
}

export function App() {
  const [tab, setTab] = useState<Tab>("list");
  const [filter, setFilter] = useState<PostFilter>({});
  const [selection, setSelection] = useState<Selection | null>(null);
  const [collectors, setCollectors] = useState<CollectorSnapshot[]>(() =>
    COLLECTOR_PORTS.map((port) => ({ port, status: null, fetchedAt: null, error: null, offline: false })),
  );
  // 관리 창구(bun run collectors)가 알려 주는 수집기 프로세스 목록. 켜고 끄기에 쓴다. null이면 아직 모름.
  const [managed, setManaged] = useState<{ list: ManagedCollector[] | null; error: string | null }>({ list: null, error: null });
  // 켜기·끄기 직후 바로 다시 읽도록 바꾸는 값
  const [pollKey, setPollKey] = useState(0);

  // 수집기 상태는 5초마다 모든 포트에 동시에 묻는다. 앞 요청이 아직 안 끝났으면 취소하고 새로 보낸다.
  useEffect(() => {
    let controller: AbortController | null = null;
    const update = (port: number, patch: Partial<CollectorSnapshot>) =>
      setCollectors((prev) => prev.map((s) => (s.port === port ? { ...s, ...patch } : s)));
    const load = async () => {
      controller?.abort();
      const current = new AbortController();
      controller = current;
      await Promise.all([
        ...COLLECTOR_PORTS.map(async (port) => {
          try {
            const status = await getCollectorStatus(port, current.signal);
            update(port, { status, fetchedAt: Date.now(), error: null, offline: false });
          } catch (e) {
            if (current.signal.aborted) return;
            update(port, { error: errorText(e), offline: e instanceof ApiError && e.status === 0 });
          }
        }),
        (async () => {
          if (!SUPERVISOR_ENABLED) return;
          try {
            setManaged({ list: await getManagedCollectors(current.signal), error: null });
          } catch (e) {
            if (!current.signal.aborted) setManaged({ list: null, error: errorText(e) });
          }
        })(),
      ]);
    };
    void load();
    const timer = setInterval(load, STATUS_POLL_MS);
    return () => {
      clearInterval(timer);
      controller?.abort();
    };
  }, [pollKey]);

  const selectPost = (uri: string) => {
    setSelection((prev) => ({ uri, key: (prev?.key ?? 0) + 1 }));
    setTab("detail");
  };

  // did를 누르면 그 작성자 글만 본다. status·type 필터는 그대로 둔다.
  const filterByDid = (did: string) => {
    setFilter((prev) => ({ ...prev, did }));
    setTab("list");
  };

  return (
    <div className="min-h-screen bg-zinc-50 text-zinc-900">
      <header className="sticky top-0 z-20 border-b border-zinc-200 bg-white/95 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center gap-4 px-4 py-2.5 sm:py-3">
          <h1 className="cursor-pointer text-base font-bold tracking-tight sm:text-lg" onClick={() => setTab("list")}>
            Post Collector
          </h1>
          {/* PC: 위쪽 탭. 휴대폰에서는 아래쪽 탭 바를 쓴다 */}
          <nav role="tablist" aria-label="화면" className="hidden gap-1 sm:flex">
            {TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                onClick={() => setTab(t.id)}
                className={`rounded-md px-3 py-1.5 text-sm ${
                  tab === t.id ? "bg-zinc-900 font-medium text-white" : "text-zinc-600 hover:bg-zinc-100"
                }`}
              >
                {t.label}
              </button>
            ))}
          </nav>
          <StatusSummary collectors={collectors} onClick={() => setTab("status")} />
          <ThemeToggle />
        </div>
      </header>
      {/* 휴대폰에서는 아래쪽 탭 바에 가리지 않도록 아래 여백을 둔다 */}
      <main className="mx-auto max-w-6xl px-3 pt-3 pb-[calc(5rem+env(safe-area-inset-bottom))] sm:px-4 sm:py-4">
        <div hidden={tab !== "list"}>
          <PostList filter={filter} onFilterChange={setFilter} onSelect={selectPost} selectedUri={selection?.uri ?? null} />
        </div>
        <div hidden={tab !== "search"}>
          <SearchView onSelect={selectPost} />
        </div>
        <div hidden={tab !== "detail"}>
          <PostDetail selection={selection} onDidClick={filterByDid} />
        </div>
        <div hidden={tab !== "status"}>
          <StatusView collectors={collectors} managed={managed} onChanged={() => setPollKey((k) => k + 1)} />
        </div>
      </main>
      <BottomTabs tab={tab} onChange={setTab} />
    </div>
  );
}

const THEME_KEY = "postCollector.theme";

/**
 * 밝은 화면 / 어두운 화면 토글. html의 dark 클래스를 바꾸고 선택을 브라우저에 기억한다.
 * 처음 테마는 index.html의 스크립트가 그리기 전에 정한다 (기본은 밝은 화면, 어두운 화면을 고른 적이 있으면 어둡게).
 */
export function ThemeToggle() {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains("dark"));
  const toggle = () => {
    const next = !dark;
    setDark(next);
    document.documentElement.classList.toggle("dark", next);
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", next ? "#0a1120" : "#16233f");
    try {
      localStorage.setItem(THEME_KEY, next ? "dark" : "light");
    } catch {
      // 저장하지 못해도 이번 화면에서는 바뀐다
    }
  };
  const label = dark ? "밝은 화면으로" : "어두운 화면으로";
  return (
    <button
      type="button"
      onClick={toggle}
      aria-label={label}
      title={label}
      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50"
    >
      {dark ? (
        // 해: 누르면 밝은 화면
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
        </svg>
      ) : (
        // 달: 누르면 어두운 화면
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" />
        </svg>
      )}
    </button>
  );
}

/** 휴대폰 아래쪽 탭 바 (엄지가 닿는 곳). PC에서는 숨긴다. */
function BottomTabs({ tab, onChange }: { tab: Tab; onChange: (tab: Tab) => void }) {
  return (
    <nav
      role="tablist"
      aria-label="화면"
      className="fixed inset-x-0 bottom-0 z-20 grid grid-cols-4 border-t border-zinc-200 bg-white/95 pb-[env(safe-area-inset-bottom)] backdrop-blur sm:hidden"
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
            className={`flex flex-col items-center gap-0.5 py-2 text-[11px] ${active ? "font-semibold text-sky-600" : "text-zinc-500"}`}
          >
            <TabIcon id={t.id} />
            {t.label}
          </button>
        );
      })}
    </nav>
  );
}

/** 탭 아이콘 (선 아이콘, currentColor). */
function TabIcon({ id }: { id: Tab }) {
  const common = { width: 22, height: 22, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };
  if (id === "list")
    return (
      <svg {...common}>
        <path d="M8 6h12M8 12h12M8 18h12" />
        <circle cx="4" cy="6" r="1" />
        <circle cx="4" cy="12" r="1" />
        <circle cx="4" cy="18" r="1" />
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
        <path d="M7 3h7l4 4v14H7z" />
        <path d="M14 3v4h4M10 12h5M10 16h5" />
      </svg>
    );
  return (
    <svg {...common}>
      <path d="M3 12h4l2.5-6 5 12 2.5-6H21" />
    </svg>
  );
}

/** 머리글 오른쪽의 수집기 요약 (몇 개 중 몇 개가 수집 중인지). 누르면 상태 탭. */
function StatusSummary({ collectors, onClick }: { collectors: CollectorSnapshot[]; onClick: () => void }) {
  const counts = countKinds(collectors);
  const total = collectors.length;
  const problem = counts.stopped + counts.error;
  // 점 색: 문제가 있으면 빨강, 하나도 안 돌면 회색, 그 밖에는 초록
  const dot = problem > 0 ? "bg-rose-500" : counts.running === 0 ? "bg-zinc-400" : "bg-emerald-500";
  const extra = [
    counts.stopped > 0 && `멈춤 ${counts.stopped}`,
    counts.offline > 0 && `꺼짐 ${counts.offline}`,
    counts.error > 0 && `확인 불가 ${counts.error}`,
  ].filter(Boolean);
  return (
    <button
      type="button"
      onClick={onClick}
      title="수집기 상태 보기"
      aria-label={`수집기 ${total}개 중 ${counts.running}개 수집 중${extra.length ? `, ${extra.join(", ")}` : ""}`}
      className="ml-auto flex items-center gap-2 rounded-full border border-zinc-200 bg-white px-3 py-1 text-sm text-zinc-700 tabular-nums hover:bg-zinc-50"
    >
      <span className={`h-2 w-2 rounded-full ${dot}`} />
      <span>
        <span className="hidden sm:inline">수집 중 </span>
        {counts.running}/{total}
      </span>
      {extra.length > 0 && <span className="hidden text-xs text-zinc-500 sm:inline">{extra.join(", ")}</span>}
    </button>
  );
}
