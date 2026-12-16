import { Router, type Request, type Response } from "express";
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { db as Database } from "../db/client";
import { parseDatetime } from "../collector/validate";
import { posts, postStatus, postType } from "../db/schema";

// GET /posts (6단계, 백엔드 API 설계서 2~4장).
// uri가 있으면 단건, 없으면 목록. 정렬은 created_at 최신순, 같으면 uri 순. seq는 응답에 넣지 않는다.
// cursor (6단계 판단 1): {"c": created_at, "u": uri} JSON을 base64url로. created_at은 마이크로초까지 유지하려고
// DB에서 문자열로 꺼내고, 다음 페이지 비교도 DB에서 한다 (JS Date는 밀리초로 잘린다).
// q(검색어): record.text와 링크 카드 제목(record.embed.external.title)의 부분 일치 (ILIKE, 대소문자 무시).
// 인덱스 없이 훑는다 (CLAUDE.md 검색 탭 결정). %·_·\는 글자 그대로 찾도록 이스케이프한다.
// 검색 탭 필터 (CLAUDE.md 검색 탭 필터 결정):
// - has_image=true: 사진이 붙은 글만 (embed.images, 또는 인용+사진 recordWithMedia의 media.images). true 말고는 400.
// - lang: record.langs에 그 언어가 있는 글만. 대소문자 무시, "en"은 "en-US"도 포함. 형식(BCP 47 비슷)이 틀리면 400.
// - since·until: created_at이 since 이상, until 미만. 시간대가 있는 ISO 8601(4-1 판단 1과 같은 기준). since >= until이면 400.
// uri 비교와 정렬은 COLLATE "C"(바이트 순)로 한다. DB 기본 정렬 규칙(Korean_Korea.949)과 상관없이 정렬과 비교가 늘 같게.

export type Db = Pick<typeof Database, "select">;

const LIMIT_DEFAULT = 50;
const LIMIT_MAX = 100;
// status·type으로 받을 수 있는 값은 DB enum(db/schema.ts)과 같다. enum이 바뀌면 여기도 따라 바뀐다.
const STATUSES = postStatus.enumValues;
const TYPES = postType.enumValues;
const Q_MAX = 100;
const LANG_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8}){0,3}$/;

/** cursor의 created_at: DB가 돌려주는 UTC 마이크로초 문자열 형식 (to_char 아래와 같은 모양). */
const CURSOR_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/** created_at을 UTC, 마이크로초 6자리 문자열로 (cursor용). */
const createdAtText = sql<string>`to_char(${posts.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const uriC = sql`${posts.uri} collate "C"`;

export interface Cursor {
  c: string;
  u: string;
}

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify({ c: cursor.c, u: cursor.u }), "utf8").toString("base64url");
}

/** cursor 해석. 디코딩·JSON·형식 중 하나라도 틀리면 null (400). */
export function decodeCursor(value: string): Cursor | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const { c, u } = parsed as Record<string, unknown>;
  if (typeof c !== "string" || typeof u !== "string") return null;
  if (!CURSOR_TIME_RE.test(c) || !isRealTime(c)) return null;
  if (!u.startsWith("at://") || u.includes("\u0000")) return null;
  return { c, u };
}

/** 2026-02-30 같은 없는 날짜·시각을 거른다 (DB로 넘기면 400이 아니라 DB 오류가 되므로). */
function isRealTime(c: string): boolean {
  const [datePart, timePart] = c.split("T") as [string, string];
  const [y, mo, d] = datePart.split("-").map(Number) as [number, number, number];
  const [h, mi, s] = timePart.slice(0, 8).split(":").map(Number) as [number, number, number];
  if (y < 1 || mo < 1 || mo > 12 || h > 23 || mi > 59 || s > 59) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const maxDay = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1]!;
  return d >= 1 && d <= maxDay;
}

class BadRequest extends Error {}

/** 쿼리 값 하나. 같은 이름이 여러 번 오면(배열) 400. */
function single(req: Request, name: string): string | undefined {
  const value = req.query[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new BadRequest(`${name} 값이 잘못됨`);
  return value;
}

function oneOf<T extends string>(req: Request, name: string, allowed: readonly T[]): T | undefined {
  const value = single(req, name);
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) throw new BadRequest(`${name} 값이 잘못됨`);
  return value as T;
}

const columns = {
  uri: posts.uri,
  did: posts.did,
  record: posts.record,
  createdAt: posts.createdAt,
  updatedAt: posts.updatedAt,
  type: posts.type,
  status: posts.status,
};

type Row = { uri: string; did: string; record: unknown; createdAt: Date; updatedAt: Date | null; type: string; status: string };

/** 게시글 항목 (API 설계서 3장). seq는 넣지 않는다. */
function toItem(row: Row) {
  return {
    uri: row.uri,
    did: row.did,
    record: row.record,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt ? row.updatedAt.toISOString() : null,
    type: row.type,
    status: row.status,
  };
}

/** DB(text)가 받지 않는 NUL 문자. 이런 값을 가진 행은 있을 수 없으므로 DB에 묻지 않고 "없음"으로 답한다. */
function hasNul(value: string): boolean {
  return value.includes("\u0000");
}

/** ILIKE 패턴의 특수 문자(\ % _)를 글자 그대로 찾도록 이스케이프하고 앞뒤에 %를 붙인다. */
export function containsPattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

async function getOne(db: Db, uri: string, res: Response): Promise<void> {
  if (hasNul(uri)) {
    res.status(404).json({ error: "게시글 없음" });
    return;
  }
  const [row] = await db.select(columns).from(posts).where(eq(posts.uri, uri)).limit(1);
  if (!row) {
    res.status(404).json({ error: "게시글 없음" });
    return;
  }
  res.json(toItem(row));
}

async function getList(db: Db, req: Request, res: Response): Promise<void> {
  const limitText = single(req, "limit");
  let limit = LIMIT_DEFAULT;
  if (limitText !== undefined) {
    if (!/^\d{1,3}$/.test(limitText)) throw new BadRequest("limit 값이 잘못됨");
    limit = Number(limitText);
    if (limit < 1 || limit > LIMIT_MAX) throw new BadRequest("limit 값이 잘못됨");
  }
  const cursorText = single(req, "cursor");
  const cursor = cursorText === undefined ? undefined : decodeCursor(cursorText);
  if (cursor === null) throw new BadRequest("cursor 값이 잘못됨");
  const did = single(req, "did");
  const status = oneOf(req, "status", STATUSES);
  const type = oneOf(req, "type", TYPES);
  const qText = single(req, "q");
  const q = qText?.trim();
  if (q !== undefined && (q.length === 0 || q.length > Q_MAX)) throw new BadRequest("q 값이 잘못됨");
  const hasImage = single(req, "has_image");
  if (hasImage !== undefined && hasImage !== "true") throw new BadRequest("has_image 값이 잘못됨");
  const lang = single(req, "lang");
  if (lang !== undefined && !LANG_RE.test(lang)) throw new BadRequest("lang 값이 잘못됨");
  const since = single(req, "since");
  const until = single(req, "until");
  const sinceAt = since === undefined ? undefined : parseDatetime(since);
  const untilAt = until === undefined ? undefined : parseDatetime(until);
  if (sinceAt === null) throw new BadRequest("since 값이 잘못됨");
  if (untilAt === null) throw new BadRequest("until 값이 잘못됨");
  if (sinceAt && untilAt && sinceAt.getTime() >= untilAt.getTime()) throw new BadRequest("since는 until보다 앞이어야 함");
  // did는 검사 대상이 아니다 (설계서 4장). NUL이 든 did의 글은 있을 수 없으므로 빈 목록. q도 같다.
  if ((did !== undefined && hasNul(did)) || (q !== undefined && hasNul(q))) {
    res.json({ posts: [], cursor: null });
    return;
  }

  const where: SQL[] = [];
  if (did !== undefined) where.push(eq(posts.did, did));
  if (status !== undefined) where.push(eq(posts.status, status));
  if (type !== undefined) where.push(eq(posts.type, type));
  if (q !== undefined) {
    const pattern = containsPattern(q);
    where.push(sql`(${posts.record}->>'text' ilike ${pattern}
      or ${posts.record}->'embed'->'external'->>'title' ilike ${pattern})`);
  }
  if (hasImage !== undefined) {
    where.push(sql`(${posts.record}->'embed'->>'$type' = 'app.bsky.embed.images'
      or (${posts.record}->'embed'->>'$type' = 'app.bsky.embed.recordWithMedia'
        and ${posts.record}->'embed'->'media'->>'$type' = 'app.bsky.embed.images'))`);
  }
  if (lang !== undefined) {
    // langs가 배열이 아닌 글도 있을 수 있으므로(작성자 앱이 넣은 값) 배열일 때만 펼친다.
    const prefix = `${lang.toLowerCase()}-%`;
    where.push(sql`(case when jsonb_typeof(${posts.record}->'langs') = 'array' then exists (
      select 1 from jsonb_array_elements_text(${posts.record}->'langs') as l(v)
      where lower(l.v) = ${lang.toLowerCase()} or lower(l.v) like ${prefix}) else false end)`);
  }
  // 검사한 원문을 그대로 timestamptz로 넘긴다 (마이크로초가 있으면 유지).
  if (since !== undefined) where.push(sql`${posts.createdAt} >= ${since}::timestamptz`);
  if (until !== undefined) where.push(sql`${posts.createdAt} < ${until}::timestamptz`);
  if (cursor) {
    // 정렬(created_at desc, uri asc)에서 cursor 행 다음부터. 시각 비교는 DB에서 (마이크로초 유지).
    // 앞의 created_at <= c는 뜻이 같은 범위 조건이다. OR만 있으면 인덱스 범위로 쓰이지 않아,
    // 깊은 페이지에서 cursor보다 새 행을 모두 읽고 버린다 (EXPLAIN 확인: 90% 지점 62ms → 0.2ms).
    where.push(sql`${posts.createdAt} <= ${cursor.c}::timestamptz`);
    where.push(sql`(${posts.createdAt} < ${cursor.c}::timestamptz
      or (${posts.createdAt} = ${cursor.c}::timestamptz and ${uriC} > ${cursor.u} collate "C"))`);
  }

  // 한 개 더 읽어 다음 페이지가 있는지 본다.
  const rows = await db
    .select({ ...columns, cursorCreatedAt: createdAtText })
    .from(posts)
    .where(where.length > 0 ? and(...where) : undefined)
    .orderBy(sql`${posts.createdAt} desc`, sql`${uriC} asc`)
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const next = rows.length > limit && last ? encodeCursor({ c: last.cursorCreatedAt, u: last.uri }) : null;
  res.json({ posts: page.map(toItem), cursor: next });
}

export function postsRouter(db: Db): Router {
  const router = Router();
  router.get("/posts", async (req, res, next) => {
    try {
      const uri = single(req, "uri");
      if (uri !== undefined) await getOne(db, uri, res);
      else await getList(db, req, res);
    } catch (error) {
      if (error instanceof BadRequest) {
        res.status(400).json({ error: error.message });
        return;
      }
      next(error);
    }
  });
  return router;
}
