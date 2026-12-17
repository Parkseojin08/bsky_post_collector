import type { Post } from "../api/backend";
import { STATUS_BADGE, TYPE_BADGE, formatTime, postText, shortTime } from "../lib/format";
import { Author } from "./Author";
import { Badge } from "./Badge";

/**
 * 목록의 글 한 줄. 줄 전체를 누르면 상세, 작성자를 누르면 그 작성자 글만.
 * 휴대폰: 작성자·시각 / 본문 / (기본값이 아닐 때만) 상태.
 * 넓은 화면(sm 이상): 왼쪽에 작성 시각 칸, 가운데 작성자와 본문, 오른쪽에 status·type.
 * 고른 글은 왼쪽에 파란 선을 긋는다.
 */
export function MobilePostRow({ post, selected, onSelect, onAuthor }: { post: Post; selected: boolean; onSelect: () => void; onAuthor: () => void }) {
  const text = postText(post.record);
  const changed = post.status !== "existing" || post.type !== "create";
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
      className={`group relative cursor-pointer px-4 py-3.5 transition-colors focus:-outline-offset-2 sm:grid sm:grid-cols-[6.5rem_1fr_auto] sm:gap-5 sm:px-5 sm:py-4 ${
        selected ? "bg-accent-soft/60" : "hover:bg-canvas/60"
      }`}
    >
      {selected && <span aria-hidden className="absolute inset-y-2 left-0 w-[3px] rounded-r bg-accent" />}
      {/* 넓은 화면의 시각 칸 */}
      <time dateTime={post.created_at} title={formatTime(post.created_at)} className="hidden pt-0.5 text-[13px] leading-tight text-mist tabular-nums sm:block">
        {formatTime(post.created_at).slice(5, 10)}
        <span className="block text-[15px] font-medium text-ink-2">{formatTime(post.created_at).slice(11, 16)}</span>
      </time>

      <div className="min-w-0">
        <div className="flex items-center gap-2 text-[14px]">
          <button
            type="button"
            aria-label="이 작성자의 글만 보기"
            onClick={(e) => {
              e.stopPropagation();
              onAuthor();
            }}
            className="min-w-0 flex-1 text-left hover:[&_.font-semibold]:underline sm:flex-none"
          >
            <Author did={post.did} />
          </button>
          <time dateTime={post.created_at} className="ml-auto shrink-0 text-[12px] text-mist tabular-nums sm:hidden">
            {shortTime(post.created_at)}
          </time>
        </div>
        {text ? (
          <p className="mt-1.5 line-clamp-3 font-serif text-[16px] leading-[1.6] break-words text-ink sm:line-clamp-2">{text}</p>
        ) : (
          <p className="mt-1.5 text-[14px] text-mist">본문이 없는 글입니다</p>
        )}
        {changed && (
          <div className="mt-2 flex gap-1.5 sm:hidden">
            {post.status !== "existing" && <Badge className={STATUS_BADGE[post.status]}>{post.status}</Badge>}
            {post.type !== "create" && <Badge className={TYPE_BADGE[post.type]}>{post.type}</Badge>}
          </div>
        )}
      </div>

      {/* 넓은 화면: status·type을 늘 보여 준다 */}
      <div className="hidden flex-col items-end gap-1.5 pt-0.5 sm:flex">
        <Badge className={STATUS_BADGE[post.status]}>{post.status}</Badge>
        <Badge className={TYPE_BADGE[post.type]}>{post.type}</Badge>
      </div>
    </li>
  );
}
