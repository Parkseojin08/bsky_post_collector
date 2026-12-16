import type { Post } from "../api/backend";
import { linkCard, postImages } from "../bluesky/embed";
import { usePostWarning } from "../bluesky/moderation";
import { postText, shortTime } from "../lib/format";
import { Author } from "./Author";

/**
 * 검색 결과 카드 하나 (li). hideAdult면 성인물 라벨이 붙은 글은 그리지 않는다.
 * 라벨을 받는 동안에도 그리지 않는다 (성인물이 잠깐이라도 보이지 않게).
 */
export function PostCard({ post, onSelect, hideAdult }: { post: Post; onSelect: (uri: string) => void; hideAdult: boolean }) {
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
