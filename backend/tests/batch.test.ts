import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { LiveTransport } from "@bsky/jetstream";
import { TransactionRollbackError, eq, sql } from "drizzle-orm";
import { closeDb, db } from "../src/db/client";
import { errors, posts } from "../src/db/schema";
import { runJetstream, type JetstreamEvent } from "../src/collector/jetstream";
import { createHandlers } from "../src/collector/index";
import type { Db } from "../src/collector/handle-event";

// 묶음 처리 (CLAUDE.md "묶음 처리" 결정): 테스트 기획서 T-01~T-16 밖의 추가 테스트.
// 기대값 근거: src/collector/index.ts createHandlers
// - size건이 차면 그 자리에서 한 트랜잭션으로 처리, 덜 차면 maxWaitMs 뒤 처리, drain()은 남은 묶음을 처리
// - 묶음 안에서도 받은 순서대로 처리 (create → update 같은 글이 한 묶음에 있어도 처리 표대로)
// - posts 쓰기 하나가 DB에서 거부되면 그 쓰기만 되돌리고(savepoint) errors에 기록, 묶음의 나머지는 저장
// - 묶음 트랜잭션 자체가 실패하면 묶음을 되돌리고 한 건씩 다시 처리 (이벤트가 사라지지 않음)
//
// 입력: 데이터 형식 분석서의 commit 예시(tests/fixtures/extra-skip-create.json, t08-update.json과 같은 모양)를
// 코드에서 만들고 did만 테스트용 "did:plc:test9xb"로 바꾼다. 짝 없는 서로게이트 글은 extra-create-lone-surrogate.json과 같은 text.
// DB 쓰기는 트랜잭션 안에서 하고 tx.rollback()으로 되돌린다 (DELETE를 쓰지 않음).

const DID = "did:plc:test9xb";
const uri = (rkey: string) => `at://${DID}/app.bsky.feed.post/${rkey}`;

function frame(operation: "create" | "update" | "delete", rkey: string, seq: number, text = "글"): string {
  const payload: Record<string, unknown> = {
    $type: "network.bsky.jetstream.subscribeEvents#commit",
    did: DID,
    seq,
    time: "2026-12-07T07:00:00.123456Z",
    operation,
    collection: "app.bsky.feed.post",
    rkey,
    rev: "3mqvnw25ous2z",
  };
  if (operation !== "delete") {
    payload.cid = "bafyrei...";
    payload.record = { $type: "app.bsky.feed.post", text, langs: ["ko"], createdAt: "2026-12-07T07:00:00.000Z" };
  }
  return JSON.stringify({ $type: "message", payload });
}

/** 원문 하나를 가짜 transport로 SDK에 흘려 해석한 이벤트를 돌려준다. */
async function parse(raw: string): Promise<JetstreamEvent> {
  const transport: LiveTransport = {
    async *stream() {
      yield raw;
    },
  };
  let parsed: JetstreamEvent | null = null;
  await runJetstream({
    url: "wss://jetstream.example.invalid",
    transport,
    signal: new AbortController().signal,
    onEvent: (event) => {
      parsed = event;
    },
  });
  if (!parsed) throw new Error("해석 실패");
  return parsed;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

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

async function rows(tx: Tx | typeof db) {
  return tx
    .select({ uri: posts.uri, type: posts.type, status: posts.status, seq: posts.seq, text: sql<string>`${posts.record}->>'text'` })
    .from(posts)
    .where(eq(posts.did, DID))
    .orderBy(posts.uri);
}

async function count(table: typeof posts | typeof errors, tx: Tx | typeof db = db): Promise<number> {
  const r = await tx.select({ n: sql<string>`count(*)` }).from(table).where(eq(table.did, DID));
  return Number(r[0]!.n);
}

let postsBefore = 0;
let errorsBefore = 0;

beforeAll(async () => {
  postsBefore = await count(posts);
  errorsBefore = await count(errors);
  if (postsBefore > 0) throw new Error(`테스트용 did의 posts 행이 이미 있음: ${postsBefore}개`);
});

afterAll(async () => {
  await closeDb();
});

describe("묶음 처리", () => {
  test("추가 size건이 차면 바로 처리, 나머지는 drain에서. 같은 묶음 안의 create → update도 처리 표대로", async () => {
    const input = [
      frame("create", "p1", 900001, "첫 글"),
      frame("create", "p2", 900002),
      frame("update", "p1", 900003, "고친 글"),
      frame("create", "p3", 900004),
      frame("delete", "p2", 900005),
    ];
    const events = await Promise.all(input.map(parse));
    const res = await inRollback(async (tx) => {
      const { onEvent, drain } = createHandlers(tx, undefined, { size: 3, maxWaitMs: 60_000 });
      for (let i = 0; i < 3; i++) await onEvent(events[i]!, input[i]!, new Date());
      const afterFirstBatch = await rows(tx);
      for (let i = 3; i < 5; i++) await onEvent(events[i]!, input[i]!, new Date());
      const beforeDrain = await rows(tx);
      await drain();
      return { afterFirstBatch, beforeDrain, afterDrain: await rows(tx) };
    });

    // 3건째에서 묶음이 차 바로 처리됨: p1은 create 뒤 update까지 반영
    expect(res.afterFirstBatch.map((r) => [r.uri, r.type, r.text])).toEqual([
      [uri("p1"), "update", "고친 글"],
      [uri("p2"), "create", "글"],
    ]);
    // 4·5건째는 아직 모아 둔 상태 (최대 대기 60초)
    expect(res.beforeDrain).toHaveLength(2);
    expect(res.afterDrain.map((r) => [r.uri, r.type, r.status, r.seq])).toEqual([
      [uri("p1"), "update", "existing", 900003],
      [uri("p2"), "delete", "delete", 900005],
      [uri("p3"), "create", "existing", 900004],
    ]);
  });

  test("추가 덜 찬 묶음은 maxWaitMs가 지나면 drain 없이도 처리", async () => {
    const raw = frame("create", "t1", 900101);
    const event = await parse(raw);
    const res = await inRollback(async (tx) => {
      const { onEvent, drain } = createHandlers(tx, undefined, { size: 100, maxWaitMs: 30 });
      await onEvent(event, raw, new Date());
      const right = await rows(tx);
      await new Promise((resolve) => setTimeout(resolve, 200));
      const later = await rows(tx);
      await drain();
      return { right, later };
    });
    expect(res.right).toHaveLength(0);
    expect(res.later.map((r) => r.uri)).toEqual([uri("t1")]);
  });

  test("추가 묶음 안 posts 쓰기 하나가 DB에서 거부되면 그것만 errors에, 나머지는 저장", async () => {
    const input = [frame("create", "s1", 900201), frame("create", "s2", 900202, "bad \ud800 text"), frame("create", "s3", 900203)];
    const events = await Promise.all(input.map(parse));
    const res = await inRollback(async (tx) => {
      const { onEvent, drain } = createHandlers(tx, undefined, { size: 10, maxWaitMs: 60_000 });
      for (let i = 0; i < input.length; i++) await onEvent(events[i]!, input[i]!, new Date());
      await drain();
      const errorRows = await tx.select({ uri: errors.uri, reason: errors.reason }).from(errors).where(eq(errors.did, DID));
      return { posts: await rows(tx), errorRows };
    });
    expect(res.posts.map((r) => r.uri)).toEqual([uri("s1"), uri("s3")]);
    expect(res.errorRows.map((r) => r.uri)).toEqual([uri("s2")]);
  });

  test("추가 묶음 트랜잭션 자체가 실패하면 되돌리고 한 건씩 다시 처리 (이벤트가 사라지지 않음)", async () => {
    const input = [frame("create", "f1", 900301), frame("create", "f2", 900302)];
    const events = await Promise.all(input.map(parse));
    const res = await inRollback(async (tx) => {
      // 첫 묶음 트랜잭션만 실패하는 DB (연결이 잠깐 끊긴 것처럼)
      let failed = false;
      const flaky: Db = {
        insert: tx.insert.bind(tx),
        select: tx.select.bind(tx),
        update: tx.update.bind(tx),
        transaction: (async (fn: Parameters<Tx["transaction"]>[0]) => {
          if (!failed) {
            failed = true;
            throw new Error("가짜 연결 끊김 (test9xb)");
          }
          return tx.transaction(fn);
        }) as Db["transaction"],
      };
      const { onEvent, drain } = createHandlers(flaky, undefined, { size: 10, maxWaitMs: 60_000 });
      for (let i = 0; i < input.length; i++) await onEvent(events[i]!, input[i]!, new Date());
      await drain();
      return { failed, posts: await rows(tx) };
    });
    expect(res.failed).toBe(true);
    expect(res.posts.map((r) => [r.uri, r.type])).toEqual([
      [uri("f1"), "create"],
      [uri("f2"), "create"],
    ]);
  });
});

describe("롤백 확인", () => {
  test("테스트 후 테스트용 did의 posts·errors 행 수가 테스트 전과 같다", async () => {
    expect(await count(posts)).toBe(postsBefore);
    expect(await count(errors)).toBe(errorsBefore);
  });
});
