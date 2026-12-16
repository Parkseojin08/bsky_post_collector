import express, { type Express } from "express";
import type { Server } from "node:http";
import { listen, withFallbackHandlers } from "./http";
import { postsRouter, type Db } from "./posts";

// 조회 API (6단계): GET /posts. 조회 API 프로세스(bun run api)가 PORT_BACKEND로 연다. DB는 읽기 전용 계정.
// 수집기와 따로 실행하므로 수집기가 꺼져 있어도 저장된 글은 조회할 수 있다.
// 같은 폴더의 다른 서버: status-server.ts(수집기 상태 GET /status), supervisor-server.ts(관리 창구). 공통은 http.ts.

export interface ApiDeps {
  db: Db;
}

/** 조회 API 앱. 테스트에서 서버를 띄우지 않고 쓰기 위해 따로 뺐다. */
export function createApp(deps: ApiDeps): Express {
  const app = express();
  app.use(postsRouter(deps.db));
  return withFallbackHandlers(app);
}

export function startApi(port: number, deps: ApiDeps): Promise<Server> {
  return listen(createApp(deps), port, "api");
}
