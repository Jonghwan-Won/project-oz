import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { loadPortfolioAssets } from './portfolio-assets-helper.mjs';
const output = ts.transpileModule(
  readFileSync('src/server/services/dashboard.ts', 'utf8'),
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  },
).outputText;
function service(configured) {
  const calls = [];
  const exports = {};
  new Function('require', 'exports', 'process', output)(
    (id) =>
      id === 'server-only'
        ? {}
        : id === '@/server/portfolio-assets'
          ? loadPortfolioAssets()
          : {
              pool: {
                query: async (sql, params) => {
                  calls.push({ sql, params });
                  return {
                    rows: [
                      sql.includes('FROM "Inquiry"')
                        ? { count: 2 }
                        : sql.includes('FROM "Asset"')
                          ? { count: 50, size: 9000000 }
                          : { total: 8, visible: 6 },
                    ],
                  };
                },
              },
            },
    exports,
    { env: configured ? { DATABASE_URL: 'configured' } : {} },
  );
  return { api: exports, calls };
}
test('public dashboard returns real aggregates without exposing records', async () => {
  const { api, calls } = service(true);
  const summary = await api.getDashboardSummary();
  assert.deepEqual(summary.projectsSummary, { total: 8, visible: 6 });
  assert.equal(summary.pendingInquiries, 2);
  assert.equal(summary.unusedAssets.count, 50);
  assert.equal(calls.length, 4);
  for (const { sql } of calls) {
    assert.match(sql, /count\(\*\)/);
    assert.doesNotMatch(sql, /SELECT \*|i\.body|originalName|email/);
  }
  assert.deepEqual(calls[3].params, ['INQUIRY_STATUS', 'PENDING']);
  assert.match(
    calls[2].sql,
    /WHERE NOT \(EXISTS[\s\S]*"ProjectAsset"[\s\S]*"PostAsset"[\s\S]*ANY\(\$1::text\[\]\)/,
  );
});
test('dashboard without DB configuration shows zero counts', async () => {
  const { api, calls } = service(false);
  const summary = await api.getDashboardSummary();
  assert.equal(summary.pendingInquiries, 0);
  assert.deepEqual(summary.unusedAssets, { count: 0, size: 0 });
  assert.equal(calls.length, 0);
});
test('public dashboard counts visible content only and never queries hidden counts or unused files', async () => {
  const { api, calls } = service(true);
  const summary = await api.getDashboardSummary(true);
  assert.equal(calls.length, 2);
  assert.ok(
    calls.every(({ sql }) => !/FROM "(Asset|Inquiry)"/.test(sql)),
    'no asset or inquiry query in public mode',
  );
  assert.equal(summary.pendingInquiries, null);
  for (const { sql } of calls.filter(({ sql }) =>
    /"(Post|Project)"/.test(sql),
  )) {
    assert.match(sql, /"deletedAt" IS NULL AND "isVisible"=true/);
    assert.doesNotMatch(sql, /FILTER|AS total/);
  }
  assert.equal(summary.unusedAssets, null);
  assert.equal(summary.postsSummary.total, summary.postsSummary.visible);
  assert.equal(summary.projectsSummary.total, summary.projectsSummary.visible);
});
test('signed-out dashboard without DB hides the unused-file panel', async () => {
  const { api } = service(false);
  const summary = await api.getDashboardSummary(true);
  assert.equal(summary.unusedAssets, null);
  assert.equal(summary.pendingInquiries, null);
});
test('admin dashboard page passes read-only mode and hides hidden counts when signed out', () => {
  const page = readFileSync('src/app/admin/[[...path]]/page.tsx', 'utf8');
  assert.match(page, /getDashboardSummary\(readOnly\)/);
  // The hidden-count text is rendered only in the admin (non read-only) branch.
  for (const kind of ['projectsSummary', 'postsSummary'])
    assert.match(
      page,
      new RegExp(
        `readOnly \\? \\(\\s*<small>공개 항목 기준</small>\\s*\\) : \\(\\s*<small>\\s*노출 \\{${kind}\\.visible\\}`,
      ),
    );
  assert.match(page, /\{unusedAssets && \(/);
  assert.match(page, /\{pendingInquiries !== null && \(/);
});
