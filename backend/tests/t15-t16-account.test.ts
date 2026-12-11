import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { LiveTransport } from "@bsky/jetstream";
import { TransactionRollbackError, and, eq, inArray, sql } from "drizzle-orm";
import { closeDb, db } from "../src/db/client";
import { errors, posts, type ErrorRow, type Post } from "../src/db/schema";
import { runJetstream, type JetstreamEvent } from "../src/collector/jetstream";
import { checkEvent } from "../src/collector/validate";
import { handleCommit, type CommitEvent, type CommitOutcome } from "../src/collector/commit";
import { handleAccount, type AccountEvent, type AccountOutcome } from "../src/collector/account";

// 4-3 account 처리: T-15, T-16 (테스트 기획서)
// 순서와 기대값: docs/dev-steps/4-3 account 처리.md 2장·3장·4장, 이벤트 처리 명세서 3장 account 이벤트·4장.
// account deleted 대상 행은 CLAUDE.md "4-3 판단 1"(existing 행만, seq는 payload seq, type 그대로, delete 행 그대로).
// errors 범위 (CLAUDE.md "7단계 이후 결정 (errors 범위, B안)"): T-16(account_deleted 행에 create·update·delete)은
// errors에 남기지 않고 넘긴다 (outcome {result:"skipped", uri, reason}). 넘김 이유와 형식 오류가 겹치면 형식 오류만 남긴다.
// (docs/테스트 기획서.md의 T-16 기대 결과 "errors에 기록"은 아직 B안으로 고쳐지지 않았다.)
//
// 입력은 데이터 형식 분석서의 create/delete/account 예시를 복사해 아래 필드만 바꿨다.
// 공통: payload.did (account는 payload.account.did도 같이) "did:plc:abc123" -> 테스트용 did (did:plc:test4x3a~d, 실제 데이터에 없는 값)
// account 예시의 payload.account.seq(98765)와 payload.account.time은 그대로 두어 payload.seq와 다른 값이 되게 했다.
// - t15-create-a1.json (create 예시): did -> test4x3a, rkey -> "test4x3apost1", seq -> 200000001
// - t15-create-a2.json (create 예시): did -> test4x3a, rkey -> "test4x3apost2", seq -> 200000002,
//     time -> "2026-12-07T07:01:00.123456Z", record.text -> "두 번째 글"
// - t15-account-deleted-a.json (account 예시): did -> test4x3a, payload.seq -> 200000010 (account.seq 98765 그대로)
// - t16-create-account-deleted-row.json (create 예시): did -> test4x3a, rkey -> "test4x3apost1", seq -> 200000011,
//     time -> "2026-12-07T07:21:00.123456Z"
// - t16-update-account-deleted-row.json (create 예시): did -> test4x3a, operation -> "update", rkey -> "test4x3apost1",
//     seq -> 200000012, time -> "2026-12-07T07:22:00.123456Z", record.text -> "수정한 글"
// - extra-update-account-deleted-bad-time.json (추가): t16-update-account-deleted-row.json에서 seq -> 200000015, time -> "not-a-time" (B안: 형식 오류만 남김)
// - t16-delete-account-deleted-row.json (delete 예시): did -> test4x3a, rkey -> "test4x3apost1", seq -> 200000013,
//     time -> "2026-12-07T07:23:00.123456Z"
// - extra-account-deleted-no-posts.json (account 예시): did -> test4x3b (게시글 없음), payload.seq -> 200000020
// - extra-create-c1.json (create 예시): did -> test4x3c, rkey -> "test4x3cpost1", seq -> 200000030
// - extra-account-deactivated.json (account 예시): did -> test4x3c, payload.seq -> 200000031, account.status -> "deactivated"
// - extra-account-active.json (account 예시): did -> test4x3c, payload.seq -> 200000032, account.active -> true, account.status 제거
// - extra-create-d1.json (create 예시): did -> test4x3d, rkey -> "test4x3dpost1", seq -> 200000040
// - extra-create-d2.json (create 예시): did -> test4x3d, rkey -> "test4x3dpost2", seq -> 200000041,
//     time -> "2026-12-07T07:01:00.123456Z"
// - extra-delete-d2.json (delete 예시): did -> test4x3d, rkey -> "test4x3dpost2", seq -> 200000042
// - extra-account-deleted-d.json (account 예시): did -> test4x3d, payload.seq -> 200000043
//
// 각 입력은 가짜 LiveTransport로 runJetstream에 넣어 실제 SDK 해석을 거친다 (입력마다 따로 호출해 seq 중복 제거를 피한다).
// checkEvent(4-1)가 빈 배열인 이벤트만 핸들러에 넣는다.
// DB는 실제 DB를 쓰고, 모든 쓰기는 트랜잭션 안에서 하고 tx.rollback()으로 되돌린다 (DELETE를 쓰지 않음).

const FIXTURES = join(import.meta.dir, "fixtures");
const URL = "wss://jetstream.example.invalid";
const DID_PREFIX = "did:plc:test4x3";
const DID_A = "did:plc:test4x3a";
const DID_B = "did:plc:test4x3b";
const DID_C = "did:plc:test4x3c";
const DID_D = "did:plc:test4x3d";
// posts가 커지면(1,000만 행 넘게) did LIKE 앞부분 일치는 인덱스를 못 써 전체를 훑으므로, 테스트 did 목록으로 정확히 센다.
const TEST_DIDS = [DID_PREFIX, DID_A, DID_B, DID_C, DID_D];
const URI_A1 = `at://${DID_A}/app.bsky.feed.post/test4x3apost1`;
const URI_A2 = `at://${DID_A}/app.bsky.feed.post/test4x3apost2`;
const URI_D1 = `at://${DID_D}/app.bsky.feed.post/test4x3dpost1`;
const URI_D2 = `at://${DID_D}/app.bsky.feed.post/test4x3dpost2`;

function fixture(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf-8");
}

type Input<E extends JetstreamEvent> = { event: E; raw: string; receivedAt: Date };

/** 원문 한 프레임을 가짜 transport로 흘려 SDK가 해석한 이벤트를 돌려준다. 형식 검사도 통과해야 한다. */
async function parse(name: string): Promise<Input<JetstreamEvent>> {
  const frame = fixture(name);
  const got: Input<JetstreamEvent>[] = [];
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

async function parseCommit(name: string): Promise<Input<CommitEvent>> {
  const input = await parse(name);
  if (input.event.kind !== "commit") throw new Error(`${name}: commit이 아님 (${input.event.kind})`);
  return input as Input<CommitEvent>;
}

async function parseAccount(name: string): Promise<Input<AccountEvent>> {
  const input = await parse(name);
  if (input.event.kind !== "account") throw new Error(`${name}: account가 아님 (${input.event.kind})`);
  return input as Input<AccountEvent>;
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

/** did의 posts 행 (uri 순). */
async function readPostsByDid(tx: Tx, did: string): Promise<Post[]> {
  return tx.select().from(posts).where(eq(posts.did, did)).orderBy(posts.uri);
}

async function readError(tx: Tx, outcome: CommitOutcome | AccountOutcome): Promise<ErrorRow | undefined> {
  if (outcome.result !== "error") return undefined;
  const rows = await tx.select().from(errors).where(eq(errors.errorId, outcome.errorId));
  return rows[0];
}

/** 이 이벤트(원문과 seq가 같은)로 남은 errors 행 수. 넘긴 이벤트는 0이어야 한다. */
async function errorsFor(tx: Tx, input: Input<JetstreamEvent>): Promise<number> {
  const rows = await tx
    .select({ n: sql<string>`count(*)` })
    .from(errors)
    .where(and(eq(errors.raw, input.raw), eq(errors.seq, input.event.seq)));
  return Number(rows[0]!.n);
}

/** 테스트용 did(did:plc:test4x3, test4x3a~d)의 행만 센다. 실제 수집기가 같은 DB에 써도 흔들리지 않게 한다. */
async function count(table: typeof posts | typeof errors, tx: Tx | typeof db = db): Promise<number> {
  const rows = await tx
    .select({ n: sql<string>`count(*)` })
    .from(table)
    .where(inArray(table.did, TEST_DIDS));
  return Number(rows[0]!.n);
}

let postsBefore = 0;
let errorsBefore = 0;

beforeAll(async () => {
  postsBefore = await count(posts);
  errorsBefore = await count(errors);
  // 테스트용 did의 행이 실제 DB에 없어야 결과가 의미 있다.
  if (postsBefore > 0) throw new Error(`테스트용 did의 posts 행이 이미 있음: ${postsBefore}개`);
});

afterAll(async () => {
  await closeDb();
});

describe("4-3 순서 테스트 (하나의 트랜잭션)", () => {
  type Snap = { posts: number; errors: number };
  const r: {
    create1?: CommitOutcome;
    create2?: CommitOutcome;
    rowsAfterCreate?: Post[];
    account?: AccountOutcome;
    accountInput?: Input<AccountEvent>;
    rowsAfterAccount?: Post[];
    after?: Record<"create" | "update" | "delete", { outcome: CommitOutcome; errorCount: number; rows: Post[]; input: Input<CommitEvent>; dp: number }>;
    noPosts?: { outcome: AccountOutcome; before: Snap; after: Snap };
    deactivated?: { outcome: AccountOutcome; before: Snap; after: Snap; rowsBefore: Post[]; rowsAfter: Post[] };
  } = {};

  beforeAll(async () => {
    const c1 = await parseCommit("t15-create-a1.json");
    const c2 = await parseCommit("t15-create-a2.json");
    const acc = await parseAccount("t15-account-deleted-a.json");
    const later = {
      create: await parseCommit("t16-create-account-deleted-row.json"),
      update: await parseCommit("t16-update-account-deleted-row.json"),
      delete: await parseCommit("t16-delete-account-deleted-row.json"),
    };
    const noPosts = await parseAccount("extra-account-deleted-no-posts.json");
    const createC = await parseCommit("extra-create-c1.json");
    const deactivated = await parseAccount("extra-account-deactivated.json");

    await inRollback(async (tx) => {
      const snap = async (): Promise<Snap> => ({ posts: await count(posts, tx), errors: await count(errors, tx) });

      // 순서 1
      r.create1 = await handleCommit(tx, c1.event, c1.raw, c1.receivedAt);
      r.create2 = await handleCommit(tx, c2.event, c2.raw, c2.receivedAt);
      r.rowsAfterCreate = await readPostsByDid(tx, DID_A);

      // 순서 2 (T-15)
      r.accountInput = acc;
      r.account = await handleAccount(tx, acc.event, acc.raw, acc.receivedAt);
      r.rowsAfterAccount = await readPostsByDid(tx, DID_A);

      // 순서 3 (T-16)
      r.after = {} as NonNullable<typeof r.after>;
      for (const op of ["create", "update", "delete"] as const) {
        const input = later[op];
        const p0 = await count(posts, tx);
        const outcome = await handleCommit(tx, input.event, input.raw, input.receivedAt);
        r.after[op] = {
          outcome,
          errorCount: await errorsFor(tx, input),
          rows: await readPostsByDid(tx, DID_A),
          input,
          dp: (await count(posts, tx)) - p0,
        };
      }

      // 순서 4
      {
        const before = await snap();
        const outcome = await handleAccount(tx, noPosts.event, noPosts.raw, noPosts.receivedAt);
        r.noPosts = { outcome, before, after: await snap() };
      }

      // 순서 5 (게시글이 있는 DID C로 확인)
      {
        await handleCommit(tx, createC.event, createC.raw, createC.receivedAt);
        const rowsBefore = await readPostsByDid(tx, DID_C);
        const before = await snap();
        const outcome = await handleAccount(tx, deactivated.event, deactivated.raw, deactivated.receivedAt);
        r.deactivated = { outcome, before, after: await snap(), rowsBefore, rowsAfter: await readPostsByDid(tx, DID_C) };
      }
      return null;
    });
  });

  test("순서 1 같은 DID의 create 2개: 행 2개 저장 (existing)", () => {
    expect(r.create1).toEqual({ result: "inserted", uri: URI_A1 });
    expect(r.create2).toEqual({ result: "inserted", uri: URI_A2 });
    const rows = r.rowsAfterCreate!;
    expect(rows).toHaveLength(2);
    expect(rows.map((x) => x.uri)).toEqual([URI_A1, URI_A2]);
    for (const row of rows) {
      expect(row.status).toBe("existing");
      expect(row.type).toBe("create");
    }
    expect(rows.map((x) => x.seq)).toEqual([200000001, 200000002]);
  });

  test("T-15 삭제된 계정의 account 이벤트: 두 행 모두 account_deleted, seq는 payload seq, type·record 등 그대로", () => {
    expect(r.account).toEqual({ result: "account_deleted", did: DID_A, count: 2 });
    // payload.seq와 payload.account.seq가 다른 값인지 먼저 확인 (입력 전제)
    const acc = r.accountInput!.event;
    expect(acc.seq).toBe(200000010);
    // SDK가 해석한 event.account에는 seq가 없으므로 원문으로 확인한다.
    expect(JSON.parse(r.accountInput!.raw).payload.account.seq).toBe(98765);

    const before = r.rowsAfterCreate!;
    const after = r.rowsAfterAccount!;
    expect(after).toHaveLength(2);
    for (let i = 0; i < 2; i++) {
      expect(after[i]!.status).toBe("account_deleted");
      expect(after[i]!.seq).toBe(200000010);
      expect(after[i]!.seq).not.toBe(98765);
      expect(after[i]!.type).toBe("create");
      // status·seq를 뺀 나머지는 그대로
      expect({ ...after[i]!, status: undefined, seq: undefined }).toEqual({ ...before[i]!, status: undefined, seq: undefined });
    }
  });

  for (const op of ["create", "update", "delete"] as const) {
    test(`T-16 account_deleted 행에 ${op}: 넘김(삭제된 계정의 행에 create·update·delete), errors 기록 없음, 행 변화 없음`, () => {
      const s = r.after![op];
      expect(s.input.event.commit.operation).toBe(op);
      expect(s.outcome).toEqual({ result: "skipped", uri: URI_A1, reason: "삭제된 계정의 행에 create·update·delete" });
      expect(s.errorCount).toBe(0);
      expect(s.dp).toBe(0);
      expect(s.rows).toEqual(r.rowsAfterAccount!);
    });
  }

  test("순서 4 게시글이 없는 DID의 account(deleted): skipped(no_existing_posts), posts·errors 변화 없음", () => {
    const s = r.noPosts!;
    expect(s.outcome).toEqual({ result: "skipped", did: DID_B, why: "no_existing_posts" });
    expect(s.after).toEqual(s.before);
  });

  test("순서 5 account(deactivated): skipped(out_of_scope), 게시글이 있는 DID의 행 그대로", () => {
    const s = r.deactivated!;
    expect(s.outcome).toEqual({ result: "skipped", did: DID_C, why: "out_of_scope" });
    expect(s.after).toEqual(s.before);
    expect(s.rowsBefore).toHaveLength(1);
    expect(s.rowsBefore[0]!.status).toBe("existing");
    expect(s.rowsAfter).toEqual(s.rowsBefore);
  });
});

describe("4-3 추가 (4-3 판단 1과 범위 밖 확인)", () => {
  test("추가 existing 행 1개와 delete 행 1개가 있는 DID의 account(deleted): existing 행만 account_deleted, delete 행 그대로, count 1", async () => {
    const c1 = await parseCommit("extra-create-d1.json");
    const c2 = await parseCommit("extra-create-d2.json");
    const d2 = await parseCommit("extra-delete-d2.json");
    const acc = await parseAccount("extra-account-deleted-d.json");
    const res = await inRollback(async (tx) => {
      await handleCommit(tx, c1.event, c1.raw, c1.receivedAt);
      await handleCommit(tx, c2.event, c2.raw, c2.receivedAt);
      await handleCommit(tx, d2.event, d2.raw, d2.receivedAt);
      const before = await readPostsByDid(tx, DID_D);
      const outcome = await handleAccount(tx, acc.event, acc.raw, acc.receivedAt);
      return { before, outcome, after: await readPostsByDid(tx, DID_D) };
    });
    expect(res.outcome).toEqual({ result: "account_deleted", did: DID_D, count: 1 });
    expect(res.before.map((x) => [x.uri, x.status])).toEqual([
      [URI_D1, "existing"],
      [URI_D2, "delete"],
    ]);
    const [d1After, d2After] = res.after;
    expect(d1After!.uri).toBe(URI_D1);
    expect(d1After!.status).toBe("account_deleted");
    expect(d1After!.seq).toBe(200000043);
    expect(d1After!.type).toBe("create");
    expect(d2After!.uri).toBe(URI_D2);
    expect(d2After).toEqual(res.before[1]!); // status delete, seq 200000042, type delete 그대로
    expect(d2After!.status).toBe("delete");
    expect(d2After!.seq).toBe(200000042);
  });

  test("추가 account_deleted 행에 time 형식도 틀린 update: errors에 [time 형식 오류]만 (B안, 형식 오류만 남김), 행 변화 없음", async () => {
    const c1 = await parseCommit("t15-create-a1.json");
    const acc = await parseAccount("t15-account-deleted-a.json");
    const upd = await parseCommit("extra-update-account-deleted-bad-time.json");
    const res = await inRollback(async (tx) => {
      await handleCommit(tx, c1.event, c1.raw, c1.receivedAt);
      await handleAccount(tx, acc.event, acc.raw, acc.receivedAt);
      const before = await readPostsByDid(tx, DID_A);
      const outcome = await handleCommit(tx, upd.event, upd.raw, upd.receivedAt);
      return { outcome, before, after: await readPostsByDid(tx, DID_A), error: await readError(tx, outcome) };
    });
    expect(res.outcome.result).toBe("error");
    expect(res.error?.reason).toEqual(["time 형식 오류"]);
    expect(res.error?.type).toBe("update");
    expect(res.error?.uri).toBe(URI_A1);
    expect(res.after).toEqual(res.before);
  });

  test("추가 active true(status 없음) account: skipped(out_of_scope), 게시글 행 그대로", async () => {
    const c = await parseCommit("extra-create-c1.json");
    const acc = await parseAccount("extra-account-active.json");
    const res = await inRollback(async (tx) => {
      await handleCommit(tx, c.event, c.raw, c.receivedAt);
      const before = await readPostsByDid(tx, DID_C);
      const e0 = await count(errors, tx);
      const outcome = await handleAccount(tx, acc.event, acc.raw, acc.receivedAt);
      return { before, outcome, after: await readPostsByDid(tx, DID_C), de: (await count(errors, tx)) - e0 };
    });
    expect(res.outcome).toEqual({ result: "skipped", did: DID_C, why: "out_of_scope" });
    expect(res.before).toHaveLength(1);
    expect(res.after).toEqual(res.before);
    expect(res.de).toBe(0);
  });
});

describe("롤백 확인", () => {
  test("테스트 후 테스트용 did 범위의 posts·errors 행 수가 테스트 전과 같다", async () => {
    expect(await count(posts)).toBe(postsBefore);
    expect(await count(errors)).toBe(errorsBefore);
  });
});
