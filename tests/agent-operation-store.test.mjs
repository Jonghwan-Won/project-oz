import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { load } from './agent-operation-helpers.mjs';

function recorder(result = () => ({ rows: [], rowCount: 1 })) {
  const calls = [];
  return {
    calls,
    client: {
      query: async (sql, values = []) => {
        calls.push({ sql, values });
        return result(sql, values);
      },
    },
  };
}
const maxParam = (sql) =>
  Math.max(0, ...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
const svc = load('src/server/services/agent-operations.ts');
const fakes = { '@/server/services/agent-operations': svc };
const store = load('src/server/services/agent-operation-store.ts', fakes);
const ID = '00000000-0000-4000-8000-000000000001';
const op = {
  source: 'cli',
  requestId: 'req-00001',
  resourceId: ID,
  action: 'UPDATE',
  status: 'SUCCEEDED',
  requiresApproval: false,
  payload: { request: {}, plan: {} },
  contentHash: 'a'.repeat(64),
  summary: 's',
  baseVersion: 1,
  resultVersion: 2,
  beforeSnapshot: { posts: [] },
  approvalNonceHash: null,
  errorCode: null,
};

test('store SQL: parameters line up, status-conditional transitions, posts locked in id order', async () => {
  const { calls, client } = recorder();
  const tx = store.pgTx(client);
  await tx.insert(op);
  await tx.transition(ID, 'APPROVED', 'SUCCEEDED', { resultVersion: 2 });
  await tx.transition(ID, 'PENDING_APPROVAL', 'APPROVED', {
    approverHash: 'b'.repeat(64),
  });
  await tx.lockPosts([ID]);
  await tx.lock(ID);
  await tx.expireDue();
  await tx.list({ resourceId: null, limit: 5 });
  for (const { sql, values } of calls)
    assert.equal(maxParam(sql), values.length, sql.slice(0, 40));
  const [insert, finish, approve, lockIds, readPosts] = calls;
  assert.match(insert.sql, /^INSERT INTO "AgentOperation"/);
  assert.equal(insert.values.at(-1), true, 'SUCCEEDED sets started/finished');
  assert.match(
    finish.sql,
    /WHERE id=\$1::uuid AND status=\$2::"AgentOperationStatus"/,
  );
  assert.deepEqual(finish.values.slice(1, 4), ['APPROVED', 'SUCCEEDED', false]);
  assert.equal(finish.values[6], true);
  assert.equal(
    approve.values[3],
    true,
    'approvedAt only when moving to APPROVED',
  );
  assert.match(lockIds.sql, /ORDER BY id FOR UPDATE/);
  assert.doesNotMatch(readPosts.sql, /FOR UPDATE/);
  assert.match(
    calls[6].sql,
    /WHERE status IN \('PENDING_APPROVAL','APPROVED'\) AND "expiresAt" <= now\(\)/,
  );
});

test('store: duplicate (source, requestId) maps to DuplicateRequestError; other errors pass through', async () => {
  const dup = store.pgTx({
    query: async () => {
      throw Object.assign(new Error('dup'), {
        code: '23505',
        constraint: 'AgentOperation_source_requestId_key',
      });
    },
  });
  await assert.rejects(
    dup.insert(op),
    (e) => e instanceof svc.DuplicateRequestError,
  );
  const other = store.pgTx({
    query: async () => {
      throw Object.assign(new Error('other'), {
        code: '23505',
        constraint: 'Post_slug_key',
      });
    },
  });
  await assert.rejects(other.insert(op), /other/);
});

test('store transaction: BEGIN/COMMIT, ROLLBACK on error, client always released', async () => {
  const events = [];
  const pool = {
    connect: async () => ({
      query: async (sql) => {
        events.push(sql);
        return { rows: [], rowCount: 0 };
      },
      release: () => events.push('release'),
    }),
  };
  const s = load('src/server/services/agent-operation-store.ts', {
    ...fakes,
    pool,
  });
  await s.pgOperationStore.transaction(async (tx) => tx.expireDue());
  await assert.rejects(
    s.pgOperationStore.transaction(async () => {
      throw new Error('boom');
    }),
    /boom/,
  );
  assert.deepEqual(
    events.filter((e) => !e.startsWith('UPDATE')),
    ['BEGIN', 'COMMIT', 'release', 'BEGIN', 'ROLLBACK', 'release'],
  );
});

test('no DELETE statement on AgentOperation and no hard delete of posts in agent code', () => {
  for (const file of [
    'src/server/services/agent-operation-store.ts',
    'src/server/services/agent-operations.ts',
    'src/server/agent/post-operations.ts',
  ])
    assert.doesNotMatch(
      readFileSync(file, 'utf8'),
      /DELETE FROM|TRUNCATE/i,
      file,
    );
});

test('post-core: hide and restore check version and state; restore is always private', async () => {
  const core = load('src/server/services/post-core.ts');
  const { calls, client } = recorder((sql) => ({
    rows: [],
    rowCount: sql.includes('version=$2') ? 1 : 0,
  }));
  assert.deepEqual(await core.hidePostTx(client, ID, 3), {
    id: ID,
    version: 4,
  });
  assert.match(
    calls[0].sql,
    /SET "isVisible"=false,.*WHERE id=\$1 AND version=\$2 AND "deletedAt" IS NULL/,
  );
  assert.deepEqual(await core.restorePostTx(client, ID, 4), {
    id: ID,
    version: 5,
  });
  assert.match(
    calls[1].sql,
    /SET "deletedAt"=NULL,"isVisible"=false,.*AND "deletedAt" IS NOT NULL/,
  );
  const none = { query: async () => ({ rows: [], rowCount: 0 }) };
  await assert.rejects(core.hidePostTx(none, ID, 3), (e) => e.status === 409);
  await assert.rejects(
    core.restorePostTx(none, ID, 3),
    (e) => e.status === 409,
  );
});

test('post-core: admin save/delete still use the shared transaction helpers', () => {
  const src = readFileSync('src/server/services/post-core.ts', 'utf8');
  assert.match(src, /const \{ id \} = await writePostTx\(client, form\);/);
  assert.match(src, /await softDeletePostsTx\(client, input\);/);
  assert.match(src, /export type PostWriteActor = 'admin' \| 'agent';/);
});
