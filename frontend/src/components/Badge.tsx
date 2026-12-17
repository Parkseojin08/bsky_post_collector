import type { ReactNode } from "react";

/** 상태 표시 알약. 색은 lib/format.ts·lib/collectors.ts의 배지 색표에서 받는다. */
export function Badge({ className, children }: { className: string; children: ReactNode }) {
  return (
    <span className={`inline-flex h-[22px] items-center rounded-full px-2 text-[12px] leading-none font-medium whitespace-nowrap ${className}`}>{children}</span>
  );
}
