import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { load, memoryStore } from './agent-operation-helpers.mjs';

// Approval value reissue (M4.5, M6.2: the current nonce is required). Fake approver ID and generated fake nonces only.
const APPROVER = '1234567';
const sha = (v) => createHash('sha256').update(v).digest('hex');
const svc = load('src/server/services/agent-operations.ts');
const WRITE = new Set(['posts:read', 'posts:draft', 'posts:write']);
const MIN = 60_000;

function setup({ approval = true } = {}) {
  let clock = Date.parse('2026-12-18T09:00:00Z');
  const store = memoryStore(svc, { now: () => clock });
  const events = [];
  let n = 0;
  const service = svc.createOperationService({
    store,
    approval: () => (approval ? { approverSha256: sha(APPROVER) } : null),
    nonce: () => `nonce${String(++n).padStart(38, '0')}`,
    now: () => clock,
    log: (event, fields) => events.push({ event, fields }),
  });
  let rid = 0;
  const submit = (body) =>
    service.submit(
      {
        source: 'telegram',
        requestId: `req-${String(++rid).padStart(4, '0')}`,
        ...body,
      },
      WRITE,
      'agent:dev',
    );
  const pending = async () => {
    const post = store.addPost({ isVisible: true });
    const res = await submit({
      kind: 'post.delete',
      targets: [{ postId: post.id, baseVersion: 1 }],
    });
    assert.equal(res.status, 202);
    return {
      post,
      res,
      id: res.body.operation.id,
      nonce: res.body.approval.nonce,
    };
  };
  const approve = (id, nonce, contentHash) =>
    service.decide(id, {
      decision: 'approve',
      nonce,
      contentHash,
      approverId: APPROVER,
    });
  // reissue(id, currentNonce): the caller must hold the nonce that is valid right now.
  const reissue = (id, nonce, over = {}) =>
    service.reissue(id, { approverId: APPROVER, nonce, ...over });
  return {
    store,
    service,
    events,
    submit,
    pending,
    approve,
    reissue,
    tick: (ms) => (clock += ms),
  };
}

test('reissue: new value, old value dead at once; expiry, content hash, target version unchanged', async () => {
  const { store, pending, approve, reissue } = setup();
  const { post, id, nonce, res } = await pending();
  const before = structuredClone(store.ops.get(id));
  const again = await reissue(id, nonce);
  assert.equal(again.status, 200);
  const fresh = again.body.approval.nonce;
  assert.ok(fresh !== nonce, 'a different value');
  const after = store.ops.get(id);
  assert.equal(after.expiresAt, before.expiresAt);
  assert.equal(after.contentHash, before.contentHash);
  assert.equal(after.baseVersion, before.baseVersion);
  assert.deepEqual(after.payload, before.payload);
  assert.equal(after.status, 'PENDING_APPROVAL');
  assert.equal(after.approvalNonceHash, sha(fresh));
  assert.equal(again.body.approval.contentHash, res.body.approval.contentHash);
  assert.equal(again.body.approval.expiresAt, res.body.approval.expiresAt);

  const old = await approve(id, nonce, before.contentHash);
  assert.equal(old.status, 403);
  assert.equal(old.body.error, 'approval_mismatch');
  assert.equal(store.posts.get(post.id).deleted, false);
  const ok = await approve(id, fresh, before.contentHash);
  assert.equal(ok.body.execution.status, 'SUCCEEDED');
  assert.equal(store.posts.get(post.id).deleted, true);
});

test('reissue keeps the first deadline: late reissue still expires on time', async () => {
  const { id, nonce, reissue, approve, tick, store } = await (async () => {
    const s = setup();
    return { ...s, ...(await s.pending()) };
  })();
  const deadline = store.ops.get(id).expiresAt;
  tick(14 * MIN);
  const late = await reissue(id, nonce);
  assert.equal(late.status, 200);
  assert.equal(store.ops.get(id).expiresAt, deadline);
  tick(MIN);
  const expired = await approve(
    id,
    late.body.approval.nonce,
    store.ops.get(id).contentHash,
  );
  assert.equal(expired.status, 410);
  tick(31_000);
  const tooLate = await reissue(id, late.body.approval.nonce);
  assert.equal(tooLate.status, 410);
  assert.equal(tooLate.body.error, 'expired');
});

test('decided, cancelled, expired and no-approval work cannot be reissued', async () => {
  const s = setup();
  const done = await s.pending();
  await s.approve(done.id, done.nonce, done.res.body.approval.contentHash);
  assert.equal(
    (await s.reissue(done.id, done.nonce)).body.error,
    'already_decided',
  );

  const cancelled = await s.pending();
  await s.service.decide(cancelled.id, {
    decision: 'cancel',
    nonce: cancelled.nonce,
    contentHash: cancelled.res.body.approval.contentHash,
    approverId: APPROVER,
  });
  const c = await s.reissue(cancelled.id, cancelled.nonce);
  assert.equal(c.status, 409);
  assert.equal(c.body.error, 'already_decided');

  const late = await s.pending();
  s.tick(16 * MIN);
  assert.equal((await s.reissue(late.id, late.nonce)).status, 410);
  assert.equal(s.store.ops.get(late.id).status, 'EXPIRED');

  const free = await s.submit({
    kind: 'post.save',
    category: 'DEV_LOG',
    translations: { ko: { title: '비공개', markdown: '본문' } },
  });
  assert.equal(free.status, 201);
  const anyNonce = 'n'.repeat(43);
  assert.equal((await s.reissue(free.body.operation.id, anyNonce)).status, 404);
  assert.equal(
    (await s.reissue('00000000-0000-4000-8000-000000999999', anyNonce)).status,
    404,
  );
  assert.equal((await s.reissue('not-a-uuid', anyNonce)).status, 404);
});

test('plain resend returns the current state only, never a new approval value', async () => {
  const { pending, service } = setup();
  const { res } = await pending();
  const body = {
    source: 'telegram',
    requestId: res.body.operation.requestId,
    kind: 'post.delete',
    targets: [{ postId: res.body.operation.resourceId, baseVersion: 1 }],
  };
  const again = await service.submit(body, WRITE, 'agent:dev');
  assert.equal(again.body.replayed, true);
  assert.equal(again.body.approval, undefined);
  assert.equal(
    JSON.stringify(again.body).includes(res.body.approval.nonce),
    false,
  );
});

test('only the approver, only a strict body, only while approval is on', async () => {
  const s = setup();
  const { id, nonce } = await s.pending();
  assert.equal(
    (await s.reissue(id, nonce, { approverId: '7654321' })).body.error,
    'approver_mismatch',
  );
  for (const bad of [
    null,
    {},
    { approverId: APPROVER }, // nonce missing
    { approverId: 1234567, nonce },
    { approverId: APPROVER, nonce: 'x' },
    { approverId: APPROVER, nonce: 12345 },
    { approverId: APPROVER, nonce, contentHash: 'a'.repeat(64) },
    { approverId: 'abc', nonce },
  ])
    assert.equal(
      (await s.service.reissue(id, bad)).status,
      400,
      JSON.stringify(bad),
    );
  const off = setup({ approval: false });
  assert.equal((await off.reissue(id, nonce)).status, 404);
});

test('30-second spacing (server memory): failed attempts do not use it up', async () => {
  const { pending, reissue, tick } = setup();
  const { id, nonce } = await pending();
  assert.equal(
    (await reissue(id, nonce, { approverId: '7654321' })).status,
    403,
  );
  const first = await reissue(id, nonce);
  assert.equal(first.status, 200);
  const n1 = first.body.approval.nonce;
  const soon = await reissue(id, n1);
  assert.equal(soon.status, 429);
  assert.equal(soon.body.error, 'reissue_too_soon');
  tick(29_999);
  assert.equal((await reissue(id, n1)).status, 429);
  tick(1);
  const second = await reissue(id, n1);
  assert.equal(second.status, 200);
  const n2 = second.body.approval.nonce;
  // two at the same moment: one proceeds
  tick(30_000);
  const both = await Promise.all([reissue(id, n2), reissue(id, n2)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 429]);
});

test('approve and reissue at the same time end in one consistent state (both orders)', async () => {
  for (const order of ['approve-first', 'reissue-first']) {
    const s = setup();
    const { id, nonce, post, res } = await s.pending();
    const a = () => s.approve(id, nonce, res.body.approval.contentHash);
    const r = () => s.reissue(id, nonce);
    const [ap, re] =
      order === 'approve-first'
        ? await Promise.all([a(), r()])
        : await Promise.all([r(), a()]).then(([x, y]) => [y, x]);
    const row = s.store.ops.get(id);
    if (ap.status === 200) {
      assert.equal(order, 'approve-first');
      assert.equal(re.status, 409);
      assert.equal(row.status, 'SUCCEEDED');
      assert.equal(s.store.posts.get(post.id).deleted, true);
    } else {
      assert.equal(order, 'reissue-first');
      assert.equal(re.status, 200);
      assert.equal(ap.body.error, 'approval_mismatch');
      assert.equal(row.status, 'PENDING_APPROVAL');
      assert.equal(row.approvalNonceHash, sha(re.body.approval.nonce));
      assert.equal(s.store.posts.get(post.id).deleted, false);
    }
  }
});

test('tampered stored content cannot get a new approval value', async () => {
  const { store, pending, reissue } = setup();
  const { id, nonce } = await pending();
  store.ops.get(id).payload.plan.targets[0].baseVersion = 9;
  const res = await reissue(id, nonce);
  assert.equal(res.status, 409);
  assert.equal(res.body.error, 'content_mismatch');
});

test('approval values stay out of views, history and logs', async () => {
  const { service, pending, reissue, events } = setup();
  const { id, nonce } = await pending();
  const fresh = (await reissue(id, nonce)).body.approval.nonce;
  const seen = JSON.stringify([
    (await service.get(id)).body,
    (await service.list(new URLSearchParams())).body,
    events,
  ]);
  for (const secret of [nonce, fresh, sha(nonce), sha(fresh)])
    assert.equal(
      seen.includes(secret),
      false,
      'approval value or its hash leaked',
    );
  const logged = events.find(
    (e) => e.event === 'agent.operation.approval_reissued',
  );
  assert.deepEqual(Object.keys(logged.fields), ['id']);
});

test('store SQL: reissue is one conditional UPDATE that only touches the approval hash', async () => {
  const calls = [];
  const client = {
    query: async (sql, values = []) => {
      calls.push({ sql, values });
      return { rows: [] };
    },
  };
  const store = load('src/server/services/agent-operation-store.ts', {
    '@/server/services/agent-operations': svc,
  });
  const out = await store
    .pgTx(client)
    .reissueNonce(
      '00000000-0000-4000-8000-000000000001',
      'c'.repeat(64),
      'a'.repeat(64),
    );
  assert.equal(out, null);
  const { sql, values } = calls[0];
  assert.match(
    sql,
    /^UPDATE "AgentOperation" SET "approvalNonceHash"=\$2,"updatedAt"=now\(\)/,
  );
  assert.match(
    sql,
    /WHERE id=\$1::uuid AND status='PENDING_APPROVAL' AND "requiresApproval" AND "expiresAt" > now\(\)\s+AND "approvalNonceHash"=\$3/,
  );
  assert.doesNotMatch(
    sql,
    /"expiresAt"\s*=|"contentHash"\s*=|"baseVersion"\s*=|payload\s*=/,
  );
  assert.deepEqual(values, [
    '00000000-0000-4000-8000-000000000001',
    'a'.repeat(64),
    'c'.repeat(64),
  ]);
});
