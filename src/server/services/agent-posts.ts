import 'server-only';
import { uuid } from '@/lib/project-form';
import { queryPost, queryPostList } from '@/server/services/post-read-core';

/**
 * 또봇 API용 게시글 조회. 인증과 권한(posts:read)은 라우트에서 먼저 확인한다.
 * 관리자와 같이 미노출 글도 포함하고, 삭제된 글은 제외한다.
 * 검색 조건은 서버에서 허용 값만 추린다.
 */
const CATEGORY = /^[A-Z][A-Z0-9_]{0,59}$/;
const STATUS: Record<string, string> = {
  '': '',
  visible: '공개',
  hidden: '비공개',
};
export const AGENT_POST_LIST_MAX = 100;

export type AgentPostQuery = {
  keyword: string;
  category: string;
  status: string;
  limit: number;
};

export function parseAgentPostQuery(
  params: URLSearchParams,
): AgentPostQuery | null {
  const keyword = (params.get('q') ?? '').trim();
  const category = params.get('category') ?? '';
  const status = params.get('status') ?? '';
  const limitText = params.get('limit') ?? '20';
  const limit = Number(limitText);
  const known = new Set(['q', 'category', 'status', 'limit']);
  if (
    [...params.keys()].some((key) => !known.has(key)) ||
    keyword.length > 100 ||
    (category !== '' && !CATEGORY.test(category)) ||
    !(status in STATUS) ||
    !/^\d{1,3}$/.test(limitText) ||
    limit < 1 ||
    limit > AGENT_POST_LIST_MAX
  )
    return null;
  return { keyword, category, status: STATUS[status], limit };
}

export async function listAgentPosts(query: AgentPostQuery) {
  const rows = await queryPostList(
    { keyword: query.keyword, category: query.category, status: query.status },
    false,
  );
  return {
    total: rows.length,
    posts: rows.slice(0, query.limit).map((p) => ({
      id: p.id,
      version: p.version,
      category: p.category,
      isVisible: p.isVisible,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      translations: p.translations,
    })),
  };
}

export async function getAgentPost(id: string) {
  if (!uuid(id)) return null;
  const post = await queryPost(id, false);
  if (!post) return null;
  return {
    id: post.id,
    version: post.version,
    category: post.category,
    isVisible: post.isVisible,
    createdAt: post.createdAt,
    updatedAt: post.updatedAt,
    translations: post.translations,
  };
}
