import type { ManagedCollector } from "../api/backend";
import { KIND_BADGE, KIND_LABEL, type CollectorKind, type CollectorSnapshot } from "../lib/collectors";
import { PHASE_SHORT, STOP_REASON_LABEL, formatTime, relativeTime } from "../lib/format";
import { CATCH_UP_GAP } from "../lib/motion";
import { Badge } from "./Badge";

// 상태 탭의 수집기 한 줄 (PC 표의 줄, 휴대폰 카드). 단계·마지막 seq·실시간보다 늦은 정도·멈춘 이유·켜기·끄기 버튼.

/** 실시간보다 늦은 정도. 1분 안이면 '실시간', 그 밖에는 "n분/n시간 늦음". 늦을수록 ember 색. */
function lagText(eventTime: string, now: number): { text: string; className: string } {
  const ms = now - new Date(eventTime).getTime();
  if (Number.isNaN(ms)) return { text: "-", className: "" };
  if (ms < 60_000) return { text: "실시간", className: "text-live" };
  const text = relativeTime(eventTime, now).replace(/ 전$/, " 늦음");
  return { text, className: ms >= 3_600_000 ? "font-semibold text-ember" : "text-ember" };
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

function rowValues({ snapshot, kind, maxSeq, now, managed }: RowProps) {
  const { status, error, fetchedAt } = snapshot;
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
  return { stale, seq, gap, lag, note };
}

/** 켜기·끄기 버튼 (관리 창구가 띄운 수집기만) */
function Control({ kind, managed, busy, onControl, large = false }: Pick<RowProps, "kind" | "managed" | "busy" | "onControl"> & { large?: boolean }) {
  if (!managed) return <span className="text-[12px] text-mist">-</span>;
  if (busy || managed.stopping) return <span className="text-[12px] text-mist">처리 중</span>;
  const size = large ? "h-10 px-4 text-[14px]" : "h-8 px-3 text-[13px]";
  if (managed.running) {
    return (
      <button type="button" onClick={() => onControl("stop")} className={`rounded-lg border border-line font-medium text-halt hover:border-halt hover:bg-halt-soft ${size}`}>
        끄기
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={() => onControl("start")}
      disabled={kind === "running"}
      title={kind === "running" ? "이 포트는 직접 켠 수집기가 쓰고 있음" : undefined}
      className={`rounded-lg border border-line font-medium text-live hover:border-live hover:bg-live-soft disabled:opacity-40 ${size}`}
    >
      켜기
    </button>
  );
}

export function CollectorRow(props: RowProps) {
  const { snapshot, kind, now, managed } = props;
  const { port, status } = snapshot;
  const { stale, seq, gap, lag, note } = rowValues(props);

  return (
    <tr className="border-b border-line-soft last:border-0">
      <td className="px-4 py-3 font-serif text-[17px] font-semibold tabular-nums">{port}</td>
      <td className="px-3 py-3">
        <Badge className={KIND_BADGE[kind]}>{KIND_LABEL[kind]}</Badge>
      </td>
      <td className={`px-3 py-3 ${stale ? "text-mist" : "text-ink-2"}`}>{status?.phase ? PHASE_SHORT[status.phase] : "-"}</td>
      <td className={`px-3 py-3 tabular-nums ${stale ? "text-mist" : ""}`}>{seq?.toLocaleString() ?? "-"}</td>
      <td className="px-3 py-3 tabular-nums">
        {gap === null ? (
          "-"
        ) : gap === 0 ? (
          <span className="font-medium text-accent">가장 앞섬</span>
        ) : (
          <span className={gap > CATCH_UP_GAP ? "text-ember" : "text-ink-2"}>−{gap.toLocaleString()}</span>
        )}
      </td>
      <td className={`px-3 py-3 whitespace-nowrap ${lag?.className ?? ""}`}>{lag?.text ?? "-"}</td>
      <td className={`px-3 py-3 whitespace-nowrap ${stale ? "text-mist" : "text-ink-2"}`}>
        {status?.last_event_at ? relativeTime(status.last_event_at, now) : "-"}
      </td>
      <td className="max-w-64 px-3 py-3 text-[12px] leading-snug text-mist">{note ?? ""}</td>
      {managed !== undefined && (
        <td className="px-4 py-3 text-right">
          <Control {...props} />
        </td>
      )}
    </tr>
  );
}

/** 휴대폰의 수집기 한 줄: 포트·상태 / 실시간보다(크게) / seq 차이·처리 시각 / 켜기·끄기. */
export function MobileCollector(props: RowProps) {
  const { snapshot, kind, now, managed } = props;
  const { port, status, error } = snapshot;
  const { stale, gap, lag } = rowValues(props);
  const reason = kind === "stopped" && status?.stop_reason ? STOP_REASON_LABEL[status.stop_reason] : kind === "error" ? error : null;

  return (
    <li className="flex items-center gap-3 px-4 py-3.5">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="font-serif text-[17px] font-semibold tabular-nums">{port}</span>
          <Badge className={KIND_BADGE[kind]}>{KIND_LABEL[kind]}</Badge>
          {status?.phase && !stale && <span className="text-[12px] text-mist">{PHASE_SHORT[status.phase]}</span>}
        </div>
        {lag ? (
          <p className={`mt-1 font-serif text-[19px] leading-tight ${lag.className}`}>{lag.text}</p>
        ) : (
          <p className="mt-1 text-[14px] text-mist">{kind === "offline" ? "꺼져 있음" : "-"}</p>
        )}
        <p className="mt-0.5 text-[12px] text-mist tabular-nums">
          {gap === null ? "" : gap === 0 ? "가장 앞섬" : `앞선 수집기보다 seq ${gap.toLocaleString()} 뒤`}
          {status?.last_event_at && !stale && `, ${relativeTime(status.last_event_at, now)} 처리`}
        </p>
        {reason && <p className="mt-0.5 text-[12px] text-halt">{reason}</p>}
      </div>
      {managed !== undefined && managed !== null && (
        <div className="shrink-0">
          <Control {...props} large />
        </div>
      )}
    </li>
  );
}
