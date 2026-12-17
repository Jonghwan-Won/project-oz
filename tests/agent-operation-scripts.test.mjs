import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  expectedObjects,
  repoMigrations,
  TARGET_MIGRATION,
  loadTarget,
  APP_PRIVILEGES,
} from '../scripts/agent-operation/expect.mjs';

const dir = 'scripts/agent-operation/';
const read = (f) => readFileSync(dir + f, 'utf8');

test('expectations are parsed from the migration SQL', () => {
  const e = expectedObjects();
  assert.deepEqual(Object.keys(e.enums), [
    'AgentOperationStatus',
    'AgentResourceType',
    'AgentAction',
  ]);
  assert.equal(e.enums.AgentOperationStatus.length, 8);
  assert.equal(e.columns.length, 28);
  assert.equal(e.columns[0], 'id');
  assert.equal(e.columns.at(-1), 'updatedAt');
  assert.deepEqual([...e.commentedColumns].sort(), [...e.columns].sort());
  assert.equal(e.checks.length, 15);
  assert.equal(e.indexes.length, 5);
  assert.equal(e.indexes.filter((i) => i.unique).length, 2);
  assert.ok(e.tableComment && e.revokeBlock && e.transactional);
  assert.equal(e.forbidden, null);
  const m = repoMigrations();
  assert.equal(m.length, 13);
  assert.equal(m.at(-1).name, TARGET_MIGRATION);
  assert.equal(typeof loadTarget, 'function');
  assert.deepEqual(APP_PRIVILEGES, {
    SELECT: true,
    INSERT: true,
    UPDATE: true,
    DELETE: false,
    TRUNCATE: false,
    REFERENCES: false,
    TRIGGER: false,
  });
});

test('pre-check and verify never apply, reset or write', () => {
  for (const f of ['precheck.mjs', 'verify.mjs', 'precheck.sh', 'expect.mjs']) {
    const s = read(f);
    assert.doesNotMatch(
      s,
      /migrate['", ]+(deploy|dev|reset|resolve)|db push|--force-reset/,
      f,
    );
    assert.doesNotMatch(
      s,
      /\.env\.local['"]?\s*[,)]?\s*(,|\))?.*write|appendFile|>>?\s*\.env/,
      f,
    );
  }
  for (const f of ['precheck.mjs', 'verify.mjs']) {
    const s = read(f);
    assert.match(s, /BEGIN READ ONLY/);
    assert.match(s, /ROLLBACK/);
    assert.doesNotMatch(
      s.replace(/\/\/.*$/gm, ''),
      /\b(INSERT INTO|UPDATE \w+ SET|DELETE FROM|CREATE |ALTER |DROP |GRANT |REVOKE )/,
    );
  }
});

test('admin password: hidden prompt, stdin only, never in env files, argv or output', () => {
  const sh = read('precheck.sh');
  assert.match(sh, /read -rs PW/);
  assert.match(
    sh,
    /print -rn -- "\$PW" \| node --env-file=\.env\.local scripts\/agent-operation\/precheck\.mjs/,
  );
  assert.match(sh, /unset PW/);
  assert.match(sh, /set \+x/);
  assert.doesNotMatch(sh, /export PW|echo "?\$PW|MIGRATION_DATABASE_URL=/);
  const js = read('precheck.mjs');
  assert.match(js, /readFileSync\(0, 'utf8'\)/, 'password from stdin');
  assert.match(
    js,
    /user: DEV\.adminUser,\s+password,/,
    'fixed admin user, not from env',
  );
  assert.match(
    js,
    /env: \{ \.\.\.process\.env, MIGRATION_DATABASE_URL: url \}/,
    'admin URL only in the prisma child env',
  );
  assert.match(js, /split\(password\)\s*\.join\('\[redacted\]'\)/);
  assert.match(js, /S2 MIGRATION_DATABASE_URL absent from env file/);
});
