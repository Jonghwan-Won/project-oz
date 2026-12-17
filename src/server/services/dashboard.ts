import 'server-only';
import { pool } from '@/server/db';
import { assetInUseSql, portfolioAssetIds } from '@/server/portfolio-assets';

type ContentSummary = { total: number; visible: number };
export type DashboardSummary = {
  /** 공개 모드에서는 공개 항목만 센다 (total === visible). 미노출 건수는 조회하지 않는다. */
  projectsSummary: ContentSummary;
  postsSummary: ContentSummary;
  /** 미사용 파일은 공개 콘텐츠가 아니므로 공개 모드에서는 null이다. */
  unusedAssets: { count: number; size: number } | null;
  pendingInquiries: number;
};

// The dashboard exposes aggregate counts only, never inquiry or private content records.
// publicOnly (signed-out read-only view): hidden posts/projects and unused files are not even counted.
export async function getDashboardSummary(
  publicOnly = false,
): Promise<DashboardSummary> {
  if (!process.env.DATABASE_URL)
    return {
      projectsSummary: { total: 0, visible: 0 },
      postsSummary: { total: 0, visible: 0 },
      unusedAssets: publicOnly ? null : { count: 0, size: 0 },
      pendingInquiries: 0,
    };
  if (publicOnly) {
    const [projects, posts, inquiries] = await Promise.all([
      pool.query<{ visible: number }>(
        'SELECT count(*)::int AS visible FROM "Project" WHERE "deletedAt" IS NULL AND "isVisible"=true',
      ),
      pool.query<{ visible: number }>(
        'SELECT count(*)::int AS visible FROM "Post" WHERE "deletedAt" IS NULL AND "isVisible"=true',
      ),
      pool.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM "Inquiry" WHERE "statusGroup"=$1 AND "statusCode"=$2',
        ['INQUIRY_STATUS', 'PENDING'],
      ),
    ]);
    const visible = (rows: { visible: number }[]) => ({
      total: rows[0].visible,
      visible: rows[0].visible,
    });
    return {
      projectsSummary: visible(projects.rows),
      postsSummary: visible(posts.rows),
      unusedAssets: null,
      pendingInquiries: inquiries.rows[0].count,
    };
  }
  const [projects, posts, assets, inquiries] = await Promise.all([
    pool.query<{ total: number; visible: number }>(
      'SELECT count(*)::int AS total, count(*) FILTER (WHERE "isVisible")::int AS visible FROM "Project" WHERE "deletedAt" IS NULL',
    ),
    pool.query<{ total: number; visible: number }>(
      'SELECT count(*)::int AS total, count(*) FILTER (WHERE "isVisible")::int AS visible FROM "Post" WHERE "deletedAt" IS NULL',
    ),
    pool.query<{ count: number; size: number }>(
      `SELECT count(*)::int AS count,COALESCE(sum(a."byteSize"),0)::float8 AS size FROM "Asset" a WHERE NOT ${assetInUseSql('a', '$1')}`,
      [portfolioAssetIds()],
    ),
    pool.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM "Inquiry" WHERE "statusGroup"=$1 AND "statusCode"=$2',
      ['INQUIRY_STATUS', 'PENDING'],
    ),
  ]);
  return {
    projectsSummary: projects.rows[0],
    postsSummary: posts.rows[0],
    unusedAssets: assets.rows[0],
    pendingInquiries: inquiries.rows[0].count,
  };
}
