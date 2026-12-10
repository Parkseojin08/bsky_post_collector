// 화면에서 같이 쓰는 작은 도우미: 시각 표시, 오류 문구, 배지 색.
import { ApiError, type CollectorStatus, type PostStatus, type PostType } from "../api/backend";

const pad = (n: number) => String(n).padStart(2, "0");

/** ISO 문자열을 로컬 시각 "YYYY-MM-DD HH:mm:ss"로. 해석하지 못하면 원문 그대로. */
export function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 좁은 화면용 짧은 시각: 올해면 "MM-DD HH:mm", 아니면 "YYYY-MM-DD". */
export function shortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  if (d.getFullYear() !== new Date().getFullYear()) return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** now 기준 "n초 전" 같은 상대 시각. 미래면 "n초 뒤". */
export function relativeTime(iso: string, now: number): string {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return "";
  const diff = Math.round((now - t) / 1000);
  const abs = Math.abs(diff);
  const suffix = diff >= 0 ? "전" : "뒤";
  if (abs < 60) return `${abs}초 ${suffix}`;
  if (abs < 3600) return `${Math.floor(abs / 60)}분 ${suffix}`;
  if (abs < 86400) return `${Math.floor(abs / 3600)}시간 ${suffix}`;
  return `${Math.floor(abs / 86400)}일 ${suffix}`;
}

/** API 오류를 화면 문구로. 연결 실패(status 0)는 message만. */
export function errorText(error: unknown): string {
  if (error instanceof ApiError) return error.status === 0 ? error.message : `${error.status} ${error.message}`;
  return String(error);
}

/** record.text. 문자열이 아니면 null. */
export function postText(record: Record<string, unknown>): string | null {
  return typeof record.text === "string" ? record.text : null;
}

export const STATUS_BADGE: Record<PostStatus, string> = {
  existing: "bg-emerald-100 text-emerald-800",
  delete: "bg-rose-100 text-rose-800",
  account_deleted: "bg-zinc-200 text-zinc-700",
};

export const TYPE_BADGE: Record<PostType, string> = {
  create: "bg-sky-100 text-sky-800",
  update: "bg-amber-100 text-amber-800",
  delete: "bg-rose-100 text-rose-800",
};

/** 머리글 배지용 짧은 단계 이름 */
export const PHASE_SHORT: Record<NonNullable<CollectorStatus["phase"]>, string> = {
  replay: "아카이브",
  live: "실시간",
  reconnecting: "다시 연결 중",
};

export const STOP_REASON_LABEL: Record<NonNullable<CollectorStatus["stop_reason"]>, string> = {
  cursor_too_old: "seq가 보존 범위를 벗어남, Replay 필요 (cursor_too_old)",
  rejected: "Jetstream이 연결을 거절함 (rejected)",
  error: "예상하지 못한 종료 (error)",
};
