import { useEffect, useMemo, useState, type FormEvent } from "react";
import { POST_STATUSES, POST_TYPES, type PostFilter, type PostStatus, type PostType } from "../api/backend";
import { MobilePostRow } from "../components/MobilePostRow";
import { Author } from "../components/Author";
import { resolveActor } from "../bluesky/profiles";
import { Pager } from "../components/Pager";
import { usePagedPosts } from "../hooks/usePagedPosts";
import { untilNow } from "../lib/future";
import { errorText } from "../lib/format";

const STATUSES = POST_STATUSES;
const TYPES = POST_TYPES;

interface Props {
  /** 적용된 필터. 바뀌면 첫 페이지부터 다시 읽는다. */
  filter: PostFilter;
  onFilterChange: (filter: PostFilter) => void;
  onSelect: (uri: string) => void;
  /** 상세에서 보고 있는 글. 목록에서 강조한다. */
  selectedUri: string | null;
  /** 미래 글(작성 시각이 지금 뒤)을 보일지. 검색 탭과 같이 쓴다. */
  showFuture: boolean;
  onShowFutureChange: (value: boolean) => void;
}

/**
 * 목록 탭: 조건 막대, 글 줄 목록, 페이지 번호. 새 글이 계속 들어오므로 자동으로 다시 읽지 않는다.
 * '적용'과 '새로고침'은 모두 지금 화면에 입력된 조건으로 첫 페이지부터 다시 읽는다.
 * (onFilterChange에 늘 새 객체를 넘기므로 조건이 같아도 다시 읽는다.)
 */
export function PostList({ filter, onFilterChange, onSelect, selectedUri, showFuture, onShowFutureChange }: Props) {
  // 입력 중인 필터 (적용 전). 적용된 필터가 바뀌면(did 클릭 등) 따라간다.
  const [draft, setDraft] = useState<PostFilter>(filter);
  useEffect(() => setDraft(filter), [filter]);
  // 작성자 입력 (DID 또는 @핸들). 작성자가 정해져 있으면 입력칸 대신 [이름 · @핸들] 칩을 보여 준다.
  const [authorInput, setAuthorInput] = useState("");
  const [resolving, setResolving] = useState(false);
  // 휴대폰에서 조건 입력칸을 펼쳤는지 (PC에서는 늘 보인다)
  const [filtersOpen, setFiltersOpen] = useState(false);

  // 20개씩 번호로 넘긴다. filter가 새 객체면 첫 페이지부터 다시 받는다.
  // 미래 글을 끄면 until을 조건을 정한 시각(적용·새로고침·토글을 누른 때)으로 건다.
  const effective = useMemo(() => (showFuture ? filter : { ...filter, until: untilNow(filter.until) }), [filter, showFuture]);
  const paged = usePagedPosts(effective);
  const { posts, loading, loaded } = paged;
  // 작성자 핸들 확인 오류 (목록 읽기 오류는 paged.error)
  const [resolveError, setResolveError] = useState<string | null>(null);
  const error = resolveError ?? paged.error;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setFiltersOpen(false);
    void apply();
  };

  // 휴대폰의 접힌 조건 요약
  const summary =
    [filter.did ? "작성자 1명" : null, filter.status, filter.type, showFuture ? null : "미래 글 빼고"].filter(Boolean).join(", ") || "전체 글";

  /** 화면에 입력된 조건(작성자·status·type)을 적용하고 첫 페이지부터 다시 읽는다. */
  const apply = async () => {
    const base = { status: draft.status, type: draft.type };
    // 작성자 칩이 있으면 그 작성자를 유지한다. 입력이 있으면 DID나 핸들을 DID로 바꾼다.
    const text = authorInput.trim();
    if (filter.did || text === "") {
      setResolveError(null);
      onFilterChange({ ...base, did: filter.did });
      return;
    }
    setResolving(true);
    setResolveError(null);
    try {
      const did = await resolveActor(text);
      if (!did) {
        setResolveError(`"${text}" 계정을 찾을 수 없습니다. DID 또는 @핸들로 입력하세요`);
        return;
      }
      setAuthorInput("");
      onFilterChange({ ...base, did });
    } catch (err) {
      setResolveError(`핸들을 확인하지 못했습니다: ${errorText(err)}`);
    } finally {
      setResolving(false);
    }
  };

  return (
    <section className="space-y-4">
      {/* 휴대폰: 조건은 한 줄 요약으로 접어 두고 누르면 펼친다 */}
      <div className="flex items-center gap-2 sm:hidden">
        <button
          type="button"
          aria-expanded={filtersOpen}
          onClick={() => setFiltersOpen((v) => !v)}
          className="flex h-11 min-w-0 flex-1 items-center justify-between gap-2 rounded-xl border border-line bg-surface px-3.5 text-left text-[14px]"
        >
          <span className="flex min-w-0 items-center gap-1.5 truncate">
            <span className="text-mist">조건</span>
            {filter.did ? <Author did={filter.did} avatar={false} /> : <span className="text-ink">{summary}</span>}
            {filter.did && (filter.status || filter.type || !showFuture) && (
              <span className="text-mist">, {[filter.status, filter.type, showFuture ? null : "미래 글 빼고"].filter(Boolean).join(", ")}</span>
            )}
          </span>
          <span aria-hidden className={`text-mist transition-transform ${filtersOpen ? "rotate-180" : ""}`}>
            ▾
          </span>
        </button>
        <button type="button" disabled={resolving} onClick={() => void apply()} className="btn-quiet h-11">
          새로고침
        </button>
      </div>

      {/* 조건 막대. 휴대폰: 작성자 한 줄, status·type 두 칸, 버튼 한 줄. 넓은 화면: 한 줄로 */}
      <form
        onSubmit={submit}
        className={`${filtersOpen ? "grid" : "hidden"} grid-cols-2 gap-x-2 gap-y-3 rounded-2xl border border-line-soft bg-surface p-3.5 sm:flex sm:flex-wrap sm:items-end sm:gap-3 sm:p-4`}
      >
        <div className="col-span-2 flex flex-col gap-1.5 sm:min-w-64 sm:flex-1">
          <span className="text-[12px] text-mist">작성자</span>
          {filter.did ? (
            <span className="flex h-9 items-center gap-2 rounded-lg border border-accent bg-accent-soft pr-1 pl-2.5">
              <span className="min-w-0 flex-1 text-[14px]">
                <Author did={filter.did} />
              </span>
              <button
                type="button"
                aria-label="작성자 조건 지우기"
                onClick={() => onFilterChange({ ...filter, did: undefined })}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-ink-2 hover:bg-surface hover:text-ink"
              >
                ×
              </button>
            </span>
          ) : (
            <input
              aria-label="작성자 DID 또는 핸들"
              value={authorInput}
              onChange={(e) => setAuthorInput(e.target.value)}
              placeholder="did:plc:… 또는 @handle.bsky.social"
              className="field"
            />
          )}
        </div>
        <label className="flex flex-col gap-1.5">
          <span className="text-[12px] text-mist">status</span>
          <select
            value={draft.status ?? ""}
            onChange={(e) => setDraft({ ...draft, status: (e.target.value || undefined) as PostStatus | undefined })}
            className="field pr-8"
          >
            <option value="">전체</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="text-[12px] text-mist">type</span>
          <select
            value={draft.type ?? ""}
            onChange={(e) => setDraft({ ...draft, type: (e.target.value || undefined) as PostType | undefined })}
            className="field pr-8"
          >
            <option value="">전체</option>
            {TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </label>
        <label className="toggle col-span-2 justify-center sm:justify-start">
          <input type="checkbox" checked={showFuture} onChange={(e) => onShowFutureChange(e.target.checked)} />
          미래 글 보기
        </label>
        <div className="col-span-2 flex gap-2 sm:ml-auto">
          <button type="submit" disabled={resolving} className="btn-primary flex-1 sm:flex-none">
            {resolving ? "확인 중" : "적용"}
          </button>
          <button type="button" disabled={resolving} onClick={() => void apply()} className="btn-quiet hidden sm:inline-flex">
            새로고침
          </button>
        </div>
      </form>

      {error && <p className="rounded-xl bg-halt-soft px-4 py-2.5 text-[14px] text-halt">{error}</p>}

      {/* 읽는 동안 이전 결과를 흐리게 해, 새 조건의 결과로 착각하지 않게 한다 */}
      <div
        aria-busy={loading === "first"}
        className={`overflow-hidden rounded-2xl border border-line-soft bg-surface transition-opacity ${loading === "first" ? "opacity-45" : ""}`}
      >
        {loading === "first" && posts.length === 0 && <p className="px-5 py-10 text-[14px] text-mist">글을 불러오는 중입니다</p>}
        <ul className="divide-y divide-line-soft">
          {posts.map((post) => (
            <MobilePostRow
              key={post.uri}
              post={post}
              selected={post.uri === selectedUri}
              onSelect={() => onSelect(post.uri)}
              onAuthor={() => onFilterChange({ ...filter, did: post.did })}
            />
          ))}
        </ul>
        {loaded && !loading && !error && posts.length === 0 && (
          <div className="px-5 py-12">
            <p className="font-serif text-[19px] text-ink">조건에 맞는 글이 없습니다</p>
            <p className="mt-1 text-[14px] text-mist">작성자나 status·type 조건을 지우고 다시 적용해 보세요.</p>
          </div>
        )}
      </div>

      {loading === "page" && <p className="text-center text-[13px] text-mist">페이지를 불러오는 중입니다</p>}
      <Pager paged={paged} />
    </section>
  );
}
