/**
 * 또봇(에이전트) API 설정. 환경 변수만 읽고 DB나 인증 모듈을 가져오지 않는다 (테스트에서 그대로 불러 쓴다).
 *
 * 기본값은 모두 "꺼짐/거부"다. 값이 하나라도 형식에 맞지 않으면 API 전체를 끈다(fail closed).
 *  - AGENT_API_ENABLED=true          기능 스위치. 그 밖의 값이면 /api/agent/* 는 404.
 *  - AGENT_API_ENVIRONMENT=dev|prod  토큰 접두어(ozag_dev_, ozag_prod_)와 같아야 한다. 개발 토큰을 운영에 쓸 수 없다.
 *  - AGENT_API_TOKEN_SHA256=<hex64>  토큰 원문은 서버에 두지 않고 SHA-256 해시만 둔다.
 *  - AGENT_API_SCOPES=posts:read,... 허용 작업. 비어 있으면 아무것도 못 한다(기본 거부).
 *  - AGENT_API_ALLOWED_HOSTS=127.0.0.1:3000,...  요청 Host 허용 목록 (루프백, SSH 터널 주소만).
 *
 * 승인 권한은 여기서 줄 수 없다. 승인은 별도 자격(B-2.3 승인 설계)으로만 처리하며,
 * 일반 작업 토큰의 범위에 승인 관련 값을 넣으면 설정 오류로 API 전체가 꺼진다.
 *
 * 쓰기와 승인 (B-2.5, 기본 꺼짐)
 *  - AGENT_API_WRITES_ENABLED=true     작업 등록, 결과·이력 조회, 승인 API를 켠다. 그 밖의 값이면 이 경로들은 404.
 *  - AGENT_APPROVAL_TOKEN_SHA256=<hex64>  승인 전용 토큰(ozap_<env>_...)의 해시. 일반 토큰 해시와 같으면 API 전체를 끈다.
 *  - AGENT_APPROVER_SHA256=<hex64>     승인자 Telegram 사용자 ID 문자열의 SHA-256.
 *  승인 값 둘 중 하나라도 없거나 형식이 틀리면 승인이 꺼진다: 승인이 필요한 작업은 등록하지 않고(503), 승인 API는 404.
 */
export const AGENT_SCOPES = [
  'posts:read',
  'posts:draft',
  'posts:write',
  'projects:read',
  'projects:write',
  'codes:read',
  'codes:write',
  'assets:read',
  'assets:write',
  'site:pdf',
] as const;
export type AgentScope = (typeof AGENT_SCOPES)[number];
export type AgentEnvironment = 'dev' | 'prod';

export type AgentConfig =
  | {
      enabled: true;
      environment: AgentEnvironment;
      tokenSha256: string;
      scopes: ReadonlySet<AgentScope>;
      allowedHosts: ReadonlySet<string>;
      writes: boolean;
      approval: { tokenSha256: string; approverSha256: string } | null;
    }
  | { enabled: false; reason: string };

const HEX64 = /^[0-9a-f]{64}$/;
const HOST = /^(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/;

const list = (value: string | undefined) =>
  (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

export function readAgentConfig(
  env: Record<string, string | undefined> = process.env,
): AgentConfig {
  if (env.AGENT_API_ENABLED !== 'true')
    return { enabled: false, reason: 'disabled' };
  const environment = env.AGENT_API_ENVIRONMENT;
  if (environment !== 'dev' && environment !== 'prod')
    return { enabled: false, reason: 'environment' };
  const tokenSha256 = (env.AGENT_API_TOKEN_SHA256 ?? '').trim().toLowerCase();
  if (!HEX64.test(tokenSha256)) return { enabled: false, reason: 'token_hash' };
  const scopes = list(env.AGENT_API_SCOPES);
  if (!scopes.every((s) => (AGENT_SCOPES as readonly string[]).includes(s)))
    return { enabled: false, reason: 'scopes' };
  const hosts = list(env.AGENT_API_ALLOWED_HOSTS).map((h) => h.toLowerCase());
  if (!hosts.length || !hosts.every((h) => HOST.test(h)))
    return { enabled: false, reason: 'allowed_hosts' };
  const approvalToken = (env.AGENT_APPROVAL_TOKEN_SHA256 ?? '')
    .trim()
    .toLowerCase();
  const approver = (env.AGENT_APPROVER_SHA256 ?? '').trim().toLowerCase();
  if (approvalToken === tokenSha256)
    return { enabled: false, reason: 'approval_token_reuse' };
  const writes = env.AGENT_API_WRITES_ENABLED === 'true';
  return {
    enabled: true,
    environment,
    tokenSha256,
    scopes: new Set(scopes as AgentScope[]),
    allowedHosts: new Set(hosts),
    writes,
    approval:
      writes && HEX64.test(approvalToken) && HEX64.test(approver)
        ? { tokenSha256: approvalToken, approverSha256: approver }
        : null,
  };
}
