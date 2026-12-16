import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { TransactionRollbackError, inArray, sql } from "drizzle-orm";
import { closeDb, db } from "../src/db/client";
import { posts } from "../src/db/schema";
import { createApp } from "../src/api/index";
import { createStatusApp } from "../src/api/status-server";
import { createSupervisorApp, type ManagedCollector } from "../src/api/supervisor-server";
import { StatusTracker, type CollectorStatus } from "../src/collector/status";

// 6단계 조회 API: T-02, T-03 (테스트 기획서) + 6단계 확인 항목
// 완료 기준 T-02: "목록 조회 API 호출 -> 저장된 게시글 목록 반환"
// 완료 기준 T-03: "uri로 단건 조회 API 호출 -> 해당 게시글 반환"
// 그 밖의 기대값: docs/dev-steps/6단계 조회 API.md 3~5장, 벡엔드 API 설계서 2~4장·6장,
// CLAUDE.md 6단계 판단 1 (cursor: {"c","u"} JSON을 base64url로, created_at 마이크로초 유지),
// 6단계 판단 2 (/status: state, stop_reason, status_code, last_seq, last_event_at).
//
// 방법: 실제 DB 트랜잭션(REPEATABLE READ) 안에서 posts에 테스트 행을 직접 넣고,
// createApp({ db: tx }) 또는 createStatusApp(getStatus)를 listen(0)으로 서버를 띄워 fetch로 호출한 뒤 close, tx.rollback().
// 실제 DB에 실제 데이터가 있으므로 목록 확인은 모두 did 필터로 테스트 행만 본다.
// DELETE는 쓰지 않는다.
//
// 입력: t02-t03-create.json은 데이터 형식 분석서의 create 예시를 복사해 아래 필드만 바꿨다.
// - payload.did "did:plc:abc123" -> "did:plc:test6x" (실제 데이터에 없는 테스트용 did)
// - payload.rkey "3mqvnw25ous2z" -> "test6xpost1"
// 테스트 행은 이 파일의 payload.record를 그대로 쓰고, 행마다 record.text만 바꾼다 (행 구분용).
// 행의 did는 did:plc:test6x 계열(test6xa, test6xb ...)로 테스트마다 다르게 하고, uri는 at://did/app.bsky.feed.post/rkey.

const MARK = "did:plc:test6x";
// posts가 커지면(1,000만 행 넘게) did LIKE 앞부분 일치는 인덱스를 못 써 전체를 훑으므로, 테스트 did 목록으로 정확히 센다.
const TEST_DIDS = [MARK, ...["a", "b", "c", "d", "e", "f", "g", "q", "r", "z"].map((s) => `${MARK}${s}`)];
const FIXTURE = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "t02-t03-create.json"), "utf-8")) as {
  payload: { record: Record<string, unknown> };
};
const postUri = (did: string, rkey: string) => `at://${did}/app.bsky.feed.post/${rkey}`;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function inRollback<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  let result: { value: T } | undefined;
  try {
    await db.transaction(async (tx) => {
      result = { value: await fn(tx) };
      tx.rollback();
    }, { isolationLevel: "repeatable read" });
  } catch (error) {
    if (!(error instanceof TransactionRollbackError)) throw error;
  }
  if (!result) throw new Error("트랜잭션 결과 없음");
  return result.value;
}

interface Api {
  get: (path: string) => Promise<{ status: number; body: any }>;
}

/** 트랜잭션 안에서 서버를 띄우고 fn이 끝나면 닫는다. */
async function withApi<T>(tx: Tx, fn: (api: Api) => Promise<T>, getStatus?: () => CollectorStatus): Promise<T> {
  // getStatus가 있으면 수집기 상태 앱(GET /status), 없으면 조회 API 앱(GET /posts).
  const app = getStatus ? createStatusApp(getStatus) : createApp({ db: tx });
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve, reject) => {
    const s = app.listen(0, (error?: Error) => (error ? reject(error) : resolve(s)));
  });
  const port = (server.address() as AddressInfo).port;
  const api: Api = {
    get: async (path) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`);
      return { status: res.status, body: await res.json() };
    },
  };
  try {
    return await fn(api);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

interface RowInput {
  did: string;
  rkey: string;
  /** ISO 문자열. timestamptz로 DB에 그대로 넣는다 (마이크로초 유지). */
  createdAt: string;
  updatedAt?: string | null;
  seq: number;
  type?: "create" | "update" | "delete";
  status?: "existing" | "delete" | "account_deleted";
}

function recordFor(text: string): Record<string, unknown> {
  return { ...FIXTURE.payload.record, text };
}

async function insertRows(tx: Tx, rows: RowInput[]): Promise<void> {
  for (const r of rows) {
    await tx.insert(posts).values({
      uri: postUri(r.did, r.rkey),
      did: r.did,
      record: recordFor(r.rkey),
      createdAt: sql`${r.createdAt}::timestamptz` as unknown as Date,
      updatedAt: r.updatedAt ? (sql`${r.updatedAt}::timestamptz` as unknown as Date) : null,
      seq: r.seq,
      type: r.type ?? "create",
      status: r.status ?? "existing",
    });
  }
}

/** 바이트 순 비교 (COLLATE "C"와 같은 순서, ASCII uri 기준). */
const byteCmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** 기대 정렬: created_at 최신순, 같으면 uri 바이트 순. created_at은 마이크로초 문자열(같은 형식)로 비교. */
function expectedOrder(rows: RowInput[]): string[] {
  return [...rows]
    .sort((a, b) => {
      const ta = new Date(a.createdAt).getTime();
      const tb = new Date(b.createdAt).getTime();
      if (ta !== tb) return tb - ta;
      return byteCmp(postUri(a.did, a.rkey), postUri(b.did, b.rkey));
    })
    .map((r) => postUri(r.did, r.rkey));
}

/** limit으로 끝까지 넘긴다. 페이지별 uri와 cursor를 돌려준다. */
async function pageAll(api: Api, query: string, limit: number) {
  const pages: { uris: string[]; cursor: string | null }[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 50; i++) {
    const path = `/posts?${query}&limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`;
    const res = await api.get(path);
    if (res.status !== 200) throw new Error(`페이지 응답 ${res.status}: ${JSON.stringify(res.body)}`);
    pages.push({ uris: res.body.posts.map((p: { uri: string }) => p.uri), cursor: res.body.cursor });
    cursor = res.body.cursor;
    if (cursor === null) break;
  }
  return pages;
}

async function countTestPosts(): Promise<number> {
  const rows = await db.select({ n: sql<string>`count(*)` }).from(posts).where(inArray(posts.did, TEST_DIDS));
  return Number(rows[0]!.n);
}

let postsBefore = 0;

beforeAll(async () => {
  postsBefore = await countTestPosts();
  if (postsBefore > 0) throw new Error(`테스트용 did의 posts 행이 이미 있음: ${postsBefore}개`);
});

afterAll(async () => {
  await closeDb();
});

const ITEM_KEYS = ["created_at", "did", "record", "status", "type", "updated_at", "uri"];

describe("6단계 조회 API", () => {
  test("T-02 목록 조회 API 호출 -> 저장된 게시글 목록 반환 (did 필터, 정렬, 응답 항목)", async () => {
    const did = "did:plc:test6xa";
    // 같은 created_at 두 쌍: uri 바이트 순 확인용 ("B" < "a" < "b", 대문자가 먼저)
    const rows: RowInput[] = [
      { did, rkey: "a1", createdAt: "2026-12-07T07:00:00.000Z", seq: 101 },
      { did, rkey: "b1", createdAt: "2026-12-07T08:00:00.000Z", seq: 102, updatedAt: "2026-12-07T09:00:00.500Z", type: "update" },
      { did, rkey: "a2", createdAt: "2026-12-07T08:00:00.000Z", seq: 103 },
      { did, rkey: "B2", createdAt: "2026-12-07T08:00:00.000Z", seq: 104 },
      { did, rkey: "c1", createdAt: "2026-12-06T07:00:00.000Z", seq: 105, type: "delete", status: "delete" },
    ];
    const res = await inRollback(async (tx) => {
      await insertRows(tx, rows);
      // 다른 테스트 did 행: did 필터로 빠져야 함
      await insertRows(tx, [{ did: "did:plc:test6xz", rkey: "z1", createdAt: "2026-12-07T10:00:00.000Z", seq: 106 }]);
      return withApi(tx, (api) => api.get(`/posts?did=${encodeURIComponent(did)}`));
    });

    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(["cursor", "posts"]);
    expect(res.body.cursor).toBeNull();
    const list = res.body.posts as any[];
    expect(list.map((p) => p.uri)).toEqual(expectedOrder(rows));
    expect(list.map((p) => p.uri)).toEqual([
      postUri(did, "B2"),
      postUri(did, "a2"),
      postUri(did, "b1"),
      postUri(did, "a1"),
      postUri(did, "c1"),
    ]);
    for (const p of list) {
      expect(Object.keys(p).sort()).toEqual(ITEM_KEYS);
      expect(p).not.toHaveProperty("seq");
      expect(p.did).toBe(did);
      expect(typeof p.created_at).toBe("string");
      expect(new Date(p.created_at).toISOString()).toBe(p.created_at);
    }
    const b1 = list.find((p) => p.uri === postUri(did, "b1"));
    expect(b1).toEqual({
      uri: postUri(did, "b1"),
      did,
      record: recordFor("b1"),
      created_at: "2026-12-07T08:00:00.000Z",
      updated_at: "2026-12-07T09:00:00.500Z",
      type: "update",
      status: "existing",
    });
    const c1 = list.find((p) => p.uri === postUri(did, "c1"));
    expect(c1.updated_at).toBeNull();
    expect(c1.type).toBe("delete");
    expect(c1.status).toBe("delete");
  });

  test("T-03 uri로 단건 조회 API 호출 -> 해당 게시글 반환, 없는 uri는 404", async () => {
    const did = "did:plc:test6xb";
    const rows: RowInput[] = [
      { did, rkey: "one", createdAt: "2026-12-07T07:00:00.000Z", seq: 201 },
      { did, rkey: "two", createdAt: "2026-12-07T07:00:01.000Z", seq: 202, updatedAt: "2026-12-07T07:30:00.000Z", type: "update" },
    ];
    const res = await inRollback(async (tx) => {
      await insertRows(tx, rows);
      return withApi(tx, async (api) => ({
        one: await api.get(`/posts?uri=${encodeURIComponent(postUri(did, "one"))}`),
        two: await api.get(`/posts?uri=${encodeURIComponent(postUri(did, "two"))}`),
        missing: await api.get(`/posts?uri=${encodeURIComponent(postUri(did, "none"))}`),
      }));
    });

    expect(res.one.status).toBe(200);
    expect(res.one.body).toEqual({
      uri: postUri(did, "one"),
      did,
      record: recordFor("one"),
      created_at: "2026-12-07T07:00:00.000Z",
      updated_at: null,
      type: "create",
      status: "existing",
    });
    expect(res.two.status).toBe(200);
    expect(res.two.body.uri).toBe(postUri(did, "two"));
    expect(res.two.body.updated_at).toBe("2026-12-07T07:30:00.000Z");
    expect(res.two.body).not.toHaveProperty("seq");
    expect(res.missing.status).toBe(404);
  });

  test("추가 페이지 넘김: 같은 created_at 5개 + 다른 시각 2개, limit=2로 끝까지 -> 빠짐·겹침 없음, 마지막 cursor null", async () => {
    const did = "did:plc:test6xc";
    const same = "2026-12-07T07:00:00.000Z";
    const rows: RowInput[] = [
      { did, rkey: "s3", createdAt: same, seq: 301 },
      { did, rkey: "s1", createdAt: same, seq: 302 },
      { did, rkey: "S5", createdAt: same, seq: 303 },
      { did, rkey: "s2", createdAt: same, seq: 304 },
      { did, rkey: "s4", createdAt: same, seq: 305 },
      { did, rkey: "new", createdAt: "2026-12-07T08:00:00.000Z", seq: 306 },
      { did, rkey: "old", createdAt: "2026-12-07T06:00:00.000Z", seq: 307 },
    ];
    const pages = await inRollback(async (tx) => {
      await insertRows(tx, rows);
      return withApi(tx, (api) => pageAll(api, `did=${encodeURIComponent(did)}`, 2));
    });

    expect(pages.map((p) => p.uris.length)).toEqual([2, 2, 2, 1]);
    expect(pages.slice(0, -1).every((p) => typeof p.cursor === "string")).toBe(true);
    expect(pages[pages.length - 1]!.cursor).toBeNull();
    const all = pages.flatMap((p) => p.uris);
    expect(new Set(all).size).toBe(all.length);
    expect(all).toEqual(expectedOrder(rows));
  });

  test("추가 마이크로초 유지: 같은 밀리초 안 마이크로초만 다른 3행을 limit=1로 -> 순서대로, 겹침 없음, cursor c는 마이크로초 6자리", async () => {
    const did = "did:plc:test6xd";
    // uri 순서를 시각 순서와 반대로 둔다: 밀리초로 잘리면 uri 순(m1, m2, m3)이 되거나 겹친다.
    const rows: RowInput[] = [
      { did, rkey: "m1", createdAt: "2026-12-07T07:00:00.123001Z", seq: 401 },
      { did, rkey: "m2", createdAt: "2026-12-07T07:00:00.123002Z", seq: 402 },
      { did, rkey: "m3", createdAt: "2026-12-07T07:00:00.123003Z", seq: 403 },
    ];
    const pages = await inRollback(async (tx) => {
      await insertRows(tx, rows);
      return withApi(tx, (api) => pageAll(api, `did=${encodeURIComponent(did)}`, 1));
    });

    expect(pages.map((p) => p.uris)).toEqual([[postUri(did, "m3")], [postUri(did, "m2")], [postUri(did, "m1")]]);
    expect(pages[2]!.cursor).toBeNull();
    const decoded = pages.slice(0, 2).map((p) => JSON.parse(Buffer.from(p.cursor!, "base64url").toString("utf8")));
    expect(decoded).toEqual([
      { c: "2026-12-07T07:00:00.123003Z", u: postUri(did, "m3") },
      { c: "2026-12-07T07:00:00.123002Z", u: postUri(did, "m2") },
    ]);
    for (const d of decoded) expect(d.c).toMatch(/\.\d{6}Z$/);
  });

  test("추가 400: limit·status·type·cursor 값이 잘못됨", async () => {
    const b64 = (v: string) => Buffer.from(v, "utf8").toString("base64url");
    const cur = (c: unknown, u: unknown) => b64(JSON.stringify({ c, u }));
    const okUri = postUri("did:plc:test6xe", "x");
    const cases: [string, string][] = [
      ["limit=0", "limit=0"],
      ["limit=101", "limit=101"],
      ["limit=abc", "limit=abc"],
      ["limit=1.5", "limit=1.5"],
      ["limit 두 번", "limit=1&limit=2"],
      ["status=foo", "status=foo"],
      ["type=foo", "type=foo"],
      ["cursor 잘못된 base64", `cursor=${encodeURIComponent("!!!***")}`],
      ["cursor JSON 아님", `cursor=${b64("not json")}`],
      ["cursor c 밀리초 3자리", `cursor=${cur("2026-12-07T07:00:00.123Z", okUri)}`],
      ["cursor c 없는 날짜", `cursor=${cur("2026-02-30T00:00:00.000000Z", okUri)}`],
      ["cursor u가 at://로 시작 안 함", `cursor=${cur("2026-12-07T07:00:00.123456Z", "https://example.com/x")}`],
    ];
    const results = await inRollback(async (tx) =>
      withApi(tx, async (api) => {
        const out: { name: string; status: number }[] = [];
        for (const [name, q] of cases) {
          const res = await api.get(`/posts?did=did:plc:test6xe&${q}`);
          out.push({ name, status: res.status });
        }
        // 대조: 올바른 cursor·limit은 200
        const ok = await api.get(`/posts?did=did:plc:test6xe&limit=100&cursor=${cur("2026-12-07T07:00:00.123456Z", okUri)}`);
        out.push({ name: "대조(정상)", status: ok.status });
        return out;
      }),
    );
    expect(results).toEqual([...cases.map(([name]) => ({ name, status: 400 })), { name: "대조(정상)", status: 200 }]);
  });

  // reviewer #1·#8·#10: 빠졌던 입력과 없는 경로
  test("추가 입력 보강: 같은 이름 여러 번·빈 값은 400, NUL이 든 did·uri는 빈 목록·404(500 아님), 없는 경로는 JSON 404", async () => {
    const results = await inRollback(async (tx) =>
      withApi(tx, async (api) => {
        const get = async (path: string) => {
          const res = await api.get(path);
          return { path, status: res.status, body: res.body };
        };
        return [
          await get("/posts?did=did:plc:test6xe&did=did:plc:test6xf"),
          await get("/posts?uri=at://a&uri=at://b"),
          await get("/posts?did=did:plc:test6xe&cursor="),
          await get("/posts?did=did:plc:test6xe&status="),
          await get("/posts?did=did:plc:test6xe&type="),
          await get("/posts?did=did:plc:test6xe&limit="),
          await get("/posts?did=did%3Aplc%3Atest6x%00"),
          await get("/posts?uri=at%3A%2F%2Fdid%3Aplc%3Atest6x%00%2Fapp.bsky.feed.post%2Fx"),
          await get("/foo"),
        ];
      }),
    );
    expect(results.map((r) => r.status)).toEqual([400, 400, 400, 400, 400, 400, 200, 404, 404]);
    expect(results[6]!.body).toEqual({ posts: [], cursor: null });
    expect(results[7]!.body).toEqual({ error: "게시글 없음" });
    expect(results[8]!.body).toEqual({ error: "없는 경로" });
  });

  test("추가 필터: status, type 필터가 동작", async () => {
    const did = "did:plc:test6xf";
    const rows: RowInput[] = [
      { did, rkey: "e1", createdAt: "2026-12-07T07:00:01.000Z", seq: 601, type: "create", status: "existing" },
      { did, rkey: "e2", createdAt: "2026-12-07T07:00:02.000Z", seq: 602, type: "update", status: "existing", updatedAt: "2026-12-07T08:00:00.000Z" },
      { did, rkey: "d1", createdAt: "2026-12-07T07:00:03.000Z", seq: 603, type: "delete", status: "delete" },
      { did, rkey: "a1", createdAt: "2026-12-07T07:00:04.000Z", seq: 604, type: "create", status: "account_deleted" },
      { did, rkey: "a2", createdAt: "2026-12-07T07:00:05.000Z", seq: 604, type: "update", status: "account_deleted", updatedAt: "2026-12-07T08:00:00.000Z" },
    ];
    const q = `did=${encodeURIComponent(did)}`;
    const res = await inRollback(async (tx) => {
      await insertRows(tx, rows);
      return withApi(tx, async (api) => {
        const uris = async (extra: string) => {
          const r = await api.get(`/posts?${q}&${extra}`);
          return { status: r.status, uris: (r.body.posts as { uri: string }[]).map((p) => p.uri) };
        };
        return {
          existing: await uris("status=existing"),
          deleted: await uris("status=delete"),
          accountDeleted: await uris("status=account_deleted"),
          create: await uris("type=create"),
          update: await uris("type=update"),
          del: await uris("type=delete"),
          both: await uris("status=account_deleted&type=update"),
        };
      });
    });
    const u = (rkey: string) => postUri(did, rkey);
    expect(res.existing).toEqual({ status: 200, uris: [u("e2"), u("e1")] });
    expect(res.deleted).toEqual({ status: 200, uris: [u("d1")] });
    expect(res.accountDeleted).toEqual({ status: 200, uris: [u("a2"), u("a1")] });
    expect(res.create).toEqual({ status: 200, uris: [u("a1"), u("e1")] });
    expect(res.update).toEqual({ status: 200, uris: [u("a2"), u("e2")] });
    expect(res.del).toEqual({ status: 200, uris: [u("d1")] });
    expect(res.both).toEqual({ status: 200, uris: [u("a2")] });
  });

  test("추가 C-3: 같은 seq를 가진 행 여러 개(계정 삭제 후)가 목록 정렬·페이지에 영향 없음", async () => {
    const did = "did:plc:test6xg";
    const S = 700; // 계정 삭제 이벤트 seq로 모두 같아진 상황
    // seq 순서와 created_at 순서를 서로 다르게: 정렬이 seq를 쓰면 순서가 달라진다.
    const rows: RowInput[] = [
      { did, rkey: "g1", createdAt: "2026-12-07T07:00:03.000Z", seq: S, status: "account_deleted" },
      { did, rkey: "g2", createdAt: "2026-12-07T07:00:01.000Z", seq: S, status: "account_deleted" },
      { did, rkey: "g3", createdAt: "2026-12-07T07:00:02.000Z", seq: S, status: "account_deleted" },
      { did, rkey: "g4", createdAt: "2026-12-07T07:00:02.000Z", seq: S, status: "account_deleted", type: "update", updatedAt: "2026-12-07T07:10:00.000Z" },
      { did, rkey: "g5", createdAt: "2026-12-07T07:00:04.000Z", seq: 1, status: "existing" },
      { did, rkey: "g6", createdAt: "2026-12-07T07:00:00.000Z", seq: 9999, status: "delete", type: "delete" },
    ];
    const res = await inRollback(async (tx) => {
      await insertRows(tx, rows);
      return withApi(tx, async (api) => ({
        full: await api.get(`/posts?did=${encodeURIComponent(did)}`),
        pages: await pageAll(api, `did=${encodeURIComponent(did)}`, 1),
      }));
    });
    const expected = expectedOrder(rows);
    expect(expected).toEqual(["g5", "g1", "g3", "g4", "g2", "g6"].map((r) => postUri(did, r)));
    expect(res.full.status).toBe(200);
    expect(res.full.body.posts.map((p: { uri: string }) => p.uri)).toEqual(expected);
    expect(res.pages.map((p) => p.uris.length)).toEqual([1, 1, 1, 1, 1, 1]);
    expect(res.pages.flatMap((p) => p.uris)).toEqual(expected);
    expect(res.pages[res.pages.length - 1]!.cursor).toBeNull();
  });

  test("추가 GET /status: StatusTracker 상태에 따라 응답", async () => {
    const tracker = new StatusTracker();
    const at1 = new Date("2026-12-09T01:02:03.456Z");
    const at2 = new Date("2026-12-09T02:00:00.000Z");
    const res = await inRollback(async (tx) =>
      withApi(
        tx,
        async (api) => {
          const initial = await api.get("/status");
          tracker.running();
          tracker.phase("live");
          tracker.processed(28000000001, at1);
          const running = await api.get("/status");
          tracker.stopped("cursor_too_old", 400);
          const tooOld = await api.get("/status");
          tracker.running();
          tracker.phase("replay");
          const again = await api.get("/status");
          tracker.phase("reconnecting");
          const reconnecting = await api.get("/status");
          tracker.processed(28000000002, at2, "2026-12-09T01:59:30Z");
          tracker.stopped("rejected", 426);
          const rejected = await api.get("/status");
          tracker.stopped("error", null);
          const errored = await api.get("/status");
          return { initial, running, tooOld, again, reconnecting, rejected, errored };
        },
        () => tracker.snapshot(),
      ),
    );

    expect(res.initial).toEqual({
      status: 200,
      body: { state: "running", phase: null, stop_reason: null, status_code: null, last_seq: null, last_event_at: null, last_event_time: null },
    });
    expect(res.running).toEqual({
      status: 200,
      body: { state: "running", phase: "live", stop_reason: null, status_code: null, last_seq: 28000000001, last_event_at: "2026-12-09T01:02:03.456Z", last_event_time: null },
    });
    expect(res.tooOld).toEqual({
      status: 200,
      body: { state: "stopped", phase: null, stop_reason: "cursor_too_old", status_code: 400, last_seq: 28000000001, last_event_at: "2026-12-09T01:02:03.456Z", last_event_time: null },
    });
    expect(res.again.body).toEqual({
      state: "running",
      phase: "replay",
      stop_reason: null,
      status_code: null,
      last_seq: 28000000001,
      last_event_at: "2026-12-09T01:02:03.456Z",
      last_event_time: null,
    });
    expect(res.rejected).toEqual({
      status: 200,
      body: { state: "stopped", phase: null, stop_reason: "rejected", status_code: 426, last_seq: 28000000002, last_event_at: "2026-12-09T02:00:00.000Z", last_event_time: "2026-12-09T01:59:30.000Z" },
    });
    // 7단계 판단 4: 재연결 대기 phase, 예상하지 못한 종료 stop_reason error
    expect(res.reconnecting.body.phase).toBe("reconnecting");
    expect(res.errored.body).toEqual({
      state: "stopped",
      phase: null,
      stop_reason: "error",
      status_code: null,
      last_seq: 28000000002,
      last_event_at: "2026-12-09T02:00:00.000Z",
      last_event_time: "2026-12-09T01:59:30.000Z",
    });
  });

  // 검색 탭 결정 (CLAUDE.md): q는 record.text와 record.embed.external.title의 부분 일치, 대소문자 무시,
  // %·_·\는 글자 그대로, 1~100자(앞뒤 공백 제외), 비면 400, NUL이면 빈 목록, 다른 필터·cursor와 함께.
  test("추가 검색 q: 본문·링크 카드 제목 부분 일치, 특수 문자 그대로, 필터·cursor와 함께, 잘못된 값 400", async () => {
    const did = "did:plc:test6xq";
    const base = { ...FIXTURE.payload.record };
    const rows: { rkey: string; createdAt: string; status?: "existing" | "delete"; record: Record<string, unknown> }[] = [
      { rkey: "q1", createdAt: "2026-12-07T09:00:01.000Z", record: { ...base, text: "Zqx6 Tennis highlights" } },
      { rkey: "q2", createdAt: "2026-12-07T09:00:02.000Z", record: { ...base, text: "오늘 zqx6 테니스 경기" } },
      {
        rkey: "q3",
        createdAt: "2026-12-07T09:00:03.000Z",
        record: { ...base, text: "링크만", embed: { $type: "app.bsky.embed.external", external: { uri: "https://example.com", title: "ZQX6 news title", description: "" } } },
      },
      { rkey: "q4", createdAt: "2026-12-07T09:00:04.000Z", status: "delete", record: { ...base, text: "zqx6 삭제된 글" } },
      { rkey: "q5", createdAt: "2026-12-07T09:00:05.000Z", record: { ...base, text: "100%_zqx6 할인" } },
      { rkey: "q6", createdAt: "2026-12-07T09:00:06.000Z", record: { ...base, text: "관계없는 글" } },
    ];
    const res = await inRollback(async (tx) => {
      for (const r of rows) {
        await tx.insert(posts).values({
          uri: postUri(did, r.rkey),
          did,
          record: r.record,
          createdAt: sql`${r.createdAt}::timestamptz` as unknown as Date,
          seq: 700,
          type: "create",
          status: r.status ?? "existing",
        });
      }
      return withApi(tx, async (api) => {
        const uris = async (query: string) => {
          const r = await api.get(`/posts?did=${encodeURIComponent(did)}&${query}`);
          return { status: r.status, uris: r.status === 200 ? (r.body.posts as { uri: string }[]).map((p) => p.uri) : r.body };
        };
        return {
          plain: await uris(`q=${encodeURIComponent("zqx6")}`),
          korean: await uris(`q=${encodeURIComponent("테니스")}`),
          title: await uris(`q=${encodeURIComponent("news title")}`),
          existing: await uris(`q=zqx6&status=existing`),
          percent: await uris(`q=${encodeURIComponent("100%_")}`),
          percentOnly: await uris(`q=${encodeURIComponent("%")}`),
          underscore: await uris(`q=${encodeURIComponent("_")}`),
          trimmed: await uris(`q=${encodeURIComponent("  ZQX6  ")}`),
          pages: (await pageAll(api, `did=${encodeURIComponent(did)}&q=zqx6`, 2)).map((p) => p.uris.length),
          // did 없이 찾기. 기간을 테스트 행의 작성 시각 몇 초로 좁힌다 (없는 검색어를 posts 전체에서 훑으면 1,000만 행 넘게 읽어 30초를 넘는다)
          noDid: (
            await api.get(`/posts?q=${encodeURIComponent("100%_zqx6")}&since=2026-12-07T09:00:00Z&until=2026-12-07T09:00:07Z`)
          ).body.posts.map((p: { uri: string }) => p.uri),
          empty: await uris("q="),
          spaces: await uris(`q=${encodeURIComponent("   ")}`),
          tooLong: await uris(`q=${"a".repeat(101)}`),
          max: await uris(`q=${"a".repeat(100)}`),
          dup: await uris("q=a&q=b"),
          nul: await uris("q=zqx6%00"),
        };
      });
    });
    const u = (rkey: string) => postUri(did, rkey);
    expect(res.plain).toEqual({ status: 200, uris: [u("q5"), u("q4"), u("q3"), u("q2"), u("q1")] });
    expect(res.korean).toEqual({ status: 200, uris: [u("q2")] });
    expect(res.title).toEqual({ status: 200, uris: [u("q3")] });
    expect(res.existing).toEqual({ status: 200, uris: [u("q5"), u("q3"), u("q2"), u("q1")] });
    expect(res.percent).toEqual({ status: 200, uris: [u("q5")] });
    expect(res.percentOnly).toEqual({ status: 200, uris: [u("q5")] });
    expect(res.underscore).toEqual({ status: 200, uris: [u("q5")] });
    expect(res.trimmed.uris).toHaveLength(5);
    expect(res.pages).toEqual([2, 2, 1]);
    expect(res.noDid).toEqual([u("q5")]);
    expect(res.empty).toEqual({ status: 400, uris: { error: "q 값이 잘못됨" } });
    expect(res.spaces).toEqual({ status: 400, uris: { error: "q 값이 잘못됨" } });
    expect(res.tooLong).toEqual({ status: 400, uris: { error: "q 값이 잘못됨" } });
    expect(res.max).toEqual({ status: 200, uris: [] });
    expect(res.dup.status).toBe(400);
    expect(res.nul).toEqual({ status: 200, uris: [] });
  });

  // 검색 탭 필터 결정 (CLAUDE.md): has_image=true, lang(대소문자 무시, en은 en-US 포함), since 이상·until 미만.
  test("추가 검색 필터: 사진 있는 글, 언어, 기간, 잘못된 값 400", async () => {
    const did = "did:plc:test6xr";
    const base = { ...FIXTURE.payload.record };
    const blob = { $type: "blob", ref: { $link: "bafkreitest6xr" }, mimeType: "image/jpeg", size: 1 };
    const images = { $type: "app.bsky.embed.images", images: [{ alt: "", image: blob }] };
    const rows: { rkey: string; createdAt: string; record: Record<string, unknown> }[] = [
      { rkey: "r1", createdAt: "2026-12-07T10:00:00.000Z", record: { ...base, text: "img ko", langs: ["ko"], embed: images } },
      { rkey: "r2", createdAt: "2026-12-07T11:00:00.000Z", record: { ...base, text: "text en-US", langs: ["en-US"] } },
      {
        rkey: "r3",
        createdAt: "2026-12-07T12:00:00.000Z",
        record: {
          ...base,
          text: "quote+img EN",
          langs: ["EN"],
          embed: { $type: "app.bsky.embed.recordWithMedia", media: images, record: { $type: "app.bsky.embed.record", record: { uri: "at://x", cid: "y" } } },
        },
      },
      { rkey: "r4", createdAt: "2026-12-07T13:00:00.000Z", record: { ...base, text: "langs not array", langs: "ko" } },
      { rkey: "r5", createdAt: "2026-12-07T14:00:00.000Z", record: { ...base, text: "no langs" } },
    ];
    delete rows[4]!.record.langs;
    const res = await inRollback(async (tx) => {
      for (const r of rows) {
        await tx.insert(posts).values({
          uri: postUri(did, r.rkey),
          did,
          record: r.record,
          createdAt: sql`${r.createdAt}::timestamptz` as unknown as Date,
          seq: 800,
          type: "create",
          status: "existing",
        });
      }
      return withApi(tx, async (api) => {
        const uris = async (query: string) => {
          const r = await api.get(`/posts?did=${encodeURIComponent(did)}&${query}`);
          return r.status === 200 ? (r.body.posts as { uri: string }[]).map((p) => p.uri.split("/").pop()) : { status: r.status, body: r.body };
        };
        return {
          image: await uris("has_image=true"),
          ko: await uris("lang=ko"),
          en: await uris("lang=en"),
          enUpper: await uris("lang=EN"),
          enUS: await uris("lang=en-US"),
          range: await uris(`since=${encodeURIComponent("2026-12-07T11:00:00Z")}&until=${encodeURIComponent("2026-12-07T13:00:00Z")}`),
          // 21:30+09:00 = 12:30Z → r4(13:00Z), r5(14:00Z)
          offset: await uris(`since=${encodeURIComponent("2026-12-07T21:30:00+09:00")}`),
          combo: await uris(`has_image=true&lang=en&q=quote`),
          badImage: await uris("has_image=false"),
          badLang: await uris("lang=%25"),
          badSince: await uris("since=2026-12-07"),
          badOrder: await uris(`since=${encodeURIComponent("2026-12-07T12:00:00Z")}&until=${encodeURIComponent("2026-12-07T12:00:00Z")}`),
        };
      });
    });
    expect(res.image).toEqual(["r3", "r1"]);
    expect(res.ko).toEqual(["r1"]);
    expect(res.en).toEqual(["r3", "r2"]);
    expect(res.enUpper).toEqual(["r3", "r2"]);
    expect(res.enUS).toEqual(["r2"]);
    expect(res.range).toEqual(["r3", "r2"]);
    expect(res.offset).toEqual(["r5", "r4"]);
    expect(res.combo).toEqual(["r3"]);
    expect(res.badImage).toEqual({ status: 400, body: { error: "has_image 값이 잘못됨" } });
    expect(res.badLang).toEqual({ status: 400, body: { error: "lang 값이 잘못됨" } });
    expect(res.badSince).toEqual({ status: 400, body: { error: "since 값이 잘못됨" } });
    expect(res.badOrder).toEqual({ status: 400, body: { error: "since는 until보다 앞이어야 함" } });
  });

  test("추가 실행 분리: 조회 API에는 /status가 없고, 수집기 상태 서버에는 /posts가 없다 (둘 다 JSON 404)", async () => {
    const res = await inRollback(async (tx) => ({
      apiStatus: await withApi(tx, (api) => api.get("/status")),
      statusPosts: await withApi(tx, (api) => api.get("/posts"), () => new StatusTracker().snapshot()),
    }));
    expect(res.apiStatus).toEqual({ status: 404, body: { error: "없는 경로" } });
    expect(res.statusPosts).toEqual({ status: 404, body: { error: "없는 경로" } });
  });
});

// 관리 창구 (CLAUDE.md 수집기 켜고 끄기 결정): 수집기 POST /shutdown, 관리 창구 목록·켜기·끄기.
describe("수집기 켜고 끄기", () => {
  async function serve<T>(app: ReturnType<typeof createStatusApp>, fn: (base: string) => Promise<T>): Promise<T> {
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve, reject) => {
      const s = app.listen(0, "127.0.0.1", (error?: Error) => (error ? reject(error) : resolve(s)));
    });
    try {
      return await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
  const call = async (url: string, method = "GET"): Promise<{ status: number; body: any }> => {
    const res = await fetch(url, { method });
    return { status: res.status, body: await res.json() };
  };

  test("수집기 상태 서버: onShutdown이 있으면 POST /shutdown이 202로 답하고 종료를 부른다. 없으면 404", async () => {
    let called = 0;
    const withShutdown = createStatusApp(() => new StatusTracker().snapshot(), () => void called++);
    const res = await serve(withShutdown, async (base) => ({ shutdown: await call(`${base}/shutdown`, "POST"), status: await call(`${base}/status`) }));
    expect(res.shutdown).toEqual({ status: 202, body: { stopping: true } });
    expect(called).toBe(1);
    expect(res.status.status).toBe(200);
    const without = await serve(createStatusApp(() => new StatusTracker().snapshot()), (base) => call(`${base}/shutdown`, "POST"));
    expect(without).toEqual({ status: 404, body: { error: "없는 경로" } });
  });

  test("관리 창구: 목록, 켜기(없는 포트 404, 켜져 있으면 409), 끄기(꺼져 있으면 409), 잘못된 경로 404", async () => {
    const running = new Set<number>([3101]);
    const known = [3101, 3102];
    const list = (): ManagedCollector[] =>
      known.map((port) => ({ port, running: running.has(port), stopping: false, pid: running.has(port) ? 1 : null, started_at: null }));
    const app = createSupervisorApp({
      list,
      start: (port) => (!known.includes(port) ? "unknown" : running.has(port) ? "running" : (running.add(port), "ok")),
      stop: async (port) => (!known.includes(port) ? "unknown" : !running.has(port) ? "stopped" : (running.delete(port), "ok")),
    });
    const res = await serve(app, async (base) => ({
      list: await call(`${base}/collectors`),
      startOff: await call(`${base}/collectors/3102/start`, "POST"),
      startOn: await call(`${base}/collectors/3102/start`, "POST"),
      startUnknown: await call(`${base}/collectors/9999/start`, "POST"),
      startBad: await call(`${base}/collectors/abc/start`, "POST"),
      stopOn: await call(`${base}/collectors/3101/stop`, "POST"),
      stopOff: await call(`${base}/collectors/3101/stop`, "POST"),
      after: await call(`${base}/collectors`),
      getStart: await call(`${base}/collectors/3101/start`),
    }));
    expect(res.list.body.collectors.map((c: ManagedCollector) => [c.port, c.running])).toEqual([[3101, true], [3102, false]]);
    expect(res.startOff).toEqual({ status: 202, body: { starting: true } });
    expect(res.startOn).toEqual({ status: 409, body: { error: "이미 켜져 있음" } });
    expect(res.startUnknown).toEqual({ status: 404, body: { error: "PORT_COLLECTORS에 없는 포트" } });
    expect(res.startBad.status).toBe(404);
    expect(res.stopOn).toEqual({ status: 200, body: { stopped: true } });
    expect(res.stopOff).toEqual({ status: 409, body: { error: "이미 꺼져 있음" } });
    expect(res.after.body.collectors.map((c: ManagedCollector) => [c.port, c.running])).toEqual([[3101, false], [3102, true]]);
    expect(res.getStart).toEqual({ status: 404, body: { error: "없는 경로" } });
  });
});

describe("롤백 확인", () => {
  test("테스트 후 테스트 did(did:plc:test6x 계열)의 posts 행 수가 테스트 전과 같다 (0)", async () => {
    expect(await countTestPosts()).toBe(postsBefore);
    expect(postsBefore).toBe(0);
  });
});
