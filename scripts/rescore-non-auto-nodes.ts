// 批量（2026-12-12，站长点名 GPT-6.3 Astra 功能介绍稿）：精选规则「非车类 AI/芯片/机器人只评节点事件
// 本身，节点之后的跟进展开不进精选」（selection-score.md 的 AI、芯片、机器人节）上线后，对近期已精选
// 的非汽车存量按当前提示词重评分。逐篇走线上的 analyzeArticle（预筛 + 评分两次 + 审核模型，回执缓存让
// 重复执行只补失败），再对「新分析不再精选、投影仍是精选」的条目重投影 publications（撤出精选）。
// 子命令：
//   --dry-run   重评分并把逐篇结果打印成 JSONL（含新旧对比与建议动作），不重投影。
//   --apply     重评分 + 对翻转为不精选的条目重投影。
// 范围：最新分析 selected=true 且 tags 含「非汽车」、21 天内、未撤下的条目（站长规则的存量口径）。
// 用法：node scripts/rescore-non-auto-nodes.ts --dry-run
//       node scripts/rescore-non-auto-nodes.ts --apply
//       node scripts/rescore-non-auto-nodes.ts --apply <articleId...>   只跑指定条目
import { sql, closeDb } from "../packages/backend/src/db.ts";
import { config } from "../packages/backend/src/config.ts";
import { installModules } from "../packages/backend/src/modules.ts";
import { SERVER_MODULES } from "@aihot/site/modules/server";
import { analyzeArticle } from "../packages/backend/src/editorial/analyze.ts";
import { publishArticleTx } from "../packages/backend/src/publication/publish.ts";

installModules([...SERVER_MODULES]);

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const onlyIds = args.filter((a) => !a.startsWith("--"));

if (!config.modelCallsEnabled) {
  console.error("MODEL_CALLS_ENABLED=false：重评分要调模型，加前缀 MODEL_CALLS_ENABLED=true 再跑。");
  process.exit(2);
}

const candidates = async () =>
  sql<{ id: string; title: string; src: string; score: number | null; pub_selected: boolean }[]>`
    WITH latest AS (
      SELECT DISTINCT ON (an.article_id) an.article_id, an.score, an.selected, an.tags, an.created_at
      FROM analyses an ORDER BY an.article_id, an.input_revision DESC, an.id DESC
    )
    SELECT a.id, a.title, s.name AS src, latest.score AS score,
      COALESCE((SELECT p.selected FROM publications p WHERE p.article_id = a.id ORDER BY p.updated_at DESC LIMIT 1), false) AS pub_selected
    FROM articles a JOIN latest ON latest.article_id = a.id JOIN sources s ON s.id = a.source_id
    WHERE COALESCE((SELECT p.selected FROM publications p WHERE p.article_id = a.id ORDER BY p.updated_at DESC LIMIT 1), false)
      AND COALESCE((SELECT visibility FROM publications p WHERE p.article_id = a.id ORDER BY p.updated_at DESC LIMIT 1), 'public') <> 'withdrawn'
      AND latest.created_at > now() - interval '21 days'
      -- 两类：最新分析仍选中的非汽车存量（重评分看是否还该选）；最新分析已不选、投影还挂在精选的滞后条目（重投影跟上）。
      AND (latest.tags::text LIKE '%非汽车%' OR latest.selected = false)
    ORDER BY latest.score DESC NULLS LAST`;

const run = async () => {
  const rows = onlyIds.length ? await sql<{ id: string; title: string; src: string; score: number | null; pub_selected: boolean }[]>`
    SELECT a.id, a.title, s.name AS src,
      (SELECT an.score FROM analyses an WHERE an.article_id = a.id ORDER BY an.input_revision DESC, an.id DESC LIMIT 1) AS score,
      COALESCE((SELECT p.selected FROM publications p WHERE p.article_id = a.id ORDER BY p.updated_at DESC LIMIT 1), false) AS pub_selected
    FROM articles a JOIN sources s ON s.id = a.source_id WHERE a.id IN ${sql(onlyIds)}` : await candidates();
  console.log(JSON.stringify({ mode: apply ? "apply" : "dry-run", total: rows.length }));
  let flipped = 0;
  for (const row of rows) {
    try {
      const before = row.score;
      const result = await analyzeArticle(row.id);
      const out = result?.output ?? null;
      const kept = out?.selected === true;
      const projection = apply && !kept && row.pub_selected
        ? await sql.begin(async (tx) => publishArticleTx(tx, row.id))
        : null;
      if (!kept && row.pub_selected) flipped += 1;
      console.log(JSON.stringify({
        id: row.id, src: row.src, title: row.title.slice(0, 48), before: before, after: out?.score ?? null,
        wasSelected: row.pub_selected, nowSelected: kept, relevance: out?.relevance ?? null,
        action: projection ? "unpublished" : kept ? "kept" : row.pub_selected ? "needs-apply" : "none",
      }));
    } catch (error) {
      console.log(JSON.stringify({ id: row.id, error: String(error).slice(0, 220) }));
    }
  }
  console.log(JSON.stringify({ done: true, flippedApply: apply ? flipped : 0 }));
};

try {
  await run();
} finally {
  await closeDb();
}
