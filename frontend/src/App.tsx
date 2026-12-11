import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ApiError,
  COLLECTOR_PORTS,
  SUPERVISOR_ENABLED,
  getCollectorStatus,
  getManagedCollectors,
  type ManagedCollector,
  type PostFilter,
} from "./api/backend";
import { type CollectorSnapshot } from "./lib/collectors";
import { errorText } from "./lib/format";
import { TABS, type Tab } from "./lib/tabs";
import { BottomTabs } from "./components/BottomTabs";
import { StatusSummary } from "./components/StatusSummary";
import { ThemeToggle } from "./components/ThemeToggle";
import { PostDetail } from "./pages/PostDetail";
import { PostList } from "./pages/PostList";
import { SearchView } from "./pages/SearchView";
import { StatusView } from "./pages/StatusView";
import { loadShowFuture, saveShowFuture } from "./lib/future";

// 탭 4개(목록/검색/상세/상태). 세 화면은 늘 렌더하고 보이지 않는 탭만 숨겨, 탭을 오가도 목록의 필터·불러온 페이지가 남는다.
// 목록 필터와 선택한 글은 App이 가진다 (상세에서 did를 누르면 목록 필터를 바꾸기 때문).

const STATUS_POLL_MS = 5000;

/** 선택한 글. 같은 글을 다시 눌러도 다시 읽도록 key를 함께 둔다. */
export interface Selection {
  uri: string;
  key: number;
  /** 글을 누른 탭과 그때의 스크롤 위치. 상세의 '뒤로'가 그 자리로 돌아간다. */
  from: { tab: Tab; scrollY: number } | null;
}

export function App() {
  const [tab, setTab] = useState<Tab>("list");
  const [filter, setFilter] = useState<PostFilter>({});
  // 미래 글(작성 시각이 지금 뒤) 보기. 목록·검색 탭이 같이 쓰고 브라우저에 기억한다.
  const [showFuture, setShowFutureState] = useState(loadShowFuture);
  const setShowFuture = (value: boolean) => {
    setShowFutureState(value);
    saveShowFuture(value);
  };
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

  // 탭을 바꾼 뒤 그 탭이 그려지고 나서 맞출 스크롤 위치
  const pendingScroll = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (pendingScroll.current === null) return;
    window.scrollTo(0, pendingScroll.current);
    pendingScroll.current = null;
  }, [tab]);

  const selectPost = (uri: string) => {
    // 목록·검색 탭은 숨겨 둘 뿐 그대로 남아 있어 페이지·조건이 유지된다. 스크롤 위치만 기억해 둔다.
    const from = tab === "list" || tab === "search" ? { tab, scrollY: window.scrollY } : null;
    setSelection((prev) => ({ uri, key: (prev?.key ?? 0) + 1, from }));
    pendingScroll.current = 0;
    setTab("detail");
  };

  /** 상세의 '뒤로': 글을 누른 탭으로 돌아가 그때의 스크롤 위치로 */
  const goBack = () => {
    if (!selection?.from) return;
    pendingScroll.current = selection.from.scrollY;
    setTab(selection.from.tab);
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
          <PostList filter={filter} onFilterChange={setFilter} showFuture={showFuture} onShowFutureChange={setShowFuture} onSelect={selectPost} selectedUri={selection?.uri ?? null} />
        </div>
        <div hidden={tab !== "search"}>
          <SearchView onSelect={selectPost} showFuture={showFuture} onShowFutureChange={setShowFuture} />
        </div>
        <div hidden={tab !== "detail"}>
          <PostDetail selection={selection} onDidClick={filterByDid} onBack={goBack} />
        </div>
        <div hidden={tab !== "status"}>
          <StatusView collectors={collectors} managed={managed} onChanged={() => setPollKey((k) => k + 1)} />
        </div>
      </main>
      <BottomTabs tab={tab} onChange={setTab} />
    </div>
  );
}
