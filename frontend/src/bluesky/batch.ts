// 외부 API에 키(DID, 글 URI)를 모아 한 번에 묻고 결과를 페이지 동안 기억하는 공통 도우미.
// 프로필(profiles.ts)과 Bluesky 라벨(moderation.ts)이 같이 쓴다.
import { useEffect, useSyncExternalStore } from "react";

export interface BatchStore<V> {
  /** 값. undefined: 아직 받는 중, null: 응답에 없음(없는 계정·글) 또는 조회 실패. */
  use(key: string): V | null | undefined;
}

/**
 * @param fetchBatch 키 묶음(최대 size개)을 받아 찾은 값만 Map으로 돌려준다. 실패하면 예외.
 * 응답에 없는 키와 실패한 묶음의 키는 null로 기억해 다시 묻지 않는다.
 */
export function createBatchStore<V>(name: string, size: number, fetchBatch: (keys: string[]) => Promise<Map<string, V>>): BatchStore<V> {
  const cache = new Map<string, V | null>();
  const pending = new Set<string>();
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const notify = () => {
    for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };

  const run = async (keys: string[]) => {
    try {
      const found = await fetchBatch(keys);
      for (const [key, value] of found) cache.set(key, value);
    } catch (error) {
      console.warn(`[${name}] 조회 실패:`, error);
    }
    for (const key of keys) if (!cache.has(key)) cache.set(key, null);
    notify();
  };

  // 짧게 기다렸다가 모인 키를 size개씩 묻는다 (목록 한 페이지를 요청 몇 개로).
  const flush = () => {
    timer = null;
    const keys = [...pending];
    pending.clear();
    for (let i = 0; i < keys.length; i += size) void run(keys.slice(i, i + size));
  };

  const request = (key: string) => {
    if (cache.has(key) || pending.has(key)) return;
    pending.add(key);
    timer ??= setTimeout(flush, 50);
  };

  return {
    use(key: string) {
      useEffect(() => request(key), [key]);
      return useSyncExternalStore(subscribe, () => cache.get(key));
    },
  };
}
