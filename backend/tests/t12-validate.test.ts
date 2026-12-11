import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { LiveTransport } from "@bsky/jetstream";
import { TransactionRollbackError, eq, like, sql } from "drizzle-orm";
import { closeDb, db } from "../src/db/client";
import { errors, type ErrorRow, type NewErrorRow } from "../src/db/schema";
import { runJetstream, type JetstreamEvent } from "../src/collector/jetstream";
import {
  checkEvent,
  errorRowFromEvent,
  errorRowFromMalformed,
  recordError,
} from "../src/collector/validate";

// T-12 형식이 잘못된 이벤트 처리 (테스트 기획서) + 4-1 4장 테스트 입력.
// 입력은 데이터 형식 분석서의 create 예시를 복사해 아래 필드만 바꿨다.
// - t12-create-valid.json: 바꾼 필드 없음 (정상 create)
// - t12-broken-json.txt: create 예시를 "record" 키 뒤에서 잘라 JSON이 닫히지 않게 함
// - t12-create-no-rkey.json: payload.rkey 삭제
// - t12-unknown-operation.json: payload.operation "create" -> "upsert"
// - t12-create-no-did-no-rkey.json: payload.did, payload.rkey 삭제
// - t12-create-bad-createdat.json: payload.record.createdAt "2026-12-07T07:00:00.000Z" -> "not-a-date"
// - t12-bad-seq.json: payload.seq 123456789 -> "abc" (SDK가 걸러냄)
// - t12-create-no-record.json: payload.record, payload.cid 삭제 (SDK가 걸러냄)
// - t12-create-createdat-no-timezone.json: payload.record.createdAt -> "2026-12-07T07:00:00" (시간대 없음, 4-1 판단 1)
// - t12-create-record-null.json: payload.record -> null (SDK 통과, 4-1 판단 2)
//
// 각 입력은 가짜 LiveTransport로 runJetstream에 넣어 실제 SDK 해석을 거친다.
// DB 확인은 트랜잭션 안에서 recordError로 넣고 같은 트랜잭션으로 읽은 뒤 롤백한다 (데이터를 남기지 않음).

const FIXTURES = join(import.meta.dir, "fixtures");
const URL = "wss://jetstream.example.invalid";

function fixture(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf-8");
}

type Outcome =
  | { path: "event"; event: JetstreamEvent; raw: string; receivedAt: Date }
  | { path: "malformed"; error: Error; raw: string | null; receivedAt: Date };

/** 원문 한 프레임을 가짜 transport로 흘려 onEvent/onMalformed 중 어디로 갔는지 돌려준다. */
async function runFrame(frame: string): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  const controller = new AbortController();
  const transport: LiveTransport = {
    async *stream() {
      yield frame;
    },
  };
  await runJetstream({
    url: URL,
    transport,
    signal: controller.signal,
    onEvent: (event, raw, receivedAt) => {
      outcomes.push({ path: "event", event, raw, receivedAt });
    },
    onMalformed: (error, raw, receivedAt) => {
      outcomes.push({ path: "malformed", error, raw, receivedAt });
    },
  });
  return outcomes;
}

/** 경로에 맞게 오류 행을 만든다. SDK 통과 경로는 checkEvent 결과가 reason이다. */
function toErrorRow(outcome: Outcome): NewErrorRow {
  if (outcome.path === "malformed") {
    if (outcome.raw === null) throw new Error("원문이 null");
    return errorRowFromMalformed(outcome.error, outcome.raw, outcome.receivedAt);
  }
  return errorRowFromEvent(outcome.event, outcome.raw, outcome.receivedAt, checkEvent(outcome.event));
}

/** 트랜잭션 안에서 기록하고 다시 읽은 뒤 롤백한다. */
async function insertAndReadBack(row: NewErrorRow): Promise<ErrorRow> {
  let saved: ErrorRow | undefined;
  try {
    await db.transaction(async (tx) => {
      const errorId = await recordError(tx, row);
      const rows = await tx.select().from(errors).where(eq(errors.errorId, errorId));
      saved = rows[0];
      tx.rollback();
    });
  } catch (error) {
    if (!(error instanceof TransactionRollbackError)) throw error;
  }
  if (!saved) throw new Error("기록한 행을 읽지 못함");
  return saved;
}

/**
 * 이 파일의 입력(t12-*.json)이 모두 가진 rev·rkey 값 "3mqvnw25ous2z"(데이터 형식 분석서 예시)가 raw에 든 행만 센다.
 * errors 전체를 세면 같은 DB에 쓰는 실제 수집기의 기록 때문에 수가 흔들린다.
 */
async function countErrors(): Promise<number> {
  const rows = await db.select({ n: sql<string>`count(*)` }).from(errors).where(like(errors.raw, "%3mqvnw25ous2z%"));
  return Number(rows[0]!.n);
}

let countBefore = 0;

beforeAll(async () => {
  countBefore = await countErrors();
});

afterAll(async () => {
  await closeDb();
});

describe("T-12 형식이 잘못된 이벤트 처리", () => {
  test("T-12 정상 create는 checkEvent가 빈 배열", async () => {
    const outcomes = await runFrame(fixture("t12-create-valid.json"));
    expect(outcomes).toHaveLength(1);
    const outcome = outcomes[0]!;
    expect(outcome.path).toBe("event");
    if (outcome.path !== "event") return;
    expect(checkEvent(outcome.event)).toEqual([]);
  });

  test("T-12 깨진 JSON: reason [JSON 해석 실패], raw 원문 그대로, 선택 컬럼 비움", async () => {
    const raw = fixture("t12-broken-json.txt");
    const outcomes = await runFrame(raw);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.path).toBe("malformed");

    const saved = await insertAndReadBack(toErrorRow(outcomes[0]!));
    expect(saved.reason).toEqual(["JSON 해석 실패"]);
    expect(saved.raw).toBe(raw);
    expect(saved.receivedAt).toBeInstanceOf(Date);
    expect(saved.uri).toBeNull();
    expect(saved.did).toBeNull();
    expect(saved.seq).toBeNull();
    expect(saved.createdAt).toBeNull();
    expect(saved.type).toBeNull();
  });

  test("T-12 rkey 없는 create: reason에 rkey 없음, uri 비움, did·seq·created_at·type 채움", async () => {
    const raw = fixture("t12-create-no-rkey.json");
    const outcomes = await runFrame(raw);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.path).toBe("event");

    const saved = await insertAndReadBack(toErrorRow(outcomes[0]!));
    expect(saved.reason).toContain("rkey 없음");
    expect(saved.raw).toBe(raw);
    expect(saved.uri).toBeNull();
    expect(saved.did).toBe("did:plc:abc123");
    expect(saved.seq).toBe(123456789);
    expect(saved.createdAt?.toISOString()).toBe("2026-12-07T07:00:00.000Z");
    expect(saved.type).toBe("create");
  });

  test("T-12 operation 알 수 없는 값: reason [알 수 없는 operation], type error, 나머지 선택 컬럼 비움", async () => {
    const raw = fixture("t12-unknown-operation.json");
    const outcomes = await runFrame(raw);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.path).toBe("malformed");

    const saved = await insertAndReadBack(toErrorRow(outcomes[0]!));
    expect(saved.reason).toEqual(["알 수 없는 operation"]);
    expect(saved.type).toBe("error");
    expect(saved.raw).toBe(raw);
    expect(saved.uri).toBeNull();
    expect(saved.did).toBeNull();
    expect(saved.seq).toBeNull();
    expect(saved.createdAt).toBeNull();
  });

  test("T-12 did와 rkey 모두 없음: reason에 did 없음, rkey 없음 둘 다", async () => {
    const raw = fixture("t12-create-no-did-no-rkey.json");
    const outcomes = await runFrame(raw);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.path).toBe("event");

    const saved = await insertAndReadBack(toErrorRow(outcomes[0]!));
    expect(saved.reason).toContain("did 없음");
    expect(saved.reason).toContain("rkey 없음");
    expect(saved.raw).toBe(raw);
  });

  test("T-12 createdAt이 시각이 아닌 문자열: reason에 createdAt 형식 오류, created_at 비움", async () => {
    const raw = fixture("t12-create-bad-createdat.json");
    const outcomes = await runFrame(raw);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.path).toBe("event");

    const saved = await insertAndReadBack(toErrorRow(outcomes[0]!));
    expect(saved.reason).toContain("createdAt 형식 오류");
    expect(saved.createdAt).toBeNull();
    expect(saved.raw).toBe(raw);
  });

  test("T-12 seq가 숫자가 아님 (SDK 경로): reason [seq 없음], 선택 컬럼 비움", async () => {
    const raw = fixture("t12-bad-seq.json");
    const outcomes = await runFrame(raw);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.path).toBe("malformed");

    const saved = await insertAndReadBack(toErrorRow(outcomes[0]!));
    expect(saved.reason).toEqual(["seq 없음"]);
    expect(saved.raw).toBe(raw);
    expect(saved.seq).toBeNull();
    expect(saved.did).toBeNull();
    expect(saved.type).toBeNull();
  });

  test("T-12 record 없는 create (SDK 경로): reason [record 없음], 선택 컬럼 비움", async () => {
    const raw = fixture("t12-create-no-record.json");
    const outcomes = await runFrame(raw);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.path).toBe("malformed");

    const saved = await insertAndReadBack(toErrorRow(outcomes[0]!));
    expect(saved.reason).toEqual(["record 없음"]);
    expect(saved.raw).toBe(raw);
    expect(saved.uri).toBeNull();
    expect(saved.did).toBeNull();
    expect(saved.type).toBeNull();
  });

  test("T-12 시간대 없는 createdAt: reason에 createdAt 형식 오류 (판단 1)", async () => {
    const raw = fixture("t12-create-createdat-no-timezone.json");
    const outcomes = await runFrame(raw);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.path).toBe("event");

    const saved = await insertAndReadBack(toErrorRow(outcomes[0]!));
    expect(saved.reason).toEqual(["createdAt 형식 오류"]);
    expect(saved.createdAt).toBeNull();
    expect(saved.uri).toBe("at://did:plc:abc123/app.bsky.feed.post/3mqvnw25ous2z");
  });

  test("T-12 record가 null인 create: reason [record 없음], createdAt 검사는 하지 않음 (판단 2)", async () => {
    const raw = fixture("t12-create-record-null.json");
    const outcomes = await runFrame(raw);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.path).toBe("event");

    const saved = await insertAndReadBack(toErrorRow(outcomes[0]!));
    expect(saved.reason).toEqual(["record 없음"]);
    expect(saved.createdAt).toBeNull();
    expect(saved.type).toBe("create");
  });

  test("T-12 롤백 확인: 테스트 후 errors 행 수가 테스트 전과 같다", async () => {
    expect(await countErrors()).toBe(countBefore);
  });
});
