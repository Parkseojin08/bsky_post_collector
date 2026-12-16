// 수집기 상태 (GET /status): 수집기가 기록하고 상태 서버가 snapshot()으로 읽는다.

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
