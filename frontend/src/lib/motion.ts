// 움직임 도우미. 움직임은 anime.js로 하고, 사용자가 '동작 줄이기'를 켰으면 움직이지 않고 바로 그 자리에 둔다.

/** 사용자가 운영체제에서 동작 줄이기를 켰는지 */
export function reduceMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** 수평선의 건너뛰는 선: 가장 앞선 수집기보다 이만큼 넘게 뒤처지면 그 위치로 건너뛴다 (backend COLLECTOR_CATCH_UP.maxGap과 같은 값). */
export const CATCH_UP_GAP = 50_000;
