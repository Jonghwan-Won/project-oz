import { randomBytes, timingSafeEqual } from 'node:crypto';
import { parsePostForm, type PostForm } from '@/lib/post-form';
import { uuid } from '@/lib/project-form';
import {
  APPROVAL_LIMITS,
  approvalReason,
  convertBodies,
  digestRequest,
  hashOf,
  OperationError,
  parseOperationRequest,
  planPostOperation,
  sha256,
  targetIds,
  type ApprovalReason,
  type PostAction,
  type PostOperationRequest,
  type PostPlan,
  type PostState,
  type RecentTargets,
  type RequestDigest,
} from '@/server/agent/post-operations';

/**
 * 또봇 작업(AgentOperation) 등록, 승인, 실행, 조회.
 *
 * 상태 흐름
 *  - 승인 불필요: 게시글 변경과 SUCCEEDED 기록을 한 트랜잭션에서 커밋한다 (둘 다 되거나 둘 다 안 된다).
 *  - 승인 필요: PENDING_APPROVAL로 등록만 한다 → 승인 API가 APPROVED로 커밋 → 실행 트랜잭션에서
 *    대상을 다시 잠그고 version을 비교한 뒤 게시글 변경과 SUCCEEDED 기록을 함께 커밋한다.
 *    대상이 바뀌었으면 STALE, 실행 오류면 FAILED. 재시도와 자동 복구는 하지 않는다.
 *  - 실행은 한 트랜잭션 안에서 끝나므로 RUNNING을 커밋하지 않는다. 동시 실행은 작업 행과 게시글 행 잠금
 *    (FOR UPDATE)과 상태 조건부 UPDATE로 막는다. 스키마의 RUNNING 부분 unique 인덱스는 이후 파일 작업용 안전장치다.
 *  - 승인 대기와 승인 후 미실행 작업은 등록 15분 뒤 EXPIRED (조회와 승인 시점에 정리).
 *  - 같은 (source, requestId)로 같은 내용을 다시 보내면 기존 결과를 돌려주고, 내용이 다르면 409.
 *
 * 작업 기록(payload, v2)에는 Markdown 원문을 두지 않는다: 요청 해시, 요청 요약(Markdown은 해시와 글자 수), 변환된 plan.
 * 실행은 plan만 쓰므로 원문 없이도 승인 후 실행할 수 있다. 무결성은 payload 전체의 contentHash로 확인한다.
 * v2 이전 형식({ request, plan })도 읽을 수 있다 (같은 요청 판정만 원문 요청에서 해시를 다시 계산한다).
 *
 * 승인 상향 (post-operations.ts `approvalReason`): 등록 트랜잭션은 맨 먼저 호출 주체(actor)별 advisory lock을 잡는다.
 * 그다음 대상 잠금, 최근 기록 집계, 승인 여부 결정, 실행 또는 등록을 같은 트랜잭션에서 하므로 동시 요청이
 * 집계 사이로 끼어들 수 없다. 잠금을 못 잡으면(시간 초과, 오류) 트랜잭션이 실패하고 아무것도 실행하지 않는다.
 * actor는 인증된 토큰에서 라우트가 정한다 (요청 본문의 source가 아니다). 그래서 source를 바꿔도 집계를 피할 수 없다.
 *
 * 승인 권한 분리: 승인은 `decide`로만 한다. 라우트는 승인 전용 토큰으로만 이 함수를 부른다.
 * 승인값 재발급(`reissue`)도 승인 전용 토큰 라우트에서만 부른다. 대기 중이고 만료 전인 작업만 승인값 해시를 바꾼다
 * (이전 값은 즉시 무효, 만료 시각·내용 해시·대상 version은 그대로). 같은 요청 재전송은 승인값을 다시 주지 않는다.
 * 승인 nonce 원문은 등록 응답에 한 번만 나가고 DB에는 해시만 남는다. 조회 응답에는 nonce, 해시, 본문을 넣지 않는다.
 */
export type OperationStatus =
  | 'PENDING_APPROVAL'
  | 'APPROVED'
  | 'CANCELLED'
  | 'EXPIRED'
  | 'RUNNING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'STALE';
type Time = Date | string | null;
export type OperationPayload = {
  v: 2;
  /** 원문(Markdown 포함) 요청을 정규화한 뒤의 SHA-256. 같은 requestId의 재전송 판정에 쓴다. */
  requestHash: string;
  request: RequestDigest;
  /** 등록한 호출 주체와 승인 사유 (승인 대상일 때). */
  meta: { actor: string; approvalReason?: ApprovalReason };
  plan: PostPlan;
};
/** v2 이전 형식. 새로 만들지 않고 읽기만 한다. */
export type LegacyPayload = { request: PostOperationRequest; plan: PostPlan };
export type StoredPayload = OperationPayload | LegacyPayload;
export const requestHashOf = (payload: StoredPayload) =>
  'v' in payload && payload.v === 2
    ? payload.requestHash
    : hashOf(payload.request);
export type OperationRow = {
  id: string;
  source: string;
  requestId: string;
  resourceType: string;
  resourceId: string | null;
  action: PostAction;
  status: OperationStatus;
  requiresApproval: boolean;
  payload: StoredPayload;
  contentHash: string;
  summary: string;
  baseVersion: number | null;
  resultVersion: number | null;
  approvalNonceHash: string | null;
  errorCode: string | null;
  expiresAt: Time;
  approvedAt: Time;
  closedAt: Time;
  startedAt: Time;
  finishedAt: Time;
  createdAt: Time;
  /** expiresAt > now (DB 시각 기준) */
  live: boolean;
};
export type NewOperation = {
  source: string;
  requestId: string;
  resourceId: string | null;
  action: PostAction;
  status: 'PENDING_APPROVAL' | 'SUCCEEDED' | 'FAILED';
  requiresApproval: boolean;
  payload: OperationPayload;
  contentHash: string;
  summary: string;
  baseVersion: number | null;
  resultVersion: number | null;
  beforeSnapshot: unknown;
  approvalNonceHash: string | null;
  errorCode: string | null;
};
export type Transition = {
  approverHash?: string;
  approvalChannel?: string;
  resultVersion?: number | null;
  resourceId?: string | null;
  errorCode?: string;
};
export class DuplicateRequestError extends Error {}

/** 저장소. 실제 구현은 agent-operation-store.ts (PostgreSQL), 테스트는 메모리 구현. */
export interface OperationTx {
  /** 호출 주체별 트랜잭션 범위 잠금 (커밋, 롤백 때 풀린다). 실패하면 throw. 등록 트랜잭션의 첫 잠금이다. */
  lockActor(actor: string): Promise<void>;
  /** 이 호출 주체가 승인 없이 실행해 성공한 최근 작업의 대상 ID (10분 창, 같은 그룹). */
  recentTargets(query: {
    actor: string;
    groupId: string | null;
    windowMs: number;
    groupLookbackMs: number;
  }): Promise<RecentTargets>;
  findByRequest(
    source: string,
    requestId: string,
  ): Promise<OperationRow | null>;
  /** 승인 대기이고 만료 전(DB 시각)일 때만 승인값 해시를 바꾼다. 아니면 null. */
  reissueNonce(id: string, nonceHash: string): Promise<OperationRow | null>;
  lock(id: string): Promise<OperationRow | null>;
  /** 시각 필드는 상태에 맞춰 저장소가 채운다 (DB now()). (source, requestId) 중복이면 DuplicateRequestError. */
  insert(op: NewOperation): Promise<OperationRow>;
  /** status가 from일 때만 바꾼다. 아니면 null. */
  transition(
    id: string,
    from: OperationStatus,
    to: OperationStatus,
    fields?: Transition,
  ): Promise<OperationRow | null>;
  expireDue(): Promise<number>;
  list(filter: {
    resourceId: string | null;
    limit: number;
  }): Promise<OperationRow[]>;
  /** 대상 게시글을 ID 순서로 잠그고 읽는다 (삭제된 글 포함). */
  lockPosts(ids: string[]): Promise<Map<string, PostState>>;
  savePost(form: PostForm): Promise<{ id: string; version: number }>;
  hidePost(id: string, version: number): Promise<{ version: number }>;
  deletePosts(items: { id: string; version: number }[]): Promise<void>;
  restorePost(id: string, version: number): Promise<{ version: number }>;
}
export interface OperationStore {
  transaction<T>(fn: (tx: OperationTx) => Promise<T>): Promise<T>;
}
/** post-core의 PostError와 같은 모양 (status 400 또는 409). */
type StatusError = Error & { status: number };
const isStatusError = (e: unknown): e is StatusError =>
  e instanceof Error && typeof (e as StatusError).status === 'number';

export type ServiceResult = { status: number; body: Record<string, unknown> };
export type ApprovalConfig = { approverSha256: string } | null;

export const PAYLOAD_MAX_BYTES = 200_000;
const NONCE = /^[A-Za-z0-9_-]{43}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const APPROVER_ID = /^[0-9]{1,20}$/;
const ACTOR = /^[a-z]+:[a-z0-9_-]{1,40}$/;
const iso = (t: Time) => (t ? new Date(t).toISOString() : null);
const sameHex = (a: string | null, b: string) =>
  !!a &&
  HEX64.test(a) &&
  HEX64.test(b) &&
  timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

/** 또봇에게 돌려주는 작업 정보. 본문, nonce, 해시, 승인자, 이전 상태는 넣지 않는다. */
export function operationView(row: OperationRow) {
  return {
    id: row.id,
    source: row.source,
    requestId: row.requestId,
    resourceType: row.resourceType,
    resourceId: row.resourceId,
    action: row.action,
    status: row.status,
    requiresApproval: row.requiresApproval,
    summary: row.summary,
    approvalReason: row.requiresApproval
      ? ('meta' in row.payload && row.payload.meta.approvalReason) || 'policy'
      : null,
    baseVersion: row.baseVersion,
    resultVersion: row.resultVersion,
    errorCode: row.errorCode,
    createdAt: iso(row.createdAt),
    expiresAt: iso(row.expiresAt),
    approvedAt: iso(row.approvedAt),
    closedAt: iso(row.closedAt),
    finishedAt: iso(row.finishedAt),
  };
}
const fail = (
  status: number,
  error: string,
  extra?: object,
): ServiceResult => ({
  status,
  body: { error, ...extra },
});
const errorResult = (error: unknown): ServiceResult => {
  if (error instanceof OperationError)
    return fail(
      error.status,
      error.code,
      error.issues ? { issues: error.issues } : undefined,
    );
  if (isStatusError(error) && (error.status === 400 || error.status === 409))
    return fail(
      error.status,
      error.status === 409 ? 'version_conflict' : 'rejected',
      {
        message: error.message,
      },
    );
  throw error;
};
const executionCode = (error: unknown) =>
  isStatusError(error)
    ? error.status === 409
      ? 'post_conflict'
      : 'post_rejected'
    : 'internal';

export function createOperationService({
  store,
  approval,
  nonce = () => randomBytes(32).toString('base64url'),
  now = () => Date.now(),
  log = () => {},
}: {
  store: OperationStore;
  approval: () => ApprovalConfig;
  nonce?: () => string;
  /** 재발급 간격 제한용 시계 (서버 메모리 기준). */
  now?: () => number;
  log?: (
    event: string,
    fields: Record<string, string | number | boolean | undefined>,
  ) => void;
}) {
  /** 계획을 실행한다. 대상은 이미 잠겨 있다. post-core의 관리자 검증(parsePostForm, 카테고리, 이미지, version)을 그대로 쓴다. */
  async function execute(tx: OperationTx, plan: PostPlan) {
    if (plan.kind === 'post.save') {
      let form: PostForm;
      try {
        form = parsePostForm(plan.form);
      } catch (error) {
        throw Object.assign(
          new Error(error instanceof Error ? error.message : 'invalid'),
          { status: 400 },
        );
      }
      const saved = await tx.savePost(form);
      return { resourceId: saved.id, resultVersion: saved.version };
    }
    const single = plan.targets.length === 1;
    let last: number | null = null;
    if (plan.kind === 'post.delete') {
      await tx.deletePosts(
        plan.targets.map((t) => ({ id: t.postId, version: t.baseVersion })),
      );
      last = plan.targets[0].baseVersion + 1;
    } else
      for (const t of plan.targets)
        last = (
          plan.kind === 'post.unpublish'
            ? await tx.hidePost(t.postId, t.baseVersion)
            : await tx.restorePost(t.postId, t.baseVersion)
        ).version;
    return {
      resourceId: single ? plan.targets[0].postId : null,
      resultVersion: single ? last : null,
    };
  }

  /** 승인 후 실행 직전: 잠근 대상이 요청 시점과 같은지 (version, 삭제·공개 상태). */
  function unchanged(plan: PostPlan, posts: Map<string, PostState>) {
    if (plan.kind === 'post.save') {
      if (!plan.form.id) return true;
      const p = posts.get(plan.form.id);
      return !!p && !p.deleted && p.version === plan.form.version;
    }
    return plan.targets.every((t) => {
      const p = posts.get(t.postId);
      if (!p || p.version !== t.baseVersion) return false;
      if (plan.kind === 'post.restore') return p.deleted;
      if (plan.kind === 'post.unpublish') return !p.deleted && p.isVisible;
      return !p.deleted;
    });
  }
  const planIds = (plan: PostPlan) =>
    plan.kind === 'post.save'
      ? plan.form.id
        ? [plan.form.id]
        : []
      : plan.targets.map((t) => t.postId);

  async function replay(
    source: string,
    requestId: string,
    requestHash: string,
  ) {
    const existing = await store.transaction((tx) =>
      tx.findByRequest(source, requestId),
    );
    if (!existing) return null;
    if (requestHashOf(existing.payload) !== requestHash)
      return fail(409, 'request_conflict');
    return {
      status: 200,
      body: { replayed: true, operation: operationView(existing) },
    };
  }

  /** actor: 인증된 호출 주체 (예: agent:dev). 라우트가 토큰 인증 결과로 정한다. */
  async function submit(
    body: unknown,
    scopes: ReadonlySet<string>,
    actor: string,
  ): Promise<ServiceResult> {
    if (!ACTOR.test(actor)) throw new Error('invalid actor');
    let request: PostOperationRequest;
    let bodies: ReturnType<typeof convertBodies>;
    try {
      request = parseOperationRequest(body);
      bodies = convertBodies(request);
    } catch (error) {
      return errorResult(error);
    }
    const requestHash = hashOf(request);
    const replayed = await replay(
      request.source,
      request.requestId,
      requestHash,
    );
    if (replayed) return replayed;

    let failed: NewOperation | null = null;
    try {
      return await store.transaction(async (tx) => {
        // 잠금 순서: 호출 주체 → 게시글(ID 순). 승인과 실행 경로는 호출 주체 잠금을 잡지 않으므로 순환이 없다.
        await tx.lockActor(actor);
        const posts = await tx.lockPosts(targetIds(request));
        const planned = planPostOperation(request, bodies, posts);
        const reason = approvalReason(
          planned,
          request,
          planned.requiresApproval || request.requireApproval
            ? { window: [], group: [] }
            : await tx.recentTargets({
                actor,
                groupId: request.groupId ?? null,
                windowMs: APPROVAL_LIMITS.windowMs,
                groupLookbackMs: APPROVAL_LIMITS.groupLookbackMs,
              }),
        );
        const requiresApproval = reason !== null;
        if (requiresApproval && !scopes.has('posts:write'))
          throw new OperationError(403, 'forbidden_scope');
        if (requiresApproval && !approval())
          throw new OperationError(503, 'approval_unavailable');
        const payload: OperationPayload = {
          v: 2,
          requestHash,
          request: digestRequest(request),
          meta: { actor, ...(reason ? { approvalReason: reason } : {}) },
          plan: planned.plan,
        };
        // DB 제약(payload 256KB, jsonb 텍스트 기준)보다 여유 있게 막는다.
        if (Buffer.byteLength(JSON.stringify(payload)) > PAYLOAD_MAX_BYTES)
          throw new OperationError(413, 'payload_too_large');
        const base = {
          source: request.source,
          requestId: request.requestId,
          resourceId: planned.resourceId,
          action: planned.action,
          requiresApproval,
          payload,
          contentHash: hashOf(payload),
          summary: planned.summary.slice(0, 500),
          baseVersion: planned.baseVersion,
          beforeSnapshot: planned.beforeSnapshot,
        };
        if (requiresApproval) {
          const secret = nonce();
          const row = await tx.insert({
            ...base,
            status: 'PENDING_APPROVAL',
            resultVersion: null,
            approvalNonceHash: sha256(secret),
            errorCode: null,
          });
          log('agent.operation.pending', {
            id: row.id,
            action: row.action,
            reason: reason ?? undefined,
          });
          return {
            status: 202,
            body: {
              operation: operationView(row),
              approval: {
                nonce: secret,
                contentHash: row.contentHash,
                expiresAt: iso(row.expiresAt),
              },
            },
          };
        }
        let result;
        try {
          result = await execute(tx, planned.plan);
        } catch (error) {
          // 게시글 변경은 롤백되고, 실패 기록은 트랜잭션 밖에서 따로 남긴다.
          failed = {
            ...base,
            status: 'FAILED',
            resultVersion: null,
            approvalNonceHash: null,
            errorCode: executionCode(error),
          };
          throw error;
        }
        const row = await tx.insert({
          ...base,
          resourceId: result.resourceId,
          status: 'SUCCEEDED',
          resultVersion: result.resultVersion,
          approvalNonceHash: null,
          errorCode: null,
        });
        log('agent.operation.succeeded', { id: row.id, action: row.action });
        return { status: 201, body: { operation: operationView(row) } };
      });
    } catch (error) {
      if (error instanceof DuplicateRequestError) {
        // 같은 requestId가 동시에 들어온 경우: 먼저 커밋된 작업을 기준으로 답한다.
        return (
          (await replay(request.source, request.requestId, requestHash)) ??
          fail(409, 'request_conflict')
        );
      }
      // 같은 requestId가 그사이 커밋됐다면(동시 중복 요청) 그 결과로 답한다.
      const committed = await replay(
        request.source,
        request.requestId,
        requestHash,
      ).catch(() => null);
      if (committed) return committed;
      const recordable = failed as NewOperation | null;
      if (recordable) {
        const row = await store
          .transaction((tx) => tx.insert(recordable))
          .catch(() => null);
        log('agent.operation.failed', {
          id: row?.id,
          errorCode: recordable.errorCode ?? undefined,
        });
        if (row && isStatusError(error))
          return fail(
            error.status === 409 ? 409 : 400,
            recordable.errorCode ?? 'failed',
            {
              message: error.message,
              operation: operationView(row),
            },
          );
      }
      return errorResult(error);
    }
  }

  async function runApproved(id: string): Promise<OperationRow | null> {
    try {
      return await store.transaction(async (tx) => {
        const row = await tx.lock(id);
        if (!row || row.status !== 'APPROVED') return row;
        if (!row.live) return tx.transition(id, 'APPROVED', 'EXPIRED');
        if (hashOf(row.payload) !== row.contentHash)
          return tx.transition(id, 'APPROVED', 'STALE', {
            errorCode: 'content_mismatch',
          });
        const posts = await tx.lockPosts(planIds(row.payload.plan));
        if (!unchanged(row.payload.plan, posts))
          return tx.transition(id, 'APPROVED', 'STALE', {
            errorCode: 'target_changed',
          });
        const result = await execute(tx, row.payload.plan);
        const done = await tx.transition(id, 'APPROVED', 'SUCCEEDED', {
          resultVersion: result.resultVersion,
          resourceId: result.resourceId,
        });
        if (!done) throw new Error('operation state changed during execution');
        return done;
      });
    } catch (error) {
      const row = await store.transaction((tx) =>
        tx.transition(id, 'APPROVED', 'FAILED', {
          errorCode: executionCode(error),
        }),
      );
      return row ?? store.transaction((tx) => tx.lock(id));
    }
  }

  /** 승인 또는 취소. 승인 토큰으로 인증된 라우트에서만 호출한다. */
  async function decide(id: string, body: unknown): Promise<ServiceResult> {
    const config = approval();
    if (!config) return fail(404, 'not_found');
    if (!uuid(id)) return fail(404, 'not_found');
    const input = body as Record<string, unknown> | null;
    if (
      !input ||
      typeof input !== 'object' ||
      Object.keys(input).some(
        (k) => !['decision', 'nonce', 'contentHash', 'approverId'].includes(k),
      ) ||
      (input.decision !== 'approve' && input.decision !== 'cancel') ||
      typeof input.nonce !== 'string' ||
      !NONCE.test(input.nonce) ||
      typeof input.contentHash !== 'string' ||
      !HEX64.test(input.contentHash) ||
      typeof input.approverId !== 'string' ||
      !APPROVER_ID.test(input.approverId)
    )
      return fail(400, 'invalid_request');
    const approverHash = sha256(input.approverId);
    if (!sameHex(config.approverSha256, approverHash))
      return fail(403, 'approver_mismatch');
    const decision = input.decision;
    const nonceHash = sha256(input.nonce);
    const contentHash = input.contentHash;

    const first = await store.transaction(
      async (tx): Promise<ServiceResult | { approvedNow: boolean }> => {
        await tx.expireDue();
        const row = await tx.lock(id.toLowerCase());
        if (!row || !row.requiresApproval) return fail(404, 'not_found');
        if (
          !sameHex(row.approvalNonceHash, nonceHash) ||
          row.contentHash !== contentHash ||
          hashOf(row.payload) !== row.contentHash
        )
          return fail(403, 'approval_mismatch');
        if (row.status === 'EXPIRED')
          return fail(410, 'expired', { operation: operationView(row) });
        if (row.status === 'PENDING_APPROVAL') {
          if (decision === 'cancel') {
            const done = await tx.transition(
              row.id,
              'PENDING_APPROVAL',
              'CANCELLED',
              {
                approverHash,
                approvalChannel: 'telegram',
              },
            );
            log('agent.operation.cancelled', { id: row.id });
            return {
              status: 200,
              body: {
                approval: { status: 'CANCELLED' },
                execution: null,
                operation: operationView(done!),
              },
            };
          }
          await tx.transition(row.id, 'PENDING_APPROVAL', 'APPROVED', {
            approverHash,
            approvalChannel: 'telegram',
          });
          log('agent.operation.approved', { id: row.id });
          return { approvedNow: true };
        }
        if (row.status === 'APPROVED')
          return decision === 'approve'
            ? { approvedNow: false }
            : fail(409, 'already_approved');
        return {
          status: 200,
          body: {
            approval: { status: 'ALREADY_DECIDED' },
            execution: { status: row.status, errorCode: row.errorCode },
            operation: operationView(row),
          },
        };
      },
    );
    if (!('approvedNow' in first)) return first;
    const row = await runApproved(id.toLowerCase());
    if (row?.status === 'SUCCEEDED')
      log('agent.operation.succeeded', { id: row.id, action: row.action });
    else
      log('agent.operation.not_executed', {
        id,
        status: row?.status,
        errorCode: row?.errorCode ?? undefined,
      });
    return {
      status: 200,
      body: {
        approval: {
          status: first.approvedNow ? 'APPROVED' : 'ALREADY_DECIDED',
        },
        execution: row
          ? {
              status: row.status,
              errorCode: row.errorCode,
              resultVersion: row.resultVersion,
            }
          : null,
        operation: row ? operationView(row) : null,
      },
    };
  }

  /** 작업 ID → 마지막 재발급 시각 (서버 메모리, 재시작하면 비워진다. 보조 수단). */
  const reissuedAt = new Map<string, number>();

  /**
   * 승인값 재발급. 승인 전용 토큰으로 인증된 라우트에서, 사용자의 명시적인 복구 요청으로만 부른다.
   * 본문: { approverId }. 응답의 nonce는 호출한 플러그인만 받는다 (조회, 이력, 로그에는 없다).
   */
  async function reissue(id: string, body: unknown): Promise<ServiceResult> {
    const config = approval();
    if (!config) return fail(404, 'not_found');
    if (!uuid(id)) return fail(404, 'not_found');
    const input = body as Record<string, unknown> | null;
    if (
      !input ||
      typeof input !== 'object' ||
      Object.keys(input).some((k) => k !== 'approverId') ||
      typeof input.approverId !== 'string' ||
      !APPROVER_ID.test(input.approverId)
    )
      return fail(400, 'invalid_request');
    if (!sameHex(config.approverSha256, sha256(input.approverId)))
      return fail(403, 'approver_mismatch');
    const key = id.toLowerCase();
    const t = now();
    for (const [k, at] of reissuedAt)
      if (t - at >= APPROVAL_LIMITS.reissueIntervalMs) reissuedAt.delete(k);
    if (reissuedAt.has(key)) return fail(429, 'reissue_too_soon');
    reissuedAt.set(key, t); // 동시에 두 번 들어와도 하나만 진행한다
    const secret = nonce();
    let result: ServiceResult;
    try {
      result = await store.transaction(async (tx): Promise<ServiceResult> => {
        await tx.expireDue();
        const row = await tx.lock(key);
        if (!row || !row.requiresApproval) return fail(404, 'not_found');
        if (row.status === 'EXPIRED')
          return fail(410, 'expired', { operation: operationView(row) });
        if (row.status !== 'PENDING_APPROVAL')
          return fail(409, 'already_decided', {
            operation: operationView(row),
          });
        if (hashOf(row.payload) !== row.contentHash)
          return fail(409, 'content_mismatch');
        const next = await tx.reissueNonce(key, sha256(secret));
        if (!next) return fail(409, 'already_decided');
        return {
          status: 200,
          body: {
            operation: operationView(next),
            approval: {
              nonce: secret,
              contentHash: next.contentHash,
              expiresAt: iso(next.expiresAt),
            },
          },
        };
      });
    } catch (error) {
      reissuedAt.delete(key);
      throw error;
    }
    if (result.status === 200)
      log('agent.operation.approval_reissued', { id: key });
    else reissuedAt.delete(key);
    return result;
  }

  async function get(id: string): Promise<ServiceResult> {
    if (!uuid(id)) return fail(404, 'not_found');
    const row = await store.transaction(async (tx) => {
      await tx.expireDue();
      return tx.lock(id.toLowerCase());
    });
    return row
      ? { status: 200, body: { operation: operationView(row) } }
      : fail(404, 'not_found');
  }

  async function list(params: URLSearchParams): Promise<ServiceResult> {
    const known = new Set(['resourceId', 'limit']);
    const resourceId = params.get('resourceId');
    const limitText = params.get('limit') ?? '20';
    if (
      [...params.keys()].some((k) => !known.has(k)) ||
      (resourceId !== null && !uuid(resourceId)) ||
      !/^\d{1,3}$/.test(limitText) ||
      Number(limitText) < 1 ||
      Number(limitText) > 100
    )
      return fail(400, 'invalid_query');
    const rows = await store.transaction(async (tx) => {
      await tx.expireDue();
      return tx.list({
        resourceId: resourceId?.toLowerCase() ?? null,
        limit: Number(limitText),
      });
    });
    return { status: 200, body: { operations: rows.map(operationView) } };
  }

  return { submit, decide, reissue, get, list };
}
