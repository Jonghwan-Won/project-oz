import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { load, memoryStore } from './agent-operation-helpers.mjs';

// Fake credentials and IDs only (never real tokens).
const sha = (v) => createHash('sha256').update(v).digest('hex');
const AGENT = 'ozag_dev_' + 'a'.repeat(40);
const APPROVAL = 'ozap_dev_' + 'c'.repeat(40);
const APPROVER = '1234567';
const env = {
  AGENT_API_ENABLED: 'true',
  AGENT_API_ENVIRONMENT: 'dev',
  AGENT_API_TOKEN_SHA256: sha(AGENT),
  AGENT_API_SCOPES: 'posts:read,posts:draft,posts:write',
  AGENT_API_ALLOWED_HOSTS: '127.0.0.1:3000',
  AGENT_API_WRITES_ENABLED: 'true',
  AGENT_APPROVAL_TOKEN_SHA256: sha(APPROVAL),
  AGENT_APPROVER_SHA256: sha(APPROVER),
};
const quiet = {
  '@/server/logging': { logEvent: () => {}, withRequestLogging: (_r, h) => h },
};
const { readAgentConfig } = load('src/server/agent/config.ts');

test('config: writes and approval are off by default; approval needs both hashes', () => {
  const readOnly = Object.fromEntries(
    Object.entries(env).filter(
      ([k]) =>
        !/^AGENT_(API_WRITES_ENABLED|APPROVAL_TOKEN_SHA256|APPROVER_SHA256)$/.test(
          k,
        ),
    ),
  );
  const base = readAgentConfig(readOnly);
  assert.equal(base.enabled, true);
  assert.equal(base.writes, false);
  assert.equal(base.approval, null);
  assert.equal(
    readAgentConfig({ ...env, AGENT_API_WRITES_ENABLED: '1' }).writes,
    false,
  );
  assert.equal(
    readAgentConfig({ ...env, AGENT_API_WRITES_ENABLED: '1' }).approval,
    null,
  );
  assert.equal(
    readAgentConfig({ ...env, AGENT_APPROVER_SHA256: APPROVER }).approval,
    null,
    'raw ID instead of hash',
  );
  assert.equal(
    readAgentConfig({ ...env, AGENT_APPROVAL_TOKEN_SHA256: APPROVAL }).approval,
    null,
    'raw token instead of hash',
  );
  assert.deepEqual(readAgentConfig(env).approval, {
    tokenSha256: sha(APPROVAL),
    approverSha256: sha(APPROVER),
  });
  // one token for both roles shuts the whole API down
  assert.deepEqual(
    readAgentConfig({ ...env, AGENT_APPROVAL_TOKEN_SHA256: sha(AGENT) }),
    {
      enabled: false,
      reason: 'approval_token_reuse',
    },
  );
});

function auth(cfgEnv = env) {
  const mod = load('src/server/agent/auth.ts', quiet, cfgEnv);
  const config = () => readAgentConfig(cfgEnv);
  return {
    agent: mod.createAgentAuthenticator({ config, log: () => {} }),
    approver: mod.createApproverAuthenticator({ config, log: () => {} }),
  };
}
const req = (token, headers = {}) =>
  new Request('http://127.0.0.1:3000/api/agent/x', {
    method: 'POST',
    headers: {
      host: '127.0.0.1:3000',
      authorization: `Bearer ${token}`,
      ...headers,
    },
  });

test('tokens cannot be used for each other (general vs approval)', async () => {
  const { agent, approver } = auth();
  assert.equal(
    (await agent(req(AGENT), 'posts:draft', { writes: true })).ok,
    true,
  );
  assert.equal(
    (await agent(req(APPROVAL), 'posts:draft', { writes: true })).response
      .status,
    401,
  );
  assert.equal((await agent(req(APPROVAL), 'posts:read')).response.status, 401);
  assert.equal((await approver(req(APPROVAL))).ok, true);
  assert.equal((await approver(req(AGENT))).response.status, 401);
  const prod = 'ozap_prod_' + 'c'.repeat(40);
  assert.equal(
    (await approver(req(prod))).response.status,
    401,
    'environment prefix must match',
  );
});

test('write and approval routes are hidden (404) while switched off; approval keeps host/proxy checks', async () => {
  const off = auth({ ...env, AGENT_API_WRITES_ENABLED: 'false' });
  assert.equal(
    (await off.agent(req(AGENT), 'posts:draft', { writes: true })).response
      .status,
    404,
  );
  assert.equal(
    (await off.agent(req(AGENT), 'posts:read')).ok,
    true,
    'existing read API unaffected',
  );
  assert.equal((await off.approver(req(APPROVAL))).response.status, 404);
  const noApprover = auth({ ...env, AGENT_APPROVER_SHA256: '' });
  assert.equal((await noApprover.approver(req(APPROVAL))).response.status, 404);
  const { approver } = auth();
  assert.equal(
    (await approver(req(APPROVAL, { host: 'ozworld.example' }))).response
      .status,
    404,
  );
  assert.equal(
    (await approver(req(APPROVAL, { 'cf-ray': 'x' }))).response.status,
    404,
  );
});

test('approval auth limits failed attempts separately', async () => {
  const mod = load('src/server/agent/auth.ts', quiet, env);
  const approver = mod.createApproverAuthenticator({
    config: () => readAgentConfig(env),
    log: () => {},
    failureLimit: 2,
  });
  for (let i = 0; i < 2; i++)
    assert.equal((await approver(req(AGENT))).response.status, 401);
  assert.equal((await approver(req(APPROVAL))).response.status, 429);
});

// ---------------------------------------------------------------- routes, end to end over the memory store
function app(cfgEnv = env) {
  const svc = load('src/server/services/agent-operations.ts');
  const store = memoryStore(svc);
  const cfg = readAgentConfig(cfgEnv);
  const operationService = svc.createOperationService({
    store,
    approval: () =>
      cfg.enabled && cfg.writes && cfg.approval
        ? { approverSha256: cfg.approval.approverSha256 }
        : null,
  });
  const authMod = load('src/server/agent/auth.ts', quiet, cfgEnv);
  const fakes = {
    ...quiet,
    '@/server/agent/auth': authMod,
    '@/server/agent/operations-runtime': { operationService },
  };
  return {
    store,
    ops: load('src/app/api/agent/operations/route.ts', fakes, cfgEnv),
    op: load('src/app/api/agent/operations/[id]/route.ts', fakes, cfgEnv),
    approvals: load('src/app/api/agent/approvals/[id]/route.ts', fakes, cfgEnv),
    reissue: load(
      'src/app/api/agent/approvals/[id]/reissue/route.ts',
      fakes,
      cfgEnv,
    ),
  };
}
const call = (
  token,
  body,
  {
    method = 'POST',
    path = '/api/agent/operations',
    type = 'application/json',
  } = {},
) =>
  new Request(`http://127.0.0.1:3000${path}`, {
    method,
    headers: {
      host: '127.0.0.1:3000',
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': type } : {}),
    },
    ...(body !== undefined
      ? { body: typeof body === 'string' ? body : JSON.stringify(body) }
      : {}),
  });
const params = (id) => ({ params: Promise.resolve({ id }) });

test('end to end: request with the agent token, approve only with the approval token', async () => {
  const { store, ops, op, approvals } = app();
  const post = store.addPost({ isVisible: true });
  const res = await ops.POST(
    call(AGENT, {
      source: 'telegram',
      requestId: 'tg-e2e-0001',
      kind: 'post.delete',
      targets: [{ postId: post.id, baseVersion: 1 }],
    }),
  );
  assert.equal(res.status, 202);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const { operation, approval } = await res.json();
  const decision = {
    decision: 'approve',
    nonce: approval.nonce,
    contentHash: approval.contentHash,
    approverId: APPROVER,
  };
  const path = `/api/agent/approvals/${operation.id}`;
  // the general agent token can never approve
  const self = await approvals.POST(
    call(AGENT, decision, { path }),
    params(operation.id),
  );
  assert.equal(self.status, 401);
  assert.equal(store.posts.get(post.id).deleted, false);
  // the approval token cannot register work either
  const reverse = await ops.POST(
    call(APPROVAL, {
      source: 'cli',
      requestId: 'cli-e2e-0002',
      kind: 'post.unpublish',
      targets: [{ postId: post.id, baseVersion: 1 }],
    }),
  );
  assert.equal(reverse.status, 401);
  const ok = await approvals.POST(
    call(APPROVAL, decision, { path }),
    params(operation.id),
  );
  assert.equal(ok.status, 200);
  const result = await ok.json();
  assert.equal(result.approval.status, 'APPROVED');
  assert.equal(result.execution.status, 'SUCCEEDED');
  assert.equal(store.posts.get(post.id).deleted, true);
  const got = await op.GET(
    call(AGENT, undefined, {
      method: 'GET',
      path: `/api/agent/operations/${operation.id}`,
    }),
    params(operation.id),
  );
  assert.equal((await got.json()).operation.status, 'SUCCEEDED');
  const history = await ops.GET(
    call(AGENT, undefined, {
      method: 'GET',
      path: `/api/agent/operations?resourceId=${post.id}`,
    }),
  );
  assert.equal((await history.json()).operations.length, 1);
});

test('routes: content type, JSON, size and scope are enforced before any write', async () => {
  const { store, ops } = app();
  assert.equal(
    (await ops.POST(call(AGENT, 'x', { type: 'text/plain' }))).status,
    415,
  );
  assert.equal((await ops.POST(call(AGENT, '{bad'))).status, 400);
  assert.equal(
    (
      await ops.POST(
        call(AGENT, JSON.stringify({ pad: 'x'.repeat(300 * 1024) })),
      )
    ).status,
    413,
  );
  const readOnly = app({ ...env, AGENT_API_SCOPES: 'posts:read' });
  const r = await readOnly.ops.POST(
    call(AGENT, {
      source: 'cli',
      requestId: 'cli-scope-01',
      kind: 'post.save',
      category: 'DEV_LOG',
      translations: { ko: { title: 't' } },
    }),
  );
  assert.equal(r.status, 403);
  const draftOnly = app({ ...env, AGENT_API_SCOPES: 'posts:read,posts:draft' });
  const pub = draftOnly.store.addPost();
  const p = await draftOnly.ops.POST(
    call(AGENT, {
      source: 'cli',
      requestId: 'cli-scope-02',
      kind: 'post.save',
      postId: pub.id,
      baseVersion: 1,
      isVisible: true,
    }),
  );
  assert.equal(p.status, 403);
  assert.equal((await p.json()).error, 'forbidden_scope');
  assert.equal(
    store.ops.size + draftOnly.store.ops.size + readOnly.store.ops.size,
    0,
  );
  for (const m of ['PUT', 'PATCH', 'DELETE'])
    assert.equal((await ops[m]()).status, 404);
});

test('routes are 404 while writes are off, and the existing read routes keep working', async () => {
  const off = app({ ...env, AGENT_API_WRITES_ENABLED: 'false' });
  const post = off.store.addPost();
  assert.equal(
    (
      await off.ops.POST(
        call(AGENT, {
          source: 'cli',
          requestId: 'cli-off-0001',
          kind: 'post.save',
          category: 'DEV_LOG',
          translations: { ko: { title: 't' } },
        }),
      )
    ).status,
    404,
  );
  assert.equal(
    (await off.ops.GET(call(AGENT, undefined, { method: 'GET' }))).status,
    404,
  );
  assert.equal(
    (
      await off.approvals.POST(
        call(APPROVAL, {}, { path: `/api/agent/approvals/${post.id}` }),
        params(post.id),
      )
    ).status,
    404,
  );
  assert.equal(off.store.ops.size, 0);
  const authMod = load('src/server/agent/auth.ts', quiet, {
    ...env,
    AGENT_API_WRITES_ENABLED: 'false',
  });
  const list = load(
    'src/app/api/agent/posts/route.ts',
    {
      ...quiet,
      '@/server/agent/auth': authMod,
      '@/server/db': { pool: { query: async () => ({ rows: [] }) } },
    },
    env,
  );
  assert.equal(
    (
      await list.GET(
        call(AGENT, undefined, { method: 'GET', path: '/api/agent/posts' }),
      )
    ).status,
    200,
  );
});

test('route: the counting key comes from the authenticated token, so switching the body source does not help', async () => {
  const { store, ops } = app();
  const statuses = [];
  for (const [i, source] of ['telegram', 'cli', 'telegram', 'cli'].entries()) {
    const res = await ops.POST(
      call(AGENT, {
        source,
        requestId: `route-limit-${i}0000`,
        kind: 'post.save',
        category: 'DEV_LOG',
        translations: { ko: { title: `글 ${i}`, markdown: '본문' } },
      }),
    );
    const body = await res.json();
    statuses.push(`${res.status}:${body.operation.approvalReason}`);
  }
  assert.deepEqual(statuses, [
    '201:null',
    '201:null',
    '201:null',
    '202:window_limit',
  ]);
  assert.ok(
    [...store.ops.values()].every((o) => o.payload.meta.actor === 'agent:dev'),
  );
});

test('reissue route: approval token only, hidden while switched off, other methods 404', async () => {
  const { store, ops, reissue, approvals } = app();
  const post = store.addPost({ isVisible: true });
  const res = await ops.POST(
    call(AGENT, {
      source: 'telegram',
      requestId: 'tg-reissue-0001',
      kind: 'post.delete',
      targets: [{ postId: post.id, baseVersion: 1 }],
    }),
  );
  const { operation, approval } = await res.json();
  const path = `/api/agent/approvals/${operation.id}/reissue`;
  const withNonce = { approverId: APPROVER, nonce: approval.nonce };
  const byAgent = await reissue.POST(
    call(AGENT, withNonce, { path }),
    params(operation.id),
  );
  assert.equal(byAgent.status, 401, 'the general token cannot reissue');
  const noNonce = await reissue.POST(
    call(APPROVAL, { approverId: APPROVER }, { path }),
    params(operation.id),
  );
  assert.equal(noNonce.status, 400, 'the approval token alone is not enough');
  const wrong = await reissue.POST(
    call(APPROVAL, { approverId: APPROVER, nonce: 'z'.repeat(43) }, { path }),
    params(operation.id),
  );
  assert.equal(wrong.status, 403);
  const ok = await reissue.POST(
    call(APPROVAL, withNonce, { path }),
    params(operation.id),
  );
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  const fresh = (await ok.json()).approval;
  assert.equal(fresh.contentHash, approval.contentHash);
  assert.equal(fresh.expiresAt, approval.expiresAt);
  const old = await approvals.POST(
    call(
      APPROVAL,
      {
        decision: 'approve',
        nonce: approval.nonce,
        contentHash: approval.contentHash,
        approverId: APPROVER,
      },
      { path: `/api/agent/approvals/${operation.id}` },
    ),
    params(operation.id),
  );
  assert.equal(old.status, 403);
  assert.equal(store.posts.get(post.id).deleted, false);
  for (const m of ['GET', 'PUT', 'PATCH', 'DELETE'])
    assert.equal((await reissue[m]()).status, 404, m);
  const off = app({ ...env, AGENT_API_WRITES_ENABLED: 'false' });
  const hidden = await off.reissue.POST(
    call(APPROVAL, withNonce, { path }),
    params(operation.id),
  );
  assert.equal(hidden.status, 404);
});

test('cancel route (M6.2): nonce not needed but the approval token is; the general token never cancels', async () => {
  const { store, ops, approvals } = app();
  const post = store.addPost({ isVisible: true });
  const res = await ops.POST(
    call(AGENT, {
      source: 'telegram',
      requestId: 'tg-cancel-0001',
      kind: 'post.delete',
      targets: [{ postId: post.id, baseVersion: 1 }],
    }),
  );
  const { operation } = await res.json();
  const path = `/api/agent/approvals/${operation.id}`;
  const body = { decision: 'cancel', approverId: APPROVER };
  const byAgent = await approvals.POST(
    call(AGENT, body, { path }),
    params(operation.id),
  );
  assert.equal(byAgent.status, 401, 'the general token cannot cancel');
  const wrongApprover = await approvals.POST(
    call(APPROVAL, { ...body, approverId: '7654321' }, { path }),
    params(operation.id),
  );
  assert.equal(wrongApprover.status, 403);
  assert.equal(store.ops.get(operation.id).status, 'PENDING_APPROVAL');
  const ok = await approvals.POST(
    call(APPROVAL, body, { path }),
    params(operation.id),
  );
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).approval.status, 'CANCELLED');
  assert.equal(store.posts.get(post.id).deleted, false);
  // approving needs the nonce, whatever the decision field says
  const noNonce = await approvals.POST(
    call(APPROVAL, { decision: 'approve', approverId: APPROVER }, { path }),
    params(operation.id),
  );
  assert.equal(noNonce.status, 400);
});

test('history route (M6.2): status filter, same read token, no secrets in any response', async () => {
  const { store, ops } = app();
  const post = store.addPost({ isVisible: true });
  const res = await ops.POST(
    call(AGENT, {
      source: 'telegram',
      requestId: 'tg-filter-0001',
      kind: 'post.delete',
      targets: [{ postId: post.id, baseVersion: 1 }],
    }),
  );
  const { approval } = await res.json();
  const list = async (query, token = AGENT) =>
    ops.GET(
      call(token, undefined, {
        method: 'GET',
        path: `/api/agent/operations${query}`,
      }),
    );
  const all = await list('');
  assert.equal(all.status, 200);
  const pending = await list('?status=PENDING_APPROVAL');
  const rows = (await pending.json()).operations;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'PENDING_APPROVAL');
  assert.equal(
    (await (await list('?status=SUCCEEDED')).json()).operations.length,
    0,
  );
  assert.equal((await list('?status=bogus')).status, 400);
  assert.equal((await list('?status=PENDING_APPROVAL', APPROVAL)).status, 401);
  const text = JSON.stringify([
    await (await list('')).json(),
    await (await list('?status=PENDING_APPROVAL')).json(),
  ]);
  assert.equal(text.includes(approval.nonce), false);
  assert.equal(text.includes(approval.contentHash), false);
});

test('reissue route (M6.2): the general token and a missing nonce change nothing; only the current nonce works', async () => {
  const { store, ops, reissue } = app();
  const post = store.addPost({ isVisible: true });
  const res = await ops.POST(
    call(AGENT, {
      source: 'telegram',
      requestId: 'tg-reissue-0002',
      kind: 'post.delete',
      targets: [{ postId: post.id, baseVersion: 1 }],
    }),
  );
  const { operation, approval } = await res.json();
  const path = `/api/agent/approvals/${operation.id}/reissue`;
  const hashBefore = store.ops.get(operation.id).approvalNonceHash;
  const send = (token, body) =>
    reissue.POST(call(token, body, { path }), params(operation.id));
  assert.equal(
    (await send(AGENT, { approverId: APPROVER, nonce: approval.nonce })).status,
    401,
  );
  assert.equal((await send(APPROVAL, { approverId: APPROVER })).status, 400);
  assert.equal(
    (await send(APPROVAL, { approverId: APPROVER, nonce: 'z'.repeat(43) }))
      .status,
    403,
  );
  assert.equal(store.ops.get(operation.id).approvalNonceHash, hashBefore);
  assert.equal(
    (await send(APPROVAL, { approverId: APPROVER, nonce: approval.nonce }))
      .status,
    200,
  );
  assert.notEqual(store.ops.get(operation.id).approvalNonceHash, hashBefore);
});
