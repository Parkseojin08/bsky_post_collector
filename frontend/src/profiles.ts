// 작성자 이름·핸들 (CLAUDE.md 이름·핸들 결정). 저장된 글에는 DID만 있으므로,
// 브라우저가 Bluesky 공개 API(app.bsky.actor.getProfiles, 로그인 불필요)에 화면에 보이는 DID를 모아 묻는다.
// 한 번에 최대 25개. 받은 결과(없는 계정 포함)는 페이지를 닫을 때까지 기억한다.
import { useEffect, useSyncExternalStore } from "react";

const ENDPOINT = "https://public.api.bsky.app/xrpc/app.bsky.actor.getProfiles";
const BATCH = 25;
const DELAY_MS = 50;

export interface Profile {
  did: string;
  handle: string;
  displayName: string | null;
  avatar: string | null;
}

/** did → 프로필. null이면 찾지 못함(삭제·정지된 계정 등) 또는 조회 실패. 없으면 아직 묻지 않음. */
const cache = new Map<string, Profile | null>();
const pending = new Set<string>();
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | null = null;

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

async function fetchBatch(dids: string[]): Promise<void> {
  const params = new URLSearchParams();
  for (const did of dids) params.append("actors", did);
  try {
    const res = await fetch(`${ENDPOINT}?${params}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { profiles?: unknown };
    const list = Array.isArray(body.profiles) ? body.profiles : [];
    for (const item of list) {
      if (typeof item !== "object" || item === null) continue;
      const p = item as Record<string, unknown>;
      const did = str(p.did);
      const handle = str(p.handle);
      if (!did || !handle) continue;
      cache.set(did, { did, handle, displayName: str(p.displayName)?.trim() || null, avatar: str(p.avatar) });
    }
  } catch (error) {
    console.warn("[profiles] 프로필 조회 실패:", error);
  }
  // 응답에 없는 DID(없는 계정, 조회 실패)는 다시 묻지 않도록 null로 둔다.
  for (const did of dids) if (!cache.has(did)) cache.set(did, null);
  notify();
}

function flush() {
  timer = null;
  const dids = [...pending];
  pending.clear();
  for (let i = 0; i < dids.length; i += BATCH) void fetchBatch(dids.slice(i, i + BATCH));
}

/** 아직 묻지 않은 DID를 모아 둔다. 짧게 기다렸다가 한 번에 묻는다 (목록 한 페이지를 요청 몇 개로). */
function request(did: string) {
  if (cache.has(did) || pending.has(did)) return;
  pending.add(did);
  timer ??= setTimeout(flush, DELAY_MS);
}

/** 프로필. undefined: 아직 받는 중, null: 찾지 못함. */
export function useProfile(did: string): Profile | null | undefined {
  useEffect(() => request(did), [did]);
  return useSyncExternalStore(subscribe, () => cache.get(did));
}

/** handle.invalid(핸들 확인 실패)는 핸들로 보여 주지 않는다. */
export function shownHandle(profile: Profile): string | null {
  return profile.handle === "handle.invalid" ? null : `@${profile.handle}`;
}
