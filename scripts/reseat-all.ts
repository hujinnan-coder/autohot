// 一次性：占位三标准（站长 2026-11-29）落地后，把存量 fact 的席位按新规则重结算。
// 对"新代表 ≠ 当前普通席位持有者"的 fact，对其任一成员跑 publishArticleTx（内部 settleSeats
// 遍历全组重算 seat 并同步 selected_ledger/selected_state）。无模型调用。
// 用法：node --env-file=.env scripts/reseat-all.ts [--apply]   （缺省只打印变更清单）
import { sql, closeDb } from "../packages/backend/src/db.ts";
import { publishArticleTx } from "../packages/backend/src/publication/publish.ts";
import { pickRepresentative, REPRESENTATIVE_COLUMNS, type RepresentativeRow } from "../packages/backend/src/publication/representative.ts";
import { seatCandidates, latestWeiboBySource, isIndependentSelectedSource } from "../packages/backend/src/publication/rules.ts";
import { ownFactEvidenceCondition } from "../packages/backend/src/publication/scope.ts";
import { installModules } from "../packages/backend/src/modules.ts";
import { SELECTION_POLICY_MODULE, SERVER_MODULES } from "@aihot/site/modules/server";

type Row = RepresentativeRow & {
  fact_id: number; article_id: string; source_id: string; channel: string;
  selected: boolean; visibility: string; seat: boolean; holds: boolean; story_press: boolean;
};

const apply = process.argv.includes("--apply");
installModules([...SERVER_MODULES, ...SELECTION_POLICY_MODULE]);

const members = await sql<Row[]>`
  SELECT p.fact_id, p.article_id, p.source_id, p.channel, p.selected, p.visibility, p.seat,
    p.body_mode, p.score, p.timeline_at, p.sort_at,
    (p.selected AND p.visibility = 'public' AND ${ownFactEvidenceCondition()}) AS holds,
    ${REPRESENTATIVE_COLUMNS},
    EXISTS (SELECT 1 FROM publications p2 LEFT JOIN facts f2 ON f2.id = p2.fact_id
      WHERE p2.visibility = 'public' AND p2.eligible AND p2.channel <> 'weibo' AND p2.timeline_at < p.timeline_at
        AND (p2.fact_id = p.fact_id OR (f.story_id IS NOT NULL AND f2.story_id = f.story_id))) AS story_press
  FROM publications p JOIN sources s ON s.id = p.source_id LEFT JOIN facts f ON f.id = p.fact_id
  WHERE p.fact_id IS NOT NULL`;

const byFact = new Map<number, Row[]>();
for (const m of members) byFact.set(m.fact_id, [...(byFact.get(m.fact_id) ?? []), m]);

const candidateRows = (rows: Row[]) => rows.filter((r) => r.holds && !isIndependentSelectedSource(r.source_id));

const changed: number[] = [];
for (const [factId, rows] of byFact) {
  const candidates = candidateRows(rows);
  if (!candidates.length) continue;
  const eligible = seatCandidates(candidates.map((r) => ({ ...r, storyPress: r.story_press })));
  const rep = eligible.length ? pickRepresentative(eligible) : null;
  const weiboSeats = rows.some((r) => r.seat && r.holds && r.channel === "weibo" && !isIndependentSelectedSource(r.source_id) && !eligible.includes(r));
  // Scoops folded by the coarse story-wide rule come back: the account's latest post with no press
  // before it holds its seat again, so a restore case is a drift just like a removal.
  const latest = latestWeiboBySource(candidates.filter((r) => r.channel === "weibo"));
  const sameFactPress = candidates.some((r) => r.channel !== "weibo");
  const weiboRestore = candidates.some((r) => r.channel === "weibo" && !r.seat && latest.get(r.source_id) === r && !sameFactPress && !r.story_press);
  const holder = rows.find((r) => r.seat && r.holds && r.channel !== "weibo" && !isIndependentSelectedSource(r.source_id));
  if (weiboSeats || weiboRestore || (rep && (!holder || holder.article_id !== rep.article_id))) changed.push(factId);
}

console.log(`facts with a seat drift: ${changed.length} / ${byFact.size}`);
if (!apply) {
  for (const factId of changed.slice(0, 30)) {
    const rows = byFact.get(factId)!;
    const old = rows.find((r) => r.seat && r.holds && !isIndependentSelectedSource(r.source_id));
    const eligible = seatCandidates(candidateRows(rows).map((r) => ({ ...r, storyPress: r.story_press })));
    const rep = eligible.length ? pickRepresentative(eligible) : null;
    console.log(`  fact ${factId}: ${old?.article_id ?? "(none)"} -> ${rep?.article_id ?? "(no seat)"} (${rep?.source_id ?? "story press folds Weibo"})`);
  }
  await closeDb();
  process.exit(0);
}

let done = 0;
for (const factId of changed) {
  const rows = byFact.get(factId)!;
  const trigger = rows.find((r) => r.holds) ?? rows[0]!;
  await sql.begin((tx) => publishArticleTx(tx, trigger.article_id));
  done += 1;
  if (done % 100 === 0) console.log(`  re-seated ${done}/${changed.length}`);
}
console.log(`done: ${done} facts re-seated`);
await closeDb();
process.exit(0);
