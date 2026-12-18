import { withRequestLogging } from '@/server/logging';
import { agentJson, authenticateAgent } from '@/server/agent/auth';
import { notFoundResponse, readAgentJson } from '@/server/agent/route-helpers';
import { operationService } from '@/server/agent/operations-runtime';

export const dynamic = 'force-dynamic';
/** 게시글 초안 200KB(Markdown 원문 기준 여유 포함). */
const MAX_BODY = 256 * 1024;

/**
 * 게시글 작업 등록. posts:draft가 기본 조건이고, 승인 대상이면 서비스가 posts:write를 추가로 확인한다.
 * 승인 필요 여부는 서비스가 실제 게시글 상태와 비교해 정한다 (승인 사유: policy, requested, duplicate_create, group_multi_target, window_limit).
 * 202 응답의 approval(nonce, contentHash)은 승인 처리기 전용 비밀이다. 플러그인은 이를 모델에게 돌려주는 결과, 로그,
 * 메시지에 넣지 않는다 (모델에는 작업 ID, 상태, 요약, 승인 사유만). duplicates에는 기존 작업 ID와 글 ID만 있고 본문은 없다.
 */
export const POST = withRequestLogging(
  '/api/agent/operations',
  async (request: Request) => {
    const auth = await authenticateAgent(request, 'posts:draft', {
      writes: true,
    });
    if (!auth.ok) return auth.response;
    const body = await readAgentJson(request, MAX_BODY);
    if (!body.ok) return body.response;
    try {
      // 호출 주체는 인증된 토큰으로 정한다 (본문의 source가 아니다). 승인 상향 집계와 잠금의 기준이다.
      const result = await operationService.submit(
        body.value,
        auth.principal.scopes,
        `agent:${auth.principal.environment}`,
      );
      return agentJson(result.body, result.status);
    } catch {
      return agentJson({ error: 'unavailable' }, 503);
    }
  },
);

/** 작업 이력 (대상, 동작, 상태, 시각만. 본문, nonce, 해시는 없다). 쿼리: resourceId, status (쉼표로 여러 개), limit. */
export const GET = withRequestLogging(
  '/api/agent/operations',
  async (request: Request) => {
    const auth = await authenticateAgent(request, 'posts:read', {
      writes: true,
    });
    if (!auth.ok) return auth.response;
    if (request.body) return agentJson({ error: 'unexpected_body' }, 400);
    try {
      const result = await operationService.list(
        new URL(request.url).searchParams,
      );
      return agentJson(result.body, result.status);
    } catch {
      return agentJson({ error: 'unavailable' }, 503);
    }
  },
);

export const PUT = notFoundResponse;
export const PATCH = notFoundResponse;
export const DELETE = notFoundResponse;
