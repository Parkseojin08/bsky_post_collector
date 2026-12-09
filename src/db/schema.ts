import { bigint, index, jsonb, pgEnum, pgTable, text, timestamp } from "drizzle-orm/pg-core";

// 테이블, enum, 인덱스는 사용자가 SQL로 직접 만들었다 (docs/DB 설계서.md).
// 이 파일은 그 구조를 Drizzle로 옮긴 것이며, drizzle-kit으로 DB에 적용하지 않는다.

// 3. enum
export const postType = pgEnum("post_type", ["create", "update", "delete"]);
export const postStatus = pgEnum("post_status", ["existing", "delete", "account_deleted"]);
export const errorType = pgEnum("error_type", ["create", "update", "delete", "error", "account"]);

// 1. 게시글 테이블
export const posts = pgTable(
  "posts",
  {
    uri: text("uri").primaryKey(),
    did: text("did").notNull(),
    record: jsonb("record").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }),
    seq: bigint("seq", { mode: "number" }).notNull(),
    type: postType("type").notNull(),
    status: postStatus("status").notNull(),
  },
  // 4. 인덱스 (uri는 기본 키라 자동 생성)
  (t) => [
    index("posts_seq_idx").on(t.seq),
    index("posts_created_at_idx").on(t.createdAt),
    index("posts_did_idx").on(t.did),
  ],
);

// 2. 오류 테이블
export const errors = pgTable("errors", {
  errorId: bigint("error_id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  raw: text("raw").notNull(),
  reason: text("reason").array().notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true, mode: "date" }).notNull(),
  uri: text("uri"),
  did: text("did"),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }),
  seq: bigint("seq", { mode: "number" }),
  type: errorType("type"),
});

export type Post = typeof posts.$inferSelect;
export type NewPost = typeof posts.$inferInsert;
export type ErrorRow = typeof errors.$inferSelect;
export type NewErrorRow = typeof errors.$inferInsert;
