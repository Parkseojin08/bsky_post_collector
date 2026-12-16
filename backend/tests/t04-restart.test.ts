import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { LiveTransport } from "@bsky/jetstream";
import { TransactionRollbackError, eq, inArray, like, sql } from "drizzle-orm";
import { closeDb, db } from "../src/db/client";
import { errors, posts, type ErrorRow, type Post } from "../src/db/schema";
import { loadStartSeq, runCollector, type CollectorStop } from "../src/collector/index";
import { backoffMs, rejectionStatus } from "../src/collector/reconnect";
import type { Db } from "../src/collector/handle-event";

// 5단계 재시작: T-04 (테스트 기획서) + 5단계 확인 항목
// 완료 기준 T-04: "수집기 종료 후 재실행 -> posts의 가장 큰 seq부터 이어서 수집"
// 그 밖의 기대값: docs/dev-steps/5단계 재시작.md 2장·3장·4장 (posts 비면 seq 없이, 루프 종료·예외는 1초~60초 대기 후 다시 읽어 재연결),
// CLAUDE.md 5단계 판단 4 (400을 포함해 4xx 거절은 모두 멈춤, 400은 "cursor_too_old").
//
// 방법: runCollector({ db: tx, url, signal, transport: (connection) => 가짜, backoff: () => 1 }).
// 가짜 transport의 stream(getUrl)에서 getUrl()을 불러 연결 URL의 cursor 쿼리 값을 기록한다.
// 실제 DB에는 실제 수집 데이터가 있어(최대 seq 약 2.8e10) 테스트 행은 그보다 큰 9e12대 seq를 쓴다
// (SDK는 1e15 이상 cursor를 timestamp로 보므로 그 미만).
// 끝나지 않는 runCollector는 가짜 transport 안에서 signal을 abort해 끝낸다.
//
// 입력은 데이터 형식 분석서의 create 예시를 복사해 아래 필드만 바꿨다.
// 공통: payload.did "did:plc:abc123" -> 테스트용 did (did:plc:test5xa / test5xb, 실제 데이터에 없는 값)
// - t04-create-a1.json: did -> test5xa, rkey -> "test5xapost1", seq -> 9000000000001 (S1)
// - t04-create-a2.json: did -> test5xa, rkey -> "test5xapost2", seq -> 9000000000002 (S2)
// - t04-create-a-old.json: did -> test5xa, rkey -> "test5xapostold", seq -> 9000000000000 (S2보다 작음, 새 URI)
// - t04-create-a3.json: did -> test5xa, rkey -> "test5xapost3", seq -> 9000000000003 (S3, S2보다 큼)
// - t04-create-b1.json: did -> test5xb, rkey -> "test5xbpost1", seq -> 9000000000011
//
// DB는 실제 DB를 쓰고, 모든 쓰기는 트랜잭션 안에서 하고 tx.rollback()으로 되돌린다 (DELETE를 쓰지 않음).

const FIXTURES = join(import.meta.dir, "fixtures");
const URL_ = "wss://jetstream.example";
const MARK = "test5x";
const DID_A = "did:plc:test5xa";
const DID_B = "did:plc:test5xb";
// posts가 커지면(1,000만 행 넘게) did LIKE 앞부분 일치는 인덱스를 못 써 전체를 훑으므로, 테스트 did 목록으로 정확히 센다.
const TEST_DIDS = [DID_A, DID_B];
const S1 = 9000000000001;
const S2 = 9000000000002;
const S_OLD = 9000000000000;
const S3 = 9000000000003;
const S_B1 = 9000000000011;
const postUri = (did: string, rkey: string) => `at://${did}/app.bsky.feed.post/${rkey}`;

function fixture(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf-8");
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** 트랜잭션 안에서 fn을 실행하고 롤백한다. fn의 반환값을 돌려준다. */
// REPEATABLE READ: 실제 수집기가 같은 DB에 계속 쓰고 있어도, 테스트 동안 posts 최대 seq가 바뀌지 않게 한 시점의 데이터만 본다.
// (READ COMMITTED면 미리 읽은 최대 seq와 연결할 때 읽은 값 사이에 다른 수집기의 커밋이 끼어 테스트가 흔들린다)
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

/** 연결 하나에서 할 일. url은 그 연결의 getUrl() 값, abort()는 수집 중지. */
type ConnectionScript = (ctx: { url: string; abort: () => void }) => AsyncGenerator<string, void, unknown>;

/** 연결 하나의 결과: 연결 URL과 cursor 쿼리 값(없으면 null). */
interface Connection {
  url: string;
  cursor: string | null;
}

/**
 * runCollector를 가짜 transport로 실행한다. connection번째 연결은 scripts[connection]을 쓴다.
 * 스크립트가 모자라면(예상보다 많이 재연결) 수집을 멈춰 테스트가 멈추지 않게 한다.
 */
async function runWithScripts(
  dbLike: Db,
  scripts: ConnectionScript[],
  backoff: (attempt: number) => number = () => 1,
  signal?: AbortSignal,
): Promise<{ stop: CollectorStop; connections: Connection[] }> {
  const controller = new AbortController();
  signal?.addEventListener("abort", () => controller.abort(), { once: true });
  const connections: Connection[] = [];
  const abort = () => controller.abort();
  const transport = (connection: number): LiveTransport => ({
    async *stream(getUrl) {
      const url = getUrl();
      connections.push({ url, cursor: new URL(url).searchParams.get("cursor") });
      const script = scripts[connection];
      if (!script) {
        abort();
        return;
      }
      yield* script({ url, abort });
    },
  });
  const stop = await runCollector({ db: dbLike, url: URL_, signal: controller.signal, transport, backoff });
  return { stop, connections };
}

/** 프레임을 보내고 수집을 멈춘다 (프레임 처리가 끝난 뒤 abort). */
function sendThenAbort(frames: string[]): ConnectionScript {
  return async function* ({ abort }) {
    for (const frame of frames) yield frame;
    abort();
  };
}

/** 프레임을 보내고 그냥 끝낸다 (live()가 끝남). */
function sendThenEnd(frames: string[]): ConnectionScript {
  return async function* () {
    for (const frame of frames) yield frame;
  };
}

function throwing(error: Error): ConnectionScript {
  return async function* () {
    throw error;
  };
}

async function readPostsByDid(tx: Tx, did: string): Promise<Post[]> {
  return tx.select().from(posts).where(eq(posts.did, did)).orderBy(posts.uri);
}

async function readErrorsByRaw(tx: Tx, raw: string): Promise<ErrorRow[]> {
  return tx.select().from(errors).where(eq(errors.raw, raw));
}

async function countPosts(tx: Tx | typeof db = db): Promise<number> {
  const rows = await tx.select({ n: sql<string>`count(*)` }).from(posts).where(inArray(posts.did, TEST_DIDS));
  return Number(rows[0]!.n);
}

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
  const max = await loadStartSeq(db);
  if (max !== undefined && max >= S_OLD) throw new Error(`실제 posts 최대 seq(${max})가 테스트 seq 이상`);
});

afterAll(async () => {
  await closeDb();
});

describe("5단계 재시작 (runCollector)", () => {
  test("T-04 수집 중지 후 다시 실행하면 posts의 가장 큰 seq부터 이어서 수집", async () => {
    const a1 = fixture("t04-create-a1.json");
    const a2 = fixture("t04-create-a2.json");
    const old = fixture("t04-create-a-old.json");
    const a3 = fixture("t04-create-a3.json");

    const res = await inRollback(async (tx) => {
      const initialMax = await loadStartSeq(tx);
      // 첫 실행: S1, S2 저장 후 중지
      const first = await runWithScripts(tx, [sendThenAbort([a1, a2])]);
      const afterFirst = await readPostsByDid(tx, DID_A);
      // 재실행: S2 자체, S2보다 작은 seq, S2보다 큰 seq
      const second = await runWithScripts(tx, [sendThenAbort([a2, old, a3])]);
      return {
        initialMax,
        first,
        afterFirst,
        second,
        afterSecond: await readPostsByDid(tx, DID_A),
        errsA2: await readErrorsByRaw(tx, a2),
        errsOld: await readErrorsByRaw(tx, old),
        errsA3: await readErrorsByRaw(tx, a3),
      };
    });

    // 첫 실행
    expect(res.first.stop).toBe("aborted");
    expect(res.first.connections).toHaveLength(1);
    expect(res.first.connections[0]!.cursor).toBe(res.initialMax === undefined ? null : String(res.initialMax));
    expect(res.afterFirst.map((r) => [r.uri, r.seq])).toEqual([
      [postUri(DID_A, "test5xapost1"), S1],
      [postUri(DID_A, "test5xapost2"), S2],
    ]);

    // 재실행: 첫 연결의 cursor는 posts 최대 seq(S2)
    expect(res.second.stop).toBe("aborted");
    expect(res.second.connections).toHaveLength(1);
    expect(res.second.connections[0]!.cursor).toBe(String(S2));

    // S2 이하는 처리되지 않고, S3만 저장
    expect(res.errsA2).toHaveLength(0); // "이미 있는 행에 create" 기록 없음
    expect(res.errsOld).toHaveLength(0);
    expect(res.errsA3).toHaveLength(0);
    expect(res.afterSecond.map((r) => [r.uri, r.seq, r.type, r.status])).toEqual([
      [postUri(DID_A, "test5xapost1"), S1, "create", "existing"],
      [postUri(DID_A, "test5xapost2"), S2, "create", "existing"],
      [postUri(DID_A, "test5xapost3"), S3, "create", "existing"],
    ]);
  });

  test("추가 posts가 비어 있으면 loadStartSeq는 undefined, 연결 URL에 cursor 없음 (가짜 db)", async () => {
    const fakeDb = {
      select: () => ({ from: async () => [{ max: null }] }),
    } as unknown as Db;
    expect(await loadStartSeq(fakeDb)).toBeUndefined();

    const { stop, connections } = await runWithScripts(fakeDb, [sendThenAbort([])]);
    expect(stop).toBe("aborted");
    expect(connections).toHaveLength(1);
    expect(connections[0]!.cursor).toBeNull();
    expect(new URL(connections[0]!.url).searchParams.has("cursor")).toBe(false);
  });

  test("추가 live()가 끝나면 다시 연결하고, 두 번째 연결의 cursor는 그 사이 저장된 posts 최대 seq", async () => {
    const b1 = fixture("t04-create-b1.json");
    const res = await inRollback(async (tx) => {
      const initialMax = await loadStartSeq(tx);
      const run = await runWithScripts(tx, [sendThenEnd([b1]), sendThenAbort([])]);
      return { initialMax, run, rows: await readPostsByDid(tx, DID_B) };
    });
    expect(res.run.stop).toBe("aborted");
    expect(res.run.connections).toHaveLength(2);
    expect(res.run.connections[0]!.cursor).toBe(res.initialMax === undefined ? null : String(res.initialMax));
    expect(res.run.connections[1]!.cursor).toBe(String(S_B1));
    expect(res.rows.map((r) => [r.uri, r.seq])).toEqual([[postUri(DID_B, "test5xbpost1"), S_B1]]);
  });

  test("추가 transport가 일반 예외를 던지면 다시 연결한다", async () => {
    const res = await inRollback(async (tx) =>
      runWithScripts(tx, [throwing(new Error("network down (test5x)")), sendThenAbort([])]),
    );
    expect(res.stop).toBe("aborted");
    expect(res.connections).toHaveLength(2);
  });

  test("추가 연결이 400으로 거절되면 다시 연결하지 않고 cursor_too_old를 돌려준다", async () => {
    const res = await inRollback(async (tx) =>
      runWithScripts(tx, [
        throwing(new Error("x", { cause: new Error("Unexpected server response: 400") })),
        sendThenAbort([]), // 재연결하면 여기로 온다 (멈추지 않게)
      ]),
    );
    expect(res.stop).toBe("cursor_too_old");
    expect(res.connections).toHaveLength(1);
  });

  // 5단계 판단 4 변경(CLAUDE.md): 400을 포함해 4xx 거절은 모두 다시 연결하지 않고 멈춘다.
  // 반환값 이름은 호출한 쪽이 알려 준 예정 값("rejected", 400 말고 다른 4xx)을 쓴다.
  test("추가 연결이 426으로 거절되면 다시 연결하지 않고 멈춘다 (rejected)", async () => {
    const res = await inRollback(async (tx) =>
      runWithScripts(tx, [
        throwing(new Error("x", { cause: new Error("Unexpected server response: 426") })),
        sendThenAbort([]), // 재연결하면 여기로 온다 (멈추지 않게)
      ]),
    );
    expect(res.connections).toHaveLength(1);
    expect(res.stop as string).toBe("rejected");
  });

  // 실제 ws-client(0.2) 오류 모양: name UnexpectedResponseError, status 속성, 새 메시지 형식 (reviewer #5)
  test("추가 실제 오류 모양(UnexpectedResponseError, status 400)도 400 거절로 읽는다", async () => {
    const error = Object.assign(new Error("Unexpected server response to the WebSocket upgrade: 400 Bad Request"), {
      name: "UnexpectedResponseError",
      status: 400,
    });
    const res = await inRollback(async (tx) => runWithScripts(tx, [throwing(error), sendThenAbort([])]));
    expect(res.stop).toBe("cursor_too_old");
    expect(res.connections).toHaveLength(1);
    expect(rejectionStatus(error)).toBe(400);
  });

  // 5단계 판단 4: seq 없이 연결했는데 400이면 보존 범위 문제가 아니므로 rejected (reviewer #2)
  test("추가 seq 없이 연결했는데 400으로 거절되면 cursor_too_old가 아니라 rejected", async () => {
    const fakeDb = { select: () => ({ from: async () => [{ max: null }] }) } as unknown as Db;
    const error = Object.assign(new Error("Unexpected server response to the WebSocket upgrade: 400 Bad Request"), {
      name: "UnexpectedResponseError",
      status: 400,
    });
    const res = await runWithScripts(fakeDb, [throwing(error), sendThenAbort([])]);
    expect(res.stop).toBe("rejected");
    expect(res.connections).toHaveLength(1);
    expect(res.connections[0]!.cursor).toBeNull();
  });

  test("추가 close 이유 문자열에 거절 문구가 섞여 있어도 4xx로 읽지 않는다 (reviewer #3)", () => {
    expect(rejectionStatus(new Error("WebSocket closed (1002): Unexpected server response: 400"))).toBeUndefined();
    expect(rejectionStatus(new Error("x", { cause: new Error("Unexpected server response: 426") }))).toBe(426);
  });

  // 대기 시간: 이벤트를 못 받은 연결이 실패할 때마다 늘고, 이벤트를 받은 연결 뒤에는 1초(attempt 0)부터 다시 (reviewer #6)
  test("추가 backoff는 실패마다 늘고, 이벤트를 받은 연결 뒤에는 처음부터 다시", async () => {
    const attempts: number[] = [];
    const frame = fixture("t04-create-a1.json");
    const res = await inRollback(async (tx) =>
      runWithScripts(
        tx,
        [
          throwing(new Error("down 1 (test5x)")),
          throwing(new Error("down 2 (test5x)")),
          sendThenEnd([frame]),
          throwing(new Error("down 3 (test5x)")),
          sendThenAbort([]),
        ],
        (attempt) => {
          attempts.push(attempt);
          return 1;
        },
      ),
    );
    expect(res.stop).toBe("aborted");
    expect(res.connections).toHaveLength(5);
    expect(attempts).toEqual([0, 1, 0, 1]);
  });

  // reviewer #7 (a): 긴 대기 중에 중지하면 바로 끝난다
  test("추가 60초 대기 중에 중지하면 바로 끝난다", async () => {
    const outer = new AbortController();
    const started = Date.now();
    setTimeout(() => outer.abort(), 100);
    const res = await inRollback(async (tx) =>
      runWithScripts(tx, [throwing(new Error("down (test5x)"))], () => 60_000, outer.signal),
    );
    expect(res.stop).toBe("aborted");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  // reviewer #7 (b): 시작 seq를 읽지 못하면(DB 끊김) 멈추지 않고 대기 시간을 늘리며 다시 시도한다
  test("추가 시작 seq 조회가 실패하면 대기 시간을 늘리며 다시 시도한다", async () => {
    let selects = 0;
    const fakeDb = {
      select: () => ({
        from: async () => {
          selects += 1;
          if (selects <= 2) throw new Error("db down (test5x)");
          return [{ max: null }];
        },
      }),
    } as unknown as Db;
    const attempts: number[] = [];
    const res = await runWithScripts(fakeDb, [sendThenAbort([]), sendThenAbort([]), sendThenAbort([])], (attempt) => {
      attempts.push(attempt);
      return 1;
    });
    expect(res.stop).toBe("aborted");
    expect(selects).toBe(3);
    expect(attempts).toEqual([0, 1]);
    expect(res.connections).toHaveLength(1); // 조회가 성공한 세 번째에만 실제로 연결
    expect(res.connections[0]!.cursor).toBeNull();
  });

  test("추가 backoffMs: 0->1000, 1->2000, 2->4000, 6 이상->60000", () => {
    expect(backoffMs(0)).toBe(1000);
    expect(backoffMs(1)).toBe(2000);
    expect(backoffMs(2)).toBe(4000);
    expect(backoffMs(6)).toBe(60000);
    expect(backoffMs(7)).toBe(60000);
    expect(backoffMs(20)).toBe(60000);
  });
});

describe("롤백 확인", () => {
  test("테스트 후 테스트 did의 posts 행 수와 raw에 표식이 있는 errors 행 수가 테스트 전과 같다", async () => {
    expect(await countPosts()).toBe(postsBefore);
    expect(await countErrors()).toBe(errorsBefore);
  });
});
