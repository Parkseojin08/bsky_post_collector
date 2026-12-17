import { useState } from "react";

const THEME_KEY = "postCollector.theme";
/** 주소창 색 (index.css의 canvas 색과 같다) */
const THEME_COLOR = { light: "#e3ebf3", dark: "#08111d" };

/**
 * 밝은 화면 / 어두운 화면 토글. html의 dark 클래스를 바꾸고 선택을 브라우저에 기억한다.
 * 처음 테마는 index.html의 스크립트가 그리기 전에 정한다 (기본은 밝은 화면, 어두운 화면을 고른 적이 있으면 어둡게).
 * withLabel이면 아이콘 옆에 글자도 쓴다 (왼쪽 막대).
 */
export function ThemeToggle({ withLabel = false }: { withLabel?: boolean }) {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains("dark"));
  const toggle = () => {
    const next = !dark;
    setDark(next);
    document.documentElement.classList.toggle("dark", next);
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", next ? THEME_COLOR.dark : THEME_COLOR.light);
    try {
      localStorage.setItem(THEME_KEY, next ? "dark" : "light");
    } catch {
      // 저장하지 못해도 이번 화면에서는 바뀐다
    }
  };
  const label = dark ? "밝은 화면으로" : "어두운 화면으로";
  const icon = dark ? (
    // 해: 누르면 밝은 화면
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </svg>
  ) : (
    // 달: 누르면 어두운 화면
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" />
    </svg>
  );
  if (withLabel) {
    return (
      <button type="button" onClick={toggle} title={label} className="flex h-9 items-center gap-2.5 rounded-lg px-3 text-[13px] text-mist hover:text-ink">
        {icon}
        {label}
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={toggle}
      aria-label={label}
      title={label}
      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-mist hover:bg-surface hover:text-ink"
    >
      {icon}
    </button>
  );
}
