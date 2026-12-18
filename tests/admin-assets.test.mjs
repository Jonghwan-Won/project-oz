import { loadRequestOrigin } from './request-origin-helper.mjs';
import { loadPortfolioAssets } from './portfolio-assets-helper.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { assetIdsValid, formatAssetSize } from '../src/lib/admin-assets.ts';
const require = createRequire(import.meta.url);
const source = ts.transpileModule(
  readFileSync(
    new URL('../src/server/services/admin-assets.ts', import.meta.url),
    'utf8',
  ),
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  },
).outputText;
function service(
  mode,
  query = () => {
    throw Error('unexpected DB access');
  },
  extra = {},
) {
  const exports = {};
  new Function('require', 'exports', 'process', source)(
    (id) => {
      if (id === '@/server/logging')
        return { logError: () => {}, logEvent: () => {}, setLogUser: () => {} };
      if (id === '@/server/request-origin') return loadRequestOrigin();
      if (id === 'server-only') return {};
      if (id === '@/server/portfolio-assets')
        return loadPortfolioAssets(extra.env);
      if (id === '@/server/admin-access')
        return {
          requireAdmin: async () => {
            if (mode === 'production') throw Error('Unauthorized');
            return {};
          },
        };
      if (id === '@/server/auth')
        return {
          getAdminSession: async (headers) =>
            mode !== 'production' &&
            headers.get('origin') === 'http://localhost'
              ? {}
              : null,
        };
      if (id === '@/server/db')
        return { pool: { query, connect: extra.connect } };
      if (id === '@/lib/admin-assets') return { assetIdsValid };
      if (id === 'node:fs/promises' && extra.fs) return extra.fs;
      return require(id);
    },
    exports,
    {
      env: { NODE_ENV: mode, STORAGE_ROOT: 'C:/storage', ...extra.processEnv },
    },
  );
  return exports;
}
const id = 'e56a7a2b-1234-4234-8234-123456789abc';
test('dashboard excludes files referenced by projects or posts', async () => {
  const calls = [];
  const query = async (sql) => {
    calls.push(sql);
    return sql.includes('current_database')
      ? { rows: [{ name: 'oz_dev' }] }
      : { rows: [{ count: 2, size: 1024 }] };
  };
  assert.deepEqual(
    await service('development', query).getUnusedAssetSummary(),
    { count: 2, size: 1024 },
  );
  assert.match(calls[0], /WHERE NOT \(EXISTS \(SELECT 1 FROM "ProjectAsset"/);
  assert.match(calls[0], /EXISTS \(SELECT 1 FROM "PostAsset"/);
  assert.match(calls[0], /a\.id::text = ANY\(\$1::text\[\]\)/);
});
test('asset search is sent to the database while totals stay unfiltered', async () => {
  const calls = [];
  const query = async (sql, params) => {
    calls.push({ sql, params });
    return sql.includes('current_database')
      ? { rows: [{ name: 'oz_dev' }] }
      : sql.includes('count(*)')
        ? { rows: [{ total: 9, size: 100, unused: 2, unusedSize: 20 }] }
        : { rows: [] };
  };
  const result = await service('development', query).getAdminAssets({
    keyword: ' file ',
    filter: 'unused',
    sort: 'size',
  });
  assert.deepEqual(
    calls.find((call) => call.sql.includes('position(lower')).params,
    ['file', 'unused', 'size', ['', '']],
  );
  assert.equal(result.totals.total, 9);
  await service('development', query).getAdminAssets({
    keyword: '',
    filter: 'invalid',
    sort: 'invalid',
  });
  assert.deepEqual(
    calls.filter((call) => call.sql.includes('position(lower')).at(-1).params,
    ['', 'all', 'new', ['', '']],
  );
});
test('portfolio PDFs set by environment are excluded from unused files', async () => {
  const resume = 'aaaaaaaa-1234-4234-8234-123456789abc';
  const calls = [];
  const query = async (sql, params) => {
    calls.push({ sql, params });
    return { rows: [{ count: 0, size: 0 }] };
  };
  await service('development', query, {
    env: { PORTFOLIO_RESUME_ASSET_ID: ` ${resume.toUpperCase()} ` },
  }).getUnusedAssetSummary();
  assert.deepEqual(calls[0].params, [[resume, '']]);
});
test('asset selection validates identifiers, duplicates and limit', () => {
  assert.equal(assetIdsValid([id]), true);
  for (const value of [
    [],
    [id, id.toUpperCase()],
    ['invalid'],
    Array(101).fill(id),
    null,
  ])
    assert.equal(assetIdsValid(value), false);
  assert.equal(formatAssetSize(1024), '1.0 KB');
});
test('deletion rechecks references while locked and restores a staged file on database failure', async () => {
  const url = 'http://localhost/api/admin/assets';
  const request = () =>
    new Request(url, {
      method: 'DELETE',
      headers: { Origin: 'http://localhost' },
      body: JSON.stringify([id]),
    });
  const calls = [];
  let used = true;
  const client = {
    query: async (sql) => {
      calls.push(sql);
      if (sql.includes('current_database'))
        return { rows: [{ name: 'oz_dev' }] };
      if (sql.includes('FOR UPDATE'))
        return { rows: [{ storageKey: `2026/10/${id}.png` }] };
      if (sql.includes('EXISTS')) return { rows: [{ used }] };
      if (sql.startsWith('DELETE')) throw Error('database failure');
      return { rows: [] };
    },
    release: () => {},
  };
  const moves = [];
  const fs = {
    realpath: async (p) => p,
    rename: async (a, b) => moves.push([a, b]),
    unlink: async () => {
      throw Error('unexpected unlink');
    },
  };
  const api = service(
    'development',
    async () => ({ rows: [{ name: 'oz_dev' }] }),
    { connect: async () => client, fs },
  );
  const first = await (await api.deleteAssetsRequest(request())).json();
  assert.equal(first.deleted, 0);
  assert.match(first.failures[0].message, /사용 중/);
  assert.equal(moves.length, 0);
  used = false;
  const second = await (await api.deleteAssetsRequest(request())).json();
  assert.equal(second.deleted, 0);
  assert.equal(moves.length, 2);
  assert.equal(moves[0][0], moves[1][1]);
  assert.equal(moves[0][1], moves[1][0]);
  assert.ok(calls.some((sql) => sql.includes('FOR UPDATE')));
  assert.ok(calls.includes('ROLLBACK'));
});
test('asset deletion rejects unauthenticated and cross-origin requests before DB access', async () => {
  for (const [mode, url, origin] of [
    ['production', 'http://localhost/api/admin/assets', 'http://localhost'],
    [
      'development',
      'http://example.com/api/admin/assets',
      'http://example.com',
    ],
    ['development', 'http://localhost/api/admin/assets', 'https://example.com'],
  ]) {
    const response = await service(mode).deleteAssetsRequest(
      new Request(url, {
        method: 'DELETE',
        headers: { Origin: origin },
        body: JSON.stringify([id]),
      }),
    );
    assert.equal(response.status, 403);
  }
});
test('asset deletion validates selection and reports per-file DB connection failures', async () => {
  const request = (body) =>
    new Request('http://localhost/api/admin/assets', {
      method: 'DELETE',
      headers: { Origin: 'http://localhost' },
      body: JSON.stringify(body),
    });
  assert.equal(
    (await service('development').deleteAssetsRequest(request([]))).status,
    400,
  );
  assert.equal(
    (
      await service('development', async () => ({
        rows: [{ name: 'production' }],
      })).deleteAssetsRequest(request([id]))
    ).status,
    200,
  );
});

test('public read-only asset list shows only files used by public content, with public usages only', async () => {
  const calls = [];
  const query = async (sql, params) => {
    calls.push({ sql, params });
    return sql.includes('count(*)')
      ? { rows: [{ total: 3, size: 300, unused: 0, unusedSize: 0 }] }
      : { rows: [] };
  };
  const api = service('production', query, {
    processEnv: { DATABASE_URL: 'configured' },
  });
  // Signed-out view works without an admin session (production requireAdmin would throw).
  const result = await api.getAdminAssets(
    { keyword: 'secret', filter: 'unused', sort: 'size' },
    true,
  );
  const list = calls.find((call) => call.sql.includes('jsonb_agg')).sql;
  const totals = calls.find((call) => call.sql.includes('count(*)')).sql;
  // 1) The asset itself must be used by visible, non-deleted content (or be a portfolio PDF).
  assert.match(
    list,
    /WHERE \$1::text = '' AND \(EXISTS \(SELECT 1 FROM "ProjectAsset" xa WHERE xa\."assetId"=a\.id AND EXISTS \(SELECT 1 FROM "Project" pp WHERE pp\.id=xa\."projectId" AND pp\."isVisible"=true AND pp\."deletedAt" IS NULL\)\) OR EXISTS \(SELECT 1 FROM "PostAsset" xa WHERE xa\."assetId"=a\.id AND EXISTS \(SELECT 1 FROM "Post" pp WHERE pp\.id=xa\."postId" AND pp\."isVisible"=true AND pp\."deletedAt" IS NULL\)\) OR a\.id::text = ANY\(\$4::text\[\]\)\)/,
  );
  // 2) A file shared by a public and a private post lists only the public usage.
  assert.match(
    list,
    /WHERE pa\."assetId"=a\.id AND EXISTS \(SELECT 1 FROM "Project" pp WHERE pp\.id=pa\."projectId" AND pp\."isVisible"=true/,
  );
  assert.match(
    list,
    /WHERE pa\."assetId"=a\.id AND EXISTS \(SELECT 1 FROM "Post" pp WHERE pp\.id=pa\."postId" AND pp\."isVisible"=true/,
  );
  // 3) No file names, content ids or titles, and the keyword is ignored.
  assert.doesNotMatch(
    list,
    /a\."originalName" AS name|p\.id::text|COALESCE\(t\.title/,
  );
  assert.equal(
    calls.find((call) => call.sql.includes('jsonb_agg')).params[0],
    '',
  );
  // 4) Totals count public files only and never reveal unused files.
  assert.match(totals, /FROM "Asset" a WHERE \(EXISTS/);
  assert.match(totals, /0 AS unused,0::float8 AS "unusedSize"/);
  assert.doesNotMatch(totals, /WHERE NOT/);
  assert.equal(result.totals.total, 3);
});
test('admin asset list is unchanged: all files, file names and every usage', async () => {
  const calls = [];
  const query = async (sql, params) => {
    calls.push({ sql, params });
    return sql.includes('count(*)')
      ? { rows: [{ total: 1, size: 1, unused: 0, unusedSize: 0 }] }
      : { rows: [] };
  };
  await service('development', query).getAdminAssets({
    keyword: '',
    filter: 'all',
    sort: 'new',
  });
  const list = calls.find((call) => call.sql.includes('jsonb_agg')).sql;
  assert.match(list, /a\."originalName" AS name/);
  assert.doesNotMatch(list, /"isVisible"=true/);
  assert.match(
    calls.find((call) => call.sql.includes('count(*)')).sql,
    /FILTER \(WHERE NOT/,
  );
});
