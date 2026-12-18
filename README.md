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
| Jetstream | Jetstream v2, 공식 SDK `@bsky/jetstream` (아카이브 재시도 판정 한 줄을 `backend/patches/`로 고침, `bun install`이 자동 적용) |
| 프론트엔드 | Vite, React, TypeScript, Tailwind CSS, anime.js |

## 구조

수집기와 조회 API는 따로 실행합니다. 수집기가 꺼져 있어도 저장된 글은 조회할 수 있습니다.

```
Jetstream v2 (WebSocket) ──> 수집기 ──> PostgreSQL ──> 조회 API (Express, GET /posts)
                              └─ 상태 서버 (GET /status)
```

- 수집기: 게시글 commit 이벤트(create / update / delete)와 account 이벤트를 받습니다.
- 게시글 행은 지우지 않고 `status`(existing / delete / account_deleted)로 상태를 남깁니다.
- 형식이 깨진 이벤트와 저장 실패는 `errors` 테이블에 받은 원문과 이유를 남깁니다. 행 상태와 순서가 안 맞거나 다시 받은 이벤트는 넘기고 1분마다 요약 로그를 남깁니다.
- 재시작 지점은 `posts`의 가장 큰 `seq`입니다.

## 시작하기

백엔드(수집기 + 조회 API)는 `backend/`에 있습니다. 아래 명령은 모두 `backend/`에서 실행합니다.

### 1. 설치

```sh
cd backend
bun install
```

### 2. 환경 변수

환경 변수 파일은 두 개입니다. 프론트와 백엔드가 같이 쓰는 포트는 루트 `.env`, 백엔드만 쓰는 비밀값은 `backend/.env`에 둡니다.
각각 `.env.example`, `backend/.env.example`을 복사해 만들고 값을 채웁니다. 프론트는 루트 `.env`만 읽습니다.

루트 `.env` (포트)

| 키 | 내용 | 필요한 시점 |
| --- | --- | --- |
| `PORT_BACKEND` | 조회 API 포트 | 조회 API 실행 시, 프론트 실행 시 |
| `PORT_COLLECTORS` | 수집기 상태(`GET /status`) 포트 목록, 쉼표로 나눔. 예: `3001,3002,3003` | 수집기 실행 시, 프론트 실행 시 |
| `PORT_SUPERVISOR` | 관리 창구 포트 (`bun run collectors`가 이 컴퓨터에서만 염). 화면에서 수집기를 켜고 끌 때 필요. 비우면 켜고 끄기를 쓰지 않음 | 수집기 켜고 끄기 |
| `PORT_FRONTEND` | 프론트 개발 서버 포트 | 프론트 실행 시 |

`backend/.env` (비밀값)

| 키 | 내용 | 필요한 시점 |
| --- | --- | --- |
| `DATABASE_URL` | PostgreSQL 접속 주소 | 실행 시 |
| `DATABASE_READ_URL` | 조회 API용 읽기 전용 접속 주소 (posts SELECT만) | 실행 시 |
| `JETSTREAM_URL` | Jetstream v2 실시간 주소. 예: `wss://jetstream.us-east.bsky.network/xrpc/network.bsky.jetstream.subscribeEvents` | 실행 시 |
| `JETSTREAM_API_KEY` | Replay용 API 키 (https://bsky.network/account 에서 발급) | 복구, 36시간 넘게 꺼져 있었을 때 |

백엔드 명령(`collector`, `collectors`, `api`, `recover`)은 `backend/.env`와 루트 `.env`를 함께 읽습니다 (`--env-file`). 같은 키가 둘 다 있으면 루트 `.env`가 이깁니다.

`jetstream1.*`, `jetstream2.*` 호스트의 `/subscribe`는 v1이라 이벤트 형식이 다릅니다. 숫자가 없는 `jetstream.*` 호스트를 씁니다.

### 3. DB 준비

테이블, enum, 인덱스는 SQL로 직접 만듭니다. 구조는 `backend/src/db/schema.ts`와 같아야 합니다.
접속 계정에는 `posts`, `errors`에 대한 SELECT, INSERT, UPDATE 권한이 필요합니다.

`drizzle-kit generate`, `migrate`, `push`처럼 DB를 바꾸는 명령은 쓰지 않습니다.
스키마와 실제 DB가 같은지는 아래 명령으로만 확인합니다 (DB에 쓰지 않음).

```sh
bunx drizzle-kit push --explain
```

결과가 `No changes detected`면 같습니다. `--explain` 없이 실행하면 바로 DB에 적용되므로 주의합니다.

### 4. 실행

수집기와 조회 API를 각각 다른 터미널에서 켭니다. 하나만 켜도 됩니다.

```sh
bun run collector --port 3001   # 수집기. 상태는 그 포트의 GET /status (--port 없으면 PORT_COLLECTORS의 첫 번째)
bun run collectors              # PORT_COLLECTORS의 포트마다 수집기를 하나씩, 한 터미널에서 모두 켬
bun run api                     # 조회 API. PORT_BACKEND의 GET /posts (읽기 전용 계정만 씀)
```

- `bun run collectors`는 출력 줄마다 `[포트]`를 붙여 한 터미널에 모읍니다. Ctrl+C로 모두 끕니다.
- `PORT_SUPERVISOR`가 있으면 관리 창구를 열어, 화면의 상태 탭에서 수집기마다 켜기·끄기를 할 수 있습니다. 끌 때는 수집기가 정리하며 끝나고(10초 안에 안 끝나면 강제 종료), 모두 꺼도 관리 창구는 Ctrl+C까지 남습니다.

- 수집기는 이벤트를 200건 또는 100ms까지 모아 한 트랜잭션으로 처리합니다 (받은 순서대로 한 건씩, 처리 표는 같음). 묶음 안에서 DB가 실패하면 묶음을 되돌리고 한 건씩 다시 처리합니다.
- 수집기는 여러 개 띄울 수 있습니다 (레이스 재현용). 수집기마다 `--port`로 다른 포트를 주고, 그 포트를 `PORT_COLLECTORS`에 적어 두면 화면의 상태 탭에 나옵니다.
- 여러 수집기는 같은 DB에 씁니다. 한 프로세스가 순서대로 처리한다는 가정(4-2 판단 6)이 깨지므로, 같은 글을 동시에 넣으려다 실패하는 등의 레이스가 생길 수 있습니다 (미검증).

- 시작 지점은 posts의 가장 큰 seq입니다. posts가 비어 있으면 현재 시점부터 받습니다.
- 꺼져 있던 시간이 길어 실시간 연결이 거절되면(약 36시간, HTTP 400), `JETSTREAM_API_KEY`가 있을 때 아카이브(Replay)에서 받은 뒤 실시간으로 돌아옵니다. 키가 없으면 멈춥니다.
- 수집기 상태는 그 수집기 포트의 `GET /status`로 확인합니다. 수집이 멈춰도(4xx 거절 등) 수집기 프로세스는 남아 멈춘 이유를 보여 줍니다.

### 5. 복구 (DB를 잃었을 때)

posts가 비어 있을 때만 시작합니다. `--after-seq`는 필수이며, 그 seq 다음부터 아카이브에서 받은 뒤 실시간으로 넘어가 평소처럼 수집합니다. `JETSTREAM_API_KEY`가 필요합니다.

```sh
bun run recover --after-seq <seq>
```

- 아카이브 처음부터 받으려면 `--after-seq 0`을 줍니다. 아카이브는 2026-10-02부터 있어 양이 매우 많습니다.
- 복구 도중 멈췄으면 `recover`가 아니라 `bun run collector`로 다시 시작합니다 (posts가 비어 있지 않아 recover는 거부되고, collector는 이어서 받습니다).

### 6. 프론트엔드

`frontend/`는 Vite + React + TS, 스타일은 Tailwind CSS입니다. 조회 API(`bun run api`)를 켠 상태에서 실행합니다. 수집기는 꺼져 있어도 되고, 그때 상태 탭은 '수집기 꺼짐'으로 보입니다.

```sh
cd frontend
bun install
bun run dev
```

- 개발 서버 포트는 루트 `.env`의 `PORT_FRONTEND`, `/api/collectors/{포트}/status`는 그 포트의 수집기(`PORT_COLLECTORS`), 그 밖의 `/api/*` 요청은 조회 API(`PORT_BACKEND`)로 넘깁니다.
- `bun run build`로 타입 검사와 빌드를 합니다 (`dist/`는 커밋하지 않음).

화면은 탭 4개입니다. 작성자는 Bluesky 공개 API(`app.bsky.actor.getProfiles`)에서 받은 `[이름 · @핸들]`로 보여 줍니다 (못 받으면 DID). 백엔드 API는 `GET /posts`(검색어 `q` 포함), `GET /posts?uri=`, 수집기마다 `GET /status`를 씁니다.

| 탭 | 내용 |
| --- | --- |
| 목록 | did·status·type 필터, 최신순 표, '더 보기'로 다음 페이지. 작성자 did를 누르면 그 작성자 글만 봅니다. 목록은 '새로고침'을 눌렀을 때만 다시 읽습니다. |
| 검색 | 검색어로 본문과 링크 카드 제목을 찾고(부분 일치), 사진 있는 글만·언어·기간(최근 1시간·24시간·7일, 날짜 지정)으로 거릅니다. 검색어 없이 조건만으로도 찾습니다. 삭제된 글은 빠지고, 사진이 있으면 작은 그림이 붙습니다. |
| 상세 | 목록·검색에서 고른 글을 다시 읽어 본문, 시각, status·type, 사진, 링크 카드, record 전체를 보여 줍니다. 사진은 Bluesky 이미지 서버(cdn.bsky.app)에서 받습니다. 작성자가 붙인 라벨과 Bluesky 라벨(공개 API `app.bsky.feed.getPosts`)에 성인물·잔인함이 있으면 검색 카드의 작은 그림은 흐리게, 상세의 사진은 눌러야 보입니다. 라벨을 받는 동안에도 가립니다. |
| 상태 | `PORT_COLLECTORS`의 수집기마다 수집 중/멈춤/꺼짐, 단계, 마지막 seq(앞선 수집기와 차이), 실시간보다 늦은 정도(마지막으로 처리한 이벤트의 시각 기준), 처리 시각, 멈춘 이유, 켜기·끄기 버튼(관리 창구가 있을 때). 5초마다 다시 읽고, "수집기 2/3 수집 중" 같은 요약은 머리글에도 보입니다. |

### 7. 타입 검사와 테스트

```sh
bun run typecheck
bun run test
```

테스트는 실제 DB(`DATABASE_URL`)를 쓰되 트랜잭션 안에서 실행하고 롤백합니다.

## 폴더 구조

```
.env.example             # 루트 .env 예시 (포트, 프론트와 백엔드가 같이 씀)
backend/                 # 따로 설치·실행
├─ package.json, bun.lock, tsconfig.json, drizzle.config.ts, .env.example (비밀값)
├─ db-setup.sql          # 다른 PC에서 같은 DB 만들기 (계정·DB·enum·테이블·인덱스·권한, 데이터 없음)
├─ src/
│  ├─ index.ts           # 진입점: collector / collectors / api / recover 명령, 종료 처리
│  ├─ config.ts          # 명령줄 인자·.env 값 읽기와 검사 (포트, --after-seq)
│  ├─ supervisor.ts      # 감독 프로세스(bun run collectors): 수집기 띄우기·끄기, 관리 창구
│  ├─ db/
│  │  ├─ client.ts       # DB 연결과 닫기 (수집기 계정, 조회 API 읽기 계정)
│  │  └─ schema.ts       # posts, errors, enum, 인덱스
│  ├─ collector/
│  │  ├─ index.ts        # 수집 루프: 시작 지점, 아카이브 단계·실시간 단계, 재연결
│  │  ├─ batch.ts        # 이벤트 처리 함수, 묶음 처리 (200건 또는 100ms 한 트랜잭션)
│  │  ├─ catch-up.ts     # 뒤처지면 앞선 위치로 건너뛰기
│  │  ├─ reconnect.ts    # 거절 상태 코드 읽기, 재연결 대기 시간
│  │  ├─ status.ts       # 수집기 상태 (GET /status 값)
│  │  ├─ skip-summary.ts # 넘긴 이벤트 1분 요약
│  │  ├─ jetstream.ts    # Jetstream v2 실시간 연결 (프레임 원문 확보)
│  │  ├─ handle-event.ts # 판단 순서
│  │  ├─ validate.ts     # 형식 검사와 오류 기록
│  │  ├─ commit.ts       # commit 처리
│  │  ├─ account.ts      # account 처리
│  │  └─ replay.ts       # 아카이브(Replay)에서 받기
│  └─ api/
│     ├─ index.ts        # 조회 API 서버 (GET /posts)
│     ├─ posts.ts        # GET /posts
│     ├─ status-server.ts     # 수집기 상태 서버 (GET /status, POST /shutdown)
│     ├─ supervisor-server.ts # 관리 창구 (수집기 목록·켜기·끄기)
│     └─ http.ts         # 서버 공통 (JSON 404·오류 처리, 시작, 이 컴퓨터 요청 확인)
└─ tests/                # 테스트 (T-01~T-16, 실행 설정 등), fixtures
frontend/                # Vite + React + TS, 따로 설치·실행
├─ vite.config.ts        # 개발 서버 포트, /api 프록시, Tailwind
└─ src/
   ├─ main.tsx           # 진입점
   ├─ App.tsx            # 탭 전환, 수집기 상태 5초 갱신
   ├─ index.css          # Tailwind, 색·글꼴 토큰 "수평선"(밝은·어두운 화면)
   ├─ pages/             # 탭 화면
   │  ├─ PostList.tsx    # 목록 탭
   │  ├─ SearchView.tsx  # 검색 탭 (검색어, 사진·언어·기간 조건, 성인물 숨기기)
   │  ├─ PostDetail.tsx  # 상세 탭 (사진, 링크 카드)
   │  └─ StatusView.tsx  # 상태 탭 (수집기 여러 개, 켜기·끄기)
   ├─ components/        # 여러 화면이 같이 쓰는 부품
   │  ├─ Author.tsx      # 작성자 [이름 · @핸들]
   │  ├─ Badge.tsx       # 배지
   │  ├─ Pager.tsx       # 번호 페이지 버튼
   │  ├─ PostCard.tsx    # 검색 결과 카드 (작은 그림, 성인물 가리기)
   │  ├─ MobilePostRow.tsx # 목록의 글 한 줄 (휴대폰·넓은 화면)
   │  ├─ CollectorRow.tsx # 상태 탭의 수집기 한 줄 (PC 표, 휴대폰 카드)
   │  ├─ BottomTabs.tsx  # 휴대폰 아래쪽 탭 바
   │  ├─ TabNav.tsx      # 넓은 화면 탭 (고른 탭 표시가 anime.js로 이동)
   │  ├─ ErrorBoundary.tsx # 화면 오류 시 빈 화면 대신 오류 내용과 다시 불러오기
   │  ├─ Horizon.tsx     # 상태 탭 수평선 (수집기 seq 위치, 건너뛰는 구역, anime.js)
   │  ├─ StatusSummary.tsx # 왼쪽 막대·머리글 수집기 요약
   │  └─ ThemeToggle.tsx # 밝은·어두운 화면 토글
   ├─ hooks/
   │  ├─ usePagedPosts.ts # 20개씩 번호 페이지 (cursor로 받아 기억)
   │  ├─ useCollectorStatus.ts # 수집기 상태 5초마다 읽기, 관리 창구 목록
   │  └─ useNow.ts       # 상대 시각용 현재 시각
   ├─ api/
   │  └─ backend.ts      # 조회 API·수집기 상태·관리 창구 요청
   ├─ bluesky/           # Bluesky 공개 API·CDN
   │  ├─ profiles.ts     # 작성자 이름·핸들
   │  ├─ moderation.ts   # 라벨로 사진 가리기·성인물 판단
   │  ├─ embed.ts        # 사진·링크 카드 (CDN 주소), 작성자 라벨
   │  └─ batch.ts        # 25개씩 묶어 묻고 기억하는 공통 도우미
   └─ lib/               # 도우미
      ├─ format.ts       # 시각·문구·배지 색
      ├─ collectors.ts   # 수집기 상태 분류·집계
      ├─ search.ts       # 검색 조건 (언어·기간 목록, API 조건 만들기, 검사, 요약)
      ├─ future.ts       # 미래 글 보기 토글 (기억, until 계산)
      ├─ tabs.ts         # 탭 목록
      └─ motion.ts       # 동작 줄이기 확인, 건너뛰는 선(5만)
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
| 7 | Replay와 복구 | 완료 |

## 참고

- Jetstream 문서: https://bsky.network/docs/jetstream
- Jetstream SDK: https://bsky.network/docs/jetstream-sdk
- Drizzle ORM: https://orm.drizzle.team
