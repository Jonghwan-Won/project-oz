import { logError, logEvent } from '@/server/logging';
import 'server-only';
import { randomUUID } from 'node:crypto';
import { pool } from '@/server/db';
import { parsePostForm } from '@/lib/post-form';
import { inlineAssetIds, uuid } from '@/lib/project-form';

/**
 * 게시글 쓰기 비즈니스 로직 (입력 검증, 트랜잭션, version 검사).
 * 인증은 하지 않는다: 호출하는 래퍼가 `authorize`로 주입한다.
 *  - 관리자: admin-posts.ts (관리자 세션, requireAdmin)
 *  - 또봇 API: B-2.3에서 토큰과 권한 범위 래퍼를 추가한다
 * `authorize`는 기존과 같은 시점(입력 검사 전, 트랜잭션 시작 전)에 두 번 호출된다.
 */
export type PostWriteActor = 'admin';
export type PostWriteContext = {
  authorize: () => Promise<unknown>;
  actor: PostWriteActor;
};
const actorEvent: Record<PostWriteActor, string> = { admin: 'admin.changed' };

export class PostError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
export async function savePostCore(
  input: unknown,
  { authorize, actor }: PostWriteContext,
) {
  await authorize();
  let form;
  try {
    form = parsePostForm(input);
  } catch (error) {
    throw new PostError(
      400,
      error instanceof Error ? error.message : '입력을 확인해 주세요.',
    );
  }
  const client = await pool.connect();
  try {
    await authorize();
    await client.query('BEGIN');
    if (form.id) {
      const current = (
        await client.query(
          'SELECT version,"deletedAt" FROM "Post" WHERE id=$1 FOR UPDATE',
          [form.id],
        )
      ).rows[0];
      if (!current || current.deletedAt || current.version !== form.version)
        throw new PostError(
          409,
          '다른 변경이 있습니다. 새로고침 후 다시 수정해 주세요.',
        );
    }
    const id = form.id || randomUUID();
    const copies = Object.entries(form.translations).filter(
      ([locale, copy]) => locale === 'ko' || copy.title,
    );
    const assets = [
      ...new Set(copies.flatMap(([, copy]) => inlineAssetIds(copy.body))),
    ];
    if (assets.length) {
      const found = await client.query(
        "SELECT id FROM \"Asset\" WHERE id=ANY($1::uuid[]) AND \"mimeType\" IN ('image/png','image/jpeg','image/webp')",
        [assets],
      );
      if (found.rows.length !== assets.length)
        throw new PostError(400, '본문 이미지를 확인해 주세요.');
    }
    const category = await client.query(
      'SELECT 1 FROM "CommonCode" WHERE "groupKey"=$1 AND code=$2 AND ("isActive" OR code=(SELECT category FROM "Post" WHERE id=$3))',
      ['POST_CATEGORY', form.category, form.id || null],
    );
    if (!category.rowCount)
      throw new PostError(400, '사용 가능한 게시글 카테고리를 선택해 주세요.');
    if (form.id)
      await client.query(
        'UPDATE "Post" SET category=$2,"isVisible"=$3,"updatedAt"=now(),version=version+1 WHERE id=$1',
        [id, form.category, form.isVisible],
      );
    else
      await client.query(
        'INSERT INTO "Post" (id,slug,category,"isVisible") VALUES ($1,$2,$3,$4)',
        [id, id, form.category, form.isVisible],
      );
    await client.query('DELETE FROM "PostTranslation" WHERE "postId"=$1', [id]);
    for (const [locale, copy] of copies)
      await client.query(
        'INSERT INTO "PostTranslation" ("postId",locale,title,summary,body) VALUES ($1,$2,$3,$4,$5::jsonb)',
        [id, locale, copy.title, copy.summary, JSON.stringify(copy.body)],
      );
    await client.query('DELETE FROM "PostAsset" WHERE "postId"=$1', [id]);
    for (const asset of assets)
      await client.query(
        'INSERT INTO "PostAsset" ("postId","assetId") VALUES ($1,$2)',
        [id, asset],
      );
    await client.query('COMMIT');
    logEvent('info', actorEvent[actor], {
      operation: form.id ? 'posts.update' : 'posts.create',
      targetId: id,
      success: true,
    });
    return { id };
  } catch (error) {
    logError('admin-posts', error);
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function deletePostsCore(
  input: unknown,
  { authorize, actor }: PostWriteContext,
) {
  await authorize();
  if (
    !Array.isArray(input) ||
    !input.length ||
    input.length > 100 ||
    !input.every(
      (item) =>
        item &&
        typeof item.id === 'string' &&
        uuid(item.id) &&
        Number.isSafeInteger(item.version) &&
        item.version > 0,
    ) ||
    new Set(input.map((item) => item.id)).size !== input.length
  )
    throw new PostError(400, '삭제할 게시글을 확인해 주세요.');
  const client = await pool.connect();
  try {
    await authorize();
    await client.query('BEGIN');
    const rows = (
      await client.query(
        'SELECT id,version FROM "Post" WHERE id=ANY($1::uuid[]) AND "deletedAt" IS NULL ORDER BY id FOR UPDATE',
        [input.map((item) => item.id)],
      )
    ).rows;
    if (
      rows.length !== input.length ||
      rows.some(
        (row) =>
          !input.some(
            (item) => item.id === row.id && item.version === row.version,
          ),
      )
    )
      throw new PostError(
        409,
        '다른 변경이 있습니다. 새로고침 후 다시 선택해 주세요.',
      );
    await client.query(
      'UPDATE "Post" SET "deletedAt"=now(),"updatedAt"=now(),version=version+1 WHERE id=ANY($1::uuid[])',
      [input.map((item) => item.id)],
    );
    await client.query('COMMIT');
    for (const item of input)
      logEvent('info', actorEvent[actor], {
        operation: 'posts.delete',
        targetId: item.id,
        success: true,
      });
    return { deleted: input.length };
  } catch (error) {
    logError('admin-posts', error);
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
