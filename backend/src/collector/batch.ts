import { handleEvent, handleMalformed, handleServerError, type Db } from "./handle-event";
import type { JetstreamEvent, JetstreamHandlers } from "./jetstream";
import { SkipSummary } from "./skip-summary";

// 이벤트 처리 함수와 묶음 처리 (CLAUDE.md 묶음 처리 결정): 받은 이벤트를 순서대로, 묶어서 한 트랜잭션으로 처리한다.

/** 묶음 처리 설정 (CLAUDE.md 묶음 처리 결정). */
export interface BatchOptions {
  /** 한 트랜잭션에 넣을 최대 이벤트 수. 1이면 묶지 않는다 (이전 방식, 테스트 기본값). */
  size: number;
  /** 첫 이벤트를 받은 뒤 이 시간이 지나면 다 차지 않아도 처리한다 (ms). */
  maxWaitMs: number;
}

/** 수집기가 쓰는 묶음 설정: 200건 또는 100ms. */
export const COLLECTOR_BATCH: BatchOptions = { size: 200, maxWaitMs: 100 };

/** 묶음 안에서 DB 자체가 실패해 묶음 전체를 되돌릴 때 쓰는 신호. */
class BatchAborted extends Error {}

type QueuedEvent = { event: JetstreamEvent; raw: string; receivedAt: Date };

/**
 * runJetstream에 넘길 처리 함수들. 테스트에서 같은 연결 방식을 쓰기 위해 따로 뺐다.
 * SDK는 onMalformed·onServerError를 기다리지 않는다. 그 기록을 체인에 이어 두고,
 * 다음 이벤트를 처리하기 전에 기다려서 한 번에 하나씩, 받은 순서대로 처리한다 (4-2 판단 6).
 *
 * 묶음 처리 (batch.size > 1): 이벤트를 모았다가 size건이 차거나 maxWaitMs가 지나면 한 트랜잭션으로,
 * 받은 순서대로 한 건씩 처리한다 (처리 표·판단 순서는 그대로). posts 쓰기는 commit.ts의 write()가 savepoint로 감싸므로
 * 쓰기 하나가 실패해도 그것만 되돌려진다. 그 밖의 DB 실패(조회·errors 기록·연결 끊김)가 나면 묶음 전체를 되돌리고
 * 그 묶음을 묶지 않고 한 건씩 다시 처리한다 (4-4 판단 2가 그대로 적용됨).
 * 묶음이 커밋되어야 posts의 seq가 늘어나므로, 도중에 꺼져도 재시작점(posts 최대 seq)부터 다시 받는다.
 *
 * drain(): 모아 둔 묶음과 아직 끝나지 않은 기록을 처리하고 기다린다 (연결이 끝날 때, 다시 연결하기 전에).
 */
export function createHandlers(
  db: Db,
  skips: SkipSummary = new SkipSummary(),
  batch: BatchOptions = { size: 1, maxWaitMs: 0 },
): Pick<JetstreamHandlers, "onEvent" | "onMalformed" | "onServerError"> & {
  drain: () => Promise<void>;
} {
  let pending: Promise<unknown> = Promise.resolve();
  const enqueue = (task: () => Promise<unknown>) => {
    pending = pending.then(task).catch((error) => console.error("[collector] 처리 실패:", error));
  };

  const count = (handled: Awaited<ReturnType<typeof handleEvent>>) => {
    if (handled.result === "commit" && handled.outcome.result === "skipped") skips.add(handled.outcome.reason);
  };

  /** 묶지 않고 한 건 처리 (이전 방식). */
  const handleOne = async (item: QueuedEvent) => {
    try {
      count(await handleEvent(db, item.event, item.raw, item.receivedAt));
    } catch (error) {
      // handleEvent는 예외를 던지지 않도록 만들었다. 혹시 던지면 남기고 다음 이벤트로 (4-4 판단 2).
      console.error("[collector] 처리 실패:", error);
    }
  };

  let buffer: QueuedEvent[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;

  /** 모아 둔 묶음을 한 트랜잭션으로 처리한다. 체인(pending)에 이어 한 번에 하나씩. */
  const flush = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (buffer.length === 0) return pending;
    const items = buffer;
    buffer = [];
    pending = pending
      .then(async () => {
        let outcomes: Awaited<ReturnType<typeof handleEvent>>[];
        try {
          outcomes = await db.transaction(async (tx) => {
            const done: Awaited<ReturnType<typeof handleEvent>>[] = [];
            for (const item of items) {
              const handled = await handleEvent(tx, item.event, item.raw, item.receivedAt);
              // DB 자체가 실패하면 트랜잭션이 중단 상태가 되어 이어지는 쿼리도 실패한다. 묶음을 되돌리고 한 건씩 다시 한다.
              if (handled.result === "failed") throw new BatchAborted(handled.reason);
              done.push(handled);
            }
            return done;
          });
        } catch (error) {
          console.warn(
            `[collector] 묶음 ${items.length}건 처리 실패, 되돌리고 한 건씩 다시 처리:`,
            error instanceof Error ? error.message : error,
          );
          for (const item of items) await handleOne(item);
          return;
        }
        for (const handled of outcomes) count(handled);
      })
      .catch((error) => console.error("[collector] 처리 실패:", error))
      .finally(() => skips.tick());
    return pending;
  };

  return {
    onEvent: async (event, raw, receivedAt) => {
      if (batch.size <= 1) {
        await pending;
        await handleOne({ event, raw, receivedAt });
        skips.tick();
        return;
      }
      buffer.push({ event, raw, receivedAt });
      if (buffer.length >= batch.size) {
        // 다 찼으면 처리가 끝날 때까지 기다린다 (SDK가 그동안 다음 이벤트를 넘기지 않아 메모리가 늘지 않는다).
        await flush();
      } else if (!timer) {
        timer = setTimeout(() => void flush(), batch.maxWaitMs);
      }
    },
    onMalformed: (error, raw, receivedAt) => {
      // 앞에 모아 둔 이벤트를 먼저 처리해 받은 순서를 지킨다.
      if (batch.size > 1) void flush();
      // raw가 null인 경우는 첫 프레임 전에 SDK 오류가 난 경우뿐이다 (실제로는 생기지 않음). errors.raw는 비울 수 없어 빈 문자열.
      enqueue(() => handleMalformed(db, error, raw ?? "", receivedAt));
    },
    onServerError: (error, raw, receivedAt) => {
      console.error("[collector] 서버 오류 프레임:", error.error, error.message);
      if (batch.size > 1) void flush();
      enqueue(() => handleServerError(db, error, raw ?? "", receivedAt));
    },
    drain: async () => {
      await flush();
      await pending;
      skips.tick();
    },
  };
}
