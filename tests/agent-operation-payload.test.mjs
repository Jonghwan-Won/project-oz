import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { load, memoryStore } from './agent-operation-helpers.mjs';

// Stored payload v2 (no Markdown original). Fake text only: random Hangul syllables from a fixed seed.
const APPROVER = '1234567';
const sha = (v) => createHash('sha256').update(v).digest('hex');
const svc = load('src/server/services/agent-operations.ts');
const ops = load('src/server/agent/post-operations.ts');
const WRITE = new Set(['posts:read', 'posts:draft', 'posts:write']);
const ACTOR = 'agent:dev';

function setup() {
  let clock = Date.parse('2026-12-18T09:00:00Z');
  const store = memoryStore(svc, { now: () => clock });
  let n = 0;
  const service = svc.createOperationService({
    store,
    approval: () => ({ approverSha256: sha(APPROVER) }),
    nonce: () => `nonce${String(++n).padStart(38, '0')}`,
  });
  return { store, service, tick: (ms) => (clock += ms) };
}

function fakeKorean(chars, seed = 42) {
  let a = seed;
  const rnd = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const words = Array.from({ length: 800 }, () =>
    Array.from({ length: 1 + Math.floor(rnd() * 4) }, () =>
      String.fromCharCode(0xac00 + Math.floor(rnd() * 11172)),
    ).join(''),
  );
  let out = '';
  let para = 0;
  while (out.length < chars) {
    let w = words[Math.floor(rnd() * 800)];
    if (rnd() < 0.01) w = `**${w}**`;
    else if (rnd() < 0.01) w = '`' + w + '`';
    out += w + ' ';
    if ((para += w.length + 1) > 280) {
      out = out.trimEnd() + '\n\n';
      para = 0;
    }
  }
  return out.slice(0, chars).replace(/(\*\*|`)[^*`\n]*$/, '');
}
function fakeDevlog(chars) {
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
const create = (requestId, translations, over = {}) => ({
  kind: 'post.save',
  source: 'telegram',
  requestId,
  category: 'DEV_LOG',
  translations,
  ...over,
});
const copy = (title, markdown) => ({ title, summary: '요약', markdown });
const stored = (store, res) => store.ops.get(res.body.operation.id);

test('payload v2 keeps the converted plan, the request hash and Markdown digests, not the original', async () => {
  const { store, service } = setup();
  const markdown = '## 제목\n\n본문 **강조**\n\n```ts\nconst a = 1;\n```';
  const body = create('req-payload-0001', { ko: copy('새 글', markdown) });
  const res = await service.submit(body, WRITE, ACTOR);
  assert.equal(res.status, 201);
  const { payload, contentHash } = stored(store, res);
  assert.equal(payload.v, 2);
  assert.equal(
    payload.requestHash,
    ops.hashOf(ops.parseOperationRequest(body)),
  );
  assert.deepEqual(payload.request.translations.ko.markdown, {
    sha256: sha(markdown),
    chars: [...markdown].length,
  });
  assert.equal(payload.request.translations.ko.title, '새 글');
  assert.equal(JSON.stringify(payload).includes(markdown), false);
  assert.equal(JSON.stringify(payload).includes('```'), false);
  assert.equal(
    payload.plan.form.translations.ko.body.content[0].type,
    'heading',
  );
  assert.equal(contentHash, ops.hashOf(payload));
});

test('same request is still recognized without the original: equal → replay, different Markdown → 409', async () => {
  const { store, service } = setup();
  const body = create('req-payload-0002', { ko: copy('글', '첫 본문') });
  assert.equal((await service.submit(body, WRITE, ACTOR)).status, 201);
  const again = await service.submit(structuredClone(body), WRITE, ACTOR);
  assert.equal(again.status, 200);
  assert.equal(again.body.replayed, true);
  const changed = await service.submit(
    create('req-payload-0002', { ko: copy('글', '첫 본문 ') }),
    WRITE,
    ACTOR,
  );
  assert.equal(changed.status, 409);
  assert.equal(changed.body.error, 'request_conflict');
  assert.equal(store.ops.size, 1);
  assert.equal(store.posts.size, 1);
});

test('approved work runs from the stored plan alone; tampering with the stored digest is refused', async () => {
  const { store, service } = setup();
  const res = await service.submit(
    create(
      'req-payload-0003',
      { ko: copy('공개 글', '## 소제목\n\n내용') },
      { isVisible: true },
    ),
    WRITE,
    ACTOR,
  );
  assert.equal(res.status, 202);
  const decide = (r) =>
    service.decide(r.body.operation.id, {
      decision: 'approve',
      nonce: r.body.approval.nonce,
      contentHash: r.body.approval.contentHash,
      approverId: APPROVER,
    });
  const done = await decide(res);
  assert.equal(done.body.execution.status, 'SUCCEEDED');
  const post = store.posts.get(stored(store, done).resourceId);
  assert.equal(post.isVisible, true);
  assert.equal(post.translations.ko.body.content[0].type, 'heading');

  const other = await service.submit(
    create(
      'req-payload-0004',
      { ko: copy('공개 글 2', '내용') },
      { isVisible: true },
    ),
    WRITE,
    ACTOR,
  );
  stored(store, other).payload.requestHash = 'f'.repeat(64);
  const refused = await decide(other);
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error, 'approval_mismatch');
  assert.equal(store.posts.size, 1);
});

test('rows in the earlier format ({ request, plan }) still replay, conflict and execute', async () => {
  const { store, service } = setup();
  const body = create(
    'req-legacy-0001',
    { ko: copy('예전 형식', '예전 본문') },
    { isVisible: true },
  );
  const request = ops.parseOperationRequest(body);
  const planned = ops.planPostOperation(
    request,
    ops.convertBodies(request),
    new Map(),
  );
  const payload = { request, plan: planned.plan };
  const row = await store.transaction((tx) =>
    tx.insert({
      source: 'telegram',
      requestId: 'req-legacy-0001',
      resourceId: null,
      action: 'CREATE',
      status: 'PENDING_APPROVAL',
      requiresApproval: true,
      payload,
      contentHash: ops.hashOf(payload),
      summary: planned.summary,
      baseVersion: null,
      resultVersion: null,
      beforeSnapshot: null,
      approvalNonceHash: sha('n'.repeat(43)),
      errorCode: null,
    }),
  );
  const replay = await service.submit(structuredClone(body), WRITE, ACTOR);
  assert.equal(replay.body.replayed, true);
  const conflict = await service.submit(
    create(
      'req-legacy-0001',
      { ko: copy('예전 형식', '다른 본문') },
      { isVisible: true },
    ),
    WRITE,
    ACTOR,
  );
  assert.equal(conflict.status, 409);
  const done = await service.decide(row.id, {
    decision: 'approve',
    nonce: 'n'.repeat(43),
    contentHash: row.contentHash,
    approverId: APPROVER,
  });
  assert.equal(done.body.execution.status, 'SUCCEEDED');
});

test('long Korean, code blocks and two languages fit; over the limit is refused before anything is written', async () => {
  const { store, service, tick } = setup();
  const cases = [
    ['ko-1k', { ko: copy('1천자', fakeKorean(1000, 1)) }],
    ['ko-10k', { ko: copy('1만자', fakeKorean(10000, 2)) }],
    ['ko-30k', { ko: copy('3만자', fakeKorean(30000, 3)) }],
    ['devlog-30k', { ko: copy('개발일지', fakeDevlog(30000)) }],
    [
      'bi-15k',
      {
        ko: copy('다국어', fakeKorean(15000, 4)),
        en: copy('Bilingual', fakeKorean(15000, 5)),
      },
    ],
  ];
  for (const [name, translations] of cases) {
    tick(11 * 60_000); // keep the no-approval window out of this test
    const res = await service.submit(
      create(`req-size-${name}`, translations),
      WRITE,
      ACTOR,
    );
    assert.equal(res.status, 201, name);
    const size = Buffer.byteLength(JSON.stringify(stored(store, res).payload));
    assert.ok(size <= svc.PAYLOAD_MAX_BYTES, `${name}: ${size}`);
  }
  // 3.7만자: the earlier format (original + plan) would exceed the payload limit; v2 stores it
  const md = fakeKorean(37000, 6);
  const request = ops.parseOperationRequest(
    create('x-00000000', { ko: copy('긴 글', md) }),
  );
  const plan = ops.planPostOperation(
    request,
    ops.convertBodies(request),
    new Map(),
  ).plan;
  assert.ok(
    Buffer.byteLength(JSON.stringify({ request, plan })) >
      svc.PAYLOAD_MAX_BYTES,
  );
  tick(11 * 60_000);
  assert.equal(
    (
      await service.submit(
        create('req-size-37k', { ko: copy('긴 글', md) }),
        WRITE,
        ACTOR,
      )
    ).status,
    201,
  );
  // two long languages together exceed the stored payload limit → 413, nothing written
  const before = { ops: store.ops.size, posts: store.posts.size };
  const big = await service.submit(
    create('req-size-too-big', {
      ko: copy('너무 큼', fakeKorean(50000, 7)),
      en: copy('Too big', fakeKorean(50000, 8)),
    }),
    WRITE,
    ACTOR,
  );
  assert.equal(big.status, 413);
  assert.equal(big.body.error, 'payload_too_large');
  assert.deepEqual({ ops: store.ops.size, posts: store.posts.size }, before);
});
