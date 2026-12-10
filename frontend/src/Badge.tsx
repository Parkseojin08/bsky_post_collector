import type { ReactNode } from "react";

export function Badge({ className, children }: { className: string; children: ReactNode }) {
  return <span className={`inline-block rounded px-1.5 py-0.5 text-xs font-medium whitespace-nowrap ${className}`}>{children}</span>;
}
