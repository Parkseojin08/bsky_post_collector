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
