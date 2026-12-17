import { loadRequestOrigin } from './request-origin-helper.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
const require = createRequire(import.meta.url);
export function loadPostModule(
  file,
  pool = {},
  env = { NODE_ENV: 'development', DATABASE_URL: 'configured' },
) {
  const absolute = path.resolve(file);
  const output = ts.transpileModule(readFileSync(absolute, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  const exports = {};
  new Function('require', 'exports', 'process', output)(
    (id) => {
      if (id === '@/server/logging')
        return { logError: () => {}, logEvent: () => {}, setLogUser: () => {} };
      if (id === '@/server/request-origin') return loadRequestOrigin();
      if (id === 'server-only') return {};
      if (id === '@/server/admin-access')
        return {
          requireAdmin: async () => {
            if (env.NODE_ENV === 'production') throw Error('Unauthorized');
            return {};
          },
        };
      if (id === '@/server/auth')
        return {
          getAdminSession: async (headers) =>
            env.NODE_ENV !== 'production' &&
            headers.get('origin') === 'http://localhost'
              ? {}
              : null,
        };
      if (id === '@/server/db') return { pool };
      if (id.startsWith('@/'))
        return loadPostModule('src/' + id.slice(2) + '.ts', pool, env);
      if (id.startsWith('.'))
        return loadPostModule(
          path.resolve(path.dirname(absolute), id + '.ts'),
          pool,
          env,
        );
      return require(id);
    },
    exports,
    { env },
  );
  return exports;
}
const form = loadPostModule('src/lib/post-form.ts');
test('dashboard post totals exclude deleted records and count visible items', async () => {
  const queries = [];
  const api = loadPostModule('src/server/services/posts.ts', {
    query: async (sql) => {
      queries.push(sql);
      return sql.includes('current_database')
        ? { rows: [{ name: 'oz_dev' }] }
        : { rows: [{ total: 4, visible: 2 }] };
    },
  });
  assert.deepEqual(await api.getAdminPostSummary(), { total: 4, visible: 2 });
  assert.match(queries[0], /"deletedAt" IS NULL/);
  assert.match(queries[0], /FILTER \(WHERE "isVisible"\)/);
});
test('admin post list omits body while editor detail reads one ID', async () => {
  const queries = [];
  const api = loadPostModule('src/server/services/posts.ts', {
    query: async (sql, values) => {
      queries.push({ sql, values });
      return sql.includes('current_database')
        ? { rows: [{ name: 'oz_dev' }] }
        : { rows: [] };
    },
  });
  await api.getAdminPosts();
  const listQuery = queries.find(({ sql }) => sql.includes('FROM "Post" p'));
  assert.doesNotMatch(listQuery.sql, /'body',body/);
  await api.getAdminPosts({
    keyword: ' 글 ',
    category: '개발 기록',
    status: '공개',
  });
  assert.deepEqual(
    queries.filter(({ sql }) => sql.includes('FROM "Post" p')).at(-1).values,
    ['글', '개발 기록', '공개'],
  );
  await api.getAdminPost('00000000-0000-0000-0000-000000000001');
  const detailQuery = queries
    .filter(({ sql }) => sql.includes('FROM "Post" p'))
    .at(-1);
  assert.match(detailQuery.sql, /'body',body/);
  assert.match(detailQuery.sql, /WHERE p\.id=\$1/);
  assert.deepEqual(detailQuery.values, [
    '00000000-0000-0000-0000-000000000001',
  ]);
});
test('post form validates bilingual rich text, categories, visibility and identity without thumbnails', () => {
  const input = form.blankPost();
  input.slug = 'a-post';
  input.translations.ko.title = '제목';
  assert.equal(form.parsePostForm(input).translations.ko.title, '제목');
  assert.equal(
    'thumbnail' in form.parsePostForm({ ...input, thumbnail: 'ignored' }),
    false,
  );
  for (const patch of [
    { slug: '../x' },
    { category: '전체' },
    { isVisible: 'true' },
    { id: 'invalid' },
    { version: -1 },
    {
      translations: {
        ...input.translations,
        ko: { ...input.translations.ko, body: { type: 'html' } },
      },
    },
  ])
    assert.throws(() => form.parsePostForm({ ...input, ...patch }));
});
test('post writes reject unauthenticated and cross-origin requests before DB access', async () => {
  for (const method of ['POST', 'DELETE'])
    for (const [mode, url, origin] of [
      ['production', 'http://localhost/api/admin/posts', 'http://localhost'],
      [
        'development',
        'https://example.com/api/admin/posts',
        'https://example.com',
      ],
      [
        'development',
        'http://localhost/api/admin/posts',
        'https://other.example',
      ],
    ]) {
      const api = loadPostModule(
        'src/server/services/admin-posts.ts',
        {},
        { NODE_ENV: mode },
      );
      const response = await api.savePostRequest(
        new Request(url, { method, headers: { origin }, body: '{}' }),
      );
      assert.equal(response.status, 403);
      assert.equal(response.headers.get('cache-control'), 'no-store');
    }
});
test('post deletion rejects invalid and duplicate selection, request size is bounded', async () => {
  const api = loadPostModule('src/server/services/admin-posts.ts');
  const item = { id: '00000000-0000-0000-0000-000000000001', version: 1 };
  for (const input of [
    null,
    [],
    [{}],
    [item, item],
    [{ ...item, version: 0 }],
    Array(101).fill(item),
  ])
    await assert.rejects(api.deletePosts(input), (e) => e.status === 400);
  assert.equal(
    (
      await api.savePostRequest(
        new Request('http://localhost/api/admin/posts', {
          method: 'POST',
          headers: { origin: 'http://localhost' },
          body: 'x'.repeat(512001),
        }),
      )
    ).status,
    413,
  );
});
test('public post list excludes body and detail query selects one visible post', async () => {
  const queries = [];
  const api = loadPostModule('src/server/services/posts.ts', {
    query: async (sql, values) => {
      queries.push({ sql, values });
      assert.match(sql, /p\."isVisible"=true AND p\."deletedAt" IS NULL/);
      return { rows: [] };
    },
  });
  assert.deepEqual(await api.getPublicPosts('en'), []);
  assert.doesNotMatch(queries[0].sql, /COALESCE\(t\.body,k\.body\)/);
  assert.deepEqual(queries[0].values, ['en']);
  assert.equal(
    await api.getPublicPost('00000000-0000-0000-0000-000000000001', 'en'),
    null,
  );
  assert.match(queries[1].sql, /p\.id=\$1::uuid/);
  assert.match(queries[1].sql, /COALESCE\(t\.body,k\.body\)/);
  assert.deepEqual(queries[1].values, [
    '00000000-0000-0000-0000-000000000001',
    'en',
  ]);
  assert.deepEqual(
    await loadPostModule('src/server/services/posts.ts', {}, {}).getPublicPosts(
      'ko',
    ),
    [],
  );
  await assert.rejects(
    loadPostModule('src/server/services/posts.ts', {
      query: async () => {
        throw Error('private driver detail');
      },
    }).getPublicPosts('ko'),
    { message: 'Could not load public posts' },
  );
});

test('post writes enforce DB category availability and roll back invalid categories', async () => {
  for (const allowed of [true, false]) {
    const calls = [];
    const api = loadPostModule('src/server/services/admin-posts.ts', {
      connect: async () => ({
        query: async (sql, values) => {
          calls.push({ sql, values });
          if (sql.includes('FROM "CommonCode"'))
            return { rowCount: allowed ? 1 : 0, rows: [] };
          return { rowCount: 1, rows: [] };
        },
        release() {},
      }),
    });
    const post = form.blankPost();
    post.translations.ko.title = 'Category check';
    if (allowed) await api.savePost(post);
    else
      await assert.rejects(api.savePost(post), (error) => error.status === 400);
    const check = calls.find((c) => c.sql.includes('FROM "CommonCode"'));
    assert.deepEqual(check.values, ['POST_CATEGORY', 'DEV_LOG', null]);
    assert.match(check.sql, /"isActive"/);
    assert.equal(calls.at(-1).sql, allowed ? 'COMMIT' : 'ROLLBACK');
    assert.equal(
      calls.some((c) => c.sql.startsWith('INSERT INTO "Post"')),
      allowed,
    );
  }
});
test('post business logic lives in post-core without any admin/session dependency', () => {
  const core = readFileSync('src/server/services/post-core.ts', 'utf8');
  const imports = core.split('\n').filter((line) => line.startsWith('import'));
  assert.ok(
    imports.every(
      (line) => !/admin-access|@\/server\/auth|request-origin/.test(line),
    ),
    'no auth imports',
  );
  assert.doesNotMatch(core, /requireAdmin\(|getAdminSession\(|hasSameOrigin\(/);
  assert.match(core, /^import 'server-only';$/m);
  const wrapper = readFileSync('src/server/services/admin-posts.ts', 'utf8');
  assert.match(wrapper, /authorize: \(\) => requireAdmin\(\)/);
  assert.match(wrapper, /savePostCore\(input, admin\)/);
  assert.match(wrapper, /deletePostsCore\(input, admin\)/);
});
test('post-core checks authorization before validation and again before the transaction', async () => {
  const events = [];
  const pool = {
    connect: async () => {
      events.push('connect');
      return {
        query: async (sql) => {
          events.push(sql.split(' ')[0]);
          return sql.includes('FROM "CommonCode"')
            ? { rowCount: 1, rows: [] }
            : { rowCount: 1, rows: [] };
        },
        release() {},
      };
    },
  };
  const core = loadPostModule('src/server/services/post-core.ts', pool);
  const post = form.blankPost();
  post.translations.ko.title = 'Core order';
  let n = 0;
  const authorize = async () => events.push(`auth${++n}`);
  await core.savePostCore(post, { authorize, actor: 'admin' });
  assert.deepEqual(events.slice(0, 4), ['auth1', 'connect', 'auth2', 'BEGIN']);
  assert.equal(events.at(-1), 'COMMIT');
  // A rejected authorization never reaches the database, for save and delete alike.
  const denied = {
    authorize: async () => {
      throw Error('Unauthorized');
    },
    actor: 'admin',
  };
  const untouched = loadPostModule('src/server/services/post-core.ts', {
    connect: async () => assert.fail('DB must not be touched'),
  });
  await assert.rejects(untouched.savePostCore(post, denied), /Unauthorized/);
  await assert.rejects(
    untouched.deletePostsCore(
      [{ id: '00000000-0000-4000-8000-000000000001', version: 1 }],
      denied,
    ),
    /Unauthorized/,
  );
});
test('post-core: authorization revoked during the request rolls back nothing and writes nothing', async () => {
  const calls = [];
  const core = loadPostModule('src/server/services/post-core.ts', {
    connect: async () => ({
      query: async (sql) => {
        calls.push(sql);
        return { rowCount: 1, rows: [] };
      },
      release() {},
    }),
  });
  const post = form.blankPost();
  post.translations.ko.title = 'Revoked';
  let n = 0;
  const authorize = async () => {
    if (++n === 2) throw Error('Unauthorized');
  };
  await assert.rejects(
    core.savePostCore(post, { authorize, actor: 'admin' }),
    /Unauthorized/,
  );
  assert.ok(!calls.includes('BEGIN'));
  assert.ok(!calls.some((sql) => /INSERT|UPDATE|DELETE/.test(sql)));
});
test('admin wrappers keep the admin session requirement', async () => {
  const api = loadPostModule(
    'src/server/services/admin-posts.ts',
    { connect: async () => assert.fail('DB must not be touched') },
    { NODE_ENV: 'production', DATABASE_URL: 'configured' },
  );
  const post = form.blankPost();
  post.translations.ko.title = 'No session';
  await assert.rejects(api.savePost(post), /Unauthorized/);
  await assert.rejects(
    api.deletePosts([
      { id: '00000000-0000-4000-8000-000000000001', version: 1 },
    ]),
    /Unauthorized/,
  );
});
