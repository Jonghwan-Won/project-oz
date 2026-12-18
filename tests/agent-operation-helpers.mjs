// Test helpers for the agent operation service: a TS module loader and an in-memory store.
// The memory store mirrors the AgentOperation CHECK constraints of the migration, serializes
// transactions (like row locks) and rolls back every change when a transaction throws.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';

const require = createRequire(import.meta.url);
export function load(file, fakes = {}, env = {}) {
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
      if (id === '@/server/logging')
        return { logError: () => {}, logEvent: () => {} };
      if (id === '@/server/db') return { pool: fakes.pool ?? {} };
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

const MIN = 60_000;
const FINISHED = new Set(['SUCCEEDED', 'FAILED']);
const CLOSED = new Set(['STALE', 'CANCELLED', 'EXPIRED']);
const statusError = (status, message) =>
  Object.assign(new Error(message), { status });
const doc = (text) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});

/** Throws like the migration's CHECK constraints would. */
export function checkOperation(r) {
  const fail = (name) => {
    throw new Error(`check violation: ${name}`);
  };
  if (!/^[a-z][a-z0-9_-]{0,19}$/.test(r.source)) fail('source');
  if (!/^[A-Za-z0-9._:-]{8,100}$/.test(r.requestId)) fail('requestId');
  if (!/^[0-9a-f]{64}$/.test(r.contentHash)) fail('contentHash');
  if (r.requiresApproval && !r.approvalNonceHash)
    fail('approval_nonce_required');
  if (JSON.stringify(r.payload).length > 262144) fail('payload_size');
  if (!(r.expiresAt > r.createdAt)) fail('expiresAt');
  if (r.summary.length > 500) fail('summary');
  const s = r.status;
  if (
    s === 'PENDING_APPROVAL' &&
    !(r.requiresApproval && !r.approvedAt && !r.startedAt)
  )
    fail('pending');
  if (s === 'APPROVED' && !(r.requiresApproval && r.approvedAt && !r.startedAt))
    fail('approved');
  if (
    r.requiresApproval &&
    ['RUNNING', 'SUCCEEDED', 'FAILED'].includes(s) &&
    !r.approvedAt
  )
    fail('no_unapproved_run');
  if (s === 'RUNNING' && !(r.startedAt && r.leaseUntil)) fail('running');
  if (FINISHED.has(s) && !(r.startedAt && r.finishedAt)) fail('finished');
  if (CLOSED.has(s) && !(r.closedAt && !r.startedAt)) fail('closed');
}

export function memoryStore(
  svc,
  { now = () => Date.now(), categories = ['DEV_LOG', 'NOTE'] } = {},
) {
  let state = { posts: new Map(), ops: new Map() };
  let seq = 0;
  let chain = Promise.resolve();
  const hooks = {
    afterSavePost: null,
    beforeInsert: null,
    lockActor: null,
    beforeReissue: null,
  };
  const lockCalls = [];
  const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const clone = (s) => ({
    posts: new Map([...s.posts].map(([k, v]) => [k, structuredClone(v)])),
    ops: new Map([...s.ops].map(([k, v]) => [k, structuredClone(v)])),
  });
  const view = (r) => ({ ...structuredClone(r), live: r.expiresAt > now() });
  const postState = (p) => structuredClone(p);

  const tx = {
    // Transactions are already serialized here, which is what the advisory lock provides in PostgreSQL.
    async lockActor(actor) {
      lockCalls.push(actor);
      if (hooks.lockActor) await hooks.lockActor(actor);
    },
    async recentTargets({ actor, groupId, windowMs, groupLookbackMs }) {
      const t = now();
      const rows = [...state.ops.values()].filter(
        (o) =>
          o.status === 'SUCCEEDED' &&
          !o.requiresApproval &&
          o.resourceId &&
          o.createdAt > t - Math.max(windowMs, groupLookbackMs) &&
          (o.payload.meta?.actor ?? actor) === actor,
      );
      return {
        window: rows
          .filter((o) => o.createdAt > t - windowMs)
          .map((o) => o.resourceId),
        group: rows
          .filter(
            (o) => groupId !== null && o.payload.request?.groupId === groupId,
          )
          .map((o) => o.resourceId),
      };
    },
    async findByRequest(source, requestId) {
      const r = [...state.ops.values()].find(
        (o) => o.source === source && o.requestId === requestId,
      );
      return r ? view(r) : null;
    },
    async findDuplicates({ actor, dupKey, lookbackMs, pending, limit }) {
      const t = now();
      return [...state.ops.values()]
        .filter(
          (o) =>
            o.resourceType === 'POST' &&
            o.action === 'CREATE' &&
            o.payload.meta?.actor === actor &&
            o.payload.meta?.dupKey === dupKey &&
            o.createdAt > t - lookbackMs &&
            ((o.status === 'SUCCEEDED' &&
              state.posts.get(o.resourceId) &&
              !state.posts.get(o.resourceId).deleted) ||
              (pending &&
                ['PENDING_APPROVAL', 'APPROVED'].includes(o.status) &&
                o.expiresAt > t)),
        )
        .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1))
        .slice(0, limit)
        .map((o) => ({
          operationId: o.id,
          status: o.status,
          postId: o.status === 'SUCCEEDED' ? o.resourceId : null,
          createdAt: o.createdAt,
        }));
    },
    async reissueNonce(id, currentNonceHash, nonceHash) {
      if (hooks.beforeReissue) await hooks.beforeReissue(id);
      const r = state.ops.get(id);
      if (
        !r ||
        r.status !== 'PENDING_APPROVAL' ||
        !r.requiresApproval ||
        !(r.expiresAt > now()) ||
        r.approvalNonceHash !== currentNonceHash
      )
        return null;
      const next = { ...r, approvalNonceHash: nonceHash };
      checkOperation(next);
      state.ops.set(id, next);
      return view(next);
    },
    async lock(id) {
      const r = state.ops.get(id);
      return r ? view(r) : null;
    },
    async insert(op) {
      if (hooks.beforeInsert) await hooks.beforeInsert(op);
      if (
        [...state.ops.values()].some(
          (o) => o.source === op.source && o.requestId === op.requestId,
        )
      )
        throw new svc.DuplicateRequestError();
      const t = now();
      const finished = FINISHED.has(op.status);
      const row = {
        ...structuredClone(op),
        id: uuid(900000 + ++seq),
        resourceType: 'POST',
        createdAt: t,
        expiresAt: t + 15 * MIN,
        approvedAt: null,
        closedAt: null,
        startedAt: finished ? t : null,
        finishedAt: finished ? t : null,
        attempts: finished ? 1 : 0,
        leaseUntil: null,
        approverHash: null,
        approvalChannel: null,
      };
      checkOperation(row);
      state.ops.set(row.id, row);
      return view(row);
    },
    async transition(id, from, to, f = {}) {
      const r = state.ops.get(id);
      if (!r || r.status !== from) return null;
      const t = now();
      const next = {
        ...r,
        status: to,
        approvedAt: to === 'APPROVED' ? t : r.approvedAt,
        approverHash: f.approverHash ?? r.approverHash,
        approvalChannel: f.approvalChannel ?? r.approvalChannel,
        startedAt: FINISHED.has(to) ? t : r.startedAt,
        finishedAt: FINISHED.has(to) ? t : r.finishedAt,
        attempts: r.attempts + (FINISHED.has(to) ? 1 : 0),
        closedAt: CLOSED.has(to) ? t : r.closedAt,
        resultVersion: f.resultVersion ?? r.resultVersion,
        resourceId: f.resourceId ?? r.resourceId,
        errorCode: f.errorCode ?? r.errorCode,
      };
      checkOperation(next);
      state.ops.set(id, next);
      return view(next);
    },
    async expireDue() {
      let n = 0;
      for (const r of state.ops.values())
        if (
          ['PENDING_APPROVAL', 'APPROVED'].includes(r.status) &&
          r.expiresAt <= now()
        ) {
          await tx.transition(r.id, r.status, 'EXPIRED');
          n++;
        }
      return n;
    },
    async list({ resourceId, statuses = null, limit }) {
      return [...state.ops.values()]
        .filter((r) => resourceId === null || r.resourceId === resourceId)
        .filter((r) => statuses === null || statuses.includes(r.status))
        .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1))
        .slice(0, limit)
        .map(view);
    },
    async lockPosts(ids) {
      return new Map(
        ids
          .filter((id) => state.posts.has(id))
          .map((id) => [id, postState(state.posts.get(id))]),
      );
    },
    async savePost(form) {
      let id = form.id;
      let version = 1;
      if (id) {
        const p = state.posts.get(id);
        if (!p || p.deleted || p.version !== form.version)
          throw statusError(409, 'conflict');
        if (!categories.includes(form.category) && form.category !== p.category)
          throw statusError(400, 'category');
        version = p.version + 1;
      } else {
        if (!categories.includes(form.category))
          throw statusError(400, 'category');
        id = uuid(++seq);
      }
      state.posts.set(id, {
        id,
        version,
        slug: form.slug || id,
        category: form.category,
        isVisible: form.isVisible,
        deleted: false,
        translations: structuredClone(form.translations),
      });
      if (hooks.afterSavePost) await hooks.afterSavePost(id);
      return { id, version };
    },
    async hidePost(id, version) {
      const p = state.posts.get(id);
      if (!p || p.deleted || p.version !== version)
        throw statusError(409, 'conflict');
      Object.assign(p, { isVisible: false, version: version + 1 });
      return { id, version: version + 1 };
    },
    async deletePosts(items) {
      for (const { id, version } of items) {
        const p = state.posts.get(id);
        if (!p || p.deleted || p.version !== version)
          throw statusError(409, 'conflict');
      }
      for (const { id } of items) {
        const p = state.posts.get(id);
        Object.assign(p, { deleted: true, version: p.version + 1 });
      }
    },
    async restorePost(id, version) {
      const p = state.posts.get(id);
      if (!p || !p.deleted || p.version !== version)
        throw statusError(409, 'conflict');
      Object.assign(p, {
        deleted: false,
        isVisible: false,
        version: version + 1,
      });
      return { id, version: version + 1 };
    },
  };

  const store = {
    hooks,
    lockCalls,
    get posts() {
      return state.posts;
    },
    get ops() {
      return state.ops;
    },
    addPost({
      isVisible = false,
      deleted = false,
      version = 1,
      category = 'DEV_LOG',
      title = '기존 글',
    } = {}) {
      const id = uuid(++seq);
      state.posts.set(id, {
        id,
        version,
        slug: id,
        category,
        isVisible,
        deleted,
        translations: {
          ko: { title, summary: '요약', body: doc('본문') },
          en: {
            title: '',
            summary: '',
            body: { type: 'doc', content: [{ type: 'paragraph' }] },
          },
        },
      });
      return state.posts.get(id);
    },
    async transaction(fn) {
      let release;
      const mine = new Promise((r) => (release = r));
      const previous = chain;
      chain = chain.then(() => mine);
      await previous;
      const before = clone(state);
      try {
        return await fn(tx);
      } catch (error) {
        state = before;
        throw error;
      } finally {
        release();
      }
    },
  };
  return store;
}
