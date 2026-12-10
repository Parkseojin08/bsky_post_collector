import express, { type Express, type NextFunction, type Request, type Response } from "express";
import type { Server } from "node:http";
import type { CollectorStatus } from "../collector/index";
import { postsRouter, type Db } from "./posts";

// 조회 API (6단계)와 수집기 상태 서버.
// - 조회 API: GET /posts. 조회 API 프로세스(bun run api)가 PORT_BACKEND로 연다. DB는 읽기 전용 계정.
// - 상태 서버: GET /status. 수집기 상태는 수집기 프로세스의 메모리 값이라, 수집기 프로세스(bun run collector)가 PORT_COLLECTOR로 연다.
// - 관리 창구: 수집기 목록·켜기·끄기. 여러 수집기 모드(bun run collectors)가 PORT_SUPERVISOR로 연다 (이 컴퓨터에서만).
// 둘을 나눠 수집기가 꺼져 있어도 저장된 글은 조회할 수 있다.

export interface ApiDeps {
  db: Db;
}

/** 조회 API 앱. 테스트에서 서버를 띄우지 않고 쓰기 위해 따로 뺐다. */
export function createApp(deps: ApiDeps): Express {
  const app = express();
  app.use(postsRouter(deps.db));
  return withFallbackHandlers(app);
}

/** 요청이 이 컴퓨터에서 왔는지 (관리 요청은 이 컴퓨터에서만 받는다). Vite 프록시도 127.0.0.1에서 온다. */
function fromLocal(req: Request): boolean {
  const ip = req.socket.remoteAddress ?? "";
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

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

/** 없는 경로(JSON 404)와 처리하지 못한 오류 처리기를 붙인다. */
function withFallbackHandlers(app: Express): Express {
  // 없는 경로도 JSON으로 답한다 (Express 기본은 HTML).
  app.use((_req, res) => {
    res.status(404).json({ error: "없는 경로" });
  });
  // 처리하지 못한 오류 (DB 오류 등). 내부 메시지는 응답에 넣지 않고 로그에만 남긴다.
  // 오류에 4xx 상태가 붙어 있으면(Express·미들웨어가 표시한 잘못된 요청) 그 코드를 쓴다.
  // 응답을 이미 보내기 시작했으면 Express 기본 처리기로 넘긴다 (연결을 닫는다). (7단계 판단 4)
  app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    const status = (error as { status?: unknown; statusCode?: unknown } | null)?.status ?? (error as { statusCode?: unknown } | null)?.statusCode;
    if (typeof status === "number" && status >= 400 && status < 500) {
      res.status(status).json({ error: "잘못된 요청" });
      return;
    }
    console.error("[api] 처리 실패:", error);
    res.status(500).json({ error: "서버 오류" });
  });
  return app;
}

function listen(app: Express, port: number, label: string, host?: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const done = (error?: Error) => {
      if (error) {
        reject(error);
        return;
      }
      console.log(`[${label}] ${port} 포트에서 시작`);
      resolve(server);
    };
    const server = host ? app.listen(port, host, done) : app.listen(port, done);
  });
}

export function startApi(port: number, deps: ApiDeps): Promise<Server> {
  return listen(createApp(deps), port, "api");
}

export function startStatusServer(port: number, getStatus: () => CollectorStatus, onShutdown?: () => void): Promise<Server> {
  return listen(createStatusApp(getStatus, onShutdown), port, "status");
}

/** 관리 창구는 이 컴퓨터(127.0.0.1)에서만 연다. */
export function startSupervisorServer(port: number, control: SupervisorControl): Promise<Server> {
  return listen(createSupervisorApp(control), port, "supervisor", "127.0.0.1");
}
