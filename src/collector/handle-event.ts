import type { XrpcSubscriptionError } from "@bsky/jetstream";
import type { db as Database } from "../db/client";
import type { NewErrorRow } from "../db/schema";
import type { JetstreamEvent } from "./jetstream";
import { handleAccount, type AccountOutcome } from "./account";
import { handleCommit, type CommitOutcome } from "./commit";
import {
  RecordErrorFailed,
  checkEvent,
  dbErrorReason,
  errorRowFromEvent,
  errorRowFromMalformed,
  recordError,
} from "./validate";

// 4-4: 이벤트 하나를 판단 순서대로 처리한다 (4단계 3장).
// 1. JSON 해석: SDK가 한다. 실패하면 onMalformed → handleMalformed.
// 2. 이벤트 종류: commit·account가 아니면 넘긴다.
// 3. 형식 검사 (4-1): 실패하면 errors에 기록하고 끝낸다.
// 4~5. 행 조회와 상태별 처리: commit은 4-2, account는 4-3.
//
// 4-4 판단 2: DB 자체가 실패해도(조회 실패, errors 기록 실패) 예외를 밖으로 던지지 않는다.
// 콘솔에 남기고 다음 이벤트로 넘어간다.

export type Db = Pick<typeof Database, "insert" | "select" | "update" | "transaction">;

export const SERVER_ERROR_REASON_PREFIX = "서버 오류 프레임: ";

export type HandleOutcome =
  | { result: "ignored"; kind: string }
  | { result: "invalid"; reasons: string[]; errorId: number | null }
  | { result: "commit"; outcome: CommitOutcome }
  | { result: "account"; outcome: AccountOutcome }
  | { result: "failed"; reason: string; errorId: number | null };

/** SDK가 정상 해석해 넘긴 이벤트 (onEvent). */
export async function handleEvent(
  db: Db,
  event: JetstreamEvent,
  raw: string,
  receivedAt: Date,
): Promise<HandleOutcome> {
  // 2. 이벤트 종류. kinds 필터로 commit·account만 오지만, 서버가 다른 것을 보내도 넘기도록 코드에서도 확인한다.
  if (event.kind !== "commit" && event.kind !== "account") {
    return { result: "ignored", kind: String(event.kind) };
  }

  try {
    // 3. 형식 검사 (4-1)
    const reasons = checkEvent(event);
    if (reasons.length > 0) {
      const errorId = await safeRecord(db, errorRowFromEvent(event, raw, receivedAt, reasons));
      return { result: "invalid", reasons, errorId };
    }

    // 4~5. 상태별 처리
    if (event.kind === "commit") {
      return { result: "commit", outcome: await handleCommit(db, event, raw, receivedAt) };
    }
    return { result: "account", outcome: await handleAccount(db, event, raw, receivedAt) };
  } catch (error) {
    // 4-2·4-3 안에서 errors 기록이 실패: 기록하려던 행(원래 reason·type)으로 다시 시도한다.
    if (error instanceof RecordErrorFailed) {
      const errorId = await retryMinimal(db, error.row, error);
      return { result: "failed", reason: dbErrorReason(error), errorId };
    }
    // posts 조회 등 그 밖의 DB 실패: DB 오류 메시지를 reason으로 errors에 남겨 보고, 안 되면 콘솔에만 남긴다.
    const reason = dbErrorReason(error);
    let row: NewErrorRow;
    try {
      row = errorRowFromEvent(event, raw, receivedAt, [reason]);
    } catch {
      row = { raw, reason: [reason], receivedAt };
    }
    const errorId = await safeRecord(db, row);
    return { result: "failed", reason, errorId };
  }
}

/** SDK가 해석에 실패해 건너뛴 프레임 (onMalformed). 4단계 전 결정 2. */
export async function handleMalformed(db: Db, error: Error, raw: string, receivedAt: Date): Promise<number | null> {
  return safeRecord(db, errorRowFromMalformed(error, raw, receivedAt));
}

/** 서버 error 프레임 (onServerError). 4-4 판단 1: errors에 기록한다. */
export async function handleServerError(
  db: Db,
  error: XrpcSubscriptionError,
  raw: string,
  receivedAt: Date,
): Promise<number | null> {
  const row: NewErrorRow = { raw, reason: [SERVER_ERROR_REASON_PREFIX + error.error], receivedAt };
  return safeRecord(db, row);
}

/** errors 기록. 실패하면 retryMinimal로 한 번 더 시도한다. 그래도 실패하면 null (4-4 판단 2). */
async function safeRecord(db: Db, row: NewErrorRow): Promise<number | null> {
  try {
    return await recordError(db, row);
  } catch (error) {
    return retryMinimal(db, row, error);
  }
}

/**
 * 읽은 값(uri, did, seq, created_at)을 빼고 raw·reason·received_at·type만으로 다시 기록한다.
 * 읽은 값에 DB가 받지 않는 문자(text의 NUL 등)가 있을 수 있기 때문이다. type은 enum이라 거부 원인이 아니므로 남긴다.
 * reason 끝에 DB 오류 메시지를 덧붙인다 (명세서 4장 "DB 저장 실패 → DB 오류 메시지", 이미 있으면 다시 붙이지 않음).
 * 그래도 실패하면(주로 DB 연결 끊김) 콘솔에 남기고 null.
 */
async function retryMinimal(db: Db, row: NewErrorRow, failure: unknown): Promise<number | null> {
  const message = dbErrorReason(failure);
  const reason = row.reason.includes(message) ? row.reason : [...row.reason, message];
  const minimal: NewErrorRow = { raw: row.raw, reason, receivedAt: row.receivedAt, type: row.type ?? null };
  try {
    return await recordError(db, minimal);
  } catch (second) {
    console.error("[collector] errors 기록 실패:", dbErrorReason(second), "reason:", reason, "raw:", row.raw);
    return null;
  }
}
