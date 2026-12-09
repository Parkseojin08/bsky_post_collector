import type { LiveTransport } from "@bsky/jetstream";
import { sql } from "drizzle-orm";
import { db as defaultDb } from "../db/client";
import { posts } from "../db/schema";
import { handleEvent, handleMalformed, handleServerError, type Db } from "./handle-event";
import { runJetstream, toSdkHost, type JetstreamHandlers } from "./jetstream";

// 수집기 진입점: 시작, 재시작, 재연결 (5단계).
// - 시작 지점은 posts의 가장 큰 seq. posts가 비어 있으면 seq 없이 (현재 시점부터).
// - 같은 프로세스 안의 재연결(네트워크 끊김, 서버 1000 종료, 5xx)은 SDK가 마지막으로 넘긴 seq부터 스스로 한다 (5단계 판단 1).
// - live()가 끝나거나 예외를 던지면 수집이 멈춘 것으로 보고, 기다린 뒤 posts의 가장 큰 seq를 다시 읽어 다시 연결한다 (판단 3).
// - 연결이 4xx로 거절되면 다시 연결하지 않고 멈춘다. seq를 보내고 400이면 Replay 필요로 남긴다 (판단 4, 7단계 전까지).
//   예외: 408·425·429는 ws-client가 "기다리면 풀리는 거절"로 보고 SDK 안에서 스스로 계속 다시 연결해 여기까지 오지 않는다 (판단 4 예외).

const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;

/**
 * runJetstream에 넘길 처리 함수들. 테스트에서 같은 연결 방식을 쓰기 위해 따로 뺐다.
 * SDK는 onMalformed·onServerError를 기다리지 않는다. 그 기록을 체인에 이어 두고,
 * 다음 이벤트를 처리하기 전에 기다려서 한 번에 하나씩, 받은 순서대로 처리한다 (4-2 판단 6).
 * drain(): 아직 끝나지 않은 기록을 기다린다 (수집 루프가 끝날 때).
 */
export function createHandlers(db: Db): Pick<JetstreamHandlers, "onEvent" | "onMalformed" | "onServerError"> & {
  drain: () => Promise<void>;
} {
  let pending: Promise<unknown> = Promise.resolve();
  const enqueue = (task: () => Promise<unknown>) => {
    pending = pending.then(task).catch((error) => console.error("[collector] 처리 실패:", error));
  };

  return {
    onEvent: async (event, raw, receivedAt) => {
      await pending;
      try {
        await handleEvent(db, event, raw, receivedAt);
      } catch (error) {
        // handleEvent는 예외를 던지지 않도록 만들었다. 혹시 던지면 남기고 다음 이벤트로 (4-4 판단 2).
        console.error("[collector] 처리 실패:", error);
      }
    },
    onMalformed: (error, raw, receivedAt) => {
      // raw가 null인 경우는 첫 프레임 전에 SDK 오류가 난 경우뿐이다 (실제로는 생기지 않음). errors.raw는 비울 수 없어 빈 문자열.
      enqueue(() => handleMalformed(db, error, raw ?? "", receivedAt));
    },
    onServerError: (error, raw, receivedAt) => {
      console.error("[collector] 서버 오류 프레임:", error.error, error.message);
      enqueue(() => handleServerError(db, error, raw ?? "", receivedAt));
    },
    drain: async () => {
      await pending;
    },
  };
}

/** posts의 가장 큰 seq. 비어 있으면 undefined (현재 시점부터 받는다). */
export async function loadStartSeq(db: Pick<Db, "select">): Promise<number | undefined> {
  const [row] = await db.select({ max: sql<string | null>`max(${posts.seq})` }).from(posts);
  return row?.max == null ? undefined : Number(row.max);
}

/**
 * 연결 거절(WebSocket 업그레이드 거절)의 HTTP 상태 코드. 없으면 undefined.
 * 지금 쓰는 ws-client(0.2)는 UnexpectedResponseError를 던진다: status 속성에 코드,
 * message는 "Unexpected server response to the WebSocket upgrade: 400 Bad Request". 응답 본문(CursorTooOld 등)은 남지 않는다.
 * ws-client는 직접 의존성이 아니라 instanceof 대신 이름·속성으로 확인하고, 옛 형식("Unexpected server response: 400")도 읽는다.
 * 감싼 오류(cause)를 따라가며 찾는다.
 */
export function rejectionStatus(error: unknown): number | undefined {
  let current: unknown = error;
  for (let depth = 0; current instanceof Error && depth < 5; depth++) {
    const status = (current as { status?: unknown }).status;
    if (current.name === "UnexpectedResponseError" || current.constructor.name === "UnexpectedResponseError") {
      if (typeof status === "number") return status;
    }
    // 메시지 맨 앞에 있을 때만 본다. CloseError 메시지("WebSocket closed (코드): 이유")의 이유 문자열에 섞여 있어도 잘못 읽지 않게 한다.
    const match = /^Unexpected server response(?: to the WebSocket upgrade)?: (\d{3})/.exec(current.message);
    if (match) return Number(match[1]);
    current = current.cause;
  }
  return undefined;
}

/** n번째(0부터) 재연결 대기 시간: 1초, 2초, 4초 ... 최대 60초 (5단계 판단 3). */
export function backoffMs(attempt: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_MAX_MS);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** 끝난 이유: 중지(abort), seq를 보내고 400 거절(Replay 필요), 그 밖의 4xx 거절(seq 없이 받은 400 포함). */
export type CollectorStop = "aborted" | "cursor_too_old" | "rejected";

/** 수집기 상태 (GET /status, 6단계 판단 2). */
export interface CollectorStatus {
  state: "running" | "stopped";
  /** 멈춘 이유. 수집 중이면 null. 중지(abort)로 끝나면 state만 stopped. */
  stop_reason: "cursor_too_old" | "rejected" | null;
  /** 4xx 거절일 때만 그 상태 코드. */
  status_code: number | null;
  /** 이 프로세스가 마지막으로 처리한 이벤트의 seq. 없으면 null. */
  last_seq: number | null;
  /** 마지막으로 이벤트를 처리한 시각 (ISO). 없으면 null. */
  last_event_at: string | null;
}

/** 수집기 상태를 기록한다. 수집기는 쓰고, API는 snapshot()으로 읽는다. */
export class StatusTracker {
  #status: CollectorStatus = { state: "running", stop_reason: null, status_code: null, last_seq: null, last_event_at: null };

  processed(seq: number, at: Date = new Date()): void {
    this.#status.last_seq = seq;
    this.#status.last_event_at = at.toISOString();
  }

  running(): void {
    this.#status.state = "running";
    this.#status.stop_reason = null;
    this.#status.status_code = null;
  }

  stopped(reason: CollectorStatus["stop_reason"], statusCode: number | null): void {
    this.#status.state = "stopped";
    this.#status.stop_reason = reason;
    this.#status.status_code = statusCode;
  }

  snapshot(): CollectorStatus {
    return { ...this.#status };
  }
}

/** 이 프로세스의 수집기 상태 (startCollector가 쓰고 API가 읽는다). */
export const collectorStatus = new StatusTracker();

export interface CollectorOptions {
  db: Db;
  url: string;
  signal?: AbortSignal;
  /** 상태 기록 (없으면 기록하지 않음). */
  status?: StatusTracker;
  /** 테스트에서 가짜 transport를 넣을 때만. 연결할 때마다 새로 받는다 (연결 번호, 0부터). */
  transport?: (connection: number) => LiveTransport;
  /** 대기 시간 계산 (테스트에서 줄일 때만). */
  backoff?: (attempt: number) => number;
}

/**
 * 수집 루프. 중지(abort)되거나 4xx로 거절되면 끝난다. 그 밖에는 계속 다시 연결한다.
 * 반환값: 끝난 이유.
 */
export async function runCollector(options: CollectorOptions): Promise<CollectorStop> {
  const { db, url, signal } = options;
  const backoff = options.backoff ?? backoffMs;
  const { drain, ...handlers } = createHandlers(db);
  const status = options.status;
  let attempt = 0;
  status?.running();
  const stopWith = (stop: CollectorStop, statusCode: number | null = null): CollectorStop => {
    status?.stopped(stop === "aborted" ? null : stop, statusCode);
    return stop;
  };

  try {
    for (let connection = 0; ; connection++) {
      if (signal?.aborted) return stopWith("aborted");
      let received = false;
      let startSeq: number | undefined;
      try {
        await runJetstream({
          url,
          signal,
          transport: options.transport?.(connection),
          // 시작 지점: 연결할 때마다 posts의 가장 큰 seq를 다시 읽는다. SDK는 live()에서 save를 부르지 않는다.
          cursor: {
            load: async () => {
              startSeq = await loadStartSeq(db);
              console.log(`[collector] 연결 (시작 seq: ${startSeq ?? "없음, 현재 시점부터"})`);
              return startSeq;
            },
            save: async () => {},
          },
          ...handlers,
          onEvent: async (event, raw, receivedAt) => {
            received = true;
            await handlers.onEvent(event, raw, receivedAt);
            status?.processed(event.seq);
          },
          onInfo: (info) => console.log("[collector] info:", info.name, info.message ?? ""),
          onReconnect: (error, n) => console.warn(`[collector] SDK 재연결 (${n}):`, String(error)),
        });
        if (signal?.aborted) return stopWith("aborted");
        console.warn("[collector] 수집 루프가 끝남");
      } catch (error) {
        if (signal?.aborted) return stopWith("aborted");
        const httpStatus = rejectionStatus(error);
        // 5단계 판단 4: 4xx 거절은 다시 연결해도 같은 결과라 멈춘다 (7단계 전까지).
        if (httpStatus === 400 && startSeq !== undefined) {
          // 시작 seq가 서버 보존 범위(약 36시간)를 벗어남. 400 응답 본문은 SDK가 버려 CursorTooOld인지는 직접 볼 수 없다.
          // seq 없이 연결했는데 400이면 보존 범위 문제일 수 없으므로 아래 "rejected"로 간다 (설정 오류 가능성).
          console.error(`[collector] 연결 거절(HTTP 400): seq가 보존 범위를 벗어남, Replay 필요 (시작 seq: ${startSeq ?? "없음"}). 수집을 멈춘다.`);
          return stopWith("cursor_too_old", 400);
        }
        if (httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500) {
          console.error(`[collector] 연결 거절(HTTP ${httpStatus}). 수집을 멈춘다.`, String(error));
          return stopWith("rejected", httpStatus);
        }
        console.error(`[collector] 수집 루프 오류${httpStatus ? ` (HTTP ${httpStatus})` : ""}:`, error);
      }

      await drain();
      if (received) attempt = 0;
      const wait = backoff(attempt++);
      console.warn(`[collector] ${wait / 1000}초 뒤 다시 연결`);
      await sleep(wait, signal);
    }
  } finally {
    await drain(); // 남은 errors 기록을 마치고 끝낸다
  }
}

/** 반환값: 수집 루프가 끝날 때 resolve되는 Promise (종료 시 기다리는 용도). */
export function startCollector(signal?: AbortSignal): Promise<void> {
  const url = process.env.JETSTREAM_URL;
  if (!url) {
    throw new Error("JETSTREAM_URL이 설정되지 않았습니다 (.env 확인)");
  }
  toSdkHost(url); // 주소가 잘못되면 시작 단계에서 실패시킨다

  console.log("[collector] 시작");
  return runCollector({ db: defaultDb, url, signal, status: collectorStatus })
    .then((stop) => {
      if (stop === "aborted") console.log("[collector] 중지됨");
      else if (stop === "cursor_too_old") console.error("[collector] 수집 중지 (Replay 필요, 7단계)");
      else console.error("[collector] 수집 중지 (연결 거절)");
    })
    .catch((error) => {
      // runCollector는 위 두 경우 말고는 끝나지 않는다. 혹시 던지면 남긴다.
      console.error("[collector] 수집 루프 종료(예상하지 못한 오류):", error);
    });
}
