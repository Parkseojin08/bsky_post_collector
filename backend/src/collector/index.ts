import type { LiveTransport } from "@bsky/jetstream";
import { sql } from "drizzle-orm";
import { db as defaultDb } from "../db/client";
import { posts } from "../db/schema";
import { COLLECTOR_BATCH, createHandlers, type BatchOptions } from "./batch";
import { COLLECTOR_CATCH_UP, startCatchUpCheck, type CatchUpOptions } from "./catch-up";
import type { Db } from "./handle-event";
import { runJetstream, toSdkHost } from "./jetstream";
import { ARCHIVE_GIVE_UP_MS, archiveRejectStatus, backoffMs, rejectionStatus, sleep } from "./reconnect";
import { runArchive, type ArchiveOptions } from "./replay";
import { SkipSummary } from "./skip-summary";
import { collectorStatus, type StatusTracker } from "./status";

// 수집기 진입점: 시작, 재시작, 재연결 (5단계).
// - 시작 지점은 posts의 가장 큰 seq. posts가 비어 있으면 seq 없이 (현재 시점부터).
// - 같은 프로세스 안의 재연결(네트워크 끊김, 서버 1000 종료, 5xx)은 SDK가 마지막으로 넘긴 seq부터 스스로 한다 (5단계 판단 1).
// - live()가 끝나거나 예외를 던지면 수집이 멈춘 것으로 보고, 기다린 뒤 posts의 가장 큰 seq를 다시 읽어 다시 연결한다 (판단 3).
// - 연결이 4xx로 거절되면 다시 연결하지 않고 멈춘다 (판단 4). 단, seq를 보내고 400이면(보존 범위 밖)
//   API 키가 있을 때 그 seq 다음부터 아카이브에서 받은 뒤 실시간으로 넘어간다 (7단계 판단 1). 키가 없으면 멈춘다.
//   예외: 408·425·429는 ws-client가 "기다리면 풀리는 거절"로 보고 SDK 안에서 스스로 계속 다시 연결해 여기까지 오지 않는다 (판단 4 예외).
// 나눠 둔 파일: batch.ts(처리 함수·묶음 처리), catch-up.ts(건너뛰기), reconnect.ts(거절 코드·대기 시간),
// skip-summary.ts(넘긴 이벤트 요약), status.ts(/status 상태).

/** posts의 가장 큰 seq. 비어 있으면 undefined (현재 시점부터 받는다). */
export async function loadStartSeq(db: Pick<Db, "select">): Promise<number | undefined> {
  const [row] = await db.select({ max: sql<string | null>`max(${posts.seq})` }).from(posts);
  return row?.max == null ? undefined : Number(row.max);
}

/** 끝난 이유: 중지(abort), seq를 보내고 400 거절(Replay 필요), 그 밖의 4xx 거절(seq 없이 받은 400 포함). */
export type CollectorStop = "aborted" | "cursor_too_old" | "rejected" | "error";

export interface CollectorOptions {
  db: Db;
  url: string;
  signal?: AbortSignal;
  /** 상태 기록 (없으면 기록하지 않음). */
  status?: StatusTracker;
  /** 테스트에서 가짜 transport를 넣을 때만. 연결할 때마다 새로 받는다 (연결 번호, 0부터). */
  transport?: (connection: number) => LiveTransport; // connection: 실시간 연결 번호 (0부터, 아카이브 받기는 세지 않음)
  /** 대기 시간 계산 (테스트에서 줄일 때만). */
  backoff?: (attempt: number) => number;
  /** Replay용 API 키. 있으면 400(보존 범위 밖)일 때 멈추지 않고 아카이브에서 받은 뒤 실시간으로 넘어간다 (7단계 판단 1). */
  apiKey?: string;
  /** 복구(recover): 실시간 연결 전에 이 seq 다음부터 아카이브에서 먼저 받는다 (7단계 판단 1). */
  replayAfterSeq?: number;
  /** 테스트에서 아카이브 받기를 바꿀 때만. 기본은 runArchive. */
  archive?: (options: ArchiveOptions) => Promise<number>;
  /** 묶음 처리 설정. 없으면 묶지 않는다 (startCollector는 COLLECTOR_BATCH를 넘긴다). */
  batch?: BatchOptions;
  /** 뒤처지면 앞선 위치로 건너뛰기. 없으면 하지 않는다 (startCollector는 COLLECTOR_CATCH_UP을 넘긴다). */
  catchUp?: CatchUpOptions;
  /** 아카이브가 같은 지점에서 이만큼(ms) 실패를 이어 가면 멈춘다. 테스트에서 줄일 때만. 기본은 ARCHIVE_GIVE_UP_MS(10분). */
  archiveGiveUpMs?: number;
}

/** 수집 루프가 단계를 넘나들며 이어 가는 값. */
interface LoopState {
  /** 다음 재연결 대기 순번 (backoff에 넘김) */
  attempt: number;
  /** 아카이브에서 받을 시작점 (있으면 실시간 연결 전에 먼저 받는다) */
  replayFrom: number | undefined;
  /** 아카이브를 다 받은 뒤 실시간 연결에 쓸 시작 seq (한 번만 쓰고, 그 뒤로는 posts 최대 seq) */
  liveCursor: number | undefined;
  /** 직전 아카이브가 앞으로 나아갔는지 (아카이브 직후 400이 또 오면 다시 받을지 멈출지 판단) */
  archiveProgressed: boolean;
  /** 같은 지점에서 아카이브가 연속으로 실패한 횟수 (로그용) */
  archiveFailures: number;
  /** 같은 지점에서 처음 실패한 시각 (Date.now()). 실패 중이 아니면 undefined */
  archiveFailingSince: number | undefined;
  /** 실시간 연결 번호 (transport에 넘김) */
  liveConnection: number;
}

/** 한 단계의 결과: 계속(다음 단계로) 또는 멈춤(끝난 이유). */
type Step = "next" | { stop: CollectorStop };

interface Loop {
  options: CollectorOptions;
  backoff: (attempt: number) => number;
  handlers: ReturnType<typeof createHandlers>;
  archive: (options: ArchiveOptions) => Promise<number>;
  state: LoopState;
  stopWith: (stop: CollectorStop, statusCode?: number | null) => Step;
}

/**
 * 수집 루프. 중지(abort)되거나 4xx로 거절되면 끝난다. 그 밖에는 계속 다시 연결한다.
 * 한 바퀴마다 아카이브 단계(replayFrom이 있을 때)나 실시간 단계 중 하나를 실행한다.
 * 반환값: 끝난 이유.
 */
export async function runCollector(options: CollectorOptions): Promise<CollectorStop> {
  const skips = new SkipSummary();
  const loop: Loop = {
    options,
    backoff: options.backoff ?? backoffMs,
    handlers: createHandlers(options.db, skips, options.batch),
    archive: options.archive ?? runArchive,
    state: {
      attempt: 0,
      replayFrom: options.replayAfterSeq,
      liveCursor: undefined,
      archiveProgressed: false,
      archiveFailures: 0,
      archiveFailingSince: undefined,
      liveConnection: 0,
    },
    stopWith: (stop, statusCode = null) => {
      options.status?.stopped(stop === "aborted" ? null : stop, statusCode);
      return { stop };
    },
  };
  options.status?.running();

  try {
    for (;;) {
      if (options.signal?.aborted) {
        loop.stopWith("aborted");
        return "aborted";
      }
      const step = loop.state.replayFrom !== undefined ? await replayStep(loop) : await liveStep(loop);
      if (step !== "next") return step.stop;
    }
  } finally {
    await loop.handlers.drain(); // 남은 errors 기록을 마치고 끝낸다
    skips.flush(); // 남은 넘김 요약
  }
}

/** 7단계: 아카이브에서 받기 (복구, 또는 400으로 보존 범위를 벗어났을 때). */
async function replayStep(loop: Loop): Promise<Step> {
  const { options, handlers, state } = loop;
  const { db, url, signal, status } = options;
  const replayFrom = state.replayFrom!;
  status?.phase("replay");
  console.log(`[replay] seq ${replayFrom} 다음부터 아카이브에서 받는다`);
  // 이 아카이브 받기만 끊는 신호 (건너뛰기). 수집 중지(signal)도 그대로 따른다.
  const archiveConnection = new AbortController();
  const stopArchive = () => archiveConnection.abort();
  signal?.addEventListener("abort", stopArchive, { once: true });
  // 이 아카이브에서 마지막으로 넘겨받은 seq (없으면 시작 seq)
  let lastArchived: number | undefined;
  let jumpTo: number | undefined;
  const stopCatchUp = options.catchUp
    ? startCatchUpCheck(options.catchUp, {
        current: () => lastArchived ?? replayFrom,
        leader: () => loadStartSeq(db),
        onJump: (leader, mine) => {
          jumpTo = leader;
          console.warn(`[replay] 앞선 위치보다 seq ${leader - mine} 뒤처져 건너뜀 (seq ${mine} → ${leader})`);
          archiveConnection.abort();
        },
      })
    : undefined;
  // 건너뛰기로 끊겼으면 앞선 위치(posts 최대 seq)부터 아카이브를 다시 받는다 (기다리지 않는다).
  const resumeAtLeader = (): Step => {
    state.replayFrom = jumpTo;
    state.archiveFailures = 0;
    state.archiveFailingSince = undefined;
    state.attempt = 0;
    return "next";
  };
  try {
    const lastSeq = await loop.archive({
      url,
      apiKey: options.apiKey ?? "",
      afterSeq: replayFrom,
      signal: archiveConnection.signal,
      onEvent: async (event, raw, receivedAt) => {
        await handlers.onEvent(event, raw, receivedAt);
        lastArchived = event.seq;
        status?.processed(event.seq, new Date(), event.time);
      },
      onProgress: (count, seq) => console.log(`[replay] ${count}건 처리 (seq ${seq})`),
    });
    await handlers.drain();
    if (signal?.aborted) return loop.stopWith("aborted");
    if (jumpTo !== undefined) return resumeAtLeader();
    state.archiveProgressed = lastSeq > replayFrom;
    state.archiveFailures = 0;
    state.archiveFailingSince = undefined;
    console.log(`[replay] 아카이브 끝까지 받음 (마지막 seq ${lastSeq}). 실시간 연결로 넘어간다`);
    state.liveCursor = lastSeq;
    state.replayFrom = undefined;
    state.attempt = 0;
    return "next";
  } catch (error) {
    if (signal?.aborted) return loop.stopWith("aborted");
    await handlers.drain();
    if (jumpTo !== undefined) return resumeAtLeader(); // 건너뛰기로 끊긴 오류는 오류로 치지 않는다
    // 아카이브가 4xx로 거절(키 오류 등)하면 다시 해도 같으므로 멈춘다 (7단계, Claude가 정함·사용자 위임).
    const rejected = archiveRejectStatus(error);
    if (rejected !== undefined) {
      console.error(`[replay] 아카이브 요청 거절(HTTP ${rejected}). 수집을 멈춘다.`, String(error));
      return loop.stopWith("rejected", rejected);
    }
    console.error("[replay] 아카이브 받기 실패:", error);
    // 다시 시도할 때는 그 사이 저장된 posts 최대 seq부터 (비어 있으면 처음 시작점 그대로)
    const before: number = replayFrom;
    const next: number = (await loadStartSeq(db).catch(() => undefined)) ?? before;
    state.replayFrom = next;
    // 앞으로 나아가지 못한 채 같은 곳에서 ARCHIVE_GIVE_UP_MS(10분) 넘게 실패를 이어 가면(깨진 블록 등) 멈춘다.
    // 그보다 짧은 장애(네트워크·아카이브 쪽 잠깐의 오류)는 최대 60초 간격으로 계속 다시 시도해 넘긴다.
    const now = Date.now();
    if (next > before || state.archiveFailingSince === undefined) {
      state.archiveFailures = 1;
      state.archiveFailingSince = now;
    } else {
      state.archiveFailures += 1;
    }
    const failingMs = now - state.archiveFailingSince;
    if (failingMs >= (options.archiveGiveUpMs ?? ARCHIVE_GIVE_UP_MS)) {
      console.error(
        `[replay] 같은 지점(seq ${next})에서 ${Math.round(failingMs / 1000)}초 동안 ${state.archiveFailures}번 연속 실패. 수집을 멈춘다.`,
      );
      return loop.stopWith("error");
    }
    if (next > before) state.attempt = 0;
    const wait = loop.backoff(state.attempt++);
    console.warn(`[replay] ${wait / 1000}초 뒤 다시 시도`);
    status?.phase("reconnecting");
    await sleep(wait, signal);
    return "next";
  } finally {
    stopCatchUp?.();
    signal?.removeEventListener("abort", stopArchive);
  }
}

/** 실시간 연결 하나. 끝나면 (건너뛰기가 아니면) 기다렸다가 다음 단계로. */
async function liveStep(loop: Loop): Promise<Step> {
  const { options, handlers, state } = loop;
  const { db, url, signal, status } = options;
  let received = false;
  let startSeq: number | undefined;
  const afterArchive = state.liveCursor !== undefined;
  // 이 연결만 끊는 신호 (건너뛰기). 수집 중지(signal)도 그대로 따른다.
  const connection = new AbortController();
  const stopConnection = () => connection.abort();
  signal?.addEventListener("abort", stopConnection, { once: true });
  // 이 연결에서 마지막으로 넘겨받은 seq (없으면 시작 seq)
  let lastSeq: number | undefined;
  let jumpTo: number | undefined;
  const stopCatchUp = options.catchUp
    ? startCatchUpCheck(options.catchUp, {
        current: () => lastSeq ?? startSeq,
        leader: () => loadStartSeq(db),
        onJump: (leader, mine) => {
          jumpTo = leader;
          console.warn(`[collector] 앞선 위치보다 seq ${leader - mine} 뒤처져 건너뜀 (seq ${mine} → ${leader})`);
          connection.abort();
        },
      })
    : undefined;
  try {
    status?.phase("live");
    await runJetstream({
      url,
      signal: connection.signal,
      transport: options.transport?.(state.liveConnection++),
      // 시작 지점: 연결할 때마다 posts의 가장 큰 seq를 다시 읽는다. SDK는 live()에서 save를 부르지 않는다.
      cursor: {
        load: async () => {
          // 아카이브를 막 다 받았으면 그 마지막 seq부터, 아니면 posts 최대 seq부터
          startSeq = state.liveCursor ?? (await loadStartSeq(db));
          state.liveCursor = undefined;
          console.log(`[collector] 연결 (시작 seq: ${startSeq ?? "없음, 현재 시점부터"})`);
          return startSeq;
        },
        save: async () => {},
      },
      ...handlers,
      onEvent: async (event, raw, receivedAt) => {
        received = true;
        await handlers.onEvent(event, raw, receivedAt);
        lastSeq = event.seq;
        status?.processed(event.seq, new Date(), event.time);
      },
      onInfo: (info) => console.log("[collector] info:", info.name, info.message ?? ""),
      onReconnect: (error, n) => console.warn(`[collector] SDK 재연결 (${n}):`, String(error)),
    });
    if (signal?.aborted) return loop.stopWith("aborted");
    if (jumpTo === undefined) console.warn("[collector] 수집 루프가 끝남");
  } catch (error) {
    if (signal?.aborted) return loop.stopWith("aborted");
    if (jumpTo === undefined) {
      const httpStatus = rejectionStatus(error);
      // 5단계 판단 4: 4xx 거절은 다시 연결해도 같은 결과라 멈춘다 (7단계 전까지).
      if (httpStatus === 400 && startSeq !== undefined) {
        // 시작 seq가 서버 보존 범위(약 36시간)를 벗어남. 400 응답 본문은 SDK가 버려 CursorTooOld인지는 직접 볼 수 없다.
        // seq 없이 연결했는데 400이면 보존 범위 문제일 수 없으므로 아래 "rejected"로 간다 (설정 오류 가능성).
        // 아카이브를 받는 동안 36시간이 지나 실시간이 또 거절할 수 있다(큰 Replay). 그 아카이브가 앞으로 나아갔으면
        // 그 지점부터 다시 받고, 나아가지 못했을 때만 멈춘다 (반복 방지, 7단계 Claude가 정함·사용자 위임).
        if (options.apiKey && (!afterArchive || state.archiveProgressed)) {
          // 7단계 판단 1: API 키가 있으면 멈추지 않고 그 seq 다음부터 아카이브에서 받은 뒤 실시간으로 넘어간다.
          console.warn(`[collector] 연결 거절(HTTP 400): seq가 보존 범위를 벗어남 (시작 seq: ${startSeq}). 아카이브에서 받는다`);
          state.replayFrom = startSeq;
          return "next";
        }
        // API 키가 없거나, 아카이브가 나아가지 못했는데도 거절되면(반복 방지) 멈춘다.
        console.error(
          `[collector] 연결 거절(HTTP 400): seq가 보존 범위를 벗어남, Replay 필요 (시작 seq: ${startSeq}${
            options.apiKey ? ", 아카이브를 받은 뒤에도 거절됨" : ", API 키 없음"
          }). 수집을 멈춘다.`,
        );
        return loop.stopWith("cursor_too_old", 400);
      }
      if (httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500) {
        console.error(`[collector] 연결 거절(HTTP ${httpStatus}). 수집을 멈춘다.`, String(error));
        return loop.stopWith("rejected", httpStatus);
      }
      console.error(`[collector] 수집 루프 오류${httpStatus ? ` (HTTP ${httpStatus})` : ""}:`, error);
    }
    // jumpTo가 있으면 건너뛰려고 끊은 연결이 오류로 끝난 것. 아래에서 바로 다시 연결한다.
  } finally {
    stopCatchUp?.();
    signal?.removeEventListener("abort", stopConnection);
  }

  await handlers.drain();
  if (jumpTo !== undefined) {
    // 건너뛰기: 남은 묶음을 처리했으니 기다리지 않고 바로 다시 연결한다 (시작 seq는 posts 최대 seq를 다시 읽음).
    state.attempt = 0;
    return "next";
  }
  if (received) state.attempt = 0;
  const wait = loop.backoff(state.attempt++);
  console.warn(`[collector] ${wait / 1000}초 뒤 다시 연결`);
  status?.phase("reconnecting");
  await sleep(wait, signal);
  return "next";
}

/**
 * 반환값: 수집 루프가 끝날 때 resolve되는 Promise (종료 시 기다리는 용도).
 * replayAfterSeq: 복구(bun run recover --after-seq N)일 때만. 그 seq 다음부터 아카이브에서 먼저 받는다.
 */
export function startCollector(signal?: AbortSignal, replayAfterSeq?: number): Promise<void> {
  const url = process.env.JETSTREAM_URL;
  if (!url) {
    throw new Error("JETSTREAM_URL이 설정되지 않았습니다 (.env 확인)");
  }
  toSdkHost(url); // 주소가 잘못되면 시작 단계에서 실패시킨다

  const apiKey = process.env.JETSTREAM_API_KEY || undefined;
  if (replayAfterSeq !== undefined && !apiKey) {
    throw new Error("복구에는 JETSTREAM_API_KEY가 필요합니다 (.env 확인)");
  }
  console.log(`[collector] 시작${apiKey ? "" : " (API 키 없음: 보존 범위를 벗어나면 Replay 없이 멈춘다)"}`);
  return runCollector({ db: defaultDb, url, signal, status: collectorStatus, apiKey, replayAfterSeq, batch: COLLECTOR_BATCH, catchUp: COLLECTOR_CATCH_UP })
    .then((stop) => {
      if (stop === "aborted") console.log("[collector] 중지됨");
      else if (stop === "cursor_too_old") console.error("[collector] 수집 중지 (Replay 필요)");
      else if (stop === "rejected") console.error("[collector] 수집 중지 (연결 거절)");
      else console.error("[collector] 수집 중지 (아카이브 반복 실패)");
    })
    .catch((error) => {
      // runCollector는 위 경우들 말고는 끝나지 않는다. 혹시 던지면 남기고 상태를 error로 (7단계 판단 4).
      console.error("[collector] 수집 루프 종료(예상하지 못한 오류):", error);
      collectorStatus.stopped("error", null);
    });
}
