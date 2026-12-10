import { useEffect, useState, type ReactNode } from "react";
import type { StatusSnapshot } from "./App";
import { PHASE_LABEL, STOP_REASON_LABEL, formatTime, relativeTime } from "./format";

/** 상태 탭: GET /status (App이 5초마다 다시 읽음) 를 한국어 라벨로 보여 준다. */
export function StatusView({ snapshot }: { snapshot: StatusSnapshot }) {
  const now = useNow(1000);
  const { status, fetchedAt, error, offline } = snapshot;

  return (
    <section className="space-y-3">
      {offline && (
        <div className="rounded border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-700">
          <p className="font-medium">수집기에 연결할 수 없습니다 (꺼져 있음)</p>
          <p className="text-zinc-500">
            수집기는 <code className="font-mono">bun run collector</code>로 따로 실행합니다. 목록·상세는 조회 API만 켜져 있으면 볼 수 있습니다.
            {status && " 아래는 마지막으로 읽은 값입니다."}
          </p>
        </div>
      )}
      {error && !offline && (
        <p className="rounded bg-rose-50 px-3 py-2 text-sm text-rose-800">
          상태를 읽지 못했습니다: {error}
          {status && " (아래는 마지막으로 읽은 값)"}
        </p>
      )}

      {!status ? (
        !error && <p className="py-10 text-center text-sm text-zinc-500">불러오는 중</p>
      ) : (
        <div className="rounded border border-zinc-200 bg-white p-4">
          <dl className="grid grid-cols-[10rem_1fr] gap-x-4 gap-y-2 text-sm">
            <Row label="상태">
              {status.state === "running" ? (
                <span className="font-medium text-emerald-700">수집 중 (running)</span>
              ) : (
                <span className="font-medium text-rose-700">멈춤 (stopped)</span>
              )}
            </Row>
            <Row label="단계">{status.phase ? PHASE_LABEL[status.phase] : "-"}</Row>
            <Row label="멈춘 이유">{status.stop_reason ? STOP_REASON_LABEL[status.stop_reason] : "-"}</Row>
            <Row label="상태 코드">{status.status_code ?? "-"}</Row>
            <Row label="마지막 seq">
              <span className="font-mono">{status.last_seq ?? "-"}</span>
            </Row>
            <Row label="마지막 처리 시각">
              {status.last_event_at ? (
                <>
                  {formatTime(status.last_event_at)}{" "}
                  <span className="text-zinc-500">({relativeTime(status.last_event_at, now)})</span>
                </>
              ) : (
                "-"
              )}
            </Row>
          </dl>
        </div>
      )}

      <p className="text-xs text-zinc-500">
        5초마다 다시 읽습니다.
        {fetchedAt && ` 마지막으로 읽은 시각: ${formatTime(new Date(fetchedAt).toISOString())}`}
      </p>
    </section>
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

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-zinc-500">{label}</dt>
      <dd>{children}</dd>
    </>
  );
}
