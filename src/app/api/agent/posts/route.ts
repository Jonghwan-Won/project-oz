import { withRequestLogging } from '@/server/logging';
import { agentJson, authenticateAgent } from '@/server/agent/auth';
import {
  listAgentPosts,
  parseAgentPostQuery,
} from '@/server/services/agent-posts';

export const dynamic = 'force-dynamic';

export const GET = withRequestLogging(
  '/api/agent/posts',
  async (request: Request) => {
    const auth = await authenticateAgent(request, 'posts:read');
    if (!auth.ok) return auth.response;
    if (request.body) return agentJson({ error: 'unexpected_body' }, 400);
    const query = parseAgentPostQuery(new URL(request.url).searchParams);
    if (!query) return agentJson({ error: 'invalid_query' }, 400);
    try {
      return agentJson(await listAgentPosts(query));
    } catch {
      return agentJson({ error: 'unavailable' }, 503);
    }
  },
);

// 아직 없는 쓰기 메서드도 405가 아니라 404로 응답한다 (경로 존재를 드러내지 않음).
const notFound = () => agentJson({ error: 'not_found' }, 404);
export const POST = notFound;
export const PUT = notFound;
export const PATCH = notFound;
export const DELETE = notFound;
