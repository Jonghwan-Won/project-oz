import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';

const require = createRequire(import.meta.url);
/** Loads a TS module with `@/` imports resolved to src, and `fakes` overriding specific ids. */
function load(file, fakes = {}, env = {}) {
  const absolute = path.resolve(file);
  const output = ts.transpileModule(readFileSync(absolute, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  const exports = {};
  new Function('require', 'exports', 'process', output)(
    (id) => {
      if (id in fakes) return fakes[id];
      if (id === 'server-only') return {};
      if (id.startsWith('@/'))
        return load('src/' + id.slice(2) + '.ts', fakes, env);
      if (id.startsWith('.'))
        return load(
          path.resolve(path.dirname(absolute), id + '.ts'),
          fakes,
          env,
        );
      return require(id);
    },
    exports,
    { env },
  );
  return exports;
}

// Fake credentials only (never real tokens).
const DEV_TOKEN = 'ozag_dev_' + 'a'.repeat(40);
const PROD_TOKEN = 'ozag_prod_' + 'b'.repeat(40);
const sha = (v) => createHash('sha256').update(v).digest('hex');
const goodEnv = {
  AGENT_API_ENABLED: 'true',
  AGENT_API_ENVIRONMENT: 'dev',
  AGENT_API_TOKEN_SHA256: sha(DEV_TOKEN),
  AGENT_API_SCOPES: 'posts:read',
  AGENT_API_ALLOWED_HOSTS: '127.0.0.1:3000, localhost:3000',
};
const { readAgentConfig } = load('src/server/agent/config.ts');
const { createRateLimiter } = load('src/server/agent/rate-limit.ts');

// ---------------------------------------------------------------- config
test('agent config is off by default and fails closed on any invalid value', () => {
  assert.deepEqual(readAgentConfig({}), { enabled: false, reason: 'disabled' });
  assert.equal(
    readAgentConfig({ ...goodEnv, AGENT_API_ENABLED: '1' }).enabled,
    false,
  );
  const bad = {
    environment: { AGENT_API_ENVIRONMENT: 'staging' },
    token_hash: { AGENT_API_TOKEN_SHA256: DEV_TOKEN }, // raw token instead of hash
    scopes: { AGENT_API_SCOPES: 'posts:read,posts:everything' },
    allowed_hosts: { AGENT_API_ALLOWED_HOSTS: 'ozworld.example:443' },
  };
  for (const [reason, patch] of Object.entries(bad))
    assert.deepEqual(readAgentConfig({ ...goodEnv, ...patch }), {
      enabled: false,
      reason,
    });
  assert.equal(
    readAgentConfig({ ...goodEnv, AGENT_API_ALLOWED_HOSTS: '' }).reason,
    'allowed_hosts',
  );
});
test('approval rights can never be granted to the general agent token', () => {
  for (const scope of ['operations:approve', 'approve', '*', 'posts:*'])
    assert.equal(
      readAgentConfig({ ...goodEnv, AGENT_API_SCOPES: `posts:read,${scope}` })
        .reason,
      'scopes',
    );
});
test('valid config: scopes default to none, hosts normalized', () => {
  const cfg = readAgentConfig({ ...goodEnv, AGENT_API_SCOPES: '' });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.scopes.size, 0);
  assert.deepEqual([...cfg.allowedHosts], ['127.0.0.1:3000', 'localhost:3000']);
});

// ---------------------------------------------------------------- rate limit
test('rate limiter: fixed window, exceeded() does not count, keys are bounded', () => {
  let t = 0;
  const rl = createRateLimiter({
    limit: 2,
    windowMs: 1000,
    maxKeys: 2,
    now: () => t,
  });
  assert.equal(rl.take('a'), true);
  assert.equal(rl.exceeded('a'), false);
  assert.equal(rl.take('a'), true);
  assert.equal(rl.exceeded('a'), true);
  assert.equal(rl.take('a'), false);
  t = 1000;
  assert.equal(rl.exceeded('a'), false);
  assert.equal(rl.take('a'), true);
  rl.take('b');
  assert.equal(
    rl.take('c'),
    false,
    'no room for a new key while windows are live',
  );
  t = 3000;
  assert.equal(rl.take('c'), true, 'expired windows are pruned');
});

// ---------------------------------------------------------------- authentication
function authenticator(env = goodEnv, opts = {}) {
  const logs = [];
  const { createAgentAuthenticator } = load('src/server/agent/auth.ts', {
    '@/server/logging': { logEvent: () => {} },
  });
  const auth = createAgentAuthenticator({
    config: () => readAgentConfig(env),
    log: (level, event, fields) => logs.push({ level, event, ...fields }),
    ...opts,
  });
  return { auth, logs };
}
const req = (headers = {}) =>
  new Request('http://127.0.0.1:3000/api/agent/posts', {
    headers: {
      host: '127.0.0.1:3000',
      authorization: `Bearer ${DEV_TOKEN}`,
      ...headers,
    },
  });

test('auth: disabled, wrong host and proxied requests look like a missing route (404)', async () => {
  const off = authenticator({});
  assert.equal((await off.auth(req(), 'posts:read')).response.status, 404);
  const { auth } = authenticator();
  for (const headers of [
    { host: 'ozworld.example' },
    { host: '127.0.0.1:3001' },
    { 'cf-connecting-ip': '203.0.113.1' },
    { 'cf-ray': 'x' },
    { 'x-forwarded-for': '203.0.113.1' },
    { forwarded: 'for=203.0.113.1' },
    { 'x-real-ip': '203.0.113.1' },
    { 'cdn-loop': 'cloudflare' },
  ]) {
    const r = await auth(req(headers), 'posts:read');
    assert.equal(r.ok, false);
    assert.equal(r.response.status, 404, JSON.stringify(headers));
    assert.deepEqual(await r.response.json(), { error: 'not_found' });
  }
});
test('auth: token format, environment prefix and hash are all required', async () => {
  const { auth } = authenticator();
  for (const authorization of [
    '',
    'Basic abc',
    `Bearer ${DEV_TOKEN.slice(0, 20)}`,
    `Bearer ${PROD_TOKEN}`, // prod token on a dev server
    `Bearer ozag_dev_${'c'.repeat(40)}`, // right shape, wrong hash
  ]) {
    const r = await auth(req({ authorization }), 'posts:read');
    assert.equal(r.response.status, 401, authorization);
    assert.equal(r.response.headers.get('www-authenticate'), 'Bearer');
    assert.equal(r.response.headers.get('cache-control'), 'no-store');
  }
  // A prod server rejects a dev token even if someone copied the dev hash.
  const prod = authenticator({ ...goodEnv, AGENT_API_ENVIRONMENT: 'prod' });
  assert.equal((await prod.auth(req(), 'posts:read')).response.status, 401);
});
test('auth: scopes are deny-by-default', async () => {
  const { auth } = authenticator();
  assert.equal((await auth(req(), 'posts:draft')).response.status, 403);
  const ok = await auth(req(), 'posts:read');
  assert.equal(ok.ok, true);
  assert.equal(ok.principal.environment, 'dev');
});
test('auth: failed attempts are limited (even a correct token waits), successes do not consume that budget', async () => {
  let t = 0;
  const { auth } = authenticator(goodEnv, {
    now: () => t,
    failureLimit: 3,
    callLimit: 100,
  });
  for (let i = 0; i < 5; i++)
    assert.equal((await auth(req(), 'posts:read')).ok, true);
  for (let i = 0; i < 3; i++)
    assert.equal(
      (await auth(req({ authorization: 'Bearer nope' }), 'posts:read')).response
        .status,
      401,
    );
  const blocked = await auth(req(), 'posts:read');
  assert.equal(blocked.response.status, 429);
  assert.ok(blocked.response.headers.get('retry-after'));
  t = 60_000;
  assert.equal((await auth(req(), 'posts:read')).ok, true);
});
test('auth: successful calls are rate limited per window', async () => {
  const { auth } = authenticator(goodEnv, { callLimit: 2, now: () => 0 });
  assert.equal((await auth(req(), 'posts:read')).ok, true);
  assert.equal((await auth(req(), 'posts:read')).ok, true);
  assert.equal((await auth(req(), 'posts:read')).response.status, 429);
});
test('auth logs never contain the token, its hash or the Authorization header', async () => {
  const { auth, logs } = authenticator();
  await auth(req({ authorization: `Bearer ${PROD_TOKEN}` }), 'posts:read');
  await auth(req(), 'posts:draft');
  await auth(req({ host: 'evil.example' }), 'posts:read');
  const text = JSON.stringify(logs);
  for (const secret of [
    DEV_TOKEN,
    PROD_TOKEN,
    sha(DEV_TOKEN),
    'Bearer',
    '203.0.113',
  ])
    assert.ok(!text.includes(secret), secret);
  assert.deepEqual(
    logs.map((l) => l.outcome),
    ['unauthorized', 'forbidden_scope', 'host'],
  );
});
test('request body size is limited by header and by actual bytes', async () => {
  const { readAgentBody } = load('src/server/agent/auth.ts', {
    '@/server/logging': { logEvent: () => {} },
  });
  const big = new Request('http://x/', {
    method: 'POST',
    body: 'x'.repeat(11),
    headers: { 'content-length': '11' },
  });
  assert.equal((await readAgentBody(big, 10)).response.status, 413);
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode('x'.repeat(8)));
      c.enqueue(new TextEncoder().encode('x'.repeat(8)));
      c.close();
    },
  });
  const lying = new Request('http://x/', {
    method: 'POST',
    body: stream,
    duplex: 'half',
  });
  assert.equal((await readAgentBody(lying, 10)).response.status, 413);
  const ok = await readAgentBody(
    new Request('http://x/', { method: 'POST', body: '{"a":1}' }),
    10,
  );
  assert.deepEqual(ok, { ok: true, text: '{"a":1}' });
});

// ---------------------------------------------------------------- posts read API
function postsService(rows = []) {
  const queries = [];
  const api = load('src/server/services/agent-posts.ts', {
    '@/server/db': {
      pool: {
        query: async (sql, params) => {
          queries.push({ sql, params });
          return { rows };
        },
      },
    },
  });
  return { api, queries };
}
test('post query parsing allows only known parameters and bounded values', () => {
  const { api } = postsService();
  const p = (q) => api.parseAgentPostQuery(new URLSearchParams(q));
  assert.deepEqual(p(''), { keyword: '', category: '', status: '', limit: 20 });
  assert.deepEqual(
    p('q=%20hello%20&category=DEV_LOG&status=hidden&limit=100'),
    {
      keyword: 'hello',
      category: 'DEV_LOG',
      status: '비공개',
      limit: 100,
    },
  );
  for (const bad of [
    'limit=0',
    'limit=101',
    'limit=abc',
    'status=draft',
    'category=dev-log',
    'sort=old',
    `q=${'x'.repeat(101)}`,
  ])
    assert.equal(p(bad), null, bad);
});
test('agent post list includes hidden posts, excludes deleted ones and never returns bodies', async () => {
  const row = {
    id: '00000000-0000-4000-8000-000000000001',
    version: 3,
    slug: 's',
    category: 'DEV_LOG',
    isVisible: false,
    createdAt: 'c',
    updatedAt: 'u',
    translations: { ko: { title: '초안', summary: '' } },
  };
  const { api, queries } = postsService([row, { ...row, id: 'x' }]);
  const result = await api.listAgentPosts({
    keyword: '',
    category: '',
    status: '',
    limit: 1,
  });
  assert.equal(result.total, 2);
  assert.equal(result.posts.length, 1);
  assert.equal(result.posts[0].isVisible, false);
  assert.ok(!('slug' in result.posts[0]));
  assert.doesNotMatch(queries[0].sql, /p\."isVisible"=true/);
  assert.match(queries[0].sql, /"deletedAt" IS NULL/);
  assert.doesNotMatch(queries[0].sql, /'body'/);
});
test('agent post detail rejects malformed ids before any DB access', async () => {
  const { api, queries } = postsService();
  assert.equal(await api.getAgentPost('../etc'), null);
  assert.equal(queries.length, 0);
  assert.equal(
    await api.getAgentPost('00000000-0000-4000-8000-000000000001'),
    null,
  );
  assert.match(queries[0].sql, /p\.id=\$1 AND p\."deletedAt" IS NULL/);
});

// ---------------------------------------------------------------- routes
function route(file, { authOk = true, rows = [] } = {}) {
  const calls = { auth: [], db: 0 };
  const mod = load(file, {
    '@/server/logging': {
      withRequestLogging: (_r, h) => h,
      logEvent: () => {},
    },
    '@/server/agent/auth': {
      ...load('src/server/agent/auth.ts', {
        '@/server/logging': { logEvent: () => {} },
      }),
      authenticateAgent: async (_request, scope) => {
        calls.auth.push(scope);
        return authOk
          ? { ok: true, principal: {} }
          : {
              ok: false,
              response: Response.json({ error: 'not_found' }, { status: 404 }),
            };
      },
    },
    '@/server/db': {
      pool: {
        query: async () => {
          calls.db += 1;
          return { rows };
        },
      },
    },
  });
  return { mod, calls };
}
test('routes authenticate with posts:read before touching the DB', async () => {
  const list = route('src/app/api/agent/posts/route.ts', { authOk: false });
  const r = await list.mod.GET(
    new Request('http://127.0.0.1:3000/api/agent/posts'),
  );
  assert.equal(r.status, 404);
  assert.deepEqual(list.calls.auth, ['posts:read']);
  assert.equal(list.calls.db, 0);
  const detail = route('src/app/api/agent/posts/[id]/route.ts', {
    authOk: false,
  });
  const d = await detail.mod.GET(
    new Request('http://127.0.0.1:3000/api/agent/posts/x'),
    {
      params: Promise.resolve({ id: 'x' }),
    },
  );
  assert.equal(d.status, 404);
  assert.equal(detail.calls.db, 0);
});
test('routes: invalid query is 400, success is no-store JSON, write methods are 404', async () => {
  const { mod } = route('src/app/api/agent/posts/route.ts');
  assert.equal(
    (
      await mod.GET(
        new Request('http://127.0.0.1:3000/api/agent/posts?limit=999'),
      )
    ).status,
    400,
  );
  const ok = await mod.GET(
    new Request('http://127.0.0.1:3000/api/agent/posts'),
  );
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await ok.json(), { total: 0, posts: [] });
  for (const m of ['POST', 'PUT', 'PATCH', 'DELETE'])
    assert.equal((await mod[m]()).status, 404);
  const catchAll = load('src/app/api/agent/[...path]/route.ts', {
    '@/server/logging': { logEvent: () => {} },
  });
  assert.equal((await catchAll.GET()).status, 404);
});

// Regression (2026-12-17): Next.js base-server adds x-forwarded-{host,port,proto,for} to EVERY request
// with `??=`, so a plain local call arrived with them and was rejected as "proxied".
const nextAdded = {
  'x-forwarded-host': '127.0.0.1:3000',
  'x-forwarded-port': '3000',
  'x-forwarded-proto': 'http',
  'x-forwarded-for': '::ffff:127.0.0.1',
};
test('auth: headers Next.js adds to a direct loopback request are accepted', async () => {
  const { auth } = authenticator();
  for (const peer of ['127.0.0.1', '::1', '::ffff:127.0.0.1'])
    assert.equal(
      (await auth(req({ ...nextAdded, 'x-forwarded-for': peer }), 'posts:read'))
        .ok,
      true,
      peer,
    );
  // a Next-added port that differs from the Host port (container 3000 behind tunnel 13000) is fine
  assert.equal(
    (
      await auth(
        req({ ...nextAdded, 'x-forwarded-port': '13000' }),
        'posts:read',
      )
    ).ok,
    true,
  );
});
test('auth: forwarded values that Next would not have produced are still rejected (404)', async () => {
  const { auth } = authenticator();
  for (const patch of [
    { 'x-forwarded-for': '203.0.113.9' },
    { 'x-forwarded-for': '203.0.113.9, 127.0.0.1' },
    { 'x-forwarded-for': '127.0.0.1, 127.0.0.1' },
    { 'x-forwarded-host': 'ozworld.example' },
    { 'x-forwarded-proto': 'https' },
    { 'x-forwarded-port': '443x' },
    { 'x-forwarded-server': 'proxy' },
    { 'cf-connecting-ip': '203.0.113.9' },
    { forwarded: 'for=127.0.0.1' },
    { 'x-real-ip': '127.0.0.1' },
  ]) {
    const r = await auth(req({ ...nextAdded, ...patch }), 'posts:read');
    assert.equal(r.ok, false, JSON.stringify(patch));
    assert.equal(r.response.status, 404, JSON.stringify(patch));
  }
});
