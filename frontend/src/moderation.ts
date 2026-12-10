// Bluesky 라벨로 사진 가리기 (CLAUDE.md 라벨 결정).
// 저장된 record에는 작성자가 직접 붙인 라벨만 있고, Bluesky 모더레이션 서비스가 붙인 라벨은 없다.
// 그래서 브라우저가 Bluesky 공개 API(app.bsky.feed.getPosts, 로그인 불필요)에 화면에 보이는 글 URI를 25개씩 물어
// 글 라벨(post.labels)과 작성자 계정 라벨(post.author.labels)을 받는다. 작성자 자신이 붙인 라벨(record.labels)과 합친다.
import { createBatchStore } from "./batch";
import { selfLabelValues } from "./embed";

const ENDPOINT = "https://public.api.bsky.app/xrpc/app.bsky.feed.getPosts";

/** 사진을 가릴 라벨 값과 화면 문구. Bluesky 기본 앱도 이 값들은 가리거나 경고한다. */
export const WARN_LABELS: Record<string, string> = {
  porn: "성인물",
  sexual: "선정적",
  nudity: "노출",
  "graphic-media": "잔인하거나 충격적인 사진",
  "!hide": "Bluesky가 가린 글",
  "!warn": "주의가 필요한 글",
};

/** 성인물로 보는 라벨. 검색 탭의 '성인물 숨기기'가 켜져 있으면 이 라벨이 붙은 글은 목록에서 뺀다. */
const ADULT_LABELS = new Set(["porn", "sexual", "nudity"]);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** 라벨 목록에서 유효한 값만. neg(취소) 라벨은 같은 값을 지운다. */
function labelValues(labels: unknown): string[] {
  if (!Array.isArray(labels)) return [];
  const values = new Set<string>();
  for (const label of labels) {
    if (!isObj(label) || typeof label.val !== "string") continue;
    if (label.neg === true) values.delete(label.val);
    else values.add(label.val);
  }
  return [...values];
}

/** 글 URI → Bluesky가 알려 준 라벨 값 (글 + 작성자 계정). */
const store = createBatchStore<string[]>("labels", 25, async (uris) => {
  const params = new URLSearchParams();
  for (const uri of uris) params.append("uris", uri);
  const res = await fetch(`${ENDPOINT}?${params}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as { posts?: unknown };
  const found = new Map<string, string[]>();
  for (const post of Array.isArray(body.posts) ? body.posts : []) {
    if (!isObj(post) || typeof post.uri !== "string") continue;
    const author = isObj(post.author) ? post.author : {};
    found.set(post.uri, [...new Set([...labelValues(post.labels), ...labelValues(author.labels)])]);
  }
  return found;
});

export interface PostWarning {
  /** Bluesky 라벨을 아직 받는 중이면 true. 이때는 사진을 가린 채로 둔다. */
  loading: boolean;
  /** 가릴 이유 (예: "성인물, 노출"). 없으면 null. */
  reason: string | null;
  /** 성인물 라벨(porn·sexual·nudity)이 있는지 */
  adult: boolean;
}

/**
 * 사진을 가릴지. 작성자가 붙인 라벨과 Bluesky 라벨을 합친다.
 * Bluesky가 그 글을 모르면(삭제 등) 또는 조회에 실패하면 작성자 라벨만 본다.
 */
export function usePostWarning(uri: string, record: Obj): PostWarning {
  const remote = store.use(uri);
  const values = new Set([...selfLabelValues(record), ...(remote ?? [])]);
  const reasons = new Set<string>();
  for (const value of values) {
    const reason = WARN_LABELS[value];
    if (reason) reasons.add(reason);
  }
  return {
    loading: remote === undefined,
    reason: reasons.size > 0 ? [...reasons].join(", ") : null,
    adult: [...values].some((v) => ADULT_LABELS.has(v)),
  };
}
