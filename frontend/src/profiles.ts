// 작성자 이름·핸들 (CLAUDE.md 이름·핸들 결정). 저장된 글에는 DID만 있으므로,
// 브라우저가 Bluesky 공개 API(app.bsky.actor.getProfiles, 로그인 불필요)에 화면에 보이는 DID를 모아 묻는다.
// 한 번에 최대 25개. 받은 결과(없는 계정 포함)는 페이지를 닫을 때까지 기억한다.
import { createBatchStore } from "./batch";

const ENDPOINT = "https://public.api.bsky.app/xrpc/app.bsky.actor.getProfiles";

export interface Profile {
  did: string;
  handle: string;
  displayName: string | null;
  avatar: string | null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

const store = createBatchStore<Profile>("profiles", 25, async (dids) => {
  const params = new URLSearchParams();
  for (const did of dids) params.append("actors", did);
  const res = await fetch(`${ENDPOINT}?${params}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as { profiles?: unknown };
  const found = new Map<string, Profile>();
  for (const item of Array.isArray(body.profiles) ? body.profiles : []) {
    if (typeof item !== "object" || item === null) continue;
    const p = item as Record<string, unknown>;
    const did = str(p.did);
    const handle = str(p.handle);
    if (!did || !handle) continue;
    found.set(did, { did, handle, displayName: str(p.displayName)?.trim() || null, avatar: str(p.avatar) });
  }
  return found;
});

/** 프로필. undefined: 아직 받는 중, null: 찾지 못함. */
export function useProfile(did: string): Profile | null | undefined {
  return store.use(did);
}

/** handle.invalid(핸들 확인 실패)는 핸들로 보여 주지 않는다. */
export function shownHandle(profile: Profile): string | null {
  return profile.handle === "handle.invalid" ? null : `@${profile.handle}`;
}
