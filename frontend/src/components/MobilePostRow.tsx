import type { Post } from "../api/backend";
import { STATUS_BADGE, TYPE_BADGE, postText, shortTime } from "../lib/format";
import { Author } from "./Author";
import { Badge } from "./Badge";

/** 휴대폰 목록의 한 줄. 줄 전체를 누르면 상세, 작성자를 누르면 그 작성자 글만. */
export function MobilePostRow({ post, selected, onSelect, onAuthor }: { post: Post; selected: boolean; onSelect: () => void; onAuthor: () => void }) {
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
