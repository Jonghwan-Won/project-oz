import { createHash } from 'node:crypto';
import type { JSONContent } from '@tiptap/core';
import { markdownToTiptap, type MarkdownIssue } from '@/lib/markdown-to-tiptap';
import { uuid } from '@/lib/project-form';
import type { PostForm } from '@/lib/post-form';

/**
 * 또봇 게시글 작업의 요청 해석, 변경 계획, 승인 정책. DB와 인증을 모르는 순수 함수만 둔다.
 *
 * 승인 필요 여부는 클라이언트가 정하지 않는다. 요청에 그런 필드가 있으면 거부하고,
 * 서버가 잠근 실제 게시글 상태와 바뀔 내용을 비교해 `requiresApproval`을 계산한다.
 *  - 승인 불필요: 비공개 글 생성, 비공개 글 수정과 분류 이동(공개 상태 유지), 공개 글 단독 숨김, 단건 복구(항상 비공개)
 *  - 승인 필요: 공개 상태로 생성, 공개 전환, 공개 글의 내용·분류 변경(숨김과 섞인 경우 포함), 삭제, 여러 건 작업
 * 대상은 게시글 ID로만 지정한다. 제목 검색 같은 추정으로 대상을 고르지 않는다.
 *
 * 승인 상향 (M4.5, `approvalReason`): 위 정책으로 승인이 필요 없는 단건 작업도 아래면 승인을 받는다.
 * 기존 정책이 항상 먼저다. 클라이언트는 `requireApproval: true`로 승인을 더 요구할 수만 있고 면제할 수는 없다.
 *  - 같은 그룹(groupId, OpenClaw run 단위)에서 승인 없이 바꾼 다른 대상이 이미 있으면 → group_multi_target
 *  - 같은 호출 주체가 최근 10분 동안 승인 없이 바꾼 서로 다른 대상이 이번 대상을 포함해 3개를 넘으면 → window_limit
 *  집계 대상은 "승인 없이 실행되어 SUCCEEDED로 커밋된 작업"의 대상 ID뿐이다 (같은 글 반복은 1개, 새 글은 각각 1개).
 *  실패(롤백되어 바뀐 것이 없다), 승인 대기, 승인 후 실행, 취소, 만료, STALE은 세지 않는다.
 *  재전송(같은 requestId)은 새 기록을 만들지 않으므로 두 번 세지 않는다.
 * groupId와 runId는 묶음 판단에만 쓴다. 인증이나 권한 판단에는 쓰지 않는다.
 */
export const POST_OPERATION_KINDS = [
  'post.save',
  'post.unpublish',
  'post.delete',
  'post.restore',
] as const;
export type PostOperationKind = (typeof POST_OPERATION_KINDS)[number];
export const OPERATION_SOURCES = ['telegram', 'cli'] as const;
export const MAX_TARGETS = 20;
export type PostAction =
  'CREATE' | 'UPDATE' | 'PUBLISH' | 'UNPUBLISH' | 'MOVE' | 'DELETE' | 'RESTORE';

type CopyInput = { title?: string; summary?: string; markdown?: string };
/** 요청 공통 선택 필드. 없으면 키 자체가 없다 (예전 요청과 해시가 같도록). */
type RequestOptions = {
  /** 실행 묶음 ID (플러그인이 OpenClaw runId로 정한다). 모델이 정하지 않는다. */
  groupId?: string;
  /** 승인을 처음부터 받는다 (여러 대상을 미리 알 때). true만 받는다. */
  requireApproval?: true;
};
export type PostSaveRequest = RequestOptions & {
  kind: 'post.save';
  source: string;
  requestId: string;
  postId: string | null;
  baseVersion: number | null;
  category: string | null;
  isVisible: boolean | null;
  translations: { ko?: CopyInput; en?: CopyInput };
};
export type PostTargetsRequest = RequestOptions & {
  kind: 'post.unpublish' | 'post.delete' | 'post.restore';
  source: string;
  requestId: string;
  targets: { postId: string; baseVersion: number }[];
};
export type PostOperationRequest = PostSaveRequest | PostTargetsRequest;

type Copy = { title: string; summary: string; body: JSONContent };
/** 잠근 시점의 게시글 상태 (삭제된 글 포함). */
export type PostState = {
  id: string;
  version: number;
  slug: string;
  category: string;
  isVisible: boolean;
  deleted: boolean;
  translations: { ko: Copy; en: Copy };
};

export type PostPlan =
  | {
      kind: 'post.save';
      form: PostForm; // 실행할 전체 상태 (version = 요청 시점 version, 생성은 0)
    }
  | {
      kind: 'post.unpublish' | 'post.delete' | 'post.restore';
      targets: { postId: string; baseVersion: number }[];
    };

export type PlannedOperation = {
  action: PostAction;
  requiresApproval: boolean;
  resourceId: string | null;
  baseVersion: number | null;
  plan: PostPlan;
  summary: string;
  beforeSnapshot: unknown;
};

export class OperationError extends Error {
  constructor(
    public status: number,
    public code: string,
    public issues?: (MarkdownIssue & { locale?: string })[],
  ) {
    super(code);
  }
}

// ------------------------------------------------------------ hashing
/** 키를 정렬한 JSON. 같은 내용이면 항상 같은 문자열이 된다. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map(
        (k) =>
          `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`,
      )
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
export const sha256 = (text: string) =>
  createHash('sha256').update(text, 'utf8').digest('hex');
export const hashOf = (value: unknown) => sha256(canonicalJson(value));

// ------------------------------------------------------------ parsing
const REQUEST_ID = /^[A-Za-z0-9._:-]{8,100}$/;
const GROUP_ID = /^[A-Za-z0-9:_-]{1,100}$/;
const CATEGORY = /^[A-Z][A-Z0-9_]{0,39}$/;
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const onlyKeys = (v: Record<string, unknown>, keys: string[]) =>
  Object.keys(v).every((k) => keys.includes(k));
const invalid = (code = 'invalid_request') => new OperationError(400, code);
const version = (v: unknown) =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

/** 요청 본문을 검사하고 정규화한다. 모르는 필드(승인 여부 지정 포함)는 거부한다. */
export function parseOperationRequest(body: unknown): PostOperationRequest {
  if (!record(body)) throw invalid();
  const { kind, source, requestId } = body;
  if (
    typeof kind !== 'string' ||
    !(POST_OPERATION_KINDS as readonly string[]).includes(kind) ||
    typeof source !== 'string' ||
    !(OPERATION_SOURCES as readonly string[]).includes(source) ||
    typeof requestId !== 'string' ||
    !REQUEST_ID.test(requestId)
  )
    throw invalid();
  const options = parseOptions(body);
  if (kind === 'post.save') {
    if (
      !onlyKeys(body, [
        ...OPTION_KEYS,
        'kind',
        'source',
        'requestId',
        'postId',
        'baseVersion',
        'category',
        'isVisible',
        'translations',
      ])
    )
      throw invalid('unknown_field');
    const { postId, baseVersion, category, isVisible, translations } = body;
    if (
      (postId !== undefined && (typeof postId !== 'string' || !uuid(postId))) ||
      (postId === undefined) !== (baseVersion === undefined) ||
      (baseVersion !== undefined && !version(baseVersion)) ||
      (category !== undefined &&
        (typeof category !== 'string' || !CATEGORY.test(category))) ||
      (isVisible !== undefined && typeof isVisible !== 'boolean') ||
      (translations !== undefined &&
        (!record(translations) || !onlyKeys(translations, ['ko', 'en'])))
    )
      throw invalid();
    const copies: PostSaveRequest['translations'] = {};
    for (const locale of ['ko', 'en'] as const) {
      const copy = (translations as Record<string, unknown> | undefined)?.[
        locale
      ];
      if (copy === undefined) continue;
      if (
        !record(copy) ||
        !onlyKeys(copy, ['title', 'summary', 'markdown']) ||
        (copy.title !== undefined &&
          (typeof copy.title !== 'string' || copy.title.length > 200)) ||
        (copy.summary !== undefined &&
          (typeof copy.summary !== 'string' || copy.summary.length > 4000)) ||
        (copy.markdown !== undefined && typeof copy.markdown !== 'string')
      )
        throw invalid();
      copies[locale] = {
        ...(copy.title !== undefined ? { title: copy.title.trim() } : {}),
        ...(copy.summary !== undefined
          ? { summary: (copy.summary as string).trim() }
          : {}),
        ...(copy.markdown !== undefined
          ? { markdown: copy.markdown as string }
          : {}),
      };
    }
    if (postId === undefined && !copies.ko?.title)
      throw invalid('title_required');
    if (postId === undefined && category === undefined)
      throw invalid('category_required');
    return {
      kind,
      source,
      requestId,
      ...options,
      postId: (postId as string | undefined)?.toLowerCase() ?? null,
      baseVersion: (baseVersion as number | undefined) ?? null,
      category: (category as string | undefined) ?? null,
      isVisible: (isVisible as boolean | undefined) ?? null,
      translations: copies,
    };
  }
  if (
    !onlyKeys(body, [...OPTION_KEYS, 'kind', 'source', 'requestId', 'targets'])
  )
    throw invalid('unknown_field');
  const { targets } = body;
  if (
    !Array.isArray(targets) ||
    !targets.length ||
    targets.length > MAX_TARGETS ||
    !targets.every(
      (t) =>
        record(t) &&
        onlyKeys(t, ['postId', 'baseVersion']) &&
        typeof t.postId === 'string' &&
        uuid(t.postId) &&
        version(t.baseVersion),
    )
  )
    throw invalid();
  const list = targets.map((t) => ({
    postId: (t.postId as string).toLowerCase(),
    baseVersion: t.baseVersion as number,
  }));
  if (new Set(list.map((t) => t.postId)).size !== list.length)
    throw invalid('duplicate_target');
  list.sort((a, b) => (a.postId < b.postId ? -1 : 1));
  return {
    kind: kind as PostTargetsRequest['kind'],
    source,
    requestId,
    ...options,
    targets: list,
  };
}

const OPTION_KEYS = ['groupId', 'requireApproval'];
function parseOptions(body: Record<string, unknown>): RequestOptions {
  const { groupId, requireApproval } = body;
  if (
    groupId !== undefined &&
    (typeof groupId !== 'string' || !GROUP_ID.test(groupId))
  )
    throw invalid('invalid_group');
  if (requireApproval !== undefined && requireApproval !== true)
    throw invalid('approval_waiver_not_allowed');
  return {
    ...(groupId !== undefined ? { groupId: groupId as string } : {}),
    ...(requireApproval === true ? { requireApproval: true as const } : {}),
  };
}

/** Markdown 본문을 변환한다. 실패하면 요소, 줄, 원인을 담아 422. */
export function convertBodies(request: PostOperationRequest) {
  const bodies: { ko?: JSONContent; en?: JSONContent } = {};
  if (request.kind !== 'post.save') return bodies;
  const issues: (MarkdownIssue & { locale: string })[] = [];
  for (const locale of ['ko', 'en'] as const) {
    const markdown = request.translations[locale]?.markdown;
    if (markdown === undefined) continue;
    const result = markdownToTiptap(markdown);
    if (result.ok) bodies[locale] = result.doc;
    else issues.push(...result.issues.map((i) => ({ ...i, locale })));
  }
  if (issues.length)
    throw new OperationError(422, 'unsupported_markdown', issues);
  return bodies;
}

// ------------------------------------------------------------ stored request digest
/**
 * 작업 기록(payload)에 남기는 요청 요약. Markdown 원문 대신 SHA-256과 글자 수(코드 포인트)만 둔다.
 * 실행, 재시도, STALE 판정은 변환된 plan만 쓰고, 같은 요청 판정은 원문을 포함한 요청 해시(requestHash)로 한다.
 */
export type MarkdownDigest = { sha256: string; chars: number };
type CopyDigest = {
  title?: string;
  summary?: string;
  markdown?: MarkdownDigest;
};
export type RequestDigest =
  | (Omit<PostSaveRequest, 'translations'> & {
      translations: { ko?: CopyDigest; en?: CopyDigest };
    })
  | PostTargetsRequest;

export function digestRequest(request: PostOperationRequest): RequestDigest {
  if (request.kind !== 'post.save') return request;
  const translations: { ko?: CopyDigest; en?: CopyDigest } = {};
  for (const locale of ['ko', 'en'] as const) {
    const copy = request.translations[locale];
    if (!copy) continue;
    const { markdown, ...rest } = copy;
    translations[locale] = {
      ...rest,
      ...(markdown !== undefined
        ? {
            markdown: { sha256: sha256(markdown), chars: [...markdown].length },
          }
        : {}),
    };
  }
  return { ...request, translations };
}

/** 요청 대상 게시글 ID 목록 (잠글 순서대로 정렬). */
export function targetIds(request: PostOperationRequest) {
  return request.kind === 'post.save'
    ? request.postId
      ? [request.postId]
      : []
    : request.targets.map((t) => t.postId);
}

// ------------------------------------------------------------ approval escalation
/** 승인 상향 기준. 시간과 개수는 여기서만 바꾼다. */
export const APPROVAL_LIMITS = Object.freeze({
  /** 같은 호출 주체: 이 시간 안에 승인 없이 바꾼 서로 다른 대상 수를 센다 (DB 시각 기준). */
  windowMs: 10 * 60_000,
  /** 위 시간 안에 승인 없이 바꿀 수 있는 서로 다른 대상 수 (이번 대상 포함). 넘으면 승인. */
  maxTargetsInWindow: 3,
  /** 같은 그룹에서 승인 없이 바꿀 수 있는 서로 다른 대상 수. 넘으면 승인. */
  maxTargetsPerGroup: 1,
  /** 그룹 기록을 찾는 범위 (run 하나가 이보다 길지 않다고 본다. 넘어도 10분 창은 그대로 적용된다). */
  groupLookbackMs: 60 * 60_000,
  /** 승인값 재발급 최소 간격 (서버 메모리 기준, 보조 수단). */
  reissueIntervalMs: 30_000,
  /** 같은 내용의 새 글 작성을 중복으로 보는 기간 (생성 요청 시각 기준, 경계 시각 자체는 제외). */
  duplicateLookbackMs: 24 * 60 * 60_000,
  /** 중복으로 기록하고 비교하는 작업 수의 상한 (최신순). 등록과 실행 직전 검사가 같은 값을 쓴다. */
  duplicateMaxTracked: 20,
});
export type ApprovalReason =
  | 'policy'
  | 'requested'
  | 'duplicate_create'
  | 'group_multi_target'
  | 'window_limit';
/** 승인 없이 실행되어 성공한 최근 작업의 대상 ID (중복 제거 전이어도 된다). */
export type RecentTargets = {
  window: readonly string[];
  group: readonly string[];
};

/**
 * 승인 사유를 정한다. 승인이 필요 없으면 null. 기존 정책(policy)과 명시 요청(requested)이 먼저이고,
 * 그다음 그룹, 10분 창 순서로 본다. 새 글(resourceId 없음)은 항상 새 대상으로 센다.
 */
export function approvalReason(
  planned: Pick<PlannedOperation, 'requiresApproval' | 'resourceId'>,
  request: PostOperationRequest,
  recent: RecentTargets,
  /** 같은 호출 주체가 최근 같은 내용으로 새 글을 만든(또는 만들려는) 작업이 있다. */
  duplicate = false,
): ApprovalReason | null {
  if (planned.requiresApproval) return 'policy';
  if (request.requireApproval) return 'requested';
  if (duplicate) return 'duplicate_create';
  const target = planned.resourceId;
  const withThis = (ids: readonly string[]) =>
    target ? new Set([...ids, target]).size : new Set(ids).size + 1;
  if (
    request.groupId &&
    withThis(recent.group) > APPROVAL_LIMITS.maxTargetsPerGroup
  )
    return 'group_multi_target';
  if (withThis(recent.window) > APPROVAL_LIMITS.maxTargetsInWindow)
    return 'window_limit';
  return null;
}

// ------------------------------------------------------------ duplicate creation
const nfc = (value: string) => value.normalize('NFC');
/** 제목, 요약: 의미 있는 공백이 없으므로 앞뒤를 지우고 연속 공백을 하나로 만든다. */
const plainText = (value: string) => nfc(value).trim().replace(/\s+/g, ' ');
/**
 * Markdown: 줄 끝 문자와 유니코드 정규형만 맞추고, 문서 앞의 빈 줄과 문서 끝의 공백만 지운다.
 * 코드 블록, 들여쓰기, 줄 안의 공백은 의미가 있으므로 그대로 둔다 (다르면 다른 글로 본다).
 */
const markdownText = (value: string) =>
  nfc(value)
    .replace(/\r\n?/g, '\n')
    .replace(/^(?:[ \t]*\n)+/, '')
    .replace(/\s+$/, '');
/**
 * 새 글 작성 요청의 중복 판정 키. 비교 대상은 "요청 내용"(제목, 요약, Markdown)이고 분류와 공개 여부는 제외한다.
 * 제공한 언어의 집합이 다르면 키도 다르다 (한 언어만 같은 요청은 중복이 아니다).
 * 수정 요청이나 대상 글이 있는 요청은 null이다. 비교는 작성 당시의 요청 내용 기준이고, 나중에 글이 수정되어도 바뀌지 않는다.
 */
export function duplicateKey(request: PostOperationRequest): string | null {
  if (request.kind !== 'post.save' || request.postId) return null;
  const locales: Record<string, unknown> = {};
  for (const locale of ['ko', 'en'] as const) {
    const copy = request.translations[locale];
    if (!copy) continue;
    const title = copy.title === undefined ? '' : plainText(copy.title);
    const summary = copy.summary === undefined ? '' : plainText(copy.summary);
    const markdown =
      copy.markdown === undefined ? '' : markdownText(copy.markdown);
    locales[locale] = {
      ...(title ? { title } : {}),
      ...(summary ? { summary } : {}),
      ...(markdown ? { markdown } : {}),
    };
  }
  return Object.keys(locales).length
    ? hashOf({ v: 1, translations: locales })
    : null;
}

/**
 * 멱등성 키(requestId) 만들기 규칙 (M6 플러그인이 쓴다). 호출 주체, 실행 묶음(runId), 작업 종류,
 * 도구 인자를 키 정렬 JSON으로 직렬화해 해시한다. 같은 run에서 같은 인자로 다시 부르면 같은 키가 되어
 * 기존 결과를 받는다. toolCallId는 재호출마다 바뀌므로 넣지 않는다. runId가 없으면 키를 만들지 않는다.
 */
export function deriveRequestId(input: {
  actor: string;
  runId: string;
  kind: PostOperationKind;
  params: unknown;
}) {
  if (!input.actor || !input.runId)
    throw new Error('actor and runId are required');
  return `k1-${sha256(canonicalJson({ v: 1, ...input })).slice(0, 48)}`;
}

// ------------------------------------------------------------ planning
const blank = (): Copy => ({
  title: '',
  summary: '',
  body: { type: 'doc', content: [{ type: 'paragraph' }] },
});
const short = (text: string) =>
  text.length > 60 ? `${text.slice(0, 59)}…` : text;
const meta = (p: PostState) => ({
  id: p.id,
  version: p.version,
  category: p.category,
  isVisible: p.isVisible,
  deleted: p.deleted,
});

/**
 * 잠근 현재 상태와 요청을 비교해 실행할 내용과 승인 필요 여부를 정한다.
 * `current`에는 요청 대상 ID의 게시글이 있다 (없는 ID는 빠져 있다).
 */
export function planPostOperation(
  request: PostOperationRequest,
  bodies: { ko?: JSONContent; en?: JSONContent },
  current: ReadonlyMap<string, PostState>,
): PlannedOperation {
  if (request.kind === 'post.save') return planSave(request, bodies, current);
  const posts = request.targets.map((t) => {
    const post = current.get(t.postId);
    if (!post) throw new OperationError(404, 'not_found');
    if (post.version !== t.baseVersion)
      throw new OperationError(409, 'version_conflict');
    return post;
  });
  const many = posts.length > 1;
  const one = posts.length === 1 ? posts[0] : null;
  const title = one
    ? `'${short(one.translations.ko.title)}'`
    : `${posts.length}건`;
  const common = {
    resourceId: one?.id ?? null,
    baseVersion: one?.version ?? null,
    plan: { kind: request.kind, targets: request.targets },
    beforeSnapshot: { posts: posts.map(meta) },
  };
  if (request.kind === 'post.unpublish') {
    if (posts.some((p) => p.deleted)) throw new OperationError(409, 'deleted');
    if (posts.some((p) => !p.isVisible))
      throw new OperationError(409, 'already_hidden');
    return {
      ...common,
      action: 'UNPUBLISH',
      requiresApproval: many,
      summary: `게시글 숨김 (공개 → 비공개): ${title}`,
    };
  }
  if (request.kind === 'post.delete') {
    if (posts.some((p) => p.deleted))
      throw new OperationError(409, 'already_deleted');
    return {
      ...common,
      action: 'DELETE',
      requiresApproval: true,
      summary: `게시글 삭제 (소프트 삭제, 복구 가능): ${title}`,
    };
  }
  if (posts.some((p) => !p.deleted))
    throw new OperationError(409, 'not_deleted');
  return {
    ...common,
    action: 'RESTORE',
    requiresApproval: many,
    summary: `게시글 복구 (비공개로): ${title}`,
  };
}

function planSave(
  request: PostSaveRequest,
  bodies: { ko?: JSONContent; en?: JSONContent },
  current: ReadonlyMap<string, PostState>,
): PlannedOperation {
  const before = request.postId ? current.get(request.postId) : undefined;
  if (request.postId) {
    if (!before) throw new OperationError(404, 'not_found');
    if (before.deleted) throw new OperationError(409, 'deleted');
    if (before.version !== request.baseVersion)
      throw new OperationError(409, 'version_conflict');
  }
  const merge = (locale: 'ko' | 'en'): Copy => {
    const base = before?.translations[locale] ?? blank();
    const input = request.translations[locale];
    return {
      title: input?.title ?? base.title,
      summary: input?.summary ?? base.summary,
      body: bodies[locale] ?? base.body,
    };
  };
  const translations = { ko: merge('ko'), en: merge('en') };
  if (!translations.ko.title) throw new OperationError(400, 'title_required');
  const form: PostForm = {
    id: before?.id ?? '',
    version: before?.version ?? 0,
    slug: before?.slug ?? '',
    category: request.category ?? before?.category ?? '',
    isVisible: request.isVisible ?? before?.isVisible ?? false,
    translations,
  };
  const title = `'${short(translations.ko.title)}'`;
  if (!before) {
    return {
      action: 'CREATE',
      requiresApproval: form.isVisible,
      resourceId: null,
      baseVersion: null,
      plan: { kind: 'post.save', form },
      summary: `게시글 생성 (${form.isVisible ? '공개' : '비공개'}, ${form.category}): ${title}`,
      beforeSnapshot: null,
    };
  }
  const contentChanged =
    canonicalJson(translations) !== canonicalJson(before.translations);
  const categoryChanged = form.category !== before.category;
  const visibilityChanged = form.isVisible !== before.isVisible;
  if (!contentChanged && !categoryChanged && !visibilityChanged)
    throw new OperationError(422, 'no_change');
  // 공개 상태로 끝나는 변경(공개 전환, 공개 글 수정·이동)과, 숨김에 다른 변경이 섞인 경우는 승인 대상.
  const requiresApproval =
    form.isVisible || (before.isVisible && (contentChanged || categoryChanged));
  const action: PostAction = visibilityChanged
    ? form.isVisible
      ? 'PUBLISH'
      : 'UNPUBLISH'
    : categoryChanged && !contentChanged
      ? 'MOVE'
      : 'UPDATE';
  const changes = [
    visibilityChanged && (form.isVisible ? '비공개 → 공개' : '공개 → 비공개'),
    categoryChanged && `분류 ${before.category} → ${form.category}`,
    contentChanged && '내용 수정',
  ].filter(Boolean);
  return {
    action,
    requiresApproval,
    resourceId: before.id,
    baseVersion: before.version,
    plan: { kind: 'post.save', form },
    summary: `게시글 ${changes.join(', ')}: ${title}`,
    beforeSnapshot: {
      posts: [meta(before)],
      ...(contentChanged ? { translations: before.translations } : {}),
    },
  };
}
