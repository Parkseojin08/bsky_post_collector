import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

const databaseUrl = process.env.DATABASE_URL;

/**
 * DATABASE_URL이 없을 때 client·db 대신 두는 값. 불러오는 것만으로는 오류가 나지 않고, 실제로 쓰려고 할 때 오류를 낸다.
 * 조회 API(bun run api)는 읽기 전용 연결(DATABASE_READ_URL)만 쓰므로 DATABASE_URL 없이도 켜져야 한다.
 */
function missingDatabaseUrl<T extends object>(): T {
  const fail = (): never => {
    throw new Error("DATABASE_URL이 설정되지 않았습니다 (.env 확인)");
  };
  return new Proxy(function () {} as unknown as T, { get: fail, apply: fail, has: fail });
}

const createdClient = databaseUrl ? postgres(databaseUrl) : undefined;
/** 수집기 계정 연결 (postgres.js). 접속은 처음 쿼리를 보낼 때 한다. */
export const client: postgres.Sql = createdClient ?? missingDatabaseUrl<postgres.Sql>();
const createdDb = createdClient ? drizzle({ client: createdClient }) : undefined;
/** 수집기 계정 DB (drizzle). DATABASE_URL이 없으면 쓰는 순간 오류. */
export const db: NonNullable<typeof createdDb> = createdDb ?? missingDatabaseUrl<NonNullable<typeof createdDb>>();

/** 이 프로세스가 수집기 연결을 쓰기 시작했는지 (checkDbConnection을 불렀는지). closeAllDb가 이것만 닫는다. */
let collectorDbUsed = false;
/** 열어 둔 읽기 전용 연결의 닫기 함수 */
const openReadClosers = new Set<() => Promise<void>>();

// DB 접속 확인. 실패하면 예외를 그대로 던진다. 부른 뒤에는 실패해도 closeAllDb가 이 연결을 닫는다.
export async function checkDbConnection(): Promise<void> {
  collectorDbUsed = true;
  await db.execute(sql`select 1`);
}

export async function closeDb(): Promise<void> {
  await createdClient?.end();
}

/**
 * 조회 API용 읽기 전용 연결 (백엔드 API 설계서: posts에 SELECT만 있는 별도 계정, .env DATABASE_READ_URL).
 * 수집기와 테스트는 쓰지 않으므로, 필요한 곳(src/index.ts)에서만 연다.
 */
export function openReadDb() {
  const readUrl = process.env.DATABASE_READ_URL;
  if (!readUrl) {
    throw new Error("DATABASE_READ_URL이 설정되지 않았습니다 (.env 확인)");
  }
  const readClient = postgres(readUrl);
  const readDb = drizzle({ client: readClient });
  const close = async () => {
    openReadClosers.delete(close);
    await readClient.end();
  };
  openReadClosers.add(close);
  return {
    db: readDb,
    check: async () => {
      await readDb.execute(sql`select 1 from posts limit 1`);
    },
    close,
  };
}

/**
 * 이 프로세스가 연 DB 연결을 모두 닫는다 (종료할 때). 수집기 연결은 checkDbConnection을 불렀을 때만,
 * 읽기 전용 연결은 열어 둔 것만 닫는다. 닫기가 실패해도 예외를 던지지 않고 콘솔에 남긴다.
 */
export async function closeAllDb(): Promise<void> {
  if (collectorDbUsed) await closeDb().catch((error) => console.error("[db] 연결 닫기 실패:", error));
  for (const close of [...openReadClosers]) {
    await close().catch((error) => console.error("[db] 읽기 연결 닫기 실패:", error));
  }
}
