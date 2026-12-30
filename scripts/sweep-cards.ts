// The card sweep by hand (events/cardSweep.ts; hourly as cards.sweep): what it read, and for each card that
// gives way the reports that would leave 精选. Nothing is written unless --apply is given, so the first run
// over cards from before the rule is a look first. In a one-off worker container:
//   docker compose run --rm --no-deps -T worker node scripts/sweep-cards.ts [--line story:123|product:et9] [--apply]
import { parseArgs } from "node:util";
import { sweepCards } from "@aihot/backend/events/cardSweep";
import { closeDb } from "@aihot/backend/db";
import { installModules } from "@aihot/backend/modules";
import { SELECTION_POLICY_MODULE, SERVER_MODULES } from "@aihot/site/modules/server";
import { beijingStamp } from "@aihot/contracts/time";

// The party list (高管/官方号) that decides which card gives way comes from the site's modules, as in the worker.
installModules([...SERVER_MODULES, ...SELECTION_POLICY_MODULE]);

const { values } = parseArgs({ options: { apply: { type: "boolean", default: false }, line: { type: "string" } } });
try {
  const { lines, pairs, folded, expired, results, blockedReceipts } = await sweepCards({ apply: values.apply, line: values.line });
  if (blockedReceipts.length) console.warn(`回执结果未知，跳过 ${blockedReceipts.length} 对，回执编号 ${blockedReceipts.join("、")}`);
  for (const r of results) {
    console.log(`${r.action === "expire" ? "过期" : r.action === "fold" ? "归入" : "留"}  ${r.line}  ${r.slot}${r.note ? `  （${r.note}）` : ""}`);
    // The earlier fact's card first, then the one that came after: the order the reader met them in.
    const [later, earlier] = [r.newer, r.older];
    console.log(`  ${beijingStamp(r.began[1])} 先出现：${earlier}`);
    console.log(`  ${beijingStamp(r.began[0])} 后来：${later}`);
    if (r.action !== "kept") {
      const goes = r.away === "newer" ? "后来的那张" : "先出现的那张";
      const why = r.action === "expire" ? "上一阶段已过去" : "并进留下的那张";
      console.log(`  留 ${goes === "后来的那张" ? "先出现" : "后来"}的那张；撤 ${goes}（${why}），共 ${r.retired.length} 篇${values.apply ? "，已撤出" : "，未动"}${r.retired.length ? `：${r.retired.join(" ")}` : ""}`);
    }
  }
  console.log(`事件线 ${lines} 条，比对 ${pairs} 对，归入 ${folded} 张、过期 ${expired} 张${values.apply ? "，已执行" : "（未写库）"}`);
} finally {
  await closeDb();
  process.exit(0);
}
