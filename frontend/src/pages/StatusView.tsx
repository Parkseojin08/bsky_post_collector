import { useState } from "react";
import { SUPERVISOR_ENABLED, controlCollector, type ManagedCollector } from "../api/backend";
import { CollectorRow, MobileCollector } from "../components/CollectorRow";
import { useNow } from "../hooks/useNow";
import { collectorKind, countKinds, type CollectorSnapshot } from "../lib/collectors";
import { errorText } from "../lib/format";

interface Props {
  collectors: CollectorSnapshot[];
  /** 관리 창구(bun run collectors)가 알려 준 수집기 프로세스 목록. list가 null이면 관리 창구에 닿지 못함 */
  managed: { list: ManagedCollector[] | null; error: string | null };
  /** 켜기·끄기를 마친 뒤 상태를 바로 다시 읽게 한다 */
  onChanged: () => void;
}

/**
 * 상태 탭: PORT_COLLECTORS의 수집기마다 GET /status (App이 5초마다 다시 읽음).
 * 몇 개 중 몇 개가 수집 중인지, 수집기마다 단계·마지막 seq·실시간보다 늦은 정도·멈춘 이유를 보여 주고,
 * 관리 창구가 있으면 수집기마다 켜기·끄기 버튼을 둔다.
 * "앞선 seq와 차이"는 가장 앞선 수집기의 마지막 seq에서 뺀 값이다 (읽은 시각이 조금씩 달라 대략적인 값).
 */
export function StatusView({ collectors, managed, onChanged }: Props) {
  const now = useNow(1000);
  const counts = countKinds(collectors);
  // 마지막 읽기가 성공한 수집기 중 가장 앞선 seq
  const seqs = collectors.filter((s) => !s.error && s.status?.last_seq != null).map((s) => s.status!.last_seq!);
  const maxSeq = seqs.length > 0 ? Math.max(...seqs) : null;

  // 켜기·끄기 요청 중인 포트와 그 결과 오류
  const [busy, setBusy] = useState<Set<number>>(new Set());
  const [actionError, setActionError] = useState<string | null>(null);
  const canControl = SUPERVISOR_ENABLED && managed.list !== null;
  const managedOf = (port: number) => managed.list?.find((m) => m.port === port) ?? null;

  const control = async (ports: number[], action: "start" | "stop") => {
    if (ports.length === 0) return;
    setActionError(null);
    setBusy((prev) => new Set([...prev, ...ports]));
    const results = await Promise.allSettled(ports.map((port) => controlCollector(port, action)));
    const failed = results
      .map((r, i) => (r.status === "rejected" ? `${ports[i]}: ${errorText(r.reason)}` : null))
      .filter((m): m is string => m !== null);
    if (failed.length > 0) setActionError(`${action === "start" ? "켜기" : "끄기"} 실패 - ${failed.join(", ")}`);
    setBusy((prev) => new Set([...prev].filter((p) => !ports.includes(p))));
    onChanged();
  };

  const offPorts = managed.list?.filter((m) => !m.running).map((m) => m.port) ?? [];
  const onPorts = managed.list?.filter((m) => m.running && !m.stopping).map((m) => m.port) ?? [];

  return (
    <section className="space-y-4">
      <div className="grid grid-cols-4 gap-2 sm:gap-3">
        <Count label="전체" value={collectors.length} className="text-zinc-900" />
        <Count label="수집 중" value={counts.running} className="text-emerald-700" />
        <Count label="멈춤" value={counts.stopped + counts.error} className="text-rose-700" />
        <Count label="꺼짐" value={counts.offline} className="text-zinc-500" />
      </div>

      {SUPERVISOR_ENABLED && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {canControl ? (
            <>
              <button
                type="button"
                disabled={offPorts.length === 0 || busy.size > 0}
                onClick={() => void control(offPorts, "start")}
                className="rounded-md border border-zinc-300 bg-white px-3 py-2 hover:bg-zinc-100 disabled:text-zinc-400 sm:py-1.5"
              >
                모두 켜기 ({offPorts.length})
              </button>
              <button
                type="button"
                disabled={onPorts.length === 0 || busy.size > 0}
                onClick={() => void control(onPorts, "stop")}
                className="rounded-md border border-zinc-300 bg-white px-3 py-2 hover:bg-zinc-100 disabled:text-zinc-400 sm:py-1.5"
              >
                모두 끄기 ({onPorts.length})
              </button>
              {busy.size > 0 && <span className="text-zinc-500">처리 중 (끄기는 최대 10초)</span>}
            </>
          ) : (
            <p className="rounded bg-zinc-100 px-3 py-2 text-zinc-600">
              {managed.error ?? "관리 창구 확인 중"} - 켜고 끄려면 backend/에서 <code className="font-mono">bun run collectors</code>로
              수집기를 띄우세요.
            </p>
          )}
        </div>
      )}
      {actionError && <p className="rounded bg-rose-50 px-3 py-2 text-sm text-rose-800">{actionError}</p>}

      {/* 휴대폰: 수집기 한 줄씩. 늦은 정도를 가장 크게 */}
      <ul className="divide-y divide-zinc-100 overflow-hidden rounded-lg border border-zinc-200 bg-white sm:hidden">
        {collectors.map((s) => (
          <MobileCollector
            key={s.port}
            snapshot={s}
            kind={collectorKind(s)}
            maxSeq={maxSeq}
            now={now}
            managed={canControl ? managedOf(s.port) : undefined}
            busy={busy.has(s.port)}
            onControl={(action) => void control([s.port], action)}
          />
        ))}
      </ul>

      <div className="hidden overflow-x-auto rounded-lg border border-zinc-200 bg-white sm:block">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-zinc-200 bg-zinc-50 text-xs text-zinc-500">
            <tr>
              <th className="px-3 py-2 font-medium">포트</th>
              <th className="px-3 py-2 font-medium">상태</th>
              <th className="px-3 py-2 font-medium">단계</th>
              <th className="px-3 py-2 font-medium">마지막 seq</th>
              <th className="px-3 py-2 font-medium whitespace-nowrap">앞선 seq와 차이</th>
              <th className="px-3 py-2 font-medium whitespace-nowrap" title="마지막으로 처리한 이벤트가 몇 시간·분 전 것인지">
                실시간보다
              </th>
              <th className="px-3 py-2 font-medium">마지막 처리</th>
              <th className="px-3 py-2 font-medium">비고</th>
              {canControl && <th className="px-3 py-2 font-medium">관리</th>}
            </tr>
          </thead>
          <tbody>
            {collectors.map((s) => (
              <CollectorRow
                key={s.port}
                snapshot={s}
                kind={collectorKind(s)}
                maxSeq={maxSeq}
                now={now}
                managed={canControl ? managedOf(s.port) : undefined}
                busy={busy.has(s.port)}
                onControl={(action) => void control([s.port], action)}
              />
            ))}
          </tbody>
        </table>
      </div>

      <div className="space-y-1 text-xs text-zinc-500">
        <p>5초마다 다시 읽습니다. 화면은 루트 .env의 PORT_COLLECTORS에 적은 포트만 봅니다.</p>
        <p>
          "실시간보다"는 마지막으로 처리한 이벤트가 얼마나 예전 것인지입니다. 단계가 '실시간'이어도 이 값이 크면 아직 따라잡는
          중입니다.
        </p>
        <p>
          켜고 끄기는 <code className="font-mono">bun run collectors</code>(backend/에서)로 띄운 수집기만 됩니다. 목록·검색·상세는 수집기가
          꺼져 있어도 조회 API만 켜져 있으면 볼 수 있습니다.
        </p>
      </div>
    </section>
  );
}

function Count({ label, value, className }: { label: string; value: number; className: string }) {
  return (
    <div className="rounded-lg border border-zinc-200 bg-white px-3 py-2 sm:px-4 sm:py-3">
      <p className="text-xs text-zinc-500">{label}</p>
      <p className={`text-xl font-semibold tabular-nums sm:text-2xl ${className}`}>{value}</p>
    </div>
  );
}
