// 用法：node --env-file-if-exists=.env scripts/probe-media-dims.ts [--days=30] [--limit=3000]
// 一次性回填：给存量条目 media 的首图探测真实宽高。展示端按已知比例挑封面，
// 极端比例（竖长截图、超宽拼接图）不再被裁进封面框。只探测首图（封面候选），每条最多一次请求。
import { closeDb, sql } from "../packages/backend/src/db.ts";
import { probeImageSize } from "../packages/backend/src/media/probe.ts";
import { pmap } from "./eval-tools.ts";

const args = Object.fromEntries(process.argv.slice(2).map(a => {
  const [k, v = "true"] = a.replace(/^--/, "").split("=");
  return [k, v];
}));
const days = Number(args.days ?? 30), limit = Number(args.limit ?? 3000);

const started = performance.now();
let probed = 0, filled = 0, failed = 0;
try {
  const rows = await sql<{ id: string; url: string }[]>`
    SELECT a.id, a.media->0->>'url' AS url FROM articles a JOIN publications p ON p.article_id = a.id
    WHERE a.discovered_at > now() - make_interval(days => ${days}) AND p.visibility = 'public'
      AND coalesce(jsonb_array_length(a.media), 0) > 0 AND a.media->0->>'width' IS NULL
    ORDER BY a.discovered_at DESC LIMIT ${limit}`;
  await pmap(rows, 5, async ({ id, url }) => {
    if (!url) return;
    const size = await probeImageSize(url);
    if (!size) { failed += 1; return; }
    probed += 1;
    const updated = await sql`UPDATE articles SET media = jsonb_set(jsonb_set(media, '{0,width}', ${size.width}), '{0,height}', ${size.height})
      WHERE id = ${id} AND media->0->>'width' IS NULL`;
    if (updated.count) filled += 1;
  });
  console.log(`探测 ${probed}，回填 ${filled}/${rows.length}，失败 ${failed}，耗时 ${((performance.now() - started) / 1000).toFixed(1)} 秒`);
} finally {
  await closeDb();
}
