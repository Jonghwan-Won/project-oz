import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { load, memoryStore } from './agent-operation-helpers.mjs';

// Fake approver ID and settings only (never real values).
const APPROVER = '1234567';
const sha = (v) => createHash('sha256').update(v).digest('hex');
const svc = load('src/server/services/agent-operations.ts');
const policy = load('src/server/agent/post-operations.ts');
const DRAFT = new Set(['posts:read', 'posts:draft']);
const WRITE = new Set(['posts:read', 'posts:draft', 'posts:write']);
const MIN = 60_000;

function setup({ approval = true } = {}) {
  let clock = Date.parse('2026-12-17T09:00:00Z');
  const store = memoryStore(svc, { now: () => clock });
  let n = 0;
  const service = svc.createOperationService({
    store,
    approval: () => (approval ? { approverSha256: sha(APPROVER) } : null),
    nonce: () => `nonce${String(++n).padStart(38, '0')}`,
  });
  let rid = 0;
  const submit = (body, scopes = WRITE) =>
    service.submit(
      {
        source: 'telegram',
        requestId: `req-${String(++rid).padStart(4, '0')}`,
        ...body,
      },
      scopes,
      'agent:dev',
    );
  const approve = (res, over = {}) =>
    service.decide(res.body.operation.id, {
      decision: 'approve',
      nonce: res.body.approval.nonce,
      contentHash: res.body.approval.contentHash,
      approverId: APPROVER,
      ...over,
    });
  return { store, service, submit, approve, tick: (ms) => (clock += ms) };
}
const ko = (title, markdown = '본문') => ({
  translations: { ko: { title, summary: '요약', markdown } },
});
const opOf = (store, res) => store.ops.get(res.body.operation.id);

// ---------------------------------------------------------------- create
test('create private post: no approval; change and SUCCEEDED record together', async () => {
  const { store, submit } = setup();
  const res = await submit(
    {
      kind: 'post.save',
      category: 'DEV_LOG',
      ...ko('새 글', '## 제목\n\n내용'),
    },
    DRAFT,
  );
  assert.equal(res.status, 201);
  const op = opOf(store, res);
  assert.equal(op.status, 'SUCCEEDED');
  assert.equal(op.action, 'CREATE');
  assert.equal(op.requiresApproval, false);
  assert.equal(op.resultVersion, 1);
  const post = store.posts.get(op.resourceId);
  assert.equal(post.isVisible, false);
  assert.equal(post.translations.ko.body.content[0].type, 'heading');
  assert.equal(op.beforeSnapshot, null);
});

test('create as public needs approval and posts:write; nothing is written before approval', async () => {
  const { store, submit, approve } = setup();
  const denied = await submit(
    {
      kind: 'post.save',
      category: 'DEV_LOG',
      isVisible: true,
      ...ko('공개 글'),
    },
    DRAFT,
  );
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error, 'forbidden_scope');
  assert.equal(store.ops.size, 0);
  const res = await submit({
    kind: 'post.save',
    category: 'DEV_LOG',
    isVisible: true,
    ...ko('공개 글'),
  });
  assert.equal(res.status, 202);
  assert.equal(res.body.operation.status, 'PENDING_APPROVAL');
  assert.equal(store.posts.size, 0);
  const done = await approve(res);
  assert.equal(done.body.approval.status, 'APPROVED');
  assert.equal(done.body.execution.status, 'SUCCEEDED');
  const post = store.posts.get(opOf(store, res).resourceId);
  assert.equal(post.isVisible, true);
});

// ---------------------------------------------------------------- update / policy
test('private post edit and move need no approval and keep the post private', async () => {
  const { store, submit } = setup();
  const post = store.addPost();
  const res = await submit(
    {
      kind: 'post.save',
      postId: post.id,
      baseVersion: 1,
      ...ko('바뀐 제목', '새 본문'),
    },
    DRAFT,
  );
  assert.equal(res.status, 201);
  assert.equal(res.body.operation.action, 'UPDATE');
  assert.equal(store.posts.get(post.id).version, 2);
  assert.equal(store.posts.get(post.id).isVisible, false);
  const op = opOf(store, res);
  assert.equal(op.beforeSnapshot.posts[0].version, 1);
  assert.equal(op.beforeSnapshot.translations.ko.title, '기존 글');
  const move = await submit(
    { kind: 'post.save', postId: post.id, baseVersion: 2, category: 'NOTE' },
    DRAFT,
  );
  assert.equal(move.body.operation.action, 'MOVE');
  assert.equal(move.body.operation.requiresApproval, false);
});

test('a private edit cannot publish without approval (bypass blocked)', async () => {
  const { store, submit } = setup();
  const post = store.addPost();
  const res = await submit(
    {
      kind: 'post.save',
      postId: post.id,
      baseVersion: 1,
      isVisible: true,
      ...ko('수정'),
    },
    DRAFT,
  );
  assert.equal(res.status, 403);
  assert.equal(store.posts.get(post.id).isVisible, false);
  const pending = await submit({
    kind: 'post.save',
    postId: post.id,
    baseVersion: 1,
    isVisible: true,
    ...ko('수정'),
  });
  assert.equal(pending.status, 202);
  assert.equal(pending.body.operation.action, 'PUBLISH');
  assert.equal(store.posts.get(post.id).isVisible, false);
});

test('clients cannot choose approval: unknown fields are rejected', async () => {
  const { store, submit } = setup();
  const post = store.addPost({ isVisible: true });
  for (const field of ['requiresApproval', 'approved', 'approval', 'status'])
    assert.equal(
      (
        await submit({
          kind: 'post.save',
          postId: post.id,
          baseVersion: 1,
          [field]: false,
          ...ko('x'),
        })
      ).body.error,
      'unknown_field',
    );
  assert.equal(store.ops.size, 0);
});

test('policy table: what needs approval is decided from the real current state', () => {
  const { planPostOperation, parseOperationRequest } = policy;
  const base = (over = {}) => ({
    id: '00000000-0000-4000-8000-000000000001',
    version: 3,
    slug: 's',
    category: 'DEV_LOG',
    isVisible: false,
    deleted: false,
    translations: {
      ko: {
        title: 'T',
        summary: 'S',
        body: { type: 'doc', content: [{ type: 'paragraph' }] },
      },
      en: {
        title: '',
        summary: '',
        body: { type: 'doc', content: [{ type: 'paragraph' }] },
      },
    },
    ...over,
  });
  const plan = (state, body) => {
    const request = parseOperationRequest({
      source: 'cli',
      requestId: 'req-00001',
      ...body,
    });
    return planPostOperation(request, {}, new Map([[state.id, state]]));
  };
  const id = base().id;
  const save = (over) => ({
    kind: 'post.save',
    postId: id,
    baseVersion: 3,
    ...over,
  });
  const targets = (kind, n = 1) => ({
    kind,
    targets: Array.from({ length: n }, (_, i) => ({
      postId: i ? `00000000-0000-4000-8000-00000000000${i + 1}` : id,
      baseVersion: 3,
    })),
  });
  const cases = [
    [base(), save({ translations: { ko: { title: 'T2' } } }), 'UPDATE', false],
    [base(), save({ category: 'NOTE' }), 'MOVE', false],
    [base(), save({ isVisible: true }), 'PUBLISH', true],
    [base({ isVisible: true }), save({ isVisible: false }), 'UNPUBLISH', false],
    [
      base({ isVisible: true }),
      save({ isVisible: false, category: 'NOTE' }),
      'UNPUBLISH',
      true,
    ],
    [
      base({ isVisible: true }),
      save({ translations: { ko: { summary: 'new' } } }),
      'UPDATE',
      true,
    ],
    [base({ isVisible: true }), save({ category: 'NOTE' }), 'MOVE', true],
    [base({ isVisible: true }), targets('post.unpublish'), 'UNPUBLISH', false],
    [base(), targets('post.delete'), 'DELETE', true],
    [base({ deleted: true }), targets('post.restore'), 'RESTORE', false],
  ];
  for (const [state, body, action, approval] of cases) {
    const p = plan(state, body);
    assert.equal(p.action, action, JSON.stringify(body));
    assert.equal(p.requiresApproval, approval, JSON.stringify(body));
  }
  // bulk operations always need approval
  const posts = new Map(
    [1, 2].map((i) => {
      const s = base({
        id: `00000000-0000-4000-8000-00000000000${i}`,
        isVisible: true,
        deleted: false,
      });
      return [s.id, s];
    }),
  );
  const bulk = (kind, over = {}) => {
    const request = parseOperationRequest({
      source: 'cli',
      requestId: 'req-00002',
      ...targets(kind, 2),
    });
    const m = new Map([...posts].map(([k, v]) => [k, { ...v, ...over }]));
    return planPostOperation(request, {}, m);
  };
  assert.equal(bulk('post.unpublish').requiresApproval, true);
  assert.equal(bulk('post.restore', { deleted: true }).requiresApproval, true);
  assert.equal(bulk('post.delete').requiresApproval, true);
  // no-op and wrong state are refused instead of guessed
  assert.throws(
    () => plan(base(), save({ category: 'DEV_LOG' })),
    (e) => e.code === 'no_change',
  );
  assert.throws(
    () => plan(base(), targets('post.unpublish')),
    (e) => e.code === 'already_hidden',
  );
  assert.throws(
    () => plan(base(), targets('post.restore')),
    (e) => e.code === 'not_deleted',
  );
  assert.throws(
    () => plan(base({ deleted: true }), save({ category: 'NOTE' })),
    (e) => e.code === 'deleted',
  );
  assert.throws(
    () => plan(base(), save({ baseVersion: 2, category: 'NOTE' })),
    (e) => e.code === 'version_conflict',
  );
});

test('targets are explicit IDs only; ambiguous or malformed requests are refused', async () => {
  const { store, submit } = setup();
  store.addPost();
  const bad = [
    { kind: 'post.save', title: '기존 글', category: 'NOTE' }, // lookup by title
    { kind: 'post.save', postId: 'latest', baseVersion: 1 },
    { kind: 'post.save', postId: '00000000-0000-4000-8000-000000000001' }, // no baseVersion
    { kind: 'post.unpublish', targets: [] },
    {
      kind: 'post.delete',
      targets: [
        { postId: '00000000-0000-4000-8000-000000000001', baseVersion: 1 },
        { postId: '00000000-0000-4000-8000-000000000001', baseVersion: 1 },
      ],
    },
    {
      kind: 'post.purge',
      targets: [
        { postId: '00000000-0000-4000-8000-000000000001', baseVersion: 1 },
      ],
    }, // no permanent delete
  ];
  for (const body of bad)
    assert.equal((await submit(body)).status, 400, JSON.stringify(body));
  const missing = await submit({
    kind: 'post.unpublish',
    targets: [
      { postId: '00000000-0000-4000-8000-0000000000ff', baseVersion: 1 },
    ],
  });
  assert.equal(missing.status, 404);
  assert.equal(store.ops.size, 0);
});

test('unsupported Markdown is refused with element, line, locale and reason', async () => {
  const { store, submit } = setup();
  const res = await submit({
    kind: 'post.save',
    category: 'DEV_LOG',
    ...ko('글', '# 큰 제목\n\n<script>x</script>'),
  });
  assert.equal(res.status, 422);
  assert.equal(res.body.error, 'unsupported_markdown');
  assert.deepEqual(
    res.body.issues.map((i) => [i.locale, i.element, i.line]),
    [
      ['ko', 'heading(h1)', 1],
      ['ko', 'html', 3],
    ],
  );
  assert.equal(store.ops.size + store.posts.size, 0);
});

// ---------------------------------------------------------------- unpublish / delete / restore
test('hiding a public post alone needs no approval; bulk hide does', async () => {
  const { store, submit, approve } = setup();
  const a = store.addPost({ isVisible: true });
  const b = store.addPost({ isVisible: true });
  const res = await submit(
    { kind: 'post.unpublish', targets: [{ postId: a.id, baseVersion: 1 }] },
    DRAFT,
  );
  assert.equal(res.status, 201);
  assert.equal(store.posts.get(a.id).isVisible, false);
  assert.equal(store.posts.get(a.id).translations.ko.title, '기존 글');
  assert.deepEqual(opOf(store, res).beforeSnapshot.posts[0].isVisible, true);
  const c = store.addPost({ isVisible: true });
  const bulk = await submit({
    kind: 'post.unpublish',
    targets: [
      { postId: b.id, baseVersion: 1 },
      { postId: c.id, baseVersion: 1 },
    ],
  });
  assert.equal(bulk.status, 202);
  assert.equal(bulk.body.operation.resourceId, null);
  assert.equal((await approve(bulk)).body.execution.status, 'SUCCEEDED');
  assert.equal(store.posts.get(b.id).isVisible, false);
  assert.equal(store.posts.get(c.id).isVisible, false);
});

test('delete always needs approval and is soft only; restore brings it back private', async () => {
  const { store, submit, approve } = setup();
  const post = store.addPost({ isVisible: true });
  const res = await submit({
    kind: 'post.delete',
    targets: [{ postId: post.id, baseVersion: 1 }],
  });
  assert.equal(res.status, 202);
  assert.equal(store.posts.get(post.id).deleted, false);
  const done = await approve(res);
  assert.equal(done.body.execution.status, 'SUCCEEDED');
  assert.equal(store.posts.get(post.id).deleted, true);
  assert.ok(store.posts.has(post.id), 'never removed permanently');
  const restored = await submit(
    { kind: 'post.restore', targets: [{ postId: post.id, baseVersion: 2 }] },
    DRAFT,
  );
  assert.equal(restored.status, 201);
  assert.equal(store.posts.get(post.id).deleted, false);
  assert.equal(
    store.posts.get(post.id).isVisible,
    false,
    'restored as private even if it was public',
  );
  assert.equal(opOf(store, restored).beforeSnapshot.posts[0].deleted, true);
});

// ---------------------------------------------------------------- idempotency
test('duplicate request: same content returns the stored result; different content is 409', async () => {
  const { store, service } = setup();
  const post = store.addPost();
  const body = {
    source: 'telegram',
    requestId: 'tg-123:9',
    kind: 'post.save',
    postId: post.id,
    baseVersion: 1,
    category: 'NOTE',
  };
  const first = await service.submit(body, DRAFT, 'agent:dev');
  const again = await service.submit({ ...body }, DRAFT, 'agent:dev');
  assert.equal(first.status, 201);
  assert.equal(again.status, 200);
  assert.equal(again.body.replayed, true);
  assert.equal(again.body.operation.id, first.body.operation.id);
  assert.equal(store.posts.get(post.id).version, 2, 'executed once');
  const other = await service.submit(
    { ...body, category: 'DEV_LOG' },
    DRAFT,
    'agent:dev',
  );
  assert.equal(other.status, 409);
  assert.equal(other.body.error, 'request_conflict');
  // a replayed approval request never hands out the nonce again
  const pub = {
    ...body,
    requestId: 'tg-123:10',
    baseVersion: 2,
    isVisible: true,
  };
  assert.ok(
    (await service.submit(pub, WRITE, 'agent:dev')).body.approval.nonce,
  );
  const replay = await service.submit(pub, WRITE, 'agent:dev');
  assert.equal(replay.body.approval, undefined);
});

test('concurrent duplicates execute once and both answer with the same operation', async () => {
  const { store, service } = setup();
  const post = store.addPost();
  const body = {
    source: 'cli',
    requestId: 'cli-dup-0001',
    kind: 'post.save',
    postId: post.id,
    baseVersion: 1,
    ...ko('동시'),
  };
  const [a, b] = await Promise.all([
    service.submit(body, DRAFT, 'agent:dev'),
    service.submit({ ...body }, DRAFT, 'agent:dev'),
  ]);
  assert.equal(a.body.operation.id, b.body.operation.id);
  assert.deepEqual([a.status, b.status].sort(), [200, 201]);
  assert.equal(store.posts.get(post.id).version, 2);
  assert.equal(store.ops.size, 1);
  // concurrent creates with one requestId: only one post exists afterwards
  const create = {
    source: 'cli',
    requestId: 'cli-dup-0002',
    kind: 'post.save',
    category: 'NOTE',
    ...ko('동시 생성'),
  };
  const [c, d] = await Promise.all([
    service.submit(create, DRAFT, 'agent:dev'),
    service.submit({ ...create }, DRAFT, 'agent:dev'),
  ]);
  assert.equal(c.body.operation.id, d.body.operation.id);
  assert.equal(
    [...store.posts.values()].filter(
      (p) => p.translations.ko.title === '동시 생성',
    ).length,
    1,
  );
});

// ---------------------------------------------------------------- approval
test('approval needs the exact nonce, content hash and approver; mismatches change nothing', async () => {
  const { store, submit, approve } = setup();
  const post = store.addPost({ isVisible: true });
  const res = await submit({
    kind: 'post.delete',
    targets: [{ postId: post.id, baseVersion: 1 }],
  });
  const wrong = [
    [{ nonce: 'x'.repeat(43) }, 403, 'approval_mismatch'],
    [{ contentHash: 'a'.repeat(64) }, 403, 'approval_mismatch'],
    [{ approverId: '7654321' }, 403, 'approver_mismatch'],
    [{ decision: 'force' }, 400, 'invalid_request'],
    [{ approved: true }, 400, 'invalid_request'],
  ];
  for (const [over, status, error] of wrong) {
    const r = await approve(res, over);
    assert.equal(r.status, status, JSON.stringify(over));
    assert.equal(r.body.error, error);
  }
  assert.equal(opOf(store, res).status, 'PENDING_APPROVAL');
  assert.equal(store.posts.get(post.id).deleted, false);
});

test('approved content must equal what is executed (tampered payload is refused)', async () => {
  const { store, submit, approve } = setup();
  const post = store.addPost();
  const res = await submit({
    kind: 'post.save',
    postId: post.id,
    baseVersion: 1,
    isVisible: true,
    ...ko('승인할 내용'),
  });
  opOf(store, res).payload.plan.form.translations.ko.title = '바꿔치기';
  const r = await approve(res);
  assert.equal(r.status, 403);
  assert.equal(store.posts.get(post.id).isVisible, false);
  assert.equal(store.posts.get(post.id).translations.ko.title, '기존 글');
});

test('approval expires after 15 minutes', async () => {
  const { store, service, submit, approve, tick } = setup();
  const post = store.addPost();
  const res = await submit({
    kind: 'post.save',
    postId: post.id,
    baseVersion: 1,
    isVisible: true,
    ...ko('t'),
  });
  tick(14 * MIN);
  assert.equal(
    (await service.get(res.body.operation.id)).body.operation.status,
    'PENDING_APPROVAL',
  );
  tick(MIN);
  const late = await approve(res);
  assert.equal(late.status, 410);
  assert.equal(opOf(store, res).status, 'EXPIRED');
  assert.equal(store.posts.get(post.id).isVisible, false);
});

test('target changed after the request: approval is refused as STALE', async () => {
  const { store, submit, approve } = setup();
  const post = store.addPost({ isVisible: true });
  const res = await submit({
    kind: 'post.save',
    postId: post.id,
    baseVersion: 1,
    ...ko('공개 글 수정'),
  });
  assert.equal(res.status, 202);
  store.posts.get(post.id).version = 2; // e.g. edited by the admin meanwhile
  const r = await approve(res);
  assert.equal(r.body.approval.status, 'APPROVED');
  assert.equal(r.body.execution.status, 'STALE');
  assert.equal(opOf(store, res).errorCode, 'target_changed');
  assert.equal(store.posts.get(post.id).translations.ko.title, '기존 글');
});

test('concurrent approvals execute once', async () => {
  const { store, submit, approve } = setup();
  const post = store.addPost();
  const res = await submit({
    kind: 'post.save',
    postId: post.id,
    baseVersion: 1,
    isVisible: true,
    ...ko('한 번만'),
  });
  const results = await Promise.all([approve(res), approve(res), approve(res)]);
  assert.equal(store.posts.get(post.id).version, 2);
  assert.equal(opOf(store, res).status, 'SUCCEEDED');
  assert.equal(opOf(store, res).attempts, 1);
  assert.equal(
    results.filter((r) => r.body.approval.status === 'APPROVED').length,
    1,
  );
  assert.equal(
    results.filter((r) => r.body.approval.status === 'ALREADY_DECIDED').length,
    2,
  );
});

test('two pending operations on one post: the second becomes STALE after the first runs', async () => {
  const { store, submit, approve } = setup();
  const post = store.addPost({ isVisible: true });
  const a = await submit({
    kind: 'post.save',
    postId: post.id,
    baseVersion: 1,
    ...ko('A'),
  });
  const b = await submit({
    kind: 'post.save',
    postId: post.id,
    baseVersion: 1,
    ...ko('B'),
  });
  const [ra, rb] = await Promise.all([approve(a), approve(b)]);
  assert.deepEqual(
    [ra.body.execution.status, rb.body.execution.status].sort(),
    ['STALE', 'SUCCEEDED'],
  );
  assert.equal(store.posts.get(post.id).version, 2);
});

test('cancel closes the operation; later approval does nothing', async () => {
  const { store, submit, approve } = setup();
  const post = store.addPost({ isVisible: true });
  const res = await submit({
    kind: 'post.delete',
    targets: [{ postId: post.id, baseVersion: 1 }],
  });
  const c = await approve(res, { decision: 'cancel' });
  assert.equal(c.body.approval.status, 'CANCELLED');
  const r = await approve(res);
  assert.equal(r.body.approval.status, 'ALREADY_DECIDED');
  assert.equal(store.posts.get(post.id).deleted, false);
});

test('approval not configured: approval-required requests are refused, approval API is off', async () => {
  const { store, service, submit } = setup({ approval: false });
  const post = store.addPost({ isVisible: true });
  const res = await submit({
    kind: 'post.delete',
    targets: [{ postId: post.id, baseVersion: 1 }],
  });
  assert.equal(res.status, 503);
  assert.equal(res.body.error, 'approval_unavailable');
  assert.equal(store.ops.size, 0);
  assert.equal((await service.decide(post.id, {})).status, 404);
  // work without approval still runs
  assert.equal(
    (
      await submit(
        {
          kind: 'post.unpublish',
          targets: [{ postId: post.id, baseVersion: 1 }],
        },
        DRAFT,
      )
    ).status,
    201,
  );
});

// ---------------------------------------------------------------- failures and atomicity
test('execution failure: no post change, FAILED record with a code (no retry)', async () => {
  const { store, submit, approve } = setup();
  const direct = await submit(
    { kind: 'post.save', category: 'RETIRED', ...ko('비활성 분류') },
    DRAFT,
  );
  assert.equal(direct.status, 400);
  assert.equal(direct.body.operation.status, 'FAILED');
  assert.equal(direct.body.operation.errorCode, 'post_rejected');
  assert.equal(store.posts.size, 0);
  const pending = await submit({
    kind: 'post.save',
    category: 'RETIRED',
    isVisible: true,
    ...ko('비활성 분류'),
  });
  const r = await approve(pending);
  assert.equal(r.body.execution.status, 'FAILED');
  assert.equal(opOf(store, pending).attempts, 1);
  assert.equal(store.posts.size, 0);
  assert.equal(
    (await approve(pending)).body.approval.status,
    'ALREADY_DECIDED',
  );
  assert.equal(opOf(store, pending).attempts, 1, 'not retried');
});

test('post change and success record commit together (record failure rolls back the change)', async () => {
  const { store, submit } = setup();
  const post = store.addPost();
  store.hooks.beforeInsert = async (op) => {
    if (op.status === 'SUCCEEDED') throw new Error('disk full');
  };
  await assert.rejects(
    submit(
      { kind: 'post.save', postId: post.id, baseVersion: 1, ...ko('원자성') },
      DRAFT,
    ),
    /disk full/,
  );
  assert.equal(store.posts.get(post.id).version, 1);
  assert.equal(store.posts.get(post.id).translations.ko.title, '기존 글');
});

// ---------------------------------------------------------------- results and history
test('results and history never expose nonce, hashes, payload or snapshots', async () => {
  const { store, service, submit } = setup();
  const post = store.addPost({ isVisible: true });
  await submit(
    { kind: 'post.unpublish', targets: [{ postId: post.id, baseVersion: 1 }] },
    DRAFT,
  );
  const pending = await submit({
    kind: 'post.delete',
    targets: [{ postId: post.id, baseVersion: 2 }],
  });
  const got = await service.get(pending.body.operation.id);
  const history = await service.list(
    new URLSearchParams({ resourceId: post.id }),
  );
  assert.equal(history.status, 200);
  assert.deepEqual(
    history.body.operations.map((o) => o.action),
    ['DELETE', 'UNPUBLISH'],
  );
  for (const view of [
    got.body.operation,
    ...history.body.operations,
    pending.body.operation,
  ]) {
    const text = JSON.stringify(view);
    for (const secret of [
      'payload',
      'Nonce',
      'nonce',
      'contentHash',
      'approverHash',
      'beforeSnapshot',
      '본문',
    ])
      assert.equal(text.includes(secret), false, secret);
  }
  assert.equal(
    (await service.list(new URLSearchParams({ limit: '0' }))).status,
    400,
  );
  assert.equal(
    (await service.list(new URLSearchParams({ q: 'x' }))).status,
    400,
  );
  assert.equal((await service.get('not-a-uuid')).status, 404);
});
