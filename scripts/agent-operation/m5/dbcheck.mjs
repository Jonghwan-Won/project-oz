// M5 DEV DB checks, as the app account (DATABASE_URL from .env.local; no admin password).
// Usage (Mac SSH terminal, in ~/workspace/project-oz, dev DB tunnel running):
//   node --env-file=.env.local scripts/agent-operation/m5/dbcheck.mjs identity
//   node --env-file=.env.local scripts/agent-operation/m5/dbcheck.mjs snapshot <before|after>
//   node --env-file=.env.local scripts/agent-operation/m5/dbcheck.mjs compare <before-file> <after-file>
//   node --env-file=.env.local scripts/agent-operation/m5/dbcheck.mjs run <runId>
//   node --env-file=.env.local scripts/agent-operation/m5/dbcheck.mjs constraints
//   node --env-file=.env.local scripts/agent-operation/m5/dbcheck.mjs lock-test <runId>
//
// Every mode first checks the connection is the expected DEV database, server and app account
// (target.json outside the repo) and stops otherwise. identity, snapshot and run are read only.
// constraints tries invalid rows inside one transaction that always ends in ROLLBACK.
// lock-test holds the app's advisory lock in a transaction that only locks, then ROLLBACK.
// Nothing here deletes, truncates or changes existing rows. Output: counts, statuses, hashes.
import { createRequire } from 'node:module';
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
export async function snapshot(q) {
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
  return {
    posts,
    translations: tr.n,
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
       extract(epoch from ("expiresAt" - "createdAt"))::int ttl, "errorCode" err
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
    'STALE rows say target_changed',
    rows
      .filter((x) => x.status === 'STALE')
      .every((x) => x.err === 'target_changed'),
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
      const snap = await snapshot(q);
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
        'mode: identity | snapshot | compare | run | constraints | lock-test',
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
