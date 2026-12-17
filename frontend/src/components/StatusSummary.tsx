import { countKinds, type CollectorSnapshot } from "../lib/collectors";

/**
 * 수집기 요약 (몇 개 중 몇 개가 수집 중인지). 누르면 상태 탭.
 * block이면 왼쪽 막대 아래에 두 줄로, 아니면 머리글에 한 줄로.
 */
export function StatusSummary({ collectors, onClick, block = false }: { collectors: CollectorSnapshot[]; onClick: () => void; block?: boolean }) {
  const counts = countKinds(collectors);
  const total = collectors.length;
  const problem = counts.stopped + counts.error;
  // 점 색: 문제가 있으면 빨강, 하나도 안 돌면 흐리게, 그 밖에는 초록(깜빡임)
  const dot = problem > 0 ? "bg-halt" : counts.running === 0 ? "bg-mist" : "bg-live";
  const extra = [
    counts.stopped > 0 && `멈춤 ${counts.stopped}`,
    counts.offline > 0 && `꺼짐 ${counts.offline}`,
    counts.error > 0 && `확인 불가 ${counts.error}`,
  ].filter(Boolean);
  const label = `수집기 ${total}개 중 ${counts.running}개 수집 중${extra.length ? `, ${extra.join(", ")}` : ""}`;

  const signal = (
    <span className="relative flex h-2 w-2 shrink-0">
      {counts.running > 0 && problem === 0 && <span className="absolute inset-0 animate-ping rounded-full bg-live opacity-40" />}
      <span className={`relative h-2 w-2 rounded-full ${dot}`} />
    </span>
  );

  if (block) {
    return (
      <button type="button" onClick={onClick} title="수집기 상태 보기" aria-label={label} className="w-full rounded-lg px-3 py-2.5 text-left hover:bg-surface">
        <span className="flex items-center gap-2 text-[13px] text-mist">
          {signal}
          수집기
        </span>
        <span className="mt-0.5 block font-serif text-[22px] leading-tight font-semibold text-ink tabular-nums">
          {counts.running}
          <span className="text-mist">/{total}</span>
          <span className="ml-1.5 font-sans text-[13px] font-normal text-ink-2">수집 중</span>
        </span>
        {extra.length > 0 && <span className="mt-0.5 block text-[12px] text-halt">{extra.join(", ")}</span>}
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={onClick}
      title="수집기 상태 보기"
      aria-label={label}
      className="flex h-8 items-center gap-2 rounded-full border border-line bg-surface px-3 text-[13px] text-ink-2 tabular-nums hover:border-mist"
    >
      {signal}
      <span>
        <span className="hidden sm:inline">수집 중 </span>
        {counts.running}/{total}
      </span>
      {extra.length > 0 && <span className="hidden text-[12px] text-halt md:inline">{extra.join(", ")}</span>}
    </button>
  );
}
