// Shared helpers for the M5 dev smoke scripts (setup, restore, dbcheck, smoke).
// Nothing here prints secrets: every message goes through safe(), and token values
// only ever live in memory or in the private tokens file outside the repository.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PROJECT = path.resolve(
  new URL('../../..', import.meta.url).pathname,
);
/** Private state outside the repository: tokens, env backup, run records, snapshots. */
export const STATE_DIR = path.join(os.homedir(), 'workspace/.agentop/m5');
export const ENV_FILE = path.join(PROJECT, '.env.local');
/** The dev server only. The scripts refuse any other base URL. */
export const BASE_URL = 'http://127.0.0.1:3000';
export const ACTOR_LOCK_KEY = 'agent-operation:agent:dev';

export const sha256 = (text) =>
  createHash('sha256').update(text, 'utf8').digest('hex');

/** A planned stop: printed as `STOP <code>: <message>`, never with secret values. */
export class Stop extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Redacts anything that could be a secret before it is printed or logged. */
export const safe = (value) =>
  String(value)
    .replace(/oza[gp]_[a-z]+_[A-Za-z0-9_-]+/g, '[token]')
    .replace(/postgres(ql)?:\/\/\S+/gi, '[db-url]')
    .replace(/password\s*[=:]\s*\S+/gi, 'password=[redacted]')
    .replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, '[nonce]')
    .replace(/\b[0-9a-f]{64}\b/g, (h) => `${h.slice(0, 8)}…`);

const ownerOk = (st) =>
  typeof process.getuid !== 'function' || st.uid === process.getuid();

/** Private directory: created with mode 700 when missing; refused if symlink, wrong owner or mode. */
export function privateDir(dir) {
  let st;
  try {
    st = fs.lstatSync(dir);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    st = fs.lstatSync(dir);
  }
  if (st.isSymbolicLink() || !st.isDirectory())
    throw new Stop('state_dir', `${dir} is not a plain directory`);
  if ((st.mode & 0o777) !== 0o700)
    throw new Stop('state_dir', `${dir} must have mode 700`);
  if (!ownerOk(st))
    throw new Stop('state_dir', `${dir} is not owned by the current user`);
  return dir;
}

/** Reads a private file (regular, not a symlink, mode 600, owned by the current user). */
export function readPrivate(file, code = 'private_file') {
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (error) {
    if (error.code === 'ENOENT')
      throw new Stop(`${code}_missing`, `${file} is missing`);
    throw error;
  }
  if (st.isSymbolicLink() || !st.isFile())
    throw new Stop(code, `${file} is not a regular file`);
  if ((st.mode & 0o777) !== 0o600)
    throw new Stop(code, `${file} must have mode 600`);
  if (!ownerOk(st))
    throw new Stop(code, `${file} is not owned by the current user`);
  return fs.readFileSync(file, 'utf8');
}

/** Creates a new private file; never overwrites an existing one. */
export function writeNew(file, text) {
  fs.writeFileSync(file, text, { mode: 0o600, flag: 'wx' });
  fs.chmodSync(file, 0o600);
}

/** Replaces a file atomically (same directory temp file, then rename) with the given mode. */
export function writeAtomic(file, text, mode = 0o600, { beforeRename } = {}) {
  const tmp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.m5-${randomBytes(6).toString('hex')}`,
  );
  try {
    fs.writeFileSync(tmp, text, { mode, flag: 'wx' });
    fs.chmodSync(tmp, mode);
    const fd = fs.openSync(tmp, 'r');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    beforeRename?.();
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// ------------------------------------------------------------ one-time M5 tokens
export const TOKENS_FILE = 'tokens.env';
const TOKEN = {
  general: /^ozag_dev_[A-Za-z0-9_-]{64}$/,
  approval: /^ozap_dev_[A-Za-z0-9_-]{64}$/,
  approverId: /^9[0-9]{11}$/,
};

/** New dev-only tokens and a fake approver ID (not a real Telegram user). */
export function newTokens(random = randomBytes) {
  const token = (prefix) => prefix + random(48).toString('base64url');
  const digits = [...random(11)].map((b) => String(b % 10)).join('');
  return {
    general: token('ozag_dev_'),
    approval: token('ozap_dev_'),
    approverId: `9${digits}`,
  };
}

export function tokensText(t) {
  return (
    '# M5 one-time dev tokens. Private (600). Deleted by restore.mjs. Never copy or print.\n' +
    `GENERAL_TOKEN=${t.general}\nAPPROVAL_TOKEN=${t.approval}\nAPPROVER_ID=${t.approverId}\n`
  );
}

export function readTokens(stateDir) {
  const text = readPrivate(path.join(stateDir, TOKENS_FILE), 'tokens');
  const get = (key) => new RegExp(`^${key}=(.*)$`, 'm').exec(text)?.[1] ?? '';
  const t = {
    general: get('GENERAL_TOKEN'),
    approval: get('APPROVAL_TOKEN'),
    approverId: get('APPROVER_ID'),
  };
  for (const [k, re] of Object.entries(TOKEN))
    if (!re.test(t[k]))
      throw new Stop('tokens', `tokens file has an invalid ${k}`);
  return t;
}

export const tokenHashes = (t) => ({
  general: sha256(t.general),
  approval: sha256(t.approval),
  approver: sha256(t.approverId),
});

/** The dev server base URL must be loopback http. */
export function assertLoopback(base) {
  const u = new URL(base);
  if (
    u.protocol !== 'http:' ||
    u.hostname !== '127.0.0.1' ||
    u.pathname !== '/'
  )
    throw new Stop(
      'base_url',
      'only the local dev server (http://127.0.0.1:<port>) is allowed',
    );
  return base.replace(/\/$/, '');
}

// ------------------------------------------------------------ fake text (no real posts)
function rng(seed) {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** Random Hangul syllables from a fixed seed, with light **bold** and `code`. */
export function fakeKorean(chars, seed = 1) {
  const r = rng(seed);
  const words = Array.from({ length: 800 }, () =>
    Array.from({ length: 1 + Math.floor(r() * 4) }, () =>
      String.fromCharCode(0xac00 + Math.floor(r() * 11172)),
    ).join(''),
  );
  let out = '';
  let para = 0;
  while (out.length < chars) {
    let w = words[Math.floor(r() * 800)];
    if (r() < 0.01) w = `**${w}**`;
    else if (r() < 0.01) w = '`' + w + '`';
    out += `${w} `;
    if ((para += w.length + 1) > 280) {
      out = `${out.trimEnd()}\n\n`;
      para = 0;
    }
  }
  return out.slice(0, chars).replace(/(\*\*|`)[^*`\n]*$/, '');
}
/** A fake dev log with headings, lists and fenced code blocks. */
export function fakeDevlog(chars) {
  let out = '## 개발 일지\n\n';
  for (let i = 1; out.length < chars; i++)
    out +=
      `### 단계 ${i}\n\n${fakeKorean(500, i)}\n\n- 확인 항목\n- 결과 항목\n\n` +
      '```ts\n' +
      Array.from(
        { length: 10 },
        (_, k) => `const v${k} = await step${i}(${k});`,
      ).join('\n') +
      '\n```\n\n';
  return out.slice(0, chars).replace(/```ts\n[^`]*$/, '');
}

/**
 * Polls the dev server without a token until every check returns its expected status
 * (next dev reloads .env.local by itself). Returns the last statuses; never sends a token.
 */
export async function probeUntil(
  checks,
  {
    base = BASE_URL,
    fetchImpl = fetch,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    tries = 20,
  } = {},
) {
  let last = [];
  for (let i = 0; i < tries; i++) {
    last = [];
    for (const c of checks) {
      try {
        const res = await fetchImpl(base + c.path, {
          method: c.method,
          redirect: 'manual',
          signal: AbortSignal.timeout(5000),
        });
        last.push(res.status);
      } catch {
        last.push(0);
      }
    }
    if (last.every((s, k) => s === checks[k].expect)) return { ok: true, last };
    if (i < tries - 1) await sleep(1000);
  }
  return { ok: false, last };
}
