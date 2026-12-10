import express, { type Express, type NextFunction, type Request, type Response } from "express";
import type { Server } from "node:http";
import type { CollectorStatus } from "../collector/index";
import { postsRouter, type Db } from "./posts";

// 조회 API (6단계)와 수집기 상태 서버.
// - 조회 API: GET /posts. 조회 API 프로세스(bun run api)가 PORT_BACKEND로 연다. DB는 읽기 전용 계정.
// - 상태 서버: GET /status. 수집기 상태는 수집기 프로세스의 메모리 값이라, 수집기 프로세스(bun run collector)가 PORT_COLLECTOR로 연다.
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

/** 수집기 상태 앱 (GET /status, 6단계 판단 2). */
export function createStatusApp(getStatus: () => CollectorStatus): Express {
  const app = express();
  app.get("/status", (_req, res) => {
    res.json(getStatus());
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

function listen(app: Express, port: number, label: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, (error?: Error) => {
      if (error) {
        reject(error);
        return;
      }
      console.log(`[${label}] ${port} 포트에서 시작`);
      resolve(server);
    });
  });
}

export function startApi(port: number, deps: ApiDeps): Promise<Server> {
  return listen(createApp(deps), port, "api");
}

export function startStatusServer(port: number, getStatus: () => CollectorStatus): Promise<Server> {
  return listen(createStatusApp(getStatus), port, "status");
}
