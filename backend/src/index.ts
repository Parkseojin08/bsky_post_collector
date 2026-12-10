import type { Server } from "node:http";
import { checkDbConnection, closeDb, db, openReadDb } from "./db/client";
import { posts } from "./db/schema";
import { collectorStatus, startCollector } from "./collector/index";
import { startApi } from "./api/index";

// 수집기와 조회 API를 한 프로세스로 실행한다 (1단계 정한 내용).
// 복구(7단계 판단 1): bun run recover --after-seq N
//   posts가 비어 있을 때만 시작한다. N 다음부터 아카이브에서 받은 뒤 실시간으로 넘어가 평소처럼 수집한다.
//   --after-seq는 필수이고 기본값이 없다 (아카이브 처음부터는 --after-seq 0).

const USAGE = "사용법: bun run recover --after-seq <seq>  (아카이브 처음부터는 --after-seq 0)";

/** 명령 인자. recover가 아니면 undefined, recover인데 --after-seq가 잘못되면 예외. */
function parseRecoverArgs(argv: string[]): { afterSeq: number } | undefined {
  if (!argv.includes("recover")) return undefined;
  const i = argv.indexOf("--after-seq");
  const value = i >= 0 ? argv[i + 1] : undefined;
  // 1e15 이상은 v2 cursor에서 시각(unix µs)으로 해석되므로 받지 않는다.
  if (value === undefined || !/^\d+$/.test(value) || Number(value) >= 1e15) {
    throw new Error(`--after-seq가 없거나 올바르지 않습니다. ${USAGE}`);
  }
  return { afterSeq: Number(value) };
}
let server: Server | undefined;
let shuttingDown = false;
let collectorDone: Promise<void> | undefined;
let readDb: ReturnType<typeof openReadDb> | undefined;
const collectorAbort = new AbortController();

async function main(): Promise<void> {
  const recover = parseRecoverArgs(process.argv.slice(2));
  await checkDbConnection();
  if (recover) {
    // 이미 데이터가 있으면 모든 글이 "이미 있는 행에 create"로 errors에 쌓이므로 시작하지 않는다.
    const [existing] = await db.select({ uri: posts.uri }).from(posts).limit(1);
    if (existing) {
      throw new Error("posts가 비어 있지 않아 복구를 시작하지 않습니다. 비운 뒤 다시 실행하세요.");
    }
    if (!process.env.JETSTREAM_API_KEY) {
      throw new Error("복구에는 JETSTREAM_API_KEY가 필요합니다 (.env 확인)");
    }
    console.log(`[main] 복구 시작: seq ${recover.afterSeq} 다음부터 아카이브에서 받는다`);
  }
  // 조회 API는 posts에 SELECT만 있는 별도 계정으로 접속한다 (백엔드 API 설계서).
  readDb = openReadDb();
  await readDb.check();
  console.log("[db] 접속 성공 (수집기 계정, 조회 API 읽기 계정)");

  const port = Number(process.env.PORT_BACKEND);
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error("PORT_BACKEND가 올바르지 않습니다 (.env 확인)");
  }

  server = await startApi(port, { db: readDb.db, getStatus: () => collectorStatus.snapshot() });
  collectorDone = startCollector(collectorAbort.signal, recover?.afterSeq);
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
  await readDb?.close().catch((error) => console.error("[db] 읽기 연결 닫기 실패:", error));
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

main().catch(async (error) => {
  console.error("[main] 시작 실패:", error);
  await closeDb().catch(() => {});
  await readDb?.close().catch(() => {});
  process.exit(1);
});
