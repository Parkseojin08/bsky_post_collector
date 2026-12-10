import type { LiveTransport } from "@bsky/jetstream";
import { sql } from "drizzle-orm";
import { db as defaultDb } from "../db/client";
import { posts } from "../db/schema";
import { handleEvent, handleMalformed, handleServerError, type Db } from "./handle-event";
import { runJetstream, toSdkHost, type JetstreamEvent, type JetstreamHandlers } from "./jetstream";
import { runArchive, type ArchiveOptions } from "./replay";

// 수집기 진입점: 시작, 재시작, 재연결 (5단계).
// - 시작 지점은 posts의 가장 큰 seq. posts가 비어 있으면 seq 없이 (현재 시점부터).
// - 같은 프로세스 안의 재연결(네트워크 끊김, 서버 1000 종료, 5xx)은 SDK가 마지막으로 넘긴 seq부터 스스로 한다 (5단계 판단 1).
// - live()가 끝나거나 예외를 던지면 수집이 멈춘 것으로 보고, 기다린 뒤 posts의 가장 큰 seq를 다시 읽어 다시 연결한다 (판단 3).
// - 연결이 4xx로 거절되면 다시 연결하지 않고 멈춘다 (판단 4). 단, seq를 보내고 400이면(보존 범위 밖)
//   API 키가 있을 때 그 seq 다음부터 아카이브에서 받은 뒤 실시간으로 넘어간다 (7단계 판단 1). 키가 없으면 멈춘다.
//   예외: 408·425·429는 ws-client가 "기다리면 풀리는 거절"로 보고 SDK 안에서 스스로 계속 다시 연결해 여기까지 오지 않는다 (판단 4 예외).

const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;

const SKIP_SUMMARY_MS = 60_000;

/**
 * 넘긴 이벤트(errors에 남기지 않는 것)를 이유별로 세고, 1분마다 한 줄로 요약해 로그로 남긴다 (7단계 이후 결정, B안).
 * 타이머를 쓰지 않고 이벤트를 처리할 때마다 1분이 지났는지 본다. 끝날 때 flush()로 남은 것을 남긴다.
 */
export class SkipSummary {
  #counts = new Map<string, number>();
  #since: number;

  constructor(
    private readonly log: (line: string) => void = (line) => console.log(line),
    private readonly now: () => number = Date.now,
  ) {
    this.#since = now();
  }

  add(reason: string): void {
    this.#counts.set(reason, (this.#counts.get(reason) ?? 0) + 1);
  }

  /** 1분이 지났으면 요약을 남긴다. */
  tick(): void {
    if (this.now() - this.#since >= SKIP_SUMMARY_MS) this.flush();
  }

  flush(): void {
    if (this.#counts.size > 0) {
      const parts = [...this.#counts].map(([reason, n]) => `${reason} ${n}`);
      this.log(`[collector] 넘긴 이벤트: ${parts.join(", ")}`);
    }
    this.#counts.clear();
    this.#since = this.now();
  }
}

/** 묶음 처리 설정 (CLAUDE.md 묶음 처리 결정). */
export interface BatchOptions {
  /** 한 트랜잭션에 넣을 최대 이벤트 수. 1이면 묶지 않는다 (이전 방식, 테스트 기본값). */
  size: number;
  /** 첫 이벤트를 받은 뒤 이 시간이 지나면 다 차지 않아도 처리한다 (ms). */
  maxWaitMs: number;
}

/** 수집기가 쓰는 묶음 설정: 200건 또는 100ms. */
export const COLLECTOR_BATCH: BatchOptions = { size: 200, maxWaitMs: 100 };

/**
 * 뒤처지면 앞선 위치로 건너뛰기 (CLAUDE.md 건너뛰기 결정, A안).
 * 실시간 연결 중 intervalMs마다 posts의 가장 큰 seq(= 가장 앞선 수집기가 처리한 곳)를 읽어,
 * 내가 처리한 seq보다 maxGap 넘게 앞서 있으면 지금 연결을 끊고 그 seq부터 다시 연결한다.
 * 건너뛴 구간은 앞선 수집기가 이미 처리했으므로 빠지는 데이터가 없다 (Jetstream 최신으로 건너뛰지 않는 이유).
 * 수집기가 하나면 자기가 가장 앞서 있어 건너뛸 일이 없다.
 */
export interface CatchUpOptions {
  maxGap: number;
  intervalMs: number;
}

/** 수집기가 쓰는 건너뛰기 설정: seq 차이 50만, 30초마다 확인. */
export const COLLECTOR_CATCH_UP: CatchUpOptions = { maxGap: 500_000, intervalMs: 30_000 };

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

/** 아카이브(Replay)가 같은 지점에서 이만큼 연속으로 실패하면 멈춘다 (7단계, Claude가 정함·사용자 위임). */
const ARCHIVE_MAX_FAILURES = 5;

/**
 * 아카이브 요청이 4xx로 거절된 상태 코드 (예: 키 오류 401, XrpcAuthenticationError.status). 없으면 undefined.
 * 408·425·429는 기다리면 풀리는 거절이라 제외한다 (5단계 판단 4 예외와 같은 기준).
 */
export function archiveRejectStatus(error: unknown): number | undefined {
  let current: unknown = error;
  for (let depth = 0; current instanceof Error && depth < 5; depth++) {
    const status = (current as { status?: unknown }).status;
    if (typeof status === "number" && status >= 400 && status < 500 && ![408, 425, 429].includes(status)) return status;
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
export type CollectorStop = "aborted" | "cursor_too_old" | "rejected" | "error";

/** 수집기 상태 (GET /status, 6단계 판단 2, 7단계 판단 4). */
export interface CollectorStatus {
  state: "running" | "stopped";
  /** 수집 중일 때의 단계: 아카이브에서 받는 중 / 실시간 / 다시 연결을 기다리는 중. 멈추면 null. */
  phase: "replay" | "live" | "reconnecting" | null;
  /** 멈춘 이유. 수집 중이면 null. 중지(abort)로 끝나면 state만 stopped. error는 예상하지 못한 종료. */
  stop_reason: "cursor_too_old" | "rejected" | "error" | null;
  /** 4xx 거절일 때만 그 상태 코드. */
  status_code: number | null;
  /** 이 프로세스가 마지막으로 처리한 이벤트의 seq. 없으면 null. */
  last_seq: number | null;
  /** 마지막으로 이벤트를 처리한 시각 (ISO). 없으면 null. */
  last_event_at: string | null;
  /**
   * 마지막으로 처리한 이벤트 자체의 시각 (Jetstream v2 이벤트의 time, ISO). 없거나 해석할 수 없으면 null.
   * 지금 시각과의 차이가 실시간보다 얼마나 늦었는지다 (last_event_at은 처리한 시각이라 늦음을 알 수 없다).
   */
  last_event_time: string | null;
}

/** 수집기 상태를 기록한다. 수집기는 쓰고, API는 snapshot()으로 읽는다. */
export class StatusTracker {
  #status: CollectorStatus = {
    state: "running",
    phase: null,
    stop_reason: null,
    status_code: null,
    last_seq: null,
    last_event_at: null,
    last_event_time: null,
  };

  phase(phase: CollectorStatus["phase"]): void {
    this.#status.phase = phase;
  }

  processed(seq: number, at: Date = new Date(), eventTime: string | null = null): void {
    this.#status.last_seq = seq;
    this.#status.last_event_at = at.toISOString();
    const t = eventTime === null ? NaN : Date.parse(eventTime);
    this.#status.last_event_time = Number.isNaN(t) ? null : new Date(t).toISOString();
  }

  running(): void {
    this.#status.state = "running";
    this.#status.stop_reason = null;
    this.#status.status_code = null;
  }

  stopped(reason: CollectorStatus["stop_reason"], statusCode: number | null): void {
    this.#status.state = "stopped";
    this.#status.phase = null;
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
}

/**
 * 수집 루프. 중지(abort)되거나 4xx로 거절되면 끝난다. 그 밖에는 계속 다시 연결한다.
 * 반환값: 끝난 이유.
 */
export async function runCollector(options: CollectorOptions): Promise<CollectorStop> {
  const { db, url, signal } = options;
  const backoff = options.backoff ?? backoffMs;
  const skips = new SkipSummary();
  const { drain, ...handlers } = createHandlers(db, skips, options.batch);
  const status = options.status;
  let attempt = 0;
  // 아카이브에서 받을 시작점 (있으면 실시간 연결 전에 먼저 받는다)
  let replayFrom: number | undefined = options.replayAfterSeq;
  // 아카이브를 다 받은 뒤 실시간 연결에 쓸 시작 seq (한 번만 쓰고, 그 뒤로는 posts 최대 seq)
  let liveCursor: number | undefined;
  // 직전 아카이브가 앞으로 나아갔는지 (아카이브 직후 400이 또 오면 다시 받을지 멈출지 판단)
  let archiveProgressed = false;
  // 같은 지점에서 아카이브가 연속으로 실패한 횟수
  let archiveFailures = 0;
  const archive = options.archive ?? runArchive;
  status?.running();
  const stopWith = (stop: CollectorStop, statusCode: number | null = null): CollectorStop => {
    status?.stopped(stop === "aborted" ? null : stop, statusCode);
    return stop;
  };

  try {
    let liveConnection = 0;
    for (;;) {
      if (signal?.aborted) return stopWith("aborted");
      let received = false;

      // 7단계: 아카이브에서 받기 (복구, 또는 400으로 보존 범위를 벗어났을 때)
      if (replayFrom !== undefined) {
        status?.phase("replay");
        console.log(`[replay] seq ${replayFrom} 다음부터 아카이브에서 받는다`);
        try {
          const lastSeq = await archive({
            url,
            apiKey: options.apiKey ?? "",
            afterSeq: replayFrom,
            signal,
            onEvent: async (event, raw, receivedAt) => {
              received = true;
              await handlers.onEvent(event, raw, receivedAt);
              status?.processed(event.seq, new Date(), event.time);
            },
            onProgress: (count, seq) => console.log(`[replay] ${count}건 처리 (seq ${seq})`),
          });
          await drain();
          if (signal?.aborted) return stopWith("aborted");
          archiveProgressed = lastSeq > replayFrom;
          archiveFailures = 0;
          console.log(`[replay] 아카이브 끝까지 받음 (마지막 seq ${lastSeq}). 실시간 연결로 넘어간다`);
          liveCursor = lastSeq;
          replayFrom = undefined;
          attempt = 0;
          continue;
        } catch (error) {
          if (signal?.aborted) return stopWith("aborted");
          await drain();
          // 아카이브가 4xx로 거절(키 오류 등)하면 다시 해도 같으므로 멈춘다 (7단계, Claude가 정함·사용자 위임).
          const rejected = archiveRejectStatus(error);
          if (rejected !== undefined) {
            console.error(`[replay] 아카이브 요청 거절(HTTP ${rejected}). 수집을 멈춘다.`, String(error));
            return stopWith("rejected", rejected);
          }
          console.error("[replay] 아카이브 받기 실패:", error);
          // 다시 시도할 때는 그 사이 저장된 posts 최대 seq부터 (비어 있으면 처음 시작점 그대로)
          const before: number = replayFrom ?? 0;
          const next: number = (await loadStartSeq(db).catch(() => undefined)) ?? before;
          replayFrom = next;
          // 앞으로 나아가지 못한 채 같은 곳에서 계속 실패하면(깨진 블록 등) 멈춘다.
          archiveFailures = next > before ? 1 : archiveFailures + 1;
          if (archiveFailures >= ARCHIVE_MAX_FAILURES) {
            console.error(`[replay] 같은 지점(seq ${next})에서 ${archiveFailures}번 연속 실패. 수집을 멈춘다.`);
            return stopWith("error");
          }
          if (next > before) attempt = 0;
          const wait = backoff(attempt++);
          console.warn(`[replay] ${wait / 1000}초 뒤 다시 시도`);
          status?.phase("reconnecting");
          await sleep(wait, signal);
          continue;
        }
      }

      let startSeq: number | undefined;
      const afterArchive = liveCursor !== undefined;
      // 이 연결만 끊는 신호 (건너뛰기). 수집 중지(signal)도 그대로 따른다.
      const connection = new AbortController();
      const stopConnection = () => connection.abort();
      signal?.addEventListener("abort", stopConnection, { once: true });
      // 이 연결에서 마지막으로 넘겨받은 seq (없으면 시작 seq)
      let lastSeq: number | undefined;
      let jumpTo: number | undefined;
      let checking = false;
      const catchUp = options.catchUp;
      const checkTimer = catchUp
        ? setInterval(async () => {
            if (checking || jumpTo !== undefined) return;
            const mine = lastSeq ?? startSeq;
            if (mine === undefined) return;
            checking = true;
            try {
              const leader = await loadStartSeq(db);
              if (leader !== undefined && leader - mine > catchUp.maxGap && jumpTo === undefined) {
                jumpTo = leader;
                console.warn(`[collector] 앞선 위치보다 seq ${leader - mine} 뒤처져 건너뜀 (seq ${mine} → ${leader})`);
                connection.abort();
              }
            } catch (error) {
              console.warn("[collector] 앞선 위치 확인 실패:", error instanceof Error ? error.message : error);
            } finally {
              checking = false;
            }
          }, catchUp.intervalMs)
        : null;
      try {
        status?.phase("live");
        await runJetstream({
          url,
          signal: connection.signal,
          transport: options.transport?.(liveConnection++),
          // 시작 지점: 연결할 때마다 posts의 가장 큰 seq를 다시 읽는다. SDK는 live()에서 save를 부르지 않는다.
          cursor: {
            load: async () => {
              // 아카이브를 막 다 받았으면 그 마지막 seq부터, 아니면 posts 최대 seq부터
              startSeq = liveCursor ?? (await loadStartSeq(db));
              liveCursor = undefined;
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
        if (signal?.aborted) return stopWith("aborted");
        if (jumpTo === undefined) console.warn("[collector] 수집 루프가 끝남");
      } catch (error) {
        if (signal?.aborted) return stopWith("aborted");
        if (jumpTo !== undefined) {
          // 건너뛰려고 끊은 연결이 오류로 끝난 것. 아래에서 바로 다시 연결한다.
        } else {
          const httpStatus = rejectionStatus(error);
          // 5단계 판단 4: 4xx 거절은 다시 연결해도 같은 결과라 멈춘다 (7단계 전까지).
          if (httpStatus === 400 && startSeq !== undefined) {
            // 시작 seq가 서버 보존 범위(약 36시간)를 벗어남. 400 응답 본문은 SDK가 버려 CursorTooOld인지는 직접 볼 수 없다.
            // seq 없이 연결했는데 400이면 보존 범위 문제일 수 없으므로 아래 "rejected"로 간다 (설정 오류 가능성).
            // 아카이브를 받는 동안 36시간이 지나 실시간이 또 거절할 수 있다(큰 Replay). 그 아카이브가 앞으로 나아갔으면
            // 그 지점부터 다시 받고, 나아가지 못했을 때만 멈춘다 (반복 방지, 7단계 Claude가 정함·사용자 위임).
            if (options.apiKey && (!afterArchive || archiveProgressed)) {
              // 7단계 판단 1: API 키가 있으면 멈추지 않고 그 seq 다음부터 아카이브에서 받은 뒤 실시간으로 넘어간다.
              console.warn(`[collector] 연결 거절(HTTP 400): seq가 보존 범위를 벗어남 (시작 seq: ${startSeq}). 아카이브에서 받는다`);
              replayFrom = startSeq;
              continue;
            }
            // API 키가 없거나, 아카이브가 나아가지 못했는데도 거절되면(반복 방지) 멈춘다.
            console.error(
              `[collector] 연결 거절(HTTP 400): seq가 보존 범위를 벗어남, Replay 필요 (시작 seq: ${startSeq}${
                options.apiKey ? ", 아카이브를 받은 뒤에도 거절됨" : ", API 키 없음"
              }). 수집을 멈춘다.`,
            );
            return stopWith("cursor_too_old", 400);
          }
          if (httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500) {
            console.error(`[collector] 연결 거절(HTTP ${httpStatus}). 수집을 멈춘다.`, String(error));
            return stopWith("rejected", httpStatus);
          }
          console.error(`[collector] 수집 루프 오류${httpStatus ? ` (HTTP ${httpStatus})` : ""}:`, error);
        }
      } finally {
        if (checkTimer) clearInterval(checkTimer);
        signal?.removeEventListener("abort", stopConnection);
      }

      await drain();
      if (jumpTo !== undefined) {
        // 건너뛰기: 남은 묶음을 처리했으니 기다리지 않고 바로 다시 연결한다 (시작 seq는 posts 최대 seq를 다시 읽음).
        attempt = 0;
        continue;
      }
      if (received) attempt = 0;
      const wait = backoff(attempt++);
      console.warn(`[collector] ${wait / 1000}초 뒤 다시 연결`);
      status?.phase("reconnecting");
      await sleep(wait, signal);
    }
  } finally {
    await drain(); // 남은 errors 기록을 마치고 끝낸다
    skips.flush(); // 남은 넘김 요약
  }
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
