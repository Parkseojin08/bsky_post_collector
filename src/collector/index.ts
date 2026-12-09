import { db } from "../db/client";
import { handleEvent, handleMalformed, handleServerError, type Db } from "./handle-event";
import { runJetstream, toSdkHost, type JetstreamHandlers } from "./jetstream";

// 수집기 진입점. 4-4: 받은 이벤트를 판단 순서대로 처리해 posts·errors에 저장한다.
// 재시작 지점(5단계)은 이후 단계에서 채운다. 지금은 현재 시점부터 받는다.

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

/** 반환값: 수집 루프가 끝날 때 resolve되는 Promise (종료 시 기다리는 용도). */
export function startCollector(signal?: AbortSignal): Promise<void> {
  const url = process.env.JETSTREAM_URL;
  if (!url) {
    throw new Error("JETSTREAM_URL이 설정되지 않았습니다 (.env 확인)");
  }
  toSdkHost(url); // 주소가 잘못되면 시작 단계에서 실패시킨다

  const { drain, ...handlers } = createHandlers(db);
  console.log("[collector] 시작");
  return runJetstream({
    url,
    signal,
    ...handlers,
    onInfo: (info) => console.log("[collector] info:", info.name, info.message ?? ""),
    onReconnect: (error, attempt) => console.warn("[collector] 재연결", attempt, String(error)),
  })
    .catch((error) => {
      // 재연결로 복구되지 않는 오류. 5단계(재시작)에서 처리 방식을 정한다.
      if (signal?.aborted) {
        console.log("[collector] 중지됨");
        return;
      }
      console.error("[collector] 연결 종료(치명적 오류):", error);
    })
    .finally(drain); // 남은 errors 기록을 마치고 끝낸다
}
