import { withRequestLogging } from '@/server/logging';
import { agentJson, authenticateAgent } from '@/server/agent/auth';
import { notFoundResponse } from '@/server/agent/route-helpers';
import { operationService } from '@/server/agent/operations-runtime';

export const dynamic = 'force-dynamic';

/** 작업 결과 조회. */
export const GET = withRequestLogging(
  '/api/agent/operations/[id]',
  async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
    const auth = await authenticateAgent(request, 'posts:read', {
      writes: true,
    });
    if (!auth.ok) return auth.response;
    if (request.body) return agentJson({ error: 'unexpected_body' }, 400);
    const { id } = await params;
    try {
      const result = await operationService.get(id);
      return agentJson(result.body, result.status);
    } catch {
      return agentJson({ error: 'unavailable' }, 503);
    }
  },
);

export const POST = notFoundResponse;
export const PUT = notFoundResponse;
export const PATCH = notFoundResponse;
export const DELETE = notFoundResponse;
