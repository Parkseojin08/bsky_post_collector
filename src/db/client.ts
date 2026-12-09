import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error("DATABASE_URL이 설정되지 않았습니다 (.env 확인)");
}

export const client = postgres(databaseUrl);
export const db = drizzle({ client });

// DB 접속 확인. 실패하면 예외를 그대로 던진다.
export async function checkDbConnection(): Promise<void> {
  await db.execute(sql`select 1`);
}

export async function closeDb(): Promise<void> {
  await client.end();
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
  return {
    db: readDb,
    check: async () => {
      await readDb.execute(sql`select 1 from posts limit 1`);
    },
    close: async () => {
      await readClient.end();
    },
  };
}
