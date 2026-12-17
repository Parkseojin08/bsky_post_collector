import { useLayoutEffect, useRef, useState } from "react";
import { type PostFilter } from "./api/backend";
import { useCollectorStatus } from "./hooks/useCollectorStatus";
import { type Tab } from "./lib/tabs";
import { BottomTabs } from "./components/BottomTabs";
import { StatusSummary } from "./components/StatusSummary";
import { TabNav } from "./components/TabNav";
import { ThemeToggle } from "./components/ThemeToggle";
import { PostDetail } from "./pages/PostDetail";
import { PostList } from "./pages/PostList";
import { SearchView } from "./pages/SearchView";
import { StatusView } from "./pages/StatusView";
import { loadShowFuture, saveShowFuture } from "./lib/future";

// 탭 4개(목록/검색/상세/상태). 세 화면은 늘 렌더하고 보이지 않는 탭만 숨겨, 탭을 오가도 목록의 필터·불러온 페이지가 남는다.
// 목록 필터와 선택한 글은 App이 가진다 (상세에서 did를 누르면 목록 필터를 바꾸기 때문).
// 넓은 화면(lg)은 왼쪽 세로 막대, 그보다 좁으면 위쪽 머리글, 휴대폰은 아래쪽 탭 바.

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
  // 수집기 상태(5초마다)와 관리 창구의 수집기 목록
  const { collectors, managed, refresh } = useCollectorStatus();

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
    <div className="min-h-screen bg-canvas font-sans text-ink lg:grid lg:grid-cols-[15rem_1fr]">
      {/* 넓은 화면: 왼쪽 세로 막대 (이름, 탭, 수집기 요약, 테마) */}
      <aside className="sticky top-0 hidden h-screen flex-col gap-7 border-r border-line-soft px-3 py-5 lg:flex">
        <Brand onClick={() => setTab("list")} />
        <TabNav tab={tab} onChange={setTab} vertical />
        <div className="mt-auto space-y-1">
          <StatusSummary collectors={collectors} onClick={() => setTab("status")} block />
          <ThemeToggle withLabel />
        </div>
      </aside>

      <div className="min-w-0">
        {/* 좁은 화면: 위쪽 머리글. 휴대폰에서는 탭을 아래쪽 탭 바로 옮긴다 */}
        <header className="sticky top-0 z-20 border-b border-line-soft bg-canvas/90 backdrop-blur lg:hidden">
          <div className="flex items-center gap-3 px-4 py-2.5">
            <Brand onClick={() => setTab("list")} />
            <div className="hidden sm:block">
              <TabNav tab={tab} onChange={setTab} />
            </div>
            <div className="ml-auto flex items-center gap-1">
              <StatusSummary collectors={collectors} onClick={() => setTab("status")} />
              <ThemeToggle />
            </div>
          </div>
        </header>
        {/* 휴대폰에서는 아래쪽 탭 바에 가리지 않도록 아래 여백을 둔다 */}
        <main className="mx-auto max-w-5xl px-3 pt-4 pb-[calc(5.5rem+env(safe-area-inset-bottom))] sm:px-6 sm:pt-6 sm:pb-12 lg:px-10 lg:pt-9">
          <div hidden={tab !== "list"}>
            <PostList
              filter={filter}
              onFilterChange={setFilter}
              showFuture={showFuture}
              onShowFutureChange={setShowFuture}
              onSelect={selectPost}
              selectedUri={selection?.uri ?? null}
            />
          </div>
          <div hidden={tab !== "search"}>
            <SearchView onSelect={selectPost} showFuture={showFuture} onShowFutureChange={setShowFuture} />
          </div>
          <div hidden={tab !== "detail"}>
            <PostDetail selection={selection} onDidClick={filterByDid} onBack={goBack} />
          </div>
          <div hidden={tab !== "status"}>
            <StatusView collectors={collectors} managed={managed} onChanged={refresh} active={tab === "status"} />
          </div>
        </main>
      </div>
      <BottomTabs tab={tab} onChange={setTab} />
    </div>
  );
}

/** 이름표: 수평선 위로 떠오르는 해 모양과 이름. 누르면 목록. */
function Brand({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="flex items-center gap-2.5 px-1 text-left" aria-label="Post Collector, 목록으로">
      <svg width="26" height="26" viewBox="0 0 26 26" aria-hidden className="shrink-0">
        <path d="M7 15.5a6 6 0 0 1 12 0z" className="fill-accent" />
        <path d="M2 15.5h22" className="stroke-ink" strokeWidth="1.6" strokeLinecap="round" />
        <path d="M6.5 19.5h13" className="stroke-mist" strokeWidth="1.2" strokeLinecap="round" />
      </svg>
      <span className="font-serif text-[17px] font-semibold tracking-tight whitespace-nowrap">Post Collector</span>
    </button>
  );
}
