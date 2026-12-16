import type { ManagedCollector } from "../api/backend";
import { KIND_BADGE, KIND_LABEL, type CollectorKind, type CollectorSnapshot } from "../lib/collectors";
import { PHASE_SHORT, STOP_REASON_LABEL, formatTime, relativeTime } from "../lib/format";
import { Badge } from "./Badge";

// 상태 탭의 수집기 한 줄 (PC 표의 줄, 휴대폰 카드). 단계·마지막 seq·실시간보다 늦은 정도·멈춘 이유·켜기·끄기 버튼.

/** 실시간보다 늦은 정도. 1분 안이면 '실시간', 그 밖에는 "n분/n시간 늦음". */
function lagText(eventTime: string, now: number): { text: string; className: string } {
  const ms = now - new Date(eventTime).getTime();
  if (Number.isNaN(ms)) return { text: "-", className: "" };
  if (ms < 60_000) return { text: "실시간", className: "text-emerald-700" };
  const text = relativeTime(eventTime, now).replace(/ 전$/, " 늦음");
  return { text, className: ms >= 3_600_000 ? "text-rose-700 font-medium" : "text-amber-700" };
}

export interface RowProps {
  snapshot: CollectorSnapshot;
  kind: CollectorKind;
  maxSeq: number | null;
  now: number;
  /** 관리 창구에서 본 이 포트의 프로세스. undefined면 관리 열을 그리지 않는다, null이면 관리 창구 목록에 없음 */
  managed: ManagedCollector | null | undefined;
  busy: boolean;
  onControl: (action: "start" | "stop") => void;
}

export function CollectorRow({ snapshot, kind, maxSeq, now, managed, busy, onControl }: RowProps) {
  const { port, status, error, fetchedAt } = snapshot;
  // 꺼짐·확인 불가면 이전 값은 흐리게 보여 준다 (마지막으로 읽은 값)
  const stale = kind === "offline" || kind === "error";
  const seq = status?.last_seq ?? null;
  const gap = !stale && seq !== null && maxSeq !== null ? maxSeq - seq : null;
  const lag = !stale && status?.last_event_time ? lagText(status.last_event_time, now) : null;

  let note: string | null = null;
  if (kind === "stopped" && status?.stop_reason) {
    note = STOP_REASON_LABEL[status.stop_reason] + (status.status_code ? `, HTTP ${status.status_code}` : "");
  } else if (kind === "error") note = error;
  else if (kind === "offline" && fetchedAt) note = `마지막으로 읽은 값 (${formatTime(new Date(fetchedAt).toISOString())})`;
  // 관리 창구가 띄우지 않은 수집기(터미널에서 직접 켠 것)는 화면에서 끌 수 없다
  if (managed && !managed.running && kind === "running") note = "직접 켠 수집기 (화면에서 끌 수 없음)";

  return (
    <tr className="border-b border-zinc-100 last:border-0">
      <td className="px-3 py-2 font-medium tabular-nums">{port}</td>
      <td className="px-3 py-2">
        <Badge className={KIND_BADGE[kind]}>{KIND_LABEL[kind]}</Badge>
      </td>
      <td className={`px-3 py-2 ${stale ? "text-zinc-500" : ""}`}>{status?.phase ? PHASE_SHORT[status.phase] : "-"}</td>
      <td className={`px-3 py-2 tabular-nums ${stale ? "text-zinc-500" : ""}`}>{seq ?? "-"}</td>
      <td className="px-3 py-2">{gap === null ? "-" : gap === 0 ? "가장 앞섬" : <span className="tabular-nums">-{gap}</span>}</td>
      <td className={`px-3 py-2 whitespace-nowrap ${lag?.className ?? ""}`}>{lag?.text ?? "-"}</td>
      <td className={`px-3 py-2 whitespace-nowrap ${stale ? "text-zinc-500" : ""}`}>
        {status?.last_event_at ? relativeTime(status.last_event_at, now) : "-"}
      </td>
      <td className="px-3 py-2 text-xs text-zinc-600">{note ?? ""}</td>
      {managed !== undefined && (
        <td className="px-3 py-2">
          {managed === null ? (
            <span className="text-xs text-zinc-500">-</span>
          ) : busy || managed.stopping ? (
            <span className="text-xs text-zinc-500">처리 중</span>
          ) : managed.running ? (
            <button
              type="button"
              onClick={() => onControl("stop")}
              className="rounded border border-rose-300 px-2 py-1 text-xs text-rose-700 hover:bg-rose-50"
            >
              끄기
            </button>
          ) : (
            <button
              type="button"
              onClick={() => onControl("start")}
              disabled={kind === "running"}
              title={kind === "running" ? "이 포트는 직접 켠 수집기가 쓰고 있음" : undefined}
              className="rounded border border-emerald-300 px-2 py-1 text-xs text-emerald-700 hover:bg-emerald-50 disabled:border-zinc-200 disabled:text-zinc-400"
            >
              켜기
            </button>
          )}
        </td>
      )}
    </tr>
  );
}

/** 휴대폰의 수집기 한 줄: 포트·상태 / 실시간보다(크게) / seq 차이·처리 시각 / 켜기·끄기. */
export function MobileCollector({ snapshot, kind, maxSeq, now, managed, busy, onControl }: RowProps) {
  const { port, status, error } = snapshot;
  const stale = kind === "offline" || kind === "error";
  const seq = status?.last_seq ?? null;
  const gap = !stale && seq !== null && maxSeq !== null ? maxSeq - seq : null;
  const lag = !stale && status?.last_event_time ? lagText(status.last_event_time, now) : null;
  const reason = kind === "stopped" && status?.stop_reason ? STOP_REASON_LABEL[status.stop_reason] : kind === "error" ? error : null;

  return (
    <li className="flex items-center gap-3 px-3 py-3">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="font-semibold tabular-nums">{port}</span>
          <Badge className={KIND_BADGE[kind]}>{KIND_LABEL[kind]}</Badge>
          {status?.phase && !stale && <span className="text-xs text-zinc-500">{PHASE_SHORT[status.phase]}</span>}
        </div>
        {lag ? (
          <p className={`mt-1 text-lg leading-tight ${lag.className}`}>{lag.text}</p>
        ) : (
          <p className="mt-1 text-sm text-zinc-500">{kind === "offline" ? "꺼져 있음" : "-"}</p>
        )}
        <p className="mt-0.5 text-xs text-zinc-500 tabular-nums">
          {gap === null ? "" : gap === 0 ? "가장 앞섬" : `앞선 수집기보다 seq ${gap.toLocaleString()} 뒤`}
          {status?.last_event_at && !stale && ` · ${relativeTime(status.last_event_at, now)} 처리`}
        </p>
        {reason && <p className="mt-0.5 text-xs text-rose-700">{reason}</p>}
      </div>
      {managed !== undefined && managed !== null && (
        <div className="shrink-0">
          {busy || managed.stopping ? (
            <span className="text-xs text-zinc-500">처리 중</span>
          ) : managed.running ? (
            <button
              type="button"
              onClick={() => onControl("stop")}
              className="rounded-md border border-rose-300 px-3 py-2 text-sm text-rose-700 active:bg-rose-50"
            >
              끄기
            </button>
          ) : (
            <button
              type="button"
              onClick={() => onControl("start")}
              disabled={kind === "running"}
              className="rounded-md border border-emerald-300 px-3 py-2 text-sm text-emerald-700 active:bg-emerald-50 disabled:border-zinc-200 disabled:text-zinc-400"
            >
              켜기
            </button>
          )}
        </div>
      )}
    </li>
  );
}
