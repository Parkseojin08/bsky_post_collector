import { countKinds, type CollectorSnapshot } from "../lib/collectors";

/** 머리글 오른쪽의 수집기 요약 (몇 개 중 몇 개가 수집 중인지). 누르면 상태 탭. */
export function StatusSummary({ collectors, onClick }: { collectors: CollectorSnapshot[]; onClick: () => void }) {
  const counts = countKinds(collectors);
  const total = collectors.length;
  const problem = counts.stopped + counts.error;
  // 점 색: 문제가 있으면 빨강, 하나도 안 돌면 회색, 그 밖에는 초록
  const dot = problem > 0 ? "bg-rose-500" : counts.running === 0 ? "bg-zinc-400" : "bg-emerald-500";
  const extra = [
    counts.stopped > 0 && `멈춤 ${counts.stopped}`,
    counts.offline > 0 && `꺼짐 ${counts.offline}`,
    counts.error > 0 && `확인 불가 ${counts.error}`,
  ].filter(Boolean);
  return (
    <button
      type="button"
      onClick={onClick}
      title="수집기 상태 보기"
      aria-label={`수집기 ${total}개 중 ${counts.running}개 수집 중${extra.length ? `, ${extra.join(", ")}` : ""}`}
      className="ml-auto flex items-center gap-2 rounded-full border border-zinc-200 bg-white px-3 py-1 text-sm text-zinc-700 tabular-nums hover:bg-zinc-50"
    >
      <span className={`h-2 w-2 rounded-full ${dot}`} />
      <span>
        <span className="hidden sm:inline">수집 중 </span>
        {counts.running}/{total}
      </span>
      {extra.length > 0 && <span className="hidden text-xs text-zinc-500 sm:inline">{extra.join(", ")}</span>}
    </button>
  );
}
