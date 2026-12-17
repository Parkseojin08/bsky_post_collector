import { useState, type FormEvent } from "react";
import { type PostFilter } from "../api/backend";
import { Pager } from "../components/Pager";
import { PostCard } from "../components/PostCard";
import { usePagedPosts } from "../hooks/usePagedPosts";
import {
  EMPTY_FILTERS,
  LANGS,
  PERIODS,
  Q_MAX,
  badRange,
  describe,
  hasCondition,
  toPostFilter,
  type Filters,
  type Period,
} from "../lib/search";

/** '성인물 숨기기' 선택을 브라우저에 기억하는 키. 처음에는 켜져 있다. */
const HIDE_ADULT_KEY = "postCollector.hideAdult";

function loadHideAdult(): boolean {
  try {
    return localStorage.getItem(HIDE_ADULT_KEY) !== "false";
  } catch {
    return true;
  }
}

/**
 * 검색 탭: 검색어로 본문·링크 카드 제목을 찾고, 사진 있는 글만·언어·기간으로 거른다.
 * 삭제되지 않은 글(existing)만, 최신순 카드. 누르면 상세 탭.
 * 검색한 뒤에는 조건을 바꾸면 바로 다시 찾는다. 검색어는 '검색'(Enter)을 눌러야 바뀐다.
 */
interface Props {
  onSelect: (uri: string) => void;
  /** 미래 글(작성 시각이 지금 뒤)을 보일지. 목록 탭과 같이 쓴다. */
  showFuture: boolean;
  onShowFutureChange: (value: boolean) => void;
}

export function SearchView({ onSelect, showFuture, onShowFutureChange }: Props) {
  const [input, setInput] = useState("");
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  // 성인물 라벨이 붙은 글을 목록에서 뺄지. API 조건이 아니라 화면에서 거른다 (라벨은 Bluesky에서 받으므로).
  const [hideAdult, setHideAdult] = useState(loadHideAdult);
  const toggleHideAdult = (value: boolean) => {
    setHideAdult(value);
    try {
      localStorage.setItem(HIDE_ADULT_KEY, String(value));
    } catch {
      // 저장하지 못해도 이번 화면에서는 적용된다
    }
  };
  /** 마지막으로 검색한 검색어. null이면 아직 검색 전. */
  const [query, setQuery] = useState<string | null>(null);
  const [applied, setApplied] = useState<PostFilter | null>(null);
  // 20개씩 번호로 넘긴다. 조건이 바뀌면(새 객체) 첫 페이지부터 다시 받는다.
  const paged = usePagedPosts(applied);
  const { posts, loading, error } = paged;

  const run = (q: string, f: Filters, future = showFuture) => {
    if (!hasCondition(q, f) || badRange(f)) return;
    setQuery(q);
    setApplied(toPostFilter(q, f, future));
  };

  // 목록 탭에서 토글을 바꿔도 이미 검색한 결과를 다시 찾는다
  const [prevShowFuture, setPrevShowFuture] = useState(showFuture);
  if (prevShowFuture !== showFuture) {
    setPrevShowFuture(showFuture);
    if (query !== null && hasCondition(query, filters) && !badRange(filters)) setApplied(toPostFilter(query, filters, showFuture));
  }

  const submit = (e: FormEvent) => {
    e.preventDefault();
    run(input.trim(), filters);
  };

  /** 조건을 바꾼다. 이미 검색한 뒤라면 마지막 검색어로 바로 다시 찾는다. */
  const changeFilters = (patch: Partial<Filters>) => {
    const next = { ...filters, ...patch };
    setFilters(next);
    if (query !== null) run(query, next);
  };

  const canSearch = hasCondition(input.trim(), filters) && !badRange(filters);
  const summary = describe(query ?? "", filters);

  return (
    <section className="mx-auto max-w-3xl space-y-5">
      <form onSubmit={submit} className="space-y-3">
        {/* 검색어: 이 탭에서 가장 큰 것 */}
        <div className="flex items-center gap-2 rounded-2xl border border-line bg-raised p-1.5 pl-4 focus-within:border-accent">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden className="shrink-0 text-mist">
            <circle cx="11" cy="11" r="6.5" />
            <path d="m20 20-4.2-4.2" />
          </svg>
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            maxLength={Q_MAX}
            placeholder="본문이나 링크 제목에서 찾기"
            aria-label="검색어"
            className="h-11 min-w-0 flex-1 bg-transparent font-serif text-[18px] text-ink outline-none placeholder:font-sans placeholder:text-[15px] placeholder:text-mist sm:text-[20px]"
          />
          <button type="submit" disabled={!canSearch} className="btn-primary h-11 rounded-xl px-5">
            검색
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="toggle">
            <input type="checkbox" checked={filters.hasImage} onChange={(e) => changeFilters({ hasImage: e.target.checked })} />
            사진 있는 글만
          </label>
          <select aria-label="언어" value={filters.lang} onChange={(e) => changeFilters({ lang: e.target.value })} className="field rounded-full pr-8">
            {LANGS.map((l) => (
              <option key={l.value} value={l.value}>
                {l.label}
              </option>
            ))}
          </select>
          <select
            aria-label="기간"
            value={filters.period}
            onChange={(e) => changeFilters({ period: e.target.value as Period })}
            className="field rounded-full pr-8"
          >
            {PERIODS.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label}
              </option>
            ))}
          </select>
          {filters.period === "custom" && (
            <span className="flex items-center gap-1.5">
              <input type="date" aria-label="시작 날짜" value={filters.from} onChange={(e) => changeFilters({ from: e.target.value })} className="field" />
              <span className="text-mist">~</span>
              <input type="date" aria-label="끝 날짜" value={filters.to} onChange={(e) => changeFilters({ to: e.target.value })} className="field" />
            </span>
          )}
          <label className="toggle">
            <input type="checkbox" checked={hideAdult} onChange={(e) => toggleHideAdult(e.target.checked)} />
            성인물 숨기기
          </label>
          <label className="toggle">
            <input type="checkbox" checked={showFuture} onChange={(e) => onShowFutureChange(e.target.checked)} />
            미래 글 보기
          </label>
          {(filters.hasImage || filters.lang || filters.period !== "all") && (
            <button type="button" onClick={() => changeFilters(EMPTY_FILTERS)} className="h-9 px-2 text-[13px] text-mist underline-offset-4 hover:text-ink hover:underline">
              조건 지우기
            </button>
          )}
        </div>
        {badRange(filters) && <p className="text-[13px] text-halt">시작 날짜가 끝 날짜보다 늦습니다. 날짜를 바꿔 주세요.</p>}
      </form>

      {query === null && (
        <div className="rounded-2xl border border-dashed border-line px-5 py-10">
          <p className="font-serif text-[19px] text-ink">무엇을 찾을까요?</p>
          <p className="mt-1.5 max-w-md text-[14px] leading-relaxed text-mist">
            본문과 링크 카드 제목에서 찾습니다. 검색어 없이 사진·언어·기간 조건만으로도 찾을 수 있습니다. 삭제된 글은 빠집니다.
          </p>
        </div>
      )}
      {error && <p className="rounded-xl bg-halt-soft px-4 py-2.5 text-[14px] text-halt">{error}</p>}
      {loading === "first" && <p className="text-[14px] text-mist">{summary} 찾는 중입니다</p>}

      {query !== null && loading !== "first" && !error && posts.length === 0 && (
        <div className="px-1 py-6">
          <p className="font-serif text-[19px] text-ink">{summary}에 맞는 글이 없습니다</p>
          <p className="mt-1 text-[14px] text-mist">검색어를 줄이거나 기간을 넓혀 보세요.</p>
        </div>
      )}

      <ul
        aria-busy={loading === "first"}
        className={`divide-y divide-line-soft overflow-hidden rounded-2xl border border-line-soft bg-surface transition-opacity empty:hidden ${loading === "first" ? "opacity-45" : ""}`}
      >
        {posts.map((post) => (
          <PostCard key={post.uri} post={post} onSelect={onSelect} hideAdult={hideAdult} />
        ))}
      </ul>

      {loading === "page" && <p className="text-center text-[13px] text-mist">페이지를 불러오는 중입니다</p>}
      {hideAdult && posts.length > 0 && <p className="text-center text-[12px] text-mist">성인물은 숨긴 채로 보여 줍니다</p>}
      <Pager paged={paged} />
    </section>
  );
}
