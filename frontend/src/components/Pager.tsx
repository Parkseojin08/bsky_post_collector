// 번호로 넘기는 페이지 버튼 (목록·검색 탭). 데이터와 페이지 이동은 hooks/usePagedPosts.ts.
import { WINDOW, type PagedPosts } from "../hooks/usePagedPosts";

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
