import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { LiveTransport } from "@bsky/jetstream";
import { TransactionRollbackError, eq, sql } from "drizzle-orm";
import { closeDb, db } from "../src/db/client";
import { posts } from "../src/db/schema";
import { runCollector } from "../src/collector/index";
import type { CatchUpOptions } from "../src/collector/catch-up";

// 뒤처지면 앞선 위치로 건너뛰기 (CLAUDE.md 건너뛰기 결정, A안): 테스트 기획서 T-01~T-16 밖의 추가 테스트.
// 기대값 근거: src/collector/index.ts runCollector의 catchUp
// - 실시간 연결 중 intervalMs마다 posts 최대 seq를 읽어, 내가 넘겨받은 seq보다 maxGap 넘게 앞서면
//   지금 연결을 끊고 기다리지 않고 posts 최대 seq부터 다시 연결한다
// - maxGap 이하면 건너뛰지 않는다. catchUp이 없으면 하지 않는다
//
// 방법: t04-restart.test.ts와 같다. runCollector({ db: tx, transport: 가짜 }), 가짜 transport의 getUrl()에서 cursor를 기록.
// "앞선 수집기"는 연결 도중 같은 트랜잭션에 seq가 큰 posts 행을 넣어 흉내 낸다.
// 실제 DB의 최대 seq(약 2.8e10)보다 큰 9e12대 seq를 쓴다 (SDK는 1e15 이상 cursor를 시각으로 보므로 그 미만).
// 입력 프레임은 데이터 형식 분석서의 create 예시 모양을 코드에서 만들고 did만 테스트용 "did:plc:test9xc"로 바꾼다.
// 모든 쓰기는 트랜잭션 안에서 하고 롤백한다 (DELETE를 쓰지 않음).

const DID = "did:plc:test9xc";
const MINE = 9000002000001; // 이 수집기가 처리한 seq
const uri = (rkey: string) => `at://${DID}/app.bsky.feed.post/${rkey}`;

function frame(rkey: string, seq: number): string {
  return JSON.stringify({
    $type: "message",
    payload: {
      $type: "network.bsky.jetstream.subscribeEvents#commit",
      did: DID,
      seq,
      time: "2026-12-07T07:00:00.123456Z",
      operation: "create",
      collection: "app.bsky.feed.post",
      rkey,
      rev: "3mqvnw25ous2z",
      cid: "bafyrei...",
      record: { $type: "app.bsky.feed.post", text: "글", langs: ["ko"], createdAt: "2026-12-07T07:00:00.000Z" },
    },
  });
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

// REPEATABLE READ: 실제 수집기가 같은 DB에 쓰고 있어도 테스트 동안 posts 최대 seq가 테스트 행으로만 바뀌게 한다.
async function inRollback<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  let result: { value: T } | undefined;
  try {
    await db.transaction(
      async (tx) => {
        result = { value: await fn(tx) };
        tx.rollback();
      },
      { isolationLevel: "repeatable read" },
    );
  } catch (error) {
    if (!(error instanceof TransactionRollbackError)) throw error;
  }
  if (!result) throw new Error("트랜잭션 결과 없음");
  return result.value;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 첫 연결: 프레임 하나(seq MINE)를 보내고, "앞선 수집기"가 seq MINE+lead인 행을 썼다고 치고(같은 tx에 넣음) 잠시 기다린다.
 * 둘째 연결이 열리면(건너뛰기) 그 cursor를 기록하고 수집을 멈춘다. 기다리는 동안 안 열리면 첫 연결이 끝나 테스트를 멈춘다.
 */
async function scenario(tx: Tx, lead: number, catchUp: CatchUpOptions | undefined) {
  const controller = new AbortController();
  const cursors: (string | null)[] = [];
  const transport = (connection: number): LiveTransport => ({
    async *stream(getUrl, signal) {
      cursors.push(new URL(getUrl()).searchParams.get("cursor"));
      if (connection === 0) {
        yield frame("c1", MINE);
        await sleep(300); // 묶음 처리 없이(기본) 바로 저장됨
        await tx.insert(posts).values({
          uri: uri("leader"),
          did: DID,
          record: { $type: "app.bsky.feed.post", text: "앞선 수집기", createdAt: "2026-12-07T07:00:00.000Z" },
          createdAt: new Date("2026-12-07T07:00:00.000Z"),
          seq: MINE + lead,
          type: "create",
          status: "existing",
        });
        // 건너뛰기라면 이 사이에 연결이 끊긴다(SDK가 넘긴 signal, 실제 WebSocket은 이때 닫힌다). 아니면 기다리다 수집을 멈춘다.
        for (let i = 0; i < 20 && !signal.aborted; i++) await sleep(50);
        if (!signal.aborted) controller.abort();
        return;
      }
      controller.abort();
    },
  });
  const stop = await runCollector({
    db: tx,
    url: "wss://jetstream.example",
    signal: controller.signal,
    transport,
    backoff: () => 1,
    catchUp,
  });
  return { stop, cursors };
}

/**
 * 아카이브 받기 중 건너뛰기: 첫 아카이브는 MINE에서 시작해 "앞선 수집기"가 MINE+lead인 행을 쓴 뒤 중지될 때까지 기다린다.
 * 두 번째 아카이브(건너뛰기 뒤)가 열리면 시작 seq를 기록하고 수집을 멈춘다. 실시간 연결은 열리면 안 된다.
 */
async function replayScenario(tx: Tx, lead: number, catchUp: CatchUpOptions) {
  const controller = new AbortController();
  const archiveFrom: number[] = [];
  const stop = await runCollector({
    db: tx,
    url: "wss://jetstream.example",
    signal: controller.signal,
    transport: () => {
      throw new Error("아카이브 단계에서 실시간 연결을 열면 안 된다");
    },
    replayAfterSeq: MINE,
    catchUp,
    archive: async ({ afterSeq, signal }) => {
      archiveFrom.push(afterSeq);
      if (archiveFrom.length === 1) {
        await sleep(300);
        await tx.insert(posts).values({
          uri: uri("leader-replay"),
          did: DID,
          record: { $type: "app.bsky.feed.post", text: "앞선 수집기", createdAt: "2026-12-07T07:00:00.000Z" },
          createdAt: new Date("2026-12-07T07:00:00.000Z"),
          seq: MINE + lead,
          type: "create",
          status: "existing",
        });
        for (let i = 0; i < 20 && !signal?.aborted; i++) await sleep(50);
        return afterSeq;
      }
      controller.abort();
      return afterSeq;
    },
  });
  return { stop, archiveFrom };
}

async function countPosts(tx: Tx | typeof db = db): Promise<number> {
  const rows = await tx.select({ n: sql<string>`count(*)` }).from(posts).where(eq(posts.did, DID));
  return Number(rows[0]!.n);
}

let postsBefore = 0;
beforeAll(async () => {
  postsBefore = await countPosts();
  if (postsBefore > 0) throw new Error(`테스트용 did의 posts 행이 이미 있음: ${postsBefore}개`);
});
afterAll(async () => {
  await closeDb();
});

describe("뒤처지면 앞선 위치로 건너뛰기", () => {
  test("추가 앞선 위치가 maxGap 넘게 앞서면 지금 연결을 끊고 그 seq부터 바로 다시 연결", async () => {
    const res = await inRollback((tx) => scenario(tx, 600_000, { maxGap: 500_000, intervalMs: 100 }));
    expect(res.stop).toBe("aborted");
    expect(res.cursors).toHaveLength(2);
    expect(res.cursors[1]).toBe(String(MINE + 600_000));
  });

  test("추가 maxGap 이하로 앞서면 건너뛰지 않음", async () => {
    const res = await inRollback((tx) => scenario(tx, 400_000, { maxGap: 500_000, intervalMs: 100 }));
    expect(res.stop).toBe("aborted");
    expect(res.cursors).toHaveLength(1);
  });

  test("추가 catchUp이 없으면 건너뛰지 않음 (이전 방식)", async () => {
    const res = await inRollback((tx) => scenario(tx, 600_000, undefined));
    expect(res.stop).toBe("aborted");
    expect(res.cursors).toHaveLength(1);
  });
});

describe("아카이브 받는 중에도 건너뛰기", () => {
  test("아카이브 받는 중 앞선 위치가 maxGap 넘게 앞서면 아카이브를 끊고 그 seq부터 다시 받는다", async () => {
    const res = await inRollback((tx) => replayScenario(tx, 600_000, { maxGap: 500_000, intervalMs: 100 }));
    expect(res.stop).toBe("aborted");
    expect(res.archiveFrom).toEqual([MINE, MINE + 600_000]);
  });
});

describe("롤백 확인", () => {
  test("테스트 후 테스트용 did의 posts 행 수가 테스트 전과 같다", async () => {
    expect(await countPosts()).toBe(postsBefore);
  });
});
