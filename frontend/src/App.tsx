import { useEffect, useState } from "react";
import { ApiError, getStatus, type CollectorStatus, type PostFilter } from "./api";
import { Badge } from "./Badge";
import { PHASE_SHORT, errorText } from "./format";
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

/**
 * 상태 조회 결과. fetchedAt은 마지막으로 성공한 시각, error는 마지막 시도의 오류.
 * offline: 수집기 프로세스에 닿지 못함 (꺼져 있음). 수집기와 조회 API는 따로 실행되므로, 이때도 목록·상세는 동작한다.
 */
export interface StatusSnapshot {
  status: CollectorStatus | null;
  fetchedAt: number | null;
  error: string | null;
  offline: boolean;
}

/** 선택한 글. 같은 글을 다시 눌러도 다시 읽도록 key를 함께 둔다. */
export interface Selection {
  uri: string;
  key: number;
}

export function App() {
  const [tab, setTab] = useState<Tab>("list");
  const [filter, setFilter] = useState<PostFilter>({});
  const [selection, setSelection] = useState<Selection | null>(null);
  const [snapshot, setSnapshot] = useState<StatusSnapshot>({ status: null, fetchedAt: null, error: null, offline: false });

  // 상태는 5초마다 다시 읽는다. 앞 요청이 아직 안 끝났으면 취소하고 새로 보낸다.
  useEffect(() => {
    let controller: AbortController | null = null;
    const load = async () => {
      controller?.abort();
      const current = new AbortController();
      controller = current;
      try {
        const status = await getStatus(current.signal);
        setSnapshot({ status, fetchedAt: Date.now(), error: null, offline: false });
      } catch (e) {
        if (current.signal.aborted) return;
        setSnapshot((prev) => ({ ...prev, error: errorText(e), offline: e instanceof ApiError && e.status === 0 }));
      }
    };
    void load();
    const timer = setInterval(load, STATUS_POLL_MS);
    return () => {
      clearInterval(timer);
      controller?.abort();
    };
  }, []);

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
      <header className="sticky top-0 z-10 border-b border-zinc-200 bg-white">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-4 px-4 py-3">
          <h1 className="text-lg font-semibold">Post Collector</h1>
          <nav role="tablist" aria-label="화면" className="flex gap-1">
            {TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                onClick={() => setTab(t.id)}
                className={`rounded px-3 py-1.5 text-sm ${
                  tab === t.id ? "bg-zinc-900 text-white" : "text-zinc-600 hover:bg-zinc-100"
                }`}
              >
                {t.label}
              </button>
            ))}
          </nav>
          <StatusSummary snapshot={snapshot} onClick={() => setTab("status")} />
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-4 py-4">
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
          <StatusView snapshot={snapshot} />
        </div>
      </main>
    </div>
  );
}

/** 머리글 오른쪽의 상태 요약. 누르면 상태 탭. */
function StatusSummary({ snapshot, onClick }: { snapshot: StatusSnapshot; onClick: () => void }) {
  const { status, error, offline } = snapshot;
  let badge;
  // 마지막 읽기가 실패했으면 이전 값(수집 중 등)을 머리글에 내세우지 않는다. 이전 값은 상태 탭에서 본다.
  if (offline) badge = <Badge className="bg-zinc-200 text-zinc-700">수집기 꺼짐</Badge>;
  else if (error) badge = <Badge className="bg-rose-100 text-rose-800">상태를 읽을 수 없음</Badge>;
  else if (!status) badge = <Badge className="bg-zinc-100 text-zinc-600">불러오는 중</Badge>;
  else if (status.state === "stopped") badge = <Badge className="bg-rose-100 text-rose-800">수집 멈춤</Badge>;
  else badge = <Badge className="bg-emerald-100 text-emerald-800">수집 중 · {status.phase ? PHASE_SHORT[status.phase] : "-"}</Badge>;
  return (
    <button type="button" onClick={onClick} className="ml-auto flex items-center gap-2 text-sm text-zinc-600">
      {badge}
    </button>
  );
}
