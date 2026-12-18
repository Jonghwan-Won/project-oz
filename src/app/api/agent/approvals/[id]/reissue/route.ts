import { withRequestLogging } from '@/server/logging';
import { agentJson, authenticateApprover } from '@/server/agent/auth';
import { notFoundResponse, readAgentJson } from '@/server/agent/route-helpers';
import { operationService } from '@/server/agent/operations-runtime';

export const dynamic = 'force-dynamic';

/**
 * 승인값 재발급 (승인 카드를 잃어버렸을 때의 명시적 복구). 승인 전용 토큰으로만 호출할 수 있다.
 * 모델 도구로 노출하지 않는다: 플러그인이 사용자의 복구 명령을 받았을 때만 부른다 (M6).
 * 본문: { approverId, nonce } (nonce = 지금 유효한 승인값). 대기 중이고 만료 전인 작업만 새 승인값을 받고, 이전 승인값은 즉시 무효가 된다.
 * 현재 nonce를 모르면 재발급하지 않는다 (등록 응답 유실, 상태 파일 분실 등). 그때는 작업 상태를 확인하고
 * 취소하거나 만료를 기다린 뒤 새 requestId로 다시 요청한다.
 * 응답의 approval.nonce와 contentHash는 승인 처리기 전용이다. 모델이 보는 도구 결과나 로그에 넣지 않는다.
 */
export const POST = withRequestLogging(
  '/api/agent/approvals/[id]/reissue',
  async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
    const auth = await authenticateApprover(request);
    if (!auth.ok) return auth.response;
    const body = await readAgentJson(request, 1024);
    if (!body.ok) return body.response;
    const { id } = await params;
    try {
      const result = await operationService.reissue(id, body.value);
      return agentJson(result.body, result.status);
    } catch {
      return agentJson({ error: 'unavailable' }, 503);
    }
  },
);

export const GET = notFoundResponse;
export const PUT = notFoundResponse;
export const PATCH = notFoundResponse;
export const DELETE = notFoundResponse;
