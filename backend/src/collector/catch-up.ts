/**
 * 뒤처지면 앞선 위치로 건너뛰기 (CLAUDE.md 건너뛰기 결정, A안).
 * 실시간 연결 중 intervalMs마다 posts의 가장 큰 seq(= 가장 앞선 수집기가 처리한 곳)를 읽어,
 * 내가 처리한 seq보다 maxGap 넘게 앞서 있으면 지금 연결을 끊고 그 seq부터 다시 연결한다.
 * 건너뛴 구간은 앞선 수집기가 이미 처리했으므로 빠지는 데이터가 없다 (Jetstream 최신으로 건너뛰지 않는 이유).
 * 수집기가 하나면 자기가 가장 앞서 있어 건너뛸 일이 없다.
 */
export interface CatchUpOptions {
  maxGap: number;
  intervalMs: number;
}

/** 수집기가 쓰는 건너뛰기 설정: seq 차이 5만, 30초마다 확인 (실시간·아카이브 단계 모두). */
export const COLLECTOR_CATCH_UP: CatchUpOptions = { maxGap: 50_000, intervalMs: 30_000 };

export interface CatchUpCheck {
  /** 내가 지금 넘겨받은 seq (아직 없으면 연결 시작 seq, 그것도 없으면 undefined) */
  current: () => number | undefined;
  /** 가장 앞선 위치 (posts의 가장 큰 seq) */
  leader: () => Promise<number | undefined>;
  /** maxGap 넘게 뒤처졌을 때 한 번만 부른다 (연결을 끊는 쪽이 처리). */
  onJump: (leader: number, mine: number) => void;
}

/**
 * 한 연결 동안 intervalMs마다 뒤처졌는지 확인한다. 반환값은 확인을 멈추는 함수 (연결이 끝날 때 부른다).
 * 확인이 겹치지 않게 하고, 한 번 건너뛰기로 했으면 더 확인하지 않는다. 확인이 실패하면 로그만 남긴다.
 */
export function startCatchUpCheck(options: CatchUpOptions, check: CatchUpCheck): () => void {
  let checking = false;
  let jumped = false;
  const timer = setInterval(async () => {
    if (checking || jumped) return;
    const mine = check.current();
    if (mine === undefined) return;
    checking = true;
    try {
      const leader = await check.leader();
      if (leader !== undefined && leader - mine > options.maxGap && !jumped) {
        jumped = true;
        check.onJump(leader, mine);
      }
    } catch (error) {
      console.warn("[collector] 앞선 위치 확인 실패:", error instanceof Error ? error.message : error);
    } finally {
      checking = false;
    }
  }, options.intervalMs);
  return () => clearInterval(timer);
}
