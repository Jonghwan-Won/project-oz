import 'server-only';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { pool } from '@/server/db';
import { blankCopy } from '@/lib/project-form';
import type { PostState } from '@/server/agent/post-operations';
import {
  hidePostTx,
  restorePostTx,
  softDeletePostsTx,
  writePostTx,
} from '@/server/services/post-core';
import {
  DuplicateRequestError,
  type OperationRow,
  type OperationStore,
  type OperationTx,
} from '@/server/services/agent-operations';

/**
 * AgentOperation과 게시글 쓰기를 같은 PostgreSQL 트랜잭션에서 처리하는 저장소.
 * 게시글 변경은 관리자와 같은 post-core 함수(writePostTx 등)를 그대로 쓴다.
 * 앱 계정 권한은 AgentOperation에 SELECT, INSERT, UPDATE뿐이다 (DELETE 없음). 여기서도 DELETE 문을 쓰지 않는다.
 */
const ROW = `id,source,"requestId","resourceType"::text AS "resourceType","resourceId",action::text AS action,
  status::text AS status,"requiresApproval",payload,"contentHash",summary,"baseVersion","resultVersion",
  "approvalNonceHash","errorCode","expiresAt","approvedAt","closedAt","startedAt","finishedAt","createdAt",
  "expiresAt" > now() AS live`;
const FINISHED = new Set(['SUCCEEDED', 'FAILED']);
const CLOSED = new Set(['STALE', 'CANCELLED', 'EXPIRED']);
const one = (rows: OperationRow[]) => rows[0] ?? null;

/** advisory lock 대기 상한. 넘으면 오류로 트랜잭션이 실패한다 (승인 없이 실행하지 않는다). */
const LOCK_TIMEOUT = '5s';

export function pgTx(client: Pick<PoolClient, 'query'>): OperationTx {
  return {
    async lockActor(actor) {
      // 트랜잭션 범위 잠금: 커밋이나 롤백 때 저절로 풀린다. 키는 호출 주체 문자열의 64비트 해시.
      await client.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        ['agent-operation:' + actor],
      );
    },
    async recentTargets({ actor, groupId, windowMs, groupLookbackMs }) {
      // 승인 없이 실행되어 성공한 작업만 센다. 시각은 DB now() 기준이라 서버 재시작과 무관하다.
      // 예전 형식 기록(meta 없음)은 같은 호출 주체로 본다.
      const rows = (
        await client.query(
          `SELECT DISTINCT "resourceId" AS id,
            "createdAt" > now() - make_interval(secs => $2::double precision / 1000) AS in_window,
            ($3::text IS NOT NULL AND payload->'request'->>'groupId' = $3::text) AS in_group
          FROM "AgentOperation"
          WHERE status = 'SUCCEEDED' AND NOT "requiresApproval" AND "resourceId" IS NOT NULL
            AND "createdAt" > now() - make_interval(secs => $4::double precision / 1000)
            AND COALESCE(payload->'meta'->>'actor', $1::text) = $1::text`,
          [actor, windowMs, groupId, Math.max(windowMs, groupLookbackMs)],
        )
      ).rows as { id: string; in_window: boolean; in_group: boolean }[];
      return {
        window: rows.filter((r) => r.in_window).map((r) => r.id),
        group: rows.filter((r) => r.in_group).map((r) => r.id),
      };
    },
    async findDuplicates({ actor, dupKey, lookbackMs, pending, limit }) {
      // 같은 호출 주체가 같은 내용(dupKey)으로 새 글을 만든 작업. 시각은 DB now() 기준이고 24시간 경계 시각은 제외한다.
      // 성공한 작업은 만든 글이 삭제되지 않았을 때만 센다. pending이면 유효한 승인 대기 작업도 센다
      // (승인 후 아직 실행 전인 APPROVED는 실행 직전 검사(pending=false)에서는 자기 자신이므로 세지 않는다).
      // 예전 형식 기록(meta 없음)은 dupKey가 없어 걸리지 않는다.
      return (
        await client.query(
          `SELECT o.id AS "operationId", o.status::text AS status,
            CASE WHEN o.status = 'SUCCEEDED' THEN o."resourceId" END AS "postId", o."createdAt"
          FROM "AgentOperation" o
          WHERE o."resourceType" = 'POST' AND o.action = 'CREATE'
            AND o.payload->'meta'->>'actor' = $1::text
            AND o.payload->'meta'->>'dupKey' = $2::text
            AND o."createdAt" > now() - make_interval(secs => $3::double precision / 1000)
            AND (
              (o.status = 'SUCCEEDED' AND EXISTS (
                SELECT 1 FROM "Post" p WHERE p.id::text = o."resourceId" AND p."deletedAt" IS NULL))
              OR ($4::boolean AND o.status IN ('PENDING_APPROVAL', 'APPROVED') AND o."expiresAt" > now())
            )
          ORDER BY o."createdAt" DESC, o.id LIMIT $5`,
          [actor, dupKey, lookbackMs, pending, limit],
        )
      ).rows;
    },
    async findByRequest(source, requestId) {
      return one(
        (
          await client.query(
            `SELECT ${ROW} FROM "AgentOperation" WHERE source=$1 AND "requestId"=$2`,
            [source, requestId],
          )
        ).rows,
      );
    },
    async reissueNonce(id, currentNonceHash, nonceHash) {
      // 조건부 한 문장: 대기 중이고 만료 전이며 현재 승인값 해시가 같을 때만 바꾼다. 만료 시각, 내용 해시, 대상 version은 건드리지 않는다.
      return one(
        (
          await client.query(
            `UPDATE "AgentOperation" SET "approvalNonceHash"=$2,"updatedAt"=now()
            WHERE id=$1::uuid AND status='PENDING_APPROVAL' AND "requiresApproval" AND "expiresAt" > now()
              AND "approvalNonceHash"=$3
            RETURNING ${ROW}`,
            [id, nonceHash, currentNonceHash],
          )
        ).rows,
      );
    },
    async lock(id) {
      return one(
        (
          await client.query(
            `SELECT ${ROW} FROM "AgentOperation" WHERE id=$1::uuid FOR UPDATE`,
            [id],
          )
        ).rows,
      );
    },
    async insert(op) {
      try {
        const finished = FINISHED.has(op.status);
        return (
          await client.query(
            `INSERT INTO "AgentOperation" (id,source,"requestId","resourceType","resourceId",action,status,
              "requiresApproval",payload,"contentHash",summary,"baseVersion","resultVersion","beforeSnapshot",
              "approvalNonceHash","errorCode","expiresAt","startedAt","finishedAt",attempts,"updatedAt")
            VALUES ($1::uuid,$2,$3,'POST',$4,$5::"AgentAction",$6::"AgentOperationStatus",$7,$8::jsonb,$9,$10,$11,$12,
              $13::jsonb,$14,$15,now() + interval '15 minutes',
              CASE WHEN $16::boolean THEN now() END,CASE WHEN $16::boolean THEN now() END,
              CASE WHEN $16::boolean THEN 1 ELSE 0 END,now())
            RETURNING ${ROW}`,
            [
              randomUUID(),
              op.source,
              op.requestId,
              op.resourceId,
              op.action,
              op.status,
              op.requiresApproval,
              JSON.stringify(op.payload),
              op.contentHash,
              op.summary,
              op.baseVersion,
              op.resultVersion,
              op.beforeSnapshot === null
                ? null
                : JSON.stringify(op.beforeSnapshot),
              op.approvalNonceHash,
              op.errorCode,
              finished,
            ],
          )
        ).rows[0];
      } catch (error) {
        if (
          (error as { code?: string }).code === '23505' &&
          (error as { constraint?: string }).constraint ===
            'AgentOperation_source_requestId_key'
        )
          throw new DuplicateRequestError();
        throw error;
      }
    },
    async transition(id, from, to, fields = {}) {
      return one(
        (
          await client.query(
            `UPDATE "AgentOperation" SET status=$3::"AgentOperationStatus",
              "approvedAt"=CASE WHEN $4::boolean THEN now() ELSE "approvedAt" END,
              "approverHash"=COALESCE($5,"approverHash"),
              "approvalChannel"=COALESCE($6,"approvalChannel"),
              "startedAt"=CASE WHEN $7::boolean THEN now() ELSE "startedAt" END,
              "finishedAt"=CASE WHEN $7::boolean THEN now() ELSE "finishedAt" END,
              attempts=attempts + CASE WHEN $7::boolean THEN 1 ELSE 0 END,
              "closedAt"=CASE WHEN $8::boolean THEN now() ELSE "closedAt" END,
              "resultVersion"=COALESCE($9,"resultVersion"),
              "resourceId"=COALESCE($10,"resourceId"),
              "errorCode"=COALESCE($11,"errorCode"),
              "updatedAt"=now()
            WHERE id=$1::uuid AND status=$2::"AgentOperationStatus"
            RETURNING ${ROW}`,
            [
              id,
              from,
              to,
              to === 'APPROVED',
              fields.approverHash ?? null,
              fields.approvalChannel ?? null,
              FINISHED.has(to),
              CLOSED.has(to),
              fields.resultVersion ?? null,
              fields.resourceId ?? null,
              fields.errorCode ?? null,
            ],
          )
        ).rows,
      );
    },
    async expireDue() {
      return (
        (
          await client.query(
            `UPDATE "AgentOperation" SET status='EXPIRED',"closedAt"=now(),"updatedAt"=now()
          WHERE status IN ('PENDING_APPROVAL','APPROVED') AND "expiresAt" <= now()`,
          )
        ).rowCount ?? 0
      );
    },
    async list({ resourceId, statuses, limit }) {
      return (
        await client.query(
          `SELECT ${ROW} FROM "AgentOperation" WHERE "resourceType"='POST'
          AND ($1::text IS NULL OR "resourceId"=$1)
          AND ($3::text[] IS NULL OR status::text = ANY($3::text[])) ORDER BY "createdAt" DESC,id LIMIT $2`,
          [resourceId, limit, statuses],
        )
      ).rows;
    },
    async lockPosts(ids) {
      const posts = new Map<string, PostState>();
      if (!ids.length) return posts;
      // 먼저 ID 순서로 행을 잠그고(교착 방지), 그다음 번역을 읽는다.
      await client.query(
        'SELECT id FROM "Post" WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',
        [ids],
      );
      const rows = (
        await client.query(
          `SELECT p.id,p.version,p.slug,p.category,p."isVisible",p."deletedAt" IS NOT NULL AS deleted,
          (SELECT jsonb_object_agg(locale,jsonb_build_object('title',title,'summary',summary,'body',body))
            FROM "PostTranslation" WHERE "postId"=p.id) AS translations
          FROM "Post" p WHERE p.id=ANY($1::uuid[])`,
          [ids],
        )
      ).rows;
      for (const p of rows)
        posts.set(p.id, {
          ...p,
          translations: {
            ko: p.translations?.ko ?? blankCopy(),
            en: p.translations?.en ?? blankCopy(),
          },
        });
      return posts;
    },
    savePost: (form) => writePostTx(client, form),
    hidePost: (id, version) => hidePostTx(client, id, version),
    deletePosts: (items) => softDeletePostsTx(client, items),
    restorePost: (id, version) => restorePostTx(client, id, version),
  };
}

export const pgOperationStore: OperationStore = {
  async transaction(fn) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(pgTx(client));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  },
};
