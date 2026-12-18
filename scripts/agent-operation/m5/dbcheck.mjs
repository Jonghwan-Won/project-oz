// M5 DEV DB checks, as the app account (DATABASE_URL from .env.local; no admin password).
// Usage (Mac SSH terminal, in ~/workspace/project-oz, dev DB tunnel running):
//   node --env-file=.env.local scripts/agent-operation/m5/dbcheck.mjs identity
//   node --env-file=.env.local scripts/agent-operation/m5/dbcheck.mjs snapshot <before|after>
//   node --env-file=.env.local scripts/agent-operation/m5/dbcheck.mjs compare <before-file> <after-file>
//   node --env-file=.env.local scripts/agent-operation/m5/dbcheck.mjs run <runId>
//   node --env-file=.env.local scripts/agent-operation/m5/dbcheck.mjs constraints
//   node --env-file=.env.local scripts/agent-operation/m5/dbcheck.mjs lock-test <runId>
//   M6.2b: baseline | sql | lock-test2 <runId> | snapshot <label> [<runId to leave out>]
//
// Every mode first checks the connection is the expected DEV database, server and app account
// (target.json outside the repo) and stops otherwise. identity, snapshot and run are read only.
// constraints tries invalid rows inside one transaction that always ends in ROLLBACK.
// lock-test holds the app's advisory lock in a transaction that only locks, then ROLLBACK.
// Nothing here deletes, truncates or changes existing rows. Output: counts, statuses, hashes.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { TARGET_FILE, loadTarget } from '../expect.mjs';
import {
  ACTOR_LOCK_KEY,
  BASE_URL,
  PROJECT,
  STATE_DIR,
  Stop,
  assertLoopback,
  privateDir,
  readPrivate,
  readTokens,
  safe,
  sha256,
  writeNew,
} from './common.mjs';

const RUN_ID = /^m5-\d{12}-[0-9a-f]{4}$/;

export function reporter(say = (s) => console.log(s)) {
  const fails = [];
  const check = (name, ok, detail = '') => {
    say(
      safe(
        `${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ` | ${detail}`}`,
      ),
    );
    if (!ok) fails.push(name);
    return ok;
  };
  return { check, fails, say: (s) => say(safe(s)) };
}

/** Connection identity and the app account's real privileges. Stops on a wrong target. */
export async function identity(q, dev, r) {
  const [id] = await q(
    `select current_database() db, current_user usr, inet_server_addr()::text ip, current_setting('server_version') ver`,
  );
  const ok =
    id.db === dev.database &&
    id.usr === dev.appUser &&
    dev.serverIp.test(id.ip ?? '') &&
    dev.version.test(id.ver ?? '');
  r.check('identity: dev database, server and app account', ok);
  if (!ok)
    throw new Stop(
      'not_dev',
      'connected to something other than the dev target',
    );
  const privs = await q(
    `select t, p, has_table_privilege(current_user, format('public.%I', t), p) has
     from unnest(array['AgentOperation','Post','PostTranslation']) t,
          unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) p`,
  );
  const has = (t, p) => privs.find((x) => x.t === t && x.p === p)?.has;
  r.check(
    'privileges: AgentOperation SELECT/INSERT/UPDATE only (no DELETE, TRUNCATE)',
    has('AgentOperation', 'SELECT') &&
      has('AgentOperation', 'INSERT') &&
      has('AgentOperation', 'UPDATE') &&
      has('AgentOperation', 'DELETE') === false &&
      has('AgentOperation', 'TRUNCATE') === false,
  );
  r.check(
    'privileges: app can read and write posts (as the admin screens do)',
    ['Post', 'PostTranslation'].every((t) =>
      ['SELECT', 'INSERT', 'UPDATE'].every((p) => has(t, p)),
    ),
  );
}

/** Counts and a fingerprint of every post that is not an M5 test post. Read only. */
/** What the DB must look like before M6.2b writes anything (the M5 end state, handoff doc 44/45). */
export const M62B_BASELINE = Object.freeze({
  postsTotal: 24,
  /** 14 active existing posts (the 15 existing posts include 1 that was already soft-deleted before M5). */
  postsActive: 14,
  /** 1 existing soft-deleted post + 9 soft-deleted M5 test posts. */
  postsDeleted: 10,
  existingPosts: 15,
  m5TestPosts: 9,
  operationsTotal: 30,
});

export async function snapshot(q, { excludeRun = null } = {}) {
  const [posts] = await q(
    `select count(*)::int total, (count(*) filter (where "deletedAt" is null))::int active,
       (count(*) filter (where "deletedAt" is not null))::int deleted,
       (count(*) filter (where "isVisible" and "deletedAt" is null))::int visible from "Post"`,
  );
  const [tr] = await q(`select count(*)::int n from "PostTranslation"`);
  const ops = await q(
    `select status::text status, count(*)::int n, ("requestId" like 'm5-%') m5 from "AgentOperation" group by 1, 3 order by 1, 3`,
  );
  const m5Posts = await q(
    `select ("deletedAt" is not null) deleted, count(*)::int n from "Post" p
     where exists (select 1 from "PostTranslation" t where t."postId"=p.id and t.title like '[M5 m5-%') group by 1`,
  );
  const rows = await q(
    `select p.id, p.version, p."isVisible", p."deletedAt" is not null deleted, p.category,
       coalesce((select jsonb_agg(jsonb_build_object('l',t.locale,'t',t.title,'s',t.summary,'b',t.body) order by t.locale)
         from "PostTranslation" t where t."postId"=p.id),'[]'::jsonb)::text tr
     from "Post" p
     where not exists (select 1 from "PostTranslation" t where t."postId"=p.id and t.title like '[M5 m5-%')
     order by p.id`,
  );
  // Every post (the 15 existing and the 9 soft-deleted M5 test posts, deleted ones too), except those this run made.
  const all = await q(
    `select p.id, p.version, p."isVisible", p."deletedAt" is not null deleted, p.category,
       coalesce((select jsonb_agg(jsonb_build_object('l',t.locale,'t',t.title,'s',t.summary,'b',t.body) order by t.locale)
         from "PostTranslation" t where t."postId"=p.id),'[]'::jsonb)::text tr
     from "Post" p
     where $1::text is null or not exists (select 1 from "PostTranslation" t where t."postId"=p.id and t.title like $1)
     order by p.id`,
    [excludeRun ? `[M5 ${excludeRun}]%` : null],
  );
  // Every operation row except this run's own, as one fingerprint (the earlier history must stay as it is).
  const hist = await q(
    `select id, "requestId", status::text s, "contentHash" h, action::text a, "resourceId" r, "errorCode" e,
       ("approvalNonceHash" is not null) n
     from "AgentOperation" where ($1::text is null or "requestId" not like $1) order by id`,
    [excludeRun ? `${excludeRun}-%` : null],
  );
  return {
    posts,
    translations: tr.n,
    allPosts: {
      count: all.length,
      sha256: sha256(all.map((x) => JSON.stringify(x)).join('\n')),
    },
    history: {
      count: hist.length,
      sha256: sha256(hist.map((x) => JSON.stringify(x)).join('\n')),
    },
    operations: ops,
    m5Posts: Object.fromEntries(
      m5Posts.map((x) => [x.deleted ? 'deleted' : 'live', x.n]),
    ),
    existing: {
      count: rows.length,
      sha256: sha256(rows.map((x) => JSON.stringify(x)).join('\n')),
    },
  };
}

/**
 * Stops M6.2b before any write when the DB is not the expected M5 end state: 24 posts (15 existing, 9 soft-deleted
 * test posts), 30 operation rows, nothing waiting, and the existing posts' fingerprint equal to the last reference.
 */
export function baselineGuard(snap, reference, r, expect = M62B_BASELINE) {
  const open = snap.operations
    .filter((o) =>
      ['PENDING_APPROVAL', 'APPROVED', 'RUNNING'].includes(o.status),
    )
    .reduce((n, o) => n + o.n, 0);
  const total = snap.operations.reduce((n, o) => n + o.n, 0);
  r.check(
    'posts: 24 in total',
    snap.posts.total === expect.postsTotal,
    `${snap.posts.total}`,
  );
  r.check(
    'posts: 14 active',
    snap.posts.active === expect.postsActive,
    `${snap.posts.active}`,
  );
  r.check(
    'posts: 10 soft-deleted (1 earlier + 9 M5 test posts)',
    snap.posts.deleted === expect.postsDeleted,
    `${snap.posts.deleted}`,
  );
  r.check(
    'posts: 15 existing (not M5) and 9 M5 test posts, all test posts soft-deleted',
    snap.existing.count === expect.existingPosts &&
      (snap.m5Posts.deleted ?? 0) === expect.m5TestPosts,
    `existing=${snap.existing.count} m5=${snap.m5Posts.deleted ?? 0}`,
  );
  r.check(
    'no live M5 test post',
    !snap.m5Posts.live,
    `live=${snap.m5Posts.live ?? 0}`,
  );
  r.check(
    'AgentOperation: 30 rows in total',
    total === expect.operationsTotal,
    `${total}`,
  );
  r.check('nothing waiting, approved or running', open === 0, `${open}`);
  r.check(
    'the existing posts match the last reference snapshot (count and fingerprint)',
    !!reference &&
      reference.existing.count === snap.existing.count &&
      reference.existing.sha256 === snap.existing.sha256,
    reference ? `${snap.existing.count}` : 'no reference snapshot found',
  );
}

export function compareSnapshots(a, b, r) {
  const other = (s) =>
    s.operations.filter((o) => !o.m5).reduce((n, o) => n + o.n, 0);
  r.check(
    'existing posts unchanged (count and fingerprint)',
    a.existing.count === b.existing.count &&
      a.existing.sha256 === b.existing.sha256,
    `${a.existing.count} → ${b.existing.count}`,
  );
  r.check(
    'existing AgentOperation rows unchanged',
    other(a) === other(b),
    `${other(a)} → ${other(b)}`,
  );
  if (a.allPosts && b.allPosts)
    r.check(
      'all earlier posts unchanged, test posts included (count and fingerprint)',
      a.allPosts.count === b.allPosts.count &&
        a.allPosts.sha256 === b.allPosts.sha256,
      `${a.allPosts.count} → ${b.allPosts.count}`,
    );
  if (a.history && b.history)
    r.check(
      'earlier AgentOperation history unchanged (rows and fingerprint)',
      a.history.count === b.history.count &&
        a.history.sha256 === b.history.sha256,
      `${a.history.count} → ${b.history.count}`,
    );
  r.check(
    'no live M5 test post left',
    !b.m5Posts.live,
    `live=${b.m5Posts.live ?? 0} deleted=${b.m5Posts.deleted ?? 0}`,
  );
  r.check(
    'only M5 test posts were added',
    b.posts.total - a.posts.total ===
      (b.m5Posts.live ?? 0) +
        (b.m5Posts.deleted ?? 0) -
        ((a.m5Posts.live ?? 0) + (a.m5Posts.deleted ?? 0)),
  );
}

/** What the run left in AgentOperation, checked against the M4.5 storage rules. Read only. */
export async function runReport(q, runId, r) {
  if (!RUN_ID.test(runId)) throw new Stop('run', 'malformed run ID');
  const rows = await q(
    `select status::text status, "requiresApproval" ra, action::text action, octet_length(payload::text) size,
       payload->>'v' v, payload->'meta'->>'actor' actor,
       jsonb_path_exists(payload, '$.request.translations.*.markdown ? (@.type() == "string")') raw_md,
       "approvalNonceHash" is not null has_nonce,
       extract(epoch from ("expiresAt" - "createdAt"))::int ttl, "errorCode" err,
       payload->'meta'->>'dupKey' dupkey, payload->'meta'->>'approvalReason' reason,
       jsonb_array_length(coalesce(payload->'meta'->'duplicateOf','[]'::jsonb)) dof,
       coalesce((select array_agg(k order by k) from jsonb_object_keys(payload->'meta') k), '{}') meta_keys
     from "AgentOperation" where "requestId" like $1`,
    [`${runId}-%`],
  );
  const by = {};
  for (const x of rows) by[x.status] = (by[x.status] ?? 0) + 1;
  r.say(
    `INFO run ${runId}: ${rows.length} operation row(s) ${JSON.stringify(by)}`,
  );
  r.check('rows exist for the run', rows.length > 0);
  r.check(
    'payload v2 everywhere, actor recorded',
    rows.every((x) => x.v === '2' && x.actor === 'agent:dev'),
  );
  r.check(
    'no Markdown original stored',
    rows.every((x) => !x.raw_md),
  );
  r.check(
    'stored payload within the app limit (200000 bytes)',
    rows.every((x) => x.size <= 200000),
    `max=${Math.max(0, ...rows.map((x) => x.size))}`,
  );
  r.check(
    '15-minute deadline on every row',
    rows.every((x) => x.ttl === 900),
  );
  r.check(
    'approval rows carry a nonce hash',
    rows.filter((x) => x.ra).every((x) => x.has_nonce),
  );
  r.check(
    'STALE rows say target_changed or duplicate_changed',
    rows
      .filter((x) => x.status === 'STALE')
      .every((x) => ['target_changed', 'duplicate_changed'].includes(x.err)),
  );
  r.check(
    'new-post rows carry a 64-hex content key; no other row has one',
    rows.every((x) =>
      x.action === 'CREATE'
        ? /^[0-9a-f]{64}$/.test(x.dupkey ?? '')
        : x.dupkey === null || x.dupkey === undefined,
    ),
  );
  r.check(
    'the stored meta holds only actor, reason, content key and earlier work IDs (no text)',
    rows.every((x) =>
      (x.meta_keys ?? []).every((k) =>
        ['actor', 'approvalReason', 'dupKey', 'duplicateOf'].includes(k),
      ),
    ),
  );
  r.check(
    'duplicate_create rows name the earlier work',
    rows
      .filter((x) => x.reason === 'duplicate_create')
      .every((x) => x.dof >= 1),
  );
  r.check(
    'FAILED rows carry a known error code',
    rows
      .filter((x) => x.status === 'FAILED')
      .every((x) =>
        ['post_rejected', 'post_conflict', 'internal'].includes(x.err),
      ),
  );
  r.check(
    'nothing left running or approved-but-unrun',
    rows.every((x) => !['RUNNING', 'APPROVED'].includes(x.status)),
  );
}

const INSERT = `insert into "AgentOperation" (id,source,"requestId","resourceType",action,status,"requiresApproval",payload,
  "contentHash",summary,"approvalNonceHash","expiresAt","startedAt","finishedAt",attempts,"updatedAt")
  values (gen_random_uuid(),$1,$2,'POST','CREATE',$3::"AgentOperationStatus",$4,$5::jsonb,$6,'m5 constraint check',$7,
  now() + interval '15 minutes',$8,$8,$9,now()) returning id`;

/** Real CHECK constraints and privileges, all inside one transaction that is rolled back. */
export async function constraints(client, r, stamp) {
  const q = async (text, params) => (await client.query(text, params)).rows;
  const base = (n, over = {}) => {
    const v = {
      source: 'cli',
      requestId: `m5chk-${stamp}-${n}`,
      status: 'FAILED',
      ra: false,
      payload: '{"v":2}',
      hash: 'a'.repeat(64),
      nonce: null,
      finished: true,
      attempts: 1,
      ...over,
    };
    return [
      v.source,
      v.requestId,
      v.status,
      v.ra,
      v.payload,
      v.hash,
      v.nonce,
      v.finished ? new Date() : null,
      v.attempts,
    ];
  };
  const expectError = async (name, params, code, constraint) => {
    await client.query('savepoint m5');
    try {
      await client.query(INSERT, params);
      r.check(name, false, 'accepted');
    } catch (error) {
      r.check(
        name,
        error.code === code && (!constraint || error.constraint === constraint),
        `${error.code} ${error.constraint ?? ''}`.trim(),
      );
    } finally {
      await client.query('rollback to savepoint m5');
    }
  };
  await client.query('begin');
  try {
    await expectError(
      'CHECK payload size (> 256KB) refused',
      base(1, { payload: JSON.stringify({ x: 'a'.repeat(270000) }) }),
      '23514',
      'AgentOperation_payload_size_check',
    );
    await expectError(
      'CHECK approval needs a nonce hash',
      base(2, {
        status: 'PENDING_APPROVAL',
        ra: true,
        finished: false,
        attempts: 0,
      }),
      '23514',
    );
    await expectError(
      'CHECK source format',
      base(3, { source: 'Bad Source' }),
      '23514',
      'AgentOperation_source_check',
    );
    await expectError(
      'CHECK content hash format',
      base(4, { hash: 'xyz' }),
      '23514',
      'AgentOperation_contentHash_check',
    );
    await client.query('savepoint m5');
    const [row] = await q(INSERT, base(5));
    const upd = await client.query(
      `update "AgentOperation" set "errorCode"='m5_check' where id=$1`,
      [row.id],
    );
    r.check('app INSERT and UPDATE work (rolled back)', upd.rowCount === 1);
    await client.query('rollback to savepoint m5');
    await client.query('savepoint m5');
    try {
      await client.query(`delete from "AgentOperation" where false`);
      r.check('app DELETE on AgentOperation refused', false, 'allowed');
    } catch (error) {
      r.check(
        'app DELETE on AgentOperation refused',
        error.code === '42501',
        error.code,
      );
    } finally {
      await client.query('rollback to savepoint m5');
    }
  } finally {
    await client.query('rollback');
  }
  const [left] = await q(
    `select count(*)::int n from "AgentOperation" where "requestId" like $1`,
    [`m5chk-${stamp}-%`],
  );
  r.check('nothing left behind', left.n === 0);
}

/**
 * The real advisory lock: hold the app's caller lock, send one submit through the API,
 * see it wait and fail after lock_timeout (503, no row, no post), release, and send it again.
 */
export async function lockTest({
  holder,
  observer,
  runId,
  tokens,
  base = BASE_URL,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((x) => setTimeout(x, ms)),
  now = Date.now,
  r,
}) {
  if (!RUN_ID.test(runId)) throw new Stop('run', 'malformed run ID');
  base = assertLoopback(base);
  const requestId = `${runId}-lock-1`;
  const body = JSON.stringify({
    kind: 'post.save',
    source: 'cli',
    requestId,
    requireApproval: true,
    category: 'DEV_LOG',
    translations: {
      ko: {
        title: `[M5 ${runId}] lock`,
        summary: 'M5 smoke',
        markdown: 'lock test',
      },
    },
  });
  const post = async (path, token, payload) => {
    const res = await fetchImpl(base + path, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: payload,
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    try {
      return { status: res.status, json: JSON.parse(text) };
    } catch {
      return { status: res.status, json: null };
    }
  };
  const count = async () =>
    (
      await observer.query(
        `select count(*)::int n from "AgentOperation" where "requestId"=$1`,
        [requestId],
      )
    ).rows[0].n;
  r.check('no earlier row for this request', (await count()) === 0);
  await holder.query('begin');
  let first;
  try {
    await holder.query(
      'select pg_advisory_xact_lock(hashtextextended($1, 0))',
      [ACTOR_LOCK_KEY],
    );
    const start = now();
    const pending = post('/api/agent/operations', tokens.general, body);
    await sleep(1500);
    const [w] = (
      await observer.query(
        `select count(*)::int n from pg_locks where locktype='advisory' and not granted`,
      )
    ).rows;
    r.check(
      'the API request waits on the advisory lock',
      w.n >= 1,
      `waiting=${w.n}`,
    );
    first = await pending;
    const took = now() - start;
    r.check(
      'it gives up after lock_timeout (503 unavailable)',
      first.status === 503 && first.json?.error === 'unavailable',
      `${first.status} after ${Math.round(took / 100) / 10}s`,
    );
    r.check('about 5 seconds', took >= 4500 && took <= 12000);
    r.check('no row was written while locked', (await count()) === 0);
  } finally {
    await holder.query('rollback');
  }
  const again = await post('/api/agent/operations', tokens.general, body);
  r.check(
    'after release the same request is accepted (approval, nothing executed)',
    again.status === 202 &&
      again.json?.operation?.approvalReason === 'requested',
    String(again.status),
  );
  if (again.status === 202 || first?.status === 202) {
    const res = again.status === 202 ? again : first;
    const c = await post(
      `/api/agent/approvals/${res.json.operation.id}`,
      tokens.approval,
      JSON.stringify({
        decision: 'cancel',
        nonce: res.json.approval.nonce,
        contentHash: res.json.approval.contentHash,
        approverId: tokens.approverId,
      }),
    );
    r.check(
      'cancelled again (no post created)',
      c.json?.approval?.status === 'CANCELLED',
    );
  }
}

/**
 * Columns the M6.2 SQL touches, exactly as the Prisma schema and the migrations declare them
 * (a test reads schema.prisma and the migrations and fails if this table drifts from them).
 * dataType/length/udt/nullable are information_schema values.
 */
const col = (table, column, dataType, length, nullable, udt = null) => ({
  table,
  column,
  dataType,
  length,
  nullable,
  udt,
});
export const SCHEMA_EXPECT = Object.freeze([
  col('AgentOperation', 'id', 'uuid', null, false),
  col('AgentOperation', 'requestId', 'character varying', 100, false),
  col(
    'AgentOperation',
    'resourceType',
    'USER-DEFINED',
    null,
    false,
    'AgentResourceType',
  ),
  col('AgentOperation', 'resourceId', 'character varying', 100, true),
  col('AgentOperation', 'action', 'USER-DEFINED', null, false, 'AgentAction'),
  col(
    'AgentOperation',
    'status',
    'USER-DEFINED',
    null,
    false,
    'AgentOperationStatus',
  ),
  col('AgentOperation', 'requiresApproval', 'boolean', null, false),
  col('AgentOperation', 'payload', 'jsonb', null, false),
  col('AgentOperation', 'contentHash', 'character', 64, false),
  col('AgentOperation', 'approvalNonceHash', 'character', 64, true),
  col('AgentOperation', 'errorCode', 'character varying', 60, true),
  col('AgentOperation', 'expiresAt', 'timestamp with time zone', null, false),
  col('AgentOperation', 'createdAt', 'timestamp with time zone', null, false),
  col('Post', 'id', 'uuid', null, false),
  col('Post', 'deletedAt', 'timestamp with time zone', null, true),
  col('Post', 'version', 'integer', null, false),
]);

/** Differences between the real columns (information_schema rows) and the expected table. Empty means identical. */
export function compareSchema(rows, expect = SCHEMA_EXPECT) {
  const out = [];
  for (const e of expect) {
    const got = rows.find((x) => x.t === e.table && x.c === e.column);
    const name = `${e.table}.${e.column}`;
    if (!got) {
      out.push(`${name}: column missing`);
      continue;
    }
    const gotLen =
      got.len === null || got.len === undefined ? null : Number(got.len);
    const gotNull = got.nl === 'YES';
    if (got.dt !== e.dataType)
      out.push(`${name}: type ${got.dt}, expected ${e.dataType}`);
    else if (gotLen !== e.length)
      out.push(
        `${name}: length ${gotLen ?? 'none'}, expected ${e.length ?? 'none'}`,
      );
    else if (e.udt && got.udt !== e.udt)
      out.push(`${name}: enum ${got.udt}, expected ${e.udt}`);
    else if (gotNull !== e.nullable)
      out.push(`${name}: nullable ${gotNull}, expected ${e.nullable}`);
  }
  return out;
}

/** Read-only: the SQL shapes M6.2 relies on, run on the real server (types, null parameter, 24-hour arithmetic). */
export async function sqlCheck(q, r) {
  // A) the real DB schema equals the Prisma schema and the migrations (exact types and lengths, no leniency)
  const rows = await q(
    `select table_name t, column_name c, data_type dt, character_maximum_length len, udt_name udt, is_nullable nl
     from information_schema.columns where table_schema = 'public' and table_name in ('AgentOperation', 'Post')`,
  );
  const diffs = compareSchema(rows);
  const bad = (table) => diffs.filter((d) => d.startsWith(`${table}.`));
  r.check(
    'schema: AgentOperation.resourceId is character varying(100), nullable (Prisma @db.VarChar(100))',
    !diffs.some((d) => d.startsWith('AgentOperation.resourceId')),
    diffs.find((d) => d.startsWith('AgentOperation.resourceId')) ??
      'varchar(100)',
  );
  r.check(
    `schema: the other ${SCHEMA_EXPECT.filter((e) => e.table === 'AgentOperation').length - 1} AgentOperation columns match`,
    bad('AgentOperation').filter(
      (d) => !d.startsWith('AgentOperation.resourceId'),
    ).length === 0,
    bad('AgentOperation')
      .filter((d) => !d.startsWith('AgentOperation.resourceId'))
      .join('; ') || 'ok',
  );
  r.check(
    'schema: Post id, deletedAt and version match',
    bad('Post').length === 0,
    bad('Post').join('; ') || 'ok',
  );
  // B) service SQL compatibility (separate from the schema check): the queries M6.2 sends must run on these types
  const compat = await q(
    `select count(*)::int n from "AgentOperation" o where exists (select 1 from "Post" p where p.id::text = o."resourceId")`,
  );
  r.check(
    'service SQL: a uuid post id compares with the varchar resourceId (id::text = resourceId)',
    Number.isInteger(compat[0].n),
    `${compat[0].n}`,
  );
  // 24 hours in the same arithmetic the duplicate lookup uses; the boundary instant itself is excluded
  const [edge] = await q(
    `select ('2026-12-17 09:00:00+00'::timestamptz > '2026-12-18 09:00:00+00'::timestamptz - make_interval(secs => $1::double precision / 1000)) at_edge,
            ('2026-12-17 09:00:00.001+00'::timestamptz > '2026-12-18 09:00:00+00'::timestamptz - make_interval(secs => $1::double precision / 1000)) inside_edge`,
    [24 * 60 * 60_000],
  );
  r.check(
    'service SQL: 24-hour window, exactly 24h old is out, 1 ms younger is in',
    edge.at_edge === false && edge.inside_edge === true,
    `${edge.at_edge}/${edge.inside_edge}`,
  );
  const all = await q(`select count(*)::int n from "AgentOperation"`);
  const statuses = [
    'PENDING_APPROVAL',
    'APPROVED',
    'CANCELLED',
    'EXPIRED',
    'RUNNING',
    'SUCCEEDED',
    'FAILED',
    'STALE',
  ];
  const filter = `select count(*)::int n from "AgentOperation" where "resourceType"='POST' and ($1::text[] is null or status::text = any($1::text[]))`;
  const none = (await q(filter, [null]))[0].n;
  let sum = 0;
  for (const st of statuses) sum += (await q(filter, [[st]]))[0].n;
  const every = (await q(filter, [statuses]))[0].n;
  r.check(
    'service SQL: status filter, null means all; one status at a time adds up',
    none === all[0].n && sum === none && every === none,
    `all=${none} sum=${sum}`,
  );
  const keyed = await q(
    `select count(*)::int n from "AgentOperation" where payload->'meta'->>'actor' = $1::text and payload->'meta'->>'dupKey' = $2::text`,
    ['agent:dev', 'f'.repeat(64)],
  );
  r.check(
    'service SQL: content key lookup runs and matches nothing',
    keyed[0].n === 0,
  );
  const joined = await q(
    `select count(*)::int n from "AgentOperation" o where o."resourceType"='POST' and o.action='CREATE' and o.status='SUCCEEDED'
       and exists (select 1 from "Post" p where p.id::text = o."resourceId" and p."deletedAt" is null)`,
  );
  r.check(
    'service SQL: operation → live post join runs',
    Number.isInteger(joined[0].n),
    `${joined[0].n}`,
  );
  const old = await q(
    `select count(*)::int n from "AgentOperation" where payload->'meta'->>'dupKey' is null and "requestId" like 'm5-%'`,
  );
  r.check(
    'service SQL: earlier rows have no content key (never matched as duplicates)',
    old[0].n >= 30,
    `${old[0].n}`,
  );
}

/**
 * An approved work item whose caller lock cannot be taken (held here for longer than lock_timeout): it must end FAILED,
 * create nothing, leave nothing running or approved, and report the same result when asked again.
 */
export async function approvalLockTest({
  holder,
  observer,
  runId,
  tokens,
  base = BASE_URL,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((x) => setTimeout(x, ms)),
  now = Date.now,
  r,
}) {
  if (!RUN_ID.test(runId)) throw new Stop('run', 'malformed run ID');
  base = assertLoopback(base);
  const requestId = `${runId}-lock-2`;
  const marker = `[M5 ${runId}] lock2`;
  const post = async (path, token, payload) => {
    const res = await fetchImpl(base + path, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: payload,
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    try {
      return { status: res.status, json: JSON.parse(text) };
    } catch {
      return { status: res.status, json: null };
    }
  };
  const one = async (sql, params) =>
    (await observer.query(sql, params)).rows[0];
  r.check(
    'no earlier row for this request',
    (
      await one(
        `select count(*)::int n from "AgentOperation" where "requestId"=$1`,
        [requestId],
      )
    ).n === 0,
  );
  const created = await post(
    '/api/agent/operations',
    tokens.general,
    JSON.stringify({
      kind: 'post.save',
      source: 'cli',
      requestId,
      requireApproval: true,
      category: 'DEV_LOG',
      translations: {
        ko: { title: marker, summary: 'M5 smoke', markdown: 'lock test 2' },
      },
    }),
  );
  r.check(
    'the card is created while the lock is free',
    created.status === 202 && !!created.json?.operation?.id,
    String(created.status),
  );
  if (created.status !== 202)
    throw new Stop('lock2', 'could not create the card');
  const id = created.json.operation.id;
  const approve = JSON.stringify({
    decision: 'approve',
    nonce: created.json.approval.nonce,
    contentHash: created.json.approval.contentHash,
    approverId: tokens.approverId,
  });
  let first;
  await holder.query('begin');
  try {
    await holder.query(
      'select pg_advisory_xact_lock(hashtextextended($1, 0))',
      [ACTOR_LOCK_KEY],
    );
    const start = now();
    const pending = post(
      `/api/agent/approvals/${id}`,
      tokens.approval,
      approve,
    );
    await sleep(1500);
    const waiting = await one(
      `select count(*)::int n from pg_locks where locktype='advisory' and not granted`,
    );
    r.check(
      'the approval waits on the advisory lock',
      waiting.n >= 1,
      `waiting=${waiting.n}`,
    );
    first = await pending;
    const took = now() - start;
    r.check(
      'it gives up after lock_timeout: approved but not executed (FAILED, internal)',
      first.status === 200 &&
        first.json?.approval?.status === 'APPROVED' &&
        first.json?.execution?.status === 'FAILED' &&
        first.json?.execution?.errorCode === 'internal',
      `${first.status} ${first.json?.execution?.status ?? '-'} after ${Math.round(took / 100) / 10}s`,
    );
    r.check('about 5 seconds', took >= 4500 && took <= 12000);
  } finally {
    await holder.query('rollback');
  }
  const row = await one(
    `select status::text status, "errorCode" err, "approvedAt" is not null approved from "AgentOperation" where id=$1::uuid`,
    [id],
  );
  r.check(
    'stored: FAILED with the approval recorded',
    row.status === 'FAILED' && row.err === 'internal' && row.approved === true,
    `${row.status}/${row.err}`,
  );
  r.check(
    'no post was created',
    (
      await one(
        `select count(*)::int n from "PostTranslation" where title like $1`,
        [`${marker}%`],
      )
    ).n === 0,
  );
  r.check(
    'nothing of this run is left running or approved',
    (
      await one(
        `select count(*)::int n from "AgentOperation" where "requestId" like $1 and status in ('APPROVED','RUNNING')`,
        [`${runId}-%`],
      )
    ).n === 0,
  );
  const again = await post(
    `/api/agent/approvals/${id}`,
    tokens.approval,
    approve,
  );
  r.check(
    'asking again only reports the result',
    again.status === 200 &&
      again.json?.approval?.status === 'ALREADY_DECIDED' &&
      again.json?.execution?.status === 'FAILED',
    String(again.status),
  );
  r.check(
    'still no post',
    (
      await one(
        `select count(*)::int n from "PostTranslation" where title like $1`,
        [`${marker}%`],
      )
    ).n === 0,
  );
}

// ------------------------------------------------------------ CLI
async function main(argv) {
  const [mode, a1, a2] = argv;
  const r = reporter();
  const { DEV } = loadTarget(TARGET_FILE);
  const raw = process.env.DATABASE_URL;
  const u = raw ? new URL(raw) : null;
  if (
    !u ||
    u.hostname !== DEV.host ||
    Number(u.port) !== DEV.port ||
    u.pathname !== `/${DEV.database}` ||
    decodeURIComponent(u.username) !== DEV.appUser
  )
    throw new Stop(
      'not_dev',
      'DATABASE_URL is not the dev app account on the local tunnel',
    );
  const { Client } = createRequire(path.join(PROJECT, 'package.json'))('pg');
  const connect = async (name) => {
    const c = new Client({
      host: DEV.host,
      port: DEV.port,
      database: DEV.database,
      user: DEV.appUser,
      password: decodeURIComponent(u.password),
      connectionTimeoutMillis: 5000,
      statement_timeout: 15000,
      application_name: `oz-agentop-m5-${name}`,
    });
    await c.connect();
    return c;
  };
  const stateDir = privateDir(STATE_DIR);
  const client = await connect('check');
  const q = async (text, params) => (await client.query(text, params)).rows;
  try {
    await identity(q, DEV, r);
    if (mode === 'identity') return r.fails.length ? 1 : 0;
    if (mode === 'snapshot') {
      if (!/^[a-z0-9-]{1,30}$/.test(a1 ?? ''))
        throw new Stop('usage', 'snapshot <label>');
      await client.query('begin read only');
      const snap = await snapshot(q, {
        excludeRun: a2 && RUN_ID.test(a2) ? a2 : null,
      });
      await client.query('rollback');
      const dir = privateDir(path.join(stateDir, 'snapshots'));
      const file = path.join(
        dir,
        `${a1}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
      );
      writeNew(file, `${JSON.stringify(snap, null, 2)}\n`);
      r.say(
        `INFO snapshot ${path.basename(file)}: posts ${JSON.stringify(snap.posts)} translations=${snap.translations} operations ${JSON.stringify(snap.operations)} m5Posts ${JSON.stringify(snap.m5Posts)} existing=${snap.existing.count} fp=${snap.existing.sha256}`,
      );
    } else if (mode === 'baseline') {
      await client.query('begin read only');
      const snap = await snapshot(q);
      await client.query('rollback');
      const dir = path.join(stateDir, 'snapshots');
      const refs = fs
        .readdirSync(dir)
        .filter((f) => /^after-.*\.json$/.test(f))
        .sort();
      const reference = refs.length
        ? JSON.parse(
            readPrivate(path.join(dir, refs[refs.length - 1]), 'snapshot'),
          )
        : null;
      baselineGuard(snap, reference, r);
      r.say(
        r.fails.length
          ? 'BASELINE_DIFFERS: stop here, nothing was written (report the differences)'
          : 'BASELINE_OK',
      );
    } else if (mode === 'sql') {
      await client.query('begin read only');
      await sqlCheck(q, r);
      await client.query('rollback');
    } else if (mode === 'lock-test2') {
      const observer = await connect('observer');
      try {
        await approvalLockTest({
          holder: client,
          observer,
          runId: a1 ?? '',
          tokens: readTokens(stateDir),
          r,
        });
      } finally {
        await observer.end();
      }
    } else if (mode === 'compare') {
      const read = (f) =>
        JSON.parse(
          readPrivate(
            path.join(stateDir, 'snapshots', path.basename(f ?? '')),
            'snapshot',
          ),
        );
      compareSnapshots(read(a1), read(a2), r);
    } else if (mode === 'run') {
      await client.query('begin read only');
      await runReport(q, a1 ?? '', r);
      await client.query('rollback');
    } else if (mode === 'constraints') {
      await constraints(
        client,
        r,
        new Date().toISOString().replace(/\D/g, '').slice(0, 14),
      );
    } else if (mode === 'lock-test') {
      const observer = await connect('observer');
      try {
        await lockTest({
          holder: client,
          observer,
          runId: a1 ?? '',
          tokens: readTokens(stateDir),
          r,
        });
      } finally {
        await observer.end();
      }
    } else
      throw new Stop(
        'usage',
        'mode: identity | snapshot | compare | run | constraints | lock-test | baseline | sql | lock-test2',
      );
  } finally {
    await client.end();
  }
  r.say(r.fails.length ? `DBCHECK_FAIL ${r.fails.length}` : 'DBCHECK_PASS');
  return r.fails.length ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.log(
      safe(
        error instanceof Stop
          ? `STOP ${error.code}: ${error.message}`
          : `STOP error: ${error.message}`,
      ),
    );
    process.exitCode = 2;
  }
}
