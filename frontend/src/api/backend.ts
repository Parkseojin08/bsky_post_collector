// 조회 API 클라이언트 (docs/벡엔드 API 설계서). 요청은 /api/* 로 보내고, Vite 개발 서버가 백엔드로 넘긴다.
// 응답 타입은 backend/src/api/posts.ts, backend/src/collector/index.ts(CollectorStatus)와 같다.

/** 글의 type·status 값 (백엔드 DB enum과 같음). 목록 탭의 필터 선택지로도 쓴다. */
export const POST_TYPES = ["create", "update", "delete"] as const;
export const POST_STATUSES = ["existing", "delete", "account_deleted"] as const;
export type PostType = (typeof POST_TYPES)[number];
export type PostStatus = (typeof POST_STATUSES)[number];

/** 게시글 항목 (API 설계서 3장). seq는 응답에 없다. 시각은 ISO 문자열. */
export interface Post {
  uri: string;
  did: string;
  /** 게시글 record 전체 (text, createdAt, langs, embed 등) */
  record: Record<string, unknown>;
  created_at: string;
  updated_at: string | null;
  type: PostType;
  status: PostStatus;
}

export interface PostPage {
  posts: Post[];
  /** 다음 페이지 위치. 마지막 페이지면 null */
  cursor: string | null;
}

/** 수집기 상태 (API 설계서 6장). */
export interface CollectorStatus {
  state: "running" | "stopped";
  phase: "replay" | "live" | "reconnecting" | null;
  stop_reason: "cursor_too_old" | "rejected" | "error" | null;
  status_code: number | null;
  last_seq: number | null;
  last_event_at: string | null;
  /** 마지막으로 처리한 이벤트 자체의 시각. 지금과의 차이가 실시간보다 늦은 정도 */
  last_event_time: string | null;
}

export interface PostFilter {
  did?: string;
  status?: PostStatus;
  type?: PostType;
  /** 검색어. 본문과 링크 카드 제목의 부분 일치 (1~100자) */
  q?: string;
  /** 사진이 붙은 글만 */
  hasImage?: boolean;
  /** 언어 (record.langs). "en"은 "en-US"도 포함 */
  lang?: string;
  /** 작성 시각 범위: since 이상, until 미만 (ISO 8601, 시간대 포함) */
  since?: string;
  until?: string;
  /** 1~100, 없으면 백엔드 기본 50 */
  limit?: number;
}

/** API 오류. status는 HTTP 상태 코드 (400, 404, 500, 또는 연결 실패 시 0). message는 응답의 error 값. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

const BASE = "/api";

/** offlineMessage: 서버에 닿지 못했을 때(status 0)의 문구. 조회 API와 수집기는 따로 실행되므로 다르게 쓴다. */
async function request<T>(
  path: string,
  signal?: AbortSignal,
  offlineMessage = "조회 API에 연결할 수 없습니다",
  method: "GET" | "POST" = "GET",
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(BASE + path, { signal, method });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new ApiError(0, offlineMessage);
  }
  if (!res.ok) {
    // 백엔드 오류 본문은 {"error": "..."} (API 설계서 4장). 프록시 오류 등으로 JSON이 아니면 상태 코드만 쓴다.
    let message: string | null = null;
    try {
      const body = (await res.json()) as { error?: unknown };
      if (typeof body.error === "string") message = body.error;
    } catch {
      // JSON이 아님
    }
    // 서버가 꺼져 있으면 Vite 프록시가 본문 없이 502·504 등을 돌려준다. 연결 실패로 다룬다.
    if (message === null && res.status >= 502 && res.status <= 504) throw new ApiError(0, offlineMessage);
    throw new ApiError(res.status, message ?? `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

/** 목록 조회. cursor는 이전 응답의 cursor (다음 페이지). */
export function getPosts(filter: PostFilter = {}, cursor?: string | null, signal?: AbortSignal): Promise<PostPage> {
  const params = new URLSearchParams();
  if (filter.did) params.set("did", filter.did);
  if (filter.status) params.set("status", filter.status);
  if (filter.type) params.set("type", filter.type);
  if (filter.q) params.set("q", filter.q);
  if (filter.hasImage) params.set("has_image", "true");
  if (filter.lang) params.set("lang", filter.lang);
  if (filter.since) params.set("since", filter.since);
  if (filter.until) params.set("until", filter.until);
  if (filter.limit !== undefined) params.set("limit", String(filter.limit));
  if (cursor) params.set("cursor", cursor);
  const query = params.toString();
  return request<PostPage>(`/posts${query ? `?${query}` : ""}`, signal);
}

/** 단건 조회. 없으면 ApiError(404). */
export function getPost(uri: string, signal?: AbortSignal): Promise<Post> {
  return request<Post>(`/posts?uri=${encodeURIComponent(uri)}`, signal);
}

declare const __COLLECTOR_PORTS__: number[];

/** 화면이 보는 수집기 포트 목록 (루트 .env PORT_COLLECTORS, vite.config.ts가 넣는다). */
export const COLLECTOR_PORTS: readonly number[] = __COLLECTOR_PORTS__;

/** 수집기 하나의 상태. 수집기는 프로세스마다 자기 포트로 /status를 연다 (bun run collector --port N). 꺼져 있으면 ApiError(0). */
export function getCollectorStatus(port: number, signal?: AbortSignal): Promise<CollectorStatus> {
  return request<CollectorStatus>(`/collectors/${port}/status`, signal, "수집기에 연결할 수 없습니다");
}

declare const __SUPERVISOR_ENABLED__: boolean;

/** 관리 창구(루트 .env PORT_SUPERVISOR)를 쓰는지. 없으면 화면에서 켜고 끌 수 없다. */
export const SUPERVISOR_ENABLED: boolean = __SUPERVISOR_ENABLED__;

/** 관리 창구가 보여 주는 수집기 하나 (bun run collectors가 띄운 프로세스). */
export interface ManagedCollector {
  port: number;
  running: boolean;
  stopping: boolean;
  pid: number | null;
  started_at: string | null;
}

const SUPERVISOR_OFFLINE = "관리 창구(bun run collectors)에 연결할 수 없습니다";

/** 관리 창구의 수집기 목록. */
export async function getManagedCollectors(signal?: AbortSignal): Promise<ManagedCollector[]> {
  const body = await request<{ collectors: ManagedCollector[] }>("/supervisor/collectors", signal, SUPERVISOR_OFFLINE);
  return body.collectors;
}

/** 수집기 켜기·끄기. 끄기는 수집기가 정리하며 끝날 때까지(최대 10초) 기다린다. */
export function controlCollector(port: number, action: "start" | "stop"): Promise<unknown> {
  return request(`/supervisor/collectors/${port}/${action}`, undefined, SUPERVISOR_OFFLINE, "POST");
}
