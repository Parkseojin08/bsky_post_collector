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

/**
 * 목록의 작성자 입력을 DID로. "did:..."는 그대로, 그 밖에는 핸들로 보고(앞의 @는 뺀다)
 * Bluesky 공개 API(getProfiles는 핸들도 받는다)로 DID를 찾는다. 못 찾으면 null.
 */
export async function resolveActor(input: string): Promise<string | null> {
  const text = input.trim().replace(/^@/, "");
  if (text === "") return null;
  if (text.startsWith("did:")) return text;
  // 핸들은 점이 있는 도메인 모양이다 (예: alice.bsky.social). 아니면 묻지 않는다.
  if (!/^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(text)) return null;
  const res = await fetch(`${ENDPOINT}?${new URLSearchParams({ actors: text })}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as { profiles?: unknown };
  const first = Array.isArray(body.profiles) ? (body.profiles[0] as Record<string, unknown> | undefined) : undefined;
  return str(first?.did) ?? null;
}
