import { logError } from '@/server/logging';
import { requireAdmin } from '@/server/admin-access';
import { getAdminSession } from '@/server/auth';
import { hasSameOrigin } from '@/server/request-origin';
import 'server-only';
import {
  PostError,
  deletePostsCore,
  savePostCore,
  type PostWriteContext,
} from '@/server/services/post-core';

// 관리자 래퍼: 인증과 권한(관리자 세션)만 담당하고 업무 처리는 post-core에 맡긴다.
const admin: PostWriteContext = {
  authorize: () => requireAdmin(),
  actor: 'admin',
};
export async function savePost(input: unknown) {
  return savePostCore(input, admin);
}
export async function deletePosts(input: unknown) {
  return deletePostsCore(input, admin);
}
export async function savePostRequest(request: Request) {
  try {
    if (!(await getAdminSession(request.headers)) || !hasSameOrigin(request))
      throw new PostError(
        403,
        '게시글 변경은 관리자 로그인 후에만 지원합니다.',
      );
    const reader = request.body?.getReader();
    if (!reader) throw new PostError(400, '입력을 확인해 주세요.');
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.length;
      if (bytes > 512000) {
        await reader.cancel();
        throw new PostError(413, '본문 크기가 너무 큽니다.');
      }
      chunks.push(part.value);
    }
    let input: unknown;
    try {
      input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new PostError(400, '입력 형식이 올바르지 않습니다.');
    }
    return Response.json(
      await (request.method === 'DELETE'
        ? deletePosts(input)
        : savePost(input)),
      {
        headers: { 'Cache-Control': 'no-store' },
      },
    );
  } catch (error) {
    logError('admin-posts', error);
    const status =
      error instanceof PostError
        ? error.status
        : error &&
            typeof error === 'object' &&
            'code' in error &&
            error.code === '23505'
          ? 409
          : 503;
    return Response.json(
      {
        message:
          error instanceof PostError
            ? error.message
            : status === 409
              ? '이미 사용 중인 주소입니다.'
              : '저장에 실패했습니다. 입력은 유지됩니다.',
      },
      { status, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}
