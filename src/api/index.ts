import express from "express";
import type { Server } from "node:http";

// 조회 API 진입점. GET /posts(6단계)는 이후 단계에서 붙인다.
export function startApi(port: number): Promise<Server> {
  const app = express();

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
