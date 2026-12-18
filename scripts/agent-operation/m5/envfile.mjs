// .env.local handling for M5: parse, classify, switch to the M5 settings and back.
// Only the agent API keys below are touched; every other line (DATABASE_URL, comments,
// blank lines) is kept byte for byte and in place.
//
// Safety property: the file only ever changes by one atomic rename, and each written version
// is either the read-only baseline (old token hash, posts:read, writes off) or the M5 state
// (new one-time token hash, write scopes, writes on). The old token never gets write scopes,
// not even between two writes.
import { Stop, sha256 } from './common.mjs';

export const MANAGED = [
  'AGENT_API_ENABLED',
  'AGENT_API_ENVIRONMENT',
  'AGENT_API_TOKEN_SHA256',
  'AGENT_API_SCOPES',
  'AGENT_API_ALLOWED_HOSTS',
  'AGENT_API_WRITES_ENABLED',
  'AGENT_APPROVAL_TOKEN_SHA256',
  'AGENT_APPROVER_SHA256',
];
export const M5_SCOPES = 'posts:read,posts:draft,posts:write';
export const MARK =
  '# M5 smoke test settings (temporary; restore.mjs removes them)';
const HEX64 = /^[0-9a-f]{64}$/;
const HOST = /^(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/;
const LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

export function parseEnv(text) {
  const lines = text.split('\n');
  const entries = [];
  lines.forEach((raw, i) => {
    if (/^\s*#/.test(raw)) return;
    const m = LINE.exec(raw);
    if (m) entries.push({ i, key: m[1], value: m[2].trim(), raw });
  });
  return { lines, entries };
}

/** Managed keys → their raw line (or null when absent). Duplicates stop the scripts. */
export function managedLines(env) {
  const out = Object.fromEntries(MANAGED.map((k) => [k, null]));
  for (const e of env.entries)
    if (MANAGED.includes(e.key)) {
      if (out[e.key] !== null)
        throw new Stop('env_duplicate', `${e.key} appears more than once`);
      out[e.key] = e.raw;
    }
  return out;
}
const valueOf = (raw) => (raw === null ? undefined : LINE.exec(raw)[2].trim());

/** Every line that is neither a managed key nor the M5 marker, in order. */
export const otherLines = (env) =>
  env.lines.filter((raw, i) => {
    if (raw === MARK) return false;
    const e = env.entries.find((x) => x.i === i);
    return !e || !MANAGED.includes(e.key);
  });

/**
 * 'baseline' (read-only agent API), 'm5' (M5 settings) or 'unknown' with a reason.
 * Quoted values count as unknown: these lines are only ever written by our scripts.
 */
export function classify(env) {
  const m = managedLines(env);
  const v = Object.fromEntries(MANAGED.map((k) => [k, valueOf(m[k])]));
  if (
    v.AGENT_API_ENVIRONMENT !== undefined &&
    v.AGENT_API_ENVIRONMENT !== 'dev'
  )
    return { state: 'unknown', reason: 'not_dev_environment' };
  const common =
    v.AGENT_API_ENABLED === 'true' &&
    v.AGENT_API_ENVIRONMENT === 'dev' &&
    HEX64.test(v.AGENT_API_TOKEN_SHA256 ?? '') &&
    (v.AGENT_API_ALLOWED_HOSTS ?? '')
      .split(',')
      .map((h) => h.trim())
      .every((h) => HOST.test(h)) &&
    (v.AGENT_API_ALLOWED_HOSTS ?? '') !== '';
  if (!common) return { state: 'unknown', reason: 'agent_api_not_configured' };
  if (
    v.AGENT_API_SCOPES === 'posts:read' &&
    (v.AGENT_API_WRITES_ENABLED === undefined ||
      v.AGENT_API_WRITES_ENABLED === 'false') &&
    v.AGENT_APPROVAL_TOKEN_SHA256 === undefined &&
    v.AGENT_APPROVER_SHA256 === undefined &&
    !env.lines.includes(MARK)
  )
    return { state: 'baseline', values: v };
  if (
    v.AGENT_API_SCOPES === M5_SCOPES &&
    v.AGENT_API_WRITES_ENABLED === 'true' &&
    HEX64.test(v.AGENT_APPROVAL_TOKEN_SHA256 ?? '') &&
    HEX64.test(v.AGENT_APPROVER_SHA256 ?? '') &&
    env.lines.includes(MARK)
  )
    return { state: 'm5', values: v };
  return { state: 'unknown', reason: 'unexpected_agent_settings' };
}

/**
 * Stops unless this file points at the expected DEV database through the local tunnel.
 * DATABASE_URL is parsed in memory and never printed.
 */
export function guardDev(env, dev) {
  const urls = env.entries.filter((e) => e.key === 'DATABASE_URL');
  if (urls.length !== 1)
    throw new Stop('not_dev', 'expected exactly one DATABASE_URL line');
  if (
    env.entries.some(
      (e) =>
        e.key === 'NODE_ENV' && e.value.replace(/['"]/g, '') === 'production',
    )
  )
    throw new Stop('not_dev', 'NODE_ENV=production is set');
  let u;
  try {
    u = new URL(urls[0].value.replace(/^(['"])(.*)\1$/, '$2'));
  } catch {
    throw new Stop('not_dev', 'DATABASE_URL is not a URL');
  }
  if (
    !/^postgres(ql)?:$/.test(u.protocol) ||
    u.hostname !== dev.host ||
    Number(u.port) !== dev.port ||
    u.pathname !== `/${dev.database}` ||
    decodeURIComponent(u.username) !== dev.appUser
  )
    throw new Stop(
      'not_dev',
      'DATABASE_URL is not the dev app account on the local tunnel',
    );
}

const setLine = (key, value) => `${key}=${value}`;

/** Baseline → M5 text. New keys go right after the last agent API line, under the marker. */
export function buildM5(text, hashes) {
  const env = parseEnv(text);
  const m = managedLines(env);
  const target = {
    AGENT_API_TOKEN_SHA256: hashes.general,
    AGENT_API_SCOPES: M5_SCOPES,
    AGENT_API_WRITES_ENABLED: 'true',
    AGENT_APPROVAL_TOKEN_SHA256: hashes.approval,
    AGENT_APPROVER_SHA256: hashes.approver,
  };
  // existing lines change in place; missing keys are added under the marker
  const add = Object.entries(target).filter(([k]) => m[k] === null);
  const lines = env.lines.map((raw, i) => {
    const e = env.entries.find((x) => x.i === i);
    return e && e.key in target ? setLine(e.key, target[e.key]) : raw;
  });
  const lastManaged = Math.max(
    ...env.entries
      .filter((e) => MANAGED.includes(e.key) && m[e.key] !== null)
      .map((e) => e.i),
  );
  lines.splice(
    lastManaged + 1,
    0,
    MARK,
    ...add.map(([k, val]) => setLine(k, val)),
  );
  return lines.join('\n');
}

/** M5 → baseline text: managed lines back to the saved raw lines, added lines removed. */
export function restoreText(text, savedManaged) {
  const env = parseEnv(text);
  const out = [];
  env.lines.forEach((raw, i) => {
    if (raw === MARK) return;
    const e = env.entries.find((x) => x.i === i);
    if (!e || !MANAGED.includes(e.key)) out.push(raw);
    else if (savedManaged[e.key] !== null) out.push(savedManaged[e.key]);
  });
  return out.join('\n');
}

export const otherSha = (text) => sha256(otherLines(parseEnv(text)).join('\n'));
