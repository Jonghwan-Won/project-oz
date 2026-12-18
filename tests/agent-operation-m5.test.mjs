// M5 scripts against fake environments only: temp git repos, fake env files and targets,
// fake tokens, the routes over the in-memory store, and a fake pg client.
// Never touches the real .env.local, ~/workspace/.agentop, a dev server or a database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { load, memoryStore } from './agent-operation-helpers.mjs';
import {
  Stop,
  fakeKorean,
  newTokens,
  readTokens,
  safe,
  tokensText,
} from '../scripts/agent-operation/m5/common.mjs';
import {
  MARK,
  buildM5,
  classify,
  managedLines,
  otherLines,
  parseEnv,
  restoreText,
} from '../scripts/agent-operation/m5/envfile.mjs';
import { runSetup } from '../scripts/agent-operation/m5/setup.mjs';
import { runRestore } from '../scripts/agent-operation/m5/restore.mjs';
import {
  STAGES,
  createRunState,
  createSmoke,
  newRunId,
} from '../scripts/agent-operation/m5/smoke.mjs';
import {
  M62B_BASELINE,
  SCHEMA_EXPECT,
  compareSchema,
  approvalLockTest,
  baselineGuard,
  compareSnapshots,
  constraints,
  identity,
  lockTest,
  reporter,
  runReport,
  sqlCheck,
} from '../scripts/agent-operation/m5/dbcheck.mjs';

const sha = (v) => createHash('sha256').update(v).digest('hex');
// Fake values only.
const OLD_TOKEN = 'ozag_dev_' + 'o'.repeat(40);
const DB_PASSWORD = 'fake-db-password-9f3a';
const DB_URL = `postgresql://app_fake:${DB_PASSWORD}@127.0.0.1:25999/oz_fake?schema=public`;
const BASE_ENV = [
  '# local settings (fake)',
  `DATABASE_URL="${DB_URL}"`,
  'NEXT_PUBLIC_SITE_URL=http://localhost:3000',
  '',
  '# agent API (read only)',
  'AGENT_API_ENABLED=true',
  'AGENT_API_ENVIRONMENT=dev',
  `AGENT_API_TOKEN_SHA256=${sha(OLD_TOKEN)}`,
  'AGENT_API_SCOPES=posts:read',
  'AGENT_API_ALLOWED_HOSTS=127.0.0.1:3000,localhost:3000',
  'AGENT_API_WRITES_ENABLED=false',
  'SOME_OTHER=keep me',
  '',
].join('\n');
const TARGET = {
  host: '127.0.0.1',
  port: 25999,
  database: 'oz_fake',
  adminUser: 'admin_fake',
  appUser: 'app_fake',
  serverIp: '192.0.2.9',
  version: '17.6',
  baselineCounts: { Post: 1 },
};

/** A temp project (git repo with .env.local ignored), a private state dir and a target file. */
function sandbox({ env = BASE_ENV, ignore = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm5-test-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q', repo]);
  if (ignore) fs.writeFileSync(path.join(repo, '.gitignore'), '.env*\n');
  const envFile = path.join(repo, '.env.local');
  fs.writeFileSync(envFile, env, { mode: 0o600 });
  fs.chmodSync(envFile, 0o600);
  const agentop = path.join(root, 'agentop');
  fs.mkdirSync(agentop, { mode: 0o700 });
  fs.chmodSync(agentop, 0o700);
  const targetFile = path.join(agentop, 'target.json');
  fs.writeFileSync(targetFile, JSON.stringify(TARGET), { mode: 0o600 });
  fs.chmodSync(targetFile, 0o600);
  const out = [];
  const probes = [];
  const opts = {
    envFile,
    repoDir: repo,
    targetFile,
    stateDir: path.join(agentop, 'm5'),
    say: (s) => out.push(safe(s)),
    probe: async (checks) => {
      probes.push(checks.map((c) => `${c.method} ${c.path} ${c.expect}`));
      return { ok: true, last: checks.map((c) => c.expect) };
    },
  };
  return {
    root,
    repo,
    envFile,
    stateDir: opts.stateDir,
    out,
    probes,
    opts,
    read: () => fs.readFileSync(envFile, 'utf8'),
    mode: (f) => fs.statSync(f).mode & 0o777,
    done: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}
/** No secret in anything printed: tokens, the fake approver ID, the DB password. */
function assertNoSecrets(lines, sb) {
  const text = lines.join('\n');
  assert.doesNotMatch(text, /oza[gp]_dev_[A-Za-z0-9_-]{20}/);
  assert.ok(!text.includes(DB_PASSWORD));
  assert.ok(!text.includes('postgresql://'));
  const tokensFile = path.join(sb.stateDir, 'tokens.env');
  if (fs.existsSync(tokensFile)) {
    const t = readTokens(sb.stateDir);
    for (const v of Object.values(t)) assert.ok(!text.includes(v));
  }
}
/** The invariant: the old token never sits next to write settings, in any written version. */
function assertNoOldTokenWithWrites(text) {
  const c = classify(parseEnv(text));
  assert.ok(['baseline', 'm5'].includes(c.state), c.reason);
  if (c.state === 'baseline')
    assert.equal(c.values.AGENT_API_TOKEN_SHA256, sha(OLD_TOKEN));
  else assert.notEqual(c.values.AGENT_API_TOKEN_SHA256, sha(OLD_TOKEN));
}

// ---------------------------------------------------------------- env file rules
test('envfile: baseline → M5 → baseline is byte-identical, other lines stay in place', () => {
  const env = parseEnv(BASE_ENV);
  assert.equal(classify(env).state, 'baseline');
  const hashes = {
    general: 'a'.repeat(64),
    approval: 'b'.repeat(64),
    approver: 'c'.repeat(64),
  };
  const m5 = buildM5(BASE_ENV, hashes);
  const m5env = parseEnv(m5);
  const c = classify(m5env);
  assert.equal(c.state, 'm5');
  assert.equal(c.values.AGENT_API_SCOPES, 'posts:read,posts:draft,posts:write');
  assert.equal(c.values.AGENT_API_WRITES_ENABLED, 'true');
  assert.ok(
    !m5.includes(sha(OLD_TOKEN)),
    'old token hash removed in the same text',
  );
  assert.deepEqual(otherLines(m5env), otherLines(env));
  assert.equal(
    m5.split('\n').indexOf(`AGENT_API_TOKEN_SHA256=${'a'.repeat(64)}`),
    BASE_ENV.split('\n').indexOf(`AGENT_API_TOKEN_SHA256=${sha(OLD_TOKEN)}`),
  );
  assert.equal(restoreText(m5, managedLines(env)), BASE_ENV);
  // without an AGENT_API_WRITES_ENABLED line before, restore removes it again
  const noWrites = BASE_ENV.replace('AGENT_API_WRITES_ENABLED=false\n', '');
  const m5b = buildM5(noWrites, hashes);
  assert.equal(classify(parseEnv(m5b)).state, 'm5');
  assert.ok(m5b.includes(MARK));
  assert.equal(restoreText(m5b, managedLines(parseEnv(noWrites))), noWrites);
});

test('envfile: anything not exactly known is unknown (prod, quotes, duplicates, half M5)', () => {
  const cls = (t) => classify(parseEnv(t));
  assert.equal(
    cls(BASE_ENV.replace('ENVIRONMENT=dev', 'ENVIRONMENT=prod')).reason,
    'not_dev_environment',
  );
  assert.equal(
    cls(BASE_ENV.replace('SCOPES=posts:read', 'SCOPES="posts:read"')).state,
    'unknown',
  );
  assert.equal(
    cls(BASE_ENV.replace('SCOPES=posts:read', 'SCOPES=posts:read,posts:draft'))
      .state,
    'unknown',
  );
  assert.equal(
    cls(BASE_ENV.replace('127.0.0.1:3000,', 'blog.example.com,')).state,
    'unknown',
  );
  assert.equal(
    cls(`${BASE_ENV}AGENT_APPROVAL_TOKEN_SHA256=${'d'.repeat(64)}\n`).state,
    'unknown',
  );
  assert.throws(
    () => cls(`${BASE_ENV}AGENT_API_SCOPES=posts:read\n`),
    (e) => e instanceof Stop && e.code === 'env_duplicate',
  );
  // the marker alone (without the M5 values) is not a state either
  assert.equal(cls(`${BASE_ENV}${MARK}\n`).state, 'unknown');
});

// ---------------------------------------------------------------- setup / restore
test('setup and restore: normal run, private files, exact restore, no secrets printed', async (t) => {
  const sb = sandbox();
  t.after(sb.done);
  assert.equal(await runSetup(sb.opts), 0);
  assert.ok(sb.out.includes('SETUP_DONE'));
  assert.equal(sb.mode(sb.stateDir), 0o700);
  for (const f of ['tokens.env', 'env-before.json'])
    assert.equal(sb.mode(path.join(sb.stateDir, f)), 0o600);
  assert.equal(sb.mode(sb.envFile), 0o600);
  const text = sb.read();
  assertNoOldTokenWithWrites(text);
  const tokens = readTokens(sb.stateDir);
  const c = classify(parseEnv(text));
  assert.equal(c.state, 'm5');
  assert.equal(c.values.AGENT_API_TOKEN_SHA256, sha(tokens.general));
  assert.equal(c.values.AGENT_APPROVAL_TOKEN_SHA256, sha(tokens.approval));
  assert.equal(c.values.AGENT_APPROVER_SHA256, sha(tokens.approverId));
  assert.match(
    tokens.approverId,
    /^9\d{11}$/,
    'fake approver, not a real Telegram ID',
  );
  assert.deepEqual(otherLines(parseEnv(text)), otherLines(parseEnv(BASE_ENV)));
  assert.ok(
    !fs
      .readFileSync(path.join(sb.stateDir, 'env-before.json'), 'utf8')
      .includes(DB_PASSWORD),
    'backup holds only agent lines',
  );
  assert.deepEqual(sb.probes[0], [
    'POST /api/agent/operations 401',
    'POST /api/agent/approvals/00000000-0000-4000-8000-000000000000/reissue 401',
  ]);
  assertNoSecrets(sb.out, sb);
  await assert.rejects(runSetup(sb.opts), (e) => e.code === 'already_active');

  assert.equal(await runRestore(sb.opts), 0);
  assert.equal(sb.read(), BASE_ENV, 'byte-identical restore');
  assert.equal(
    fs.existsSync(path.join(sb.stateDir, 'tokens.env')),
    false,
    'tokens destroyed',
  );
  assert.equal(fs.existsSync(path.join(sb.stateDir, 'env-before.json')), false);
  assert.equal(fs.readdirSync(path.join(sb.stateDir, 'archive')).length, 1);
  assert.deepEqual(sb.probes[1], [
    'POST /api/agent/operations 404',
    'GET /api/agent/posts 401',
  ]);
  assert.equal(await runRestore(sb.opts), 0, 'restore again is a no-op');
  assert.equal(sb.read(), BASE_ENV);
  assertNoSecrets(sb.out, sb);
  // a second cycle works and never overwrites the archived backup
  assert.equal(await runSetup(sb.opts), 0);
  assert.equal(await runRestore(sb.opts), 0);
  assert.equal(sb.read(), BASE_ENV);
  assert.equal(fs.readdirSync(path.join(sb.stateDir, 'archive')).length, 2);
});

test('setup: interrupted at every step leaves a safe file, and a re-run finishes', async (t) => {
  for (const crashAt of [
    'afterBackup',
    'afterTokens',
    'beforeRename',
    'afterRename',
  ]) {
    const sb = sandbox();
    t.after(sb.done);
    await assert.rejects(
      runSetup({ ...sb.opts, crashAt }),
      /simulated interruption/,
    );
    assertNoOldTokenWithWrites(sb.read());
    assert.deepEqual(
      fs.readdirSync(sb.repo).filter((f) => f.includes('.m5-')),
      [],
      `${crashAt}: no temp file left`,
    );
    if (crashAt === 'afterRename') {
      await assert.rejects(
        runSetup(sb.opts),
        (e) => e.code === 'already_active',
      );
    } else {
      assert.equal(sb.read(), BASE_ENV, `${crashAt}: env untouched`);
      const backup = fs.readFileSync(
        path.join(sb.stateDir, 'env-before.json'),
        'utf8',
      );
      assert.equal(await runSetup(sb.opts), 0, `${crashAt}: re-run`);
      assert.ok(
        sb.out.some((l) => l.includes('reusing the existing env-before.json')),
      );
      assert.equal(
        fs.readFileSync(path.join(sb.stateDir, 'env-before.json'), 'utf8'),
        backup,
        'backup never rewritten',
      );
    }
    assert.equal(classify(parseEnv(sb.read())).state, 'm5');
    assert.equal(await runRestore(sb.opts), 0);
    assert.equal(sb.read(), BASE_ENV, `${crashAt}: restored exactly`);
    assertNoSecrets(sb.out, sb);
  }
});

test('restore: interrupted before or after the switch can simply be run again', async (t) => {
  for (const crashAt of ['beforeRename', 'afterRename']) {
    const sb = sandbox();
    t.after(sb.done);
    await runSetup(sb.opts);
    await assert.rejects(
      runRestore({ ...sb.opts, crashAt }),
      /simulated interruption/,
    );
    assertNoOldTokenWithWrites(sb.read());
    assert.equal(await runRestore(sb.opts), 0);
    assert.equal(sb.read(), BASE_ENV);
    assert.equal(fs.existsSync(path.join(sb.stateDir, 'tokens.env')), false);
  }
});

test('setup refuses anything that is not the dev app account, before any change', async (t) => {
  const cases = [
    ['other host', BASE_ENV.replace('@127.0.0.1:25999', '@db.internal:5432')],
    ['other port', BASE_ENV.replace(':25999/', ':5432/')],
    ['other database', BASE_ENV.replace('/oz_fake?', '/oz_prod?')],
    ['admin account', BASE_ENV.replace('//app_fake:', '//admin_fake:')],
    ['two DATABASE_URL lines', `${BASE_ENV}DATABASE_URL=${DB_URL}\n`],
    ['NODE_ENV=production', `${BASE_ENV}NODE_ENV=production\n`],
  ];
  for (const [name, env] of cases) {
    const sb = sandbox({ env });
    t.after(sb.done);
    await assert.rejects(runSetup(sb.opts), (e) => e.code === 'not_dev', name);
    assert.equal(sb.read(), env, `${name}: unchanged`);
    assert.equal(
      fs.existsSync(path.join(sb.stateDir, 'env-before.json')),
      false,
      `${name}: no backup`,
    );
    assert.ok(!e2s(sb.out).includes(DB_PASSWORD));
  }
  const prod = sandbox({
    env: BASE_ENV.replace('ENVIRONMENT=dev', 'ENVIRONMENT=prod'),
  });
  t.after(prod.done);
  await assert.rejects(
    runSetup(prod.opts),
    (e) => e.code === 'unknown_settings',
  );
  const extra = sandbox({
    env: BASE_ENV.replace('SCOPES=posts:read', 'SCOPES=posts:read,posts:write'),
  });
  t.after(extra.done);
  await assert.rejects(
    runSetup(extra.opts),
    (e) => e.code === 'unknown_settings',
    'existing token already has more than read',
  );
});
const e2s = (lines) => lines.join('\n');

test('setup refuses unsafe files and folders (permissions, git, symlink, target)', async (t) => {
  const expectStop = async (name, prep, code) => {
    const sb = sandbox();
    t.after(sb.done);
    const before = sb.read();
    prep(sb);
    await assert.rejects(
      runSetup(sb.opts),
      (e) => e instanceof Stop && e.code === code,
      name,
    );
    if (fs.existsSync(sb.envFile) && !fs.lstatSync(sb.envFile).isSymbolicLink())
      assert.equal(sb.read(), before, `${name}: env unchanged`);
  };
  await expectStop(
    'env 644',
    (sb) => fs.chmodSync(sb.envFile, 0o644),
    'env_file',
  );
  await expectStop(
    'env missing',
    (sb) => fs.rmSync(sb.envFile),
    'env_file_missing',
  );
  await expectStop(
    'env not ignored',
    (sb) => fs.writeFileSync(path.join(sb.repo, '.gitignore'), ''),
    'env_file',
  );
  await expectStop(
    'env tracked',
    (sb) => execFileSync('git', ['-C', sb.repo, 'add', '-f', '.env.local']),
    'env_file',
  );
  await expectStop(
    'env symlink',
    (sb) => {
      const real = path.join(sb.root, 'elsewhere.env');
      fs.renameSync(sb.envFile, real);
      fs.symlinkSync(real, sb.envFile);
    },
    'env_file',
  );
  await expectStop(
    'state dir 755',
    (sb) =>
      fs.mkdirSync(sb.stateDir, { mode: 0o755 }) ??
      fs.chmodSync(sb.stateDir, 0o755),
    'state_dir',
  );
  await expectStop(
    'target missing',
    (sb) => fs.rmSync(sb.opts.targetFile),
    'target',
  );
  await expectStop(
    'target 644',
    (sb) => fs.chmodSync(sb.opts.targetFile, 0o644),
    'target',
  );
  await expectStop(
    'env outside the project',
    (sb) => {
      sb.opts.envFile = path.join(sb.root, 'outside.env');
      fs.writeFileSync(sb.opts.envFile, BASE_ENV, { mode: 0o600 });
    },
    'env_file',
  );
});

test('setup never overwrites a backup that does not match; restore refuses later changes', async (t) => {
  const sb = sandbox();
  t.after(sb.done);
  fs.mkdirSync(sb.stateDir, { mode: 0o700 });
  fs.chmodSync(sb.stateDir, 0o700);
  const stale = JSON.stringify({
    version: 1,
    envFile: sb.envFile,
    managed: { AGENT_API_SCOPES: 'x' },
  });
  fs.writeFileSync(path.join(sb.stateDir, 'env-before.json'), stale, {
    mode: 0o600,
  });
  await assert.rejects(runSetup(sb.opts), (e) => e.code === 'backup_mismatch');
  assert.equal(
    fs.readFileSync(path.join(sb.stateDir, 'env-before.json'), 'utf8'),
    stale,
  );
  assert.equal(sb.read(), BASE_ENV);
  fs.renameSync(
    path.join(sb.stateDir, 'env-before.json'),
    path.join(sb.root, 'moved-aside.json'),
  );

  // agent lines edited after setup → restore stops and changes nothing
  await runSetup(sb.opts);
  const edited = sb
    .read()
    .replace(
      'AGENT_API_ALLOWED_HOSTS=127.0.0.1:3000,localhost:3000',
      'AGENT_API_ALLOWED_HOSTS=127.0.0.1:3000',
    );
  fs.writeFileSync(sb.envFile, edited);
  await assert.rejects(
    runRestore(sb.opts),
    (e) => e.code === 'changed_after_setup',
  );
  assert.equal(sb.read(), edited);
  assert.ok(
    fs.existsSync(path.join(sb.stateDir, 'tokens.env')),
    'tokens kept until a clean restore',
  );
  // put the agent line back, change an unrelated line: restore keeps the unrelated change
  fs.writeFileSync(
    sb.envFile,
    edited
      .replace(
        'AGENT_API_ALLOWED_HOSTS=127.0.0.1:3000',
        'AGENT_API_ALLOWED_HOSTS=127.0.0.1:3000,localhost:3000',
      )
      .replace('SOME_OTHER=keep me', 'SOME_OTHER=changed later'),
  );
  assert.equal(await runRestore(sb.opts), 0);
  assert.equal(
    sb.read(),
    BASE_ENV.replace('SOME_OTHER=keep me', 'SOME_OTHER=changed later'),
  );
  assert.ok(
    sb.out.some((l) =>
      l.includes('other (non-agent) lines changed since setup'),
    ),
  );

  // restore with a backup that differs from a rotated baseline stops
  const sb2 = sandbox();
  t.after(sb2.done);
  await runSetup(sb2.opts);
  fs.writeFileSync(
    sb2.envFile,
    BASE_ENV.replace(sha(OLD_TOKEN), 'e'.repeat(64)),
  );
  await assert.rejects(
    runRestore(sb2.opts),
    (e) => e.code === 'baseline_mismatch',
  );
});

test('tokens: one-time, dev-only formats, private file; output redaction', (t) => {
  const a = newTokens();
  const b = newTokens();
  assert.notEqual(a.general, b.general);
  assert.match(a.general, /^ozag_dev_[A-Za-z0-9_-]{64}$/);
  assert.match(a.approval, /^ozap_dev_[A-Za-z0-9_-]{64}$/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm5-tok-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'tokens.env'), tokensText(a), {
    mode: 0o644,
  });
  assert.throws(
    () => readTokens(dir),
    (e) => e.code === 'tokens',
  );
  fs.chmodSync(path.join(dir, 'tokens.env'), 0o600);
  assert.deepEqual(readTokens(dir), a);
  const line = safe(
    `x ${a.general} ${a.approval} ${DB_URL} nonce=${'N'.repeat(43)} password=hunter2 ${'f'.repeat(64)}`,
  );
  for (const s of [
    a.general,
    a.approval,
    DB_PASSWORD,
    'N'.repeat(43),
    'hunter2',
    'f'.repeat(64),
  ])
    assert.ok(!line.includes(s));
});

// ---------------------------------------------------------------- smoke runner over the real routes
const quiet = {
  '@/server/logging': {
    logEvent: () => {},
    logError: () => {},
    withRequestLogging: (_r, h) => h,
  },
};
function fakeServer(tokens) {
  const clock = { t: Date.parse('2026-12-18T01:00:00Z') };
  const now = () => clock.t;
  const env = {
    AGENT_API_ENABLED: 'true',
    AGENT_API_ENVIRONMENT: 'dev',
    AGENT_API_TOKEN_SHA256: sha(tokens.general),
    AGENT_API_SCOPES: 'posts:read,posts:draft,posts:write',
    AGENT_API_ALLOWED_HOSTS: '127.0.0.1:3000',
    AGENT_API_WRITES_ENABLED: 'true',
    AGENT_APPROVAL_TOKEN_SHA256: sha(tokens.approval),
    AGENT_APPROVER_SHA256: sha(tokens.approverId),
  };
  const svc = load('src/server/services/agent-operations.ts');
  const store = memoryStore(svc, { now, categories: ['DEV_LOG', 'TECH'] });
  const { readAgentConfig } = load('src/server/agent/config.ts');
  const cfg = readAgentConfig(env);
  const operationService = svc.createOperationService({
    store,
    now,
    approval: () => ({ approverSha256: cfg.approval.approverSha256 }),
  });
  const authMod = load('src/server/agent/auth.ts', quiet, env);
  const config = () => cfg;
  const auth = {
    ...authMod,
    authenticateAgent: authMod.createAgentAuthenticator({
      config,
      now,
      log: () => {},
    }),
    authenticateApprover: authMod.createApproverAuthenticator({
      config,
      now,
      log: () => {},
    }),
  };
  // reads straight from the memory store's posts, like post-read-core does from the DB
  const copy = (c, body) =>
    c
      ? {
          title: c.title,
          summary: c.summary,
          ...(body ? { body: c.body } : {}),
        }
      : { title: '', summary: '' };
  const row = (p, body) => ({
    id: p.id,
    version: p.version,
    slug: p.slug,
    category: p.category,
    isVisible: p.isVisible,
    createdAt: '',
    updatedAt: '',
    translations: {
      ko: copy(p.translations?.ko, body),
      en: copy(p.translations?.en, body),
    },
  });
  const readCore = {
    async queryPostList(search) {
      const q = search.keyword.trim().toLowerCase();
      return [...store.posts.values()]
        .filter((p) => !p.deleted)
        .filter(
          (p) =>
            !q ||
            [
              p.slug,
              ...Object.values(p.translations ?? {}).flatMap((c) => [
                c.title,
                c.summary,
              ]),
            ]
              .join(' ')
              .toLowerCase()
              .includes(q),
        )
        .filter((p) => !search.category || p.category === search.category)
        .filter(
          (p) => !search.status || p.isVisible === (search.status === '공개'),
        )
        .map((p) => row(p, false));
    },
    async queryPost(id) {
      const p = store.posts.get(id);
      return p && !p.deleted ? row(p, true) : null;
    },
  };
  const fakes = {
    ...quiet,
    '@/server/agent/auth': auth,
    '@/server/agent/operations-runtime': { operationService },
    '@/server/services/post-read-core': readCore,
  };
  const r = (f) => load(f, fakes, env);
  const routes = {
    posts: r('src/app/api/agent/posts/route.ts'),
    post: r('src/app/api/agent/posts/[id]/route.ts'),
    ops: r('src/app/api/agent/operations/route.ts'),
    op: r('src/app/api/agent/operations/[id]/route.ts'),
    approvals: r('src/app/api/agent/approvals/[id]/route.ts'),
    reissue: r('src/app/api/agent/approvals/[id]/reissue/route.ts'),
  };
  const requests = [];
  async function fetchImpl(url, init) {
    const u = new URL(url);
    assert.equal(
      u.origin,
      'http://127.0.0.1:3000',
      'runner only talks to the local dev server',
    );
    requests.push({
      method: init.method,
      path: u.pathname,
      t: clock.t,
      general: /^Bearer ozag_/.test(init.headers?.authorization ?? ''),
    });
    const request = new Request(url, {
      method: init.method,
      headers: { host: u.host, ...init.headers },
      body: init.body,
    });
    const p = u.pathname.split('/').slice(3);
    const ctx = (id) => ({ params: Promise.resolve({ id }) });
    let route;
    let c;
    if (p[0] === 'posts')
      [route, c] = p[1] ? [routes.post, ctx(p[1])] : [routes.posts];
    else if (p[0] === 'operations')
      [route, c] = p[1] ? [routes.op, ctx(p[1])] : [routes.ops];
    else if (p[0] === 'approvals')
      [route, c] =
        p[2] === 'reissue'
          ? [routes.reissue, ctx(p[1])]
          : [routes.approvals, ctx(p[1])];
    const handler = route?.[init.method];
    const res = handler
      ? await handler(request, c)
      : new Response('{"error":"not_found"}', { status: 404 });
    const headers = new Headers(res.headers);
    headers.set('date', new Date(clock.t).toUTCString());
    return new Response(await res.text(), { status: res.status, headers });
  }
  return { clock, now, store, fetchImpl, requests };
}

function smokeSandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm5-smoke-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, 'm5');
  fs.mkdirSync(stateDir, { mode: 0o700 });
  fs.chmodSync(stateDir, 0o700);
  const tokens = newTokens();
  fs.writeFileSync(path.join(stateDir, 'tokens.env'), tokensText(tokens), {
    mode: 0o600,
  });
  const server = fakeServer(tokens);
  const runId = newRunId(new Date(server.clock.t));
  createRunState(stateDir, runId, new Date(server.clock.t));
  const out = [];
  const smoke = (over = {}) =>
    createSmoke({
      runId,
      stateDir,
      fetchImpl: server.fetchImpl,
      now: server.now,
      sleep: async (ms) => {
        server.clock.t += ms;
      },
      paceMs: 1100,
      say: (s) => out.push(s),
      ...over,
    });
  return { root, stateDir, tokens, server, runId, out, smoke };
}

test('smoke runner: every stage passes against the real routes, cleanup leaves nothing, user posts untouched', async (t) => {
  const sb = smokeSandbox(t);
  const { store, clock } = sb.server;
  const user = store.addPost({ isVisible: true });
  const userBefore = structuredClone(user);
  const s = sb.smoke();
  const runStage = async (name) => {
    const code = await s.run(name);
    assert.equal(
      code,
      0,
      `${name}:\n${sb.out.filter((l) => /FAIL|RECOVERY|WAIT|STOP/.test(l)).join('\n')}`,
    );
  };
  await runStage('regress');
  await runStage('private');
  await runStage('approval');
  assert.equal(await s.run('expiry'), 3, 'expiry waits for 15 minutes');
  clock.t += 16 * 60_000;
  await runStage('expiry');
  await runStage('concurrency');
  assert.equal(
    await s.run('restore'),
    3,
    'window is full right after the concurrency stage',
  );
  assert.ok(sb.out.some((l) => l.startsWith('WAIT restore')));
  clock.t += 11 * 60_000;
  await runStage('restore');
  await runStage('long');
  await runStage('status');
  await runStage('cleanup');
  assert.ok(s.results.length > 90, `checks run: ${s.results.length}`);
  assert.ok(s.results.every((r) => r.ok));
  assert.ok(Object.keys(s.state.posts).length >= 8);
  for (const id of Object.keys(s.state.posts))
    assert.equal(
      store.posts.get(id).deleted,
      true,
      'soft deleted, not removed',
    );
  assert.deepEqual(
    store.posts.get(user.id),
    userBefore,
    'the existing post is unchanged',
  );
  assert.ok(
    ![...store.ops.values()].some((o) => o.resourceId === user.id),
    'no operation on the existing post',
  );
  assert.ok(
    ![...store.ops.values()].some((o) =>
      ['PENDING_APPROVAL', 'APPROVED', 'RUNNING'].includes(o.status),
    ),
  );
  // history kept: every run operation is still there, none removed
  assert.equal(
    [...store.ops.values()].filter((o) =>
      o.requestId.startsWith(`${sb.runId}-`),
    ).length,
    store.ops.size,
  );
  // output: checks only, no secrets or post text
  const text = sb.out.join('\n');
  for (const v of Object.values(sb.tokens)) assert.ok(!text.includes(v));
  assert.doesNotMatch(text, /[가-힣]{6,}/, 'no post body in the output');
  assert.doesNotMatch(text, /[A-Za-z0-9_-]{43}/);
  assert.match(
    text,
    /^PASS approval\/old approval value is dead \| expected=403:approval_mismatch \| actual=403:approval_mismatch$/m,
  );
  const log = fs.readFileSync(
    path.join(sb.stateDir, 'runs', `${sb.runId}.log`),
    'utf8',
  );
  for (const v of Object.values(sb.tokens)) assert.ok(!log.includes(v));
  assert.equal(
    fs.statSync(path.join(sb.stateDir, 'runs', `${sb.runId}.json`)).mode &
      0o777,
    0o600,
  );
  assert.ok(
    !fs
      .readFileSync(path.join(sb.stateDir, 'runs', `${sb.runId}.json`), 'utf8')
      .match(/nonce/i),
  );
  // pacing: never more than 60 general-token requests in any minute (the server limit)
  const times = sb.server.requests.filter((r) => r.general).map((r) => r.t);
  const busiest = Math.max(
    ...times.map(
      (t0) => times.filter((x) => x >= t0 && x < t0 + 60_000).length,
    ),
  );
  assert.ok(busiest <= 56, `busiest minute: ${busiest}`);
});

test('smoke runner (M6.2b): contract, nonce, race, dup and dupexpiry stages pass; leftovers are cleaned up', async (t) => {
  const sb = smokeSandbox(t);
  const { store, clock } = sb.server;
  const user = store.addPost({ isVisible: true });
  const userBefore = structuredClone(user);
  const s = sb.smoke({ expectEarlier: 0 });
  const runStage = async (name) => {
    const code = await s.run(name);
    assert.equal(
      code,
      0,
      `${name}:\n${sb.out.filter((l) => /FAIL|RECOVERY|WAIT|STOP/.test(l)).join('\n')}`,
    );
  };
  await runStage('regress');
  await runStage('contract');
  await runStage('nonce');
  await runStage('race');
  await runStage('dup');
  assert.equal(await s.run('dupexpiry'), 3, 'the waiting card has not expired');
  clock.t += 16 * 60_000;
  await runStage('dupexpiry');
  await runStage('cleanup');
  assert.ok(s.results.every((r) => r.ok));
  assert.ok(s.results.length > 100, `checks run: ${s.results.length}`);
  const rows = [...store.ops.values()];
  assert.ok(
    rows.some(
      (o) => o.status === 'STALE' && o.errorCode === 'duplicate_changed',
    ),
    'the stale-duplicate case ran',
  );
  assert.ok(rows.some((o) => o.status === 'EXPIRED'));
  assert.ok(rows.some((o) => o.status === 'CANCELLED'));
  assert.ok(
    rows.every((o) => !['PENDING_APPROVAL', 'APPROVED'].includes(o.status)),
    'nothing pending after cleanup',
  );
  for (const id of Object.keys(s.state.posts))
    assert.equal(
      store.posts.get(id).deleted,
      true,
      'soft deleted, not removed',
    );
  assert.ok(Object.keys(s.state.posts).length >= 8);
  assert.deepEqual(store.posts.get(user.id), userBefore);
  const text = sb.out.join('\n');
  for (const secret of [
    sb.tokens.general,
    sb.tokens.approval,
    sb.tokens.approverId,
  ])
    assert.equal(text.includes(secret), false, 'a secret reached the output');
  assert.doesNotMatch(
    text,
    /[A-Za-z0-9_-]{43}/,
    'no nonce-like value in output',
  );
  // approval routes only ever got the approval token; reads only the general one
  assert.ok(
    sb.server.requests
      .filter((q) => q.path.includes('/approvals/'))
      .every(
        (q) =>
          !q.general || q.path.includes('00000000-0000-4000-8000-000000000000'),
      ),
  );
});

test('smoke runner: refuses posts it did not create, before any request', async (t) => {
  const sb = smokeSandbox(t);
  const user = sb.server.store.addPost({ isVisible: false });
  const s = sb.smoke();
  const before = sb.server.requests.length;
  for (const body of [
    { kind: 'post.save', postId: user.id, baseVersion: 1, isVisible: true },
    { kind: 'post.delete', targets: [{ postId: user.id, baseVersion: 1 }] },
    { kind: 'post.restore', targets: [{ postId: user.id, baseVersion: 1 }] },
  ])
    await assert.rejects(
      s.submit(body, 'x'),
      (e) => e instanceof Stop && e.code === 'not_owned',
    );
  assert.equal(sb.server.requests.length, before, 'nothing was sent');
  assert.throws(
    () => s.assertOwned([user.id]),
    (e) => e.code === 'not_owned',
  );
  // only the local dev server and a well-formed run ID
  assert.throws(
    () => sb.smoke({ base: 'http://blog.example.com' }),
    (e) => e.code === 'base_url',
  );
  assert.throws(
    () => sb.smoke({ runId: 'm5-bad' }),
    (e) => e.code === 'run',
  );
  assert.deepEqual(STAGES.includes('cleanup'), true);
  // cleanup adopts only titles that start with this run's marker
  const quoting = sb.server.store.addPost({
    title: `메모: [M5 ${sb.runId}] 결과`,
  });
  const otherRun = sb.server.store.addPost({
    title: '[M5 m5-202601010000-ffff] 예전 실행',
  });
  const snapshot = structuredClone([...sb.server.store.posts.values()]);
  assert.equal(await s.run('cleanup'), 0);
  assert.deepEqual([...sb.server.store.posts.values()], snapshot);
  assert.ok(!s.state.posts[quoting.id] && !s.state.posts[otherRun.id]);
});

test('smoke runner: an interrupted stage reports recovery, and cleanup finds the leftovers', async (t) => {
  const sb = smokeSandbox(t);
  const s = sb.smoke();
  assert.equal(await s.run('private'), 0);
  // interrupt the approval stage right after the first pending request
  let n = 0;
  const flaky = sb.smoke({
    fetchImpl: async (url, init) => {
      if (
        init.method === 'POST' &&
        url.endsWith('/api/agent/operations') &&
        ++n === 3
      )
        throw new Error('connection reset');
      return sb.server.fetchImpl(url, init);
    },
  });
  assert.equal(await flaky.run('approval'), 1);
  assert.ok(
    sb.out.some((l) =>
      l.startsWith(
        `RECOVERY needed: run "smoke.mjs cleanup --run ${sb.runId}"`,
      ),
    ),
  );
  // lose the run state's post list too: cleanup finds them again by the run marker
  const fresh = sb.smoke();
  fresh.state.posts = {};
  assert.equal(
    await fresh.run('cleanup'),
    0,
    sb.out.filter((l) => l.startsWith('FAIL')).join('\n'),
  );
  const mine = [...sb.server.store.posts.values()];
  assert.ok(mine.length >= 2 && mine.every((p) => p.deleted));
  assert.ok(
    ![...sb.server.store.ops.values()].some(
      (o) => o.status === 'PENDING_APPROVAL',
    ),
  );
});

test('long fake texts are Korean-heavy and deterministic', () => {
  const a = fakeKorean(30000, 11);
  assert.equal(a, fakeKorean(30000, 11));
  assert.ok(a.length <= 30000 && a.length > 29000);
  assert.ok((a.match(/[가-힣]/g) ?? []).length > 20000);
});

// ---------------------------------------------------------------- dbcheck over a fake pg client
const DEV = {
  database: 'oz_fake',
  appUser: 'app_fake',
  serverIp: /^192\.0\.2\.9(\/32)?$/,
  version: /^17\.6\b/,
};
function fakePg(answers = {}) {
  const sql = [];
  const client = {
    sql,
    async query(text, params) {
      sql.push(text.replace(/\s+/g, ' ').trim());
      for (const [re, fn] of answers.list ?? [])
        if (re.test(text)) return fn(text, params);
      return { rows: [], rowCount: 0 };
    },
  };
  return client;
}

test('dbcheck: identity stops on any other database, account or server', async () => {
  const ident = (row) => {
    const pg = fakePg({
      list: [
        [/current_database/, () => ({ rows: [row] })],
        [/has_table_privilege/, () => ({ rows: [] })],
      ],
    });
    const out = [];
    return identity(
      async (q) => (await pg.query(q)).rows,
      DEV,
      reporter((s) => out.push(s)),
    );
  };
  const ok = {
    db: 'oz_fake',
    usr: 'app_fake',
    ip: '192.0.2.9/32',
    ver: '17.6 (Debian)',
  };
  for (const bad of [
    { db: 'oz_prod' },
    { usr: 'admin_fake' },
    { ip: '192.0.2.10/32' },
    { ver: '16.2' },
  ])
    await assert.rejects(ident({ ...ok, ...bad }), (e) => e.code === 'not_dev');
  await ident(ok);
});

test('dbcheck: constraint checks stay in one rolled-back transaction; no TRUNCATE, no real DELETE', async () => {
  const fail = (code, constraint) => () => {
    throw Object.assign(new Error('x'), { code, constraint });
  };
  let inserts = 0;
  const pg = fakePg({
    list: [
      [/^delete/i, fail('42501')],
      [
        /insert into "AgentOperation"/,
        (_t, p) => {
          inserts++;
          if (p[4].length > 262144)
            fail('23514', 'AgentOperation_payload_size_check')();
          if (p[2] === 'PENDING_APPROVAL')
            fail('23514', 'AgentOperation_approval_nonce_required_check')();
          if (p[0] === 'Bad Source')
            fail('23514', 'AgentOperation_source_check')();
          if (p[5] === 'xyz')
            fail('23514', 'AgentOperation_contentHash_check')();
          return { rows: [{ id: 'row' }], rowCount: 1 };
        },
      ],
      [/^update/i, () => ({ rows: [], rowCount: 1 })],
      [/count\(\*\)/, () => ({ rows: [{ n: 0 }] })],
    ],
  });
  const out = [];
  const r = reporter((s) => out.push(s));
  await constraints(pg, r, '20261218010000');
  assert.deepEqual(r.fails, [], out.join('\n'));
  assert.equal(inserts, 5);
  assert.equal(pg.sql[0], 'begin');
  assert.ok(pg.sql.includes('rollback'));
  assert.ok(
    pg.sql.indexOf('rollback') >
      pg.sql.findLastIndex((s) => /insert|update/i.test(s)),
  );
  assert.ok(!pg.sql.some((s) => /truncate|drop|alter|grant/i.test(s)));
  assert.ok(
    pg.sql
      .filter((s) => /^delete/i.test(s))
      .every((s) => /where false$/i.test(s)),
  );
  assert.ok(!pg.sql.includes('commit'));
});

test('dbcheck: lock test holds the lock in a rolled-back transaction and cancels its own request', async () => {
  const tokens = newTokens();
  let locked = false;
  const holder = fakePg({
    list: [
      [/pg_advisory_xact_lock/, () => ((locked = true), { rows: [] })],
      [/^rollback/, () => ((locked = false), { rows: [] })],
    ],
  });
  const observer = fakePg({
    list: [
      [/pg_locks/, () => ({ rows: [{ n: locked ? 1 : 0 }] })],
      [/count\(\*\)/, () => ({ rows: [{ n: 0 }] })],
    ],
  });
  let clock = 0;
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({
      path: new URL(url).pathname,
      auth: init.headers.authorization.slice(7, 12),
      locked,
    });
    if (url.endsWith('/api/agent/operations')) {
      if (locked) {
        clock += 5000;
        return new Response('{"error":"unavailable"}', { status: 503 });
      }
      return new Response(
        JSON.stringify({
          operation: {
            id: '00000000-0000-4000-8000-000000000001',
            approvalReason: 'requested',
          },
          approval: { nonce: 'n'.repeat(43), contentHash: 'c'.repeat(64) },
        }),
        { status: 202 },
      );
    }
    return new Response('{"approval":{"status":"CANCELLED"}}', { status: 200 });
  };
  const out = [];
  const r = reporter((s) => out.push(s));
  await lockTest({
    holder,
    observer,
    runId: 'm5-202612180100-abcd',
    tokens,
    fetchImpl,
    sleep: async () => {},
    now: () => clock,
    r,
  });
  assert.deepEqual(r.fails, [], out.join('\n'));
  assert.deepEqual(
    holder.sql.map((s) => s.split(' ')[0]),
    ['begin', 'select', 'rollback'],
  );
  assert.deepEqual(
    calls.map((c) => [c.path, c.auth, c.locked]),
    [
      ['/api/agent/operations', 'ozag_', true],
      ['/api/agent/operations', 'ozag_', false],
      [
        '/api/agent/approvals/00000000-0000-4000-8000-000000000001',
        'ozap_',
        false,
      ],
    ],
  );
  assert.ok(!out.join('\n').includes(tokens.general));
});

test('dbcheck: snapshot comparison flags changed user posts and leftover test posts', () => {
  const snap = (over = {}) => ({
    posts: { total: 10 },
    operations: [{ status: 'SUCCEEDED', n: 3, m5: false }],
    m5Posts: {},
    existing: { count: 10, sha256: 'a'.repeat(64) },
    ...over,
  });
  const cmp = (a, b) => {
    const r = reporter(() => {});
    compareSnapshots(a, b, r);
    return r.fails;
  };
  assert.deepEqual(
    cmp(
      snap(),
      snap({
        posts: { total: 18 },
        m5Posts: { deleted: 8 },
        operations: [
          { status: 'SUCCEEDED', n: 3, m5: false },
          { status: 'SUCCEEDED', n: 40, m5: true },
        ],
      }),
    ),
    [],
  );
  assert.equal(
    cmp(snap(), snap({ existing: { count: 10, sha256: 'b'.repeat(64) } }))
      .length,
    1,
  );
  assert.equal(
    cmp(
      snap(),
      snap({ posts: { total: 19 }, m5Posts: { live: 1, deleted: 8 } }),
    ).length,
    1,
  );
  assert.equal(
    cmp(
      snap(),
      snap({ operations: [{ status: 'SUCCEEDED', n: 2, m5: false }] }),
    ).length,
    1,
  );
});

// ------------------------------------------------------------ M6.2b dbcheck
const goodSnap = (over = {}) => ({
  posts: { total: 24, active: 14, deleted: 10, visible: 3 },
  translations: 40,
  operations: [
    { status: 'SUCCEEDED', n: 20, m5: true },
    { status: 'CANCELLED', n: 6, m5: true },
    { status: 'STALE', n: 4, m5: true },
  ],
  m5Posts: { deleted: 9 },
  existing: { count: 15, sha256: 'a'.repeat(64) },
  history: { count: 30, sha256: 'b'.repeat(64) },
  ...over,
});
const guard = (snap, reference) => {
  const out = [];
  const r = reporter((x) => out.push(x));
  baselineGuard(snap, reference, r);
  return { fails: r.fails, out };
};

test('dbcheck baseline: only the exact M5 end state passes; any difference stops before writes', () => {
  assert.deepEqual(M62B_BASELINE, {
    postsTotal: 24,
    postsActive: 14,
    postsDeleted: 10,
    existingPosts: 15,
    m5TestPosts: 9,
    operationsTotal: 30,
  });
  const ref = goodSnap();
  assert.deepEqual(guard(goodSnap(), ref).fails, []);
  const op = (status, n) => ({ status, n, m5: true });
  const cases = {
    'an extra post': goodSnap({
      posts: { total: 25, active: 15, deleted: 10 },
    }),
    'a missing post': goodSnap({
      posts: { total: 23, active: 14, deleted: 9 },
    }),
    'an existing post deleted': goodSnap({
      posts: { total: 24, active: 13, deleted: 11 },
    }),
    'a test post missing': goodSnap({ m5Posts: { deleted: 8 } }),
    'a live M5 test post': goodSnap({ m5Posts: { live: 1, deleted: 8 } }),
    'an extra operation row': goodSnap({
      operations: [op('SUCCEEDED', 21), op('CANCELLED', 6), op('STALE', 4)],
    }),
    'work waiting for approval': goodSnap({
      operations: [
        op('SUCCEEDED', 19),
        op('PENDING_APPROVAL', 1),
        op('CANCELLED', 6),
        op('STALE', 4),
      ],
    }),
    'approved work not run': goodSnap({
      operations: [
        op('SUCCEEDED', 19),
        op('APPROVED', 1),
        op('CANCELLED', 6),
        op('STALE', 4),
      ],
    }),
    'a changed existing post': goodSnap({
      existing: { count: 15, sha256: 'c'.repeat(64) },
    }),
  };
  for (const [name, snap] of Object.entries(cases))
    assert.ok(guard(snap, ref).fails.length >= 1, name);
  assert.ok(guard(goodSnap(), null).fails.length >= 1, 'no reference snapshot');
  assert.ok(
    !guard(goodSnap(), ref)
      .out.join('\n')
      .match(/[0-9a-f]{64}/),
    'no fingerprint printed',
  );
});

test('dbcheck compare: the earlier operation history must stay exactly as it was', () => {
  const cmp = (a, b) => {
    const r = reporter(() => {});
    compareSnapshots(a, b, r);
    return r.fails;
  };
  const after = goodSnap({ posts: { total: 24, active: 15, deleted: 9 } });
  assert.deepEqual(cmp(goodSnap(), after), []);
  assert.equal(
    cmp(
      goodSnap(),
      goodSnap({ history: { count: 31, sha256: 'b'.repeat(64) } }),
    ).length,
    1,
  );
  assert.equal(
    cmp(
      goodSnap(),
      goodSnap({ history: { count: 30, sha256: 'd'.repeat(64) } }),
    ).length,
    1,
  );
  const old = goodSnap();
  delete old.history;
  assert.deepEqual(
    cmp(old, after),
    [],
    'older snapshots without a fingerprint are skipped',
  );
});

test('dbcheck run report: content keys, meta fields, duplicate cards, stale codes', async () => {
  const row = (over = {}) => ({
    status: 'SUCCEEDED',
    ra: false,
    action: 'CREATE',
    size: 3000,
    v: '2',
    actor: 'agent:dev',
    raw_md: false,
    has_nonce: false,
    ttl: 900,
    err: null,
    dupkey: 'e'.repeat(64),
    reason: null,
    dof: 0,
    meta_keys: ['actor', 'dupKey'],
    ...over,
  });
  const run = async (rows) => {
    const r = reporter(() => {});
    await runReport(async () => rows, 'm5-202612181300-abcd', r);
    return r.fails;
  };
  assert.deepEqual(
    await run([
      row(),
      row({
        status: 'STALE',
        ra: true,
        has_nonce: true,
        err: 'duplicate_changed',
        reason: 'requested',
        meta_keys: ['actor', 'approvalReason', 'dupKey'],
      }),
      row({
        status: 'STALE',
        ra: true,
        has_nonce: true,
        action: 'UPDATE',
        dupkey: null,
        err: 'target_changed',
        meta_keys: ['actor', 'approvalReason'],
      }),
      row({
        status: 'PENDING_APPROVAL',
        ra: true,
        has_nonce: true,
        reason: 'duplicate_create',
        dof: 2,
        meta_keys: ['actor', 'approvalReason', 'dupKey', 'duplicateOf'],
      }),
      row({ status: 'FAILED', ra: true, has_nonce: true, err: 'internal' }),
    ]),
    [],
  );
  assert.equal(
    (await run([row({ dupkey: null })])).length,
    1,
    'new post without a content key',
  );
  assert.equal(
    (await run([row({ action: 'DELETE', dupkey: 'e'.repeat(64) })])).length,
    1,
    'a key on a non-create row',
  );
  assert.equal(
    (await run([row({ meta_keys: ['actor', 'dupKey', 'title'] })])).length,
    1,
    'text in meta',
  );
  assert.equal(
    (
      await run([
        row({
          status: 'PENDING_APPROVAL',
          ra: true,
          has_nonce: true,
          reason: 'duplicate_create',
          dof: 0,
        }),
      ])
    ).length,
    1,
  );
  assert.equal((await run([row({ status: 'STALE', err: 'other' })])).length, 1);
  assert.equal(
    (await run([row({ status: 'FAILED', err: 'weird' })])).length,
    1,
  );
});

/** information_schema rows for the expected columns; change = field overrides, or null to drop the column. */
function schemaRows(change = {}, column = 'resourceId') {
  return SCHEMA_EXPECT.flatMap((e) => {
    const row = {
      t: e.table,
      c: e.column,
      dt: e.dataType,
      len: e.length,
      udt: e.udt ?? e.dataType,
      nl: e.nullable ? 'YES' : 'NO',
    };
    if (e.column !== column || e.table !== 'AgentOperation') return [row];
    return change === null ? [] : [{ ...row, ...change }];
  });
}

test('dbcheck sql: the M6.2 SQL shapes are only read, and the checks notice wrong types or counts', async () => {
  const answers = (over = {}) => {
    const a = {
      rows: schemaRows(),
      edge: { at_edge: false, inside_edge: true },
      all: 30,
      ...over,
    };
    return fakePg({
      list: [
        [/information_schema/, () => ({ rows: a.rows })],
        [/at_edge/, () => ({ rows: [a.edge] })],
        [
          /any\(\$1::text\[\]\)/,
          (_t, p) => ({
            rows: [
              {
                n:
                  p[0] === null || p[0].length > 1
                    ? a.all
                    : p[0][0] === 'SUCCEEDED'
                      ? 30
                      : 0,
              },
            ],
          }),
        ],
        [
          /^select count\(\*\)::int n from "AgentOperation"$/,
          () => ({ rows: [{ n: a.all }] }),
        ],
        [/dupKey'\s*=/, () => ({ rows: [{ n: 0 }] })],
        [/exists \(select 1 from "Post"/, () => ({ rows: [{ n: 12 }] })],
        [/dupKey' is null/, () => ({ rows: [{ n: 30 }] })],
      ],
    });
  };
  const run = async (over) => {
    const pg = answers(over);
    const r = reporter(() => {});
    await sqlCheck(async (q, p) => (await pg.query(q, p)).rows, r);
    return { fails: r.fails, sql: pg.sql };
  };
  const ok = await run();
  assert.deepEqual(ok.fails, []);
  assert.ok(
    ok.sql.every((x) => /^select /i.test(x)),
    'only SELECT statements',
  );
  // exact schema match: only varchar(100) is right for resourceId; everything else fails that one check
  const resourceFails = async (change) => {
    const out = await run({ rows: schemaRows(change) });
    return out.fails.filter((f) => f.includes('resourceId'));
  };
  const cases = {
    TEXT: { dt: 'text', len: null },
    'VARCHAR(10)': { len: 10 },
    'VARCHAR(255)': { len: 255 },
    'VARCHAR without a length': { len: null },
    'another data type': { dt: 'integer', len: null },
    'NOT NULL instead of nullable': { nl: 'NO' },
  };
  for (const [name, change] of Object.entries(cases))
    assert.equal((await resourceFails(change)).length, 1, name);
  assert.equal(
    (await run({ rows: schemaRows(null) })).fails.filter((f) =>
      f.includes('resourceId'),
    ).length,
    1,
    'column missing',
  );
  // other columns: wrong type, wrong length, wrong enum, missing, wrong table
  const other = async (column, change) =>
    (await run({ rows: schemaRows(change, column) })).fails;
  assert.equal((await other('payload', { dt: 'json' })).length, 1);
  assert.equal((await other('contentHash', { len: 128 })).length, 1);
  assert.equal((await other('status', { udt: 'SomethingElse' })).length, 1);
  assert.equal(
    (await other('expiresAt', { dt: 'timestamp without time zone' })).length,
    1,
  );
  assert.equal((await other('id', { dt: 'text' })).length, 1);
  assert.equal(
    (
      await run({
        rows: schemaRows().filter(
          (x) => !(x.t === 'Post' && x.c === 'version'),
        ),
      })
    ).fails.length,
    1,
  );
  assert.equal(
    (await run({ edge: { at_edge: true, inside_edge: true } })).fails.length,
    1,
  );
  assert.equal(
    (await run({ edge: { at_edge: false, inside_edge: false } })).fails.length,
    1,
  );
});

test('dbcheck lock-test2: an approval that cannot get the caller lock ends FAILED with nothing created, then only reports', async () => {
  const tokens = newTokens();
  const run = async ({
    outcome = 'ok',
    posts = 0,
    openRows = 0,
    stored,
  } = {}) => {
    let locked = false;
    const holder = fakePg({
      list: [
        [/pg_advisory_xact_lock/, () => ((locked = true), { rows: [] })],
        [/^rollback/, () => ((locked = false), { rows: [] })],
      ],
    });
    const observer = fakePg({
      list: [
        [/pg_locks/, () => ({ rows: [{ n: locked ? 1 : 0 }] })],
        [/PostTranslation/, () => ({ rows: [{ n: posts }] })],
        [
          /status in \('APPROVED','RUNNING'\)/,
          () => ({ rows: [{ n: openRows }] }),
        ],
        [
          /select status::text status/,
          () => ({
            rows: [
              stored ?? { status: 'FAILED', err: 'internal', approved: true },
            ],
          }),
        ],
        [/"requestId"=\$1/, () => ({ rows: [{ n: 0 }] })],
      ],
    });
    let clock = 0;
    const calls = [];
    const id = '00000000-0000-4000-8000-000000000002';
    const fetchImpl = async (url, init) => {
      const path = new URL(url).pathname;
      calls.push({
        path,
        auth: init.headers.authorization.slice(7, 12),
        locked,
      });
      if (path === '/api/agent/operations')
        return new Response(
          JSON.stringify({
            operation: { id },
            approval: { nonce: 'n'.repeat(43), contentHash: 'c'.repeat(64) },
          }),
          { status: 202 },
        );
      if (locked) {
        clock += 5000;
        const ran = outcome === 'ran';
        return new Response(
          JSON.stringify({
            approval: { status: 'APPROVED' },
            execution: ran
              ? { status: 'SUCCEEDED' }
              : { status: 'FAILED', errorCode: 'internal' },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          approval: { status: 'ALREADY_DECIDED' },
          execution: { status: 'FAILED', errorCode: 'internal' },
        }),
        { status: 200 },
      );
    };
    const out = [];
    const r = reporter((x) => out.push(x));
    await approvalLockTest({
      holder,
      observer,
      runId: 'm5-202612181300-abcd',
      tokens,
      fetchImpl,
      sleep: async () => {},
      now: () => clock,
      r,
    });
    return { r, out, calls, holder };
  };
  const ok = await run();
  assert.deepEqual(ok.r.fails, [], ok.out.join('\n'));
  assert.deepEqual(
    ok.holder.sql.map((x) => x.split(' ')[0]),
    ['begin', 'select', 'rollback'],
  );
  assert.deepEqual(
    ok.calls.map((c) => [c.path.split('/')[3], c.auth, c.locked]),
    [
      ['operations', 'ozag_', false],
      ['approvals', 'ozap_', true],
      ['approvals', 'ozap_', false],
    ],
  );
  assert.ok(!ok.out.join('\n').includes(tokens.general));
  assert.ok(!ok.out.join('\n').includes(tokens.approval));
  assert.ok(
    (await run({ outcome: 'ran' })).r.fails.length >= 1,
    'executing through the lock is a failure',
  );
  assert.ok(
    (await run({ posts: 1 })).r.fails.length >= 1,
    'a created post is a failure',
  );
  assert.ok(
    (await run({ openRows: 1 })).r.fails.length >= 1,
    'work left approved or running is a failure',
  );
  assert.ok(
    (await run({ stored: { status: 'APPROVED', err: null, approved: true } })).r
      .fails.length >= 1,
  );
});

// ------------------------------------------------------------ schema expectations and full-post fingerprint
test('dbcheck schema: the expectation table equals schema.prisma and the migrations, column by column', () => {
  const read = (f) => fs.readFileSync(path.join(process.cwd(), f), 'utf8');
  const prisma = read('prisma/schema.prisma');
  const migrations = fs
    .readdirSync(path.join(process.cwd(), 'prisma/migrations'))
    .filter((d) => /^\d+_/.test(d))
    .sort()
    .map((d) => read(`prisma/migrations/${d}/migration.sql`))
    .join('\n');
  const model = (name) =>
    prisma.match(new RegExp(`^model ${name} \\{([\\s\\S]*?)^\\}`, 'm'))?.[1] ??
    '';
  const table = (name) =>
    migrations.match(
      new RegExp(
        `CREATE TABLE "${name}" \\(([\\s\\S]*?)\\n\\s*(?:CONSTRAINT|\\);|\\))`,
      ),
    )?.[1] ?? '';
  const prismaType = (e) =>
    ({
      uuid: ['String', '@db.Uuid'],
      'character varying': ['String', `@db.VarChar(${e.length})`],
      character: ['String', `@db.Char(${e.length})`],
      jsonb: ['Json', '@db.JsonB'],
      boolean: ['Boolean', null],
      integer: ['Int', null],
      'timestamp with time zone': ['DateTime', '@db.Timestamptz(6)'],
      'USER-DEFINED': [e.udt, null],
    })[e.dataType];
  const sqlType = (e) =>
    ({
      uuid: 'UUID',
      'character varying': `VARCHAR(${e.length})`,
      character: `CHAR(${e.length})`,
      jsonb: 'JSONB',
      boolean: 'BOOLEAN',
      integer: 'INTEGER',
      'timestamp with time zone': 'TIMESTAMPTZ(6)',
      'USER-DEFINED': `"${e.udt}"`,
    })[e.dataType];
  assert.ok(SCHEMA_EXPECT.length >= 16);
  for (const e of SCHEMA_EXPECT) {
    const name = `${e.table}.${e.column}`;
    // schema.prisma
    const line = model(e.table)
      .split('\n')
      .find((l) => new RegExp(`^\\s*${e.column}\\s`).test(l));
    assert.ok(line, `${name}: not in schema.prisma`);
    const [, type, ...attrs] = line.trim().split(/\s+/);
    const [pt, attr] = prismaType(e);
    assert.equal(type.replace('?', ''), pt, `${name}: Prisma type`);
    assert.equal(type.endsWith('?'), e.nullable, `${name}: Prisma nullability`);
    if (attr)
      assert.ok(
        attrs.includes(attr),
        `${name}: Prisma ${attr} (got ${attrs.join(' ')})`,
      );
    // migration
    const sql = table(e.table)
      .split('\n')
      .find((l) => new RegExp(`^\\s*"${e.column}"\\s`).test(l));
    assert.ok(sql, `${name}: not in the migration`);
    assert.ok(
      sql.includes(` ${sqlType(e)}`),
      `${name}: migration type ${sqlType(e)} (got ${sql.trim()})`,
    );
    const notNull = /NOT NULL|PRIMARY KEY/.test(sql);
    assert.equal(notNull, !e.nullable, `${name}: migration nullability`);
  }
  // the column the failed check was about
  const rid = SCHEMA_EXPECT.find((e) => e.column === 'resourceId');
  assert.deepEqual(
    [rid.dataType, rid.length, rid.nullable],
    ['character varying', 100, true],
  );
});

test('dbcheck schema: compareSchema accepts the exact schema and names every kind of difference', () => {
  assert.deepEqual(compareSchema(schemaRows()), []);
  const one = (change) => compareSchema(schemaRows(change));
  assert.match(one({ dt: 'text', len: null })[0], /resourceId: type text/);
  assert.match(one({ len: 10 })[0], /length 10, expected 100/);
  assert.match(one({ len: 255 })[0], /length 255, expected 100/);
  assert.match(one({ len: null })[0], /length none, expected 100/);
  assert.match(
    compareSchema(schemaRows(null))[0],
    /resourceId: column missing/,
  );
  assert.match(one({ nl: 'NO' })[0], /nullable false, expected true/);
  const rows = schemaRows();
  rows.find((x) => x.c === 'status').udt = 'Other';
  assert.match(compareSchema(rows)[0], /status: enum Other/);
});

test("dbcheck snapshot: every post is fingerprinted, test posts included; this run's posts are left out", async () => {
  const seen = [];
  const rowsFor = (kind) => (kind === 'all' ? [{ id: 'a' }, { id: 'b' }] : []);
  const q = async (text, params) => {
    seen.push({ text: text.replace(/\s+/g, ' '), params });
    if (/select p\.id, p\.version/.test(text) && !/m5-%/.test(text))
      return rowsFor('all');
    if (/count\(\*\)::int total/.test(text))
      return [{ total: 2, active: 1, deleted: 1, visible: 1 }];
    if (/count\(\*\)::int n from "PostTranslation"/.test(text))
      return [{ n: 2 }];
    return [];
  };
  const { snapshot } =
    await import('../scripts/agent-operation/m5/dbcheck.mjs');
  const all = await snapshot(q, { excludeRun: 'm5-202612181500-abcd' });
  assert.equal(all.allPosts.count, 2);
  assert.match(all.allPosts.sha256, /^[0-9a-f]{64}$/);
  const query = seen.find(
    (x) =>
      /\$1::text is null or not exists/.test(x.text) &&
      /p\.id, p\.version/.test(x.text),
  );
  assert.ok(query, 'the all-posts query takes the run to leave out');
  assert.deepEqual(query.params, ['[M5 m5-202612181500-abcd]%']);
  assert.doesNotMatch(
    query.text,
    /deletedAt" is null/,
    'deleted posts are included',
  );
  seen.length = 0;
  const none = await snapshot(q);
  const plain = seen.find(
    (x) =>
      /\$1::text is null or not exists/.test(x.text) &&
      /p\.id, p\.version/.test(x.text),
  );
  assert.deepEqual(plain.params, [null], 'no run to leave out');
  assert.equal(none.allPosts.count, 2);
});

test('dbcheck compare: all 24 earlier posts, test posts included, must stay as they were', () => {
  const cmp = (a, b) => {
    const r = reporter(() => {});
    compareSnapshots(a, b, r);
    return r.fails;
  };
  const base = goodSnap({ allPosts: { count: 24, sha256: 'p'.repeat(64) } });
  const after = goodSnap({ allPosts: { count: 24, sha256: 'p'.repeat(64) } });
  assert.deepEqual(cmp(base, after), []);
  assert.equal(
    cmp(base, goodSnap({ allPosts: { count: 24, sha256: 'q'.repeat(64) } }))
      .length,
    1,
    'a test post changed',
  );
  assert.equal(
    cmp(base, goodSnap({ allPosts: { count: 23, sha256: 'p'.repeat(64) } }))
      .length,
    1,
    'a post is gone',
  );
  assert.deepEqual(
    cmp(goodSnap(), after),
    [],
    'a snapshot without the fingerprint is skipped',
  );
});
