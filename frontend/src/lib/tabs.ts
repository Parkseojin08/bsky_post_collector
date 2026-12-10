// 화면 탭 (목록/검색/상세/상태). App과 아래쪽 탭 바가 같이 쓴다.

export type Tab = "list" | "search" | "detail" | "status";

export const TABS: { id: Tab; label: string }[] = [
  { id: "list", label: "목록" },
  { id: "search", label: "검색" },
  { id: "detail", label: "상세" },
  { id: "status", label: "상태" },
];
