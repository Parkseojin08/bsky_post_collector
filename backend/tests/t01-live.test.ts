import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { LiveTransport } from "@bsky/jetstream";
import { TransactionRollbackError, eq, inArray, like, sql } from "drizzle-orm";
import { closeDb, db } from "../src/db/client";
import { errors, posts, type ErrorRow, type Post } from "../src/db/schema";
import { runJetstream } from "../src/collector/jetstream";
import { createHandlers } from "../src/collector/index";
import { SERVER_ERROR_REASON_PREFIX } from "../src/collector/handle-event";

// 4-4 실시간 연결에 붙이기: T-01 (테스트 기획서) + 4-4 확인 항목
// 완료 기준 T-01: "수집기 실행 후 게시글 이벤트 수신 -> posts에 행 저장, type create, status existing"
// 그 밖의 기대값: docs/dev-steps/4-4 3장, 이벤트 처리 명세서 3장·4장, CLAUDE.md 4-3 판단 1, 4-4 판단 1, 4단계 전 결정 2.
//
// 연결 방식은 수집기와 같게: runJetstream({ url, transport: 가짜, ...createHandlers(tx) }) 후 drain()을 기다린다.
// 가짜 transport 하나에 여러 프레임을 순서대로 넣어 한 번에 흘린다 (seq는 증가하게 해서 SDK 중복 제거를 피한다).
//
// 입력은 데이터 형식 분석서의 create/delete/account/error 프레임 예시를 복사해 아래 필드만 바꿨다.
// 공통: payload.did (account는 payload.account.did도) "did:plc:abc123" -> 테스트용 did (did:plc:test4x4a~f, 실제 데이터에 없는 값)
// - t01-create-a.json (create 예시): did -> test4x4a, rkey -> "test4x4apost1", seq -> 300000001
// - t01-create-b.json (create 예시): did -> test4x4b, rkey -> "test4x4bpost1", seq -> 300000011
// - t01-update-b.json (create 예시): did -> test4x4b, operation -> "update", rkey -> "test4x4bpost1", seq -> 300000012,
//     time -> "2026-12-07T07:05:00.123456Z", record.text -> "수정한 글"
// - t01-delete-b.json (delete 예시): did -> test4x4b, rkey -> "test4x4bpost1", seq -> 300000013
// - t01-create-c1.json (create 예시): did -> test4x4c, rkey -> "test4x4cpost1", seq -> 300000021
// - t01-broken-json-c.txt (create 예시): did -> test4x4c, rkey -> "test4x4cbroken", seq -> 300000022,
//     record 중간에서 잘라 JSON이 아니게 함 (원문에 "test4x4" 표식 포함)
// - t01-create-c2.json (create 예시): did -> test4x4c, rkey -> "test4x4cpost2", seq -> 300000023,
//     time -> "2026-12-07T07:02:00.123456Z", record.text -> "두 번째 글", record.createdAt -> "2026-12-07T07:02:00.000Z"
// - t01-error-frame.json (error 프레임 예시): message "too far behind" -> "too far behind (test4x4)" (롤백 확인용 표식)
// - t01-create-bad-createdat-e.json (create 예시): did -> test4x4e, rkey -> "test4x4epost1", seq -> 300000041,
//     record.createdAt -> "not-a-date"
// - t01-create-f.json (create 예시): did -> test4x4f, rkey -> "test4x4fpost1", seq -> 300000051
// - t01-account-deleted-f.json (account 예시): did -> test4x4f, payload.seq -> 300000052 (account.seq 98765 그대로)
//
// DB는 실제 DB를 쓰고, 모든 쓰기는 트랜잭션 안에서 하고 tx.rollback()으로 되돌린다 (DELETE를 쓰지 않음).

const FIXTURES = join(import.meta.dir, "fixtures");
const URL = "wss://jetstream.example";
const MARK = "test4x4";
const DID_A = "did:plc:test4x4a";
const DID_B = "did:plc:test4x4b";
const DID_C = "did:plc:test4x4c";
const DID_E = "did:plc:test4x4e";
const DID_F = "did:plc:test4x4f";
// posts가 커지면(1,000만 행 넘게) did LIKE 앞부분 일치는 인덱스를 못 써 전체를 훑으므로, 테스트 did 목록으로 정확히 센다.
const TEST_DIDS = [DID_A, DID_B, DID_C, DID_E, DID_F];
const postUri = (did: string, rkey: string) => `at://${did}/app.bsky.feed.post/${rkey}`;

function fixture(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf-8");
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** 트랜잭션 안에서 fn을 실행하고 롤백한다. fn의 반환값을 돌려준다. */
async function inRollback<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  let result: { value: T } | undefined;
  try {
    await db.transaction(async (tx) => {
      result = { value: await fn(tx) };
      tx.rollback();
    });
  } catch (error) {
    if (!(error instanceof TransactionRollbackError)) throw error;
  }
  if (!result) throw new Error("트랜잭션 결과 없음");
  return result.value;
}

/**
 * 프레임들을 가짜 transport 하나로 순서대로 흘려 수집기와 같은 처리 함수(createHandlers)로 처리한다.
 * runJetstream이 끝나면 drain()으로 남은 기록을 기다린다. runJetstream이 예외로 끝나면 그 예외를 돌려준다.
 */
async function stream(tx: Tx, frames: string[]): Promise<{ runError: unknown }> {
  const transport: LiveTransport = {
    async *stream() {
      for (const frame of frames) yield frame;
    },
  };
  const { drain, ...handlers } = createHandlers(tx);
  let runError: unknown = null;
  try {
    await runJetstream({ url: URL, transport, signal: new AbortController().signal, ...handlers });
  } catch (error) {
    runError = error;
  }
  await drain();
  return { runError };
}

async function readPostsByDid(tx: Tx, did: string): Promise<Post[]> {
  return tx.select().from(posts).where(eq(posts.did, did)).orderBy(posts.uri);
}

/** raw가 정확히 같은 errors 행. */
async function readErrorsByRaw(tx: Tx, raw: string): Promise<ErrorRow[]> {
  return tx.select().from(errors).where(eq(errors.raw, raw));
}

async function countPosts(tx: Tx | typeof db = db): Promise<number> {
  const rows = await tx.select({ n: sql<string>`count(*)` }).from(posts).where(inArray(posts.did, TEST_DIDS));
  return Number(rows[0]!.n);
}

/** errors는 did가 비는 행이 있으므로 raw에 테스트 표식이 들어간 행으로 센다. */
async function countErrors(tx: Tx | typeof db = db): Promise<number> {
  const rows = await tx.select({ n: sql<string>`count(*)` }).from(errors).where(like(errors.raw, `%${MARK}%`));
  return Number(rows[0]!.n);
}

let postsBefore = 0;
let errorsBefore = 0;

beforeAll(async () => {
  postsBefore = await countPosts();
  errorsBefore = await countErrors();
  if (postsBefore > 0) throw new Error(`테스트용 did의 posts 행이 이미 있음: ${postsBefore}개`);
});

afterAll(async () => {
  await closeDb();
});

describe("4-4 실시간 연결 (runJetstream + createHandlers)", () => {
  test("T-01 create 프레임 1개: posts에 행 1개, type create, status existing, 값 일치", async () => {
    const raw = fixture("t01-create-a.json");
    const payload = JSON.parse(raw).payload;
    const res = await inRollback(async (tx) => {
      const { runError } = await stream(tx, [raw]);
      return { runError, rows: await readPostsByDid(tx, DID_A), errs: await readErrorsByRaw(tx, raw) };
    });
    expect(res.runError).toBeNull();
    expect(res.errs).toHaveLength(0);
    expect(res.rows).toHaveLength(1);
    const row = res.rows[0]!;
    expect(row.type).toBe("create");
    expect(row.status).toBe("existing");
    expect(row.seq).toBe(300000001);
    expect(row.did).toBe(DID_A);
    expect(row.uri).toBe(postUri(DID_A, "test4x4apost1"));
    expect(row.record).toEqual(payload.record);
    expect(row.createdAt).toEqual(new Date("2026-12-07T07:00:00.000Z"));
  });

  test("추가 한 스트림에 create -> update -> delete (같은 URI): 최종 status delete, type delete, seq는 delete seq", async () => {
    const frames = ["t01-create-b.json", "t01-update-b.json", "t01-delete-b.json"].map(fixture);
    const res = await inRollback(async (tx) => {
      const { runError } = await stream(tx, frames);
      const errs = (await Promise.all(frames.map((f) => readErrorsByRaw(tx, f)))).flat();
      return { runError, rows: await readPostsByDid(tx, DID_B), errs };
    });
    expect(res.runError).toBeNull();
    expect(res.errs).toHaveLength(0);
    expect(res.rows).toHaveLength(1);
    const row = res.rows[0]!;
    expect(row.uri).toBe(postUri(DID_B, "test4x4bpost1"));
    expect(row.status).toBe("delete");
    expect(row.type).toBe("delete");
    expect(row.seq).toBe(300000013);
  });

  test("추가 정상 create 사이에 JSON이 아닌 프레임: errors에 [JSON 해석 실패], raw 원문 그대로, 앞뒤 create는 저장", async () => {
    const c1 = fixture("t01-create-c1.json");
    const broken = fixture("t01-broken-json-c.txt");
    const c2 = fixture("t01-create-c2.json");
    const res = await inRollback(async (tx) => {
      const { runError } = await stream(tx, [c1, broken, c2]);
      return { runError, rows: await readPostsByDid(tx, DID_C), errs: await readErrorsByRaw(tx, broken) };
    });
    expect(res.runError).toBeNull();
    expect(res.errs).toHaveLength(1);
    const e = res.errs[0]!;
    expect(e.reason).toEqual(["JSON 해석 실패"]);
    expect(e.raw).toBe(broken);
    // 4단계 전 결정 2: uri·did·seq·created_at은 비운다
    expect(e.uri).toBeNull();
    expect(e.did).toBeNull();
    expect(e.seq).toBeNull();
    expect(e.createdAt).toBeNull();
    expect(res.rows.map((r) => [r.uri, r.seq, r.type, r.status])).toEqual([
      [postUri(DID_C, "test4x4cpost1"), 300000021, "create", "existing"],
      [postUri(DID_C, "test4x4cpost2"), 300000023, "create", "existing"],
    ]);
  });

  test("추가 서버 error 프레임(ConsumerTooSlow): errors에 [서버 오류 프레임: ConsumerTooSlow], raw 원문, uri·did·seq 비어 있음", async () => {
    const raw = fixture("t01-error-frame.json");
    const res = await inRollback(async (tx) => {
      const { runError } = await stream(tx, [raw]);
      return { runError, errs: await readErrorsByRaw(tx, raw) };
    });
    expect(SERVER_ERROR_REASON_PREFIX).toBe("서버 오류 프레임: ");
    expect(res.errs).toHaveLength(1);
    const e = res.errs[0]!;
    expect(e.reason).toEqual(["서버 오류 프레임: ConsumerTooSlow"]);
    expect(e.raw).toBe(raw);
    expect(e.uri).toBeNull();
    expect(e.did).toBeNull();
    expect(e.seq).toBeNull();
  });

  test("추가 형식 검사 실패(createdAt 형식 오류) create: errors에 기록, posts에는 없음", async () => {
    const raw = fixture("t01-create-bad-createdat-e.json");
    const res = await inRollback(async (tx) => {
      const { runError } = await stream(tx, [raw]);
      return { runError, rows: await readPostsByDid(tx, DID_E), errs: await readErrorsByRaw(tx, raw) };
    });
    expect(res.runError).toBeNull();
    expect(res.rows).toHaveLength(0);
    expect(res.errs).toHaveLength(1);
    expect(res.errs[0]!.reason).toEqual(["createdAt 형식 오류"]);
    expect(res.errs[0]!.raw).toBe(raw);
  });

  test("추가 한 스트림에 create -> account(deleted): 그 did의 existing 행이 account_deleted, seq는 payload seq, type 그대로", async () => {
    const frames = [fixture("t01-create-f.json"), fixture("t01-account-deleted-f.json")];
    const res = await inRollback(async (tx) => {
      const { runError } = await stream(tx, frames);
      return { runError, rows: await readPostsByDid(tx, DID_F) };
    });
    expect(res.runError).toBeNull();
    expect(res.rows).toHaveLength(1);
    const row = res.rows[0]!;
    expect(row.uri).toBe(postUri(DID_F, "test4x4fpost1"));
    expect(row.status).toBe("account_deleted");
    expect(row.seq).toBe(300000052);
    expect(row.type).toBe("create");
  });
});

describe("롤백 확인", () => {
  test("테스트 후 테스트 did의 posts 행 수와 raw에 표식이 있는 errors 행 수가 테스트 전과 같다", async () => {
    expect(await countPosts()).toBe(postsBefore);
    expect(await countErrors()).toBe(errorsBefore);
  });
});
