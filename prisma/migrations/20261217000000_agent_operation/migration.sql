-- B-2.4 AgentOperation: 또봇(에이전트) 작업 이력과 승인 상태.
-- 생성 방식: prisma migrate diff --from-schema <이전 schema> --to-schema prisma/schema.prisma --script (Prisma 7.10.1, DB 연결 없음)
-- 그 아래 "수동 추가" 부분은 Prisma schema로 표현할 수 없는 안전 제약, 부분 인덱스, 주석이다.
-- 적용은 개발 DB 백업과 복원 검증 후 `prisma migrate deploy`로만 한다 (migrate dev, reset 금지).
BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "AgentOperationStatus" AS ENUM ('PENDING_APPROVAL', 'APPROVED', 'CANCELLED', 'EXPIRED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'STALE');

-- CreateEnum
CREATE TYPE "AgentResourceType" AS ENUM ('POST', 'PROJECT', 'COMMON_CODE', 'ASSET', 'SITE_PDF');

-- CreateEnum
CREATE TYPE "AgentAction" AS ENUM ('CREATE', 'UPDATE', 'PUBLISH', 'UNPUBLISH', 'MOVE', 'DELETE', 'RESTORE', 'REPLACE');

-- CreateTable
CREATE TABLE "AgentOperation" (
    "id" UUID NOT NULL,
    "source" VARCHAR(20) NOT NULL,
    "requestId" VARCHAR(100) NOT NULL,
    "resourceType" "AgentResourceType" NOT NULL,
    "resourceId" VARCHAR(100),
    "action" "AgentAction" NOT NULL,
    "status" "AgentOperationStatus" NOT NULL,
    "requiresApproval" BOOLEAN NOT NULL,
    "payload" JSONB NOT NULL,
    "contentHash" CHAR(64) NOT NULL,
    "summary" VARCHAR(500) NOT NULL,
    "baseVersion" INTEGER,
    "resultVersion" INTEGER,
    "beforeSnapshot" JSONB,
    "artifact" JSONB,
    "approvalNonceHash" CHAR(64),
    "approvalChannel" VARCHAR(20),
    "approverHash" CHAR(64),
    "expiresAt" TIMESTAMPTZ(6) NOT NULL,
    "approvedAt" TIMESTAMPTZ(6),
    "closedAt" TIMESTAMPTZ(6),
    "startedAt" TIMESTAMPTZ(6),
    "finishedAt" TIMESTAMPTZ(6),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "leaseUntil" TIMESTAMPTZ(6),
    "errorCode" VARCHAR(60),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "AgentOperation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AgentOperation_status_expiresAt_idx" ON "AgentOperation"("status", "expiresAt");

-- CreateIndex
CREATE INDEX "AgentOperation_resourceType_resourceId_idx" ON "AgentOperation"("resourceType", "resourceId");

-- CreateIndex
CREATE INDEX "AgentOperation_createdAt_idx" ON "AgentOperation"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AgentOperation_source_requestId_key" ON "AgentOperation"("source", "requestId");

-- ===== 수동 추가: 안전 제약 =====
ALTER TABLE "AgentOperation"
  ADD CONSTRAINT "AgentOperation_source_check" CHECK ("source" ~ '^[a-z][a-z0-9_-]{0,19}$'),
  ADD CONSTRAINT "AgentOperation_requestId_check" CHECK ("requestId" ~ '^[A-Za-z0-9._:-]{8,100}$'),
  ADD CONSTRAINT "AgentOperation_contentHash_check" CHECK ("contentHash" ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT "AgentOperation_approvalNonceHash_check" CHECK ("approvalNonceHash" IS NULL OR "approvalNonceHash" ~ '^[0-9a-f]{64}$'),
  -- 승인이 필요한 작업은 승인 nonce 해시가 있어야 한다.
  ADD CONSTRAINT "AgentOperation_approval_nonce_required_check" CHECK (NOT "requiresApproval" OR "approvalNonceHash" IS NOT NULL),
  ADD CONSTRAINT "AgentOperation_approverHash_check" CHECK ("approverHash" IS NULL OR "approverHash" ~ '^[0-9a-f]{64}$'),
  -- 입력은 256KB까지 (게시글 초안 200KB + 여유).
  ADD CONSTRAINT "AgentOperation_payload_size_check" CHECK (octet_length("payload"::text) <= 262144),
  ADD CONSTRAINT "AgentOperation_attempts_check" CHECK ("attempts" >= 0),
  ADD CONSTRAINT "AgentOperation_expiresAt_check" CHECK ("expiresAt" > "createdAt"),
  -- 승인 대기: 승인이 필요한 작업이고, 아직 승인이나 실행 기록이 없다.
  ADD CONSTRAINT "AgentOperation_pending_check" CHECK (
    "status" <> 'PENDING_APPROVAL' OR ("requiresApproval" AND "approvedAt" IS NULL AND "startedAt" IS NULL)),
  -- 승인 완료: 승인 시각이 있어야 한다.
  ADD CONSTRAINT "AgentOperation_approved_check" CHECK (
    "status" <> 'APPROVED' OR ("requiresApproval" AND "approvedAt" IS NOT NULL AND "startedAt" IS NULL)),
  -- 핵심 불변식: 승인이 필요한 작업은 승인 없이 실행, 성공, 실패 상태가 될 수 없다.
  ADD CONSTRAINT "AgentOperation_no_unapproved_run_check" CHECK (
    NOT "requiresApproval" OR "status" NOT IN ('RUNNING', 'SUCCEEDED', 'FAILED') OR "approvedAt" IS NOT NULL),
  ADD CONSTRAINT "AgentOperation_running_check" CHECK (
    "status" <> 'RUNNING' OR ("startedAt" IS NOT NULL AND "leaseUntil" IS NOT NULL)),
  ADD CONSTRAINT "AgentOperation_finished_check" CHECK (
    "status" NOT IN ('SUCCEEDED', 'FAILED') OR ("startedAt" IS NOT NULL AND "finishedAt" IS NOT NULL)),
  ADD CONSTRAINT "AgentOperation_closed_check" CHECK (
    "status" NOT IN ('CANCELLED', 'EXPIRED', 'STALE') OR ("closedAt" IS NOT NULL AND "startedAt" IS NULL));

-- 같은 대상에서 동시에 실행 중인 작업은 하나뿐이다.
CREATE UNIQUE INDEX "AgentOperation_one_running_per_resource_key"
  ON "AgentOperation"("resourceType", "resourceId")
  WHERE "status" = 'RUNNING' AND "resourceId" IS NOT NULL;

-- ===== 수동 추가: 권한 =====
-- 기본 권한(ALTER DEFAULT PRIVILEGES)으로 앱 계정에 DELETE가 자동 부여된다(개발: oz_dev_app=arwd).
-- 이 테이블에서만 회수해 앱 계정에는 SELECT, INSERT, UPDATE만 남긴다. 이력 삭제는 소유자 계정의 별도 유지보수 작업으로 한다.
-- 계정 이름은 환경마다 다르므로 이름을 쓰지 않고, 소유자가 아닌 모든 수혜자(PUBLIC 포함)에게서 회수한다.
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT DISTINCT a.grantee
    FROM pg_class c, aclexplode(c.relacl) a
    WHERE c.oid = '"AgentOperation"'::regclass
      AND a.grantee <> c.relowner
      AND a.privilege_type IN ('DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER')
  LOOP
    EXECUTE format(
      'REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM %s',
      'AgentOperation',
      CASE WHEN r.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(r.grantee)) END
    );
  END LOOP;
END $$;

-- ===== 수동 추가: 주석 =====
COMMENT ON TABLE public."AgentOperation" IS '또봇 작업 이력과 승인 상태';
COMMENT ON COLUMN public."AgentOperation"."id" IS '고유 식별자';
COMMENT ON COLUMN public."AgentOperation"."source" IS '요청 출처 (telegram, cli 등)';
COMMENT ON COLUMN public."AgentOperation"."requestId" IS '출처별 요청 ID (재시도 중복 방지)';
COMMENT ON COLUMN public."AgentOperation"."resourceType" IS '대상 종류';
COMMENT ON COLUMN public."AgentOperation"."resourceId" IS '대상 ID (생성 작업은 성공 전 비어 있음)';
COMMENT ON COLUMN public."AgentOperation"."action" IS '작업 종류';
COMMENT ON COLUMN public."AgentOperation"."status" IS '작업 상태';
COMMENT ON COLUMN public."AgentOperation"."requiresApproval" IS '사용자 승인 필요 여부';
COMMENT ON COLUMN public."AgentOperation"."payload" IS '정규화된 실행 입력 (개인정보, 토큰 제외, 보관 기간 후 비움)';
COMMENT ON COLUMN public."AgentOperation"."contentHash" IS 'payload SHA-256';
COMMENT ON COLUMN public."AgentOperation"."summary" IS '승인 카드 요약';
COMMENT ON COLUMN public."AgentOperation"."baseVersion" IS '요청 시점 대상 버전';
COMMENT ON COLUMN public."AgentOperation"."resultVersion" IS '실행 후 대상 버전';
COMMENT ON COLUMN public."AgentOperation"."beforeSnapshot" IS '복구용 이전 상태 (보관 기간 후 비움)';
COMMENT ON COLUMN public."AgentOperation"."artifact" IS '파일 작업 부가 정보';
COMMENT ON COLUMN public."AgentOperation"."approvalNonceHash" IS '1회용 승인 nonce SHA-256';
COMMENT ON COLUMN public."AgentOperation"."approvalChannel" IS '승인 경로';
COMMENT ON COLUMN public."AgentOperation"."approverHash" IS '승인자 식별값 해시';
COMMENT ON COLUMN public."AgentOperation"."expiresAt" IS '승인 또는 실행 마감';
COMMENT ON COLUMN public."AgentOperation"."approvedAt" IS '승인 시각';
COMMENT ON COLUMN public."AgentOperation"."closedAt" IS '취소, 만료, STALE 처리 시각';
COMMENT ON COLUMN public."AgentOperation"."startedAt" IS '실행 시작 시각';
COMMENT ON COLUMN public."AgentOperation"."finishedAt" IS '실행 종료 시각';
COMMENT ON COLUMN public."AgentOperation"."attempts" IS '실행 시도 횟수';
COMMENT ON COLUMN public."AgentOperation"."leaseUntil" IS '실행 임대 만료 시각';
COMMENT ON COLUMN public."AgentOperation"."errorCode" IS '실패 분류 코드';
COMMENT ON COLUMN public."AgentOperation"."createdAt" IS '생성 시각';
COMMENT ON COLUMN public."AgentOperation"."updatedAt" IS '수정 시각';

COMMIT;
