import { useEffect, useRef, useState, type FormEvent } from "react";
import { getPosts, type Post } from "./api";
import { contentWarning, linkCard, postImages } from "./embed";
import { errorText, formatTime, postText } from "./format";

const Q_MAX = 100;

/** 검색 탭: 검색어로 본문·링크 카드 제목을 찾아 카드로 보여 준다. 삭제되지 않은 글(existing)만, 최신순. 누르면 상세 탭. */
export function SearchView({ onSelect }: { onSelect: (uri: string) => void }) {
  const [input, setInput] = useState("");
  const [query, setQuery] = useState<string | null>(null);
  const [searchKey, setSearchKey] = useState(0);
  const [posts, setPosts] = useState<Post[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState<"first" | "more" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const moreRef = useRef<AbortController | null>(null);

  // 검색어가 바뀌거나 같은 검색어로 다시 검색하면 첫 페이지부터 읽는다.
  useEffect(() => {
    if (query === null) return;
    moreRef.current?.abort();
    const controller = new AbortController();
    setLoading("first");
    setError(null);
    getPosts({ q: query, status: "existing" }, null, controller.signal)
      .then((page) => {
        setPosts(page.posts);
        setCursor(page.cursor);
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
  }, [query, searchKey]);

  const loadMore = () => {
    if (!cursor || loading || query === null) return;
    const controller = new AbortController();
    moreRef.current = controller;
    setLoading("more");
    setError(null);
    getPosts({ q: query, status: "existing" }, cursor, controller.signal)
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
    const q = input.trim();
    if (!q) return;
    setQuery(q);
    setSearchKey((k) => k + 1);
  };

  return (
    <section className="mx-auto max-w-3xl space-y-4">
      <form onSubmit={submit} className="flex gap-2">
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          maxLength={Q_MAX}
          placeholder="주제나 제목으로 검색 (예: tennis, 날씨)"
          aria-label="검색어"
          className="flex-1 rounded border border-zinc-300 bg-white px-3 py-2 text-base"
        />
        <button
          type="submit"
          disabled={!input.trim()}
          className="rounded bg-zinc-900 px-4 py-2 text-white hover:bg-zinc-700 disabled:bg-zinc-400"
        >
          검색
        </button>
      </form>

      {query === null && <p className="py-10 text-center text-sm text-zinc-500">본문과 링크 카드 제목에서 찾습니다. 삭제된 글은 빠집니다.</p>}
      {error && <p className="rounded bg-rose-50 px-3 py-2 text-sm text-rose-800">오류: {error}</p>}
      {loading === "first" && <p className="text-sm text-zinc-500">"{query}" 검색 중</p>}

      {query !== null && loading !== "first" && !error && posts.length === 0 && (
        <p className="py-10 text-center text-sm text-zinc-500">"{query}"에 맞는 글이 없습니다</p>
      )}

      <ul aria-busy={loading === "first"} className={`space-y-3 transition-opacity ${loading === "first" ? "opacity-50" : ""}`}>
        {posts.map((post) => (
          <li key={post.uri}>
            <PostCard post={post} onSelect={onSelect} />
          </li>
        ))}
      </ul>

      {posts.length > 0 && (
        <div className="flex items-center justify-center gap-3 text-sm text-zinc-500">
          <span>{posts.length}건</span>
          {loading === "more" ? (
            <span>불러오는 중</span>
          ) : loading ? null : cursor ? (
            <button type="button" onClick={loadMore} className="rounded border border-zinc-300 bg-white px-4 py-1.5 hover:bg-zinc-100">
              더 보기
            </button>
          ) : (
            <span>마지막 결과</span>
          )}
        </div>
      )}
    </section>
  );
}

function PostCard({ post, onSelect }: { post: Post; onSelect: (uri: string) => void }) {
  const text = postText(post.record);
  const images = postImages(post.did, post.record);
  const card = linkCard(post.did, post.record);
  const thumb = images[0]?.thumb ?? card?.thumb ?? null;
  // 작성자가 성인물·잔인함 라벨을 붙인 글은 작은 그림을 흐리게 한다 (상세에서 눌러야 보인다)
  const warning = contentWarning(post.record);

  return (
    <button
      type="button"
      onClick={() => onSelect(post.uri)}
      className="flex w-full gap-3 rounded border border-zinc-200 bg-white p-3 text-left hover:border-zinc-400 focus:outline-2 focus:outline-sky-500"
    >
      <div className="min-w-0 flex-1 space-y-1">
        <p className="flex gap-2 text-xs text-zinc-500">
          <span className="truncate font-mono">{post.did}</span>
          <span className="shrink-0">{formatTime(post.created_at)}</span>
        </p>
        {text ? <p className="line-clamp-3 break-words whitespace-pre-wrap">{text}</p> : <p className="text-zinc-500">(본문 없음)</p>}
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
          className={`h-24 w-24 shrink-0 rounded bg-zinc-100 object-cover ${warning ? "blur-xl" : ""}`}
        />
      )}
    </button>
  );
}
