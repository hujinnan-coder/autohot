// 一次性（2026-12-05，站长批「按建议执行」）：归组同义表述合并判据收紧后的判准重放。
// 样本对来自 12-04 两案（FSD 推送 story 分裂、赵长江官宣 fact 分裂）+ 反例对照，标题 LIKE 定位真实文章，
// 每对跑 group-pair 判定（PAIR_SYSTEM + pairUser），输出判定 JSONL，人工核对判准。无写库。
// 用法：node scripts/replay-pair-relations.ts
import { sql, closeDb } from "../packages/backend/src/db.ts";
import { installModules } from "../packages/backend/src/modules.ts";
import { SERVER_MODULES } from "@aihot/site/modules/server";
import { chatJson } from "../packages/backend/src/providers/llm.ts";
import { modelFor } from "../packages/backend/src/editorial/models.ts";
import { PAIR_SYSTEM, PairSchema, pairUser, type ReportView } from "../packages/backend/src/events/relate.ts";

installModules([...SERVER_MODULES]);

type Sample = { label: string; aId: string; bId: string; expect: string };
// 12-04 两案的真实文章 id（生产库定位）：
const samples: Sample[] = [
  // FSD 主事件推送稿（CarNewsChina，fact 7462）vs 李楠落地帖（fact 7694，另一 story）——归组分裂的该合并对
  { label: "FSD案(该合并): 推送稿 vs 李楠落地帖", aId: "wcwca8buk7c7o0z5j7thbmbqw", bId: "af51ziuait3sb6zemcv6agcwc", expect: "SAME_OCCURRENCE" },
  // 赵长江官宣原帖（fact 7186）vs 每经离任角度稿（另一 fact）——fact 分裂的该合并对
  { label: "赵长江案(该合并): 官宣原帖 vs 每经离任角度", aId: "k8wx06x2qmd88aqlcma501ldj", bId: "z65qm4uufcgstgaaeo5rhewx2", expect: "SAME_OCCURRENCE" },
  // 反例：赵长江官宣 vs 智界展台逛展（同作者的邻接事件，不该合并）
  { label: "反例(不该合并): 官宣 vs 智界展台逛展", aId: "k8wx06x2qmd88aqlcma501ldj", bId: "qyzt399azrokf2klfe4d5h2lm", expect: "SAME_STORY" },
];

const view = async (id: string): Promise<ReportView | null> => {
  const rows = await sql<{ title: string; source: string; tier: string; published_at: Date; summary: string | null; body: string | null }[]>`
    SELECT a.title AS title, s.name AS source, s.tier AS tier, a.published_at,
      (SELECT summary_zh FROM analyses an WHERE an.article_id=a.id ORDER BY an.id DESC LIMIT 1) AS summary,
      left(a.body_text, 6000) AS body
    FROM articles a JOIN sources s ON s.id=a.source_id WHERE a.id=${id}`;
  const r = rows[0];
  return r ? { title: r.title, source: r.source, firstParty: r.tier === "T1", at: r.published_at, summary: r.summary, sourceText: r.body } : null;
};

const byId = async (id: string): Promise<string | null> => (await sql`SELECT 1 FROM articles WHERE id=${id}`).length ? id : null;

let i = 0;
for (const s of samples) {
  i += 1;
  const aId = await byId(s.aId);
  const bId = await byId(s.bId);
  const va = aId ? await view(aId) : null;
  const vb = bId ? await view(bId) : null;
  if (!va || !vb) { console.log(JSON.stringify({ n: i, label: s.label, error: `material missing (a=${aId ?? "null"}, b=${bId ?? "null"})` })); continue; }
  try {
    const model = await modelFor("group");
    const res = await chatJson({
      model, purpose: "group_article", subject: `replay-pair:${i}`, promptVersion: "replay-pair-relations",
      system: PAIR_SYSTEM, user: pairUser(va, vb), schema: PairSchema, temperature: 0, maxTokens: 400,
    });
    console.log(JSON.stringify({ n: i, label: s.label, expect: s.expect, got: res.data.relation, conf: res.data.confidence, a: res.data.a?.slice(0, 34), b: res.data.b?.slice(0, 34), diff: res.data.difference?.slice(0, 70) }));
  } catch (error) {
    console.log(JSON.stringify({ n: i, label: s.label, error: String(error).slice(0, 140) }));
  }
}
await closeDb();
process.exit(0);
