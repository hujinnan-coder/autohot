// 批量（2026-12-05，站长批「批量修复」）：scope=composite 误判埋稿的分类与批量修复。
// 背景：11-22 起 structure.md 的 scope 判据对单一事件报道系统性偏松（每天 20-85 条被判 composite），
// 归组走 roundup 只挂 mention 永无席位，7 天内 72-88 分被埋 15+ 条；抽样 33 条里 88% 是误判。
// 真汇集体（多家各自交付数据的汇总帖/稿）的 composite 是设计行为，不能修——先分类再修。
// 子命令：
//   --classify        干跑：候选（最新评分 scope=composite 且判选、未撤下）分批调 group 模型判
//                     「单一发生 / 多发生汇总」，打印 JSONL，无写库。
//   --apply id...     修复：复核最新 scope 仍 composite → 打印并删除 mention 行（report/primary 行保留，
//                     走 kept 路径恢复）→ scope 纠正 single → groupArticle 重归组 → 打印结果。
// 用法：node scripts/fix-composite-buried.ts --classify [--limit=N]
//       node scripts/fix-composite-buried.ts --apply <articleId...>
import { z } from "zod";
import { sql, closeDb } from "../packages/backend/src/db.ts";
import { installModules } from "../packages/backend/src/modules.ts";
import { SELECTION_POLICY_MODULE, SERVER_MODULES } from "@aihot/site/modules/server";
import { chatJson } from "../packages/backend/src/providers/llm.ts";
import { modelFor } from "../packages/backend/src/editorial/models.ts";
import { groupArticle } from "../packages/backend/src/events/group.ts";

installModules([...SERVER_MODULES, ...SELECTION_POLICY_MODULE]);

const BATCH = 15;
const CLASSIFY_PROMPT_VERSION = "composite-classify";

const ClassifySchema = z.object({
  items: z.array(z.object({
    n: z.number(),
    occurrence: z.enum(["single", "composite"]),
    confidence: z.number(),
  })),
});

const candidates = async () => {
  return sql<{ id: string; score: number; src: string; title: string; summary: string | null }[]>`
    WITH latest AS (
      SELECT DISTINCT ON (an.article_id) an.article_id, an.score, an.selected
      FROM analyses an ORDER BY an.article_id, an.input_revision DESC, an.id DESC
    )
    SELECT a.id, latest.score AS score, s.name AS src, a.title,
      (SELECT summary_zh FROM analyses s2 WHERE s2.article_id=a.id ORDER BY s2.input_revision DESC, s2.id DESC LIMIT 1) AS summary
    FROM articles a JOIN latest ON latest.article_id = a.id JOIN sources s ON s.id=a.source_id
    WHERE (SELECT output->>'scope' FROM analyses o WHERE o.article_id=a.id ORDER BY o.input_revision DESC, o.id DESC LIMIT 1) = 'composite'
      AND latest.selected
      AND COALESCE((SELECT visibility FROM publications p WHERE p.article_id=a.id ORDER BY p.updated_at DESC LIMIT 1),'public') <> 'withdrawn'
    ORDER BY latest.score DESC`;
};

// 与 structure.md 的 scope 判据同口径：数据机构一次发布的一份行业数据是单一发生；博主/媒体把多家
// 各自公布的交付数据汇成一条是多发生；带比较与例证的单一事件仍是单一。
const classifySystem = `你是汽车行业新闻的素材范围判定员。给你一批报道的标题与摘要，逐条判断它报道的是"单一发生"还是"多发生汇总"。

判据（与站内结构化提示词同口径）：
- composite（多发生汇总）：实质性报道多个可以各自成条的发生、产品发布或不同人的发言。多家车企各自公布交付/销量数据汇成一条=多发生；多款新车的集中盘点、车展多款车逐家点评、月度销量总榜的逐家解读=多发生；多位演讲者在同场会议分别讲话=多发生。
- single（单一发生）：正文集中于一个具体发生或一项议题——一次上市、一次召回、一次人事变动、一份财报、一家车企的一组新车发布（同一主体的同一发布动作）、数据机构（ACEA/乘联分会等）一次发布的一份行业数据、围绕一个议题的深度分析或复盘。仅把其他公司/人物用作背景、比较或例证，仍是 single。
拿不准时倾向 composite（保守：错放过修复合入的机会小，错修真汇体会错误建卡）。`;

const classifyUser = (items: { id: string; title: string; summary: string | null }[]) => items.map((it, i) =>
  `${i + 1}. [${it.id}] ${it.title}\n   摘要：${(it.summary ?? "（无）").slice(0, 200)}`).join("\n") +
  `\n\n对每条输出 n（序号）、occurrence（single/composite）、confidence（0-1）。只输出 JSON。`;

const classify = async (limit: number | null, ids: string[] | null) => {
  const rows = await candidates();
  const todo = ids ? rows.filter((r) => ids.includes(r.id)) : limit ? rows.slice(0, limit) : rows;
  console.log(JSON.stringify({ total: rows.length, classifying: todo.length }));
  const model = await modelFor("group");
  for (let i = 0; i < todo.length; i += BATCH) {
    const batch = todo.slice(i, i + BATCH);
    try {
      const res = await chatJson({
        model, purpose: "group_article", subject: `composite-classify:${i}`, promptVersion: CLASSIFY_PROMPT_VERSION,
        system: classifySystem, user: classifyUser(batch), schema: ClassifySchema, temperature: 0, maxTokens: 1200,
      });
      for (const it of res.data.items) {
        const row = batch[it.n - 1];
        if (!row) continue;
        console.log(JSON.stringify({ id: row.id, score: row.score, src: row.src, title: row.title.slice(0, 40), occurrence: it.occurrence, confidence: it.confidence }));
      }
    } catch (error) {
      console.log(JSON.stringify({ batchStart: i, error: String(error).slice(0, 200) }));
    }
  }
};

const apply = async (ids: string[]) => {
  for (const articleId of ids) {
    try {
      const [an] = await sql<{ id: number; scope: string | null; grouping_status: string | null }[]>`
        SELECT o.id, o.output->>'scope' AS scope, ar.grouping_status
        FROM articles ar JOIN analyses o ON o.article_id = ar.id
        WHERE ar.id=${articleId}
        ORDER BY o.input_revision DESC, o.id DESC LIMIT 1`;
      if (!an) { console.log(JSON.stringify({ id: articleId, skip: "no analysis" })); continue; }
      // scope 仍 composite：正常修（改 single + 删 mention + 重归组）。
      // scope 已 single 且归组完成：skip。scope 已 single 但归组未完成（上一进程被杀的中间态）：只补重归组。
      const needFix = an.scope === "composite";
      if (!needFix && an.grouping_status === "complete") { console.log(JSON.stringify({ id: articleId, skip: "done" })); continue; }
      if (!needFix && !an.grouping_status) { console.log(JSON.stringify({ id: articleId, skip: "no grouping row" })); continue; }
      let mentionsDeleted = 0;
      if (needFix) {
        const mentions = await sql<{ fact_id: number; role: string }[]>`
          SELECT fact_id, role FROM fact_articles WHERE article_id=${articleId}`;
        const mentionRows = mentions.filter((m) => m.role === "mention");
        await sql.begin(async (tx) => {
          await tx`UPDATE analyses SET output = jsonb_set(output, '{scope}', '"single"') WHERE id=${an.id}`;
          if (mentionRows.length) await tx`DELETE FROM fact_articles WHERE article_id=${articleId} AND role='mention'`;
        });
        mentionsDeleted = mentionRows.length;
      }
      const result = await groupArticle(articleId);
      const [pub] = await sql<{ fact_id: number; selected: boolean; seat: boolean; visibility: string }[]>`
        SELECT fact_id, selected, seat, visibility FROM publications WHERE article_id=${articleId}`;
      console.log(JSON.stringify({ id: articleId, mentionsDeleted, verdict: result.verdict, factId: result.factId, pub }));
    } catch (error) {
      console.log(JSON.stringify({ id: articleId, error: String(error).slice(0, 200) }));
    }
  }
};

const mode = process.argv[2];
if (mode === "--classify") {
  const lim = process.argv.find((a) => a.startsWith("--limit="));
  const idsArg = process.argv.find((a) => a.startsWith("--ids="));
  await classify(lim ? Number(lim.slice(8)) : null, idsArg ? idsArg.slice(6).split(",").filter(Boolean) : null);
} else if (mode === "--apply") {
  const ids = process.argv.slice(3).filter((a) => !a.startsWith("-")).flatMap((a) => a.split(",")).filter(Boolean);
  if (!ids.length) { console.error("usage: --apply <articleId...>"); process.exit(1); }
  await apply(ids);
} else {
  console.error("usage: --classify | --apply <articleId...>");
  process.exit(1);
}
await closeDb();
process.exit(0);
