import { useEffect, useState, type ReactNode } from "react";
import { ApiError, getPost, type Post } from "../api/backend";
import type { Selection } from "../App";
import { Author } from "../components/Author";
import { Badge } from "../components/Badge";
import { linkCard, postImages, safeHref, type LinkCard, type PostImage } from "../bluesky/embed";
import { usePostWarning } from "../bluesky/moderation";
import { STATUS_BADGE, TYPE_BADGE, errorText, formatTime, postText, shortTime } from "../lib/format";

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
    <div className="mx-auto max-w-3xl space-y-3">
      {label && (
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1 rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm text-zinc-700 hover:bg-zinc-100"
        >
          <span aria-hidden>←</span> {label}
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

  if (!selection) return <p className="py-10 text-center text-sm text-zinc-500">목록에서 글을 고르세요</p>;
  if (loading) return <p className="py-10 text-center text-sm text-zinc-500">불러오는 중</p>;
  if (error)
    return (
      <div className="space-y-2">
        <p className="font-mono text-xs break-all text-zinc-500">{selection.uri}</p>
        <p className="rounded bg-rose-50 px-3 py-2 text-sm text-rose-800">오류: {error}</p>
      </div>
    );
  if (!post) return null;

  const text = postText(post.record);
  const langs = Array.isArray(post.record.langs) ? post.record.langs.join(", ") : null;
  const images = postImages(post.did, post.record);
  const card = linkCard(post.did, post.record);

  return (
    // 읽는 순서: 작성자와 본문 → 사진·링크 → 기록 정보 → record 원문 (원문은 접어 둔다)
    <article className="mx-auto max-w-3xl space-y-3">
      {post.status !== "existing" && (
        <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
          {post.status === "delete" ? "삭제된 글입니다." : "작성자 계정이 삭제된 글입니다."} 아래는 마지막으로 받은 내용입니다.
        </p>
      )}

      <div className="rounded-lg border border-zinc-200 bg-white p-4">
        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            title="이 작성자의 글만 보기"
            onClick={() => onDidClick(post.did)}
            className="min-w-0 text-left text-sm hover:underline"
          >
            <Author did={post.did} />
          </button>
          <time dateTime={post.created_at} title={formatTime(post.created_at)} className="shrink-0 text-xs text-zinc-500 tabular-nums">
            {shortTime(post.created_at)}
          </time>
        </div>
        {text ? (
          <p className="mt-3 text-[17px] leading-relaxed break-words whitespace-pre-wrap">{text}</p>
        ) : (
          <p className="mt-3 text-sm text-zinc-500">(본문 없음)</p>
        )}
      </div>

      {images.length > 0 && <Images key={post.uri} uri={post.uri} record={post.record} images={images} />}
      {card && <Card card={card} />}

      <div className="rounded-lg border border-zinc-200 bg-white p-4">
        <h2 className="mb-2 text-xs font-medium text-zinc-500">기록</h2>
        {/* 휴대폰: 이름 위, 값 아래. PC: 두 칸 */}
        <dl className="grid grid-cols-1 gap-x-4 text-sm sm:grid-cols-[8rem_1fr] sm:gap-y-2">
          <Row label="상태">
            <span className="flex gap-2">
              <Badge className={STATUS_BADGE[post.status]}>{post.status}</Badge>
              <Badge className={TYPE_BADGE[post.type]}>{post.type}</Badge>
            </span>
          </Row>
          <Row label="작성 시각">
            <span className="tabular-nums">{formatTime(post.created_at)}</span>
          </Row>
          <Row label="수정 시각">
            {post.updated_at ? <span className="tabular-nums">{formatTime(post.updated_at)}</span> : <span className="text-zinc-500">수정 없음</span>}
          </Row>
          {langs && <Row label="언어">{langs}</Row>}
          <Row label="작성자 DID">
            <span className="font-mono text-xs break-all">{post.did}</span>
          </Row>
          <Row label="uri">
            <span className="font-mono text-xs break-all">{post.uri}</span>
          </Row>
        </dl>
      </div>

      <details className="rounded-lg border border-zinc-200 bg-white">
        <summary className="cursor-pointer px-4 py-3 text-sm text-zinc-600">record 원문 보기</summary>
        <pre className="mx-4 mb-4 overflow-x-auto rounded-md bg-zinc-50 p-3 text-xs">{JSON.stringify(post.record, null, 2)}</pre>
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
  if (loading && !revealed) {
    return (
      <div className="rounded-lg border border-zinc-200 bg-white p-4">
        <h2 className="mb-2 text-xs font-medium text-zinc-500">사진 {images.length}장</h2>
        <p className="rounded bg-zinc-100 px-4 py-10 text-center text-sm text-zinc-500">라벨 확인 중</p>
      </div>
    );
  }
  if (warning && !revealed) {
    return (
      <div className="rounded-lg border border-zinc-200 bg-white p-4">
        <h2 className="mb-2 text-xs font-medium text-zinc-500">사진 {images.length}장</h2>
        <div className="flex flex-col items-center gap-2 rounded bg-zinc-100 px-4 py-10 text-sm text-zinc-700">
          <p>"{warning}" 라벨이 붙은 사진입니다.</p>
          <button type="button" onClick={() => setRevealed(true)} className="rounded border border-zinc-300 bg-white px-3 py-1.5 hover:bg-zinc-50">
            사진 보기
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="rounded-lg border border-zinc-200 bg-white p-4">
      <h2 className="mb-2 text-xs font-medium text-zinc-500">사진 {images.length}장</h2>
      <div className={`grid gap-2 ${images.length > 1 ? "grid-cols-2" : "grid-cols-1"}`}>
        {images.map((img) => (
          <figure key={img.full} className="space-y-1">
            <a href={img.full} target="_blank" rel="noreferrer noopener">
              <img
                src={img.full}
                alt={img.alt}
                loading="lazy"
                referrerPolicy="no-referrer"
                style={img.ratio ? { aspectRatio: img.ratio } : undefined}
                className="max-h-[32rem] w-full rounded bg-zinc-100 object-contain"
              />
            </a>
            {img.alt && <figcaption className="text-xs text-zinc-500">{img.alt}</figcaption>}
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
    <div className="flex gap-3">
      {card.thumb && (
        <img src={card.thumb} alt="" loading="lazy" referrerPolicy="no-referrer" className="h-20 w-32 shrink-0 rounded bg-zinc-100 object-cover" />
      )}
      <div className="min-w-0 space-y-1">
        <p className="font-medium break-words">{card.title || card.uri}</p>
        {card.description && <p className="line-clamp-2 text-sm text-zinc-600">{card.description}</p>}
        <p className="truncate text-xs text-zinc-500">{card.uri}</p>
      </div>
    </div>
  );
  return (
    <div className="rounded-lg border border-zinc-200 bg-white p-4">
      <h2 className="mb-2 text-xs font-medium text-zinc-500">링크</h2>
      {href ? (
        <a href={href} target="_blank" rel="noreferrer noopener" className="block rounded hover:bg-zinc-50">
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
      <dt className="pt-2 text-xs text-zinc-500 first:pt-0 sm:pt-0 sm:text-sm">{label}</dt>
      <dd className="pb-1 sm:pb-0">{children}</dd>
    </>
  );
}
