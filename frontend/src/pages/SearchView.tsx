import { useState, type FormEvent } from "react";
import { type Post, type PostFilter } from "../api/backend";
import { Pager } from "../components/Pager";
import { usePagedPosts } from "../hooks/usePagedPosts";
import { Author } from "../components/Author";
import { linkCard, postImages } from "../bluesky/embed";
import { postText, shortTime } from "../lib/format";
import { usePostWarning } from "../bluesky/moderation";
import { untilNow } from "../lib/future";

const Q_MAX = 100;

const LANGS: { value: string; label: string }[] = [
  { value: "", label: "모든 언어" },
  { value: "ko", label: "한국어" },
  { value: "en", label: "영어" },
  { value: "ja", label: "일본어" },
  { value: "zh", label: "중국어" },
  { value: "es", label: "스페인어" },
  { value: "pt", label: "포르투갈어" },
  { value: "de", label: "독일어" },
  { value: "fr", label: "프랑스어" },
];

type Period = "all" | "1h" | "24h" | "7d" | "custom";

const PERIODS: { value: Period; label: string }[] = [
  { value: "all", label: "전체 기간" },
  { value: "1h", label: "최근 1시간" },
  { value: "24h", label: "최근 24시간" },
  { value: "7d", label: "최근 7일" },
  { value: "custom", label: "날짜 지정" },
];

const PERIOD_MS: Record<"1h" | "24h" | "7d", number> = { "1h": 3_600_000, "24h": 86_400_000, "7d": 7 * 86_400_000 };

interface Filters {
  hasImage: boolean;
  lang: string;
  period: Period;
  /** 날짜 지정: YYYY-MM-DD (로컬 날짜) */
  from: string;
  to: string;
}

const EMPTY_FILTERS: Filters = { hasImage: false, lang: "", period: "all", from: "", to: "" };

/** '성인물 숨기기' 선택을 브라우저에 기억하는 키. 처음에는 켜져 있다. */
const HIDE_ADULT_KEY = "postCollector.hideAdult";

function loadHideAdult(): boolean {
  try {
    return localStorage.getItem(HIDE_ADULT_KEY) !== "false";
  } catch {
    return true;
  }
}

/** 로컬 날짜 YYYY-MM-DD의 0시(+days일)를 ISO로. 잘못된 값이면 undefined. */
function localDayStart(date: string, days = 0): string | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return undefined;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days).toISOString();
}

/**
 * 화면의 검색 조건을 API 조건으로. 기간의 '최근'은 검색한 시각 기준. 날짜 지정의 끝 날짜는 그날 끝까지.
 * showFuture가 false면 until을 검색한 시각까지로 줄여 미래 글을 뺀다.
 */
function toPostFilter(q: string, f: Filters, showFuture: boolean): PostFilter {
  const filter: PostFilter = { status: "existing" };
  if (q) filter.q = q;
  if (f.hasImage) filter.hasImage = true;
  if (f.lang) filter.lang = f.lang;
  if (f.period === "1h" || f.period === "24h" || f.period === "7d") {
    filter.since = new Date(Date.now() - PERIOD_MS[f.period]).toISOString();
  } else if (f.period === "custom") {
    filter.since = f.from ? localDayStart(f.from) : undefined;
    filter.until = f.to ? localDayStart(f.to, 1) : undefined;
  }
  if (!showFuture) filter.until = untilNow(filter.until);
  return filter;
}

/** 검색어 없이도 조건이 하나라도 있으면 검색할 수 있다. */
function hasCondition(q: string, f: Filters): boolean {
  return q !== "" || f.hasImage || f.lang !== "" || (f.period !== "all" && (f.period !== "custom" || f.from !== "" || f.to !== ""));
}

/** 날짜 지정에서 시작이 끝보다 늦으면 잘못된 조건 (API가 400을 돌려주기 전에 막는다). */
function badRange(f: Filters): boolean {
  return f.period === "custom" && f.from !== "" && f.to !== "" && f.from > f.to;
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
  // 20개씩 번호로 넘긴다 (paging.tsx). 조건이 바뀌면(새 객체) 첫 페이지부터 다시 받는다.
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
    <section className="mx-auto max-w-3xl space-y-4">
      <form onSubmit={submit} className="space-y-3 rounded-lg border border-zinc-200 bg-white p-3">
        <div className="flex gap-2">
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            maxLength={Q_MAX}
            placeholder="주제나 제목으로 검색 (예: tennis, 날씨)"
            aria-label="검색어"
            className="min-w-0 flex-1 rounded-md border border-zinc-300 bg-white px-3 py-2 text-base"
          />
          <button
            type="submit"
            disabled={!canSearch}
            className="rounded-md bg-zinc-900 px-4 py-2 font-medium text-white hover:bg-zinc-700 disabled:bg-zinc-400"
          >
            검색
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-sm">
          <label className="flex items-center gap-1.5 rounded-md border border-zinc-300 bg-white px-2 py-1.5">
            <input type="checkbox" checked={filters.hasImage} onChange={(e) => changeFilters({ hasImage: e.target.checked })} />
            사진 있는 글만
          </label>
          <select
            aria-label="언어"
            value={filters.lang}
            onChange={(e) => changeFilters({ lang: e.target.value })}
            className="rounded-md border border-zinc-300 bg-white px-2 py-1.5"
          >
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
            className="rounded-md border border-zinc-300 bg-white px-2 py-1.5"
          >
            {PERIODS.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label}
              </option>
            ))}
          </select>
          {filters.period === "custom" && (
            <span className="flex items-center gap-1">
              <input
                type="date"
                aria-label="시작 날짜"
                value={filters.from}
                onChange={(e) => changeFilters({ from: e.target.value })}
                className="rounded-md border border-zinc-300 bg-white px-2 py-1"
              />
              <span className="text-zinc-500">~</span>
              <input
                type="date"
                aria-label="끝 날짜"
                value={filters.to}
                onChange={(e) => changeFilters({ to: e.target.value })}
                className="rounded-md border border-zinc-300 bg-white px-2 py-1"
              />
            </span>
          )}
          <label className="flex items-center gap-1.5 rounded-md border border-zinc-300 bg-white px-2 py-1.5">
            <input type="checkbox" checked={hideAdult} onChange={(e) => toggleHideAdult(e.target.checked)} />
            성인물 숨기기
          </label>
          <label className="flex items-center gap-1.5 rounded-md border border-zinc-300 bg-white px-2 py-1.5">
            <input type="checkbox" checked={showFuture} onChange={(e) => onShowFutureChange(e.target.checked)} />
            미래 글 보기
          </label>
          {(filters.hasImage || filters.lang || filters.period !== "all") && (
            <button type="button" onClick={() => changeFilters(EMPTY_FILTERS)} className="text-xs text-zinc-500 underline hover:text-zinc-800">
              조건 지우기
            </button>
          )}
        </div>
        {badRange(filters) && <p className="text-xs text-rose-700">시작 날짜가 끝 날짜보다 늦습니다</p>}
      </form>

      {query === null && (
        <p className="py-10 text-center text-sm text-zinc-500">
          본문과 링크 카드 제목에서 찾습니다. 검색어 없이 조건만으로도 찾을 수 있습니다. 삭제된 글은 빠집니다.
        </p>
      )}
      {error && <p className="rounded bg-rose-50 px-3 py-2 text-sm text-rose-800">오류: {error}</p>}
      {loading === "first" && <p className="text-sm text-zinc-500">{summary} 검색 중</p>}

      {query !== null && loading !== "first" && !error && posts.length === 0 && (
        <p className="py-10 text-center text-sm text-zinc-500">{summary}에 맞는 글이 없습니다</p>
      )}

      <ul
        aria-busy={loading === "first"}
        className={`divide-y divide-zinc-100 overflow-hidden rounded-lg border border-zinc-200 bg-white transition-opacity empty:hidden ${loading === "first" ? "opacity-50" : ""}`}
      >
        {posts.map((post) => (
          <PostCard key={post.uri} post={post} onSelect={onSelect} hideAdult={hideAdult} />
        ))}
      </ul>

      {loading === "page" && <p className="text-center text-sm text-zinc-500">페이지 불러오는 중</p>}
      {hideAdult && posts.length > 0 && <p className="text-center text-xs text-zinc-500">성인물은 숨긴 채로 보여 줍니다</p>}
      <Pager paged={paged} />
    </section>
  );
}

/** "날씨" · 사진 · 한국어 · 최근 7일 같은 조건 요약 */
function describe(q: string, f: Filters): string {
  const parts: string[] = [];
  if (q) parts.push(`"${q}"`);
  if (f.hasImage) parts.push("사진 있는 글");
  if (f.lang) parts.push(LANGS.find((l) => l.value === f.lang)?.label ?? f.lang);
  if (f.period === "custom") parts.push(`${f.from || "처음"} ~ ${f.to || "지금"}`);
  else if (f.period !== "all") parts.push(PERIODS.find((p) => p.value === f.period)!.label);
  return parts.join(" · ") || "조건";
}

/**
 * 검색 결과 카드 하나 (li). hideAdult면 성인물 라벨이 붙은 글은 그리지 않는다.
 * 라벨을 받는 동안에도 그리지 않는다 (성인물이 잠깐이라도 보이지 않게).
 */
function PostCard({ post, onSelect, hideAdult }: { post: Post; onSelect: (uri: string) => void; hideAdult: boolean }) {
  const text = postText(post.record);
  const images = postImages(post.did, post.record);
  const card = linkCard(post.did, post.record);
  const thumb = images[0]?.thumb ?? card?.thumb ?? null;
  // 작성자나 Bluesky가 성인물·잔인함 라벨을 붙인 글은 작은 그림을 흐리게 한다 (상세에서 눌러야 보인다).
  // Bluesky 라벨을 받는 동안에도 흐리게 둔다 (잠깐이라도 그대로 보이지 않게).
  const { loading: labelsLoading, reason: warning, adult } = usePostWarning(post.uri, post.record);
  const blurred = labelsLoading || warning !== null;
  if (hideAdult && (labelsLoading || adult)) return null;

  return (
    <li>
      <button
        type="button"
        onClick={() => onSelect(post.uri)}
        className="flex w-full gap-3 p-3 text-left hover:bg-zinc-50 active:bg-zinc-50"
      >
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center gap-2 text-sm">
            <Author did={post.did} />
            <time dateTime={post.created_at} className="ml-auto shrink-0 text-xs text-zinc-500 tabular-nums">{shortTime(post.created_at)}</time>
          </div>
          {text ? <p className="line-clamp-3 text-[15px] leading-snug break-words whitespace-pre-wrap">{text}</p> : <p className="text-zinc-500">(본문 없음)</p>}
          {card?.title && <p className="truncate text-sm text-sky-800">링크: {card.title}</p>}
          {images.length > 1 && <p className="text-xs text-zinc-500">사진 {images.length}장</p>}
          {warning && <p className="text-xs text-amber-700">주의: {warning}</p>}
        </div>
        {thumb && (
          <img
            src={thumb}
            alt={images[0]?.alt ?? ""}
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={(e) => (e.currentTarget.style.display = "none")}
            className={`h-20 w-20 shrink-0 rounded-md bg-zinc-100 object-cover sm:h-24 sm:w-24 ${blurred ? "blur-xl" : ""}`}
          />
        )}
      </button>
    </li>
  );
}
