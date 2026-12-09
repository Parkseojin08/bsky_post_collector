import express, { type Express, type NextFunction, type Request, type Response } from "express";
import type { Server } from "node:http";
import type { CollectorStatus } from "../collector/index";
import { postsRouter, type Db } from "./posts";

// 조회 API 진입점 (6단계). GET /posts, GET /status.

export interface ApiDeps {
  db: Db;
  /** 수집기 상태 (GET /status, 6단계 판단 2). */
  getStatus: () => CollectorStatus;
}

/** Express 앱. 테스트에서 서버를 띄우지 않고 쓰기 위해 따로 뺐다. */
export function createApp(deps: ApiDeps): Express {
  const app = express();
  app.use(postsRouter(deps.db));
  app.get("/status", (_req, res) => {
    res.json(deps.getStatus());
  });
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

export function startApi(port: number, deps: ApiDeps): Promise<Server> {
  const app = createApp(deps);

  return new Promise((resolve, reject) => {
    const server = app.listen(port, (error?: Error) => {
      if (error) {
        reject(error);
        return;
      }
      console.log(`[api] ${port} 포트에서 시작`);
      resolve(server);
    });
  });
}
