// D-3: read-only verification AFTER the AgentOperation migration is applied to the DEV DB.
// Runs as the app account (DATABASE_URL from .env.local); no admin password needed.
//   cd ~/workspace/project-oz && node --env-file=.env.local scripts/agent-operation/verify.mjs
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {
  APP_PRIVILEGES,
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

const raw = process.env.DATABASE_URL;
const u = raw ? new URL(raw) : null;
if (
  !u ||
  u.hostname !== DEV.host ||
  Number(u.port) !== DEV.port ||
  u.pathname !== `/${DEV.database}` ||
  decodeURIComponent(u.username) !== DEV.appUser
) {
  console.log('ABORT: DATABASE_URL is not the dev app account on the tunnel');
  process.exit(2);
}
const exp = expectedObjects();
const client = new Client({
  host: DEV.host,
  port: DEV.port,
  database: DEV.database,
  user: DEV.appUser,
  password: decodeURIComponent(u.password),
  connectionTimeoutMillis: 5000,
  statement_timeout: 5000,
  query_timeout: 7000,
  application_name: 'oz-agentop-verify',
});
const q = async (text, params) => (await client.query(text, params)).rows;
try {
  await client.connect();
  await client.query('BEGIN READ ONLY');
  const [id] = await q(
    `select current_database() db, current_user usr, inet_server_addr()::text ip, current_setting('transaction_read_only') ro`,
  );
  check(
    'V0 identity',
    id.db === DEV.database &&
      id.usr === DEV.appUser &&
      DEV.serverIp.test(id.ip) &&
      id.ro === 'on',
    `${id.db} ${id.usr} ${id.ip}`,
  );

  const repo = repoMigrations();
  const rows = await q(
    `select migration_name, checksum, finished_at is not null finished, rolled_back_at is not null rolled_back, applied_steps_count steps from _prisma_migrations order by migration_name`,
  );
  const by = new Map(rows.map((r) => [r.migration_name, r]));
  check(
    'V1 13 migrations finished with matching checksums',
    rows.length === 13 &&
      repo.every(
        (m) =>
          by.get(m.name)?.finished &&
          !by.get(m.name).rolled_back &&
          by.get(m.name).checksum === m.checksum,
      ),
    `rows=${rows.length} target_checksum=${by.get(TARGET_MIGRATION)?.checksum === sha256(readFileSync(TARGET_SQL_PATH))}`,
  );

  const enums = await q(
    `select t.typname, array_agg(e.enumlabel order by e.enumsortorder)::text[] labels from pg_type t join pg_enum e on e.enumtypid=t.oid
    join pg_namespace n on n.oid=t.typnamespace where n.nspname='public' and t.typname = any($1) group by 1`,
    [Object.keys(exp.enums)],
  );
  check(
    'V2 enum types and values',
    enums.length === 3 &&
      enums.every(
        (e) =>
          JSON.stringify(e.labels) === JSON.stringify(exp.enums[e.typname]),
      ),
  );

  const cols = await q(
    `select column_name from information_schema.columns where table_schema='public' and table_name='AgentOperation' order by ordinal_position`,
  );
  check(
    'V3 table with 28 columns in order',
    JSON.stringify(cols.map((c) => c.column_name)) ===
      JSON.stringify(exp.columns),
    `columns=${cols.length}`,
  );

  const cons = await q(
    `select conname, contype from pg_constraint where conrelid='public."AgentOperation"'::regclass order by 1`,
  );
  const checks = cons
    .filter((c) => c.contype === 'c')
    .map((c) => c.conname)
    .sort();
  check(
    'V4 primary key and all CHECK constraints',
    cons.some((c) => c.conname === exp.primaryKey && c.contype === 'p') &&
      JSON.stringify(checks) === JSON.stringify(exp.checks),
    `checks=${checks.length}`,
  );

  const idx = await q(
    `select c.relname, i.indisunique uniq, pg_get_expr(i.indpred, i.indrelid) pred from pg_index i join pg_class c on c.oid=i.indexrelid where i.indrelid='public."AgentOperation"'::regclass`,
  );
  const named = new Map(idx.map((i) => [i.relname, i]));
  check(
    'V5 indexes (incl. partial unique running index)',
    exp.indexes.every((e) => named.get(e.name)?.uniq === e.unique) &&
      /RUNNING/.test(
        named.get('AgentOperation_one_running_per_resource_key')?.pred ?? '',
      ),
    `indexes=${idx.length}`,
  );

  const [cm] =
    await q(`select obj_description('public."AgentOperation"'::regclass,'pg_class') is not null tbl,
    (select count(*)::int from information_schema.columns c where c.table_schema='public' and c.table_name='AgentOperation'
      and col_description('public."AgentOperation"'::regclass, c.ordinal_position::int) is not null) cols`);
  check(
    'V6 table and column comments',
    cm.tbl && cm.cols === 28,
    `column_comments=${cm.cols}`,
  );

  const privs = {};
  for (const p of Object.keys(APP_PRIVILEGES))
    privs[p] = (
      await q(
        `select has_table_privilege(current_user,'public."AgentOperation"',$1) ok`,
        [p],
      )
    )[0].ok;
  check(
    'V7 app privileges on AgentOperation = SELECT, INSERT, UPDATE only',
    JSON.stringify(privs) === JSON.stringify(APP_PRIVILEGES),
    JSON.stringify(privs),
  );

  const [other] =
    await q(`select count(*)::int n, count(*) filter (where has_table_privilege(c.oid,'DELETE'))::int del
    from pg_class c join pg_namespace s on s.oid=c.relnamespace where s.nspname='public' and c.relkind='r' and c.relname<>'AgentOperation'`);
  check(
    'V8 other 18 tables keep their privileges (DELETE still on all)',
    other.n === 18 && other.del === 18,
    JSON.stringify(other),
  );

  const diffs = [];
  for (const [t, n] of Object.entries({
    ...BASELINE_COUNTS,
    _prisma_migrations: 13,
    AgentOperation: 0,
  })) {
    const [{ c }] = await q(
      `select count(*)::int c from public.${client.escapeIdentifier(t)}`,
    );
    if (c !== n) diffs.push(`${t}:${n}->${c}`);
  }
  check(
    'V9 existing row counts unchanged; AgentOperation empty',
    diffs.length === 0,
    diffs.join(', ') || 'all equal',
  );
} catch (e) {
  check(
    'V read-only queries',
    false,
    `code=${e.code ?? '-'} ${redact(e.message)}`,
  );
} finally {
  try {
    await client.query('ROLLBACK');
  } catch {}
  await client.end().catch(() => {});
}
out(fails.length ? `\nVERIFY_FAIL (${fails.join(', ')})` : '\nVERIFY_PASS');
const dir = path.join(os.homedir(), 'workspace/.agentop-logs');
mkdirSync(dir, { recursive: true, mode: 0o700 });
const file = path.join(
  dir,
  `verify-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`,
);
writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
console.log(`result saved: ${file}`);
process.exit(fails.length ? 1 : 0);
