import { useEffect, useState } from "react";
import { Badge } from "./Badge";
import { KIND_BADGE, KIND_LABEL, collectorKind, countKinds, type CollectorKind, type CollectorSnapshot } from "./collectors";
import { PHASE_SHORT, STOP_REASON_LABEL, formatTime, relativeTime } from "./format";

/**
 * 상태 탭: PORT_COLLECTORS의 수집기마다 GET /status (App이 5초마다 다시 읽음).
 * 몇 개 중 몇 개가 수집 중인지, 수집기마다 단계·마지막 seq·멈춘 이유를 보여 준다.
 * "앞선 seq와 차이"는 가장 앞선 수집기의 마지막 seq에서 뺀 값이다 (읽은 시각이 조금씩 달라 대략적인 값).
 */
export function StatusView({ collectors }: { collectors: CollectorSnapshot[] }) {
  const now = useNow(1000);
  const counts = countKinds(collectors);
  // 마지막 읽기가 성공한 수집기 중 가장 앞선 seq
  const seqs = collectors.filter((s) => !s.error && s.status?.last_seq != null).map((s) => s.status!.last_seq!);
  const maxSeq = seqs.length > 0 ? Math.max(...seqs) : null;

  return (
    <section className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Count label="전체" value={collectors.length} className="text-zinc-900" />
        <Count label="수집 중" value={counts.running} className="text-emerald-700" />
        <Count label="멈춤" value={counts.stopped + counts.error} className="text-rose-700" />
        <Count label="꺼짐" value={counts.offline} className="text-zinc-500" />
      </div>

      <div className="overflow-x-auto rounded border border-zinc-200 bg-white">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-zinc-200 bg-zinc-50 text-xs text-zinc-500">
            <tr>
              <th className="px-3 py-2 font-medium">포트</th>
              <th className="px-3 py-2 font-medium">상태</th>
              <th className="px-3 py-2 font-medium">단계</th>
              <th className="px-3 py-2 font-medium">마지막 seq</th>
              <th className="px-3 py-2 font-medium whitespace-nowrap">앞선 seq와 차이</th>
              <th className="px-3 py-2 font-medium">마지막 처리</th>
              <th className="px-3 py-2 font-medium">비고</th>
            </tr>
          </thead>
          <tbody>
            {collectors.map((s) => (
              <CollectorRow key={s.port} snapshot={s} kind={collectorKind(s)} maxSeq={maxSeq} now={now} />
            ))}
          </tbody>
        </table>
      </div>

      <div className="space-y-1 text-xs text-zinc-500">
        <p>5초마다 다시 읽습니다. 화면은 backend/.env의 PORT_COLLECTORS에 적은 포트만 봅니다.</p>
        <p>
          수집기 켜기: <code className="font-mono">bun run collector --port 포트</code> (backend/에서, 수집기마다 다른 포트). 목록·검색·상세는
          수집기가 꺼져 있어도 조회 API만 켜져 있으면 볼 수 있습니다.
        </p>
      </div>
    </section>
  );
}

function Count({ label, value, className }: { label: string; value: number; className: string }) {
  return (
    <div className="rounded border border-zinc-200 bg-white px-4 py-3">
      <p className="text-xs text-zinc-500">{label}</p>
      <p className={`text-2xl font-semibold ${className}`}>{value}</p>
    </div>
  );
}

function CollectorRow({ snapshot, kind, maxSeq, now }: { snapshot: CollectorSnapshot; kind: CollectorKind; maxSeq: number | null; now: number }) {
  const { port, status, error, fetchedAt } = snapshot;
  // 꺼짐·확인 불가면 이전 값은 흐리게 보여 준다 (마지막으로 읽은 값)
  const stale = kind === "offline" || kind === "error";
  const seq = status?.last_seq ?? null;
  const gap = !stale && seq !== null && maxSeq !== null ? maxSeq - seq : null;

  let note: string | null = null;
  if (kind === "stopped" && status?.stop_reason) {
    note = STOP_REASON_LABEL[status.stop_reason] + (status.status_code ? `, HTTP ${status.status_code}` : "");
  } else if (kind === "error") note = error;
  else if (kind === "offline" && fetchedAt) note = `마지막으로 읽은 값 (${formatTime(new Date(fetchedAt).toISOString())})`;

  return (
    <tr className="border-b border-zinc-100 last:border-0">
      <td className="px-3 py-2 font-mono">{port}</td>
      <td className="px-3 py-2">
        <Badge className={KIND_BADGE[kind]}>{KIND_LABEL[kind]}</Badge>
      </td>
      <td className={`px-3 py-2 ${stale ? "text-zinc-500" : ""}`}>{status?.phase ? PHASE_SHORT[status.phase] : "-"}</td>
      <td className={`px-3 py-2 font-mono ${stale ? "text-zinc-500" : ""}`}>{seq ?? "-"}</td>
      <td className="px-3 py-2">{gap === null ? "-" : gap === 0 ? "가장 앞섬" : <span className="font-mono">-{gap}</span>}</td>
      <td className={`px-3 py-2 whitespace-nowrap ${stale ? "text-zinc-500" : ""}`}>
        {status?.last_event_at ? relativeTime(status.last_event_at, now) : "-"}
      </td>
      <td className="px-3 py-2 text-xs text-zinc-600">{note ?? ""}</td>
    </tr>
  );
}

/** 상대 시각 표시용으로 intervalMs마다 현재 시각을 갱신한다. */
function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}
