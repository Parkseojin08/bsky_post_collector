import { runJetstream, toSdkHost } from "./jetstream";

// 수집기 진입점. 3단계: 받은 이벤트 원문을 콘솔에 출력한다.
// 재시작 지점(5단계), 이벤트 처리(4단계)는 이후 단계에서 채운다.
// 반환값: 수집 루프가 끝날 때 resolve되는 Promise (종료 시 기다리는 용도).
export function startCollector(signal?: AbortSignal): Promise<void> {
  const url = process.env.JETSTREAM_URL;
  if (!url) {
    throw new Error("JETSTREAM_URL이 설정되지 않았습니다 (.env 확인)");
  }
  toSdkHost(url); // 주소가 잘못되면 시작 단계에서 실패시킨다

  console.log("[collector] 시작");
  return runJetstream({
    url,
    signal,
    onEvent: (_event, raw) => console.log(raw),
    onMalformed: (error, raw) => console.error("[collector] 해석 실패:", error.message, raw),
    onServerError: (error) => console.error("[collector] 서버 오류 프레임:", error.message),
    onInfo: (info) => console.log("[collector] info:", info.name, info.message ?? ""),
    onReconnect: (error, attempt) => console.warn("[collector] 재연결", attempt, String(error)),
  }).catch((error) => {
    // 재연결로 복구되지 않는 오류. 5단계(재시작)에서 처리 방식을 정한다.
    if (signal?.aborted) {
      console.log("[collector] 중지됨");
      return;
    }
    console.error("[collector] 연결 종료(치명적 오류):", error);
  });
}
