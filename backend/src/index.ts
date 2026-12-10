import type { Server } from "node:http";
import { checkDbConnection, closeDb, db, openReadDb } from "./db/client";
import { posts } from "./db/schema";
import { collectorStatus, startCollector } from "./collector/index";
import { startApi, startStatusServer } from "./api/index";

// 수집기와 조회 API는 따로 실행한다 (수집기가 꺼져 있어도 저장된 글을 조회할 수 있게).
// - bun run collector: 수집기. 수집기 상태(GET /status)를 PORT_COLLECTOR로 연다. DB는 수집기 계정(DATABASE_URL).
// - bun run api: 조회 API(GET /posts)를 PORT_BACKEND로 연다. DB는 읽기 전용 계정(DATABASE_READ_URL)만 쓴다.
// 복구(7단계 판단 1): bun run recover --after-seq N (수집기 실행 방식과 같고 시작 지점만 다르다)
//   posts가 비어 있을 때만 시작한다. N 다음부터 아카이브에서 받은 뒤 실시간으로 넘어가 평소처럼 수집한다.
//   --after-seq는 필수이고 기본값이 없다 (아카이브 처음부터는 --after-seq 0).

const USAGE = "사용법: bun run recover --after-seq <seq>  (아카이브 처음부터는 --after-seq 0)";
const MODE_USAGE = "사용법: bun run collector | bun run api | bun run recover --after-seq <seq>";

type Mode = { kind: "collector"; afterSeq?: number } | { kind: "api" };

/** 실행 방식. recover는 시작 지점이 정해진 collector다. */
function parseMode(argv: string[]): Mode {
  const recover = parseRecoverArgs(argv);
  if (recover) return { kind: "collector", afterSeq: recover.afterSeq };
  if (argv.includes("collector")) return { kind: "collector" };
  if (argv.includes("api")) return { kind: "api" };
  throw new Error(`실행 방식이 없습니다. ${MODE_USAGE}`);
}

/** .env의 포트 값. 없거나 잘못되면 예외. */
function readPort(name: string): number {
  const port = Number(process.env[name]);
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`${name}가 올바르지 않습니다 (.env 확인)`);
  }
  return port;
}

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
let collectorDbOpen = false;
let readDb: ReturnType<typeof openReadDb> | undefined;
const collectorAbort = new AbortController();

async function main(): Promise<void> {
  const mode = parseMode(process.argv.slice(2));
  if (mode.kind === "api") {
    // 조회 API는 posts에 SELECT만 있는 별도 계정으로 접속한다 (백엔드 API 설계서).
    const port = readPort("PORT_BACKEND");
    readDb = openReadDb();
    await readDb.check();
    console.log("[db] 접속 성공 (조회 API 읽기 계정)");
    server = await startApi(port, { db: readDb.db });
    return;
  }

  const port = readPort("PORT_COLLECTOR");
  collectorDbOpen = true;
  await checkDbConnection();
  if (mode.afterSeq !== undefined) {
    // 이미 데이터가 있으면 모든 글이 "이미 있는 행에 create"로 errors에 쌓이므로 시작하지 않는다.
    const [existing] = await db.select({ uri: posts.uri }).from(posts).limit(1);
    if (existing) {
      throw new Error("posts가 비어 있지 않아 복구를 시작하지 않습니다. 비운 뒤 다시 실행하세요.");
    }
    if (!process.env.JETSTREAM_API_KEY) {
      throw new Error("복구에는 JETSTREAM_API_KEY가 필요합니다 (.env 확인)");
    }
    console.log(`[main] 복구 시작: seq ${mode.afterSeq} 다음부터 아카이브에서 받는다`);
  }
  console.log("[db] 접속 성공 (수집기 계정)");

  // 수집이 멈춰도(4xx 거절 등) 프로세스와 상태 서버는 남아 멈춘 이유를 /status로 보여 준다.
  server = await startStatusServer(port, () => collectorStatus.snapshot());
  collectorDone = startCollector(collectorAbort.signal, mode.afterSeq);
}

async function closeConnections(): Promise<void> {
  if (collectorDbOpen) await closeDb().catch((error) => console.error("[db] 연결 닫기 실패:", error));
  await readDb?.close().catch((error) => console.error("[db] 읽기 연결 닫기 실패:", error));
}

// 종료 순서: 수집기 중지 → 서버 닫기 → DB 연결 닫기
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[main] ${signal} 받음, 종료`);

  if (collectorDone) {
    collectorAbort.abort();
    // 수집기가 멈출 때까지 기다린다 (최대 5초).
    await Promise.race([collectorDone, new Promise((resolve) => setTimeout(resolve, 5000))]);
  }
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  await closeConnections();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

main().catch(async (error) => {
  console.error("[main] 시작 실패:", error);
  await closeConnections();
  process.exit(1);
});
