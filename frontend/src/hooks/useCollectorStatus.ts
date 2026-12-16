import { useCallback, useEffect, useState } from "react";
import {
  ApiError,
  COLLECTOR_PORTS,
  SUPERVISOR_ENABLED,
  getCollectorStatus,
  getManagedCollectors,
  type ManagedCollector,
} from "../api/backend";
import type { CollectorSnapshot } from "../lib/collectors";
import { errorText } from "../lib/format";

const STATUS_POLL_MS = 5000;

export interface CollectorStatusState {
  /** PORT_COLLECTORS의 수집기마다 마지막으로 읽은 GET /status */
  collectors: CollectorSnapshot[];
  /** 관리 창구(bun run collectors)가 알려 준 수집기 프로세스 목록. list가 null이면 아직 모르거나 닿지 못함 */
  managed: { list: ManagedCollector[] | null; error: string | null };
  /** 지금 바로 다시 읽는다 (켜기·끄기 직후) */
  refresh: () => void;
}

/** 수집기 상태를 5초마다 모든 포트에 동시에 묻는다 (상태 탭과 머리글 요약이 같이 쓴다). */
export function useCollectorStatus(): CollectorStatusState {
  const [collectors, setCollectors] = useState<CollectorSnapshot[]>(() =>
    COLLECTOR_PORTS.map((port) => ({ port, status: null, fetchedAt: null, error: null, offline: false })),
  );
  // 관리 창구(bun run collectors)가 알려 주는 수집기 프로세스 목록. 켜고 끄기에 쓴다. null이면 아직 모름.
  const [managed, setManaged] = useState<{ list: ManagedCollector[] | null; error: string | null }>({ list: null, error: null });
  // 켜기·끄기 직후 바로 다시 읽도록 바꾸는 값
  const [pollKey, setPollKey] = useState(0);

  // 수집기 상태는 5초마다 모든 포트에 동시에 묻는다. 앞 요청이 아직 안 끝났으면 취소하고 새로 보낸다.
  useEffect(() => {
    let controller: AbortController | null = null;
    const update = (port: number, patch: Partial<CollectorSnapshot>) =>
      setCollectors((prev) => prev.map((s) => (s.port === port ? { ...s, ...patch } : s)));
    const load = async () => {
      controller?.abort();
      const current = new AbortController();
      controller = current;
      await Promise.all([
        ...COLLECTOR_PORTS.map(async (port) => {
          try {
            const status = await getCollectorStatus(port, current.signal);
            update(port, { status, fetchedAt: Date.now(), error: null, offline: false });
          } catch (e) {
            if (current.signal.aborted) return;
            update(port, { error: errorText(e), offline: e instanceof ApiError && e.status === 0 });
          }
        }),
        (async () => {
          if (!SUPERVISOR_ENABLED) return;
          try {
            setManaged({ list: await getManagedCollectors(current.signal), error: null });
          } catch (e) {
            if (!current.signal.aborted) setManaged({ list: null, error: errorText(e) });
          }
        })(),
      ]);
    };
    void load();
    const timer = setInterval(load, STATUS_POLL_MS);
    return () => {
      clearInterval(timer);
      controller?.abort();
    };
  }, [pollKey]);

  const refresh = useCallback(() => setPollKey((k) => k + 1), []);
  return { collectors, managed, refresh };
}
