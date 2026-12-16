import {
  Jetstream,
  XrpcSubscriptionError,
  websocketTransport,
  type CursorStore,
  type LiveTransport,
  type RawEvent,
} from "@bsky/jetstream";

// Jetstream v2 실시간 연결 (공식 SDK @bsky/jetstream의 live()).
// SDK는 프레임을 해석해 { kind, commit } 모양으로 바꿔 주고 원문은 넘기지 않는다.
// 설계(errors.raw에 받은 원문 저장)를 지키기 위해, transport를 감싸 SDK가 해석하기 직전의 원문을 붙잡아 둔다.
// SDK(1.0.0) live 경로는 프레임 하나를 꺼내면 바로 해석하고, 실패하면 다음 프레임을 꺼내기 전에 onError를 부른다.
// 이벤트도 지연 실행(async generator)이라 한 프레임씩 넘어온다. 그래서 그 시점의 lastRaw가 해당 프레임의 원문이다.
// 이 전제는 live에만 맞다. replay/snapshot(7단계)에는 쓸 수 없다. SDK를 올리면 가짜 transport 테스트로 다시 확인한다.

export const COLLECTION = "app.bsky.feed.post";
/** 받는 이벤트 종류 (실시간과 아카이브가 같이 쓴다). */
export const KINDS = ["commit", "account"] as const;

export type JetstreamEvent = RawEvent;

export interface JetstreamHandlers {
  /** 정상 해석된 이벤트. raw는 서버가 보낸 원문 문자열. */
  onEvent: (event: JetstreamEvent, raw: string, receivedAt: Date) => Promise<void> | void;
  /** SDK가 해석에 실패해 건너뛴 프레임. raw는 실패한 프레임 원문(알 수 없으면 null). SDK가 기다리지 않으므로 동기로 처리한다. */
  onMalformed?: (error: Error, raw: string | null, receivedAt: Date) => void;
  /** 서버가 보낸 오류 프레임($type: error, 예: ConsumerTooSlow). 형식 오류가 아니다. raw는 그 프레임 원문. SDK가 기다리지 않으므로 동기로 처리한다. */
  onServerError?: (error: XrpcSubscriptionError, raw: string | null, receivedAt: Date) => void;
  /** seq 없는 서버 알림(#info). */
  onInfo?: (info: { name: string; message?: string }) => void;
  /** 재연결 시도 알림. transport를 직접 넣으면 불리지 않는다. */
  onReconnect?: (error: unknown, attempt: number) => void;
}

export interface JetstreamOptions extends JetstreamHandlers {
  /** 접속 주소 (.env JETSTREAM_URL). 경로는 SDK가 붙이므로 프로토콜과 호스트만 쓴다. */
  url: string;
  /** 시작 지점. 없으면 현재 시점부터 (5단계에서 posts 최대 seq를 넘긴다). */
  cursor?: CursorStore;
  signal?: AbortSignal;
  /** 프레임을 받아 오는 transport. 기본은 SDK의 websocketTransport (테스트에서 가짜 transport를 넣을 때만 지정). */
  transport?: LiveTransport;
}

/** JETSTREAM_URL을 SDK가 받는 http(s) 호스트 주소로 바꾼다. 잘못된 주소면 예외. */
export function toSdkHost(url: string): string {
  const u = new URL(url);
  const protocol = { "wss:": "https:", "ws:": "http:", "https:": "https:", "http:": "http:" }[u.protocol];
  if (!protocol) {
    throw new Error(`JETSTREAM_URL 프로토콜이 올바르지 않습니다: ${u.protocol}`);
  }
  return `${protocol}//${u.host}`;
}

function toText(chunk: Uint8Array | string): string {
  return typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
}

export async function runJetstream(options: JetstreamOptions): Promise<void> {
  const host = toSdkHost(options.url);
  let lastRaw: string | null = null;
  let lastReceivedAt = new Date();

  const inner =
    options.transport ??
    websocketTransport({
      onReconnect: (error, { attempt }) => options.onReconnect?.(error, attempt),
    });
  const capturing: LiveTransport = {
    async *stream(getUrl, signal, opts) {
      for await (const chunk of inner.stream(getUrl, signal, opts)) {
        lastRaw = toText(chunk);
        lastReceivedAt = new Date();
        yield chunk;
      }
    },
  };

  const jetstream = new Jetstream(host);
  for await (const event of jetstream.live({
    collections: [COLLECTION],
    kinds: [...KINDS],
    raw: true,
    cursor: options.cursor,
    signal: options.signal,
    liveTransport: capturing,
    onError: (error) => {
      if (error instanceof XrpcSubscriptionError) {
        options.onServerError?.(error, lastRaw, lastReceivedAt);
        return;
      }
      options.onMalformed?.(error, lastRaw, lastReceivedAt);
    },
    onInfo: (info) => options.onInfo?.(info),
  })) {
    if (lastRaw === null) {
      // 전제가 깨진 경우. 가짜 원문으로 대신하지 않는다.
      throw new Error(`원문을 붙잡지 못했습니다 (seq=${event.seq})`);
    }
    await options.onEvent(event, lastRaw, lastReceivedAt);
  }
}
