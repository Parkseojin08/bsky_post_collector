import type { Express, NextFunction, Request, Response } from "express";
import type { Server } from "node:http";

// HTTP 서버 공통: 조회 API, 수집기 상태 서버, 관리 창구가 같이 쓴다.

/** 요청이 이 컴퓨터에서 왔는지 (관리 요청은 이 컴퓨터에서만 받는다). Vite 프록시도 127.0.0.1에서 온다. */
export function fromLocal(req: Request): boolean {
  const ip = req.socket.remoteAddress ?? "";
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

/** 없는 경로(JSON 404)와 처리하지 못한 오류 처리기를 붙인다. */
export function withFallbackHandlers(app: Express): Express {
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

export function listen(app: Express, port: number, label: string, host?: string): Promise<Server> {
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
