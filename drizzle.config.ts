import { defineConfig } from "drizzle-kit";

// 테이블은 사용자가 SQL로 직접 만든다. drizzle-kit의 generate, migrate, push는 실행하지 않는다.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dbCredentials: {
    url: process.env.DATABASE_URL!,
  },
});
