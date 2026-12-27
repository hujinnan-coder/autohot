// Weekly quality spot-check list: 30 selected reports and 10 high-scoring unselected ones from the last
// days, in a stable pseudo-random order within the ISO week so the same list can be reviewed together.
// Read-only; nothing is written. Run in a worker container:
//   docker compose run --rm --no-deps -T worker node scripts/quality-sample.ts [--days 7] [--selected 30] [--unselected 10]
import { parseArgs } from "node:util";
import { closeDb, sql } from "@aihot/backend/db";
import { PICK_FLOOR } from "@aihot/backend/reports/edition";

const { values } = parseArgs({ options: {
  days: { type: "string", default: "7" },
  selected: { type: "string", default: "30" },
  unselected: { type: "string", default: "10" },
} });
const days = Math.max(1, Math.min(90, Number(values.days) || 7));
const selectedLimit = Math.max(1, Math.min(200, Number(values.selected) || 30));
const unselectedLimit = Math.max(1, Math.min(200, Number(values.unselected) || 10));

interface Row {
  article_id: string;
  title: string;
  source: string;
  score: string | null;
  category: string | null;
  reason: string | null;
  url: string;
  published_at: Date | null;
}

const COLUMNS = sql`p.article_id, p.title, s.name AS source, p.score, p.category, p.reason, p.url, p.published_at`;
const lines = (rows: Row[]) => rows.map((r, i) =>
  `${i + 1}. [${r.title.replace(/\s+/g, " ").slice(0, 90)}](${r.url}) — ${r.source}｜${r.score ?? "无分"}${r.category ? `｜${r.category}` : ""}｜${r.published_at ? r.published_at.toISOString().slice(0, 16) : "无时间"}${r.reason ? `\n   - 理由：${r.reason.replace(/\s+/g, " ").slice(0, 200)}` : ""}`);

try {
  const selected = await sql<Row[]>`
    SELECT ${COLUMNS} FROM publications p JOIN sources s ON s.id = p.source_id
    WHERE p.visibility = 'public' AND p.selected AND p.eligible
      AND p.discovered_at > now() - make_interval(days => ${days})
    ORDER BY md5(p.article_id || to_char(now(), 'IYYY-IW'))
    LIMIT ${selectedLimit}`;
  const unselected = await sql<Row[]>`
    SELECT ${COLUMNS} FROM publications p JOIN sources s ON s.id = p.source_id
    WHERE p.visibility = 'public' AND NOT p.selected AND p.eligible AND p.score >= ${PICK_FLOOR}
      AND p.discovered_at > now() - make_interval(days => ${days})
    ORDER BY md5(p.article_id || to_char(now(), 'IYYY-IW'))
    LIMIT ${unselectedLimit}`;
  const stamp = new Date().toISOString().slice(0, 10);
  console.log(`# 精选质量抽检清单（近 ${days} 天，${stamp}）\n`);
  console.log(`记录方式：每条勾选 正确 / 边界 / 误选（漏选），把边界样例补进 industry/prompts/prefilter.md 与标注样本。\n`);
  console.log(`## 已精选（抽 ${selected.length} 条）\n`);
  console.log(lines(selected).join("\n") || "（无）");
  console.log(`\n## 未精选但分数不低于门槛 ${PICK_FLOOR}（抽 ${unselected.length} 条）\n`);
  console.log(lines(unselected).join("\n") || "（无）");
} finally {
  await closeDb();
}
