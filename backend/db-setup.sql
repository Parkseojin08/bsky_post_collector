-- Post Collector DB 구성 스크립트 (다른 PC에서 같은 DB를 만들 때)
-- 2026-12-11, 원래 DB를 pg_dump --schema-only로 읽어 만든 것. 데이터는 들어 있지 않다.
--
-- 만들어지는 것
--   계정: post_collector (수집기, DB 소유자), post_reader (조회 API, posts 읽기만)
--   DB: bsky_post_read
--   enum: post_type, post_status, error_type
--   테이블: posts, errors (errors.error_id는 identity)
--   인덱스: posts_did_idx, posts_created_at_idx, posts_seq_idx (+ 두 테이블의 기본 키)
--   권한: 원래 DB와 같음 (post_collector에 DELETE 없음)
--
-- DBeaver에서 실행하는 순서
--   1) postgres 계정으로 기본 DB(postgres)에 접속해 [1단계]만 실행 (Alt+X)
--      비밀번호 두 곳을 먼저 바꾼다. CREATE DATABASE는 트랜잭션 안에서 실행되지 않으므로 자동 커밋으로 둔다.
--   2) postgres 계정으로 새로 만든 bsky_post_read DB에 접속해 [2단계]만 실행 (Alt+X)
--   3) backend/.env의 DATABASE_URL(post_collector), DATABASE_READ_URL(post_reader)을 새 PC 주소·비밀번호로 맞춘다.


-- =====================================================================
-- [1단계] 계정과 DB  (접속: postgres 계정 → postgres DB)
-- =====================================================================

CREATE ROLE post_collector LOGIN PASSWORD '여기에_post_collector_비밀번호';
CREATE ROLE post_reader LOGIN PASSWORD '여기에_post_reader_비밀번호';

-- 원래 DB는 UTF8, 로케일 Korean_Korea.949(Windows). 새 PC의 기본 로케일로 만든다.
-- 로케일까지 똑같이 하려면 아래 줄 끝에 TEMPLATE template0 LC_COLLATE 'Korean_Korea.949' LC_CTYPE 'Korean_Korea.949' 를 붙인다 (Windows에서만 있는 이름).
CREATE DATABASE bsky_post_read OWNER post_collector ENCODING 'UTF8';

-- 원래 DB의 접속 권한: post_reader에 CONNECT
GRANT CONNECT ON DATABASE bsky_post_read TO post_reader;


-- =====================================================================
-- [2단계] enum, 테이블, 인덱스, 권한  (접속: postgres 계정 → bsky_post_read DB)
-- =====================================================================

-- enum
CREATE TYPE public.post_type AS ENUM ('create', 'update', 'delete');
CREATE TYPE public.post_status AS ENUM ('existing', 'delete', 'account_deleted');
CREATE TYPE public.error_type AS ENUM ('create', 'update', 'delete', 'error', 'account');

-- posts: 게시글 (행은 지우지 않고 status로 상태를 남긴다)
CREATE TABLE public.posts (
    uri text NOT NULL,
    did text NOT NULL,
    record jsonb NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone,
    seq bigint NOT NULL,
    type public.post_type NOT NULL,
    status public.post_status NOT NULL,
    CONSTRAINT posts_pkey PRIMARY KEY (uri)
);

-- errors: 처리하지 못한 이벤트 (원문과 이유)
CREATE TABLE public.errors (
    error_id bigint GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME public.errors_error_id_seq START WITH 1 INCREMENT BY 1 NO MINVALUE NO MAXVALUE CACHE 1),
    raw text NOT NULL,
    reason text[] NOT NULL,
    received_at timestamp with time zone NOT NULL,
    uri text,
    did text,
    created_at timestamp with time zone,
    seq bigint,
    type public.error_type,
    CONSTRAINT errors_pkey PRIMARY KEY (error_id)
);

-- 인덱스
CREATE INDEX posts_did_idx ON public.posts USING btree (did);
CREATE INDEX posts_created_at_idx ON public.posts USING btree (created_at);
CREATE INDEX posts_seq_idx ON public.posts USING btree (seq);

-- 권한 (원래 DB와 같음)
GRANT USAGE ON SCHEMA public TO post_reader;
GRANT SELECT, INSERT, UPDATE ON TABLE public.posts TO post_collector;
GRANT SELECT, INSERT, UPDATE ON TABLE public.errors TO post_collector;
GRANT USAGE ON SEQUENCE public.errors_error_id_seq TO post_collector;
GRANT SELECT ON TABLE public.posts TO post_reader;


-- =====================================================================
-- [확인] (선택) 2단계 뒤 실행하면 만든 것을 보여 준다
-- =====================================================================
-- SELECT typname, array_agg(enumlabel ORDER BY enumsortorder) FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid GROUP BY typname;
-- SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY indexname;
-- SELECT grantee, table_name, string_agg(privilege_type, ', ') FROM information_schema.role_table_grants
--   WHERE grantee IN ('post_collector', 'post_reader') GROUP BY grantee, table_name;
