// M5 API smoke runner against the local DEV server (real DB through the app).
// Usage (Mac SSH terminal, in ~/workspace/project-oz):
//   node scripts/agent-operation/m5/smoke.mjs new                       → prints a run ID
//   node scripts/agent-operation/m5/smoke.mjs <stage> --run <runId>     → one stage
//   stages: regress | private | approval | expiry | concurrency | restore | long | cleanup | status
//   options: --category DEV_LOG --move-category TECH (must exist in the dev DB)
//
// Rules
// - Tokens come from the private tokens file and go only into Authorization headers.
// - Output is test name, expected, actual, PASS/FAIL; no post text, tokens, nonces or hashes.
// - Only posts created in this run (recorded in <state>/runs/<runId>.json, or found by the
//   run marker in their title) can be changed; anything else is refused before a request.
// - Requests are paced (about 1 per second) and concurrency tests send at most 2 at once.
// - A failing check stops the stage. `cleanup` finds this run's posts and pending work again,
//   even after an interruption, cancels pending work and soft-deletes the posts.
// - No permanent delete, no TRUNCATE, nothing touches AgentOperation history directly.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  BASE_URL,
  STATE_DIR,
  Stop,
  assertLoopback,
  fakeDevlog,
  fakeKorean,
  privateDir,
  readPrivate,
  readTokens,
  safe,
  writeAtomic,
  writeNew,
} from './common.mjs';

const MIN = 60_000;
const WINDOW_MS = 10 * MIN;
const MAX_TARGETS = 3;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RUN_ID = /^m5-\d{12}-[0-9a-f]{4}$/;
export const STAGES = [
  'regress',
  'private',
  'approval',
  'expiry',
  'concurrency',
  'restore',
  'long',
  'cleanup',
  'status',
];

export class CheckFailed extends Error {}
export class Wait extends Error {
  constructor(seconds, why) {
    super(why);
    this.seconds = seconds;
  }
}

export function newRunId(date = new Date(), random = randomBytes) {
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}${p(date.getHours())}${p(date.getMinutes())}`;
  return `m5-${stamp}-${random(2).toString('hex')}`;
}

export function createRunState(stateDir, runId, now = new Date()) {
  const dir = privateDir(path.join(privateDir(stateDir), 'runs'));
  writeNew(
    path.join(dir, `${runId}.json`),
    `${JSON.stringify({ runId, createdAt: now.toISOString(), posts: {}, ops: {}, expiry: null }, null, 2)}\n`,
  );
}

export function createSmoke({
  runId,
  stateDir = STATE_DIR,
  base = BASE_URL,
  tokens = readTokens(stateDir),
  fetchImpl = fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = Date.now,
  paceMs = 1100,
  say = (s) => console.log(s),
  category = 'DEV_LOG',
  moveCategory = 'TECH',
} = {}) {
  if (!RUN_ID.test(runId ?? ''))
    throw new Stop('run', 'missing or malformed --run <runId>');
  base = assertLoopback(base);
  if (category === moveCategory)
    throw new Stop('category', 'move category must differ');
  const runsDir = privateDir(path.join(privateDir(stateDir), 'runs'));
  const runFile = path.join(runsDir, `${runId}.json`);
  const state = JSON.parse(readPrivate(runFile, 'run'));
  const logFile = path.join(runsDir, `${runId}.log`);
  const save = () =>
    writeAtomic(runFile, `${JSON.stringify(state, null, 2)}\n`);
  const marker = `[M5 ${runId}]`;
  let stage = '';
  let seq = 0;
  let last = 0;
  const results = [];

  const emit = (line) => {
    const clean = safe(line);
    say(clean);
    fs.appendFileSync(logFile, `${new Date(now()).toISOString()} ${clean}\n`, {
      mode: 0o600,
    });
  };
  const fmt = (v) => (typeof v === 'string' ? v : JSON.stringify(v));
  /** One check. Values are statuses, codes, booleans and counts only. */
  function check(name, expected, actual, ok = fmt(expected) === fmt(actual)) {
    results.push({ stage, name, ok });
    emit(
      `${ok ? 'PASS' : 'FAIL'} ${stage}/${name} | expected=${fmt(expected)} | actual=${fmt(actual)}`,
    );
    if (!ok) throw new CheckFailed(`${stage}/${name}`);
    return actual;
  }

  // ------------------------------------------------------------ HTTP
  async function call(
    method,
    p,
    { auth = 'general', body, headers = {} } = {},
  ) {
    const wait = last + paceMs - now();
    if (wait > 0) await sleep(wait);
    last = now();
    const h = { ...headers };
    if (auth === 'general') h.authorization = `Bearer ${tokens.general}`;
    if (auth === 'approval') h.authorization = `Bearer ${tokens.approval}`;
    if (body !== undefined) h['content-type'] = 'application/json';
    const res = await fetchImpl(base + p, {
      method,
      headers: h,
      body:
        body === undefined
          ? undefined
          : typeof body === 'string'
            ? body
            : JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return {
      status: res.status,
      json,
      date: Date.parse(res.headers.get('date') ?? ''),
    };
  }
  const both = (a, b) => Promise.all([a(), b()]); // the only place with two requests at once

  // ------------------------------------------------------------ ownership
  const owned = (id) =>
    typeof id === 'string' && Object.hasOwn(state.posts, id);
  function assertOwned(ids) {
    for (const id of ids)
      if (!owned(id))
        throw new Stop(
          'not_owned',
          'refusing to touch a post that this run did not create',
        );
  }
  const rid = (step) => `${runId}-${step}-${++seq}`.slice(0, 100);
  const title = (label) => `${marker} ${label}`;
  function record(res, step) {
    const op = res.json?.operation;
    if (op?.id && UUID.test(op.id)) {
      state.ops[op.id] = { step, requestId: op.requestId, status: op.status };
      if (op.action === 'CREATE' && op.status === 'SUCCEEDED' && op.resourceId)
        state.posts[op.resourceId] = { step };
      save();
    }
    return res;
  }

  /** POST /api/agent/operations. Every target is checked against this run's posts first. */
  async function submit(body, step) {
    if (body.postId) assertOwned([body.postId]);
    if (body.targets) assertOwned(body.targets.map((t) => t.postId));
    const full = {
      source: 'cli',
      requestId: body.requestId ?? rid(step),
      ...body,
    };
    return record(
      await call('POST', '/api/agent/operations', { body: full }),
      step,
    );
  }
  /** A full create body with its own request ID, so it can be sent again byte for byte. */
  const createBody = (label, step, over = {}) => {
    const requestId = rid(step);
    return {
      kind: 'post.save',
      requestId,
      groupId: `${requestId}-g`,
      category,
      translations: {
        ko: {
          title: title(label),
          summary: 'M5 smoke',
          markdown: `${label} 본문`,
        },
      },
      ...over,
    };
  };
  const create = (label, step, over = {}) =>
    submit(createBody(label, step, over), step);
  const decide = (res, decision, over = {}) =>
    call('POST', `/api/agent/approvals/${res.json.operation.id}`, {
      auth: 'approval',
      body: {
        decision,
        nonce: res.json.approval.nonce,
        contentHash: res.json.approval.contentHash,
        approverId: tokens.approverId,
        ...over,
      },
    });
  // 재발급은 지금 유효한 nonce를 함께 보내야 한다 (M6.2). nonce를 빼면 400, 틀리면 403이다.
  const reissue = (opId, nonce) =>
    call('POST', `/api/agent/approvals/${opId}/reissue`, {
      auth: 'approval',
      body: { approverId: tokens.approverId, ...(nonce ? { nonce } : {}) },
    });
  // 취소는 nonce 없이 승인 전용 토큰과 승인자만으로 한다 (M6.2).
  const cancelById = (opId) =>
    call('POST', `/api/agent/approvals/${opId}`, {
      auth: 'approval',
      body: { decision: 'cancel', approverId: tokens.approverId },
    });
  const getPost = async (id) => {
    const r = await call('GET', `/api/agent/posts/${id}`);
    return { status: r.status, post: r.json };
  };
  const getOp = async (id) =>
    (await call('GET', `/api/agent/operations/${id}`)).json?.operation;
  const searchCount = async (label) =>
    (
      await call(
        'GET',
        `/api/agent/posts?q=${encodeURIComponent(title(label))}&limit=100`,
      )
    ).json?.total;
  const outcome = (r) =>
    r.status === 201
      ? 'run'
      : r.status === 202
        ? `approve:${r.json?.operation?.approvalReason}`
        : `${r.status}:${r.json?.error}`;

  /** Live posts whose title starts with this run's marker (a quote elsewhere in a title is not enough). */
  async function markedPosts() {
    const r = await call(
      'GET',
      `/api/agent/posts?q=${encodeURIComponent(marker)}&limit=100`,
    );
    if (r.status !== 200)
      throw new Stop('search', `post search unavailable (${r.status})`);
    return (r.json?.posts ?? [])
      .filter(
        (p) =>
          UUID.test(p.id) &&
          Object.values(p.translations ?? {}).some((t) =>
            t?.title?.startsWith(marker),
          ),
      )
      .map((p) => p.id);
  }

  /** Distinct targets changed without approval in the last 10 minutes (server clock). */
  async function windowUse() {
    const r = await call('GET', '/api/agent/operations?limit=100');
    if (r.status !== 200 || !Array.isArray(r.json?.operations))
      throw new Stop('history', `history unavailable (${r.status})`);
    const at = Number.isFinite(r.date) ? r.date : now();
    const latest = new Map();
    for (const o of r.json.operations)
      if (!o.requiresApproval && o.status === 'SUCCEEDED' && o.resourceId) {
        const t = Date.parse(o.createdAt);
        if (t > at - WINDOW_MS - 2000)
          latest.set(o.resourceId, Math.max(latest.get(o.resourceId) ?? 0, t));
      }
    const free = [...latest.values()].sort((a, b) => a - b);
    const oldest = Math.min(
      ...r.json.operations.map((o) => Date.parse(o.createdAt)),
    );
    return {
      used: latest.size,
      secondsUntil: (n) =>
        n <= 0 ? 0 : Math.ceil((free[n - 1] + WINDOW_MS + 3000 - at) / 1000),
      // 100 rows that all fall inside the window: older targets may be missing from the count
      full: r.json.operations.length >= 100 && oldest > at - WINDOW_MS - 2000,
    };
  }
  async function needBudget(targets, { exact = false } = {}) {
    const w = await windowUse();
    const over = exact ? w.used : w.used + targets - MAX_TARGETS;
    if (w.full)
      throw new Wait(WINDOW_MS / 1000, 'history too long to count; wait');
    if (over > 0)
      throw new Wait(
        w.secondsUntil(exact ? w.used : over),
        `the 10-minute window still holds ${w.used} target(s); this stage needs ${exact ? 'an empty window' : `${targets} free`}`,
      );
  }

  // ------------------------------------------------------------ stages
  const stages = {
    async regress() {
      const list = await call('GET', '/api/agent/posts?limit=1');
      check('list posts', 200, list.status);
      check(
        'list shape',
        true,
        typeof list.json?.total === 'number' &&
          Array.isArray(list.json?.posts) &&
          list.json.posts.every(
            (p) =>
              UUID.test(p.id) &&
              'version' in p &&
              'isVisible' in p &&
              'translations' in p,
          ),
      );
      check(
        'unknown post',
        404,
        (
          await call(
            'GET',
            '/api/agent/posts/00000000-0000-4000-8000-000000000000',
          )
        ).status,
      );
      check(
        'invalid query',
        400,
        (await call('GET', '/api/agent/posts?limit=999')).status,
      );
      check(
        'proxied request refused',
        404,
        (
          await call('GET', '/api/agent/posts?limit=1', {
            headers: { 'x-forwarded-for': '203.0.113.9' },
          })
        ).status,
      );
      check(
        'no token',
        401,
        (await call('GET', '/api/agent/posts?limit=1', { auth: 'none' }))
          .status,
      );
      check(
        'general token cannot approve',
        401,
        (
          await call(
            'POST',
            '/api/agent/approvals/00000000-0000-4000-8000-000000000000',
            {
              body: { decision: 'cancel' },
            },
          )
        ).status,
      );
      check(
        'approval token cannot submit',
        401,
        (
          await call('POST', '/api/agent/operations', {
            auth: 'approval',
            body: {},
          })
        ).status,
      );
      const hist = await call('GET', '/api/agent/operations?limit=5');
      check(
        'history',
        [200, true],
        [hist.status, Array.isArray(hist.json?.operations)],
      );
      check(
        'unknown operation',
        404,
        (
          await call(
            'GET',
            '/api/agent/operations/00000000-0000-4000-8000-000000000000',
          )
        ).status,
      );
      const broken = await call('POST', '/api/agent/operations', { body: '{' });
      check(
        'invalid JSON body',
        [400, 'invalid_json'],
        [broken.status, broken.json?.error],
      );
    },

    async private() {
      await needBudget(1);
      const first = createBody('P1', 'private');
      const c = await submit(first, 'private');
      const op = c.json?.operation;
      check(
        'create private',
        ['run', 'SUCCEEDED', 'CREATE', false, null, 1],
        [
          outcome(c),
          op?.status,
          op?.action,
          op?.requiresApproval,
          op?.approvalReason,
          op?.resultVersion,
        ],
      );
      const id = op.resourceId;
      let g = await getPost(id);
      check(
        'created post',
        [200, false, 1, category, true],
        [
          g.status,
          g.post?.isVisible,
          g.post?.version,
          g.post?.category,
          g.post?.translations?.ko?.title === title('P1'),
        ],
      );
      const again = await submit(structuredClone(first), 'private');
      check(
        'resend same request',
        [200, true, op.id],
        [again.status, again.json?.replayed, again.json?.operation?.id],
      );
      check('no duplicate post', 1, await searchCount('P1'));
      const edit = await submit(
        {
          kind: 'post.save',
          postId: id,
          baseVersion: 1,
          groupId: `${runId}-private-e`,
          translations: { ko: { markdown: 'P1 수정 본문' } },
        },
        'private',
      );
      check(
        'edit private',
        ['run', 'UPDATE', 2],
        [
          outcome(edit),
          edit.json?.operation?.action,
          edit.json?.operation?.resultVersion,
        ],
      );
      const move = await submit(
        {
          kind: 'post.save',
          postId: id,
          baseVersion: 2,
          groupId: `${runId}-private-m`,
          category: moveCategory,
        },
        'private',
      );
      check(
        'move category',
        ['run', 'MOVE', 3],
        [
          outcome(move),
          move.json?.operation?.action,
          move.json?.operation?.resultVersion,
        ],
      );
      g = await getPost(id);
      check(
        'after move',
        [3, moveCategory, false],
        [g.post?.version, g.post?.category, g.post?.isVisible],
      );
      check(
        'no change',
        '422:no_change',
        outcome(
          await submit(
            {
              kind: 'post.save',
              postId: id,
              baseVersion: 3,
              category: moveCategory,
            },
            'private',
          ),
        ),
      );
      check(
        'old version',
        '409:version_conflict',
        outcome(
          await submit(
            {
              kind: 'post.save',
              postId: id,
              baseVersion: 1,
              translations: { ko: { markdown: '옛 버전' } },
            },
            'private',
          ),
        ),
      );
      const bad = await submit(
        {
          kind: 'post.save',
          postId: id,
          baseVersion: 3,
          translations: { ko: { markdown: '<div>raw html</div>' } },
        },
        'private',
      );
      check(
        'unsupported markdown',
        ['422:unsupported_markdown', true],
        [
          outcome(bad),
          Array.isArray(bad.json?.issues) &&
            bad.json.issues.length > 0 &&
            'line' in bad.json.issues[0],
        ],
      );
      g = await getPost(id);
      check('rejected requests changed nothing', 3, g.post?.version);
      const hist = await call('GET', `/api/agent/operations?resourceId=${id}`);
      const ops = hist.json?.operations ?? [];
      check(
        'history for the post',
        [3, true, false],
        [
          ops.length,
          ops.every((o) => o.status === 'SUCCEEDED'),
          ops.some((o) => o.requiresApproval),
        ],
      );
      check(
        'history hides secrets',
        false,
        ops.some(
          (o) =>
            'payload' in o || 'approvalNonceHash' in o || 'contentHash' in o,
        ),
      );
    },

    async approval() {
      await needBudget(1);
      const c = await create('P2', 'approval');
      check('create P2', 'run', outcome(c));
      const id = c.json.operation.resourceId;
      let version = 1;
      const publish = (v) =>
        submit(
          {
            kind: 'post.save',
            postId: id,
            baseVersion: v,
            groupId: `${runId}-approval-${seq + 1}`,
            isVisible: true,
          },
          'approval',
        );
      const hide = (v) =>
        submit(
          {
            kind: 'post.unpublish',
            groupId: `${runId}-approval-${seq + 1}`,
            targets: [{ postId: id, baseVersion: v }],
          },
          'approval',
        );
      const state2 = async () => {
        const g = await getPost(id);
        return [g.post?.version, g.post?.isVisible];
      };

      // (a) approve
      const a = await publish(version);
      check(
        'publish needs approval',
        ['approve:policy', 'PENDING_APPROVAL', true, true],
        [
          outcome(a),
          a.json?.operation?.status,
          /^[A-Za-z0-9_-]{43}$/.test(a.json?.approval?.nonce ?? ''),
          /^[0-9a-f]{64}$/.test(a.json?.approval?.contentHash ?? ''),
        ],
      );
      check('nothing written before approval', [1, false], await state2());
      const view = await getOp(a.json.operation.id);
      check(
        'pending view has no secrets',
        ['PENDING_APPROVAL', false],
        [
          view?.status,
          Object.keys(view ?? {}).some((k) => /nonce|hash|payload/i.test(k)),
        ],
      );
      check(
        'wrong approver',
        '403:approver_mismatch',
        outcome(
          await decide(a, 'approve', {
            approverId:
              '900000000001' === tokens.approverId
                ? '900000000002'
                : '900000000001',
          }),
        ),
      );
      const ok = await decide(a, 'approve');
      check(
        'approve executes',
        [200, 'APPROVED', 'SUCCEEDED', 2],
        [
          ok.status,
          ok.json?.approval?.status,
          ok.json?.execution?.status,
          ok.json?.execution?.resultVersion,
        ],
      );
      check('post public after approval', [2, true], await state2());
      const h = await hide(2);
      check(
        'hide public post',
        ['run', 'UNPUBLISH'],
        [outcome(h), h.json?.operation?.action],
      );
      version = 3;
      check('hidden again', [3, false], await state2());

      // (b) cancel
      const b = await publish(version);
      const cancel = await decide(b, 'cancel');
      check(
        'cancel',
        [200, 'CANCELLED'],
        [cancel.status, cancel.json?.approval?.status],
      );
      const late = await decide(b, 'approve');
      check(
        'approve after cancel does nothing',
        ['ALREADY_DECIDED', 'CANCELLED'],
        [late.json?.approval?.status, late.json?.execution?.status],
      );
      check('unchanged after cancel', [3, false], await state2());

      // (c) STALE: the target changes while approval is pending
      const s = await publish(version);
      const edit = await submit(
        {
          kind: 'post.save',
          postId: id,
          baseVersion: version,
          groupId: `${runId}-approval-s`,
          translations: { ko: { markdown: 'P2 수정' } },
        },
        'approval',
      );
      check('edit while pending', 'run', outcome(edit));
      version = 4;
      const stale = await decide(s, 'approve');
      check(
        'approve a changed target',
        ['APPROVED', 'STALE', 'target_changed'],
        [
          stale.json?.approval?.status,
          stale.json?.execution?.status,
          stale.json?.execution?.errorCode,
        ],
      );
      check('stale did not publish', [4, false], await state2());

      // (d) reissue
      const d = await publish(version);
      check(
        'reissue without the current value',
        '400:invalid_request',
        outcome(await reissue(d.json.operation.id)),
      );
      check(
        'reissue with a wrong value',
        '403:approval_mismatch',
        outcome(await reissue(d.json.operation.id, 'z'.repeat(43))),
      );
      const re = await reissue(d.json.operation.id, d.json.approval.nonce);
      check(
        'reissue',
        [200, true, true, true],
        [
          re.status,
          re.json?.approval?.nonce !== d.json.approval.nonce,
          re.json?.approval?.contentHash === d.json.approval.contentHash,
          re.json?.approval?.expiresAt === d.json.approval.expiresAt,
        ],
      );
      check(
        'still pending after reissue',
        'PENDING_APPROVAL',
        (await getOp(d.json.operation.id))?.status,
      );
      check(
        'reissue again within 30s',
        '429:reissue_too_soon',
        outcome(await reissue(d.json.operation.id, re.json.approval.nonce)),
      );
      check(
        'old approval value is dead',
        '403:approval_mismatch',
        outcome(await decide(d, 'approve')),
      );
      check('unchanged after old value', [4, false], await state2());
      const fresh = await decide(
        { json: { operation: d.json.operation, approval: re.json.approval } },
        'approve',
      );
      check(
        'new approval value works',
        ['APPROVED', 'SUCCEEDED', 5],
        [
          fresh.json?.approval?.status,
          fresh.json?.execution?.status,
          fresh.json?.execution?.resultVersion,
        ],
      );
      check(
        'reissue a decided operation',
        '409:already_decided',
        outcome(await reissue(a.json.operation.id, a.json.approval.nonce)),
      );
      check('hide again', 'run', outcome(await hide(5)));
      version = 6;

      // (e) approve and reissue at the same time, twice
      for (const trial of [1, 2]) {
        const e = await publish(version);
        const [ap, rs] = await both(
          () => decide(e, 'approve'),
          () => reissue(e.json.operation.id, e.json.approval.nonce),
        );
        const approvedFirst =
          ap.status === 200 &&
          ap.json?.execution?.status === 'SUCCEEDED' &&
          rs.status === 409;
        const reissuedFirst = rs.status === 200 && ap.status === 403;
        check(
          `race ${trial}: one consistent winner`,
          true,
          approvedFirst !== reissuedFirst && (approvedFirst || reissuedFirst),
        );
        if (approvedFirst) {
          check(
            `race ${trial}: executed once`,
            [version + 1, true],
            await state2(),
          );
          check(`race ${trial}: hide`, 'run', outcome(await hide(version + 1)));
          version += 2;
        } else {
          check(
            `race ${trial}: still pending`,
            'PENDING_APPROVAL',
            (await getOp(e.json.operation.id))?.status,
          );
          const cx = await decide(
            {
              json: { operation: e.json.operation, approval: rs.json.approval },
            },
            'cancel',
          );
          check(
            `race ${trial}: cancel with the new value`,
            'CANCELLED',
            cx.json?.approval?.status,
          );
          check(`race ${trial}: unchanged`, [version, false], await state2());
        }
      }

      // (f) leave one pending to expire; checked by the `expiry` stage after 15 minutes
      const f = await publish(version);
      check(
        'pending left for expiry',
        'PENDING_APPROVAL',
        f.json?.operation?.status,
      );
      state.expiry = {
        opId: f.json.operation.id,
        postId: id,
        version,
        expiresAt: f.json.approval.expiresAt,
      };
      save();
      emit(
        `INFO approval: run the expiry stage after ${f.json.approval.expiresAt}`,
      );
    },

    async expiry() {
      if (!state.expiry)
        throw new Stop('expiry', 'run the approval stage first');
      const due = Date.parse(state.expiry.expiresAt) - now();
      if (due > -5000)
        throw new Wait(
          Math.ceil((due + 5000) / 1000),
          'the pending approval has not expired yet',
        );
      check('expired', 'EXPIRED', (await getOp(state.expiry.opId))?.status);
      check(
        'cancel after expiry',
        '410:expired',
        outcome(await cancelById(state.expiry.opId)),
      );
      check(
        'reissue with an unknown value (the value is not kept)',
        '403:approval_mismatch',
        outcome(await reissue(state.expiry.opId, 'z'.repeat(43))),
      );
      const g = await getPost(state.expiry.postId);
      check(
        'expired work changed nothing',
        [state.expiry.version, false],
        [g.post?.version, g.post?.isVisible],
      );
    },

    async concurrency() {
      await needBudget(MAX_TARGETS, { exact: true });
      // same request again
      const b1 = createBody('C1', 'cc');
      const c1 = await submit(b1, 'concurrency');
      check('create C1', 'run', outcome(c1));
      const again = await submit(structuredClone(b1), 'concurrency');
      check(
        'resend',
        [200, true, c1.json.operation.id],
        [again.status, again.json?.replayed, again.json?.operation?.id],
      );
      const other = await submit(
        {
          ...b1,
          translations: {
            ko: { title: title('C1-other'), markdown: '다른 내용' },
          },
        },
        'concurrency',
      );
      check(
        'same request ID, different content',
        '409:request_conflict',
        outcome(other),
      );
      check('one C1 post', 1, await searchCount('C1'));
      // the same request twice at the same moment
      const b2 = createBody('C2', 'cc');
      const [x, y] = await both(
        () => submit(structuredClone(b2), 'concurrency'),
        () => submit(structuredClone(b2), 'concurrency'),
      );
      check(
        'parallel duplicates',
        [[200, 201], true, true],
        [
          [x.status, y.status].sort(),
          x.json?.operation?.id === y.json?.operation?.id,
          !!(x.json?.replayed || y.json?.replayed),
        ],
      );
      check('one C2 post', 1, await searchCount('C2'));
      // execution failure is recorded and rolled back
      const f = await create('F1', 'concurrency', {
        category: 'M5_NO_SUCH_CATEGORY',
      });
      check(
        'failed execution',
        ['400:post_rejected', 'FAILED', null],
        [
          outcome(f),
          f.json?.operation?.status,
          f.json?.operation?.resourceId ?? null,
        ],
      );
      check('failed create left no post', 0, await searchCount('F1'));
      // two different targets of one group at the same moment
      const ids = [
        c1.json.operation.resourceId,
        (x.json ?? y.json).operation.resourceId,
      ];
      const edit = (pid) =>
        submit(
          {
            kind: 'post.save',
            postId: pid,
            baseVersion: 1,
            groupId: `${runId}-cc-group`,
            translations: { ko: { markdown: '동시 수정' } },
          },
          'concurrency',
        );
      const [e1, e2] = await both(
        () => edit(ids[0]),
        () => edit(ids[1]),
      );
      check(
        'one group, two targets at once',
        ['approve:group_multi_target', 'run'],
        [outcome(e1), outcome(e2)].sort(),
      );
      const pending = [e1, e2].find((r) => r.status === 202);
      check(
        'cancel the escalated edit',
        'CANCELLED',
        (await decide(pending, 'cancel')).json?.approval?.status,
      );
      // the 10-minute window: third target runs, fourth needs approval
      check('third target', 'run', outcome(await create('C3', 'concurrency')));
      const fourth = await create('C4', 'concurrency');
      check('fourth target', 'approve:window_limit', outcome(fourth));
      check(
        'cancel the fourth',
        'CANCELLED',
        (await decide(fourth, 'cancel')).json?.approval?.status,
      );
      check('no C4 post', 0, await searchCount('C4'));
      emit(
        'INFO concurrency: the lock timeout test runs from dbcheck.mjs lock-test',
      );
    },

    async restore() {
      await needBudget(1);
      const c = await create('R1', 'restore');
      check('create R1', 'run', outcome(c));
      const id = c.json.operation.resourceId;
      const del = await submit(
        { kind: 'post.delete', targets: [{ postId: id, baseVersion: 1 }] },
        'restore',
      );
      check('delete needs approval', 'approve:policy', outcome(del));
      const ok = await decide(del, 'approve');
      check(
        'soft delete',
        ['SUCCEEDED', 2],
        [ok.json?.execution?.status, ok.json?.execution?.resultVersion],
      );
      check(
        'deleted post is hidden from reads',
        404,
        (await getPost(id)).status,
      );
      const back = await submit(
        { kind: 'post.restore', targets: [{ postId: id, baseVersion: 2 }] },
        'restore',
      );
      check(
        'restore',
        ['run', 'RESTORE', 3],
        [
          outcome(back),
          back.json?.operation?.action,
          back.json?.operation?.resultVersion,
        ],
      );
      const g = await getPost(id);
      check(
        'restored as private',
        [200, false, 3],
        [g.status, g.post?.isVisible, g.post?.version],
      );
    },

    async long() {
      const cases = [
        ['L1', { ko: fakeKorean(30000, 11) }],
        ['L2', { ko: fakeDevlog(30000) }],
        ['L3', { ko: fakeKorean(15000, 12), en: fakeKorean(15000, 13) }],
      ];
      for (const [label, md] of cases) {
        const translations = Object.fromEntries(
          Object.entries(md).map(([loc, text]) => [
            loc,
            {
              title: title(`${label} ${loc}`),
              summary: 'M5 smoke',
              markdown: text,
            },
          ]),
        );
        const r = await submit(
          {
            kind: 'post.save',
            groupId: `${runId}-long-${label}`,
            category,
            requireApproval: true,
            translations,
          },
          'long',
        );
        check(`${label} registered`, 'approve:requested', outcome(r));
        const ok = await decide(r, 'approve');
        check(
          `${label} stored`,
          ['SUCCEEDED', 1],
          [ok.json?.execution?.status, ok.json?.execution?.resultVersion],
        );
        const id = ok.json?.operation?.resourceId;
        if (id) state.posts[id] = { step: 'long' };
        save();
        const g = await getPost(id);
        check(
          `${label} readable`,
          [200, false, true],
          [
            g.status,
            g.post?.isVisible,
            Object.entries(md).every(
              ([loc]) =>
                g.post?.translations?.[loc]?.title ===
                  title(`${label} ${loc}`) &&
                g.post?.translations?.[loc]?.body?.type === 'doc' &&
                (g.post?.translations?.[loc]?.body?.content?.length ?? 0) > 0,
            ),
          ],
        );
      }
      const big = {
        ko: { title: title('L4 ko'), markdown: fakeKorean(45000, 14) },
        en: { title: title('L4 en'), markdown: fakeKorean(45000, 15) },
      };
      const body = {
        kind: 'post.save',
        source: 'cli',
        requestId: rid('long'),
        category,
        requireApproval: true,
        translations: big,
      };
      check(
        'L4 request fits the route limit',
        true,
        Buffer.byteLength(JSON.stringify(body)) < 250_000,
      );
      const r = await submit(body, 'long');
      check('L4 over the stored limit', '413:payload_too_large', outcome(r));
      check('L4 left nothing', 0, await searchCount('L4'));
    },

    async cleanup() {
      // find this run's posts again (state + run marker) and its unfinished work (request ID prefix)
      for (const id of await markedPosts())
        state.posts[id] ??= { step: 'found' };
      save();
      const hist = await call('GET', '/api/agent/operations?limit=100');
      const pending = (hist.json?.operations ?? []).filter(
        (o) =>
          o.requestId?.startsWith(`${runId}-`) &&
          o.status === 'PENDING_APPROVAL',
      );
      for (const o of pending) {
        const r = await cancelById(o.id);
        if (r.status === 200) {
          check(
            `cancel pending ${o.id.slice(0, 8)}`,
            'CANCELLED',
            r.json?.approval?.status,
          );
        } else
          check(
            `pending ${o.id.slice(0, 8)} closed meanwhile`,
            true,
            [409, 410].includes(r.status),
          );
      }
      const live = [];
      for (const id of Object.keys(state.posts)) {
        const g = await getPost(id);
        if (g.status === 200)
          live.push({ postId: id, baseVersion: g.post.version });
      }
      for (let i = 0; i < live.length; i += 20) {
        const chunk = live.slice(i, i + 20);
        const d = await submit(
          { kind: 'post.delete', targets: chunk },
          'cleanup',
        );
        check(`delete ${chunk.length} post(s)`, 'approve:policy', outcome(d));
        const ok = await decide(d, 'approve');
        check(
          `deleted ${chunk.length} post(s)`,
          'SUCCEEDED',
          ok.json?.execution?.status,
        );
      }
      let left = 0;
      for (const id of Object.keys(state.posts))
        if ((await getPost(id)).status !== 404) left++;
      check('no test post left', 0, left);
      check('nothing found by the run marker', 0, (await markedPosts()).length);
      const after = await call('GET', '/api/agent/operations?limit=100');
      check(
        'no pending work of this run',
        0,
        (after.json?.operations ?? []).filter(
          (o) =>
            o.requestId?.startsWith(`${runId}-`) &&
            ['PENDING_APPROVAL', 'APPROVED'].includes(o.status),
        ).length,
      );
    },

    async status() {
      let live = 0;
      for (const id of Object.keys(state.posts))
        if ((await getPost(id)).status === 200) live++;
      const hist = await call('GET', '/api/agent/operations?limit=100');
      const mine = (hist.json?.operations ?? []).filter((o) =>
        o.requestId?.startsWith(`${runId}-`),
      );
      const by = {};
      for (const o of mine) by[o.status] = (by[o.status] ?? 0) + 1;
      const w = await windowUse();
      emit(
        `INFO status: posts recorded=${Object.keys(state.posts).length} live=${live}; operations ${JSON.stringify(by)}; window targets=${w.used}`,
      );
    },
  };

  async function run(name) {
    if (!STAGES.includes(name))
      throw new Stop('stage', `unknown stage ${name}`);
    stage = name;
    emit(`START ${name} run=${runId}`);
    try {
      await stages[name]();
      emit(
        `DONE ${name}: ${results.filter((r) => r.stage === name).length} checks passed`,
      );
      return 0;
    } catch (error) {
      if (error instanceof Wait) {
        emit(
          `WAIT ${name}: ${error.message}; try again in about ${error.seconds}s (nothing was changed)`,
        );
        return 3;
      }
      const live = Object.keys(state.posts).length;
      const what =
        error instanceof CheckFailed
          ? `check failed: ${error.message}`
          : error instanceof Stop
            ? `stopped: ${error.code}`
            : `error: ${error.message}`;
      emit(`FAIL ${name}: ${what}`);
      emit(
        `RECOVERY ${live || Object.keys(state.ops).length ? `needed: run "smoke.mjs cleanup --run ${runId}" (posts recorded: ${live})` : 'not needed: nothing was created'}`,
      );
      return 1;
    }
  }
  return { run, assertOwned, results, state, submit };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [stage, ...rest] = process.argv.slice(2);
  const opt = (name) => {
    const i = rest.indexOf(`--${name}`);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  try {
    if (stage === 'new') {
      const runId = newRunId();
      createRunState(STATE_DIR, runId);
      console.log(`RUN ${runId}`);
    } else {
      const smoke = createSmoke({
        runId: opt('run'),
        category: opt('category') ?? 'DEV_LOG',
        moveCategory: opt('move-category') ?? 'TECH',
      });
      process.exitCode = await smoke.run(stage);
    }
  } catch (error) {
    console.log(
      safe(
        error instanceof Stop
          ? `STOP ${error.code}: ${error.message}`
          : `STOP error: ${error.message}`,
      ),
    );
    process.exitCode = 2;
  }
}
