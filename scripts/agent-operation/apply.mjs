// D-2: apply ONLY the AgentOperation migration to the DEV DB (oz_dev) with `prisma migrate deploy`.
// Run only through apply.sh, which first runs the D-1 pre-check and asks for a typed confirmation.
// The dev DB admin password arrives on stdin; the admin URL exists only in the prisma child's env.
// No retry and no automatic recovery: on any failure this script stops and prints the manual steps.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {
  PROJECT,
  TARGET_MIGRATION,
  TARGET_SQL_PATH,
  redact,
  repoMigrations,
  sha256,
  targetOrExit,
} from './expect.mjs';

// Expected DEV target from the local file outside the repository (stops before any DB access).
const { DEV } = targetOrExit();

/** SHA-256 of the reviewed SQL (D-1 PRECHECK_PASS, 2026-12-17 07:52:27Z). Any change to the file stops the apply. */
export const EXPECTED_SQL_SHA256 =
  'f64b81f8bc12349c2fffe3422a03262955eeb17306b7caea1fce4dcc960d71f2';

const { Client } = createRequire(path.join(PROJECT, 'package.json'))('pg');
const lines = [];
const out = (s = '') => {
  lines.push(s);
  console.log(s);
};
const logDir = path.join(os.homedir(), 'workspace/.agentop-logs');
const save = () => {
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const file = path.join(
    logDir,
    `apply-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`,
  );
  writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
  console.log(`result saved: ${file}`);
};
const stop = (code, msg) => {
  out(`\nAPPLY_ABORTED: ${msg}`);
  out(
    'Nothing was retried or rolled back automatically. See handoff doc 34.4 for the manual steps.',
  );
  save();
  process.exit(code);
};

if (process.cwd() !== PROJECT) stop(2, 'run from ~/workspace/project-oz');
const password = readFileSync(0, 'utf8');
if (!password) stop(2, 'empty password');
const hide = (s) => redact(s).split(password).join('[redacted]');

// 1. SQL must be exactly the reviewed file
const sqlHash = sha256(readFileSync(TARGET_SQL_PATH));
out(`SQL sha256=${sqlHash}`);
if (sqlHash !== EXPECTED_SQL_SHA256)
  stop(3, 'migration SQL differs from the reviewed version');

// 2. Fresh target and state re-check right before deploy (read only)
const client = new Client({
  host: DEV.host,
  port: DEV.port,
  database: DEV.database,
  user: DEV.adminUser,
  password,
  connectionTimeoutMillis: 5000,
  statement_timeout: 5000,
  query_timeout: 7000,
  application_name: 'oz-agentop-apply-check',
});
try {
  await client.connect();
  await client.query('BEGIN READ ONLY');
  const [id] = (
    await client.query(
      `select current_database() db, current_user usr, inet_server_addr()::text ip, current_setting('server_version') ver`,
    )
  ).rows;
  out(`target db=${id.db} user=${id.usr} server=${id.ip} version=${id.ver}`);
  if (
    id.db !== DEV.database ||
    id.usr !== DEV.adminUser ||
    !DEV.serverIp.test(id.ip) ||
    !DEV.version.test(id.ver)
  )
    throw new Error('TARGET_MISMATCH');
  const rows = (
    await client.query(
      `select migration_name, checksum, finished_at is not null finished, rolled_back_at is not null rolled_back from _prisma_migrations`,
    )
  ).rows;
  const repo = repoMigrations();
  const applied = repo.filter((m) => m.name !== TARGET_MIGRATION);
  const by = new Map(rows.map((r) => [r.migration_name, r]));
  const pendingOk =
    repo.length === 13 &&
    repo.at(-1).name === TARGET_MIGRATION &&
    !by.has(TARGET_MIGRATION) &&
    rows.length === 12 &&
    applied.every(
      (m) =>
        by.get(m.name)?.finished &&
        !by.get(m.name).rolled_back &&
        by.get(m.name).checksum === m.checksum,
    );
  out(`pending check: db_rows=${rows.length} only_target_pending=${pendingOk}`);
  if (!pendingOk) throw new Error('PENDING_STATE_CHANGED');
  const [t] = (
    await client.query(
      `select to_regclass('public."AgentOperation"') is not null exists`,
    )
  ).rows;
  if (t.exists) throw new Error('TABLE_ALREADY_EXISTS');
} catch (e) {
  try {
    await client.query('ROLLBACK');
  } catch {}
  await client.end().catch(() => {});
  stop(
    4,
    `pre-deploy re-check failed: ${hide(e.code ?? '')} ${hide(e.message)}`,
  );
}
try {
  await client.query('ROLLBACK');
} catch {}
await client.end().catch(() => {});

// 3. prisma migrate deploy, exactly once
out('\n## prisma migrate deploy');
const url = `postgresql://${encodeURIComponent(DEV.adminUser)}:${encodeURIComponent(password)}@${DEV.host}:${DEV.port}/${DEV.database}`;
const r = spawnSync('npx', ['prisma', 'migrate', 'deploy'], {
  cwd: PROJECT,
  encoding: 'utf8',
  timeout: 300000,
  env: { ...process.env, MIGRATION_DATABASE_URL: url },
});
out(
  hide(`${r.stdout ?? ''}\n${r.stderr ?? ''}`)
    .split('\n')
    .filter((l) => l.trim() && !/^Loaded Prisma config/.test(l))
    .slice(-25)
    .join('\n'),
);
out(
  `deploy exit=${r.status}${r.error ? ` error=${hide(r.error.message)}` : ''}`,
);
if (r.status !== 0) {
  out('\nAPPLY_FAILED');
  out(
    'Expected state: the SQL is one transaction, so its objects were rolled back; Prisma may have left a failed row in _prisma_migrations.',
  );
  out(
    'Next (manual, separate approval): run verify/precheck read-only to confirm the table is absent, then decide on',
  );
  out(
    `  npx prisma migrate resolve --rolled-back ${TARGET_MIGRATION}   (only after confirming no objects exist)`,
  );
  stop(5, 'prisma migrate deploy failed');
}
if (
  !/agent_operation/.test(r.stdout ?? '') ||
  !/(applied|All migrations have been successfully applied)/i.test(
    r.stdout ?? '',
  )
) {
  out(
    '\nAPPLY_UNCLEAR: deploy exited 0 but did not report applying the target; run verify.mjs and review before anything else.',
  );
  save();
  process.exit(6);
}
out('\nAPPLY_DONE (deploy succeeded). Post-apply verification follows.');
save();
