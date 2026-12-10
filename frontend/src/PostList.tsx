import { useEffect, useRef, useState, type FormEvent } from "react";
import { getPosts, type Post, type PostFilter, type PostStatus, type PostType } from "./api";
import { Author } from "./Author";
import { Badge } from "./Badge";
import { resolveActor } from "./profiles";
import { STATUS_BADGE, TYPE_BADGE, errorText, formatTime, postText } from "./format";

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
    void apply();
  };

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
      <form onSubmit={submit} className="flex flex-wrap items-end gap-2 rounded border border-zinc-200 bg-white p-3 text-sm">
        <div className="flex min-w-64 flex-1 flex-col gap-1">
          <span className="text-xs text-zinc-500">작성자</span>
          {filter.did ? (
            <span className="flex items-center gap-2 rounded border border-zinc-300 bg-zinc-50 px-2 py-1">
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
              className="rounded border border-zinc-300 px-2 py-1.5 text-sm"
            />
          )}
        </div>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-zinc-500">status</span>
          <select
            value={draft.status ?? ""}
            onChange={(e) => setDraft({ ...draft, status: (e.target.value || undefined) as PostStatus | undefined })}
            className="rounded border border-zinc-300 px-2 py-1.5"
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
            className="rounded border border-zinc-300 px-2 py-1.5"
          >
            <option value="">전체</option>
            {TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </label>
        <button
          type="submit"
          disabled={resolving}
          className="rounded bg-zinc-900 px-3 py-1.5 text-white hover:bg-zinc-700 disabled:bg-zinc-400"
        >
          {resolving ? "확인 중" : "적용"}
        </button>
        <button
          type="button"
          disabled={resolving}
          onClick={() => void apply()}
          className="rounded border border-zinc-300 px-3 py-1.5 hover:bg-zinc-100"
        >
          새로고침
        </button>
      </form>

      {error && <p className="rounded bg-rose-50 px-3 py-2 text-sm text-rose-800">오류: {error}</p>}
      {loading === "first" && <p className="text-sm text-zinc-500">불러오는 중</p>}

      {/* 읽는 동안 이전 결과를 흐리게 해, 새 조건의 결과로 착각하지 않게 한다 */}
      <div
        aria-busy={loading === "first"}
        className={`overflow-x-auto rounded border border-zinc-200 bg-white transition-opacity ${loading === "first" ? "opacity-50" : ""}`}
      >
        <table className="w-full text-left text-sm">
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
                  <td className="px-3 py-2 font-mono text-xs whitespace-nowrap text-zinc-600">{formatTime(post.created_at)}</td>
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
          <button type="button" onClick={loadMore} className="rounded border border-zinc-300 bg-white px-4 py-1.5 hover:bg-zinc-100">
            더 보기
          </button>
        ) : (
          loaded && posts.length > 0 && <span>마지막 페이지</span>
        )}
      </div>
    </section>
  );
}
