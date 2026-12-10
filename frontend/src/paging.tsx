// 번호로 넘기는 페이지 (목록·검색 탭이 같이 쓴다).
// API는 cursor로 다음 페이지만 받을 수 있어(전체 개수·임의 페이지 없음), 받은 페이지를 기억해 두고
// 번호 버튼은 늘 5개 (지금 페이지 앞뒤 2개씩, 앞이나 끝에 닿으면 반대쪽으로 채움). 그 번호까지 미리 받아 두고,
// 그 뒤가 더 있으면 "…"으로 보여 준다.
import { useCallback, useEffect, useRef, useState } from "react";
import { getPosts, type Post, type PostFilter } from "./api";
import { errorText } from "./format";

export const PAGE_SIZE = 20;
/** 번호 버튼 수 (지금 페이지 앞뒤 2개씩) */
const WINDOW = 5;

/** 지금 페이지(0부터)일 때 번호 버튼에 필요한 마지막 페이지 = 미리 받아 둘 곳. 1페이지에서도 5번까지 보이게. */
const prefetchTarget = (page: number) => Math.max(page + 2, WINDOW - 1);

interface Page {
  posts: Post[];
  /** 다음 페이지 위치. 마지막 페이지면 null */
  cursor: string | null;
}

export interface PagedPosts {
  /** 지금 페이지의 글 */
  posts: Post[];
  /** 지금 페이지 (0부터) */
  page: number;
  /** 받아 둔 페이지 수 */
  loadedPages: number;
  /** 받아 둔 마지막 페이지 뒤에 더 있는지 */
  hasMore: boolean;
  /** first: 첫 페이지를 받는 중, page: 고른 페이지를 받는 중 */
  loading: "first" | "page" | null;
  /** 첫 페이지까지 받았는지 (빈 결과 표시용) */
  loaded: boolean;
  error: string | null;
  goTo: (page: number) => void;
}

/**
 * filter가 바뀌거나(새 객체) 같아도 다시 넘기면 첫 페이지부터 다시 받는다. null이면 아무것도 하지 않는다 (검색 전).
 * 요청은 한 줄로 이어 받는다 (같은 페이지를 두 번 받지 않게). 조건이 바뀌면 진행 중인 요청을 취소한다.
 */
export function usePagedPosts(filter: PostFilter | null): PagedPosts {
  const [pages, setPages] = useState<Page[]>([]);
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState<"first" | "page" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  // 비동기 요청이 최신 값을 보도록 ref로도 들고 있는다
  const pagesRef = useRef<Page[]>([]);
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const controllerRef = useRef<AbortController | null>(null);
  const filterRef = useRef<PostFilter | null>(filter);

  /** target 페이지(0부터)까지 받는다. 이미 있거나 마지막 페이지에 닿으면 멈춘다. */
  const ensure = useCallback((target: number): Promise<void> => {
    const controller = controllerRef.current;
    const current = filterRef.current;
    if (!controller || !current) return Promise.resolve();
    const run = async () => {
      while (pagesRef.current.length <= target) {
        if (controller.signal.aborted) return;
        const last = pagesRef.current.at(-1);
        if (last && last.cursor === null) return;
        const next = await getPosts({ ...current, limit: PAGE_SIZE }, last?.cursor ?? null, controller.signal);
        if (controller.signal.aborted) return;
        pagesRef.current = [...pagesRef.current, { posts: next.posts, cursor: next.cursor }];
        setPages(pagesRef.current);
      }
    };
    queueRef.current = queueRef.current.then(run, run);
    return queueRef.current;
  }, []);

  // 조건이 바뀌면 처음부터
  useEffect(() => {
    controllerRef.current?.abort();
    filterRef.current = filter;
    pagesRef.current = [];
    queueRef.current = Promise.resolve();
    setPages([]);
    setPage(0);
    setError(null);
    setLoaded(false);
    if (filter === null) {
      setLoading(null);
      return;
    }
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoading("first");
    ensure(0)
      .then(() => {
        if (controller.signal.aborted) return;
        setLoaded(true);
        setLoading(null);
        void ensure(prefetchTarget(0)).catch(() => {}); // 번호 버튼용으로 뒤 페이지를 미리
      })
      .catch((e) => {
        if (controller.signal.aborted) return;
        setError(errorText(e));
        setLoading(null);
      });
    return () => controller.abort();
  }, [filter, ensure]);

  const goTo = useCallback(
    (target: number) => {
      if (target < 0) return;
      setError(null);
      if (target < pagesRef.current.length) {
        setPage(target);
        void ensure(prefetchTarget(target)).catch(() => {});
        return;
      }
      setLoading("page");
      ensure(target)
        .then(() => {
          // 마지막 페이지를 넘는 번호면 받은 마지막 페이지로
          setPage(Math.min(target, Math.max(0, pagesRef.current.length - 1)));
          setLoading(null);
          void ensure(prefetchTarget(target)).catch(() => {});
        })
        .catch((e) => {
          if (controllerRef.current?.signal.aborted) return;
          setError(errorText(e));
          setLoading(null);
        });
    },
    [ensure],
  );

  const last = pages.at(-1);
  return {
    posts: pages[page]?.posts ?? [],
    page,
    loadedPages: pages.length,
    hasMore: last ? last.cursor !== null : false,
    loading,
    loaded,
    error,
    goTo,
  };
}

/**
 * 번호 버튼: [‹] [3] [4] [5] [6] [7] … [›]. 늘 5개 (받아 둔 페이지가 그보다 적으면 그만큼).
 * 지금 페이지 앞뒤 2개씩이고, 앞에 닿으면 뒤로(1페이지: 1~5), 마지막에 닿으면 앞으로(마지막 5개) 채운다.
 * 받아 둔 마지막 페이지 뒤가 더 있으면 "…".
 */
export function Pager({ paged }: { paged: PagedPosts }) {
  const { page, loadedPages, hasMore, loading, goTo } = paged;
  if (loadedPages === 0) return null;
  const last = loadedPages - 1;
  let start = Math.max(0, page - 2);
  let end = start + WINDOW - 1;
  if (end > last) {
    end = last;
    // 끝이 확정됐으면(더 없음) 앞으로 채운다. 더 있는데 아직 덜 받았으면 받는 대로 늘어난다.
    if (!hasMore) start = Math.max(0, end - (WINDOW - 1));
  }
  const numbers: number[] = [];
  for (let i = start; i <= end; i++) numbers.push(i);
  const more = end < last || hasMore;
  const canNext = page < last || hasMore;

  const go = (target: number) => {
    goTo(target);
    window.scrollTo({ top: 0 });
  };
  const base = "flex h-9 min-w-9 items-center justify-center rounded-md px-2 text-sm tabular-nums";

  return (
    <nav aria-label="페이지" className="flex items-center justify-center gap-1">
      <button
        type="button"
        aria-label="이전 페이지"
        disabled={page === 0 || loading !== null}
        onClick={() => go(page - 1)}
        className={`${base} text-zinc-600 hover:bg-zinc-100 disabled:text-zinc-300`}
      >
        ‹
      </button>
      {numbers.map((n) => (
        <button
          key={n}
          type="button"
          aria-current={n === page ? "page" : undefined}
          disabled={loading !== null && n !== page}
          onClick={() => n !== page && go(n)}
          className={`${base} ${n === page ? "bg-zinc-900 font-semibold text-white" : "text-zinc-700 hover:bg-zinc-100"}`}
        >
          {n + 1}
        </button>
      ))}
      {more && <span className="px-1 text-zinc-400">…</span>}
      <button
        type="button"
        aria-label="다음 페이지"
        disabled={!canNext || loading !== null}
        onClick={() => go(page + 1)}
        className={`${base} text-zinc-600 hover:bg-zinc-100 disabled:text-zinc-300`}
      >
        ›
      </button>
    </nav>
  );
}
