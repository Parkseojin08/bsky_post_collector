# Post Collector

Bluesky 게시글(`app.bsky.feed.post`) 이벤트를 Jetstream v2로 받아 PostgreSQL에 저장하고, 조회 API로 확인하는 수집기입니다.
결과물의 완성도보다 전체 시스템 구조와 데이터 처리 방식을 이해하는 것이 목적인 과제입니다.

## 기술 스택

| 구분 | 사용 |
| --- | --- |
| 런타임 | Bun |
| 서버 | Express 5 (조회 API) |
| DB | PostgreSQL |
| ORM | Drizzle ORM 1.0.0-rc.6, drizzle-kit 1.0.0-rc.6 |
| DB 드라이버 | postgres.js |
| Jetstream | Jetstream v2, 공식 SDK `@bsky/jetstream` |

## 구조

수집기와 조회 API는 한 프로세스로 실행됩니다.

```
Jetstream v2 (WebSocket) ──> 수집기 ──> PostgreSQL ──> 조회 API (Express)
```

- 수집기: 게시글 commit 이벤트(create / update / delete)와 account 이벤트를 받습니다.
- 게시글 행은 지우지 않고 `status`(existing / delete / account_deleted)로 상태를 남깁니다.
- 처리할 수 없는 이벤트는 `errors` 테이블에 받은 원문과 이유를 남기고 넘어갑니다.
- 재시작 지점은 `posts`의 가장 큰 `seq`입니다.

## 시작하기

### 1. 설치

```sh
bun install
```

### 2. 환경 변수

`.env.example`을 복사해 `.env`를 만들고 값을 채웁니다.

| 키 | 내용 | 필요한 시점 |
| --- | --- | --- |
| `DATABASE_URL` | PostgreSQL 접속 주소 | 실행 시 |
| `DATABASE_READ_URL` | 조회 API용 읽기 전용 접속 주소 (posts SELECT만) | 실행 시 |
| `PORT_BACKEND` | 조회 API 포트 | 실행 시 |
| `PORT_FRONTEND` | 화면 포트 (현재 범위 밖, 쓰지 않음) | - |
| `JETSTREAM_URL` | Jetstream v2 실시간 주소. 예: `wss://jetstream.us-east.bsky.network/xrpc/network.bsky.jetstream.subscribeEvents` | 실행 시 |
| `JETSTREAM_API_KEY` | Replay용 API 키 (https://bsky.network/account 에서 발급) | Replay 구현 후 |

`jetstream1.*`, `jetstream2.*` 호스트의 `/subscribe`는 v1이라 이벤트 형식이 다릅니다. 숫자가 없는 `jetstream.*` 호스트를 씁니다.

### 3. DB 준비

테이블, enum, 인덱스는 SQL로 직접 만듭니다. 구조는 `src/db/schema.ts`와 같아야 합니다.
접속 계정에는 `posts`, `errors`에 대한 SELECT, INSERT, UPDATE 권한이 필요합니다.

`drizzle-kit generate`, `migrate`, `push`처럼 DB를 바꾸는 명령은 쓰지 않습니다.
스키마와 실제 DB가 같은지는 아래 명령으로만 확인합니다 (DB에 쓰지 않음).

```sh
bunx drizzle-kit push --explain
```

결과가 `No changes detected`면 같습니다. `--explain` 없이 실행하면 바로 DB에 적용되므로 주의합니다.

### 4. 실행

```sh
bun run start
```

### 5. 타입 검사

```sh
bunx tsc -p .
```

## 폴더 구조

```
src/
├─ index.ts              # 진입점: DB 확인 → 조회 API 시작 → 수집기 시작, 종료 처리
├─ db/
│  ├─ client.ts          # DB 연결
│  └─ schema.ts          # posts, errors, enum, 인덱스
├─ collector/
│  ├─ index.ts           # 수집기 시작
│  └─ jetstream.ts       # Jetstream v2 실시간 연결
└─ api/
   └─ index.ts           # 조회 API 서버
```

## 진행 상황

| 단계 | 내용 | 상태 |
| --- | --- | --- |
| 1 | 프로젝트 세팅 | 완료 |
| 2 | DB 스키마 | 완료 |
| 3 | Jetstream 연결과 이벤트 받기 | 완료 |
| 4-1 ~ 4-4 | 형식 검사와 오류 기록, commit 처리, account 처리, 실시간 연결에 붙이기 | 완료 |
| 5 | 재시작 | 완료 |
| 6 | 조회 API | 완료 |
| 7 | Replay와 복구 | 예정 |

## 참고

- Jetstream 문서: https://bsky.network/docs/jetstream
- Jetstream SDK: https://bsky.network/docs/jetstream-sdk
- Drizzle ORM: https://orm.drizzle.team
