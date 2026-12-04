// 一次性（2026-12-04 深夜）：恢复被 selection_adds_value=false 冤枉剥夺的 fact 首发精选。
// 背景：归组延迟最长 10 天，新稿判「无增量」的回写把 fact 首发的 addsValue 一并翻 false，
// 首发稿（评分过线、事件最早）失去精选，后到的微博/媒体稿反而持席（李楠 FSD、萝卜报告案）。
// 恢复口径：评分过线（≥40 全站最低线）、是本 fact 最早的公开报道、当前 selected=false、
// 没有人工撤下、评分 selected=true——四条全中才翻回 addsValue=true 并重发布。
// 用法：node scripts/restore-first-reports.ts [--apply]
import { sql, closeDb } from "../packages/backend/src/db.ts";
import { republishTx } from "../packages/backend/src/publication/publish.ts";
import { installModules } from "../packages/backend/src/modules.ts";
import { SERVER_MODULES } from "@aihot/site/modules/server";

const apply = process.argv.includes("--apply");
installModules([...SERVER_MODULES]);

const rows = await sql<{ id: string; score: number; title: string }[]>`
  SELECT p.article_id AS id, p.score, p.title
  FROM publications p JOIN articles a ON a.id = p.article_id
  WHERE p.visibility = 'public' AND p.eligible AND p.score >= 40 AND a.selection_adds_value = false
    AND p.selected = false AND p.fact_id IS NOT NULL
    AND p.timeline_at = (SELECT min(p3.timeline_at) FROM publications p3 WHERE p3.fact_id = p.fact_id)
    AND (SELECT an.selected FROM analyses an WHERE an.article_id = a.id ORDER BY an.input_revision DESC, an.id DESC LIMIT 1) IS TRUE
    AND NOT EXISTS (SELECT 1 FROM editorial_overrides ov WHERE ov.article_id = a.id AND ov.visibility = 'withdrawn')
    AND NOT EXISTS (SELECT 1 FROM audit_log al WHERE al.subject = 'content:' || a.id AND al.action = 'content.visibility')
  ORDER BY p.score DESC`;

console.log(`candidates: ${rows.length}`);
let fixed = 0;
for (const r of rows) {
  if (apply) {
    await sql`UPDATE articles SET selection_adds_value = true, updated_at = now() WHERE id = ${r.id}`;
    await sql.begin((tx) => republishTx(tx, r.id));
  }
  fixed += 1;
  console.log(`  ${r.id} score=${r.score} ${r.title.slice(0, 44)}`);
}
console.log(`${apply ? "restored" : "would restore"}: ${fixed}`);
await closeDb();
process.exit(0);
