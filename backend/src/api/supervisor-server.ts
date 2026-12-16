import express, { type Express } from "express";
import type { Server } from "node:http";
import { fromLocal, listen, withFallbackHandlers } from "./http";

// 관리 창구: 수집기 목록·켜기·끄기. 감독 프로세스(bun run collectors, src/supervisor.ts)가 PORT_SUPERVISOR로 연다 (이 컴퓨터에서만).

/** 관리 창구가 보여 주는 수집기 하나. */
export interface ManagedCollector {
  port: number;
  /** 관리 창구가 띄운 프로세스가 살아 있는지 */
  running: boolean;
  /** 끄는 중이면 true */
  stopping: boolean;
  pid: number | null;
  started_at: string | null;
}

export interface SupervisorControl {
  list: () => ManagedCollector[];
  /** 켠다. 목록에 없는 포트면 "unknown", 이미 켜져 있으면 "running". */
  start: (port: number) => "ok" | "unknown" | "running";
  /** 끈다 (정리하며 끝내고, 10초 안에 안 끝나면 강제로). 목록에 없으면 "unknown", 꺼져 있으면 "stopped". */
  stop: (port: number) => Promise<"ok" | "unknown" | "stopped">;
}

/**
 * 관리 창구 앱 (bun run collectors가 연다).
 * GET /collectors, POST /collectors/:port/start, POST /collectors/:port/stop. 이 컴퓨터에서 온 요청만 받는다.
 */
export function createSupervisorApp(control: SupervisorControl): Express {
  const app = express();
  app.use((req, res, next) => {
    if (fromLocal(req)) return next();
    res.status(403).json({ error: "이 컴퓨터에서만 쓸 수 있음" });
  });
  app.get("/collectors", (_req, res) => {
    res.json({ collectors: control.list() });
  });
  const portOf = (value: string) => (/^\d{1,5}$/.test(value) ? Number(value) : NaN);
  app.post("/collectors/:port/start", (req, res) => {
    const result = control.start(portOf(String(req.params.port)));
    if (result === "unknown") res.status(404).json({ error: "PORT_COLLECTORS에 없는 포트" });
    else if (result === "running") res.status(409).json({ error: "이미 켜져 있음" });
    else res.status(202).json({ starting: true });
  });
  app.post("/collectors/:port/stop", async (req, res, next) => {
    try {
      const result = await control.stop(portOf(String(req.params.port)));
      if (result === "unknown") res.status(404).json({ error: "PORT_COLLECTORS에 없는 포트" });
      else if (result === "stopped") res.status(409).json({ error: "이미 꺼져 있음" });
      else res.json({ stopped: true });
    } catch (error) {
      next(error);
    }
  });
  return withFallbackHandlers(app);
}

/** 관리 창구는 이 컴퓨터(127.0.0.1)에서만 연다. */
export function startSupervisorServer(port: number, control: SupervisorControl): Promise<Server> {
  return listen(createSupervisorApp(control), port, "supervisor", "127.0.0.1");
}
