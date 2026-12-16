import { errors, type NewErrorRow } from "../db/schema";
import type { JetstreamEvent } from "./jetstream";
import type { db as Database } from "../db/client";

// 4-1. 형식 검사와 오류 기록 (docs/dev-steps/4-1, 이벤트 처리 명세서 2장·4장).
// 경로가 둘이다.
// - SDK가 걸러낸 이벤트(onMalformed): SDK 오류 메시지 하나를 reason으로 바꾼다. raw·received_at(·type)만 채운다.
// - SDK를 통과한 이벤트(onEvent): SDK가 보지 않는 did, rkey, createdAt을 검사하고 실패한 것을 모두 reason에 담는다.

/** reason 문구 (이벤트 처리 명세서 4장). */
export const REASON = {
  JSON_PARSE: "JSON 해석 실패",
  NO_DID: "did 없음",
  NO_RKEY: "rkey 없음",
  NO_SEQ: "seq 없음",
  UNKNOWN_OPERATION: "알 수 없는 operation",
  NO_RECORD: "record 없음",
  BAD_CREATED_AT: "createdAt 형식 오류",
} as const;

/** db 또는 트랜잭션 (테스트는 트랜잭션 안에서 실행하고 롤백한다). */
export type Db = Pick<typeof Database, "insert">;

// Jetstream commit의 operation 값 (데이터 형식 분석서). DB의 post_type enum과 값은 같지만 뜻이 달라(받은 이벤트 vs 마지막으로 반영한 이벤트)
// 따로 둔다. errors.type은 이 값을 그대로 쓴다.
const OPERATIONS = ["create", "update", "delete"] as const;
type Operation = (typeof OPERATIONS)[number];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

// ISO 8601 날짜·시각 + 시간대(Z 또는 ±hh:mm). 초는 필수, 소수 초는 선택.
// 시간대가 없으면 서버 시간대로 해석돼 시각이 어긋나므로 받지 않는다 (4-1 판단 1, 사용자 승인).
const ISO_DATETIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-](\d{2}):(\d{2}))$/;

/**
 * 시각으로 읽을 수 있으면 Date, 아니면 null.
 * 기준: 시간대가 있는 ISO 8601 형식, 연도 1~9999 (PostgreSQL timestamptz에 넣을 수 있는 범위), 실제로 있는 날짜·시각.
 * (JS Date는 2월 30일을 3월 2일로 넘겨 버리므로 날짜와 시각 범위를 직접 확인한다.)
 */
export function parseDatetime(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const match = ISO_DATETIME.exec(value);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [
    number, number, number, number, number, number,
  ];
  if (year < 1 || year > 9999) return null;
  if (month < 1 || month > 12) return null;
  const daysInMonth = new Date(Date.UTC(2000, month, 0)).getUTCDate() - (month === 2 && !isLeapYear(year) ? 1 : 0);
  if (day < 1 || day > daysInMonth) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  if (match[9] !== undefined && (Number(match[9]) > 23 || Number(match[10]) > 59)) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** record가 일반 객체인지 (null, 배열, 문자열 등은 "record 없음"으로 본다, 4-1 판단 2). */
function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** at://did/collection/rkey. 셋 중 하나라도 없으면 null. */
export function buildUri(did: unknown, collection: unknown, rkey: unknown): string | null {
  if (!isNonEmptyString(did) || !isNonEmptyString(collection) || !isNonEmptyString(rkey)) return null;
  return `at://${did}/${collection}/${rkey}`;
}

// ---------------------------------------------------------------------------
// SDK를 통과한 이벤트 (onEvent)

/** SDK가 보지 않는 항목(did, rkey, createdAt)을 검사해 실패한 reason을 모두 돌려준다. 통과하면 빈 배열. */
export function checkEvent(event: JetstreamEvent): string[] {
  const reasons: string[] = [];
  if (!isNonEmptyString(event.did)) reasons.push(REASON.NO_DID);

  if (event.kind === "commit") {
    const commit = event.commit;
    if (!isNonEmptyString(commit.rkey)) reasons.push(REASON.NO_RKEY);
    if (commit.operation === "create" || commit.operation === "update") {
      const record: unknown = commit.record;
      if (!isRecordObject(record)) {
        // SDK는 record가 undefined일 때만 거른다. null 등은 여기서 "record 없음"으로 기록한다.
        reasons.push(REASON.NO_RECORD);
      } else if (parseDatetime(record.createdAt) === null) {
        reasons.push(REASON.BAD_CREATED_AT);
      }
    }
  }
  return reasons;
}

/** SDK를 통과한 이벤트의 오류 행. 읽을 수 있는 값은 채운다 (명세서 2장 오류 테이블). */
export function errorRowFromEvent(
  event: JetstreamEvent,
  raw: string,
  receivedAt: Date,
  reasons: string[],
): NewErrorRow {
  const row: NewErrorRow = {
    raw,
    reason: reasons,
    receivedAt,
    did: isNonEmptyString(event.did) ? event.did : null,
    seq: Number.isSafeInteger(event.seq) ? event.seq : null,
  };

  if (event.kind === "commit") {
    const commit = event.commit;
    row.uri = buildUri(event.did, commit.collection, commit.rkey);
    row.type = (OPERATIONS as readonly string[]).includes(commit.operation)
      ? (commit.operation as Operation)
      : "error";
    if (commit.operation === "create" || commit.operation === "update") {
      const record: unknown = commit.record;
      row.createdAt = isRecordObject(record) ? parseDatetime(record.createdAt) : null;
    }
  } else if (event.kind === "account") {
    row.type = "account"; // account 이벤트는 account (명세서 2장)
  }
  return row;
}

// ---------------------------------------------------------------------------
// SDK가 걸러낸 이벤트 (onMalformed)

/** SDK 오류 메시지의 일부 → reason (4단계 전 결정 2). 매칭되지 않으면 SDK 메시지 그대로. */
const SDK_MESSAGE_RULES: { match: string; reason: string; type?: "error" }[] = [
  { match: "decode live frame", reason: REASON.JSON_PARSE },
  { match: "seq is not a positive safe integer", reason: REASON.NO_SEQ },
  { match: "unknown live commit operation", reason: REASON.UNKNOWN_OPERATION, type: "error" },
  { match: "missing record", reason: REASON.NO_RECORD },
];

export function reasonFromSdkError(error: Error): { reason: string; type: "error" | null } {
  const rule = SDK_MESSAGE_RULES.find((r) => error.message.includes(r.match));
  if (!rule) return { reason: error.message, type: null };
  return { reason: rule.reason, type: rule.type ?? null };
}

/** SDK가 걸러낸 이벤트의 오류 행. raw·reason·received_at(·type)만 채우고 나머지는 비운다. */
export function errorRowFromMalformed(error: Error, raw: string, receivedAt: Date): NewErrorRow {
  const { reason, type } = reasonFromSdkError(error);
  return { raw, reason: [reason], receivedAt, type };
}

// ---------------------------------------------------------------------------
// 기록

/**
 * DB 오류를 reason 문구로 (명세서 4장 "DB 저장 실패 → DB 오류 메시지").
 * Drizzle은 DB 오류를 DrizzleQueryError로 감싸고 message에는 SQL 문장을 넣는다.
 * 실제 DB 메시지(PostgresError)는 cause에 있으므로 cause를 먼저 쓴다.
 */
export function dbErrorReason(error: unknown): string {
  // 감싼 오류(RecordErrorFailed → DrizzleQueryError → PostgresError)는 가장 안쪽 메시지를 쓴다.
  let current: unknown = error;
  while (current instanceof Error && current.cause instanceof Error) current = current.cause;
  return current instanceof Error ? current.message : String(current);
}

/** errors 기록 실패. 기록하려던 행(원래 reason·type)을 함께 실어, 호출한 쪽이 다시 기록할 때 쓰게 한다 (4-4). */
export class RecordErrorFailed extends Error {
  constructor(
    readonly row: NewErrorRow,
    cause: unknown,
  ) {
    super("errors 기록 실패", { cause });
    this.name = "RecordErrorFailed";
  }
}

/** errors 테이블에 한 행을 기록하고 error_id를 돌려준다. 실패하면 RecordErrorFailed를 던진다 (호출하는 쪽에서 처리, 4-4). */
export async function recordError(db: Db, row: NewErrorRow): Promise<number> {
  try {
    const [saved] = await db.insert(errors).values(row).returning({ errorId: errors.errorId });
    return saved!.errorId;
  } catch (error) {
    throw new RecordErrorFailed(row, error);
  }
}
