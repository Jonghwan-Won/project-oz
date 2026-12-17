import 'server-only';
import { pool } from '@/server/db';
import { blankCopy, uuid } from '@/lib/project-form';
import type { PostForm, PostListItem } from '@/lib/post-form';

/**
 * 게시글 조회 로직. 인증은 하지 않는다: 관리자(posts.ts)와 또봇 API(agent-posts.ts) 래퍼가 먼저 확인한다.
 * publicOnly=true면 공개(노출) 글만, false면 미노출 글도 포함한다. 삭제된 글은 항상 제외한다.
 */
export type PostSearch = { keyword: string; category: string; status: string };

export async function queryPostList(
  search: PostSearch,
  publicOnly: boolean,
): Promise<PostListItem[]> {
  const result = await pool.query<PostListItem>(
    `SELECT p.id,p.version,p.slug,p.category,p."isVisible",
    p."createdAt"::text AS "createdAt",p."updatedAt"::text AS "updatedAt",
    (SELECT jsonb_object_agg(locale,jsonb_build_object('title',title,'summary',summary))
      FROM "PostTranslation" WHERE "postId"=p.id) AS translations
    FROM "Post" p WHERE p."deletedAt" IS NULL ${publicOnly ? 'AND p."isVisible"=true' : ''}
    AND ($1 = '' OR position(lower($1) in lower(concat_ws(' ', p.slug, (SELECT string_agg(concat_ws(' ', title, summary), ' ') FROM "PostTranslation" WHERE "postId"=p.id)))) > 0)
    AND ($2 = '' OR p.category=$2)
    AND ($3 = '' OR p."isVisible"=($3 = '공개'))
    ORDER BY p."createdAt" DESC,p.id`,
    [search.keyword.trim(), search.category, search.status],
  );
  return result.rows.map((p) => ({
    ...p,
    translations: {
      ko: p.translations?.ko ?? { title: '', summary: '' },
      en: p.translations?.en ?? { title: '', summary: '' },
    },
  }));
}

export async function queryPost(
  id: string,
  publicOnly: boolean,
): Promise<PostForm | null> {
  if (!uuid(id)) return null;
  const result = await pool.query<PostForm>(
    `SELECT p.id,p.version,p.slug,p.category,p."isVisible",
    p."createdAt"::text AS "createdAt",p."updatedAt"::text AS "updatedAt",
    (SELECT jsonb_object_agg(locale,jsonb_build_object('title',title,'summary',summary,'body',body)) FROM "PostTranslation" WHERE "postId"=p.id) AS translations
    FROM "Post" p WHERE p.id=$1 AND p."deletedAt" IS NULL ${publicOnly ? 'AND p."isVisible"=true' : ''}`,
    [id],
  );
  const post = result.rows[0];
  return post
    ? {
        ...post,
        translations: {
          ko: post.translations?.ko ?? blankCopy(),
          en: post.translations?.en ?? blankCopy(),
        },
      }
    : null;
}
