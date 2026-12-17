import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

// Static checks only: the migration is NOT applied in this step (no DB access).
const schema = readFileSync('prisma/schema.prisma', 'utf8');
const dir = readdirSync('prisma/migrations').filter((d) =>
  d.endsWith('_agent_operation'),
);
const sql = readFileSync(`prisma/migrations/${dir[0]}/migration.sql`, 'utf8');
const model = schema.slice(schema.indexOf('model AgentOperation {'));
const columns = [
  ...model.slice(0, model.indexOf('\n}')).matchAll(/^\s{2}(\w+)\s+\S/gm),
].map((m) => m[1]);

test('exactly one AgentOperation migration, newest in the folder', () => {
  assert.equal(dir.length, 1);
  assert.equal(
    readdirSync('prisma/migrations')
      .filter((d) => /^\d{14}_/.test(d))
      .sort()
      .at(-1),
    dir[0],
  );
});
test('every model column is created and commented in the migration', () => {
  assert.equal(columns.length, 28);
  for (const c of columns) {
    assert.match(sql, new RegExp(`^\\s+"${c}" `, 'm'), `create ${c}`);
    assert.match(
      sql,
      new RegExp(`COMMENT ON COLUMN public\\."AgentOperation"\\."${c}" IS`),
      `comment ${c}`,
    );
  }
});
test('request de-duplication and lookup indexes exist; target id is not unique', () => {
  assert.match(
    sql,
    /CREATE UNIQUE INDEX "AgentOperation_source_requestId_key" ON "AgentOperation"\("source", "requestId"\)/,
  );
  assert.match(sql, /CREATE INDEX "AgentOperation_status_expiresAt_idx"/);
  assert.match(
    sql,
    /CREATE INDEX "AgentOperation_resourceType_resourceId_idx"/,
  );
  assert.doesNotMatch(
    sql,
    /UNIQUE INDEX "AgentOperation_resourceType_resourceId_key"/,
  );
});
test('safety invariants are enforced by the database', () => {
  // No execution of an approval-required operation without approval.
  assert.match(
    sql,
    /"AgentOperation_no_unapproved_run_check" CHECK \(\s*NOT "requiresApproval" OR "status" NOT IN \('RUNNING', 'SUCCEEDED', 'FAILED'\) OR "approvedAt" IS NOT NULL\)/,
  );
  // Only one running operation per target (concurrency).
  assert.match(
    sql,
    /CREATE UNIQUE INDEX "AgentOperation_one_running_per_resource_key"\s+ON "AgentOperation"\("resourceType", "resourceId"\)\s+WHERE "status" = 'RUNNING' AND "resourceId" IS NOT NULL;/,
  );
  for (const name of [
    'contentHash',
    'approvalNonceHash',
    'approval_nonce_required',
    'approverHash',
    'payload_size',
    'pending',
    'approved',
    'running',
    'finished',
    'closed',
    'requestId',
    'source',
    'expiresAt',
    'attempts',
  ])
    assert.match(sql, new RegExp(`"AgentOperation_${name}_check" CHECK`), name);
  assert.match(sql, /octet_length\("payload"::text\) <= 262144/);
});
test('statuses separate approval from execution outcome', () => {
  const statuses = schema
    .match(/enum AgentOperationStatus \{([^}]*)\}/)[1]
    .trim()
    .split(/\s+/);
  assert.deepEqual(statuses, [
    'PENDING_APPROVAL',
    'APPROVED',
    'CANCELLED',
    'EXPIRED',
    'RUNNING',
    'SUCCEEDED',
    'FAILED',
    'STALE',
  ]);
  assert.match(
    sql,
    /CREATE TYPE "AgentOperationStatus" AS ENUM \('PENDING_APPROVAL', 'APPROVED', 'CANCELLED', 'EXPIRED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'STALE'\)/,
  );
  for (const t of ['POST', 'PROJECT', 'COMMON_CODE', 'ASSET', 'SITE_PDF'])
    assert.match(sql, new RegExp(`'${t}'`));
});
test('no secret-like or personal columns', () => {
  for (const c of columns)
    assert.doesNotMatch(
      c,
      /token|secret|password|chatId|telegramId|userId|email|message|conversation/i,
      c,
    );
});
test('migration is not a destructive or reset script', () => {
  const code = sql.replace(/^\s*--.*$/gm, '');
  // statement-level: the REVOKE list legitimately names DELETE/TRUNCATE privileges
  assert.doesNotMatch(
    code,
    /^\s*(DROP |TRUNCATE |DELETE FROM )|ALTER TABLE "(Post|Project|Asset|CommonCode)"/im,
  );
});

test('migration is atomic: one transaction with a lock timeout', () => {
  const body = sql.replace(/^--.*$/gm, '').trim();
  assert.ok(body.startsWith("BEGIN;\nSET LOCAL lock_timeout = '5s';"));
  assert.ok(body.endsWith('COMMIT;'));
  assert.equal(sql.match(/^BEGIN;/gm).length, 1);
  assert.equal(sql.match(/^COMMIT;/gm).length, 1);
});

test('app accounts keep only SELECT, INSERT, UPDATE: DELETE from default privileges is revoked on this table only', () => {
  const block = sql
    .slice(
      sql.indexOf('-- ===== 수동 추가: 권한 ====='),
      sql.indexOf('-- ===== 수동 추가: 주석 ====='),
    )
    .replace(/^\s*--.*$/gm, ''); // comments may name the dev role
  assert.match(block, /DO \$\$[\s\S]*END \$\$;/);
  assert.match(block, /aclexplode\(c\.relacl\)/);
  assert.match(
    block,
    /a\.grantee <> c\.relowner/,
    'owner keeps DELETE for maintenance',
  );
  assert.match(
    block,
    /REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public\.%I/,
  );
  assert.match(block, /'AgentOperation'/);
  assert.doesNotMatch(
    block,
    /\boz_\w+|GRANT /,
    'no environment-specific role names, no new grants',
  );
  assert.doesNotMatch(
    block.replace(/'AgentOperation'|"AgentOperation"/g, ''),
    /"(Post|Project|Asset|CommonCode)"/,
    'other tables untouched',
  );
  assert.ok(
    sql.indexOf('DO $$') > sql.indexOf('CREATE TABLE "AgentOperation"') &&
      sql.indexOf('DO $$') < sql.lastIndexOf('COMMIT;'),
  );
});
