// 넘긴 이벤트 요약 (7단계 이후 결정, B안): errors에 남기지 않고 넘긴 이벤트를 이유별로 세어 1분마다 로그로 남긴다.

const SKIP_SUMMARY_MS = 60_000;

/**
 * 넘긴 이벤트(errors에 남기지 않는 것)를 이유별로 세고, 1분마다 한 줄로 요약해 로그로 남긴다 (7단계 이후 결정, B안).
 * 타이머를 쓰지 않고 이벤트를 처리할 때마다 1분이 지났는지 본다. 끝날 때 flush()로 남은 것을 남긴다.
 */
export class SkipSummary {
  #counts = new Map<string, number>();
  #since: number;

  constructor(
    private readonly log: (line: string) => void = (line) => console.log(line),
    private readonly now: () => number = Date.now,
  ) {
    this.#since = now();
  }

  add(reason: string): void {
    this.#counts.set(reason, (this.#counts.get(reason) ?? 0) + 1);
  }

  /** 1분이 지났으면 요약을 남긴다. */
  tick(): void {
    if (this.now() - this.#since >= SKIP_SUMMARY_MS) this.flush();
  }

  flush(): void {
    if (this.#counts.size > 0) {
      const parts = [...this.#counts].map(([reason, n]) => `${reason} ${n}`);
      this.log(`[collector] 넘긴 이벤트: ${parts.join(", ")}`);
    }
    this.#counts.clear();
    this.#since = this.now();
  }
}
