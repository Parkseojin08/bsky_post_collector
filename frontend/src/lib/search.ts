import type { PostFilter } from "../api/backend";
import { untilNow } from "./future";

// 검색 탭의 조건: 화면에서 고른 값(검색어, 사진, 언어, 기간)을 API 조건(PostFilter)으로 바꾸고, 검사하고, 요약한다.

export const Q_MAX = 100;

export const LANGS: { value: string; label: string }[] = [
  { value: "", label: "모든 언어" },
  { value: "ko", label: "한국어" },
  { value: "en", label: "영어" },
  { value: "ja", label: "일본어" },
  { value: "zh", label: "중국어" },
  { value: "es", label: "스페인어" },
  { value: "pt", label: "포르투갈어" },
  { value: "de", label: "독일어" },
  { value: "fr", label: "프랑스어" },
];

export type Period = "all" | "1h" | "24h" | "7d" | "custom";

export const PERIODS: { value: Period; label: string }[] = [
  { value: "all", label: "전체 기간" },
  { value: "1h", label: "최근 1시간" },
  { value: "24h", label: "최근 24시간" },
  { value: "7d", label: "최근 7일" },
  { value: "custom", label: "날짜 지정" },
];

const PERIOD_MS: Record<"1h" | "24h" | "7d", number> = { "1h": 3_600_000, "24h": 86_400_000, "7d": 7 * 86_400_000 };

export interface Filters {
  hasImage: boolean;
  lang: string;
  period: Period;
  /** 날짜 지정: YYYY-MM-DD (로컬 날짜) */
  from: string;
  to: string;
}

export const EMPTY_FILTERS: Filters = { hasImage: false, lang: "", period: "all", from: "", to: "" };

/** 로컬 날짜 YYYY-MM-DD의 0시(+days일)를 ISO로. 잘못된 값이면 undefined. */
function localDayStart(date: string, days = 0): string | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return undefined;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days).toISOString();
}

/**
 * 화면의 검색 조건을 API 조건으로. 기간의 '최근'은 검색한 시각 기준. 날짜 지정의 끝 날짜는 그날 끝까지.
 * showFuture가 false면 until을 검색한 시각까지로 줄여 미래 글을 뺀다.
 */
export function toPostFilter(q: string, f: Filters, showFuture: boolean): PostFilter {
  const filter: PostFilter = { status: "existing" };
  if (q) filter.q = q;
  if (f.hasImage) filter.hasImage = true;
  if (f.lang) filter.lang = f.lang;
  if (f.period === "1h" || f.period === "24h" || f.period === "7d") {
    filter.since = new Date(Date.now() - PERIOD_MS[f.period]).toISOString();
  } else if (f.period === "custom") {
    filter.since = f.from ? localDayStart(f.from) : undefined;
    filter.until = f.to ? localDayStart(f.to, 1) : undefined;
  }
  if (!showFuture) filter.until = untilNow(filter.until);
  return filter;
}

/** 검색어 없이도 조건이 하나라도 있으면 검색할 수 있다. */
export function hasCondition(q: string, f: Filters): boolean {
  return q !== "" || f.hasImage || f.lang !== "" || (f.period !== "all" && (f.period !== "custom" || f.from !== "" || f.to !== ""));
}

/** 날짜 지정에서 시작이 끝보다 늦으면 잘못된 조건 (API가 400을 돌려주기 전에 막는다). */
export function badRange(f: Filters): boolean {
  return f.period === "custom" && f.from !== "" && f.to !== "" && f.from > f.to;
}

/** "날씨" · 사진 · 한국어 · 최근 7일 같은 조건 요약 */
export function describe(q: string, f: Filters): string {
  const parts: string[] = [];
  if (q) parts.push(`"${q}"`);
  if (f.hasImage) parts.push("사진 있는 글");
  if (f.lang) parts.push(LANGS.find((l) => l.value === f.lang)?.label ?? f.lang);
  if (f.period === "custom") parts.push(`${f.from || "처음"} ~ ${f.to || "지금"}`);
  else if (f.period !== "all") parts.push(PERIODS.find((p) => p.value === f.period)!.label);
  return parts.join(" · ") || "조건";
}
