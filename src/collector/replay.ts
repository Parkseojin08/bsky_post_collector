import { Jetstream, type RawEvent } from "@bsky/jetstream";
import { decode, lexToJson } from "@atproto/lex";
import { COLLECTION, toSdkHost, type JetstreamEvent, type JetstreamHandlers } from "./jetstream";

// 7단계: 아카이브(Replay)에서 지난 이벤트를 받는다 (docs/dev-steps/7단계, 이벤트 처리 명세서 1장).
// SDK의 snapshot()으로 afterSeq 다음부터 아카이브 끝(sealed tip)까지 받고, 그 뒤는 실시간 수집(runCollector)이 이어 받는다.
// replay()를 쓰지 않는 이유: 실시간 구간은 지금처럼 진짜 프레임 원문을 errors.raw에 남기기 위해서다.
//
// 아카이브의 record는 DAG-CBOR 바이트로 온다. lexToJson(decode())로 실시간 JSON과 같은 모양으로 바꿔 처리 코드에 넘긴다.
// 아카이브에는 이벤트 하나의 원문이 따로 없으므로(블록 단위로 압축된 CBOR), errors.raw에는 실시간 프레임과 같은 모양의 JSON을
// 다시 만들어 넣는다 (7단계 판단 3). 실제 원문이 아니라 다시 만든 값이다.

const KINDS = ["commit", "account"] as const;
const PAYLOAD_TYPE = "network.bsky.jetstream.subscribeEvents#";

/**
 * CBOR record를 JSON으로. 해석하지 못하면 null을 돌려준다 (7단계, Claude가 정함·사용자 위임):
 * null인 record는 원래 처리 경로의 형식 검사에서 "record 없음"으로 errors에 기록되고, did·seq·uri·type도 채워진다.
 */
function decodeRecord(bytes: Uint8Array): unknown {
  try {
    return lexToJson(decode(bytes));
  } catch {
    return null;
  }
}

/** 아카이브 이벤트를 실시간과 같은 모양(record는 JSON)으로 바꾸고, 실시간 프레임 모양의 원문을 다시 만든다. */
export function fromArchive(event: RawEvent): { event: JetstreamEvent; raw: string } {
  let converted: JetstreamEvent = event as JetstreamEvent;
  let payload: Record<string, unknown>;

  switch (event.kind) {
    case "commit": {
      const commit = event.commit;
      if (commit.operation === "delete") {
        payload = {
          operation: commit.operation,
          collection: commit.collection,
          rkey: commit.rkey,
          rev: commit.rev,
        };
      } else {
        const record = commit.record instanceof Uint8Array ? decodeRecord(commit.record) : commit.record;
        converted = { ...event, commit: { ...commit, record } } as JetstreamEvent;
        payload = {
          operation: commit.operation,
          collection: commit.collection,
          rkey: commit.rkey,
          rev: commit.rev,
          cid: commit.cid,
          record,
        };
      }
      break;
    }
    case "account":
      payload = { account: event.account };
      break;
    case "identity":
      payload = { identity: event.identity };
      break;
    case "sync":
      payload = { sync: event.sync };
      break;
  }

  const raw = JSON.stringify({
    $type: "message",
    payload: { $type: PAYLOAD_TYPE + event.kind, did: event.did, seq: event.seq, time: event.time, ...payload },
  });
  return { event: converted, raw };
}

export interface ArchiveOptions extends Pick<JetstreamHandlers, "onEvent"> {
  /** 접속 주소 (.env JETSTREAM_URL). */
  url: string;
  /** Replay용 API 키 (.env JETSTREAM_API_KEY). */
  apiKey: string;
  /** 이 seq 다음부터 받는다 (포함하지 않음). */
  afterSeq: number;
  signal?: AbortSignal;
  /** 테스트에서 SDK 대신 이벤트를 넣을 때만. */
  source?: (afterSeq: number, signal?: AbortSignal) => AsyncIterable<RawEvent>;
  /** 받은 이벤트 수 알림 (로그용). */
  onProgress?: (count: number, lastSeq: number) => void;
}

/**
 * 아카이브에서 afterSeq 다음부터 아카이브 끝까지 받아 처리한다. 반환값: 마지막으로 처리한 seq (없으면 afterSeq).
 * 내려받기 실패(DownloadError)는 SDK가 다시 계획해 이어 받는다. 그 밖의 오류는 그대로 던진다 (runCollector가 기다린 뒤 다시 시도).
 */
export async function runArchive(options: ArchiveOptions): Promise<number> {
  const { afterSeq, signal } = options;
  const source =
    options.source ??
    ((from: number, sig?: AbortSignal) => {
      const js = new Jetstream({ service: toSdkHost(options.url), apiKey: options.apiKey });
      return js.snapshot({
        collections: [COLLECTION],
        kinds: [...KINDS],
        afterSeq: from,
        raw: true,
        signal: sig,
        onError: (error) => console.warn("[replay] 내려받기 재시도:", String(error)),
      }) as AsyncIterable<RawEvent>;
    });

  let lastSeq = afterSeq;
  let count = 0;
  for await (const archived of source(afterSeq, signal)) {
    // SDK는 블록 하나를 통째로 넘긴다. 중지되면 블록의 남은 이벤트를 처리하지 않고 바로 끝낸다.
    if (signal?.aborted) break;
    const receivedAt = new Date();
    const converted = fromArchive(archived);
    await options.onEvent(converted.event, converted.raw, receivedAt);
    lastSeq = archived.seq;
    count += 1;
    if (count % 10_000 === 0) options.onProgress?.(count, lastSeq);
  }
  options.onProgress?.(count, lastSeq);
  return lastSeq;
}
