import { randomBytes, timingSafeEqual } from 'node:crypto';
import { parsePostForm, type PostForm } from '@/lib/post-form';
import { uuid } from '@/lib/project-form';
import {
  APPROVAL_LIMITS,
  approvalReason,
  convertBodies,
  digestRequest,
  duplicateKey,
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
 *  - 승인(approve): 승인자, 현재 nonce, contentHash가 모두 맞아야 한다. contentHash는 내용 무결성 확인용이고 인증 수단이 아니다.
 *  - 취소(cancel): 승인 전용 토큰과 승인자만 필요하다 (nonce 없이 가능). 위험을 줄이는 방향이라 조건을 완화했다.
 *    nonce나 contentHash를 같이 보내면 그 값도 맞아야 한다. 승인 대기 상태에서만 취소된다.
 *  - 재발급(`reissue`): 승인 전용 토큰, 승인자, **현재 nonce**가 필요하다. 대기 중이고 만료 전인 작업만 승인값 해시를 바꾼다
 *    (이전 값은 즉시 무효, 만료 시각·내용 해시·대상 version은 그대로). 같은 요청 재전송은 승인값을 다시 주지 않는다.
 *    현재 nonce를 모르면(등록 응답 유실, 재발급 응답 유실, 상태 파일 분실, 재시작 뒤 복구 실패) 재발급하지 않는다.
 *    이 경우 조건을 풀지 않고 작업 상태를 확인해 취소하거나 만료를 기다린 뒤 **새 requestId로** 다시 요청한다
 *    (같은 requestId로 보내면 취소·만료된 기존 작업이 그대로 돌아온다).
 *
 * API 계약: 등록 응답(202)의 `approval.nonce`, `approval.contentHash`와 재발급 응답의 `approval`은 승인 처리기만 쓰는
 * 비밀이다. 플러그인은 이를 모델이 보는 도구 결과, 로그, 메시지에 넣지 않는다 (모델에는 작업 ID, 상태, 요약만 준다).
 * 승인 nonce 원문은 등록과 재발급 응답에 한 번만 나가고 DB에는 해시만 남는다. 조회 응답에는 nonce, 해시, 본문을 넣지 않는다.
 *
 * 중복 작성: 새 글 작성 요청의 내용(제목, 요약, Markdown, 언어별)이 같은 호출 주체의 최근 24시간 안 작성 작업과 같으면
 * 승인(`duplicate_create`)으로 올린다. 비교 대상은 삭제되지 않은 글을 만든 성공 작업과 아직 유효한 대기·승인 작업이다.
 * 같은 requestId의 재전송은 기존 결과를 돌려준다. 모델이 켤 수 있는 우회 값은 없고, 허용은 사용자의 승인으로만 한다.
 * 등록 때의 검사만으로는 승인 대기 중에 생긴 변화를 알 수 없으므로, 승인 후 실행 직전에 호출 주체 잠금을 잡고 다시 검사한다.
 * 카드에 없던 새 중복이 생겼으면 실행하지 않고 STALE(duplicate_changed)로 닫는다. 카드에 기록된 중복은 사용자가 보고
 * 승인한 것이므로 다시 묻지 않는다. 그래서 다시 요청하면 새 카드가 현재 중복을 기록하고, 승인이 끝없이 반복되지 않는다.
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
export const OPERATION_STATUSES = [
  'PENDING_APPROVAL',
  'APPROVED',
  'CANCELLED',
  'EXPIRED',
  'RUNNING',
  'SUCCEEDED',
  'FAILED',
  'STALE',
] as const;
type Time = Date | string | null;
export type OperationPayload = {
  v: 2;
  /** 원문(Markdown 포함) 요청을 정규화한 뒤의 SHA-256. 같은 requestId의 재전송 판정에 쓴다. */
  requestHash: string;
  request: RequestDigest;
  /** 등록한 호출 주체와 승인 사유 (승인 대상일 때). */
  meta: {
    actor: string;
    approvalReason?: ApprovalReason;
    /** 새 글 작성 요청의 내용 키 (원문이 아니라 정규화한 내용의 SHA-256). */
    dupKey?: string;
    /** 등록 때 알려진 같은 내용의 작업 ID (최신순, 상한 있음). 사용자가 카드에서 본 중복이다. */
    duplicateOf?: string[];
  };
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
/** 같은 내용으로 새 글을 만든(또는 만들려는) 작업. 삭제된 글을 만든 작업은 포함하지 않는다. */
export type DuplicateOp = {
  operationId: string;
  status: 'PENDING_APPROVAL' | 'APPROVED' | 'SUCCEEDED';
  /** 성공한 작업이 만든 글의 ID. 대기 중이면 null. */
  postId: string | null;
  createdAt: Time;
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
  /** 같은 호출 주체의 같은 내용(dupKey) 새 글 작성 작업, 최신순. pending이면 유효한 대기·승인 작업도 포함한다. */
  findDuplicates(query: {
    actor: string;
    dupKey: string;
    lookbackMs: number;
    pending: boolean;
    limit: number;
  }): Promise<DuplicateOp[]>;
  findByRequest(
    source: string,
    requestId: string,
  ): Promise<OperationRow | null>;
  /** 승인 대기, 만료 전(DB 시각), 현재 승인값 해시가 같을 때만 새 해시로 바꾼다. 아니면 null. */
  reissueNonce(
    id: string,
    currentNonceHash: string,
    nextNonceHash: string,
  ): Promise<OperationRow | null>;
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
    /** null이면 모든 상태 */
    statuses: OperationStatus[] | null;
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
        // 새 글 작성만 해당. 호출 주체 잠금 안에서 보므로 같은 내용의 동시 등록도 한 줄로 서 있다.
        const dupKey = duplicateKey(request);
        const duplicates = dupKey
          ? await tx.findDuplicates({
              actor,
              dupKey,
              lookbackMs: APPROVAL_LIMITS.duplicateLookbackMs,
              pending: true,
              limit: APPROVAL_LIMITS.duplicateMaxTracked,
            })
          : [];
        const reason = approvalReason(
          planned,
          request,
          planned.requiresApproval ||
            request.requireApproval ||
            duplicates.length
            ? { window: [], group: [] }
            : await tx.recentTargets({
                actor,
                groupId: request.groupId ?? null,
                windowMs: APPROVAL_LIMITS.windowMs,
                groupLookbackMs: APPROVAL_LIMITS.groupLookbackMs,
              }),
          duplicates.length > 0,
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
          meta: {
            actor,
            ...(reason ? { approvalReason: reason } : {}),
            ...(dupKey ? { dupKey } : {}),
            ...(duplicates.length
              ? { duplicateOf: duplicates.map((d) => d.operationId) }
              : {}),
          },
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
              // nonce와 contentHash는 승인 처리기 전용이다. 모델에게 전달하는 결과에 넣지 않는다.
              approval: {
                nonce: secret,
                contentHash: row.contentHash,
                expiresAt: iso(row.expiresAt),
              },
              ...(duplicates.length
                ? {
                    duplicates: duplicates.slice(0, 5).map((d) => ({
                      operationId: d.operationId,
                      status: d.status,
                      postId: d.postId,
                      createdAt: iso(d.createdAt),
                    })),
                  }
                : {}),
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
        const meta = 'meta' in row.payload ? row.payload.meta : undefined;
        if (meta?.dupKey && ACTOR.test(meta.actor)) {
          // 등록 이후 같은 내용의 글이 실제로 생겼는지 실행 직전에 다시 본다. 호출 주체 잠금으로 다른 등록과
          // 다른 승인 실행을 한 줄로 세운다 (둘이 동시에 실행되어 둘 다 통과하는 일이 없다).
          await tx.lockActor(meta.actor);
          const known = new Set(meta.duplicateOf ?? []);
          const now = await tx.findDuplicates({
            actor: meta.actor,
            dupKey: meta.dupKey,
            lookbackMs: APPROVAL_LIMITS.duplicateLookbackMs,
            pending: false,
            limit: APPROVAL_LIMITS.duplicateMaxTracked,
          });
          if (now.some((d) => !known.has(d.operationId)))
            return tx.transition(id, 'APPROVED', 'STALE', {
              errorCode: 'duplicate_changed',
            });
        }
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
      typeof input.approverId !== 'string' ||
      !APPROVER_ID.test(input.approverId)
    )
      return fail(400, 'invalid_request');
    const decision = input.decision;
    // 승인은 nonce와 contentHash가 필수다. 취소는 없어도 되지만, 보냈다면 형식이 맞아야 하고 값도 맞아야 한다.
    const nonceOk = typeof input.nonce === 'string' && NONCE.test(input.nonce);
    const hashOk =
      typeof input.contentHash === 'string' && HEX64.test(input.contentHash);
    if (
      decision === 'approve'
        ? !nonceOk || !hashOk
        : (input.nonce !== undefined && !nonceOk) ||
          (input.contentHash !== undefined && !hashOk)
    )
      return fail(400, 'invalid_request');
    const approverHash = sha256(input.approverId);
    if (!sameHex(config.approverSha256, approverHash))
      return fail(403, 'approver_mismatch');
    const nonceHash = nonceOk ? sha256(input.nonce as string) : null;
    const contentHash = hashOk ? (input.contentHash as string) : null;

    const first = await store.transaction(
      async (tx): Promise<ServiceResult | { approvedNow: boolean }> => {
        await tx.expireDue();
        const row = await tx.lock(id.toLowerCase());
        if (!row || !row.requiresApproval) return fail(404, 'not_found');
        // 승인: 현재 nonce와 contentHash가 모두 맞고 저장된 내용이 그대로여야 한다 (무결성).
        // 취소: 값을 보냈을 때만 맞는지 본다. 취소는 승인 대기 상태에서만 일어나므로 아래 상태 확인이 조건이다.
        if (
          decision === 'approve'
            ? !sameHex(row.approvalNonceHash, nonceHash!) ||
              row.contentHash !== contentHash ||
              hashOf(row.payload) !== row.contentHash
            : (nonceHash !== null &&
                !sameHex(row.approvalNonceHash, nonceHash)) ||
              (contentHash !== null && row.contentHash !== contentHash)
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
            log('agent.operation.cancelled', {
              id: row.id,
              withNonce: nonceHash !== null,
            });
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
   * 본문: { approverId, nonce } (nonce는 지금 유효한 승인값). 응답의 nonce는 호출한 플러그인만 받는다 (조회, 이력, 로그에는 없다).
   * 현재 nonce를 모르면 재발급하지 않는다: 취소하거나 만료를 기다린 뒤 새 requestId로 다시 요청한다.
   */
  async function reissue(id: string, body: unknown): Promise<ServiceResult> {
    const config = approval();
    if (!config) return fail(404, 'not_found');
    if (!uuid(id)) return fail(404, 'not_found');
    const input = body as Record<string, unknown> | null;
    if (
      !input ||
      typeof input !== 'object' ||
      Object.keys(input).some((k) => !['approverId', 'nonce'].includes(k)) ||
      typeof input.approverId !== 'string' ||
      !APPROVER_ID.test(input.approverId) ||
      typeof input.nonce !== 'string' ||
      !NONCE.test(input.nonce)
    )
      return fail(400, 'invalid_request');
    if (!sameHex(config.approverSha256, sha256(input.approverId)))
      return fail(403, 'approver_mismatch');
    const currentHash = sha256(input.nonce);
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
        // 현재 nonce를 먼저 확인한다: 모르는 쪽은 작업 상태도 알 수 없다 (상태 응답보다 앞선다).
        if (!sameHex(row.approvalNonceHash, currentHash))
          return fail(403, 'approval_mismatch');
        if (row.status === 'EXPIRED')
          return fail(410, 'expired', { operation: operationView(row) });
        if (row.status !== 'PENDING_APPROVAL')
          return fail(409, 'already_decided', {
            operation: operationView(row),
          });
        if (hashOf(row.payload) !== row.contentHash)
          return fail(409, 'content_mismatch');
        const next = await tx.reissueNonce(key, currentHash, sha256(secret));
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
    const known = new Set(['resourceId', 'status', 'limit']);
    const resourceId = params.get('resourceId');
    const limitText = params.get('limit') ?? '20';
    // status: 상태 이름 하나 또는 쉼표로 구분한 여러 개 (예: PENDING_APPROVAL). 없으면 모든 상태.
    const statusText = params.get('status');
    const statuses = statusText === null ? null : statusText.split(',');
    if (
      [...params.keys()].some((k) => !known.has(k)) ||
      params.getAll('status').length > 1 ||
      (resourceId !== null && !uuid(resourceId)) ||
      !/^\d{1,3}$/.test(limitText) ||
      Number(limitText) < 1 ||
      Number(limitText) > 100 ||
      (statuses !== null &&
        (statuses.length > OPERATION_STATUSES.length ||
          new Set(statuses).size !== statuses.length ||
          !statuses.every((v) =>
            (OPERATION_STATUSES as readonly string[]).includes(v),
          )))
    )
      return fail(400, 'invalid_query');
    const rows = await store.transaction(async (tx) => {
      await tx.expireDue();
      return tx.list({
        resourceId: resourceId?.toLowerCase() ?? null,
        statuses: statuses as OperationStatus[] | null,
        limit: Number(limitText),
      });
    });
    return { status: 200, body: { operations: rows.map(operationView) } };
  }

  return { submit, decide, reissue, get, list };
}
