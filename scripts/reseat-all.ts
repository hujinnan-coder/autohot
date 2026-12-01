// 一次性：占位三标准（站长 2026-11-29）落地后，把存量 fact 的席位按新规则重结算。
// 对"新代表 ≠ 当前普通席位持有者"的 fact，对其任一成员跑 publishArticleTx（内部 settleSeats
// 遍历全组重算 seat 并同步 selected_ledger/selected_state）。无模型调用。
// 用法：node --env-file=.env scripts/reseat-all.ts [--apply]   （缺省只打印变更清单）
import { sql, closeDb } from "../packages/backend/src/db.ts";
import { publishArticleTx } from "../packages/backend/src/publication/publish.ts";
import { pickRepresentative, REPRESENTATIVE_COLUMNS, type RepresentativeRow } from "../packages/backend/src/publication/representative.ts";
import { seatCandidates } from "../packages/backend/src/publication/rules.ts";
import { isIndependentSelectedSource } from "../packages/backend/src/publication/rules.ts";
import { ownFactEvidenceCondition } from "../packages/backend/src/publication/scope.ts";
import { installModules } from "../packages/backend/src/modules.ts";
import { SELECTION_POLICY_MODULE, SERVER_MODULES } from "@aihot/site/modules/server";

type Row = RepresentativeRow & {
  fact_id: number; article_id: string; source_id: string; channel: string;
  selected: boolean; visibility: string; seat: boolean; holds: boolean;
};

const apply = process.argv.includes("--apply");
installModules([...SERVER_MODULES, ...SELECTION_POLICY_MODULE]);

const members = await sql<Row[]>`
  SELECT p.fact_id, p.article_id, p.source_id, p.channel, p.selected, p.visibility, p.seat,
    p.body_mode, p.score, p.timeline_at, p.sort_at,
    (p.selected AND p.visibility = 'public' AND ${ownFactEvidenceCondition()}) AS holds,
    ${REPRESENTATIVE_COLUMNS}
  FROM publications p JOIN sources s ON s.id = p.source_id LEFT JOIN facts f ON f.id = p.fact_id
  WHERE p.fact_id IS NOT NULL`;

const byFact = new Map<number, Row[]>();
for (const m of members) byFact.set(m.fact_id, [...(byFact.get(m.fact_id) ?? []), m]);

const changed: number[] = [];
for (const [factId, rows] of byFact) {
  const candidates = rows.filter((r) => r.holds && !isIndependentSelectedSource(r.source_id));
  if (!candidates.length) continue;
  const rep = pickRepresentative(seatCandidates(candidates));
  const ordinary = rows.filter((r) => r.seat && r.holds && !isIndependentSelectedSource(r.source_id) && r.channel !== "weibo");
  const holder = ordinary[0];
  if (rep && (!holder || holder.article_id !== rep.article_id)) changed.push(factId);
}

console.log(`facts with a seat drift: ${changed.length} / ${byFact.size}`);
if (!apply) {
  for (const factId of changed.slice(0, 30)) {
    const rows = byFact.get(factId)!;
    const old = rows.find((r) => r.seat && r.holds && !isIndependentSelectedSource(r.source_id) && r.channel !== "weibo");
    const rep = pickRepresentative(seatCandidates(rows.filter((r) => r.holds && !isIndependentSelectedSource(r.source_id))));
    console.log(`  fact ${factId}: ${old?.article_id ?? "(none)"} -> ${rep.article_id} (${rep.source_id})`);
  }
  await closeDb();
  process.exit(0);
}

let done = 0;
for (const factId of changed) {
  const rows = byFact.get(factId)!;
  const trigger = pickRepresentative(seatCandidates(rows.filter((r) => r.holds && !isIndependentSelectedSource(r.source_id))));
  await sql.begin((tx) => publishArticleTx(tx, trigger.article_id));
  done += 1;
  if (done % 100 === 0) console.log(`  re-seated ${done}/${changed.length}`);
}
console.log(`done: ${done} facts re-seated`);
await closeDb();
process.exit(0);
