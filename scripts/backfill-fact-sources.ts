// 用法：node --env-file-if-exists=.env scripts/backfill-fact-sources.ts [--days=7] [--interval-ms=900] [--dry-run]
// 一次性的存量回填：给最近 N 天、当前有精选卡的事实补 fact_articles.fuller_source / restates_others。
// 三条轨道规则（2026-12-02）上线前归组的事实这两列都是 false，老事件不受新规则影响；这里按事实内评选补上，
// 只写这两列，不动归组关系。请求按全局间隔节流（默认 900ms，约 67/分钟），给 worker 的正常任务留出
// llm 每分钟预算；撞上预算熔断就等满一分钟窗口再重试，最多 4 次。
import { closeDb, sql } from "../packages/backend/src/db.ts";
import { modelFor } from "../packages/backend/src/editorial/models.ts";
import { promptText, promptVersion } from "../packages/backend/src/editorial/prompts.ts";
import { logError } from "../packages/backend/src/lib/log-error.ts";
import { chatJson } from "../packages/backend/src/providers/llm.ts";
import { completeReceipt } from "../packages/backend/src/providers/receipts.ts";
import { z } from "zod";
import { pmap } from "./eval-tools.ts";

const budgetMessage = (service: string, window: string) => `Budget for ${service} exhausted (${window})`;
const RETRIES = 4, RETRY_WAIT_MS = 65_000;
const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
const days = Number(arg("days") || 7);
const intervalMs = Number(arg("interval-ms") || 900);
const dryRun = process.argv.includes("--dry-run");
// --limit=N：先在小样本上看判定分布，对得上线上实时判定的尺度再跑全量。
const limit = Number(arg("limit") || 0);
const BODY_LIMIT = 1500;

const started = performance.now();
const system = promptText("fact-sources");
const version = promptVersion("fact-sources");
const Schema = z.object({ reports: z.array(z.object({ id: z.string(), fullerSource: z.boolean(), restatesOthers: z.boolean() })) });
let failed = 0;
// 所有并发共享一个起跑线：每个请求的发出时刻至少隔 intervalMs，总速率不超过 1/interval。
let nextStart = 0;
const waitTurn = async () => {
  const now = performance.now();
  const at = Math.max(now, nextStart);
  nextStart = at + intervalMs;
  if (at > now) await new Promise((resolve) => setTimeout(resolve, at - now));
};

type Member = { article_id: string; title: string; source_name: string; summary: string | null; body_text: string | null; role: string; at: Date; seat: boolean; fuller_source: boolean };
try {
  // 有精选卡的事实：没有精选卡就没有「占位」可换，补两列没有意义。
  // 候选是「有恰好一个精选席位持有者」的事实：持有者是读者现在看到的报道，即比较的基准。
  // 几个持有者并排的是独立源（当事方的帖子和媒体的卡各占一个），没有单一基准，不评。
  const facts = await sql<{ fact_id: number; fact_title: string; members: number }[]>`
    SELECT f.id AS fact_id, f.title AS fact_title, count(*) AS members
    FROM fact_articles fa JOIN facts f ON f.id = fa.fact_id JOIN stories st ON st.id = f.story_id
    JOIN publications p ON p.article_id = fa.article_id
    WHERE fa.role <> 'mention' AND st.merged_into IS NULL AND f.created_at > now() - make_interval(days => ${days}) AND p.visibility = 'public'
      -- 已经评过的事实不再花钱（中断后补跑只做剩下的）。
      AND NOT EXISTS (SELECT 1 FROM receipts r WHERE r.purpose = 'fact_sources' AND r.subject = 'fact:' || f.id AND r.status = 'completed')
    GROUP BY f.id, f.title HAVING count(*) >= 2 AND count(*) FILTER (WHERE p.selected AND p.seat) = 1
    ORDER BY f.id LIMIT ${limit || 100000}`;
  console.error(`近 ${days} 天有精选卡且 ≥2 篇报道的事实：${facts.length} 个${dryRun ? "（dry-run，不调模型）" : ""}`);
  if (dryRun) { await closeDb(); process.exit(0); }

  let done = 0;
  const counts = await pmap(facts, 3, async ({ fact_id }) => {
    for (let attempt = 0; ; attempt++) {
      try {
        await waitTurn();
        const members = await sql<Member[]>`
          SELECT p.article_id, p.title, s.name AS source_name, p.summary, a.body_text, fa.role, coalesce(p.published_at, p.discovered_at) AS at,
            (p.selected AND p.seat) AS seat, fa.fuller_source
          FROM fact_articles fa JOIN publications p ON p.article_id = fa.article_id JOIN sources s ON s.id = p.source_id JOIN articles a ON a.id = p.article_id
          WHERE fa.fact_id = ${fact_id} AND fa.role <> 'mention' AND p.visibility = 'public'
          ORDER BY coalesce(p.published_at, p.discovered_at) LIMIT 20`;
        // 比较的基准是读者现在看到的那篇（持有精选席位的）；没有就直接跳过，不花这次调用。
        const current = members.filter((m) => m.seat);
        if (members.length < 2 || current.length !== 1) return 0;
        const factTitle = (await sql`SELECT title FROM facts WHERE id = ${fact_id}`)[0]!.title;
        const user = [
          `事实：${factTitle}`,
          ...members.map((m, i) => [
            `【R${i + 1}】${m.source_name} · ${m.at.toISOString().slice(0, 16)}${m.seat ? "【当前报道】" : ""}`,
            `标题：${m.title}`,
            m.summary ? `摘要：${m.summary}` : null,
            m.body_text ? `原文节选：${m.body_text.slice(0, BODY_LIMIT)}` : null,
          ].filter(Boolean).join("\n")),
        ].join("\n\n");
        const res = await chatJson({
          model: await modelFor("group"), purpose: "fact_sources", subject: `fact:${fact_id}`, promptVersion: version,
          system, user, schema: Schema, temperature: 0, maxTokens: 300 + 60 * members.length,
        });
        const byId = new Map(members.map((m, i) => [`R${i + 1}`, m.article_id]));
        const judged = res.data.reports.filter((r) => byId.has(r.id));
        if (judged.length !== members.length) throw new Error(`fact ${fact_id}: 模型只评了 ${judged.length}/${members.length} 篇`);
        // 线上实时归组已经判过的（如 fuller_source 已为 true）不覆盖，只补没判过的。
        return await sql.begin(async (tx) => {
          for (const r of judged) {
            await tx`UPDATE fact_articles SET fuller_source = fact_articles.fuller_source OR ${r.fullerSource},
              restates_others = fact_articles.restates_others OR ${r.restatesOthers}
              WHERE fact_id = ${fact_id} AND article_id = ${byId.get(r.id)!}`;
          }
          await completeReceipt(tx, res.receiptId);
          done++;
          if (done % 25 === 0) console.error(`进度 ${done}/${facts.length}`);
          return judged.filter((r) => r.fullerSource).length;
        });
      } catch (error) {
        // 预算是全服务共享的，worker 自己的采集与评分也在花：等窗口过去再试，别把这个事实判成失败。
        if (attempt < RETRIES && error instanceof Error && /Budget for \w+ exhausted/.test(error.message)) {
          console.error(`事实 ${fact_id} 预算已满，等一轮再试（${attempt + 1}/${RETRIES}）`);
          await new Promise((resolve) => setTimeout(resolve, RETRY_WAIT_MS));
          continue;
        }
        failed++;
        logError(error, "fact_sources 回填失败", { factId: fact_id });
        return 0;
      }
    }
  });
  console.error(`完成：${facts.length - failed}/${facts.length} 个事实，${counts.reduce((a, b) => a + b, 0)} 篇标为信源更全，用时 ${Math.round((performance.now() - started) / 1000)}s`);
} finally {
  await closeDb();
}
