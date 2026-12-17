import { animate, stagger } from "animejs";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ApiError, getPost, type Post } from "../api/backend";
import type { Selection } from "../App";
import { Author } from "../components/Author";
import { Badge } from "../components/Badge";
import { linkCard, postImages, safeHref, type LinkCard, type PostImage } from "../bluesky/embed";
import { usePostWarning } from "../bluesky/moderation";
import { STATUS_BADGE, TYPE_BADGE, errorText, formatTime, postText } from "../lib/format";
import { reduceMotion } from "../lib/motion";

interface Props {
  selection: Selection | null;
  onDidClick: (did: string) => void;
  /** 글을 누른 탭(목록·검색)의 같은 페이지·위치로 돌아간다 */
  onBack: () => void;
}

const BACK_LABEL = { list: "목록으로", search: "검색 결과로" } as const;

/** 상세 탭 위의 '뒤로' 버튼. 목록·검색에서 글을 눌러 들어왔을 때만 보인다 (불러오는 중·오류일 때도). */
export function PostDetail({ selection, onDidClick, onBack }: Props) {
  const from = selection?.from?.tab;
  const label = from === "list" || from === "search" ? BACK_LABEL[from] : null;
  return (
    <div className="mx-auto max-w-2xl space-y-4">
      {label && (
        <button type="button" onClick={onBack} className="-ml-2 inline-flex h-9 items-center gap-1.5 rounded-lg px-2 text-[14px] text-ink-2 hover:bg-surface hover:text-ink">
          <span aria-hidden>‹</span> {label}
        </button>
      )}
      <DetailBody selection={selection} onDidClick={onDidClick} />
    </div>
  );
}

/** 상세 탭: 목록에서 고른 글을 GET /posts?uri= 로 다시 읽어 보여 준다 (목록을 읽은 뒤 바뀌었을 수 있으므로). */
function DetailBody({ selection, onDidClick }: Omit<Props, "onBack">) {
  const [post, setPost] = useState<Post | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const article = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!selection) return;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setPost(null);
    getPost(selection.uri, controller.signal)
      .then(setPost)
      .catch((e) => {
        if (controller.signal.aborted) return;
        setError(e instanceof ApiError && e.status === 404 ? "없는 글입니다" : errorText(e));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [selection]);

  // 글을 열면 본문이 아래에서 살짝 올라온다 (고른 글이 바뀌었다는 표시)
  useLayoutEffect(() => {
    if (!post || !article.current || reduceMotion()) return;
    const animation = animate(article.current.children, { y: { from: 10 }, opacity: { from: 0 }, duration: 420, delay: stagger(50), ease: "outQuart" });
    return () => {
      animation.revert();
    };
  }, [post]);

  if (!selection) {
    return (
      <div className="rounded-2xl border border-dashed border-line px-5 py-12">
        <p className="font-serif text-[19px] text-ink">고른 글이 없습니다</p>
        <p className="mt-1 text-[14px] text-mist">목록이나 검색에서 글을 누르면 여기에서 자세히 봅니다.</p>
      </div>
    );
  }
  if (loading) return <p className="py-10 text-[14px] text-mist">글을 불러오는 중입니다</p>;
  if (error)
    return (
      <div className="space-y-2">
        <p className="font-mono text-[12px] break-all text-mist">{selection.uri}</p>
        <p className="rounded-xl bg-halt-soft px-4 py-2.5 text-[14px] text-halt">{error}</p>
      </div>
    );
  if (!post) return null;

  const text = postText(post.record);
  const langs = Array.isArray(post.record.langs) ? post.record.langs.join(", ") : null;
  const images = postImages(post.did, post.record);
  const card = linkCard(post.did, post.record);

  return (
    // 읽는 순서: 작성자와 본문 → 사진·링크 → 기록 정보 → record 원문 (원문은 접어 둔다)
    <article ref={article} className="space-y-4">
      {post.status !== "existing" && (
        <p className="rounded-xl bg-ember-soft px-4 py-2.5 text-[14px] text-ember">
          {post.status === "delete" ? "삭제된 글입니다." : "작성자 계정이 삭제된 글입니다."} 아래는 마지막으로 받은 내용입니다.
        </p>
      )}

      <div className="rounded-2xl border border-line-soft bg-surface px-5 pt-5 pb-6 sm:px-7 sm:pt-6 sm:pb-8">
        <div className="flex items-center justify-between gap-3">
          <button type="button" title="이 작성자의 글만 보기" onClick={() => onDidClick(post.did)} className="min-w-0 text-left text-[14px] hover:[&_.font-semibold]:underline">
            <Author did={post.did} />
          </button>
          <time dateTime={post.created_at} className="shrink-0 text-[13px] text-mist tabular-nums">
            {formatTime(post.created_at).slice(0, 16)}
          </time>
        </div>
        {text ? (
          <p className="mt-5 font-serif text-[19px] leading-[1.75] break-words whitespace-pre-wrap text-ink sm:text-[21px]">{text}</p>
        ) : (
          <p className="mt-5 text-[14px] text-mist">본문이 없는 글입니다</p>
        )}
      </div>

      {images.length > 0 && <Images key={post.uri} uri={post.uri} record={post.record} images={images} />}
      {card && <Card card={card} />}

      <div className="rounded-2xl border border-line-soft bg-surface px-5 py-4 sm:px-7">
        <h2 className="mb-1 text-[13px] font-semibold text-ink-2">수집 기록</h2>
        {/* 휴대폰: 이름 위, 값 아래. 넓은 화면: 두 칸 */}
        <dl className="grid grid-cols-1 text-[14px] sm:grid-cols-[7.5rem_1fr]">
          <Row label="상태">
            <span className="flex gap-1.5">
              <Badge className={STATUS_BADGE[post.status]}>{post.status}</Badge>
              <Badge className={TYPE_BADGE[post.type]}>{post.type}</Badge>
            </span>
          </Row>
          <Row label="작성 시각">
            <span className="tabular-nums">{formatTime(post.created_at)}</span>
          </Row>
          <Row label="수정 시각">
            {post.updated_at ? <span className="tabular-nums">{formatTime(post.updated_at)}</span> : <span className="text-mist">수정 없음</span>}
          </Row>
          {langs && <Row label="언어">{langs}</Row>}
          <Row label="작성자 DID">
            <span className="font-mono text-[12px] break-all text-ink-2">{post.did}</span>
          </Row>
          <Row label="uri">
            <span className="font-mono text-[12px] break-all text-ink-2">{post.uri}</span>
          </Row>
        </dl>
      </div>

      <details className="group rounded-2xl border border-line-soft bg-surface">
        <summary className="flex cursor-pointer list-none items-center justify-between px-5 py-3.5 text-[14px] text-ink-2 sm:px-7">
          record 원문 보기
          <span aria-hidden className="text-mist transition-transform group-open:rotate-180">
            ▾
          </span>
        </summary>
        <pre className="mx-5 mb-5 overflow-x-auto rounded-xl bg-canvas p-4 font-mono text-[12px] leading-relaxed text-ink-2 sm:mx-7">
          {JSON.stringify(post.record, null, 2)}
        </pre>
      </details>
    </article>
  );
}

/** 사진. 누르면 원본 크기를 새 탭에서 연다. 이미지는 Bluesky CDN에서 받는다. */
function Images({ uri, record, images }: { uri: string; record: Record<string, unknown>; images: PostImage[] }) {
  // 작성자나 Bluesky가 성인물·잔인함 라벨을 붙였으면 처음에는 가리고, 눌러야 보여 준다.
  // Bluesky 라벨을 받는 동안에는 사진을 보여 주지 않는다.
  const { loading, reason: warning } = usePostWarning(uri, record);
  const [revealed, setRevealed] = useState(false);
  const title = <h2 className="mb-3 text-[13px] font-semibold text-ink-2">사진 {images.length}장</h2>;
  if (loading && !revealed) {
    return (
      <div className="rounded-2xl border border-line-soft bg-surface p-5 sm:px-7">
        {title}
        <p className="rounded-xl bg-canvas px-4 py-12 text-center text-[14px] text-mist">라벨을 확인하는 중입니다</p>
      </div>
    );
  }
  if (warning && !revealed) {
    return (
      <div className="rounded-2xl border border-line-soft bg-surface p-5 sm:px-7">
        {title}
        <div className="flex flex-col items-center gap-3 rounded-xl bg-canvas px-4 py-12 text-[14px] text-ink-2">
          <p>"{warning}" 라벨이 붙은 사진입니다.</p>
          <button type="button" onClick={() => setRevealed(true)} className="btn-quiet">
            사진 보기
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="rounded-2xl border border-line-soft bg-surface p-5 sm:px-7">
      {title}
      <div className={`grid gap-2 ${images.length > 1 ? "grid-cols-2" : "grid-cols-1"}`}>
        {images.map((img) => (
          <figure key={img.full} className="space-y-1.5">
            <a href={img.full} target="_blank" rel="noreferrer noopener">
              <img
                src={img.full}
                alt={img.alt}
                loading="lazy"
                referrerPolicy="no-referrer"
                style={img.ratio ? { aspectRatio: img.ratio } : undefined}
                className="max-h-[32rem] w-full rounded-xl bg-canvas object-contain"
              />
            </a>
            {img.alt && <figcaption className="text-[12px] leading-snug text-mist">{img.alt}</figcaption>}
          </figure>
        ))}
      </div>
    </div>
  );
}

/** 링크 카드 (embed.external). http(s) 주소만 링크로 연다. */
function Card({ card }: { card: LinkCard }) {
  const href = safeHref(card.uri);
  const body = (
    <div className="flex gap-4">
      {card.thumb && <img src={card.thumb} alt="" loading="lazy" referrerPolicy="no-referrer" className="h-20 w-32 shrink-0 rounded-lg bg-canvas object-cover" />}
      <div className="min-w-0 space-y-1">
        <p className="font-serif text-[16px] leading-snug font-semibold break-words text-ink">{card.title || card.uri}</p>
        {card.description && <p className="line-clamp-2 text-[13px] leading-snug text-ink-2">{card.description}</p>}
        <p className="truncate text-[12px] text-accent">{card.uri}</p>
      </div>
    </div>
  );
  return (
    <div className="rounded-2xl border border-line-soft bg-surface p-5 sm:px-7">
      <h2 className="mb-3 text-[13px] font-semibold text-ink-2">링크</h2>
      {href ? (
        <a href={href} target="_blank" rel="noreferrer noopener" className="-m-2 block rounded-xl p-2 hover:bg-canvas">
          {body}
        </a>
      ) : (
        body
      )}
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="pt-3 text-[12px] text-mist sm:border-t sm:border-line-soft sm:py-2.5 sm:text-[13px] sm:first-of-type:border-0">{label}</dt>
      <dd className="pb-1 sm:border-t sm:border-line-soft sm:py-2.5 sm:[&:nth-of-type(1)]:border-0">{children}</dd>
    </>
  );
}
