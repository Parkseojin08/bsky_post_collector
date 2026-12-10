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
import { Badge } from "./Badge";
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
      <header className="sticky top-0 z-10 border-b border-zinc-200 bg-white">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-4 px-4 py-3">
          <h1 className="text-lg font-semibold cursor-pointer" onClick={() => setTab("list")}>
            Post Collector
          </h1>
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
          <StatusSummary collectors={collectors} onClick={() => setTab("status")} />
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
          <StatusView collectors={collectors} managed={managed} onChanged={() => setPollKey((k) => k + 1)} />
        </div>
      </main>
    </div>
  );
}

/** 머리글 오른쪽의 수집기 요약 (몇 개 중 몇 개가 수집 중인지). 누르면 상태 탭. */
function StatusSummary({ collectors, onClick }: { collectors: CollectorSnapshot[]; onClick: () => void }) {
  const counts = countKinds(collectors);
  const total = collectors.length;
  const problem = counts.stopped + counts.error;
  let className = "bg-emerald-100 text-emerald-800";
  if (counts.running === 0) className = "bg-zinc-200 text-zinc-700";
  if (problem > 0) className = "bg-rose-100 text-rose-800";
  return (
    <button type="button" onClick={onClick} className="ml-auto flex items-center gap-2 text-sm text-zinc-600" title="수집기 상태 보기">
      <Badge className={className}>
        수집기 {counts.running}/{total} 수집 중
        {counts.stopped > 0 && ` · 멈춤 ${counts.stopped}`}
        {counts.offline > 0 && ` · 꺼짐 ${counts.offline}`}
        {counts.error > 0 && ` · 확인 불가 ${counts.error}`}
      </Badge>
    </button>
  );
}
