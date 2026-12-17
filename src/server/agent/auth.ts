import 'server-only';
import { createHash, timingSafeEqual } from 'node:crypto';
import { logEvent } from '@/server/logging';
import { readAgentConfig, type AgentConfig, type AgentScope } from './config';
import { createRateLimiter } from './rate-limit';

/**
 * 또봇 API 요청 인증. 관리자 세션, Origin 검사와는 섞지 않는다.
 *
 * 외부 공개 경로 차단은 여러 겹으로 한다 (Cloudflare 헤더 검사에만 의존하지 않는다).
 *  1. 기능 스위치가 꺼져 있거나 설정이 잘못되면 404 (경로 존재를 드러내지 않음)
 *  2. Host가 허용 목록(루프백, SSH 터널 주소)에 없으면 404. Cloudflare 터널과 리버스 프록시는 공개 도메인 Host로 들어온다
 *  3. 프록시나 CDN을 거친 흔적(forwarded, x-forwarded-*, x-real-ip, cf-*, cdn-loop 등)이 있으면 404
 *  4. Bearer 토큰: 환경 접두어(ozag_dev_ / ozag_prod_) 일치와 SHA-256 상수 시간 비교
 *  5. 작업별 권한 범위 (기본 거부)
 *  6. 인증 실패 제한과 정상 호출 제한
 * 운영에서는 이와 별도로 Cloudflare 규칙으로 /api/agent/* 를 차단하고, 맥은 SSH 터널로만 접속한다 (인프라 단계).
 *
 * 로그에는 토큰, Authorization 헤더, 본문, IP를 남기지 않는다. 결과 코드와 권한 범위만 남긴다.
 */
export type AgentPrincipal = {
  kind: 'agent';
  environment: 'dev' | 'prod';
  scopes: ReadonlySet<AgentScope>;
};
export type AgentAuthResult =
  { ok: true; principal: AgentPrincipal } | { ok: false; response: Response };

const PROXY_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'true-client-ip',
  'cdn-loop',
  'cf-connecting-ip',
  'cf-ray',
  'cf-ipcountry',
  'cf-visitor',
  'cf-worker',
];
const TOKEN = /^ozag_(dev|prod)_[A-Za-z0-9_-]{32,128}$/;

export function agentJson(body: unknown, status = 200, extra?: HeadersInit) {
  const headers = new Headers(extra);
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  return Response.json(body, { status, headers });
}
const notFound = () => agentJson({ error: 'not_found' }, 404);

export function sha256Hex(value: string) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
function sameHash(a: string, b: string) {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length === 32 && timingSafeEqual(x, y);
}

export function createAgentAuthenticator({
  config = () => readAgentConfig(),
  now = Date.now,
  failureLimit = 10,
  callLimit = 60,
  windowMs = 60_000,
  log = logEvent,
}: {
  config?: () => AgentConfig;
  now?: () => number;
  failureLimit?: number;
  callLimit?: number;
  windowMs?: number;
  log?: typeof logEvent;
} = {}) {
  // 인증 실패는 전역 한 개 창으로 센다 (주소 정보는 쓰지 않는다).
  const failures = createRateLimiter({ limit: failureLimit, windowMs, now });
  const calls = createRateLimiter({ limit: callLimit, windowMs, now });
  const deny = (status: number, outcome: string, scope: AgentScope) => {
    log('warn', 'agent.denied', { outcome, scope, status });
    return {
      ok: false as const,
      response:
        status === 404
          ? notFound()
          : agentJson({ error: outcome }, status, {
              ...(status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}),
              ...(status === 429
                ? { 'Retry-After': String(windowMs / 1000) }
                : {}),
            }),
    };
  };

  return async function authenticate(
    request: Request,
    scope: AgentScope,
  ): Promise<AgentAuthResult> {
    const cfg = config();
    if (!cfg.enabled) return deny(404, `off:${cfg.reason}`, scope);
    const host = (request.headers.get('host') ?? '').toLowerCase();
    if (!cfg.allowedHosts.has(host)) return deny(404, 'host', scope);
    if (PROXY_HEADERS.some((h) => request.headers.has(h)))
      return deny(404, 'proxied', scope);
    if (failures.exceeded('auth')) return deny(429, 'too_many_failures', scope);
    const header = request.headers.get('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const match = TOKEN.exec(token);
    if (
      !match ||
      match[1] !== cfg.environment ||
      !sameHash(sha256Hex(token), cfg.tokenSha256)
    ) {
      failures.take('auth');
      return deny(401, 'unauthorized', scope);
    }
    if (!cfg.scopes.has(scope)) return deny(403, 'forbidden_scope', scope);
    if (!calls.take('token')) return deny(429, 'rate_limited', scope);
    return {
      ok: true,
      principal: {
        kind: 'agent',
        environment: cfg.environment,
        scopes: cfg.scopes,
      },
    };
  };
}

/** 프로세스 하나에 하나: 호출 제한 상태를 요청 사이에 유지한다. */
export const authenticateAgent = createAgentAuthenticator();

/**
 * 요청 본문 크기 제한. Content-Length를 먼저 보고, 실제로 읽으면서 다시 센다.
 * GET 요청에 본문이 있으면 거부한다.
 */
export async function readAgentBody(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; response: Response }> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (!Number.isFinite(declared) || declared > maxBytes)
    return {
      ok: false,
      response: agentJson({ error: 'payload_too_large' }, 413),
    };
  const reader = request.body?.getReader();
  if (!reader) return { ok: true, text: '' };
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.length;
    if (size > maxBytes) {
      await reader.cancel();
      return {
        ok: false,
        response: agentJson({ error: 'payload_too_large' }, 413),
      };
    }
    chunks.push(part.value);
  }
  return { ok: true, text: Buffer.concat(chunks).toString('utf8') };
}
