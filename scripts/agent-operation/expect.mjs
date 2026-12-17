// Expectations for the AgentOperation migration on the shared DEV database (oz_dev).
// Derived from the migration SQL itself, so checks never drift from what will be applied.
// No DB access here; imported by precheck.mjs and verify.mjs and by tests.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PROJECT = path.resolve(new URL('../..', import.meta.url).pathname);
export const MIGRATIONS_DIR = path.join(PROJECT, 'prisma/migrations');
export const TARGET_MIGRATION = '20261217000000_agent_operation';
export const TARGET_SQL_PATH = path.join(
  MIGRATIONS_DIR,
  TARGET_MIGRATION,
  'migration.sql',
);

/**
 * Expected DEV target. The values are internal, so they live outside the repository in
 * ~/workspace/.agentop/target.json (directory mode 700, file mode 600, owned by the current user).
 * The file holds no secrets: host, port, database, adminUser, appUser, serverIp, version, baselineCounts.
 * Anything missing or malformed stops the scripts before any DB access (fail closed).
 * Values from env are only compared against these, never trusted.
 */
export const TARGET_FILE = path.join(
  os.homedir(),
  'workspace/.agentop/target.json',
);
const TARGET_KEYS = [
  'adminUser',
  'appUser',
  'baselineCounts',
  'database',
  'host',
  'port',
  'serverIp',
  'version',
];
const PG_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function loadTarget(file = TARGET_FILE) {
  const fail = (why) => {
    throw new Error(`target config: ${why} (${file})`);
  };
  let dirStat, fileStat;
  try {
    dirStat = statSync(path.dirname(file));
    fileStat = lstatSync(file);
  } catch {
    fail('missing');
  }
  if (!dirStat.isDirectory() || (dirStat.mode & 0o777) !== 0o700)
    fail('directory must have mode 700');
  if (!fileStat.isFile() || (fileStat.mode & 0o777) !== 0o600)
    fail('must be a regular file with mode 600');
  if (
    typeof process.getuid === 'function' &&
    (dirStat.uid !== process.getuid() || fileStat.uid !== process.getuid())
  )
    fail('must be owned by the current user');
  let t;
  try {
    t = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    fail('not valid JSON');
  }
  if (
    !t ||
    typeof t !== 'object' ||
    Array.isArray(t) ||
    Object.keys(t).sort().join() !== TARGET_KEYS.join()
  )
    fail(`must have exactly the keys ${TARGET_KEYS.join(', ')}`);
  if (t.host !== '127.0.0.1') fail('host must be the loopback SSH tunnel');
  if (!Number.isInteger(t.port) || t.port < 1 || t.port > 65535)
    fail('invalid port');
  if (
    ![t.database, t.adminUser, t.appUser].every(
      (v) => typeof v === 'string' && PG_NAME.test(v),
    ) ||
    t.adminUser === t.appUser
  )
    fail('invalid database or role names');
  if (
    typeof t.serverIp !== 'string' ||
    !/^\d{1,3}(\.\d{1,3}){3}$/.test(t.serverIp)
  )
    fail('invalid serverIp');
  if (typeof t.version !== 'string' || !/^\d+(\.\d+)?$/.test(t.version))
    fail('invalid version');
  const counts = t.baselineCounts;
  if (
    !counts ||
    typeof counts !== 'object' ||
    Array.isArray(counts) ||
    !Object.keys(counts).length ||
    !Object.entries(counts).every(
      ([k, v]) =>
        /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(k) &&
        Number.isInteger(v) &&
        v >= 0,
    )
  )
    fail('invalid baselineCounts');
  return Object.freeze({
    DEV: Object.freeze({
      host: t.host,
      port: t.port,
      database: t.database,
      adminUser: t.adminUser,
      appUser: t.appUser,
      serverIp: new RegExp(`^${escapeRe(t.serverIp)}(\\/32)?$`),
      version: new RegExp(`^${escapeRe(t.version)}\\b`),
    }),
    BASELINE_COUNTS: Object.freeze({ ...counts }),
  });
}

/** For the scripts: print the reason (never values) and stop before any DB access. */
export function targetOrExit() {
  try {
    return loadTarget();
  } catch (error) {
    console.error(`TARGET_CONFIG_ERROR: ${error.message}`);
    process.exit(2);
  }
}

export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

export function repoMigrations() {
  return readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .map((name) => ({
      name,
      checksum: sha256(
        readFileSync(path.join(MIGRATIONS_DIR, name, 'migration.sql')),
      ),
    }));
}

/** Parses the objects the target SQL creates. */
export function expectedObjects(sql = readFileSync(TARGET_SQL_PATH, 'utf8')) {
  const all = (re) => [...sql.matchAll(re)];
  const enums = Object.fromEntries(
    all(/CREATE TYPE "(\w+)" AS ENUM \(([^)]*)\)/g).map((m) => [
      m[1],
      m[2].split(',').map((v) => v.trim().replace(/^'|'$/g, '')),
    ]),
  );
  const tableBlock = sql.slice(
    sql.indexOf('CREATE TABLE "AgentOperation"'),
    sql.indexOf(');', sql.indexOf('CREATE TABLE "AgentOperation"')),
  );
  const columns = all(/^\s+"(\w+)" /gm)
    .filter(
      (m) =>
        m.index > sql.indexOf('CREATE TABLE "AgentOperation"') &&
        m.index <
          sql.indexOf('CREATE TABLE "AgentOperation"') + tableBlock.length,
    )
    .map((m) => m[1]);
  const checks = all(/"(AgentOperation_\w+_check)" CHECK/g)
    .map((m) => m[1])
    .sort();
  const indexes = all(/CREATE (UNIQUE )?INDEX "(\w+)"/g).map((m) => ({
    name: m[2],
    unique: !!m[1],
  }));
  const commentedColumns = all(
    /COMMENT ON COLUMN public\."AgentOperation"\."(\w+)"/g,
  ).map((m) => m[1]);
  return {
    enums,
    columns,
    checks,
    indexes,
    primaryKey: 'AgentOperation_pkey',
    commentedColumns,
    tableComment: /COMMENT ON TABLE public\."AgentOperation"/.test(sql),
    revokeBlock:
      /REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public\.%I/.test(
        sql,
      ),
    transactional: /^BEGIN;$/m.test(sql) && /^COMMIT;$/m.test(sql),
    forbidden:
      sql
        .replace(/^\s*--.*$/gm, '')
        .match(
          /^\s*(DROP |TRUNCATE |DELETE FROM |ALTER TABLE "(?!AgentOperation")\w+)/im,
        )?.[0] ?? null,
  };
}

/** Privileges the app role must end with on AgentOperation. */
export const APP_PRIVILEGES = Object.freeze({
  SELECT: true,
  INSERT: true,
  UPDATE: true,
  DELETE: false,
  TRUNCATE: false,
  REFERENCES: false,
  TRIGGER: false,
});

export const redact = (s) =>
  String(s)
    .replace(/postgres(ql)?:\/\/\S+/gi, '[redacted-url]')
    .replace(/password\s*[=:]\s*\S+/gi, 'password=[redacted]');
