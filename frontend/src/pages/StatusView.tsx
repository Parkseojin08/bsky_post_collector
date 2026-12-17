import { useState } from "react";
import { SUPERVISOR_ENABLED, controlCollector, type ManagedCollector } from "../api/backend";
import { CollectorRow, MobileCollector } from "../components/CollectorRow";
import { Horizon } from "../components/Horizon";
import { useNow } from "../hooks/useNow";
import { collectorKind, countKinds, type CollectorSnapshot } from "../lib/collectors";
import { errorText, relativeTime } from "../lib/format";
import { CATCH_UP_GAP } from "../lib/motion";

interface Props {
  collectors: CollectorSnapshot[];
  /** 관리 창구(bun run collectors)가 알려 준 수집기 프로세스 목록. list가 null이면 관리 창구에 닿지 못함 */
  managed: { list: ManagedCollector[] | null; error: string | null };
  /** 켜기·끄기를 마친 뒤 상태를 바로 다시 읽게 한다 */
  onChanged: () => void;
  /** 이 탭이 보이는지 (수평선의 처음 움직임을 보일 때 한 번 한다) */
  active: boolean;
}

/**
 * 상태 탭: PORT_COLLECTORS의 수집기마다 GET /status (App이 5초마다 다시 읽음).
 * 맨 위 문장과 수평선(수집기마다 seq 위치, 건너뛰는 구역), 그 아래 수집기 표.
 * 관리 창구가 있으면 수집기마다 켜기·끄기 버튼을 둔다.
 * "앞선 seq와 차이"는 가장 앞선 수집기의 마지막 seq에서 뺀 값이다 (읽은 시각이 조금씩 달라 대략적인 값).
 */
export function StatusView({ collectors, managed, onChanged, active }: Props) {
  const now = useNow(1000);
  const counts = countKinds(collectors);
  // 마지막 읽기가 성공한 수집기 중 가장 앞선 seq와 그 수집기
  const fresh = collectors.filter((s) => !s.error && s.status?.last_seq != null);
  const maxSeq = fresh.length > 0 ? Math.max(...fresh.map((s) => s.status!.last_seq!)) : null;
  const leader = fresh.find((s) => s.status!.last_seq === maxSeq) ?? null;
  const leaderLag = leader?.status?.last_event_time ? now - new Date(leader.status.last_event_time).getTime() : null;
  const behindCount = fresh.filter((s) => maxSeq !== null && maxSeq - s.status!.last_seq! > CATCH_UP_GAP && collectorKind(s) === "running").length;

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
  const others = [
    counts.stopped + counts.error > 0 && `멈춤 ${counts.stopped + counts.error}`,
    counts.offline > 0 && `꺼짐 ${counts.offline}`,
  ].filter(Boolean);

  return (
    <section className="space-y-6">
      {/* 맨 위 문장: 몇 개가 돌고 있고, 가장 앞선 수집기가 실시간보다 얼마나 늦은지 */}
      <header className="space-y-2">
        <h1 className="font-serif text-[28px] leading-[1.2] font-semibold tracking-tight sm:text-[34px]">
          수집기 {collectors.length}개 중 <span className="tabular-nums">{counts.running}</span>개가 수집 중입니다
        </h1>
        <p className="max-w-2xl text-[15px] leading-relaxed text-ink-2">
          {leaderLag === null
            ? "가장 앞선 수집기의 위치를 아직 모릅니다."
            : leaderLag < 60_000
              ? "가장 앞선 수집기는 실시간을 따라가고 있습니다."
              : `가장 앞선 수집기는 실시간보다 ${relativeTime(leader!.status!.last_event_time!, now).replace(/ 전$/, "")} 늦습니다.`}
          {behindCount > 0 && <span className="text-ember"> {behindCount}개는 5만 넘게 뒤처져 곧 앞선 위치로 건너뜁니다.</span>}
          {others.length > 0 && <span className="text-halt"> {others.join(", ")}.</span>}
        </p>
      </header>

      <div className="rounded-2xl border border-line-soft bg-surface px-4 pt-4 pb-2 sm:px-6">
        <Horizon collectors={collectors} active={active} />
      </div>

      {SUPERVISOR_ENABLED && (
        <div className="flex flex-wrap items-center gap-2">
          {canControl ? (
            <>
              <button type="button" disabled={offPorts.length === 0 || busy.size > 0} onClick={() => void control(offPorts, "start")} className="btn-quiet">
                모두 켜기 ({offPorts.length})
              </button>
              <button type="button" disabled={onPorts.length === 0 || busy.size > 0} onClick={() => void control(onPorts, "stop")} className="btn-quiet">
                모두 끄기 ({onPorts.length})
              </button>
              {busy.size > 0 && <span className="text-[13px] text-mist">처리 중 (끄기는 최대 10초)</span>}
            </>
          ) : (
            <p className="rounded-lg bg-quiet-soft px-3 py-2 text-[14px] text-ink-2">
              {managed.error ?? "관리 창구 확인 중"}. 켜고 끄려면 backend/에서 <code className="font-mono text-[13px]">bun run collectors</code>로 수집기를
              띄우세요.
            </p>
          )}
        </div>
      )}
      {actionError && <p className="rounded-lg bg-halt-soft px-3 py-2 text-[14px] text-halt">{actionError}</p>}

      {/* 휴대폰: 수집기 한 줄씩. 늦은 정도를 가장 크게 */}
      <ul className="divide-y divide-line-soft overflow-hidden rounded-2xl border border-line-soft bg-surface sm:hidden">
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

      <div className="hidden overflow-x-auto rounded-2xl border border-line-soft bg-surface sm:block">
        <table className="w-full text-left text-[14px]">
          <thead className="text-[12px] text-mist">
            <tr className="border-b border-line-soft">
              <th className="px-4 pt-3.5 pb-2.5 font-medium">포트</th>
              <th className="px-3 pt-3.5 pb-2.5 font-medium">상태</th>
              <th className="px-3 pt-3.5 pb-2.5 font-medium">단계</th>
              <th className="px-3 pt-3.5 pb-2.5 font-medium">마지막 seq</th>
              <th className="px-3 pt-3.5 pb-2.5 font-medium whitespace-nowrap">앞선 seq와 차이</th>
              <th className="px-3 pt-3.5 pb-2.5 font-medium whitespace-nowrap" title="마지막으로 처리한 이벤트가 몇 시간·분 전 것인지">
                실시간보다
              </th>
              <th className="px-3 pt-3.5 pb-2.5 font-medium">마지막 처리</th>
              <th className="px-3 pt-3.5 pb-2.5 font-medium">비고</th>
              {canControl && <th className="px-4 pt-3.5 pb-2.5 font-medium" />}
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

      <div className="max-w-2xl space-y-1.5 text-[13px] leading-relaxed text-mist">
        <p>5초마다 다시 읽습니다. 화면은 루트 .env의 PORT_COLLECTORS에 적은 포트만 봅니다.</p>
        <p>
          "실시간보다"는 마지막으로 처리한 이벤트가 얼마나 예전 것인지입니다. 단계가 '실시간'이어도 이 값이 크면 아직 따라잡는 중입니다.
        </p>
        <p>
          켜고 끄기는 <code className="font-mono text-[12px]">bun run collectors</code>(backend/에서)로 띄운 수집기만 됩니다. 목록·검색·상세는 수집기가 꺼져
          있어도 조회 API만 켜져 있으면 볼 수 있습니다.
        </p>
      </div>
    </section>
  );
}
