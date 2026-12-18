import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { load, memoryStore } from './agent-operation-helpers.mjs';

// Approval escalation (M4.5) over the in-memory store. Fake IDs and settings only.
// What only real PostgreSQL can show (advisory lock blocking, lock_timeout, now() windows) is checked in M5.
const APPROVER = '1234567';
const sha = (v) => createHash('sha256').update(v).digest('hex');
const svc = load('src/server/services/agent-operations.ts');
const ops = load('src/server/agent/post-operations.ts');
const DRAFT = new Set(['posts:read', 'posts:draft']);
const WRITE = new Set(['posts:read', 'posts:draft', 'posts:write']);
const MIN = 60_000;
const { APPROVAL_LIMITS } = ops;

function setup() {
  let clock = Date.parse('2026-12-18T09:00:00Z');
  const store = memoryStore(svc, { now: () => clock });
  let n = 0;
  const make = () =>
    svc.createOperationService({
      store,
      approval: () => ({ approverSha256: sha(APPROVER) }),
      nonce: () => `nonce${String(++n).padStart(38, '0')}`,
    });
  let service = make();
  let rid = 0;
  const submit = (
    body,
    { scopes = WRITE, actor = 'agent:dev', requestId } = {},
  ) =>
    service.submit(
      {
        source: 'telegram',
        requestId: requestId ?? `req-${String(++rid).padStart(4, '0')}`,
        ...body,
      },
      scopes,
      actor,
    );
  const create = (over = {}) =>
    submit({
      kind: 'post.save',
      category: 'DEV_LOG',
      // 호출마다 다른 내용: 같은 내용의 반복 작성은 중복 승인(duplicate_create)으로 올라간다.
      translations: { ko: { title: `새 글 ${++rid}`, markdown: '본문' } },
      ...over,
    });
  const edit = (post, over = {}) =>
    submit({
      kind: 'post.save',
      postId: post.id,
      baseVersion: post.version,
      translations: { ko: { markdown: `수정 ${++rid}` } },
      ...over,
    });
  return {
    store,
    submit,
    create,
    edit,
    get service() {
      return service;
    },
    restart: () => (service = make()),
    tick: (ms) => (clock += ms),
  };
}
const outcome = (res) =>
  res.status === 201
    ? 'run'
    : res.status === 202
      ? `approve:${res.body.operation.approvalReason}`
      : `${res.status}:${res.body.error}`;

test('limits live in one place', () => {
  assert.deepEqual(
    { ...APPROVAL_LIMITS },
    {
      windowMs: 10 * MIN,
      maxTargetsInWindow: 3,
      maxTargetsPerGroup: 1,
      groupLookbackMs: 60 * MIN,
      reissueIntervalMs: 30_000,
      duplicateLookbackMs: 24 * 60 * MIN,
      duplicateMaxTracked: 20,
    },
  );
  assert.ok(Object.isFrozen(APPROVAL_LIMITS));
});

test('the same private post edited again and again never counts as more than one target', async () => {
  const { store, edit } = setup();
  const post = store.addPost();
  for (let i = 0; i < 6; i++) {
    const res = await edit(store.posts.get(post.id), { groupId: 'run-a' });
    assert.equal(outcome(res), 'run', `edit ${i + 1}`);
  }
  assert.equal(store.posts.get(post.id).version, 7);
});

test('same group: the second different target needs approval; going back to the first does not', async () => {
  const { store, edit } = setup();
  const a = store.addPost();
  const b = store.addPost();
  assert.equal(outcome(await edit(a, { groupId: 'run-a' })), 'run');
  const second = await edit(b, { groupId: 'run-a' });
  assert.equal(outcome(second), 'approve:group_multi_target');
  assert.equal(
    store.posts.get(b.id).version,
    1,
    'nothing written before approval',
  );
  assert.equal(
    outcome(await edit(store.posts.get(a.id), { groupId: 'run-a' })),
    'run',
  );
  // another group is a separate request
  assert.equal(outcome(await edit(b, { groupId: 'run-b' })), 'run');
});

test('new posts are separate targets each time (group and window)', async () => {
  const { create, tick } = setup();
  assert.equal(outcome(await create({ groupId: 'run-a' })), 'run');
  assert.equal(
    outcome(await create({ groupId: 'run-a' })),
    'approve:group_multi_target',
  );
  tick(11 * MIN);
  const seen = [];
  for (let i = 0; i < 4; i++) seen.push(outcome(await create()));
  assert.deepEqual(seen, ['run', 'run', 'run', 'approve:window_limit']);
});

test('10-minute window: counted while younger than 10 minutes, released exactly at 10 minutes', async () => {
  const { create, tick } = setup();
  for (let i = 0; i < 3; i++) assert.equal(outcome(await create()), 'run');
  tick(10 * MIN - 1);
  assert.equal(outcome(await create()), 'approve:window_limit');
  tick(1);
  assert.equal(outcome(await create()), 'run');
});

test('hide and restore singles count too', async () => {
  const { store, submit, tick } = setup();
  const pub = [
    store.addPost({ isVisible: true }),
    store.addPost({ isVisible: true }),
  ];
  const hide = (p, groupId) =>
    submit({
      kind: 'post.unpublish',
      groupId,
      targets: [{ postId: p.id, baseVersion: 1 }],
    });
  assert.equal(outcome(await hide(pub[0], 'run-h')), 'run');
  assert.equal(
    outcome(await hide(pub[1], 'run-h')),
    'approve:group_multi_target',
  );
  tick(11 * MIN);
  const gone = Array.from({ length: 4 }, () =>
    store.addPost({ deleted: true }),
  );
  const seen = [];
  for (const p of gone)
    seen.push(
      outcome(
        await submit({
          kind: 'post.restore',
          targets: [{ postId: p.id, baseVersion: 1 }],
        }),
      ),
    );
  assert.deepEqual(seen, ['run', 'run', 'run', 'approve:window_limit']);
});

test('resending the same request (same requestId) is not counted twice', async () => {
  const { create, submit } = setup();
  const body = {
    kind: 'post.save',
    category: 'DEV_LOG',
    translations: { ko: { title: '한 번만', markdown: '본문' } },
  };
  assert.equal(
    outcome(await submit(body, { requestId: 'req-same-0001' })),
    'run',
  );
  for (let i = 0; i < 3; i++) {
    const again = await submit(body, { requestId: 'req-same-0001' });
    assert.equal(again.body.replayed, true);
  }
  assert.equal(outcome(await create()), 'run');
  assert.equal(outcome(await create()), 'run');
  assert.equal(outcome(await create()), 'approve:window_limit');
});

test('what counts: only work done without approval and committed (not failed, pending, approved, cancelled)', async () => {
  const { store, create, submit, service } = setup();
  // failed (unknown category → rolled back, FAILED record)
  const failed = await create({ category: 'UNKNOWN' });
  assert.equal(failed.status, 400);
  // pending, then cancelled
  const p1 = await create({ isVisible: true });
  await service.decide(p1.body.operation.id, {
    decision: 'cancel',
    nonce: p1.body.approval.nonce,
    contentHash: p1.body.approval.contentHash,
    approverId: APPROVER,
  });
  // approved and executed
  const pub = store.addPost({ isVisible: true });
  const p2 = await submit({
    kind: 'post.save',
    postId: pub.id,
    baseVersion: 1,
    translations: { ko: { markdown: '공개 수정' } },
  });
  const done = await service.decide(p2.body.operation.id, {
    decision: 'approve',
    nonce: p2.body.approval.nonce,
    contentHash: p2.body.approval.contentHash,
    approverId: APPROVER,
  });
  assert.equal(done.body.execution.status, 'SUCCEEDED');
  // still pending
  assert.equal(outcome(await create({ isVisible: true })), 'approve:policy');
  // none of the above used the budget
  const seen = [];
  for (let i = 0; i < 4; i++) seen.push(outcome(await create()));
  assert.deepEqual(seen, ['run', 'run', 'run', 'approve:window_limit']);
});

test('existing approval rules come first; clients may ask for approval but never waive it', async () => {
  const { store, submit, create } = setup();
  const pub = store.addPost({ isVisible: true });
  const res = await submit({
    kind: 'post.save',
    postId: pub.id,
    baseVersion: 1,
    translations: { ko: { markdown: 'x' } },
  });
  assert.equal(outcome(res), 'approve:policy');
  const a = store.addPost({ isVisible: true });
  const b = store.addPost({ isVisible: true });
  assert.equal(
    outcome(
      await submit({
        kind: 'post.unpublish',
        targets: [
          { postId: a.id, baseVersion: 1 },
          { postId: b.id, baseVersion: 1 },
        ],
      }),
    ),
    'approve:policy',
  );
  const del = store.addPost();
  assert.equal(
    outcome(
      await submit({
        kind: 'post.delete',
        targets: [{ postId: del.id, baseVersion: 1 }],
      }),
    ),
    'approve:policy',
  );
  // known multi-target request: approval from the very first item
  assert.equal(
    outcome(await create({ requireApproval: true })),
    'approve:requested',
  );
  for (const waive of [false, 'false', 0, null])
    assert.equal(
      outcome(await create({ requireApproval: waive })),
      '400:approval_waiver_not_allowed',
    );
  // permanent delete still does not exist
  assert.equal(
    outcome(await submit({ kind: 'post.purge', targets: [] })),
    '400:invalid_request',
  );
});

test('group ID: optional; malformed values are refused before anything is stored', async () => {
  const { store, create } = setup();
  for (const bad of ['', 'run a', 'x'.repeat(101), 'run/1', 123, {}, ['a']])
    assert.equal(
      outcome(await create({ groupId: bad })),
      '400:invalid_group',
      String(bad),
    );
  assert.equal(store.ops.size, 0);
  // missing group: only the window applies
  assert.equal(outcome(await create()), 'run');
  assert.equal(outcome(await create()), 'run');
});

test('the counting key is the authenticated caller, not the body source; restarts do not reset it', async () => {
  const { submit, create, restart } = setup();
  let seq = 0;
  const make = (source) =>
    submit({
      kind: 'post.save',
      source,
      category: 'DEV_LOG',
      translations: { ko: { title: `글 ${++seq}`, markdown: '본문' } },
    });
  assert.equal(outcome(await make('telegram')), 'run');
  assert.equal(outcome(await make('cli')), 'run');
  restart(); // a new service instance (gateway or server restart) reads the same stored history
  assert.equal(outcome(await create()), 'run');
  assert.equal(outcome(await make('cli')), 'approve:window_limit');
  // another authenticated caller has its own budget
  assert.equal(
    outcome(
      await submit(
        {
          kind: 'post.save',
          category: 'DEV_LOG',
          translations: { ko: { title: '글', markdown: '본문' } },
        },
        { actor: 'agent:prod' },
      ),
    ),
    'run',
  );
  await assert.rejects(
    () => submit({ kind: 'post.save' }, { actor: 'Agent Dev' }),
    /invalid actor/,
  );
});

test('escalated work needs posts:write like any approval; nothing is written without it', async () => {
  const { store, submit } = setup();
  let seq = 0;
  const draft = () =>
    submit(
      {
        kind: 'post.save',
        category: 'DEV_LOG',
        translations: { ko: { title: `글 ${++seq}`, markdown: '본문' } },
      },
      { scopes: DRAFT },
    );
  for (let i = 0; i < 3; i++) assert.equal(outcome(await draft()), 'run');
  const before = { posts: store.posts.size, ops: store.ops.size };
  assert.equal(outcome(await draft()), '403:forbidden_scope');
  assert.deepEqual({ posts: store.posts.size, ops: store.ops.size }, before);
});

test('parallel submissions are decided one after another under the caller lock', async () => {
  const { store, create } = setup();
  const results = await Promise.all([
    create({ groupId: 'run-p' }),
    create({ groupId: 'run-p' }),
    create({ groupId: 'run-p' }),
  ]);
  assert.deepEqual(results.map(outcome).sort(), [
    'approve:group_multi_target',
    'approve:group_multi_target',
    'run',
  ]);
  assert.equal(store.lockCalls.length, 3);
  assert.ok(store.lockCalls.every((a) => a === 'agent:dev'));
});

test('if the caller lock cannot be taken, nothing runs and nothing is recorded', async () => {
  const { store, create } = setup();
  store.hooks.lockActor = async () => {
    throw new Error('lock timeout');
  };
  await assert.rejects(() => create(), /lock timeout/);
  assert.equal(store.ops.size, 0);
  assert.equal(store.posts.size, 0);
});

test('request IDs (idempotency keys): deterministic, normalized, scoped by caller, run and kind', () => {
  const { deriveRequestId, parseOperationRequest } = ops;
  const base = {
    actor: 'agent:dev',
    runId: 'run-1',
    kind: 'post.save',
    params: { a: 1, b: [1, 2], c: { y: 2, x: 1 } },
  };
  const key = deriveRequestId(base);
  assert.match(key, /^k1-[0-9a-f]{48}$/);
  assert.doesNotThrow(() =>
    parseOperationRequest({
      kind: 'post.restore',
      source: 'cli',
      requestId: key,
      targets: [
        { postId: '00000000-0000-4000-8000-000000000001', baseVersion: 1 },
      ],
    }),
  );
  assert.equal(
    deriveRequestId({
      ...base,
      params: { c: { x: 1, y: 2 }, b: [1, 2], a: 1 },
    }),
    key,
  );
  for (const change of [
    { actor: 'agent:prod' },
    { runId: 'run-2' },
    { kind: 'post.restore' },
    { params: { a: 2 } },
  ])
    assert.notEqual(
      deriveRequestId({ ...base, ...change }),
      key,
      JSON.stringify(change),
    );
  assert.throws(() => deriveRequestId({ ...base, runId: '' }), /required/);
  assert.throws(
    () => deriveRequestId({ ...base, runId: undefined }),
    /required/,
  );
});

test('store SQL: caller lock is transaction-scoped with a timeout; recent targets count only unapproved successes', async () => {
  const calls = [];
  const client = {
    query: async (sql, values = []) => {
      calls.push({ sql, values });
      if (/FROM "AgentOperation"/.test(sql))
        return {
          rows: [
            { id: 'a', in_window: true, in_group: false },
            { id: 'b', in_window: false, in_group: true },
          ],
        };
      return { rows: [] };
    },
  };
  const store = load('src/server/services/agent-operation-store.ts', {
    '@/server/services/agent-operations': svc,
  });
  const tx = store.pgTx(client);
  await tx.lockActor('agent:dev');
  assert.match(calls[0].sql, /^SET LOCAL lock_timeout = '\d+s'$/);
  assert.match(
    calls[1].sql,
    /pg_advisory_xact_lock\(hashtextextended\(\$1, 0\)\)/,
  );
  assert.doesNotMatch(calls[1].sql, /pg_advisory_lock\(|try_advisory/);
  assert.deepEqual(calls[1].values, ['agent-operation:agent:dev']);
  const recent = await tx.recentTargets({
    actor: 'agent:dev',
    groupId: 'run-1',
    windowMs: 600000,
    groupLookbackMs: 3600000,
  });
  assert.deepEqual(recent, { window: ['a'], group: ['b'] });
  const q = calls[2];
  assert.match(q.sql, /status = 'SUCCEEDED' AND NOT "requiresApproval"/);
  assert.match(q.sql, /"createdAt" > now\(\)/);
  assert.match(q.sql, /payload->'meta'->>'actor'/);
  assert.match(q.sql, /payload->'request'->>'groupId'/);
  assert.deepEqual(q.values, ['agent:dev', 600000, 'run-1', 3600000]);
});
