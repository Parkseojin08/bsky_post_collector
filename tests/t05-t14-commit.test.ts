import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { LiveTransport } from "@bsky/jetstream";
import { TransactionRollbackError, and, eq, sql } from "drizzle-orm";
import { closeDb, db } from "../src/db/client";
import { errors, posts, type ErrorRow, type Post } from "../src/db/schema";
import { runJetstream } from "../src/collector/jetstream";
import { checkEvent } from "../src/collector/validate";
import { handleCommit, type CommitEvent, type CommitOutcome } from "../src/collector/commit";

// 4-2 commit 처리: T-05, T-06, T-07, T-08, T-09, T-10, T-11, T-14 (테스트 기획서)
// 순서와 기대값: docs/dev-steps/4-2 commit 처리.md 3장·4장·5장, 이벤트 처리 명세서 3장·4장.
// T-11 reason "삭제된 행에 create"와 "collection 오류"는 사용자가 정한 내용(4-2 판단 1·2)이다.
// errors 범위 (CLAUDE.md "7단계 이후 결정 (errors 범위, B안)"): 행 상태와 순서가 안 맞는 이벤트(T-05·T-07·T-09·T-10·T-11·T-14)는
// errors에 남기지 않고 넘긴다 (outcome {result:"skipped", uri, reason}). 행 변경 결과는 이전과 같다.
// 넘김 이유와 형식 오류가 겹치면 형식 오류만 errors에 남긴다.
// (docs/테스트 기획서.md의 기대 결과 "errors에 기록"은 아직 B안으로 고쳐지지 않았다.)
//
// 입력은 데이터 형식 분석서의 create/delete 예시를 복사해 아래 필드만 바꿨다.
// extra-update-bad-time.json: t08-update.json에서 payload.time -> "not-a-time" (4-2 판단 4)
// extra-update-missing-row-bad-time.json: t09-update-missing-row.json에서 payload.time -> "not-a-time" (명세서 4장 함께 담기)
// 모든 파일 공통: payload.did "did:plc:abc123" -> "did:plc:test4x2" (실제 데이터에 없는 테스트용 did)
// - t05-create.json (create 예시): payload.rkey -> "test4x2post1". 순서 1(create)과 순서 2(같은 create, T-05)에 같은 원문을 쓴다.
// - t08-update.json (create 예시): payload.operation -> "update", payload.rkey -> "test4x2post1",
//     payload.seq 123456789 -> 123456800, payload.time -> "2026-12-07T07:05:00.123456Z", payload.record.text -> "수정한 글"
// - t06-delete.json (delete 예시): payload.rkey -> "test4x2post1"
// - t10-update-deleted-row.json (create 예시): payload.operation -> "update", payload.rkey -> "test4x2post1",
//     payload.seq -> 123457100, payload.time -> "2026-12-07T07:15:00.123456Z", payload.record.text -> "삭제 뒤 수정"
// - t11-create-deleted-row.json (create 예시): payload.rkey -> "test4x2post1", payload.seq -> 123457200,
//     payload.time -> "2026-12-07T07:16:00.123456Z"
// - t14-delete-deleted-row.json (delete 예시): payload.rkey -> "test4x2post1", payload.seq -> 123457300,
//     payload.time -> "2026-12-07T07:17:00.123456Z"
// - t09-update-missing-row.json (create 예시): payload.operation -> "update", payload.rkey -> "test4x2none9",
//     payload.seq -> 123456800, payload.time -> "2026-12-07T07:05:00.123456Z", payload.record.text -> "수정한 글"
// - t07-delete-missing-row.json (delete 예시): payload.rkey -> "test4x2none7"
// - extra-create-like-collection.json (추가, create 예시): payload.collection -> "app.bsky.feed.like", payload.rkey -> "test4x2like1"
// - extra-create-lone-surrogate.json (추가, create 예시): payload.rkey -> "test4x2surr1",
//     payload.record.text -> "bad \ud800 text" (짝 없는 서로게이트, JSON 이스케이프로 기록)
// seq 역전은 막지 않으므로(4-2 판단 3) seq 값의 크기 관계는 검사 대상이 아니다. 다만 갱신 확인을 위해 단계마다 다른 seq를 쓴다.
//
// 각 입력은 가짜 LiveTransport로 runJetstream에 넣어 실제 SDK 해석을 거친다 (입력마다 따로 호출해 seq 중복 제거를 피한다).
// checkEvent(4-1)가 빈 배열인 이벤트만 handleCommit에 넣는다.
// DB는 실제 DB를 쓰고, 모든 쓰기는 트랜잭션 안에서 하고 tx.rollback()으로 되돌린다 (DELETE를 쓰지 않음).

const FIXTURES = join(import.meta.dir, "fixtures");
const URL = "wss://jetstream.example.invalid";
const DID = "did:plc:test4x2";
const URI = `at://${DID}/app.bsky.feed.post/test4x2post1`;

function fixture(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf-8");
}

type Input = { event: CommitEvent; raw: string; receivedAt: Date };

/** 원문 한 프레임을 가짜 transport로 흘려 SDK가 해석한 commit 이벤트를 돌려준다. 형식 검사도 통과해야 한다. */
async function parseCommit(name: string): Promise<Input> {
  const frame = fixture(name);
  const got: Input[] = [];
  const malformed: Error[] = [];
  const transport: LiveTransport = {
    async *stream() {
      yield frame;
    },
  };
  await runJetstream({
    url: URL,
    transport,
    signal: new AbortController().signal,
    onEvent: (event, raw, receivedAt) => {
      if (event.kind !== "commit") throw new Error(`commit이 아님: ${event.kind}`);
      got.push({ event, raw, receivedAt });
    },
    onMalformed: (error) => {
      malformed.push(error);
    },
  });
  if (malformed.length > 0) throw new Error(`${name}: SDK가 걸러냄 (${malformed[0]!.message})`);
  if (got.length !== 1) throw new Error(`${name}: 이벤트 수 ${got.length}`);
  const input = got[0]!;
  const reasons = checkEvent(input.event);
  if (reasons.length > 0) throw new Error(`${name}: 형식 검사 실패 ${JSON.stringify(reasons)}`);
  expect(input.raw).toBe(frame);
  return input;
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

async function readPosts(tx: Tx, uri: string): Promise<Post[]> {
  return tx.select().from(posts).where(eq(posts.uri, uri));
}

async function readError(tx: Tx, outcome: CommitOutcome): Promise<ErrorRow | undefined> {
  if (outcome.result !== "error") return undefined;
  const rows = await tx.select().from(errors).where(eq(errors.errorId, outcome.errorId));
  return rows[0];
}

/**
 * 테스트용 did의 행만 센다. 실제 수집기가 같은 DB에 쓰고 있어도 결과가 흔들리지 않게 한다.
 * (이 파일의 모든 입력은 did가 테스트용 did라서 errors 행에도 같은 did가 들어간다.)
 */
async function count(table: typeof posts | typeof errors, tx: Tx | typeof db = db): Promise<number> {
  const rows = await tx.select({ n: sql<string>`count(*)` }).from(table).where(eq(table.did, DID));
  return Number(rows[0]!.n);
}

/** 이 이벤트(원문과 seq가 같은)로 남은 errors 행 수. 넘긴 이벤트는 0이어야 한다. */
async function errorsFor(tx: Tx, input: Input): Promise<number> {
  const rows = await tx
    .select({ n: sql<string>`count(*)` })
    .from(errors)
    .where(and(eq(errors.raw, input.raw), eq(errors.seq, input.event.seq)));
  return Number(rows[0]!.n);
}

type Step = { outcome: CommitOutcome; rows: Post[]; error: ErrorRow | undefined; errorCount: number; input: Input };

let postsBefore = 0;
let errorsBefore = 0;

beforeAll(async () => {
  postsBefore = await count(posts);
  errorsBefore = await count(errors);
  // 테스트용 did의 행이 실제 DB에 없어야 결과가 의미 있다.
  const existing = await db.select({ uri: posts.uri }).from(posts).where(eq(posts.did, DID));
  if (existing.length > 0) throw new Error(`테스트용 did의 행이 이미 있음: ${existing.length}개`);
});

afterAll(async () => {
  await closeDb();
});

describe("4-2 순서 테스트 (같은 URI, 하나의 트랜잭션)", () => {
  const steps: Record<string, Step> = {};

  beforeAll(async () => {
    const files = {
      create: "t05-create.json",
      sameCreate: "t05-create.json",
      update: "t08-update.json",
      delete: "t06-delete.json",
      updateDeleted: "t10-update-deleted-row.json",
      createDeleted: "t11-create-deleted-row.json",
      deleteDeleted: "t14-delete-deleted-row.json",
    } as const;
    const inputs: Record<string, Input> = {};
    for (const [key, file] of Object.entries(files)) inputs[key] = await parseCommit(file);

    await inRollback(async (tx) => {
      for (const key of Object.keys(files)) {
        const input = inputs[key]!;
        const outcome = await handleCommit(tx, input.event, input.raw, input.receivedAt);
        steps[key] = {
          outcome,
          rows: await readPosts(tx, URI),
          error: await readError(tx, outcome),
          errorCount: await errorsFor(tx, input),
          input,
        };
      }
      return null;
    });
  });

  test("순서 1 create: 행 저장 (uri, did, record 객체, created_at, updated_at null, seq, type create, status existing)", () => {
    const s = steps.create!;
    expect(s.outcome).toEqual({ result: "inserted", uri: URI });
    expect(s.rows).toHaveLength(1);
    const row = s.rows[0]!;
    expect(row.uri).toBe(URI);
    expect(row.did).toBe(DID);
    expect(typeof row.record).toBe("object");
    expect(row.record).toEqual({
      $type: "app.bsky.feed.post",
      text: "안녕하세요",
      langs: ["ko"],
      createdAt: "2026-12-07T07:00:00.000Z",
    });
    expect(row.createdAt.toISOString()).toBe("2026-12-07T07:00:00.000Z");
    expect(row.updatedAt).toBeNull();
    expect(row.seq).toBe(123456789);
    expect(row.type).toBe("create");
    expect(row.status).toBe("existing");
  });

  test("T-05 같은 create를 두 번 처리: 행 1개 그대로, 넘김(이미 있는 행에 create), errors 기록 없음", () => {
    const s = steps.sameCreate!;
    expect(s.outcome).toEqual({ result: "skipped", uri: URI, reason: "이미 있는 행에 create" });
    expect(s.errorCount).toBe(0);
    expect(s.rows).toHaveLength(1);
    expect(s.rows).toEqual(steps.create!.rows);
  });

  test("T-08 저장된 게시글의 update: record·seq·updated_at 갱신, type update, created_at 그대로", () => {
    const s = steps.update!;
    expect(s.outcome).toEqual({ result: "updated", uri: URI });
    expect(s.rows).toHaveLength(1);
    const row = s.rows[0]!;
    expect(row.record).toEqual({
      $type: "app.bsky.feed.post",
      text: "수정한 글",
      langs: ["ko"],
      createdAt: "2026-12-07T07:00:00.000Z",
    });
    expect(row.seq).toBe(123456800);
    expect(row.updatedAt?.getTime()).toBe(new Date(s.input.event.time).getTime());
    expect(row.updatedAt?.toISOString()).toBe("2026-12-07T07:05:00.123Z");
    expect(row.type).toBe("update");
    expect(row.createdAt.toISOString()).toBe("2026-12-07T07:00:00.000Z");
    expect(row.status).toBe("existing");
  });

  test("T-06 저장된 게시글의 delete: status delete, type delete, seq 갱신, record 그대로", () => {
    const s = steps.delete!;
    expect(s.outcome).toEqual({ result: "deleted", uri: URI });
    expect(s.rows).toHaveLength(1);
    const row = s.rows[0]!;
    expect(row.status).toBe("delete");
    expect(row.type).toBe("delete");
    expect(row.seq).toBe(123456999);
    expect(row.record).toEqual(steps.update!.rows[0]!.record);
  });

  test("T-10 삭제된 게시글의 update: 넘김(삭제된 행에 update), errors 기록 없음, 행 변화 없음", () => {
    const s = steps.updateDeleted!;
    expect(s.outcome).toEqual({ result: "skipped", uri: URI, reason: "삭제된 행에 update" });
    expect(s.errorCount).toBe(0);
    expect(s.rows).toEqual(steps.delete!.rows);
  });

  test("T-11 삭제된 게시글의 create: 넘김(삭제된 행에 create), errors 기록 없음, 행 변화 없음", () => {
    const s = steps.createDeleted!;
    expect(s.outcome).toEqual({ result: "skipped", uri: URI, reason: "삭제된 행에 create" });
    expect(s.errorCount).toBe(0);
    expect(s.rows).toEqual(steps.delete!.rows);
  });

  test("T-14 삭제된 게시글의 delete: 넘김(삭제된 행에 delete), errors 기록 없음, 행 변화 없음", () => {
    const s = steps.deleteDeleted!;
    expect(s.outcome).toEqual({ result: "skipped", uri: URI, reason: "삭제된 행에 delete" });
    expect(s.errorCount).toBe(0);
    expect(s.rows).toEqual(steps.delete!.rows);
  });
});

describe("4-2 별도 입력", () => {
  test("T-09 없는 게시글의 update: 넘김(행 없음), errors 기록 없음, posts 행 생기지 않음", async () => {
    const input = await parseCommit("t09-update-missing-row.json");
    const uri = `at://${DID}/app.bsky.feed.post/test4x2none9`;
    const r = await inRollback(async (tx) => {
      const outcome = await handleCommit(tx, input.event, input.raw, input.receivedAt);
      return { outcome, rows: await readPosts(tx, uri), errorCount: await errorsFor(tx, input) };
    });
    expect(r.outcome).toEqual({ result: "skipped", uri, reason: "행 없음" });
    expect(r.errorCount).toBe(0);
    expect(r.rows).toHaveLength(0);
  });

  test("T-07 없는 게시글의 delete: 넘김(행 없음(delete)), posts·errors 행 수 변화 없음", async () => {
    const input = await parseCommit("t07-delete-missing-row.json");
    const uri = `at://${DID}/app.bsky.feed.post/test4x2none7`;
    const r = await inRollback(async (tx) => {
      const p0 = await count(posts, tx);
      const e0 = await count(errors, tx);
      const outcome = await handleCommit(tx, input.event, input.raw, input.receivedAt);
      return {
        outcome,
        dp: (await count(posts, tx)) - p0,
        de: (await count(errors, tx)) - e0,
        errorCount: await errorsFor(tx, input),
        rows: await readPosts(tx, uri),
      };
    });
    expect(r.outcome).toEqual({ result: "skipped", uri, reason: "행 없음(delete)" });
    expect(r.errorCount).toBe(0);
    expect(r.dp).toBe(0);
    expect(r.de).toBe(0);
    expect(r.rows).toHaveLength(0);
  });
});

describe("4-2 추가 (문서 외, 구현 확인용)", () => {
  test("추가 collection이 app.bsky.feed.like인 create: errors에 [collection 오류]", async () => {
    const input = await parseCommit("extra-create-like-collection.json");
    const r = await inRollback(async (tx) => {
      const p0 = await count(posts, tx);
      const outcome = await handleCommit(tx, input.event, input.raw, input.receivedAt);
      return { outcome, dp: (await count(posts, tx)) - p0, error: await readError(tx, outcome) };
    });
    expect(r.outcome.result).toBe("error");
    expect(r.error?.reason).toEqual(["collection 오류"]);
    expect(r.dp).toBe(0);
  });

  test("추가 record.text에 짝 없는 서로게이트: posts 저장이 DB에서 거부되어 errors에 DB 메시지 기록, posts 행 없음", async () => {
    const input = await parseCommit("extra-create-lone-surrogate.json");
    const uri = `at://${DID}/app.bsky.feed.post/test4x2surr1`;
    const r = await inRollback(async (tx) => {
      const outcome = await handleCommit(tx, input.event, input.raw, input.receivedAt);
      return { outcome, rows: await readPosts(tx, uri), error: await readError(tx, outcome) };
    });
    expect(r.outcome.result).toBe("error");
    expect(r.rows).toHaveLength(0);
    const reason = r.error?.reason ?? [];
    console.log("서로게이트 reason:", JSON.stringify(reason));
    expect(reason).toHaveLength(1);
    expect(reason[0]!).toContain("json");
    expect(reason[0]!).toMatch(/[가-힣]/); // 한국어 DB 메시지
    expect(reason[0]!.toLowerCase()).not.toContain("insert into"); // Drizzle이 감싼 SQL 문장이 아님
    expect(r.error?.raw).toBe(input.raw);
    expect(r.error?.uri).toBe(uri);
  });
});

describe("4-2 판단 4 (time 형식 오류)", () => {
  test("추가 time이 시각이 아닌 update: errors에 [time 형식 오류], 행은 바뀌지 않음", async () => {
    const create = await parseCommit("t05-create.json");
    const update = await parseCommit("extra-update-bad-time.json");
    const r = await inRollback(async (tx) => {
      await handleCommit(tx, create.event, create.raw, create.receivedAt);
      const before = await readPosts(tx, URI);
      const outcome = await handleCommit(tx, update.event, update.raw, update.receivedAt);
      return { outcome, before, after: await readPosts(tx, URI), error: await readError(tx, outcome) };
    });
    expect(r.outcome.result).toBe("error");
    expect(r.error?.reason).toEqual(["time 형식 오류"]);
    expect(r.error?.type).toBe("update");
    expect(r.after).toEqual(r.before);
  });

  test("추가 없는 게시글에 time 형식도 틀린 update: errors에 [time 형식 오류]만 (B안, 형식 오류만 남김)", async () => {
    const input = await parseCommit("extra-update-missing-row-bad-time.json");
    const uri = `at://${DID}/app.bsky.feed.post/test4x2none9`;
    const r = await inRollback(async (tx) => {
      const outcome = await handleCommit(tx, input.event, input.raw, input.receivedAt);
      return { outcome, rows: await readPosts(tx, uri), error: await readError(tx, outcome) };
    });
    expect(r.outcome.result).toBe("error");
    expect(r.error?.reason).toEqual(["time 형식 오류"]);
    expect(r.error?.type).toBe("update");
    expect(r.rows).toHaveLength(0);
  });
});

describe("롤백 확인", () => {
  test("테스트 후 posts·errors 행 수가 테스트 전과 같다", async () => {
    expect(await count(posts)).toBe(postsBefore);
    expect(await count(errors)).toBe(errorsBefore);
  });
});
