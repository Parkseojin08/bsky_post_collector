// '미래 글 보기' 토글 (목록·검색 탭이 같이 쓴다).
// 작성 시각(created_at)이 지금보다 뒤인 글은 작성자가 시계를 잘못 맞췄거나 일부러 미래로 적은 글이다.
// 끄면 API의 until(작성 시각 미만)을 조건을 정한 시각으로 걸어 그런 글을 뺀다 (백엔드 변경 없음).

/** 브라우저에 기억하는 키. 처음에는 켜져 있다 (미래 글도 보임, 이전과 같은 동작). */
const SHOW_FUTURE_KEY = "postCollector.showFuture";

export function loadShowFuture(): boolean {
  try {
    return localStorage.getItem(SHOW_FUTURE_KEY) !== "false";
  } catch {
    return true;
  }
}

export function saveShowFuture(value: boolean): void {
  try {
    localStorage.setItem(SHOW_FUTURE_KEY, String(value));
  } catch {
    // 저장하지 못해도 이번 화면에서는 적용된다
  }
}

/** 미래 글을 뺄 때의 until: 이미 until이 있으면 그것과 지금 중 이른 쪽. */
export function untilNow(until: string | undefined): string {
  const now = new Date().toISOString();
  if (!until) return now;
  return Date.parse(until) < Date.parse(now) ? until : now;
}
