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
 *  3. 프록시나 CDN을 거친 흔적이 있으면 404 (forwarded, x-real-ip, cf-*, cdn-loop 등, 그리고 Next가 붙이는 값과 다른 x-forwarded-*)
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

// 프록시나 CDN을 거쳤다는 신호. 하나라도 있으면 거부한다.
const PROXY_HEADERS = [
  'forwarded',
  'x-real-ip',
  'true-client-ip',
  'cdn-loop',
  'cf-connecting-ip',
  'cf-ray',
  'cf-ipcountry',
  'cf-visitor',
  'cf-worker',
];
const LOOPBACK_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/**
 * Next.js 서버(base-server)는 모든 요청에 x-forwarded-host, -port, -proto, -for를 `??=`로 채운다.
 * 값이 이미 있으면 덮어쓰지 않으므로, 클라이언트나 프록시가 보낸 값은 그대로 남는다.
 * 그래서 Next가 루프백 직접 연결에 붙이는 값과 정확히 같을 때만 허용한다.
 *  - host: Host 헤더와 같음
 *  - proto: http
 *  - port: 숫자 (컨테이너 포트와 터널 포트가 다를 수 있음)
 *  - for: 루프백 주소 하나 (쉼표로 이어진 다중 hop은 거부)
 * 그 밖의 x-forwarded-* 헤더는 모두 거부한다.
 */
export function isDirectLoopbackRequest(headers: Headers) {
  if (PROXY_HEADERS.some((h) => headers.has(h))) return false;
  for (const [name] of headers)
    if (
      name.startsWith('x-forwarded-') &&
      ![
        'x-forwarded-host',
        'x-forwarded-port',
        'x-forwarded-proto',
        'x-forwarded-for',
      ].includes(name)
    )
      return false;
  const host = headers.get('host');
  const fwdHost = headers.get('x-forwarded-host');
  const fwdPort = headers.get('x-forwarded-port');
  const fwdProto = headers.get('x-forwarded-proto');
  const fwdFor = headers.get('x-forwarded-for');
  if (fwdHost !== null && fwdHost !== host) return false;
  if (fwdPort !== null && !/^\d{1,5}$/.test(fwdPort)) return false;
  if (fwdProto !== null && fwdProto !== 'http') return false;
  if (fwdFor !== null && !LOOPBACK_PEERS.has(fwdFor)) return false;
  return true;
}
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
    if (!isDirectLoopbackRequest(request.headers))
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
