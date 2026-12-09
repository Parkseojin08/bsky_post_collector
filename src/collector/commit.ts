import { eq } from "drizzle-orm";
import type { db as Database } from "../db/client";
import { posts } from "../db/schema";
import type { JetstreamEvent } from "./jetstream";
import { COLLECTION } from "./jetstream";
import { REASON, buildUri, dbErrorReason, errorRowFromEvent, parseDatetime, recordError } from "./validate";

// 4-2. commit 처리 (docs/dev-steps/4-2, 이벤트 처리 명세서 2장·3장·4장).
// 형식 검사(4-1)를 통과한 commit 이벤트를 받아, URI로 행을 찾고 처리 표대로 저장·갱신·오류 기록·넘기기를 한다.
// 게시글 행은 지우지 않는다. 처리는 한 프로세스에서 이벤트 하나씩 순서대로 한다고 가정한다.


/** reason 문구 (이벤트 처리 명세서 4장, 4-2 판단 1·2). */
export const COMMIT_REASON = {
  COLLECTION: "collection 오류",
  CREATE_EXISTING: "이미 있는 행에 create",
  CREATE_DELETED: "삭제된 행에 create",
  UPDATE_NO_ROW: "행 없음",
  UPDATE_DELETED: "삭제된 행에 update",
  DELETE_DELETED: "삭제된 행에 delete",
  ACCOUNT_DELETED: "삭제된 계정의 행에 create·update·delete",
  BAD_TIME: "time 형식 오류",
} as const;

/** db 또는 트랜잭션. */
export type Db = Pick<typeof Database, "insert" | "select" | "update" | "transaction">;

export type CommitEvent = Extract<JetstreamEvent, { kind: "commit" }>;

/** 처리 결과 (로그·테스트용). */
export type CommitOutcome =
  | { result: "inserted" | "updated" | "deleted"; uri: string }
  | { result: "skipped"; uri: string }
  | { result: "error"; reasons: string[]; errorId: number };

type RowStatus = "existing" | "delete" | "account_deleted";

/**
 * posts 쓰기를 하위 트랜잭션으로 감싼다. db면 트랜잭션, 트랜잭션 안이면 savepoint가 된다.
 * 쓰기가 실패해도 그 쓰기만 되돌려져, 이어지는 errors 기록이 같은 연결에서 정상으로 실행된다.
 */
async function write(db: Db, fn: (w: Db) => Promise<unknown>): Promise<{ error: unknown } | null> {
  try {
    await db.transaction(async (tx) => {
      await fn(tx);
    });
    return null;
  } catch (error) {
    return { error };
  }
}

/** 처리 표의 "오류 기록" 칸: reason들을 errors에 기록한다 (행 상태 오류와 형식 오류는 함께 담는다, 명세서 4장). */
async function fail(
  db: Db,
  event: CommitEvent,
  raw: string,
  receivedAt: Date,
  reason: string | string[],
): Promise<CommitOutcome> {
  const reasons = Array.isArray(reason) ? reason : [reason];
  const errorId = await recordError(db, errorRowFromEvent(event, raw, receivedAt, reasons));
  return { result: "error", reasons, errorId };
}

/** 행 상태가 삭제 계열일 때의 reason (account_deleted는 4-3 문구). */
function deletedReason(status: RowStatus, forDelete: string): string | null {
  if (status === "account_deleted") return COMMIT_REASON.ACCOUNT_DELETED;
  if (status === "delete") return forDelete;
  return null;
}

/**
 * 형식 검사를 통과한 commit 이벤트 하나를 처리한다.
 * posts 쓰기가 DB에서 실패하면 DB 오류 메시지를 reason으로 errors에 기록한다.
 * errors 기록 자체가 실패하면 예외를 그대로 던진다 (4-4에서 처리).
 */
export async function handleCommit(
  db: Db,
  event: CommitEvent,
  raw: string,
  receivedAt: Date,
): Promise<CommitOutcome> {
  const { commit } = event;

  // 1. URI (4-2 판단 1: collection이 없거나 게시글이 아니면 오류)
  const uri = commit.collection === COLLECTION ? buildUri(event.did, commit.collection, commit.rkey) : null;
  if (uri === null) return fail(db, event, raw, receivedAt, COMMIT_REASON.COLLECTION);

  // 2. 행 조회
  const [row] = await db.select({ status: posts.status }).from(posts).where(eq(posts.uri, uri));
  const status: RowStatus | undefined = row?.status;

  // 3. 처리 표. posts 쓰기가 실패하면 (예: jsonb가 받지 않는 문자) DB 오류 메시지를 reason으로 기록한다.
  // try/catch는 write() 안에만 둔다. errors 기록(fail) 실패는 잡지 않고 그대로 던진다.
  switch (commit.operation) {
      case "create": {
        const reasons: string[] = [];
        // 행 상태 오류
        if (status === "existing") reasons.push(COMMIT_REASON.CREATE_EXISTING);
        else if (status !== undefined) reasons.push(deletedReason(status, COMMIT_REASON.CREATE_DELETED)!);
        // 형식 오류. 4-1 검사를 통과했으면 생기지 않는다. 검사 없이 불렸을 때를 위해 한 번 더 확인한다.
        const record = commit.record as Record<string, unknown>;
        const createdAt = parseDatetime(record.createdAt);
        if (createdAt === null) reasons.push(REASON.BAD_CREATED_AT);
        if (reasons.length > 0 || createdAt === null) return fail(db, event, raw, receivedAt, reasons);
        const failed = await write(db, (w) => w.insert(posts).values({
          uri,
          did: event.did,
          record,
          createdAt,
          updatedAt: null,
          seq: event.seq,
          type: "create",
          status: "existing",
        }));
        if (failed) return fail(db, event, raw, receivedAt, dbErrorReason(failed.error));
        return { result: "inserted", uri };
      }

      case "update": {
        const reasons: string[] = [];
        // 행 상태 오류
        if (status === undefined) reasons.push(COMMIT_REASON.UPDATE_NO_ROW);
        else if (status !== "existing") reasons.push(deletedReason(status, COMMIT_REASON.UPDATE_DELETED)!);
        // 형식 오류: updated_at은 이벤트의 time. SDK·4-1 모두 time을 검사하지 않으므로 여기서 검사한다 (4-2 판단 4).
        // 행 상태 오류와 함께 있으면 둘 다 담는다 (명세서 4장).
        const updatedAt = parseDatetime(event.time);
        if (updatedAt === null) reasons.push(COMMIT_REASON.BAD_TIME);
        if (reasons.length > 0 || updatedAt === null) return fail(db, event, raw, receivedAt, reasons);
        const failed = await write(db, (w) => w
          .update(posts)
          .set({
            record: commit.record as Record<string, unknown>,
            seq: event.seq,
            updatedAt,
            type: "update",
          })
          .where(eq(posts.uri, uri)));
        if (failed) return fail(db, event, raw, receivedAt, dbErrorReason(failed.error));
        return { result: "updated", uri };
      }

      case "delete": {
        if (status === undefined) return { result: "skipped", uri };
        if (status !== "existing") {
          return fail(db, event, raw, receivedAt, deletedReason(status, COMMIT_REASON.DELETE_DELETED)!);
        }
        const failed = await write(db, (w) => w
          .update(posts)
          .set({ status: "delete", type: "delete", seq: event.seq })
          .where(eq(posts.uri, uri)));
        if (failed) return fail(db, event, raw, receivedAt, dbErrorReason(failed.error));
        return { result: "deleted", uri };
      }
  }
}
