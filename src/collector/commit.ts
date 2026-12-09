import { eq } from "drizzle-orm";
import type { db as Database } from "../db/client";
import { posts } from "../db/schema";
import type { JetstreamEvent } from "./jetstream";
import { COLLECTION } from "./jetstream";
import { REASON, buildUri, dbErrorReason, errorRowFromEvent, parseDatetime, recordError } from "./validate";

// 4-2. commit 처리 (docs/dev-steps/4-2, 이벤트 처리 명세서 2장·3장·4장).
// 형식 검사(4-1)를 통과한 commit 이벤트를 받아, URI로 행을 찾고 처리 표대로 저장·갱신·오류 기록·넘기기를 한다.
// 게시글 행은 지우지 않는다. 처리는 한 프로세스에서 이벤트 하나씩 순서대로 한다고 가정한다.
// errors 범위 (7단계 이후 결정, B안): errors에는 실제로 문제인 것(형식 오류, DB 오류)만 남긴다.
// 행 상태와 순서가 안 맞는 이벤트(행 없음, 삭제된 행, 삭제된 계정의 행)와 다시 받은 이벤트(이미 있는 행에 create)는
// errors에 남기지 않고 넘긴다 (result skipped, reason에 넘긴 이유). 행을 바꿀지 말지는 처리 표 그대로다.


/** errors reason 문구 (형식 오류) 와 넘김 이유 (이벤트 처리 명세서 4장, 4-2 판단 1·2). */
export const COMMIT_REASON = {
  // errors에 기록 (형식 오류)
  COLLECTION: "collection 오류",
  BAD_TIME: "time 형식 오류",
  // 넘김 이유 (errors에 남기지 않음)
  CREATE_EXISTING: "이미 있는 행에 create",
  CREATE_DELETED: "삭제된 행에 create",
  UPDATE_NO_ROW: "행 없음",
  UPDATE_DELETED: "삭제된 행에 update",
  DELETE_DELETED: "삭제된 행에 delete",
  ACCOUNT_DELETED: "삭제된 계정의 행에 create·update·delete",
  DELETE_NO_ROW: "행 없음", // update의 행 없음과 같은 문구 (명세서 4장)
} as const;

/** db 또는 트랜잭션. */
export type Db = Pick<typeof Database, "insert" | "select" | "update" | "transaction">;

export type CommitEvent = Extract<JetstreamEvent, { kind: "commit" }>;

/** 처리 결과 (로그·테스트용). */
export type CommitOutcome =
  | { result: "inserted" | "updated" | "deleted"; uri: string }
  /** 넘김. reason은 넘긴 이유 (errors에는 남기지 않음, 로그 요약용). */
  | { result: "skipped"; uri: string; reason: string }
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

/** errors에 기록한다 (형식 오류와 DB 오류만). */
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
        // 형식 오류가 먼저다 (넘김 이유와 겹치면 형식 오류만 errors에). 4-1 검사를 통과했으면 생기지 않는다.
        const record = commit.record as Record<string, unknown>;
        const createdAt = parseDatetime(record.createdAt);
        if (createdAt === null) return fail(db, event, raw, receivedAt, REASON.BAD_CREATED_AT);
        // 행 상태가 안 맞으면 넘긴다 (다시 받음, 삭제된 행, 삭제된 계정의 행)
        if (status === "existing") return { result: "skipped", uri, reason: COMMIT_REASON.CREATE_EXISTING };
        if (status !== undefined) {
          return { result: "skipped", uri, reason: deletedReason(status, COMMIT_REASON.CREATE_DELETED)! };
        }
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
        // 형식 오류: updated_at은 이벤트의 time. SDK·4-1 모두 time을 검사하지 않으므로 여기서 검사한다 (4-2 판단 4).
        // 넘김 이유와 겹치면 형식 오류만 errors에 남긴다.
        const updatedAt = parseDatetime(event.time);
        if (updatedAt === null) return fail(db, event, raw, receivedAt, COMMIT_REASON.BAD_TIME);
        // 행 상태가 안 맞으면 넘긴다 (행 없음, 삭제된 행, 삭제된 계정의 행)
        if (status === undefined) return { result: "skipped", uri, reason: COMMIT_REASON.UPDATE_NO_ROW };
        if (status !== "existing") {
          return { result: "skipped", uri, reason: deletedReason(status, COMMIT_REASON.UPDATE_DELETED)! };
        }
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
        if (status === undefined) return { result: "skipped", uri, reason: COMMIT_REASON.DELETE_NO_ROW };
        if (status !== "existing") {
          return { result: "skipped", uri, reason: deletedReason(status, COMMIT_REASON.DELETE_DELETED)! };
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
