// 여러 수집기의 상태 (PORT_COLLECTORS의 포트마다 GET /status). App이 5초마다 모두 다시 읽는다.
import type { CollectorStatus } from "../api/backend";

/**
 * 수집기 하나의 상태 조회 결과. fetchedAt은 마지막으로 성공한 시각, error는 마지막 시도의 오류.
 * offline: 그 포트의 수집기에 닿지 못함 (꺼져 있음). 이때도 목록·검색·상세는 조회 API로 동작한다.
 */
export interface CollectorSnapshot {
  port: number;
  status: CollectorStatus | null;
  fetchedAt: number | null;
  error: string | null;
  offline: boolean;
}

/** 화면에서 나누는 상태: 수집 중 / 멈춤 / 꺼짐 / 확인 불가(그 밖의 오류) / 처음 읽는 중 */
export type CollectorKind = "running" | "stopped" | "offline" | "error" | "loading";

/** 마지막 읽기가 실패했으면 이전 값(수집 중 등)이 아니라 실패를 기준으로 나눈다. */
export function collectorKind(s: CollectorSnapshot): CollectorKind {
  if (s.offline) return "offline";
  if (s.error) return "error";
  if (!s.status) return "loading";
  return s.status.state === "running" ? "running" : "stopped";
}

export const KIND_LABEL: Record<CollectorKind, string> = {
  running: "수집 중",
  stopped: "멈춤",
  offline: "꺼짐",
  error: "확인 불가",
  loading: "확인 중",
};

export const KIND_BADGE: Record<CollectorKind, string> = {
  running: "bg-emerald-100 text-emerald-800",
  stopped: "bg-rose-100 text-rose-800",
  offline: "bg-zinc-200 text-zinc-700",
  error: "bg-amber-100 text-amber-800",
  loading: "bg-zinc-100 text-zinc-600",
};

export function countKinds(list: CollectorSnapshot[]): Record<CollectorKind, number> {
  const counts: Record<CollectorKind, number> = { running: 0, stopped: 0, offline: 0, error: 0, loading: 0 };
  for (const s of list) counts[collectorKind(s)] += 1;
  return counts;
}
