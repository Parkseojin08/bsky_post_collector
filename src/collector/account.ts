import { and, eq } from "drizzle-orm";
import type { db as Database } from "../db/client";
import { posts } from "../db/schema";
import type { JetstreamEvent } from "./jetstream";
import { dbErrorReason, errorRowFromEvent, recordError } from "./validate";

// 4-3. account 처리 (docs/dev-steps/4-3, 이벤트 처리 명세서 3장 account 이벤트).
// 계정 삭제(active false, status deleted)면 그 DID의 게시글을 account_deleted로 바꾼다.
// 삭제된 계정의 게시글에 오는 create·update·delete의 오류는 4-2 handleCommit이 기록한다.

/** db 또는 트랜잭션. */
export type Db = Pick<typeof Database, "insert" | "update" | "transaction">;

export type AccountEvent = Extract<JetstreamEvent, { kind: "account" }>;

/** 처리 결과 (로그·테스트용). */
export type AccountOutcome =
  | { result: "account_deleted"; did: string; count: number }
  | { result: "skipped"; did: string; why: "out_of_scope" | "no_existing_posts" }
  | { result: "error"; reason: string; errorId: number };

/**
 * 형식 검사를 통과한 account 이벤트 하나를 처리한다.
 * - active false, status deleted: 그 DID의 existing 게시글을 account_deleted로, seq는 payload seq (4-3 판단 1). type은 그대로.
 * - existing 게시글이 없거나 그 밖의 상태: 넘긴다.
 * 갱신이 DB에서 실패하면 DB 오류 메시지를 reason으로 errors에 기록한다. errors 기록 실패는 그대로 던진다 (4-4).
 */
export async function handleAccount(
  db: Db,
  event: AccountEvent,
  raw: string,
  receivedAt: Date,
): Promise<AccountOutcome> {
  const did = event.did;
  const { active, status } = event.account;

  // 그 밖의 상태 (takendown, suspended, deactivated, throttled, active true): 범위 밖
  if (active !== false || status !== "deleted") {
    return { result: "skipped", did, why: "out_of_scope" };
  }

  // 조회와 갱신을 UPDATE 하나로 한다. 바뀐 행 수가 0이면 "게시글 없음"으로 넘긴다.
  // 하위 트랜잭션(바깥이 트랜잭션이면 savepoint)으로 감싸, 실패해도 이어지는 errors 기록이 막히지 않게 한다 (4-2와 같은 방식).
  let count: number;
  try {
    count = await db.transaction(async (tx) => {
      const updated = await tx
        .update(posts)
        .set({ status: "account_deleted", seq: event.seq }) // payload의 seq (account 안의 seq는 relay 값)
        .where(and(eq(posts.did, did), eq(posts.status, "existing")))
        .returning({ uri: posts.uri });
      return updated.length;
    });
  } catch (error) {
    const reason = dbErrorReason(error);
    const errorId = await recordError(db, errorRowFromEvent(event, raw, receivedAt, [reason]));
    return { result: "error", reason, errorId };
  }

  // existing 게시글이 없음: 처음부터 없거나, 이미 account_deleted·delete인 경우 (같은 계정 삭제가 다시 와도 여기로 온다)
  if (count === 0) return { result: "skipped", did, why: "no_existing_posts" };
  return { result: "account_deleted", did, count };
}
