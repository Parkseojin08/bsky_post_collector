import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { LiveTransport, RawEvent } from "@bsky/jetstream";
import { encode } from "@atproto/lex";
import { TransactionRollbackError, eq, inArray, like, sql } from "drizzle-orm";
import { closeDb, db } from "../src/db/client";
import { errors, posts, type ErrorRow, type Post } from "../src/db/schema";
import { loadStartSeq, runCollector, type CollectorStop } from "../src/collector/index";
import { createHandlers } from "../src/collector/batch";
import { StatusTracker, type CollectorStatus } from "../src/collector/status";
import { fromArchive, runArchive, type ArchiveOptions } from "../src/collector/replay";
import type { Db } from "../src/collector/handle-event";

// 7단계 Replay와 복구: 아카이브 경로 단위 테스트 (T-13의 실제 확인은 사용자가 따로 한다).
// 기대값 근거: docs/dev-steps/7단계 Replay와 복구.md 3장·4장, CLAUDE.md 7단계 판단 1·3·4,
// docs/이벤트 처리 명세서.md 3장(처리 표)·4장(reason).
//
// 방법
// - 아카이브는 네트워크를 쓰지 않는다. runArchive({ source })와 runCollector({ archive })로 가짜 아카이브를 넣는다.
// - 아카이브 이벤트는 SDK RawEvent 모양({did, seq, time, kind, commit:{operation, collection, rkey, rev, cid, record}}).
//   record는 fixture의 record를 @atproto/lex encode(DAG-CBOR)로 인코딩한 바이트.
// - 실시간 연결은 t04-restart.test.ts처럼 가짜 transport를 쓰고, 연결 URL의 cursor 쿼리 값을 기록한다.
// - DB 쓰기는 모두 REPEATABLE READ 트랜잭션 안에서 하고 tx.rollback()으로 되돌린다 (DELETE를 쓰지 않음).
// - seq는 실제 최대 seq(약 2.8e10)보다 크고 1e15 미만인 9e12대.
//
// 입력은 데이터 형식 분석서의 예시(create / delete / account)를 복사해 아래 필드만 바꿨다.
// 공통: did "did:plc:abc123" -> 테스트용 did (did:plc:test7xa / test7xb, 실제 데이터에 없는 값)
// - t13-create-a1.json: did -> test7xa, rkey -> "test7xapost1", seq -> 9000000700001
// - t13-create-a2.json: did -> test7xa, rkey -> "test7xapost2", seq -> 9000000700002
// - t13-update-a1.json: (create 예시) did -> test7xa, rkey -> "test7xapost1", seq -> 9000000700003, operation -> "update",
//   time -> "2026-12-07T07:05:00.123456Z", record.text -> "수정한 글"
// - t13-delete-a2.json: (delete 예시) did -> test7xa, rkey -> "test7xapost2", seq -> 9000000700004
// - t13-update-missing-row.json: (create 예시) did -> test7xa, rkey -> "test7xamissing", seq -> 9000000700005,
//   operation -> "update", time -> "2026-12-07T07:05:00.123456Z", record.text -> "수정한 글"
// - t13-update-bad-time.json: t13-update-missing-row.json에서 seq -> 9000000700006, time -> "not-a-time"
//   (errors 범위 B안: 행 없음 update는 넘기고 errors에 남기지 않으므로, errors에 기록되는 time 형식 오류로 raw를 확인한다)
// - t13-create-b1-bad-cbor.json: did -> test7xb, rkey -> "test7xbpost1", seq -> 9000000700011
//   (테스트에서 record 바이트를 깨진 CBOR [0xff, 0x01, 0x02]로 바꾼다)
// - t13-create-b2.json: did -> test7xb, rkey -> "test7xbpost2", seq -> 9000000700012
// - t13-account-deleted-a.json: (account 예시) did·account.did -> test7xa, seq -> 9000000700020
//   (rev 값은 create 예시 "3mqvnw25ous2z", delete 예시 "3mqvnx9abcd2z" 그대로)

const FIXTURES = join(import.meta.dir, "fixtures");
const URL_ = "wss://jetstream.example";
const MARK = "test7x";
const DID_A = "did:plc:test7xa";
const DID_B = "did:plc:test7xb";
// posts가 커지면(1,000만 행 넘게) did LIKE 앞부분 일치는 인덱스를 못 써 전체를 훑으므로, 테스트 did 목록으로 정확히 센다.
const TEST_DIDS = [DID_A, DID_B];
const S_A1 = 9000000700001;
const S_A2 = 9000000700002;
const S_UPD = 9000000700003;
const S_DEL = 9000000700004;
const S_MISSING = 9000000700005;
const S_BAD_TIME = 9000000700006;
const S_B1 = 9000000700011;
const S_B2 = 9000000700012;
const BAD_CBOR = new Uint8Array([0xff, 0x01, 0x02]);
const postUri = (did: string, rkey: string) => `at://${did}/app.bsky.feed.post/${rkey}`;

type Frame = { $type: string; payload: Record<string, any> };

function fixture(name: string): Frame {
  return JSON.parse(readFileSync(join(FIXTURES, name), "utf-8")) as Frame;
}

/** 실시간 프레임 fixture를 아카이브 RawEvent 모양으로 바꾼다 (record는 DAG-CBOR 바이트). */
function toArchiveEvent(frame: Frame, recordBytes?: Uint8Array): RawEvent {
  const p = frame.payload;
  const kind = String(p.$type).split("#")[1];
  const base = { did: p.did, seq: p.seq, time: p.time };
  if (kind === "account") return { ...base, kind: "account", account: p.account } as RawEvent;
  const commit: Record<string, unknown> = {
    operation: p.operation,
    collection: p.collection,
    rkey: p.rkey,
    rev: p.rev,
  };
  if (p.operation !== "delete") {
    commit.cid = p.cid;
    commit.record = recordBytes ?? encode(p.record);
  }
  return { ...base, kind: "commit", commit } as unknown as RawEvent;
}

function sourceOf(events: RawEvent[]): NonNullable<ArchiveOptions["source"]> {
  return async function* () {
    for (const e of events) yield e;
  };
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** 트랜잭션 안에서 fn을 실행하고 롤백한다 (t04와 같은 방식, REPEATABLE READ). */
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

type ConnectionScript = (ctx: { url: string; abort: () => void }) => AsyncGenerator<string, void, unknown>;

interface Connection {
  url: string;
  cursor: string | null;
}

/** runCollector를 가짜 transport와 가짜 archive로 실행한다 (t04 runWithScripts에 apiKey·replayAfterSeq·archive·status 추가). */
async function runWithScripts(
  dbLike: Db,
  scripts: ConnectionScript[],
  opts: {
    apiKey?: string;
    replayAfterSeq?: number;
    archive?: (options: ArchiveOptions) => Promise<number>;
    status?: StatusTracker;
    backoff?: (attempt: number) => number;
    /** 같은 지점 실패를 이만큼(ms) 이어 가면 멈춤. 테스트 기본 2초 (실제는 10분) */
    archiveGiveUpMs?: number;
  } = {},
): Promise<{ stop: CollectorStop; connections: Connection[] }> {
  const controller = new AbortController();
  const connections: Connection[] = [];
  const abort = () => controller.abort();
  // runCollector의 connection 번호는 아카이브 회차도 세므로(루프 반복 번호), 스크립트는 실제 실시간 연결 순서로 고른다.
  const transport = (): LiveTransport => ({
    async *stream(getUrl) {
      const url = getUrl();
      connections.push({ url, cursor: new URL(url).searchParams.get("cursor") });
      const script = scripts[connections.length - 1];
      if (!script) {
        abort();
        return;
      }
      yield* script({ url, abort });
    },
  });
  const stop = await runCollector({
    db: dbLike,
    url: URL_,
    signal: controller.signal,
    transport,
    backoff: opts.backoff ?? (() => 1),
    apiKey: opts.apiKey,
    replayAfterSeq: opts.replayAfterSeq,
    archive: opts.archive,
    status: opts.status,
    archiveGiveUpMs: opts.archiveGiveUpMs ?? 2000,
  });
  return { stop, connections };
}

function sendThenAbort(frames: string[]): ConnectionScript {
  return async function* ({ abort }) {
    for (const frame of frames) yield frame;
    abort();
  };
}

function throwing(error: Error): ConnectionScript {
  return async function* () {
    throw error;
  };
}

/** 실제 ws-client(0.2) 거절 오류 모양 (t04와 같음). */
function rejected400(): Error {
  return Object.assign(new Error("Unexpected server response to the WebSocket upgrade: 400 Bad Request"), {
    name: "UnexpectedResponseError",
    status: 400,
  });
}

/** posts가 비어 있는 가짜 db (아카이브가 DB를 쓰지 않는 경우에만). */
const emptyDb = { select: () => ({ from: async () => [{ max: null }] }) } as unknown as Db;

/** 가짜 archive: 호출 인자를 기록하고, 주어진 이벤트를 runArchive(source)로 처리한다. */
function fakeArchive(eventsPerCall: RawEvent[][], calls: number[]) {
  return async (options: ArchiveOptions): Promise<number> => {
    calls.push(options.afterSeq);
    const events = eventsPerCall[calls.length - 1] ?? [];
    return runArchive({ ...options, source: sourceOf(events) });
  };
}

async function readPostsByDid(tx: Tx, did: string): Promise<Post[]> {
  return tx.select().from(posts).where(eq(posts.did, did)).orderBy(posts.uri);
}

async function readErrorsBySeq(tx: Tx, seq: number): Promise<ErrorRow[]> {
  return tx.select().from(errors).where(eq(errors.seq, seq));
}

/** raw가 ""인 오류 중 reason에 그 seq가 들어 있는 행 (아카이브 CBOR 해석 실패). */
async function readMalformedBySeq(tx: Tx | typeof db, seq: number): Promise<ErrorRow[]> {
  return tx
    .select()
    .from(errors)
    .where(sql`${errors.raw} = '' and array_to_string(${errors.reason}, ' ') like ${`%seq ${seq}%`}`);
}

async function countPosts(): Promise<number> {
  const rows = await db.select({ n: sql<string>`count(*)` }).from(posts).where(inArray(posts.did, TEST_DIDS));
  return Number(rows[0]!.n);
}

async function countErrors(): Promise<number> {
  const rows = await db.select({ n: sql<string>`count(*)` }).from(errors).where(like(errors.raw, `%${MARK}%`));
  return Number(rows[0]!.n) + (await readMalformedBySeq(db, S_B1)).length;
}

let postsBefore = 0;
let errorsBefore = 0;

beforeAll(async () => {
  postsBefore = await countPosts();
  errorsBefore = await countErrors();
  if (postsBefore > 0) throw new Error(`테스트용 did의 posts 행이 이미 있음: ${postsBefore}개`);
  const max = await loadStartSeq(db);
  if (max !== undefined && max >= S_A1) throw new Error(`실제 posts 최대 seq(${max})가 테스트 seq 이상`);
});

afterAll(async () => {
  await closeDb();
});

describe("7단계 Replay (fromArchive, runArchive)", () => {
  test("T-13 (1) fromArchive: CBOR record를 JSON으로 바꾸고, raw를 실시간 프레임 모양으로 다시 만든다", () => {
    const create = fixture("t13-create-a1.json");
    const del = fixture("t13-delete-a2.json");
    const account = fixture("t13-account-deleted-a.json");

    const c = fromArchive(toArchiveEvent(create));
    expect(c.event.kind).toBe("commit");
    const commit = (c.event as Extract<RawEvent, { kind: "commit" }>).commit as Record<string, any>;
    expect(commit.record).toEqual(create.payload.record);
    expect(commit.record.text).toBe("안녕하세요");
    expect(commit.record.createdAt).toBe("2026-12-07T07:00:00.000Z");
    expect(JSON.parse(c.raw)).toEqual(create);
    expect(Object.keys(JSON.parse(c.raw).payload)).toEqual([
      "$type", "did", "seq", "time", "operation", "collection", "rkey", "rev", "cid", "record",
    ]);

    const d = fromArchive(toArchiveEvent(del));
    expect(JSON.parse(d.raw)).toEqual(del);
    expect(JSON.parse(d.raw).payload).not.toHaveProperty("record");
    expect(JSON.parse(d.raw).payload).not.toHaveProperty("cid");

    const a = fromArchive(toArchiveEvent(account));
    expect(JSON.parse(a.raw)).toEqual(account);
    expect(JSON.parse(a.raw).payload.account).toEqual(account.payload.account);
  });

  test("T-13 (2) runArchive: create 2개·update·delete를 posts에 반영하고 마지막 seq를 돌려준다. 행 없음 update는 넘김(errors 기록 없음), time 형식 오류 이벤트의 errors.raw는 다시 만든 JSON", async () => {
    const missing = fixture("t13-update-missing-row.json");
    const badTime = fixture("t13-update-bad-time.json");
    const events = [
      toArchiveEvent(fixture("t13-create-a1.json")),
      toArchiveEvent(fixture("t13-create-a2.json")),
      toArchiveEvent(fixture("t13-update-a1.json")),
      toArchiveEvent(fixture("t13-delete-a2.json")),
      toArchiveEvent(missing),
      toArchiveEvent(badTime),
    ];
    const res = await inRollback(async (tx) => {
      const { drain, onEvent } = createHandlers(tx);
      const lastSeq = await runArchive({
        url: URL_,
        apiKey: "test-key",
        afterSeq: S_A1 - 1,
        source: sourceOf(events),
        onEvent,
      });
      await drain();
      return {
        lastSeq,
        rows: await readPostsByDid(tx, DID_A),
        missingErrs: await readErrorsBySeq(tx, S_MISSING),
        errs: await readErrorsBySeq(tx, S_BAD_TIME),
      };
    });

    expect(res.lastSeq).toBe(S_BAD_TIME);
    expect(res.rows.map((r) => [r.uri, r.seq, r.type, r.status])).toEqual([
      [postUri(DID_A, "test7xapost1"), S_UPD, "update", "existing"],
      [postUri(DID_A, "test7xapost2"), S_DEL, "delete", "delete"],
    ]);
    expect(res.rows[0]!.record).toEqual(fixture("t13-update-a1.json").payload.record);
    expect(res.rows).toHaveLength(2); // 행 없음 update와 time 형식 오류 update는 행을 만들지 않는다
    expect(res.missingErrs).toHaveLength(0);
    expect(res.errs).toHaveLength(1);
    expect(res.errs[0]!.reason).toEqual(["time 형식 오류"]);
    expect(res.errs[0]!.type).toBe("update");
    expect(JSON.parse(res.errs[0]!.raw)).toEqual(badTime);
  });

  // 7단계(Claude가 정함·사용자 위임): 해석하지 못한 CBOR record는 null로 바꿔 원래 처리 경로로 보낸다.
  // 형식 검사에서 "record 없음"으로 기록되고 did·seq·uri·type이 채워지며, raw는 record가 null인 다시 만든 프레임이다.
  test("T-13 (3) runArchive: record가 깨진 CBOR이면 errors에 [record 없음]으로 did·seq·uri·type을 채워 기록하고 다음 이벤트는 정상 처리", async () => {
    const res = await inRollback(async (tx) => {
      const { drain, onEvent } = createHandlers(tx);
      const lastSeq = await runArchive({
        url: URL_,
        apiKey: "test-key",
        afterSeq: S_B1 - 1,
        source: sourceOf([
          toArchiveEvent(fixture("t13-create-b1-bad-cbor.json"), BAD_CBOR),
          toArchiveEvent(fixture("t13-create-b2.json")),
        ]),
        onEvent,
      });
      await drain();
      return { lastSeq, rows: await readPostsByDid(tx, DID_B), errs: await readErrorsBySeq(tx, S_B1) };
    });

    expect(res.errs).toHaveLength(1);
    expect(res.errs[0]!.reason).toEqual(["record 없음"]);
    expect(res.errs[0]!.uri).toBe(postUri(DID_B, "test7xbpost1"));
    expect(res.errs[0]!.did).toBe(DID_B);
    expect(res.errs[0]!.seq).toBe(S_B1);
    expect(res.errs[0]!.type).toBe("create");
    expect(JSON.parse(res.errs[0]!.raw).payload.record).toBeNull();
    expect(res.lastSeq).toBe(S_B2);
    expect(res.rows.map((r) => [r.uri, r.seq, r.type, r.status])).toEqual([
      [postUri(DID_B, "test7xbpost2"), S_B2, "create", "existing"],
    ]);
  });
});

describe("7단계 Replay (runCollector)", () => {
  test("T-13 (4) replayAfterSeq: archive를 afterSeq=N으로 부르고, 실시간 cursor는 archive의 마지막 seq", async () => {
    const calls: number[] = [];
    const N = S_A1 - 1;
    const res = await inRollback(async (tx) => {
      const run = await runWithScripts(tx, [sendThenAbort([])], {
        apiKey: "test-key",
        replayAfterSeq: N,
        archive: fakeArchive(
          [[toArchiveEvent(fixture("t13-create-a1.json")), toArchiveEvent(fixture("t13-create-a2.json"))]],
          calls,
        ),
      });
      return { run, rows: await readPostsByDid(tx, DID_A) };
    });
    expect(calls).toEqual([N]);
    expect(res.run.stop).toBe("aborted");
    expect(res.run.connections).toHaveLength(1);
    expect(res.run.connections[0]!.cursor).toBe(String(S_A2));
    expect(res.rows.map((r) => r.seq)).toEqual([S_A1, S_A2]);
  });

  test("T-13 (5a) 실시간 400 + apiKey: 그 startSeq로 archive 후 다시 실시간 연결 (cursor = archive 마지막 seq)", async () => {
    const calls: number[] = [];
    const res = await inRollback(async (tx) => {
      // posts 최대 seq를 S_A1으로 만든다 (실시간 첫 연결의 startSeq)
      await createHandlers(tx).onEvent(fromArchive(toArchiveEvent(fixture("t13-create-a1.json"))).event, "", new Date());
      return runWithScripts(tx, [throwing(rejected400()), sendThenAbort([])], {
        apiKey: "test-key",
        archive: fakeArchive([[toArchiveEvent(fixture("t13-create-a2.json"))]], calls),
      });
    });
    expect(res.connections).toHaveLength(2);
    expect(res.connections[0]!.cursor).toBe(String(S_A1));
    expect(calls).toEqual([S_A1]);
    expect(res.connections[1]!.cursor).toBe(String(S_A2));
    expect(res.stop).toBe("aborted");
  });

  // 7단계(Claude가 정함·사용자 위임): 아카이브 직후 또 400이면, 그 아카이브가 앞으로 나아갔을 때는 그 지점부터 다시 받고
  // (큰 Replay 중 36시간이 지난 경우), 나아가지 못했을 때만 cursor_too_old로 멈춘다 (반복 방지).
  test("T-13 (5b) archive 직후 또 400: archive가 나아갔으면 그 지점부터 다시 받고, 나아가지 못하면 cursor_too_old로 멈춘다", async () => {
    const calls: number[] = [];
    const res = await inRollback(async (tx) => {
      await createHandlers(tx).onEvent(fromArchive(toArchiveEvent(fixture("t13-create-a1.json"))).event, "", new Date());
      return runWithScripts(tx, [throwing(rejected400()), throwing(rejected400()), throwing(rejected400()), sendThenAbort([])], {
        apiKey: "test-key",
        // 1번째 아카이브는 a2까지 나아감, 2번째는 받을 것이 없어 나아가지 못함
        archive: fakeArchive([[toArchiveEvent(fixture("t13-create-a2.json"))], []], calls),
      });
    });
    expect(calls).toEqual([S_A1, S_A2]);
    expect(res.connections).toHaveLength(3);
    expect(res.connections[1]!.cursor).toBe(String(S_A2));
    expect(res.connections[2]!.cursor).toBe(String(S_A2));
    expect(res.stop).toBe("cursor_too_old");
  });

  test("T-13 (5c) 아카이브가 4xx로 거절(키 오류 401)하면 다시 시도하지 않고 rejected로 멈춘다", async () => {
    const calls: number[] = [];
    const res = await inRollback(async (tx) =>
      runWithScripts(tx, [sendThenAbort([])], {
        apiKey: "bad-key",
        replayAfterSeq: S_A1 - 1,
        archive: async (options: ArchiveOptions) => {
          calls.push(options.afterSeq);
          throw Object.assign(new Error("Upstream server responded with a 401 error"), { name: "XrpcAuthenticationError", status: 401 });
        },
      }),
    );
    expect(calls).toEqual([S_A1 - 1]);
    expect(res.connections).toHaveLength(0);
    expect(res.stop).toBe("rejected");
  });

  // 2026-12-17 규칙 변경: 같은 지점에서 '5번 연속 실패'가 아니라 '정한 시간(실제 10분) 넘게 실패를 이어 가면' 멈춘다.
  test("T-13 (5d) 아카이브가 나아가지 못한 채 같은 지점에서 정한 시간 넘게 실패를 이어 가면 error로 멈춘다", async () => {
    const calls: number[] = [];
    const fakeDb = { select: () => ({ from: async () => [{ max: null }] }) } as unknown as Db;
    const started = Date.now();
    const res = await runWithScripts(fakeDb, [sendThenAbort([])], {
      apiKey: "test-key",
      replayAfterSeq: 123,
      backoff: () => 20,
      archiveGiveUpMs: 150,
      archive: async (options: ArchiveOptions) => {
        calls.push(options.afterSeq);
        throw new Error("archive down (test7x)");
      },
    });
    expect(res.stop).toBe("error");
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls.every((s) => s === 123)).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
  });

  test("T-13 (5e) 정한 시간 안이면 5번 넘게 실패해도 멈추지 않고 다시 시도해 이어 받는다", async () => {
    const calls: number[] = [];
    const fakeDb = { select: () => ({ from: async () => [{ max: null }] }) } as unknown as Db;
    const res = await runWithScripts(fakeDb, [sendThenAbort([])], {
      apiKey: "test-key",
      replayAfterSeq: 123,
      archiveGiveUpMs: 60_000,
      archive: async (options: ArchiveOptions) => {
        calls.push(options.afterSeq);
        if (calls.length <= 7) throw new Error("archive down (test7x)");
        return options.afterSeq;
      },
    });
    // 7번 실패 뒤 8번째에 받고, 실시간 연결로 넘어간 뒤 중지된다
    expect(calls).toEqual([123, 123, 123, 123, 123, 123, 123, 123]);
    expect(res.connections).toHaveLength(1);
    expect(res.stop).toBe("aborted");
  });

  test("T-13 (6) 400 + apiKey 없음: archive를 부르지 않고 cursor_too_old", async () => {
    const calls: number[] = [];
    const res = await inRollback(async (tx) => {
      await createHandlers(tx).onEvent(fromArchive(toArchiveEvent(fixture("t13-create-a1.json"))).event, "", new Date());
      return runWithScripts(tx, [throwing(rejected400()), sendThenAbort([])], {
        archive: fakeArchive([[]], calls),
      });
    });
    expect(calls).toEqual([]);
    expect(res.connections).toHaveLength(1);
    expect(res.stop).toBe("cursor_too_old");
  });

  test("T-13 (7a) archive가 예외를 던지면 backoff 후 다시 시도하고, 두 번째 afterSeq는 posts 최대 seq", async () => {
    const calls: number[] = [];
    const attempts: number[] = [];
    const N = S_A1 - 1;
    const res = await inRollback(async (tx) => {
      const archive = async (options: ArchiveOptions): Promise<number> => {
        calls.push(options.afterSeq);
        if (calls.length === 1) {
          // 한 건 처리한 뒤 실패
          await runArchive({ ...options, source: sourceOf([toArchiveEvent(fixture("t13-create-a1.json"))]) });
          throw new Error("archive down (test7x)");
        }
        return runArchive({ ...options, source: sourceOf([toArchiveEvent(fixture("t13-create-a2.json"))]) });
      };
      return runWithScripts(tx, [sendThenAbort([])], {
        apiKey: "test-key",
        replayAfterSeq: N,
        archive,
        backoff: (attempt) => {
          attempts.push(attempt);
          return 1;
        },
      });
    });
    expect(calls).toEqual([N, S_A1]);
    expect(attempts).toHaveLength(1);
    expect(res.connections).toHaveLength(1);
    expect(res.connections[0]!.cursor).toBe(String(S_A2));
    expect(res.stop).toBe("aborted");
  });

  test("T-13 (7b) posts가 비어 있으면 다시 시도할 때 afterSeq는 원래 값 (가짜 db)", async () => {
    const calls: number[] = [];
    const attempts: number[] = [];
    const N = 9000000700100;
    const archive = async (options: ArchiveOptions): Promise<number> => {
      calls.push(options.afterSeq);
      if (calls.length === 1) throw new Error("archive down (test7x)");
      return options.afterSeq;
    };
    const res = await runWithScripts(emptyDb, [sendThenAbort([])], {
      apiKey: "test-key",
      replayAfterSeq: N,
      archive,
      backoff: (attempt) => {
        attempts.push(attempt);
        return 1;
      },
    });
    expect(calls).toEqual([N, N]);
    expect(attempts).toEqual([0]);
    expect(res.connections[0]!.cursor).toBe(String(N));
    expect(res.stop).toBe("aborted");
  });

  test("T-13 (8) status phase: archive 중 replay, 대기 중 reconnecting, 실시간 중 live, 멈추면 null", async () => {
    const status = new StatusTracker();
    const seen: { where: string; phase: CollectorStatus["phase"] }[] = [];
    const record = (where: string) => seen.push({ where, phase: status.snapshot().phase });
    let archiveCalls = 0;
    const archive = async (options: ArchiveOptions): Promise<number> => {
      archiveCalls += 1;
      record(`archive${archiveCalls}`);
      if (archiveCalls === 1) throw new Error("archive down (test7x)");
      return options.afterSeq;
    };
    const live: ConnectionScript = async function* () {
      record("live");
      throw rejected400();
    };
    const res = await runWithScripts(emptyDb, [live, sendThenAbort([])], {
      apiKey: "test-key",
      replayAfterSeq: 9000000700100,
      archive,
      status,
      backoff: () => {
        // 대기(sleep) 중 상태를 본다
        setTimeout(() => record("waiting"), 10);
        return 50;
      },
    });
    expect(seen).toEqual([
      { where: "archive1", phase: "replay" },
      { where: "waiting", phase: "reconnecting" },
      { where: "archive2", phase: "replay" },
      { where: "live", phase: "live" },
    ]);
    expect(res.stop).toBe("cursor_too_old");
    const final = status.snapshot();
    expect(final.phase).toBeNull();
    expect(final.state).toBe("stopped");
    expect(final.stop_reason).toBe("cursor_too_old");
    expect(final.status_code).toBe(400);
  });
});

describe("롤백 확인", () => {
  test("T-13 (9) 테스트 후 테스트 did의 posts 행 수와 표식이 있는 errors 행 수가 테스트 전과 같다", async () => {
    expect(await countPosts()).toBe(postsBefore);
    expect(await countErrors()).toBe(errorsBefore);
  });
});
