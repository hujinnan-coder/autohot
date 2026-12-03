// 一次性：把存量 fact 的席位按 settleSeats 的现行公式（publication/publish.ts）重结算。
// 对「库里席位 ≠ 公式应有席位」的 fact，对其任一成员跑 publishArticleTx（内部 settleSeats 遍历全组重算 seat 并同步
// selected_ledger/selected_state）。无模型调用。下面的判定是 settleSeats 席位公式的镜像，改那处要同步改这里。
// 用法：node --env-file=.env scripts/reseat-all.ts [--apply]   （缺省只打印变更清单）
import { sql, closeDb } from "../packages/backend/src/db.ts";
import { publishArticleTx } from "../packages/backend/src/publication/publish.ts";
import { holdSeatRepresentative, REPRESENTATIVE_COLUMNS, type RepresentativeRow } from "../packages/backend/src/publication/representative.ts";
import { latestWeiboBySource, isIndependentSelectedSource } from "../packages/backend/src/publication/rules.ts";
import { ownFactEvidenceCondition } from "../packages/backend/src/publication/scope.ts";
import { installModules } from "../packages/backend/src/modules.ts";
import { SELECTION_POLICY_MODULE, SERVER_MODULES } from "@aihot/site/modules/server";

type Row = RepresentativeRow & {
  fact_id: number; article_id: string; source_id: string; channel: string;
  selected: boolean; visibility: string; seat: boolean; holds: boolean; story_press: boolean;
};

const apply = process.argv.includes("--apply");
installModules([...SERVER_MODULES, ...SELECTION_POLICY_MODULE]);

// story_press 只有微博行会读（见下面的席位公式），其余行不算这个逐行子查询。
const members = await sql<Row[]>`
  SELECT p.fact_id, p.article_id, p.source_id, p.channel, p.selected, p.visibility, p.seat,
    p.body_mode, p.score, p.timeline_at, p.sort_at,
    (p.selected AND p.visibility = 'public' AND ${ownFactEvidenceCondition()}) AS holds,
    ${REPRESENTATIVE_COLUMNS},
    CASE WHEN p.channel = 'weibo' THEN EXISTS (SELECT 1 FROM publications p2 LEFT JOIN facts f2 ON f2.id = p2.fact_id
      WHERE p2.visibility = 'public' AND p2.eligible AND p2.channel <> 'weibo' AND p2.timeline_at < p.timeline_at
        AND (p2.fact_id = p.fact_id OR (f.story_id IS NOT NULL AND f2.story_id = f.story_id))) ELSE false END AS story_press
  FROM publications p JOIN sources s ON s.id = p.source_id LEFT JOIN facts f ON f.id = p.fact_id
  WHERE p.fact_id IS NOT NULL`;

const byFact = new Map<number, Row[]>();
for (const m of members) byFact.set(m.fact_id, [...(byFact.get(m.fact_id) ?? []), m]);

/** The reports whose seat differs from what settleSeats gives them now. */
function driftOf(rows: Row[]): Row[] {
  const holds = rows.filter((r) => r.holds);
  const rep = holdSeatRepresentative(holds.map((r) => ({ ...r, score: r.score === null ? null : Number(r.score), storyPress: r.story_press })));
  const weibo = latestWeiboBySource(holds.filter((r) => r.channel === "weibo"));
  const sameFactPress = holds.some((r) => r.channel !== "weibo");
  const seat = (r: Row) => !r.holds || r.article_id === rep?.article_id
    || (r.channel === "weibo" ? weibo.get(r.source_id) === r && !sameFactPress && !r.story_press && !isIndependentSelectedSource(r.source_id) : false);
  return rows.filter((r) => seat(r) !== r.seat);
}

const changed: Array<{ factId: number; drift: Row[] }> = [];
for (const [factId, rows] of byFact) {
  const drift = driftOf(rows);
  if (drift.length) changed.push({ factId, drift });
}

console.log(`facts with a seat drift: ${changed.length} / ${byFact.size}`);
if (!apply) {
  for (const { factId, drift } of changed.slice(0, 30)) {
    for (const r of drift) console.log(`  fact ${factId}: ${r.article_id} (${r.source_id}) seat ${r.seat} -> ${!r.seat}`);
  }
  await closeDb();
  process.exit(0);
}

let done = 0;
for (const { factId } of changed) {
  const rows = byFact.get(factId)!;
  const trigger = rows.find((r) => r.holds) ?? rows[0]!;
  await sql.begin((tx) => publishArticleTx(tx, trigger.article_id));
  done += 1;
  if (done % 100 === 0) console.log(`  re-seated ${done}/${changed.length}`);
}
console.log(`done: ${done} facts re-seated`);
await closeDb();
process.exit(0);
