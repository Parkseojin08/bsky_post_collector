// record.embed에서 사진과 링크 카드를 꺼낸다. DB에는 사진 파일이 없고 blob 참조(CID)만 있으므로,
// 작성자 did와 CID로 Bluesky 이미지 CDN 주소를 만들어 브라우저가 직접 받는다 (CLAUDE.md 검색 탭 결정).
// 주소 형식: https://cdn.bsky.app/img/{preset}/plain/{did}/{cid}@jpeg
// 공식 문서(atproto.com/guides/images-and-video)에는 예시 하나만 있고, 프리셋(feed_thumbnail·feed_fullsize)과
// @jpeg 접미사는 Bluesky AppView 소스(packages/bsky/src/image/uri.ts)에서 확인했다. 운영 CDN의 구현이라 바뀔 수 있다.

const CDN = "https://cdn.bsky.app/img";

type Preset = "feed_thumbnail" | "feed_fullsize";

export function cdnUrl(preset: Preset, did: string, cid: string): string {
  return `${CDN}/${preset}/plain/${encodeURIComponent(did)}/${encodeURIComponent(cid)}@jpeg`;
}

export interface PostImage {
  thumb: string;
  full: string;
  alt: string;
  /** width / height. 없으면 null */
  ratio: number | null;
}

export interface LinkCard {
  uri: string;
  title: string;
  description: string;
  thumb: string | null;
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** blob 참조의 CID. 지금 형식 {ref: {$link: cid}}와 옛 형식 {cid}를 모두 읽는다. 형식이 다르면 null. */
function blobCid(blob: unknown): string | null {
  if (!isObj(blob)) return null;
  const cid = isObj(blob.ref) ? blob.ref.$link : blob.cid;
  return typeof cid === "string" && cid.length > 0 ? cid : null;
}

/** 사진이 직접 붙은 embed (images), 또는 인용 + 사진(recordWithMedia의 media). */
function mediaEmbed(record: Obj): Obj | null {
  const embed = record.embed;
  if (!isObj(embed)) return null;
  if (embed.$type === "app.bsky.embed.recordWithMedia") return isObj(embed.media) ? embed.media : null;
  return embed;
}

export function postImages(did: string, record: Obj): PostImage[] {
  const media = mediaEmbed(record);
  if (!media || media.$type !== "app.bsky.embed.images" || !Array.isArray(media.images)) return [];
  const result: PostImage[] = [];
  for (const item of media.images) {
    if (!isObj(item)) continue;
    const cid = blobCid(item.image);
    if (!cid) continue;
    const ar = isObj(item.aspectRatio) ? item.aspectRatio : null;
    const w = Number(ar?.width);
    const h = Number(ar?.height);
    result.push({
      thumb: cdnUrl("feed_thumbnail", did, cid),
      full: cdnUrl("feed_fullsize", did, cid),
      alt: str(item.alt),
      ratio: w > 0 && h > 0 ? w / h : null,
    });
  }
  return result;
}

export function linkCard(did: string, record: Obj): LinkCard | null {
  const media = mediaEmbed(record);
  if (!media || media.$type !== "app.bsky.embed.external" || !isObj(media.external)) return null;
  const ext = media.external;
  const uri = str(ext.uri);
  if (!uri) return null;
  const cid = blobCid(ext.thumb);
  return { uri, title: str(ext.title), description: str(ext.description), thumb: cid ? cdnUrl("feed_thumbnail", did, cid) : null };
}

/** 링크는 http(s)만 연다 (javascript: 등 차단). */
export function safeHref(uri: string): string | null {
  try {
    const url = new URL(uri);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * 작성자가 직접 붙인 콘텐츠 라벨 값 (record.labels.values[].val, selfLabels).
 * Bluesky 모더레이션 서비스가 붙인 라벨은 record에 없다 (moderation.ts가 따로 받는다).
 */
export function selfLabelValues(record: Obj): string[] {
  const labels = record.labels;
  if (!isObj(labels) || !Array.isArray(labels.values)) return [];
  return labels.values.map((v) => (isObj(v) ? str(v.val) : "")).filter((v) => v !== "");
}
