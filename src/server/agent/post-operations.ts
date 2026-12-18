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
export type PostSaveRequest = {
  kind: 'post.save';
  source: string;
  requestId: string;
  postId: string | null;
  baseVersion: number | null;
  category: string | null;
  isVisible: boolean | null;
  translations: { ko?: CopyInput; en?: CopyInput };
};
export type PostTargetsRequest = {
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
  if (kind === 'post.save') {
    if (
      !onlyKeys(body, [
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
      postId: (postId as string | undefined)?.toLowerCase() ?? null,
      baseVersion: (baseVersion as number | undefined) ?? null,
      category: (category as string | undefined) ?? null,
      isVisible: (isVisible as boolean | undefined) ?? null,
      translations: copies,
    };
  }
  if (!onlyKeys(body, ['kind', 'source', 'requestId', 'targets']))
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
    targets: list,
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
