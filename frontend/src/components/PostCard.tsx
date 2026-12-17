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
      <button type="button" onClick={() => onSelect(post.uri)} className="flex w-full gap-4 px-4 py-4 text-left transition-colors hover:bg-canvas/60 sm:px-5">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-[14px]">
            <Author did={post.did} />
            <time dateTime={post.created_at} className="ml-auto shrink-0 text-[12px] text-mist tabular-nums">
              {shortTime(post.created_at)}
            </time>
          </div>
          {text ? (
            <p className="mt-2 line-clamp-3 font-serif text-[16px] leading-[1.6] break-words whitespace-pre-wrap text-ink">{text}</p>
          ) : (
            <p className="mt-2 text-[14px] text-mist">본문이 없는 글입니다</p>
          )}
          {(card?.title || images.length > 1 || warning) && (
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
              {card?.title && <span className="max-w-full truncate text-accent">{card.title}</span>}
              {images.length > 1 && <span className="text-mist">사진 {images.length}장</span>}
              {warning && <span className="text-ember">주의: {warning}</span>}
            </div>
          )}
        </div>
        {thumb && (
          <img
            src={thumb}
            alt={images[0]?.alt ?? ""}
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={(e) => (e.currentTarget.style.display = "none")}
            className={`h-20 w-20 shrink-0 rounded-xl bg-quiet-soft object-cover sm:h-24 sm:w-24 ${blurred ? "blur-xl" : ""}`}
          />
        )}
      </button>
    </li>
  );
}
