// 재연결 판단 도우미: 거절 상태 코드 읽기, 대기 시간 (5단계 판단 3·4, 7단계).

const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;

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

/** 아카이브(Replay)가 나아가지 못한 채 같은 지점에서 이만큼(10분) 실패를 이어 가면 멈춘다 (2026-12-17 사용자 승인. 이전: 5번 연속 실패). */
export const ARCHIVE_GIVE_UP_MS = 10 * 60_000;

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

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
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
