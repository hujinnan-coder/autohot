// 一次性：把存量 fact 的席位按现行公式重结算。
// 对「库里席位 ≠ 公式应有席位」的 fact，对其任一成员跑 publishArticleTx（内部 settleSeats 遍历全组重算 seat 并同步
// selected_ledger/selected_state）。无模型调用。判定与 settleSeats 读同一个函数（publication/seats.ts 的 seatsOf），
// 试算列出来的就是结算会改的；按规则本就没有席位的（晚于媒体的普通微博帖）不算漂移。
// 用法：node --env-file=.env scripts/reseat-all.ts [--apply]   （缺省只打印变更清单）
import { sql, closeDb } from "../packages/backend/src/db.ts";
import { publishArticleTx } from "../packages/backend/src/publication/publish.ts";
import { SEAT_COLUMNS, seatDrift, type SeatRow } from "../packages/backend/src/publication/seats.ts";
import { installModules } from "../packages/backend/src/modules.ts";
import { SELECTION_POLICY_MODULE, SERVER_MODULES } from "@aihot/site/modules/server";

type Row = SeatRow & { fact_id: number };

const apply = process.argv.includes("--apply");
installModules([...SERVER_MODULES, ...SELECTION_POLICY_MODULE]);

// Every publication with a fact, as the seat rule reads it (SEAT_COLUMNS; the press mark is computed per row).
const members = await sql<Row[]>`
  SELECT p.fact_id, ${SEAT_COLUMNS}
  FROM publications p JOIN sources s ON s.id = p.source_id JOIN facts f ON f.id = p.fact_id
  WHERE p.fact_id IS NOT NULL`;

const byFact = new Map<number, Row[]>();
for (const m of members) byFact.set(m.fact_id, [...(byFact.get(m.fact_id) ?? []), m]);

const changed: Array<{ factId: number; drift: Row[] }> = [];
for (const [factId, rows] of byFact) {
  const drift = seatDrift(rows);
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
