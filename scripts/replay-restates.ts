// 一次性（站长 2026-12-02 批准）：restatesOthers 口径收紧后的判准验证。
// 取近 14 天「同 fact 存在 ≥2 小时更早公开报道」的 news 精选稿，把【新稿 + 更早公开报道】
// 按归组判定的真实形态（batchUser：更早报道作为"已公开精选"对照）喂给 group 模型，
// 输出每条的 selection 判定 JSONL，人工核对判准。模型请求会记账及写入回执，不改文章或归组。
// 用法：node scripts/replay-restates.ts [limit=40]
import { sql, closeDb } from "../packages/backend/src/db.ts";
import { installModules } from "../packages/backend/src/modules.ts";
import { SERVER_MODULES } from "@aihot/site/modules/server";
import { chatJson } from "../packages/backend/src/providers/llm.ts";
import { modelRoute } from "../packages/backend/src/editorial/models.ts";
import { BATCH_SYSTEM, batchSchemaFor, batchUser, type CandidateView, type ReportView } from "../packages/backend/src/events/relate.ts";

const limit = Number(process.argv[2] ?? 40);
installModules([...SERVER_MODULES]);

type Sample = {
  article_id: string; title: string; source_name: string; tier: string; published_at: Date | null;
  summary: string | null; body: string | null;
  e_id: string; e_source: string; e_title: string; e_published_at: Date | null; e_summary: string | null; e_body: string | null; e_channel: string;
};

const samples = await sql<Sample[]>`
  WITH late AS (
    SELECT p.article_id, p.fact_id, a.published_at
    FROM publications p JOIN articles a ON a.id = p.article_id
    WHERE p.channel = 'news' AND p.selected AND p.visibility = 'public' AND p.timeline_at > now() - interval '14 days')
  SELECT DISTINCT ON (l.article_id)
    l.article_id, a.title, s.name AS source_name, s.tier, a.published_at,
    (SELECT title_zh FROM analyses an WHERE an.article_id = a.id ORDER BY an.id DESC LIMIT 1) AS summary,
    left(a.body_text, 12000) AS body,
    e.id AS e_id, es.name AS e_source, e.title AS e_title, e.published_at AS e_published_at,
    (SELECT summary_zh FROM analyses an WHERE an.article_id = e.id ORDER BY an.id DESC LIMIT 1) AS e_summary,
    left(e.body_text, 6000) AS e_body, p2.channel AS e_channel
  FROM late l
  JOIN publications lp ON lp.article_id = l.article_id
  JOIN articles a ON a.id = l.article_id
  JOIN sources s ON s.id = a.source_id
  JOIN LATERAL (
    SELECT p2.article_id, p2.fact_id FROM publications p2
    JOIN articles a2 ON a2.id = p2.article_id
    WHERE p2.fact_id = l.fact_id AND p2.visibility = 'public' AND a2.published_at < a.published_at - interval '2 hours'
    ORDER BY a2.published_at LIMIT 1) first_earlier ON true
  JOIN publications p2 ON p2.article_id = first_earlier.article_id AND p2.fact_id = first_earlier.fact_id
  JOIN articles e ON e.id = p2.article_id
  JOIN sources es ON es.id = e.source_id
  ORDER BY l.article_id, e.published_at
  LIMIT ${limit}`;

console.error(`samples: ${samples.length}`);
const view = (title: string, source: string, tier: string, at: Date | null, summary: string | null, body: string | null, sourceText = false): ReportView => ({
  title, source, firstParty: tier === "T1", at, summary, ...(sourceText ? { sourceText: body ?? null } : {}),
});

let i = 0;
for (const s of samples) {
  i += 1;
  const query = view(s.title, s.source_name, s.tier, s.published_at, s.summary, s.body, true);
  const earlier = view(s.e_title, s.e_source, "T2", s.e_published_at, s.e_summary, s.e_body);
  const cand: CandidateView = {
    factId: 0, storyId: 0, factTitle: s.e_title, members: 2, storyRoot: true, score: 1,
    report: { ...earlier, sourceText: s.e_body }, selected: true, selectedReport: earlier,
  };
  try {
    const res = await chatJson({
      ...await modelRoute("group"), purpose: "group_article", workload: "auxiliary", subject: `replay:${s.article_id}`, promptVersion: "replay-restates",
      system: BATCH_SYSTEM, user: batchUser(query, [cand]), schema: batchSchemaFor(1), temperature: 0, maxTokens: 520,
    });
    const sel = res.data.selection;
    console.log(JSON.stringify({
      n: i, id: s.article_id, source: s.source_name, title: s.title.slice(0, 50),
      earlier: `${s.e_source}(${s.e_channel}) ${s.e_title.slice(0, 40)}`,
      addsValue: sel.addsValue, fullerSource: sel.fullerSource, restatesOthers: sel.restatesOthers, reason: sel.reason,
    }));
  } catch (error) {
    console.log(JSON.stringify({ n: i, id: s.article_id, error: String(error).slice(0, 160) }));
  }
}
await closeDb();
process.exit(0);
