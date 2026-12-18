import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { load, memoryStore } from './agent-operation-helpers.mjs';

// M6.2: current-nonce reissue, nonce-less cancel, duplicate-create escalation, status filter.
// In-memory store only. What only real PostgreSQL can show is listed in the handoff doc (section 48).
const APPROVER = '1234567';
const sha = (v) => createHash('sha256').update(v).digest('hex');
const svc = load('src/server/services/agent-operations.ts');
const ops = load('src/server/agent/post-operations.ts');
const WRITE = new Set(['posts:read', 'posts:draft', 'posts:write']);
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

function setup() {
  let clock = Date.parse('2026-12-18T09:00:00Z');
  const store = memoryStore(svc, { now: () => clock });
  const events = [];
  let n = 0;
  const service = svc.createOperationService({
    store,
    approval: () => ({ approverSha256: sha(APPROVER) }),
    nonce: () => `nonce${String(++n).padStart(38, '0')}`,
    now: () => clock,
    log: (event, fields) => events.push({ event, fields }),
  });
  let rid = 0;
  const submit = (
    body,
    { actor = 'agent:dev', scopes = WRITE, requestId } = {},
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
  const create = (
    ko = { title: '같은 글', markdown: '본문' },
    over = {},
    opts,
  ) =>
    submit(
      { kind: 'post.save', category: 'DEV_LOG', translations: { ko }, ...over },
      opts,
    );
  const approve = (res, over = {}) =>
    service.decide(res.body.operation.id, {
      decision: 'approve',
      nonce: res.body.approval.nonce,
      contentHash: res.body.approval.contentHash,
      approverId: APPROVER,
      ...over,
    });
  const cancel = (id, over = {}) =>
    service.decide(id, { decision: 'cancel', approverId: APPROVER, ...over });
  const reissue = (id, nonce, over = {}) =>
    service.reissue(id, { approverId: APPROVER, nonce, ...over });
  const pendingDelete = async () => {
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
  return {
    store,
    service,
    events,
    submit,
    create,
    approve,
    cancel,
    reissue,
    pendingDelete,
    tick: (ms) => (clock += ms),
  };
}
const outcome = (res) =>
  res.status === 201
    ? 'run'
    : res.status === 202
      ? `approve:${res.body.operation.approvalReason}`
      : `${res.status}:${res.body.error ?? res.body.operation?.status}`;

// ------------------------------------------------------------ reissue needs the current nonce
test('reissue: right nonce works, the old one is dead and cannot reissue again', async () => {
  const s = setup();
  const { id, nonce } = await s.pendingDelete();
  const r1 = await s.reissue(id, nonce);
  assert.equal(r1.status, 200);
  s.tick(31_000); // past the 30-second spacing, so the value itself is what fails
  const again = await s.reissue(id, nonce); // old value reused
  assert.equal(again.status, 403);
  assert.equal(again.body.error, 'approval_mismatch');
  assert.equal(
    again.body.operation,
    undefined,
    'no state for someone without the value',
  );
  s.tick(31_000);
  assert.equal((await s.reissue(id, r1.body.approval.nonce)).status, 200);
});

test('reissue: missing or malformed nonce is refused; the approval token alone is not enough', async () => {
  const s = setup();
  const { id, nonce, res } = await s.pendingDelete();
  for (const bad of [
    { approverId: APPROVER },
    { approverId: APPROVER, nonce: 'short' },
    { approverId: APPROVER, nonce: null },
  ])
    assert.equal((await s.service.reissue(id, bad)).status, 400);
  // a contentHash is not a credential: it never replaces the nonce
  assert.equal(
    (
      await s.service.reissue(id, {
        approverId: APPROVER,
        nonce: 'z'.repeat(43),
        contentHash: res.body.approval.contentHash,
      })
    ).status,
    400,
  );
  assert.equal((await s.reissue(id, 'z'.repeat(43))).status, 403);
  assert.equal(
    s.store.ops.get(id).approvalNonceHash,
    sha(nonce),
    'nothing changed',
  );
});

test('lost values: no way to relax the conditions; check state, cancel, then ask again with a new request ID', async () => {
  const s = setup();
  const lostReply = await s.pendingDelete(); // pretend the 202 response never arrived
  assert.equal((await s.reissue(lostReply.id, 'z'.repeat(43))).status, 403);
  // a resend with the same requestId replays the state but never the secret values
  const resend = await s.submit(
    {
      kind: 'post.delete',
      targets: [{ postId: lostReply.post.id, baseVersion: 1 }],
    },
    { requestId: lostReply.res.body.operation.requestId },
  );
  assert.equal(resend.body.replayed, true);
  assert.equal(JSON.stringify(resend.body).includes(lostReply.nonce), false);
  assert.equal(resend.body.approval, undefined);
  // the approver cancels (no nonce needed), then a new requestId starts clean
  assert.equal(
    (await s.cancel(lostReply.id)).body.approval.status,
    'CANCELLED',
  );
  const fresh = await s.submit({
    kind: 'post.delete',
    targets: [{ postId: lostReply.post.id, baseVersion: 1 }],
  });
  assert.equal(fresh.status, 202);
  assert.notEqual(fresh.body.operation.id, lostReply.id);
});

test('reissue then lost reply: the new value is unknown, the old one is dead; cancel still works', async () => {
  const s = setup();
  const { id, nonce, res } = await s.pendingDelete();
  const r = await s.reissue(id, nonce); // reply lost: caller never sees r.body.approval.nonce
  assert.equal(r.status, 200);
  const old = await s.approve(res);
  assert.equal(old.status, 403);
  s.tick(31_000); // past the 30-second spacing
  assert.equal((await s.reissue(id, nonce)).status, 403);
  assert.equal((await s.cancel(id)).body.approval.status, 'CANCELLED');
});

test('reissue and approve race with the current nonce: one consistent winner', async () => {
  for (const order of [0, 1]) {
    const s = setup();
    const { id, nonce, res, post } = await s.pendingDelete();
    const a = () => s.approve(res);
    const r = () => s.reissue(id, nonce);
    const [x, y] = order
      ? (await Promise.all([r(), a()])).reverse()
      : await Promise.all([a(), r()]);
    const row = s.store.ops.get(id);
    if (x.status === 200) {
      assert.equal(y.status, 409);
      assert.equal(row.status, 'SUCCEEDED');
      assert.equal(s.store.posts.get(post.id).deleted, true);
    } else {
      assert.equal(x.status, 403);
      assert.equal(y.status, 200);
      assert.equal(row.status, 'PENDING_APPROVAL');
    }
  }
});

// ------------------------------------------------------------ cancel
test('cancel: nonce not needed, pending only, history kept, no approval of anything', async () => {
  const s = setup();
  const { id, post } = await s.pendingDelete();
  const done = await s.cancel(id);
  assert.equal(done.status, 200);
  assert.equal(done.body.approval.status, 'CANCELLED');
  assert.equal(s.store.ops.get(id).status, 'CANCELLED');
  assert.ok(s.store.ops.get(id).approverHash, 'who cancelled is recorded');
  assert.equal(s.store.ops.get(id).approvalChannel, 'telegram');
  assert.ok(
    s.events.some(
      (e) =>
        e.event === 'agent.operation.cancelled' && e.fields.withNonce === false,
    ),
  );
  assert.equal(s.store.posts.get(post.id).deleted, false);
  assert.equal((await s.service.get(id)).body.operation.status, 'CANCELLED');
  // a second cancel reports the existing result; nothing else changes
  assert.equal((await s.cancel(id)).body.approval.status, 'ALREADY_DECIDED');
});

test('cancel: approver must match, a wrong nonce or hash still fails, body stays strict', async () => {
  const s = setup();
  const { id, res } = await s.pendingDelete();
  assert.equal(
    (await s.cancel(id, { approverId: '7654321' })).body.error,
    'approver_mismatch',
  );
  assert.equal((await s.cancel(id, { nonce: 'z'.repeat(43) })).status, 403);
  assert.equal(
    (await s.cancel(id, { contentHash: 'a'.repeat(64) })).status,
    403,
  );
  assert.equal((await s.cancel(id, { nonce: 'bad' })).status, 400);
  assert.equal((await s.cancel(id, { extra: 1 })).status, 400);
  assert.equal(s.store.ops.get(id).status, 'PENDING_APPROVAL');
  // the right values may be sent too
  assert.equal(
    (
      await s.cancel(id, {
        nonce: res.body.approval.nonce,
        contentHash: res.body.approval.contentHash,
      })
    ).status,
    200,
  );
});

test('approve still needs both the nonce and the content hash; cancel never approves', async () => {
  const s = setup();
  const { id, res, post } = await s.pendingDelete();
  for (const over of [{ nonce: undefined }, { contentHash: undefined }])
    assert.equal((await s.approve(res, over)).status, 400);
  assert.equal(
    (await s.approve(res, { contentHash: 'a'.repeat(64) })).status,
    403,
  );
  assert.equal(s.store.posts.get(post.id).deleted, false);
  await s.cancel(id);
  const late = await s.approve(res);
  assert.equal(late.body.approval.status, 'ALREADY_DECIDED');
  assert.equal(s.store.posts.get(post.id).deleted, false);
});

test('cancel only while pending: approved, expired and finished work is not cancelled', async () => {
  const s = setup();
  const done = await s.pendingDelete();
  await s.approve(done.res);
  const c = await s.cancel(done.id);
  assert.equal(c.body.approval.status, 'ALREADY_DECIDED');
  assert.equal(s.store.ops.get(done.id).status, 'SUCCEEDED');
  const old = await s.pendingDelete();
  s.tick(16 * MIN);
  assert.equal((await s.cancel(old.id)).status, 410);
  assert.equal(
    (await s.cancel('00000000-0000-4000-8000-000000999999')).status,
    404,
  );
  assert.equal((await s.cancel('not-a-uuid')).status, 404);
});

test('approve and cancel at the same time end in one consistent state (both orders)', async () => {
  for (const order of [0, 1]) {
    const s = setup();
    const { id, res, post } = await s.pendingDelete();
    const a = () => s.approve(res);
    const c = () => s.cancel(id);
    const results = order
      ? (await Promise.all([c(), a()])).reverse()
      : await Promise.all([a(), c()]);
    const [ap, ca] = results;
    const row = s.store.ops.get(id);
    if (row.status === 'SUCCEEDED') {
      assert.equal(s.store.posts.get(post.id).deleted, true);
      assert.notEqual(ca.body.approval?.status, 'CANCELLED');
    } else {
      assert.equal(row.status, 'CANCELLED');
      assert.equal(s.store.posts.get(post.id).deleted, false);
      assert.notEqual(ap.body.approval?.status, 'APPROVED');
    }
  }
});

// ------------------------------------------------------------ duplicate key
test('duplicate key: normalization and what stays meaningful', () => {
  const k = (ko, en) =>
    ops.duplicateKey({
      kind: 'post.save',
      source: 'telegram',
      requestId: 'req-0001',
      postId: null,
      baseVersion: null,
      category: 'DEV_LOG',
      isVisible: null,
      translations: { ...(ko ? { ko } : {}), ...(en ? { en } : {}) },
    });
  const base = k({ title: '제목', summary: '요약', markdown: '본문\n\n둘째' });
  assert.match(base, /^[0-9a-f]{64}$/);
  assert.equal(
    k({
      title: '  제목 ',
      summary: '요약',
      markdown: '본문\r\n\r\n둘째\r\n\n',
    }),
    base,
    'edge spaces, CRLF, final newlines',
  );
  assert.equal(
    k({
      title: '제목'.normalize('NFD'),
      summary: '요약',
      markdown: '본문\n\n둘째',
    }),
    base,
    'NFC',
  );
  assert.equal(
    k({ title: '제목', summary: '요약', markdown: '본문\n\n\n둘째' }) === base,
    false,
    'blank lines inside stay',
  );
  // meaningful whitespace: indentation and code blocks
  const code = (body) => k({ title: 't', markdown: body });
  assert.notEqual(
    code('```js\nif (a) {\n  b();\n}\n```'),
    code('```js\nif (a) {\nb();\n}\n```'),
  );
  assert.notEqual(code('- a\n  - b'), code('- a\n- b'));
  assert.notEqual(code('    indented code'), code('indented code'));
  assert.equal(code('줄 끝 공백  \n다음'), code('줄 끝 공백  \n다음'));
  // locale sets
  assert.notEqual(
    k({ title: '제목' }),
    k({ title: '제목' }, { title: 'Title' }),
    'extra language is not a duplicate',
  );
  assert.notEqual(
    k({ title: '제목' }),
    k(null, { title: '제목' }),
    'same text under another language',
  );
  // updates and requests without content have no key
  assert.equal(
    ops.duplicateKey({
      kind: 'post.save',
      postId: 'x',
      translations: { ko: { title: 'a' } },
    }),
    null,
  );
  assert.equal(ops.duplicateKey({ kind: 'post.delete', targets: [] }), null);
  assert.equal(k(null, null), null);
});

// ------------------------------------------------------------ duplicate escalation
test('same content within 24 hours goes to approval (duplicate_create) with the earlier work named', async () => {
  const s = setup();
  const first = await s.create();
  assert.equal(outcome(first), 'run');
  const second = await s.create();
  assert.equal(outcome(second), 'approve:duplicate_create');
  assert.equal(second.body.duplicates.length, 1);
  assert.equal(second.body.duplicates[0].operationId, first.body.operation.id);
  assert.equal(
    second.body.duplicates[0].postId,
    first.body.operation.resourceId,
  );
  assert.equal(s.store.posts.size, 1, 'nothing created yet');
  // the request carries no way to waive it
  const waived = await s.create(undefined, { allowDuplicate: true });
  assert.equal(waived.status, 400);
  assert.equal(
    JSON.stringify(second.body.duplicates).includes('같은 글'),
    false,
  );
  // the user approves: it runs
  const ok = await s.approve(second);
  assert.equal(ok.body.execution.status, 'SUCCEEDED');
  assert.equal(s.store.posts.size, 2);
});

test('same requestId resends replay; a different requestId with the same content escalates', async () => {
  const s = setup();
  const a = await s.create(undefined, {}, { requestId: 'req-fixed-01' });
  assert.equal(outcome(a), 'run');
  const again = await s.create(undefined, {}, { requestId: 'req-fixed-01' });
  assert.equal(again.status, 200);
  assert.equal(again.body.replayed, true);
  assert.equal(s.store.posts.size, 1);
  assert.equal(
    outcome(await s.create(undefined, {}, { requestId: 'req-fixed-02' })),
    'approve:duplicate_create',
  );
});

test('24-hour boundary: inside is a duplicate, exactly 24 hours later is not', async () => {
  const s = setup();
  await s.create();
  s.tick(DAY - 1);
  assert.equal(outcome(await s.create()), 'approve:duplicate_create');
  const s2 = setup();
  await s2.create();
  s2.tick(DAY);
  assert.equal(outcome(await s2.create()), 'run');
});

test('scope: per caller; different content, different language sets and updates are not duplicates', async () => {
  const s = setup();
  await s.create();
  assert.equal(
    outcome(await s.create(undefined, {}, { actor: 'agent:prod' })),
    'run',
    'other caller',
  );
  assert.equal(
    outcome(await s.create({ title: '다른 글', markdown: '본문' })),
    'run',
  );
  assert.equal(
    outcome(
      await s.create(
        { title: '같은 글', markdown: '본문' },
        {
          translations: {
            ko: { title: '같은 글', markdown: '본문' },
            en: { title: 'Same', markdown: 'body' },
          },
        },
      ),
    ),
    'run',
    'extra language',
  );
  const post = [...s.store.posts.values()][0];
  const edit = await s.submit({
    kind: 'post.save',
    postId: post.id,
    baseVersion: post.version,
    translations: { ko: { markdown: '새 본문' } },
  });
  assert.equal(outcome(edit), 'run', 'updates are not creations');
});

test('formatting that is not meaningful is normalized; code and indentation are kept', async () => {
  const s = setup();
  await s.create({
    title: '글',
    markdown: '```js\nif (a) {\n  b();\n}\n```\n',
  });
  assert.equal(
    outcome(
      await s.create({
        title: ' 글 ',
        markdown: '```js\r\nif (a) {\r\n  b();\r\n}\r\n```\r\n\r\n',
      }),
    ),
    'approve:duplicate_create',
  );
  assert.equal(
    outcome(
      await s.create({
        title: '글',
        markdown: '```js\nif (a) {\nb();\n}\n```',
      }),
    ),
    'run',
    'indentation differs',
  );
});

test('what counts as existing: edited stays, deleted does not, pending counts, closed does not', async () => {
  const s = setup();
  const first = await s.create();
  const post = s.store.posts.get(first.body.operation.resourceId);
  // edited later: the comparison is the content at creation time, so it still counts
  const edit = await s.submit({
    kind: 'post.save',
    postId: post.id,
    baseVersion: post.version,
    translations: { ko: { markdown: '바뀐 본문' } },
  });
  assert.equal(outcome(edit), 'run');
  const dup = await s.create();
  assert.equal(outcome(dup), 'approve:duplicate_create');
  // pending work counts too: a third request sees both the post and the pending one
  const third = await s.create();
  assert.equal(third.body.duplicates.length, 2);
  // cancelled pending work does not count; deleting the post removes the last one
  await s.cancel(dup.body.operation.id);
  await s.cancel(third.body.operation.id);
  s.store.posts.get(post.id).deleted = true;
  assert.equal(outcome(await s.create()), 'run');
});

test('approval reasons keep their order: policy, requested, then duplicate; duplicates never bypass limits', async () => {
  const s = setup();
  await s.create();
  const visible = await s.create(undefined, { isVisible: true });
  assert.equal(outcome(visible), 'approve:policy');
  const requested = await s.create(undefined, { requireApproval: true });
  assert.equal(outcome(requested), 'approve:requested');
  const draftOnly = await s.create(
    undefined,
    {},
    { scopes: new Set(['posts:read', 'posts:draft']) },
  );
  assert.equal(draftOnly.status, 403);
  assert.equal(draftOnly.body.error, 'forbidden_scope');
});

test('parallel identical creates: one runs, the rest wait for approval', async () => {
  const s = setup();
  const all = await Promise.all([s.create(), s.create(), s.create()]);
  assert.deepEqual(all.map(outcome).sort(), [
    'approve:duplicate_create',
    'approve:duplicate_create',
    'run',
  ]);
  assert.equal(s.store.posts.size, 1);
});

test('payload keeps a key, not the text; the 202 body shows ids only', async () => {
  const s = setup();
  await s.create({ title: '비밀스러운 제목', markdown: '비밀 본문' });
  const dup = await s.create({
    title: '비밀스러운 제목',
    markdown: '비밀 본문',
  });
  const row = s.store.ops.get(dup.body.operation.id);
  assert.match(row.payload.meta.dupKey, /^[0-9a-f]{64}$/);
  assert.equal(row.payload.meta.duplicateOf.length, 1);
  const wire = JSON.stringify([row.payload.meta, dup.body.duplicates]);
  assert.equal(wire.includes('비밀 본문'), false);
  assert.equal(dup.body.duplicates[0].title, undefined);
});

// ------------------------------------------------------------ pending duplicates at execution time
test('two pending duplicates: approving the first, then the second, runs once each; no endless re-asking', async () => {
  const s = setup();
  const a = await s.create(undefined, { requireApproval: true }); // pending, no duplicate yet
  const b = await s.create(); // sees a pending: duplicate_create, card records a
  assert.equal(outcome(b), 'approve:duplicate_create');
  assert.deepEqual(
    s.store.ops.get(b.body.operation.id).payload.meta.duplicateOf,
    [a.body.operation.id],
  );
  // approve b first: a is still pending, which the card already named
  assert.equal((await s.approve(b)).body.execution.status, 'SUCCEEDED');
  // a's card never showed b, which now exists: not run on the old approval
  const late = await s.approve(a);
  assert.equal(late.body.execution.status, 'STALE');
  assert.equal(late.body.execution.errorCode, 'duplicate_changed');
  assert.equal(s.store.posts.size, 1);
  // asking again shows the current duplicate on the new card; approving it runs once
  const again = await s.create(undefined, { requireApproval: true });
  assert.equal(again.status, 202);
  assert.ok(again.body.duplicates.length >= 1);
  assert.equal((await s.approve(again)).body.execution.status, 'SUCCEEDED');
  assert.equal(s.store.posts.size, 2);
  // ... and the same card is not asked about again for what it already showed
  const third = await s.create();
  assert.equal(third.status, 202);
  assert.equal((await s.approve(third)).body.execution.status, 'SUCCEEDED');
});

test('a card that already named the existing post runs after approval even if that post changes meanwhile', async () => {
  const s = setup();
  const first = await s.create();
  const dup = await s.create(); // card names first
  const post = s.store.posts.get(first.body.operation.resourceId);
  post.version += 1; // edited while waiting
  assert.equal((await s.approve(dup)).body.execution.status, 'SUCCEEDED');
  const dup2 = await s.create();
  s.store.posts.get(first.body.operation.resourceId).deleted = true; // deleted while waiting
  assert.equal((await s.approve(dup2)).body.execution.status, 'SUCCEEDED');
});

test('the execution-time check takes the caller lock, so another registration or approval cannot slip in between', async () => {
  const s = setup();
  const a = await s.create(undefined, { requireApproval: true });
  s.store.lockCalls.length = 0;
  await s.approve(a);
  assert.deepEqual(s.store.lockCalls, ['agent:dev']);
});

// ------------------------------------------------------------ status filter
test('list: status filter keeps old behaviour without it, validates input and exposes no secrets', async () => {
  const s = setup();
  const pend = await s.pendingDelete();
  const done = await s.pendingDelete();
  await s.approve(done.res);
  const dead = await s.pendingDelete();
  await s.cancel(dead.id);
  const q = async (query) => await s.service.list(new URLSearchParams(query));
  const all = await q('');
  assert.equal(all.body.operations.length, 3);
  const only = await q('status=PENDING_APPROVAL');
  assert.deepEqual(
    only.body.operations.map((o) => o.id),
    [pend.id],
  );
  const two = await q('status=CANCELLED,SUCCEEDED&limit=10');
  assert.equal(two.body.operations.length, 2);
  for (const bad of [
    'status=',
    'status=nope',
    'status=PENDING_APPROVAL,PENDING_APPROVAL',
    'status=A&status=B',
    'status=pending_approval',
    'x=1',
  ])
    assert.equal((await q(bad)).status, 400, bad);
  const seen = JSON.stringify([all.body, only.body, two.body, s.events]);
  for (const secret of [
    pend.nonce,
    done.nonce,
    dead.nonce,
    sha(pend.nonce),
    pend.res.body.approval.contentHash,
  ])
    assert.equal(seen.includes(secret), false, 'secret leaked');
  for (const op of all.body.operations) {
    assert.equal(op.approval, undefined);
    assert.equal(op.payload, undefined);
    assert.equal(op.approvalNonceHash, undefined);
    assert.equal(op.approverHash, undefined);
  }
});

test('list: only post work is listed, expired pending work is not shown as pending', async () => {
  const s = setup();
  const p = await s.pendingDelete();
  s.tick(16 * MIN);
  const pending = await s.service.list(
    new URLSearchParams('status=PENDING_APPROVAL'),
  );
  assert.equal(pending.body.operations.length, 0);
  const expired = await s.service.list(new URLSearchParams('status=EXPIRED'));
  assert.deepEqual(
    expired.body.operations.map((o) => o.id),
    [p.id],
  );
});

// ------------------------------------------------------------ store SQL
test('store SQL: duplicate lookup is scoped by caller and key, 24h in DB time, live posts only', async () => {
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
  await store.pgTx(client).findDuplicates({
    actor: 'agent:dev',
    dupKey: 'k'.repeat(64),
    lookbackMs: DAY,
    pending: true,
    limit: 20,
  });
  const { sql, values } = calls[0];
  assert.match(sql, /payload->'meta'->>'actor' = \$1::text/);
  assert.match(sql, /payload->'meta'->>'dupKey' = \$2::text/);
  assert.match(sql, /"createdAt" > now\(\) - make_interval/);
  assert.match(sql, /p\."deletedAt" IS NULL/);
  assert.match(
    sql,
    /status IN \('PENDING_APPROVAL', 'APPROVED'\) AND o\."expiresAt" > now\(\)/,
  );
  assert.match(sql, /action = 'CREATE'/);
  assert.doesNotMatch(sql, /payload->'request'|translations|body/i);
  assert.deepEqual(values, ['agent:dev', 'k'.repeat(64), DAY, true, 20]);
});

test('store SQL: list filters by status in the query, secrets are not selected differently', async () => {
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
  await store
    .pgTx(client)
    .list({ resourceId: null, statuses: ['PENDING_APPROVAL'], limit: 20 });
  assert.match(calls[0].sql, /status::text = ANY\(\$3::text\[\]\)/);
  assert.deepEqual(calls[0].values, [null, 20, ['PENDING_APPROVAL']]);
});

test('store SQL (M6.2): the reissue UPDATE needs the current nonce hash and only touches the nonce hash', async () => {
  const calls = [];
  const client = {
    query: async (sql, values = []) => {
      calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), values });
      return { rows: [] };
    },
  };
  const store = load('src/server/services/agent-operation-store.ts', {
    '@/server/services/agent-operations': svc,
  });
  await store
    .pgTx(client)
    .reissueNonce(
      '00000000-0000-4000-8000-000000000001',
      'c'.repeat(64),
      'n'.repeat(64),
    );
  const { sql, values } = calls[0];
  assert.match(
    sql,
    /status='PENDING_APPROVAL'.*"expiresAt" > now\(\) AND "approvalNonceHash"=\$3 RETURNING/,
  );
  assert.match(sql, /SET "approvalNonceHash"=\$2,"updatedAt"=now\(\)/);
  assert.deepEqual(values, [
    '00000000-0000-4000-8000-000000000001',
    'n'.repeat(64), // new
    'c'.repeat(64), // current
  ]);
});
