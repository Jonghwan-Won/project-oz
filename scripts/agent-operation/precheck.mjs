// D-1: read-only pre-check before applying the AgentOperation migration to the DEV DB (oz_dev).
// Run only through precheck.sh (hidden password prompt). The dev DB admin password arrives on stdin,
// is used by this process and, for `prisma migrate status` only, by that child process's environment.
// Nothing is written to .env.local; no SQL here changes anything (BEGIN READ ONLY ... ROLLBACK).
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import {
  PROJECT,
  TARGET_MIGRATION,
  TARGET_SQL_PATH,
  expectedObjects,
  redact,
  repoMigrations,
  sha256,
  targetOrExit,
} from './expect.mjs';

// Expected DEV target from the local file outside the repository (stops before any DB access).
const { DEV, BASELINE_COUNTS } = targetOrExit();

const { Client } = createRequire(path.join(PROJECT, 'package.json'))('pg');
const lines = [];
const fails = [];
const out = (s = '') => {
  lines.push(s);
  console.log(s);
};
const check = (id, ok, detail = '') => {
  out(`${ok ? 'PASS' : 'FAIL'} ${id}${detail ? `: ${detail}` : ''}`);
  if (!ok) fails.push(id);
};
const logDir = path.join(os.homedir(), 'workspace/.agentop-logs');
const finish = (code) => {
  out(
    fails.length ? `\nPRECHECK_FAIL (${fails.join(', ')})` : '\nPRECHECK_PASS',
  );
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const file = path.join(
    logDir,
    `precheck-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`,
  );
  writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
  console.log(`result saved: ${file}`);
  process.exit(code ?? (fails.length ? 1 : 0));
};

if (process.cwd() !== PROJECT) {
  out('ABORT: run from ~/workspace/project-oz');
  finish(2);
}

// 0. Password from stdin (never from argv or env files)
const password = readFileSync(0, 'utf8');
if (!password) {
  out('ABORT: empty password');
  finish(2);
}

// 1. Static checks: the app URL must point at the same tunnel/DB; the SQL must be committed and as expected
const appUrl = process.env.DATABASE_URL
  ? new URL(process.env.DATABASE_URL)
  : null;
check(
  'S1 app DATABASE_URL targets the same dev tunnel',
  !!appUrl &&
    appUrl.hostname === DEV.host &&
    Number(appUrl.port) === DEV.port &&
    appUrl.pathname === `/${DEV.database}` &&
    decodeURIComponent(appUrl.username) === DEV.appUser,
  appUrl
    ? `host=${appUrl.hostname} port=${appUrl.port} db=${appUrl.pathname.slice(1)} user=${decodeURIComponent(appUrl.username)}`
    : 'missing',
);
check(
  'S2 MIGRATION_DATABASE_URL absent from env file',
  !process.env.MIGRATION_DATABASE_URL,
);
const git = (...a) => spawnSync('git', a, { cwd: PROJECT, encoding: 'utf8' });
const rel = path.relative(PROJECT, TARGET_SQL_PATH);
check(
  'S3 migration SQL committed and unmodified',
  git('ls-files', '--error-unmatch', rel).status === 0 &&
    git('status', '--porcelain', '--', rel).stdout.trim() === '',
  `HEAD=${git('rev-parse', '--short', 'HEAD').stdout.trim()} branch=${git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim()}`,
);
const sql = readFileSync(TARGET_SQL_PATH, 'utf8');
const exp = expectedObjects(sql);
out(
  `   target SQL sha256 (will be the Prisma checksum): ${sha256(Buffer.from(sql))}`,
);
check(
  'S4 SQL is one transaction, revokes app DELETE, no destructive statements',
  exp.transactional && exp.revokeBlock && exp.forbidden === null,
  exp.forbidden ? `found ${exp.forbidden}` : '',
);
check(
  'S5 SQL object counts',
  Object.keys(exp.enums).length === 3 &&
    exp.columns.length === 28 &&
    exp.checks.length === 15 &&
    exp.indexes.length === 5 &&
    exp.commentedColumns.length === 28 &&
    exp.tableComment,
  `enums=${Object.keys(exp.enums).length} columns=${exp.columns.length} checks=${exp.checks.length} indexes=${exp.indexes.length} column_comments=${exp.commentedColumns.length}`,
);

// 2. DB checks as the dev DB admin role, read only
const client = new Client({
  host: DEV.host,
  port: DEV.port,
  database: DEV.database,
  user: DEV.adminUser,
  password,
  connectionTimeoutMillis: 5000,
  statement_timeout: 5000,
  query_timeout: 7000,
  application_name: 'oz-agentop-precheck',
});
const q = async (text, params) => (await client.query(text, params)).rows;
let connected = false;
try {
  await client.connect();
  connected = true;
  await client.query('BEGIN READ ONLY');
  const [id] =
    await q(`select current_database() db, current_user usr, inet_server_addr()::text ip, current_setting('server_version') ver,
    current_setting('transaction_read_only') ro`);
  check(
    'D1 identity',
    id.db === DEV.database &&
      id.usr === DEV.adminUser &&
      DEV.serverIp.test(id.ip) &&
      DEV.version.test(id.ver) &&
      id.ro === 'on',
    `db=${id.db} user=${id.usr} server=${id.ip} version=${id.ver} read_only=${id.ro}`,
  );

  const repo = repoMigrations();
  const rows = await q(
    `select migration_name, checksum, finished_at is not null finished, rolled_back_at is not null rolled_back from _prisma_migrations order by migration_name`,
  );
  const byName = new Map(rows.map((r) => [r.migration_name, r]));
  const applied = repo.filter((m) => m.name !== TARGET_MIGRATION);
  check(
    'D2 12 applied migrations: finished, not rolled back, checksums match',
    rows.length === 12 &&
      applied.length === 12 &&
      applied.every(
        (m) =>
          byName.get(m.name)?.finished &&
          !byName.get(m.name).rolled_back &&
          byName.get(m.name).checksum === m.checksum,
      ),
    `db_rows=${rows.length} repo_applied=${applied.length}`,
  );
  check(
    'D3 only pending migration is the target, with no DB row yet',
    repo.length === 13 &&
      repo.at(-1).name === TARGET_MIGRATION &&
      !byName.has(TARGET_MIGRATION) &&
      rows.every((r) => repo.some((m) => m.name === r.migration_name)),
  );

  const [objs] = await q(
    `select to_regclass('public."AgentOperation"') is not null tbl,
    (select count(*)::int from pg_type t join pg_namespace n on n.oid=t.typnamespace where n.nspname='public' and t.typname = any($1)) enums,
    (select count(*)::int from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relname = any($2)) idx,
    (select count(*)::int from pg_constraint where conname = any($3)) cons`,
    [
      Object.keys(exp.enums),
      [...exp.indexes.map((i) => i.name), exp.primaryKey],
      [...exp.checks, exp.primaryKey],
    ],
  );
  check(
    'D4 no object or name the migration creates exists yet',
    !objs.tbl && objs.enums === 0 && objs.idx === 0 && objs.cons === 0,
    JSON.stringify(objs),
  );

  const [priv] =
    await q(`select has_schema_privilege('public','CREATE') can_create,
    (select defaclacl::text from pg_default_acl d join pg_namespace n on n.oid=d.defaclnamespace where pg_get_userbyid(d.defaclrole)=current_user and n.nspname='public' and d.defaclobjtype='r') table_default_acl`);
  check(
    'D5 admin can create in public; default ACL gives the app role DELETE (so the revoke block is needed)',
    priv.can_create &&
      (priv.table_default_acl ?? '').includes(`${DEV.appUser}=arwd/`),
    `create=${priv.can_create} default_acl=${priv.table_default_acl}`,
  );

  const [act] =
    await q(`select count(*) filter (where pid<>pg_backend_pid())::int others,
    count(*) filter (where state like 'idle in transaction%')::int idle_in_tx,
    count(*) filter (where wait_event_type='Lock')::int waiting,
    coalesce(max(extract(epoch from now()-xact_start)) filter (where pid<>pg_backend_pid() and xact_start is not null),0)::int longest_tx_s
    from pg_stat_activity where datname=current_database()`);
  check(
    'D6 no blocking activity (other sessions only informational)',
    act.idle_in_tx === 0 && act.waiting === 0 && act.longest_tx_s < 300,
    JSON.stringify(act),
  );

  const diffs = [];
  for (const [t, n] of Object.entries(BASELINE_COUNTS)) {
    const [{ c }] = await q(
      `select count(*)::int c from public.${client.escapeIdentifier(t)}`,
    );
    if (c !== n) diffs.push(`${t}:${n}->${c}`);
  }
  check(
    'D7 row counts equal stage A baseline (18 tables)',
    diffs.length === 0,
    diffs.join(', ') || 'all equal',
  );
} catch (e) {
  check(
    connected ? 'D read-only queries' : 'D0 admin login over the tunnel',
    false,
    `code=${e.code ?? '-'} ${redact(e.message)}`,
  );
} finally {
  if (connected) {
    try {
      await client.query('ROLLBACK');
    } catch {}
  }
  await client.end().catch(() => {});
}

// 3. prisma migrate status (read only). The admin URL exists only in this child's environment.
if (!fails.some((f) => f.startsWith('D0'))) {
  const url = `postgresql://${encodeURIComponent(DEV.adminUser)}:${encodeURIComponent(password)}@${DEV.host}:${DEV.port}/${DEV.database}`;
  const r = spawnSync('npx', ['prisma', 'migrate', 'status'], {
    cwd: PROJECT,
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, MIGRATION_DATABASE_URL: url },
  });
  const text = redact(`${r.stdout ?? ''}\n${r.stderr ?? ''}`)
    .split(password)
    .join('[redacted]');
  const pending =
    text
      .match(/not yet been applied:\s*\n([\s\S]*?)(\n\s*\n|To apply)/)?.[1]
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean) ?? [];
  out('\n## prisma migrate status');
  out(
    text
      .split('\n')
      .filter(
        (l) =>
          l.trim() && !/^Loaded Prisma config|^Prisma schema loaded/.test(l),
      )
      .slice(0, 12)
      .join('\n'),
  );
  check(
    'P1 migrate status: exactly one pending = target',
    pending.length === 1 &&
      pending[0] === TARGET_MIGRATION &&
      !/failed/i.test(text),
    `pending=${pending.join(',') || 'none'} exit=${r.status}`,
  );
}

out('\n## expected change if applied (not applied now)');
out(
  `- 3 enum types: ${Object.entries(exp.enums)
    .map(([k, v]) => `${k}(${v.length})`)
    .join(', ')}`,
);
out(
  `- 1 table AgentOperation: 28 columns, primary key, ${exp.checks.length} CHECK constraints`,
);
out(
  `- ${exp.indexes.length} indexes: ${exp.indexes.map((i) => `${i.name}${i.unique ? ' (unique)' : ''}`).join(', ')}`,
);
out(
  '- privileges: app role keeps SELECT, INSERT, UPDATE on AgentOperation only (DELETE, TRUNCATE, REFERENCES, TRIGGER revoked on this table)',
);
out(
  '- comments: table + 28 columns; _prisma_migrations: +1 row. Existing tables and data: unchanged.',
);
finish();
