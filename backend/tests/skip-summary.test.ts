import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { LiveTransport } from "@bsky/jetstream";
import { TransactionRollbackError, eq, sql } from "drizzle-orm";
import { closeDb, db } from "../src/db/client";
import { errors, posts } from "../src/db/schema";
import { runJetstream, type JetstreamEvent } from "../src/collector/jetstream";
import { createHandlers } from "../src/collector/batch";
import { SkipSummary } from "../src/collector/skip-summary";

// 넘긴 이벤트 요약 (CLAUDE.md "7단계 이후 결정 (errors 범위, B안)"): 테스트 기획서 T-01~T-16 밖의 추가 테스트.
// 기대값 근거: src/collector/index.ts SkipSummary (1분마다 이유별 건수를 "[collector] 넘긴 이벤트: 이유 n, ..." 한 줄로),
// createHandlers의 onEvent (넘긴 commit 이벤트의 reason을 SkipSummary에 센다).
//
// 입력: extra-skip-create.json은 t05-create.json(데이터 형식 분석서 create 예시 기반)에서
//   payload.did -> "did:plc:test8xs", payload.rkey -> "test8xspost1" (실제 데이터에 없는 테스트용 did)
// DB 쓰기는 트랜잭션 안에서 하고 tx.rollback()으로 되돌린다 (DELETE를 쓰지 않음).

const MINUTE = 60_000;
const DID = "did:plc:test8xs";
const URI = `at://${DID}/app.bsky.feed.post/test8xspost1`;

/** 가짜 시계와 로그를 쓰는 SkipSummary. */
function fakeSummary(start = 1_000_000) {
  let now = start;
  const lines: string[] = [];
  const summary = new SkipSummary((line) => lines.push(line), () => now);
  return {
    summary,
    lines,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("SkipSummary 단위", () => {
  test("추가 1분이 지나기 전 tick은 로그 없음", () => {
    const { summary, lines, advance } = fakeSummary();
    summary.add("행 없음");
    advance(MINUTE - 1);
    summary.tick();
    expect(lines).toEqual([]);
  });

  test("추가 1분이 지난 tick은 이유별 건수를 한 줄로 요약", () => {
    const { summary, lines, advance } = fakeSummary();
    summary.add("이미 있는 행에 create");
    summary.add("행 없음");
    summary.add("이미 있는 행에 create");
    advance(MINUTE);
    summary.tick();
    expect(lines).toEqual(["[collector] 넘긴 이벤트: 이미 있는 행에 create 2, 행 없음 1"]);
  });

  test("추가 flush 후 초기화: 건수와 시작 시각을 다시 센다", () => {
    const { summary, lines, advance } = fakeSummary();
    summary.add("행 없음");
    summary.flush();
    expect(lines).toEqual(["[collector] 넘긴 이벤트: 행 없음 1"]);

    // 초기화 뒤 건수 없음: flush해도 로그 없음
    summary.flush();
    expect(lines).toHaveLength(1);

    // 새로 센 것만 나오고, 시작 시각도 flush 시점부터 다시 잰다
    summary.add("삭제된 행에 delete");
    advance(MINUTE - 1);
    summary.tick();
    expect(lines).toHaveLength(1);
    advance(1);
    summary.tick();
    expect(lines).toEqual(["[collector] 넘긴 이벤트: 행 없음 1", "[collector] 넘긴 이벤트: 삭제된 행에 delete 1"]);
  });

  test("추가 건수가 0이면 1분이 지나 tick·flush해도 로그 없음", () => {
    const { summary, lines, advance } = fakeSummary();
    advance(MINUTE * 5);
    summary.tick();
    summary.flush();
    expect(lines).toEqual([]);
  });
});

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

async function count(table: typeof posts | typeof errors, tx: Tx | typeof db = db): Promise<number> {
  const rows = await tx.select({ n: sql<string>`count(*)` }).from(table).where(eq(table.did, DID));
  return Number(rows[0]!.n);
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

describe("createHandlers와 SkipSummary", () => {
  test("추가 이미 있는 행에 create 2번: SkipSummary에 \"이미 있는 행에 create 2\", errors 기록 없음, 행 1개", async () => {
    const raw = readFileSync(join(import.meta.dir, "fixtures", "extra-skip-create.json"), "utf-8");
    const event = await parse(raw);
    const { summary, lines } = fakeSummary();

    const res = await inRollback(async (tx) => {
      const { onEvent, drain } = createHandlers(tx, summary);
      await onEvent(event, raw, new Date()); // 저장
      await onEvent(event, raw, new Date()); // 넘김 1
      await onEvent(event, raw, new Date()); // 넘김 2
      await drain();
      const beforeFlush = [...lines];
      summary.flush();
      return {
        beforeFlush,
        rows: await tx.select().from(posts).where(eq(posts.uri, URI)),
        errorCount: await count(errors, tx),
      };
    });

    // 1분이 지나지 않았으므로 처리 중에는 로그가 없다
    expect(res.beforeFlush).toEqual([]);
    expect(lines).toEqual(["[collector] 넘긴 이벤트: 이미 있는 행에 create 2"]);
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]!.seq).toBe(123456789);
    expect(res.errorCount - errorsBefore).toBe(0);
  });
});

describe("롤백 확인", () => {
  test("테스트 후 테스트용 did의 posts·errors 행 수가 테스트 전과 같다", async () => {
    expect(await count(posts)).toBe(postsBefore);
    expect(await count(errors)).toBe(errorsBefore);
  });
});
