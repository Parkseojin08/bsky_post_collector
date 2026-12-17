import { animate, stagger } from "animejs";
import { useLayoutEffect, useMemo, useRef } from "react";
import { collectorKind, type CollectorKind, type CollectorSnapshot } from "../lib/collectors";
import { CATCH_UP_GAP, reduceMotion } from "../lib/motion";

/**
 * 수평선: 수집기마다 마지막 seq를 한 줄 위의 점으로 놓는다. 오른쪽 끝이 가장 앞선 수집기다.
 * 가장 앞선 위치에서 CATCH_UP_GAP(5만)보다 더 뒤에는 '건너뛰는 구역'을 칠한다. 이 구역에 들어간 수집기는
 * 다음 확인(30초마다) 때 앞선 위치로 건너뛰고, 점이 anime.js로 새 위치까지 미끄러져 간다.
 * 처음 이 탭을 볼 때 한 번만 선을 긋고 점을 떨어뜨린다 (동작 줄이기면 하지 않음).
 * 꺼짐·멈춤·확인 불가인 수집기는 마지막으로 읽은 seq에 빈 점으로 둔다.
 * 거의 같은 자리의 점들은 이름표 하나에 포트를 모아 쓴다 (예: 3001, 3003).
 */

interface Point {
  port: number;
  seq: number;
  kind: CollectorKind;
  /** 선 위의 위치 (%) */
  pct: number;
  /** 가장 앞선 위치보다 뒤처진 seq */
  behind: number;
  /** 이 점이 맡는 이름표 (같은 자리 묶음의 첫 점만). 나머지는 null */
  label: string | null;
  /** 이름표 높이 단계 (가까운 묶음끼리 겹치지 않게) */
  row: number;
}

/** 이보다 가까운 점은 한 묶음 (%) */
const SAME_SPOT_PCT = 1.5;
/** 이름표 너비만큼 떨어지지 않은 묶음은 이름표를 한 단 올린다 (%) */
const LABEL_GAP_PCT = 12;
const ROW_HEIGHT = 26;

function layout(collectors: CollectorSnapshot[]) {
  const raw = collectors
    .filter((s) => s.status?.last_seq != null)
    .map((s) => ({ port: s.port, seq: s.status!.last_seq!, kind: collectorKind(s) }));
  if (raw.length === 0) return null;
  const reachable = raw.filter((p) => p.kind === "running" || p.kind === "stopped");
  const lead = Math.max(...(reachable.length > 0 ? reachable : raw).map((p) => p.seq));
  const lowest = Math.min(...raw.map((p) => p.seq));
  // 왼쪽 끝: 가장 뒤처진 점, 또는 건너뛰는 선보다 조금 더 앞 (건너뛰는 구역이 늘 보이게)
  const lo = Math.min(lowest, lead - CATCH_UP_GAP * 1.6);
  const hi = Math.max(lead, ...raw.map((p) => p.seq));
  const toPct = (seq: number) => 5 + ((seq - lo) / (hi - lo || 1)) * 88;

  // 같은 자리 묶음
  const sorted = [...raw].sort((a, b) => a.seq - b.seq || a.port - b.port).map((p) => ({ ...p, pct: toPct(p.seq), behind: lead - p.seq }));
  const groups: (typeof sorted)[] = [];
  for (const p of sorted) {
    const g = groups[groups.length - 1];
    if (g && p.pct - g[0]!.pct < SAME_SPOT_PCT) g.push(p);
    else groups.push([p]);
  }
  // 묶음마다 이름표 높이: 왼쪽부터 놓으며, 앞 이름표와 가까우면 한 단 위로 (최대 3단)
  const lastInRow: number[] = [];
  const points: Point[] = [];
  for (const g of groups) {
    const pct = g[0]!.pct;
    let row = lastInRow.findIndex((x) => pct - x >= LABEL_GAP_PCT);
    if (row === -1) row = lastInRow.length < 3 ? lastInRow.length : 0;
    lastInRow[row] = pct;
    const label = g.map((p) => p.port).join(", ");
    g.forEach((p, i) => points.push({ ...p, label: i === 0 ? label : null, row }));
  }
  return { points, thresholdPct: toPct(lead - CATCH_UP_GAP) };
}

/** 이름표 가로 맞춤: 양 끝 가까이에서는 안쪽으로 붙여 잘리지 않게 한다 */
function labelAlign(pct: number): string {
  if (pct > 75) return "right-0";
  if (pct < 25) return "left-0";
  return "left-1/2 -translate-x-1/2";
}

function dotClass(p: Point): string {
  if (p.kind !== "running") return "border-2 border-mist bg-surface";
  return p.behind > CATCH_UP_GAP ? "bg-ember" : "bg-live";
}

export function Horizon({ collectors, active }: { collectors: CollectorSnapshot[]; active: boolean }) {
  const data = useMemo(() => layout(collectors), [collectors]);
  const line = useRef<HTMLDivElement>(null);
  const tracks = useRef(new Map<number, HTMLDivElement>());
  const placed = useRef(new Map<number, number>());
  const introduced = useRef(false);

  // 처음 보일 때 한 번: 선을 왼쪽에서 오른쪽으로 긋고 점을 차례로 떨어뜨린다
  useLayoutEffect(() => {
    if (!active || !data || introduced.current) return;
    introduced.current = true;
    if (reduceMotion() || !line.current) return;
    const dots = [...tracks.current.values()].map((t) => t.querySelector("[data-dot]")).filter((d): d is Element => d !== null);
    animate(line.current, { scaleX: { from: 0 }, duration: 900, ease: "inOutQuart" });
    animate(dots, { y: { from: -18 }, opacity: { from: 0 }, delay: stagger(70, { start: 450 }), duration: 650, ease: "outBack(overshoot = 1.7)" });
  }, [active, data]);

  // 점 위치: 처음은 바로 놓고, 그 뒤 바뀌면 새 자리까지 미끄러져 간다 (건너뛰기가 보이도록)
  useLayoutEffect(() => {
    if (!data) return;
    for (const p of data.points) {
      const track = tracks.current.get(p.port);
      if (!track) continue;
      const before = placed.current.get(p.port);
      placed.current.set(p.port, p.pct);
      if (before === undefined || reduceMotion() || !active) {
        track.style.transform = `translateX(${p.pct}%)`;
      } else if (Math.abs(before - p.pct) > 0.05) {
        animate(track, { x: `${p.pct}%`, duration: Math.abs(before - p.pct) > 20 ? 1400 : 900, ease: "outExpo" });
      }
    }
  }, [data, active]);

  if (!data) {
    return <div className="flex h-40 items-center text-[14px] text-mist">수집기 상태를 읽는 중입니다</div>;
  }

  const maxRow = Math.max(0, ...data.points.map((p) => p.row));

  return (
    // 위에서 아래로: 이름표 단 → 점과 선 → 건너뛰는 구역 → 눈금 글자
    <div className="relative overflow-x-clip select-none" style={{ height: 128 + maxRow * ROW_HEIGHT }} role="img" aria-label="수집기 위치 수평선">
      {/* 건너뛰는 구역: 가장 앞선 위치보다 5만 넘게 뒤 (선 아래) */}
      <div className="absolute bottom-6 left-0 h-12 border-r border-dashed border-ember bg-ember-soft/70" style={{ width: `${data.thresholdPct}%` }}>
        <span className="absolute right-2 bottom-1.5 left-2 text-[11px] leading-tight text-ember sm:text-[12px]">여기 들면 앞선 위치로 건너뜀</span>
      </div>

      {/* 수평선 */}
      <div ref={line} className="absolute right-0 bottom-[4.5rem] left-0 h-px origin-left bg-ink" />

      {/* 눈금 글자 */}
      <span className="absolute bottom-0 text-[12px] text-ember tabular-nums" style={{ left: `${data.thresholdPct}%`, transform: "translateX(-50%)" }}>
        −{CATCH_UP_GAP.toLocaleString()}
      </span>
      <span className="absolute right-0 bottom-0 text-[12px] text-mist">가장 앞선 위치</span>

      {/* 점: 선 전체 너비의 칸을 translateX(%)로 옮겨 점을 선 위 그 비율 자리에 놓는다 */}
      {data.points.map((p) => (
        <div
          key={p.port}
          ref={(node) => {
            if (node) tracks.current.set(p.port, node);
            else tracks.current.delete(p.port);
          }}
          className="pointer-events-none absolute inset-x-0 bottom-[4.5rem]"
        >
          {/* 점 하나만 선 위 가운데에 두고, 이름표와 잇는 선은 그 위에 따로 띄운다 */}
          <div data-dot className="absolute bottom-0 left-0 h-3.5 w-3.5 -translate-x-1/2 translate-y-1/2">
            {p.label !== null && (
              <>
                <span className="absolute bottom-full left-1/2 w-px bg-line" style={{ height: 8 + p.row * ROW_HEIGHT }} />
                <span
                  title={`seq ${p.seq.toLocaleString()}${p.behind > 0 ? `, 가장 앞선 위치보다 ${p.behind.toLocaleString()} 뒤` : ", 가장 앞섬"}`}
                  className={`pointer-events-auto absolute rounded-md border px-1.5 py-0.5 text-[12px] font-semibold whitespace-nowrap tabular-nums ${labelAlign(p.pct)} ${
                    p.kind === "running" ? "border-line bg-surface text-ink" : "border-line-soft bg-canvas text-mist"
                  }`}
                  style={{ bottom: `calc(100% + ${8 + p.row * ROW_HEIGHT}px)` }}
                >
                  {p.label}
                </span>
              </>
            )}
            <span className={`block h-3.5 w-3.5 rounded-full ring-4 ring-surface ${dotClass(p)}`} />
          </div>
        </div>
      ))}
    </div>
  );
}
