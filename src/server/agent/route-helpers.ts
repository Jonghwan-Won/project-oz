import { agentJson, readAgentBody } from './auth';

/** JSON 본문 읽기: 형식(application/json), 크기, 파싱을 확인한다. */
export async function readAgentJson(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  const type = (request.headers.get('content-type') ?? '').toLowerCase();
  if (!type.startsWith('application/json'))
    return {
      ok: false,
      response: agentJson({ error: 'unsupported_media_type' }, 415),
    };
  const body = await readAgentBody(request, maxBytes);
  if (!body.ok) return body;
  try {
    return { ok: true, value: JSON.parse(body.text) };
  } catch {
    return { ok: false, response: agentJson({ error: 'invalid_json' }, 400) };
  }
}
export const notFoundResponse = () => agentJson({ error: 'not_found' }, 404);
