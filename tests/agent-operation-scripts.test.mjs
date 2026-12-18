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

test('D-2 apply: pinned SQL hash matches the reviewed file', async () => {
  const { createHash } = await import('node:crypto');
  const src = read('apply.mjs');
  const pinned = src.match(/EXPECTED_SQL_SHA256 =\s*'([0-9a-f]{64})'/)[1];
  const actual = createHash('sha256')
    .update(
      readFileSync(
        'prisma/migrations/20261217000000_agent_operation/migration.sql',
      ),
    )
    .digest('hex');
  assert.equal(pinned, actual);
});

test('D-2 apply: deploy only, exactly once, no retry or automatic recovery', () => {
  const js = read('apply.mjs');
  const code = js
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/out\((['`])[\s\S]*?\1\);/g, '');
  const spawns = [...code.matchAll(/spawnSync\(\s*'npx',\s*\[([^\]]*)\]/g)].map(
    (m) => m[1].replace(/\s/g, ''),
  );
  assert.deepEqual(spawns, ["'prisma','migrate','deploy'"]);
  assert.doesNotMatch(code, /\b(for|while)\s*\(.*(deploy|attempt|retry)/i);
  assert.doesNotMatch(
    code,
    /migrate',\s*'(dev|reset|resolve)|db',\s*'push|--force-reset|--accept-data-loss/,
  );
  assert.match(js, /readFileSync\(0, 'utf8'\)/);
  assert.match(
    js,
    /env: \{ \.\.\.process\.env, MIGRATION_DATABASE_URL: url \}/,
  );
  assert.match(js, /if \(sqlHash !== EXPECTED_SQL_SHA256\)\s*stop\(/);
  assert.match(js, /only_target_pending/);
  assert.match(js, /BEGIN READ ONLY/);
  assert.match(js, /split\(password\)\s*\.join\('\[redacted\]'\)/);
});

test('D-2 wrapper: hidden password, pre-check, typed confirmation, apply, then verify, in that order', () => {
  const sh = read('apply.sh');
  const at = (s) => {
    const i = sh.indexOf(s);
    assert.ok(i >= 0, s);
    return i;
  };
  const order = [
    at('read -rs PW'),
    at('scripts/agent-operation/precheck.mjs'),
    at('read -r CONFIRM'),
    at('scripts/agent-operation/apply.mjs'),
    at('scripts/agent-operation/verify.mjs'),
  ];
  assert.deepEqual(
    [...order].sort((a, b) => a - b),
    order,
  );
  assert.match(sh, /CONFIRM_PHRASE='APPLY agent_operation TO oz_dev'/);
  assert.match(sh, /\[\[ "\$CONFIRM" != "\$CONFIRM_PHRASE" \]\]/);
  assert.match(sh, /set \+x/);
  assert.equal(sh.match(/unset PW/g).length >= 3, true);
  assert.doesNotMatch(
    sh,
    /export PW|echo "?\$PW|MIGRATION_DATABASE_URL=|\.env\.local\s*>|>>\s*\.env|\b(while|until)\b/,
  );
  assert.doesNotMatch(
    sh.replace(/^\s*#.*$/gm, '').replace(/^\s*print .*$/gm, ''),
    /\b(npx|prisma)\b/,
    'prisma is only invoked inside apply.mjs',
  );
});

// The expected DEV target lives outside the repository. Fake values only (documentation IP range).
test('target config: loaded only from a private, well-formed file; anything else fails closed', async () => {
  const { mkdtempSync, writeFileSync, chmodSync, rmSync } =
    await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const root = mkdtempSync(path.join(os.tmpdir(), 'agentop-target-'));
  try {
    const dir = path.join(root, 'cfg');
    const file = path.join(dir, 'target.json');
    const good = {
      host: '127.0.0.1',
      port: 25432,
      database: 'example_db',
      adminUser: 'example_admin',
      appUser: 'example_app',
      serverIp: '192.0.2.10',
      version: '17.6',
      baselineCounts: { Post: 3, _prisma_migrations: 12 },
    };
    const { mkdirSync } = await import('node:fs');
    const write = (value, { dirMode = 0o700, fileMode = 0o600 } = {}) => {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        file,
        typeof value === 'string' ? value : JSON.stringify(value),
      );
      chmodSync(file, fileMode);
      chmodSync(dir, dirMode);
    };
    write(good);
    const { DEV, BASELINE_COUNTS } = loadTarget(file);
    assert.equal(DEV.adminUser, 'example_admin');
    assert.equal(DEV.serverIp.test('192.0.2.10'), true);
    assert.equal(DEV.serverIp.test('192.0.2.10/32'), true);
    assert.equal(DEV.serverIp.test('192.0.2.100'), false, 'exact address only');
    assert.equal(DEV.version.test('17.6'), true);
    assert.equal(DEV.version.test('17.60'), false);
    assert.equal(BASELINE_COUNTS.Post, 3);
    assert.ok(Object.isFrozen(DEV) && Object.isFrozen(BASELINE_COUNTS));

    const bad = [
      [() => rmSync(dir, { recursive: true, force: true }), /missing/],
      [() => write(good, { dirMode: 0o755 }), /directory must have mode 700/],
      [() => write(good, { fileMode: 0o644 }), /mode 600/],
      [() => write('{not json'), /not valid JSON/],
      [() => write({ ...good, password: 'x' }), /exactly the keys/],
      [() => write({ ...good, host: '203.0.113.5' }), /loopback/],
      [() => write({ ...good, serverIp: '192.0.2' }), /serverIp/],
      [() => write({ ...good, appUser: 'example_admin' }), /role names/],
      [() => write({ ...good, adminUser: 'Robert"); drop' }), /role names/],
      [
        () => write({ ...good, baselineCounts: { Post: -1 } }),
        /baselineCounts/,
      ],
    ];
    for (const [setup, reason] of bad) {
      setup();
      assert.throws(() => loadTarget(file), reason);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('scripts load the target before reading the password or touching the DB', () => {
  for (const f of ['precheck.mjs', 'apply.mjs', 'verify.mjs']) {
    const s = read(f);
    const target = s.indexOf('= targetOrExit();');
    assert.ok(target > 0, f);
    for (const later of ['readFileSync(0', 'new Client(', 'spawnSync('])
      if (s.includes(later))
        assert.ok(s.indexOf(later) > target, `${f}: ${later}`);
    assert.doesNotMatch(
      s,
      /process\.env\.[A-Z_]*TARGET/,
      `${f}: target path is fixed`,
    );
  }
  const expect = read('expect.mjs');
  assert.doesNotMatch(
    expect,
    /\b(10|172|192)\.\d+\.\d+\.\d+\b/,
    'no addresses in the repo',
  );
  assert.match(expect, /process\.exit\(2\)/);
});
