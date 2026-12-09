import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { LiveTransport } from "@bsky/jetstream";
import type { NewErrorRow } from "../src/db/schema";
import { handleEvent, handleMalformed, type Db } from "../src/collector/handle-event";
import { handleAccount, type AccountEvent } from "../src/collector/account";
import { runJetstream, type JetstreamEvent } from "../src/collector/jetstream";

// 4-4 판단 2: errors 기록이 실패했을 때 다시 기록하는 경로 (DB 없이 가짜 db로 확인).
// 실제 DB 트랜잭션 안에서는 첫 실패 뒤 트랜잭션이 중단돼 재시도가 반드시 실패하므로 가짜 db를 쓴다.
// 가짜 db: posts 조회는 항상 빈 결과, errors insert는 정해진 횟수만큼 실패한 뒤 성공하고 넣은 행을 모은다.
// 4-2 경로 입력: errors 범위 B안(CLAUDE.md "7단계 이후 결정")으로 "행 없음" update는 errors에 기록하지 않고 넘기므로,
// errors에 기록되는 time 형식 오류 update(extra-update-bad-time.json)를 쓴다.
// extra-update-bad-time.json: t08-update.json(데이터 형식 분석서 create 예시 기반)에서 payload.time -> "not-a-time".
// 가짜 db의 select는 빈 결과라 행이 없지만, 형식 오류가 넘김 이유보다 먼저라 reason은 ["time 형식 오류"]다.

function fakeDb(failInserts: number, failMessage = "가짜 DB 오류", failTransaction = false) {
  const inserted: NewErrorRow[] = [];
  let failures = 0;
  const db = {
    select: () => ({ from: () => ({ where: async () => [] }) }),
    insert: () => ({
      values: (row: NewErrorRow) => ({
        returning: async () => {
          if (failures < failInserts) {
            failures += 1;
            throw new Error("insert 실패 (감싼 오류)", { cause: new Error(failMessage) });
          }
          inserted.push(row);
          return [{ errorId: inserted.length }];
        },
      }),
    }),
    update: () => {
      throw new Error("쓰이지 않아야 함");
    },
    transaction: async () => {
      if (failTransaction) throw new Error("갱신 실패 (감싼 오류)", { cause: new Error("가짜 갱신 오류") });
      throw new Error("쓰이지 않아야 함");
    },
  } as unknown as Db;
  return { db, inserted };
}

/** 원문 하나를 SDK로 해석해 이벤트로 돌려준다. */
async function parse(raw: string): Promise<JetstreamEvent> {
  const transport: LiveTransport = {
    async *stream() {
      yield raw;
    },
  };
  let parsed: JetstreamEvent | null = null;
  await runJetstream({
    url: "wss://jetstream.example",
    transport,
    onEvent: (event) => {
      parsed = event;
    },
  });
  if (!parsed) throw new Error("해석 실패");
  return parsed;
}

const updateBadTime = readFileSync(join(import.meta.dir, "fixtures", "extra-update-bad-time.json"), "utf8");

describe("4-4 errors 재기록", () => {
  test("4-2 안의 errors 기록이 한 번 실패하면 원래 reason·type을 지키고 DB 오류 메시지를 덧붙여 다시 기록", async () => {
    const { db, inserted } = fakeDb(1);
    const event = await parse(updateBadTime);
    const outcome = await handleEvent(db, event, updateBadTime, new Date());

    expect(outcome.result).toBe("failed");
    expect(inserted).toHaveLength(1);
    expect(inserted[0]!.reason).toEqual(["time 형식 오류", "가짜 DB 오류"]);
    expect(inserted[0]!.type).toBe("update");
    expect(inserted[0]!.raw).toBe(updateBadTime);
    // 읽은 값은 비운다
    expect(inserted[0]!.uri).toBeUndefined();
    expect(inserted[0]!.did).toBeUndefined();
  });

  test("SDK가 걸러낸 알 수 없는 operation의 기록이 실패해도 다시 기록할 때 type error를 지킴", async () => {
    const { db, inserted } = fakeDb(1);
    const error = new Error("unknown live commit operation: upsert");
    const id = await handleMalformed(db, error, "{raw}", new Date());

    expect(id).toBe(1);
    expect(inserted[0]!.reason).toEqual(["알 수 없는 operation", "가짜 DB 오류"]);
    expect(inserted[0]!.type).toBe("error");
  });

  test("같은 DB 오류 메시지는 reason에 두 번 붙이지 않음", async () => {
    const { db, inserted } = fakeDb(1, "알 수 없는 operation");
    await handleMalformed(db, new Error("unknown live commit operation: upsert"), "{raw}", new Date());
    expect(inserted[0]!.reason).toEqual(["알 수 없는 operation"]);
  });

  test("두 번 모두 실패하면 예외 없이 null (콘솔에만 남김)", async () => {
    const { db, inserted } = fakeDb(2);
    const event = await parse(updateBadTime);
    const outcome = await handleEvent(db, event, updateBadTime, new Date());

    expect(outcome).toEqual({ result: "failed", reason: "가짜 DB 오류", errorId: null });
    expect(inserted).toHaveLength(0);
  });

  test("account 이벤트의 갱신이 DB에서 실패하면 errors.type은 account (명세서 2장)", async () => {
    const { db, inserted } = fakeDb(0, "가짜 DB 오류", true);
    const raw = readFileSync(join(import.meta.dir, "fixtures", "t15-account-deleted-a.json"), "utf8");
    const event = (await parse(raw)) as AccountEvent;
    const outcome = await handleAccount(db, event, raw, new Date());

    expect(outcome.result).toBe("error");
    expect(inserted).toHaveLength(1);
    expect(inserted[0]!.reason).toEqual(["가짜 갱신 오류"]);
    expect(inserted[0]!.type).toBe("account");
    expect(inserted[0]!.did).toBe("did:plc:test4x3a");
  });

  test("account 이벤트의 errors 기록이 실패해 다시 기록해도 type account 유지", async () => {
    const { db, inserted } = fakeDb(1, "가짜 DB 오류", true);
    const raw = readFileSync(join(import.meta.dir, "fixtures", "t15-account-deleted-a.json"), "utf8");
    const event = await parse(raw);
    const outcome = await handleEvent(db, event, raw, new Date());

    expect(outcome.result).toBe("failed");
    expect(inserted).toHaveLength(1);
    expect(inserted[0]!.reason).toEqual(["가짜 갱신 오류", "가짜 DB 오류"]);
    expect(inserted[0]!.type).toBe("account");
  });
});
