import { withRequestLogging } from '@/server/logging';
import { agentJson, authenticateApprover } from '@/server/agent/auth';
import { notFoundResponse, readAgentJson } from '@/server/agent/route-helpers';
import { operationService } from '@/server/agent/operations-runtime';

export const dynamic = 'force-dynamic';

/**
 * 승인 또는 취소. 승인 전용 토큰으로만 호출할 수 있다 (일반 작업 토큰은 401).
 * 본문: { decision: 'approve' | 'cancel', approverId, nonce?, contentHash? }
 * 승인(approve)은 nonce와 contentHash가 필수다 (contentHash는 무결성 확인용이고 인증 수단이 아니다).
 * 취소(cancel)는 nonce 없이 승인 토큰과 승인자만으로 되고, 승인 대기 상태에서만 취소된다 (보냈다면 값이 맞아야 한다).
 * 승인되면 같은 요청에서 바로 실행하고, 응답에 승인 결과(approval)와 실행 결과(execution)를 나눠 담는다.
 */
export const POST = withRequestLogging(
  '/api/agent/approvals/[id]',
  async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
    const auth = await authenticateApprover(request);
    if (!auth.ok) return auth.response;
    const body = await readAgentJson(request, 4096);
    if (!body.ok) return body.response;
    const { id } = await params;
    try {
      const result = await operationService.decide(id, body.value);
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
