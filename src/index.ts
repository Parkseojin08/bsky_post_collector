import type { Server } from "node:http";
import { checkDbConnection, closeDb, db } from "./db/client";
import { collectorStatus, startCollector } from "./collector/index";
import { startApi } from "./api/index";

// 수집기와 조회 API를 한 프로세스로 실행한다 (1단계 정한 내용).
let server: Server | undefined;
let shuttingDown = false;
let collectorDone: Promise<void> | undefined;
const collectorAbort = new AbortController();

async function main(): Promise<void> {
  await checkDbConnection();
  console.log("[db] 접속 성공");

  const port = Number(process.env.PORT_BACKEND);
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error("PORT_BACKEND가 올바르지 않습니다 (.env 확인)");
  }

  server = await startApi(port, { db, getStatus: () => collectorStatus.snapshot() });
  collectorDone = startCollector(collectorAbort.signal);
}

// 종료 순서: 수집기 중지 → API 서버 닫기 → DB 연결 닫기
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[main] ${signal} 받음, 종료`);

  collectorAbort.abort();
  // 수집기가 멈출 때까지 기다린다 (최대 5초).
  await Promise.race([collectorDone, new Promise((resolve) => setTimeout(resolve, 5000))]);
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  await closeDb().catch((error) => console.error("[db] 연결 닫기 실패:", error));
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

main().catch(async (error) => {
  console.error("[main] 시작 실패:", error);
  await closeDb().catch(() => {});
  process.exit(1);
});
