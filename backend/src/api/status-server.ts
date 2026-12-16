import express, { type Express } from "express";
import type { Server } from "node:http";
import type { CollectorStatus } from "../collector/status";
import { fromLocal, listen, withFallbackHandlers } from "./http";

// 수집기 상태 서버: 수집기 상태는 수집기 프로세스의 메모리 값이라, 수집기 프로세스(bun run collector --port N)가 그 포트로 연다.
// 포트는 --port N, 없으면 .env PORT_COLLECTORS의 첫 번째.

/**
 * 수집기 상태 앱 (GET /status, 6단계 판단 2).
 * onShutdown이 있으면 POST /shutdown도 연다: 관리 창구가 수집기를 정리하며 끝내게 할 때 쓴다 (이 컴퓨터에서만).
 */
export function createStatusApp(getStatus: () => CollectorStatus, onShutdown?: () => void): Express {
  const app = express();
  app.get("/status", (_req, res) => {
    res.json(getStatus());
  });
  if (onShutdown) {
    app.post("/shutdown", (req, res) => {
      if (!fromLocal(req)) {
        res.status(403).json({ error: "이 컴퓨터에서만 끌 수 있음" });
        return;
      }
      res.status(202).json({ stopping: true });
      onShutdown();
    });
  }
  return withFallbackHandlers(app);
}

export function startStatusServer(port: number, getStatus: () => CollectorStatus, onShutdown?: () => void): Promise<Server> {
  return listen(createStatusApp(getStatus, onShutdown), port, "status");
}
