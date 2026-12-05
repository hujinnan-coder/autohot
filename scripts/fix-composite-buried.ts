// 一次性（2026-12-05 日检发现）：界面「奥迪中国持续调整人员」72 分原创稿被评分模型误判 scope=composite，
// 归组走 roundup 只给 1176/2102 挂 mention，永远拿不到席位；而转述它的 IT之家稿（7674）独自持卡上精选。
// 修法：修正该稿最新 analyses.output.scope 为 single（人工纠正模型误判）→ 摘掉两行 mention → groupArticle 重归组。
// groupArticle 不重跑评分，composite 条件读的就是改过的 output，必然走正常报道路径。
// 用法：node scripts/fix-composite-buried.ts <articleId>（默认界面奥迪稿）
import { sql, closeDb } from "../packages/backend/src/db.ts";
import { installModules } from "../packages/backend/src/modules.ts";
import { SERVER_MODULES } from "@aihot/site/modules/server";
import { groupArticle } from "../packages/backend/src/events/group.ts";

installModules([...SERVER_MODULES]);

const articleId = process.argv[2] ?? "i4k2rlf1aj0foebwfgeq88iwy";

const [an] = await sql<{ id: number; scope: string | null }[]>`
  SELECT id, output->>'scope' AS scope FROM analyses WHERE article_id=${articleId}
  ORDER BY input_revision DESC, id DESC LIMIT 1`;
if (!an) { console.log(JSON.stringify({ error: "no analysis" })); process.exit(1); }
console.log(JSON.stringify({ step: "before", analysisId: an.id, scope: an.scope }));

const mentions = await sql<{ fact_id: number; role: string }[]>`
  SELECT fact_id, role FROM fact_articles WHERE article_id=${articleId}`;
console.log(JSON.stringify({ step: "mentions", rows: mentions }));

await sql.begin(async (tx) => {
  await tx`UPDATE analyses SET output = jsonb_set(output, '{scope}', '"single"') WHERE id=${an.id}`;
  await tx`DELETE FROM fact_articles WHERE article_id=${articleId}`;
});

const result = await groupArticle(articleId);
console.log(JSON.stringify({ step: "regroup", result: JSON.parse(JSON.stringify(result)) }));

const [pub] = await sql<{ fact_id: number; selected: boolean; seat: boolean; visibility: string }[]>`
  SELECT fact_id, selected, seat, visibility FROM publications WHERE article_id=${articleId}`;
console.log(JSON.stringify({ step: "final", pub }));

const holders = await sql<{ fact_id: number; src: string; title: string; seat: boolean }[]>`
  SELECT p.fact_id, s.name AS src, left(p.title, 40) AS title, p.seat
  FROM publications p JOIN sources s ON s.id=p.source_id
  WHERE p.fact_id IN (SELECT DISTINCT fact_id FROM fact_articles WHERE article_id=${articleId})
    AND p.selected AND p.visibility='public' ORDER BY p.fact_id, p.seat DESC`;
console.log(JSON.stringify({ step: "facts", holders }));
await closeDb();
process.exit(0);
