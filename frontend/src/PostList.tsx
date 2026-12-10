import { useEffect, useRef, useState, type FormEvent } from "react";
import { getPosts, type Post, type PostFilter, type PostStatus, type PostType } from "./api";
import { Author } from "./Author";
import { Badge } from "./Badge";
import { resolveActor } from "./profiles";
import { STATUS_BADGE, TYPE_BADGE, errorText, formatTime, postText, shortTime } from "./format";

const STATUSES: PostStatus[] = ["existing", "delete", "account_deleted"];
const TYPES: PostType[] = ["create", "update", "delete"];

interface Props {
  /** 적용된 필터. 바뀌면 첫 페이지부터 다시 읽는다. */
  filter: PostFilter;
  onFilterChange: (filter: PostFilter) => void;
  onSelect: (uri: string) => void;
  /** 상세에서 보고 있는 글. 목록에서 강조한다. */
  selectedUri: string | null;
}

/**
 * 목록 탭: 필터, 표, 더 보기. 새 글이 계속 들어오므로 자동으로 다시 읽지 않는다.
 * '적용'과 '새로고침'은 모두 지금 화면에 입력된 조건으로 첫 페이지부터 다시 읽는다.
 * (onFilterChange에 늘 새 객체를 넘기므로 조건이 같아도 다시 읽는다.)
 */
export function PostList({ filter, onFilterChange, onSelect, selectedUri }: Props) {
  // 입력 중인 필터 (적용 전). 적용된 필터가 바뀌면(did 클릭 등) 따라간다.
  const [draft, setDraft] = useState<PostFilter>(filter);
  useEffect(() => setDraft(filter), [filter]);
  // 작성자 입력 (DID 또는 @핸들). 작성자가 정해져 있으면 입력칸 대신 [이름 · @핸들] 칩을 보여 준다.
  const [authorInput, setAuthorInput] = useState("");
  const [resolving, setResolving] = useState(false);
  // 휴대폰에서 조건 입력칸을 펼쳤는지 (PC에서는 늘 보인다)
  const [filtersOpen, setFiltersOpen] = useState(false);

  const [posts, setPosts] = useState<Post[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  // first: 첫 페이지(필터 적용·새로고침), more: 더 보기
  const [loading, setLoading] = useState<"first" | "more" | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const moreRef = useRef<AbortController | null>(null);

  // 첫 페이지. 필터 적용·새로고침 때 앞 요청(더 보기 포함)을 취소한다.
  useEffect(() => {
    moreRef.current?.abort();
    const controller = new AbortController();
    setLoading("first");
    setError(null);
    getPosts(filter, null, controller.signal)
      .then((page) => {
        setPosts(page.posts);
        setCursor(page.cursor);
        setLoaded(true);
      })
      .catch((e) => {
        if (controller.signal.aborted) return;
        setPosts([]);
        setCursor(null);
        setError(errorText(e));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(null);
      });
    return () => controller.abort();
  }, [filter]);

  const loadMore = () => {
    if (!cursor || loading) return;
    const controller = new AbortController();
    moreRef.current = controller;
    setLoading("more");
    setError(null);
    getPosts(filter, cursor, controller.signal)
      .then((page) => {
        setPosts((prev) => [...prev, ...page.posts]);
        setCursor(page.cursor);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(errorText(e));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(null);
      });
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setFiltersOpen(false);
    void apply();
  };

  // 휴대폰의 접힌 조건 요약 (예: "@alice.bsky.social · delete")
  const summary = [filter.did ? "작성자 1명" : null, filter.status, filter.type].filter(Boolean).join(", ") || "전체 글";

  /** 화면에 입력된 조건(작성자·status·type)을 적용하고 첫 페이지부터 다시 읽는다. */
  const apply = async () => {
    const base = { status: draft.status, type: draft.type };
    // 작성자 칩이 있으면 그 작성자를 유지한다. 입력이 있으면 DID나 핸들을 DID로 바꾼다.
    const text = authorInput.trim();
    if (filter.did || text === "") {
      onFilterChange({ ...base, did: filter.did });
      return;
    }
    setResolving(true);
    setError(null);
    try {
      const did = await resolveActor(text);
      if (!did) {
        setError(`"${text}" 계정을 찾을 수 없습니다 (DID 또는 @핸들로 입력)`);
        return;
      }
      setAuthorInput("");
      onFilterChange({ ...base, did });
    } catch (err) {
      setError(`핸들을 확인하지 못했습니다: ${errorText(err)}`);
    } finally {
      setResolving(false);
    }
  };

  return (
    <section className="space-y-3">
      {/* 휴대폰: 조건은 한 줄 요약으로 접어 두고 누르면 펼친다 */}
      <div className="flex items-center gap-2 sm:hidden">
        <button
          type="button"
          aria-expanded={filtersOpen}
          onClick={() => setFiltersOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-lg border border-zinc-200 bg-white px-3 py-2.5 text-left text-sm"
        >
          <span className="min-w-0 truncate">
            <span className="text-zinc-500">조건 </span>
            {filter.did ? <Author did={filter.did} avatar={false} /> : summary}
            {filter.did && (filter.status || filter.type) && <span className="text-zinc-500">, {[filter.status, filter.type].filter(Boolean).join(", ")}</span>}
          </span>
          <span aria-hidden className={`text-zinc-400 transition-transform ${filtersOpen ? "rotate-180" : ""}`}>
            ▾
          </span>
        </button>
        <button
          type="button"
          disabled={resolving}
          onClick={() => void apply()}
          className="rounded-lg border border-zinc-200 bg-white px-3 py-2.5 text-sm"
        >
          새로고침
        </button>
      </div>

      {/* 휴대폰: 작성자 한 줄, status·type 두 칸, 버튼 한 줄. PC: 한 줄로 */}
      <form
        onSubmit={submit}
        className={`${filtersOpen ? "grid" : "hidden"} grid-cols-2 gap-2 rounded-lg border border-zinc-200 bg-white p-3 text-sm sm:flex sm:flex-wrap sm:items-end`}
      >
        <div className="col-span-2 flex flex-col gap-1 sm:min-w-64 sm:flex-1">
          <span className="text-xs text-zinc-500">작성자</span>
          {filter.did ? (
            <span className="flex items-center gap-2 rounded-md border border-zinc-300 bg-zinc-50 px-2.5 py-1.5 sm:py-1">
              <span className="min-w-0 flex-1">
                <Author did={filter.did} />
              </span>
              <button
                type="button"
                aria-label="작성자 조건 지우기"
                onClick={() => onFilterChange({ ...filter, did: undefined })}
                className="shrink-0 rounded px-1.5 text-zinc-500 hover:bg-zinc-200 hover:text-zinc-900"
              >
                ×
              </button>
            </span>
          ) : (
            <input
              aria-label="작성자 DID 또는 핸들"
              value={authorInput}
              onChange={(e) => setAuthorInput(e.target.value)}
              placeholder="did:plc:... 또는 @handle.bsky.social"
              className="rounded-md border border-zinc-300 px-2.5 py-2 text-sm sm:py-1.5"
            />
          )}
        </div>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-zinc-500">status</span>
          <select
            value={draft.status ?? ""}
            onChange={(e) => setDraft({ ...draft, status: (e.target.value || undefined) as PostStatus | undefined })}
            className="rounded-md border border-zinc-300 bg-white px-2 py-2 sm:py-1.5"
          >
            <option value="">전체</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-zinc-500">type</span>
          <select
            value={draft.type ?? ""}
            onChange={(e) => setDraft({ ...draft, type: (e.target.value || undefined) as PostType | undefined })}
            className="rounded-md border border-zinc-300 bg-white px-2 py-2 sm:py-1.5"
          >
            <option value="">전체</option>
            {TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </label>
        <div className="col-span-2 flex gap-2 sm:contents">
          <button
            type="submit"
            disabled={resolving}
            className="flex-1 rounded-md bg-zinc-900 px-3 py-2 font-medium text-white hover:bg-zinc-700 disabled:bg-zinc-400 sm:flex-none sm:py-1.5"
          >
            {resolving ? "확인 중" : "적용"}
          </button>
          <button
            type="button"
            disabled={resolving}
            onClick={() => void apply()}
            className="hidden rounded-md border border-zinc-300 bg-white px-3 py-2 hover:bg-zinc-100 sm:block sm:py-1.5"
          >
            새로고침
          </button>
        </div>
      </form>

      {error && <p className="rounded bg-rose-50 px-3 py-2 text-sm text-rose-800">오류: {error}</p>}
      {loading === "first" && <p className="text-sm text-zinc-500">불러오는 중</p>}

      {/* 읽는 동안 이전 결과를 흐리게 해, 새 조건의 결과로 착각하지 않게 한다 */}
      <div
        aria-busy={loading === "first"}
        className={`overflow-hidden rounded-lg border border-zinc-200 bg-white transition-opacity ${loading === "first" ? "opacity-50" : ""}`}
      >
        {/* 휴대폰: 한 줄에 한 글 (작성자·시각 / 본문 / 상태) */}
        <ul className="divide-y divide-zinc-100 sm:hidden">
          {posts.map((post) => (
            <MobileRow
              key={post.uri}
              post={post}
              selected={post.uri === selectedUri}
              onSelect={() => onSelect(post.uri)}
              onAuthor={() => onFilterChange({ ...filter, did: post.did })}
            />
          ))}
        </ul>
        <table className="hidden w-full text-left text-sm sm:table">
          <thead className="border-b border-zinc-200 bg-zinc-50 text-xs text-zinc-500">
            <tr>
              <th className="px-3 py-2 font-medium whitespace-nowrap">작성 시각</th>
              <th className="px-3 py-2 font-medium">작성자</th>
              <th className="px-3 py-2 font-medium">본문</th>
              <th className="px-3 py-2 font-medium">status</th>
              <th className="px-3 py-2 font-medium">type</th>
            </tr>
          </thead>
          <tbody>
            {posts.map((post) => {
              const text = postText(post.record);
              return (
                <tr
                  key={post.uri}
                  tabIndex={0}
                  aria-current={post.uri === selectedUri ? "true" : undefined}
                  onClick={() => onSelect(post.uri)}
                  onKeyDown={(e) => {
                    // 행 안의 did 버튼에서 누른 키는 그 버튼이 처리한다
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelect(post.uri);
                    }
                  }}
                  className={`cursor-pointer border-b border-zinc-100 last:border-0 focus:outline-2 focus:-outline-offset-2 focus:outline-sky-500 ${
                    post.uri === selectedUri ? "bg-sky-50" : "hover:bg-zinc-50"
                  }`}
                >
                  <td className="px-3 py-2 text-xs whitespace-nowrap text-zinc-600 tabular-nums">{formatTime(post.created_at)}</td>
                  <td className="max-w-56 px-3 py-2">
                    <button
                      type="button"
                      aria-label="이 작성자의 글만 보기"
                      onClick={(e) => {
                        e.stopPropagation();
                        onFilterChange({ ...filter, did: post.did });
                      }}
                      className="block max-w-full text-left text-sm hover:underline"
                    >
                      <Author did={post.did} avatar={false} />
                    </button>
                  </td>
                  <td className="max-w-xl px-3 py-2">
                    {text ? (
                      <span className="line-clamp-2 break-all">{text}</span>
                    ) : (
                      <span className="text-zinc-500">(본문 없음)</span>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <Badge className={STATUS_BADGE[post.status]}>{post.status}</Badge>
                  </td>
                  <td className="px-3 py-2">
                    <Badge className={TYPE_BADGE[post.type]}>{post.type}</Badge>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {loaded && !loading && !error && posts.length === 0 && (
          <p className="px-3 py-6 text-center text-sm text-zinc-500">조건에 맞는 글이 없습니다</p>
        )}
      </div>

      <div className="flex items-center justify-center gap-3 text-sm text-zinc-500">
        <span>{posts.length}건</span>
        {loading === "more" ? (
          <span>불러오는 중</span>
        ) : loading ? null : cursor ? (
          <button type="button" onClick={loadMore} className="rounded-md border border-zinc-300 bg-white px-5 py-2 hover:bg-zinc-100 sm:py-1.5">
            더 보기
          </button>
        ) : (
          loaded && posts.length > 0 && <span>마지막 페이지</span>
        )}
      </div>
    </section>
  );
}

/** 휴대폰 목록의 한 줄. 줄 전체를 누르면 상세, 작성자를 누르면 그 작성자 글만. */
function MobileRow({ post, selected, onSelect, onAuthor }: { post: Post; selected: boolean; onSelect: () => void; onAuthor: () => void }) {
  const text = postText(post.record);
  return (
    <li
      tabIndex={0}
      aria-current={selected ? "true" : undefined}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect();
        }
      }}
      className={`cursor-pointer px-3 py-3 active:bg-zinc-50 ${selected ? "bg-sky-50" : ""}`}
    >
      <div className="flex items-center gap-2 text-sm">
        <button
          type="button"
          aria-label="이 작성자의 글만 보기"
          onClick={(e) => {
            e.stopPropagation();
            onAuthor();
          }}
          className="min-w-0 flex-1 text-left"
        >
          <Author did={post.did} />
        </button>
        <time dateTime={post.created_at} className="shrink-0 text-xs text-zinc-500 tabular-nums">
          {shortTime(post.created_at)}
        </time>
      </div>
      {text ? (
        <p className="mt-1.5 line-clamp-3 text-[15px] leading-snug break-words">{text}</p>
      ) : (
        <p className="mt-1.5 text-sm text-zinc-500">(본문 없음)</p>
      )}
      {(post.status !== "existing" || post.type !== "create") && (
        <div className="mt-2 flex gap-1.5">
          {post.status !== "existing" && <Badge className={STATUS_BADGE[post.status]}>{post.status}</Badge>}
          {post.type !== "create" && <Badge className={TYPE_BADGE[post.type]}>{post.type}</Badge>}
        </div>
      )}
    </li>
  );
}
