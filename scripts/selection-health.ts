// 精选健康日检（站长 2026-12-03），只读：打印 packages/backend/src/operations/selection-health.ts 的六段，
// 供每日 09:10 的「每日精选观察」automation 记录。卡数四个指标与首页同一次读取、同一个配额。
// 用法：node --env-file=.env scripts/selection-health.ts [--json] [--now=2026-12-03T09:10:00+08:00]
// （--now 以给定时刻重算某一刻的日检，缺省取当前时间）
// 生产（脚本随镜像发布）：docker exec aihot-worker-1 node scripts/selection-health.ts
import { beijingStamp } from "@aihot/contracts/time";
import { closeDb } from "../packages/backend/src/db.ts";
import { installModules } from "../packages/backend/src/modules.ts";
import { selectionHealth } from "../packages/backend/src/operations/selection-health.ts";
import { SERVER_MODULES, SELECTION_POLICY_MODULE } from "@aihot/site/modules/server";

// 与 api 进程同一组模块：代表稿规则读的当事人微博清单来自这里。
installModules([...SERVER_MODULES, ...SELECTION_POLICY_MODULE]);

const nowArg = process.argv.find((arg) => arg.startsWith("--now="))?.slice("--now=".length);
const now = nowArg ? new Date(nowArg) : new Date();
if (Number.isNaN(+now)) throw new Error(`--now needs an ISO instant, got: ${nowArg}`);
const health = await selectionHealth(now);

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(health));
} else {
  console.log(`精选健康日检 ${beijingStamp(health.now)}（北京时间）｜昨日 ${health.yesterday}｜今日 ${health.today}｜每日卡数配额 ${health.cap ?? "未设"}`);
  const d = health.groupingDelay;
  const worst = d.worstSeconds === null ? "—" : duration(d.worstSeconds);
  console.log(`\n== ① 归组延迟（昨日判定的 same-fact / same-url / same-card，发布→判定，共 ${d.judged} 条）==`);
  console.log(`  不足 30 分钟 ${d.within30m} ｜ 30 分钟–2 小时 ${d.m30to2h} ｜ 2–6 小时 ${d.h2to6h} ｜ 6 小时及以上 ${d.over6h}`
    + (d.judged ? `（${(100 * d.over6h / d.judged).toFixed(1)}%）` : "") + ` ｜ 最长 ${worst}`);
  console.log(`\n== ② 无持卡行的精选事实（应恒 0，非 0 跑 scripts/reseat-all.ts --apply）== ${health.factsWithoutHolder}`);
  const j = health.sourceJudgements;
  console.log(`\n== ③ restatesOthers / fullerSource 新判定（近 24 小时，滚动）== restates ${j.restates} ｜ fuller ${j.fuller} ｜ 共 ${j.joined}`);
  console.log(`\n== ④ 每日卡数（北京时间日界，与首页同一次读取）==`);
  console.log("  日期         精选报道数  裁剪前卡数  实际展示卡数  配额裁掉的卡数");
  for (const c of health.dailyCards) {
    console.log(`  ${c.day.padEnd(12)} ${String(c.reports).padStart(8)} ${String(c.beforeCap).padStart(10)} ${String(c.shown).padStart(12)} ${String(c.cut).padStart(14)}`);
  }
  console.log("  （精选报道数：首页读取的精选报道里，报道自身时间落在该日的条数；卡按持卡稿的时间归日；裁剪前 = 展示 + 裁掉）");
  const r = health.restatingHolders;
  console.log(`\n== ⑤ 持卡稿被判「转述」的卡（近 30 天）== cards ${r.cards} ｜ restating_holders ${r.restatingHolders} ｜ restating_over_earlier_selected ${r.overEarlierSelected}`);
  const p = health.partyScores;
  console.log(`\n== ⑥ 当事人帖昨日入站评分分布 == passed ${p.passed} ｜ near_miss ${p.nearMiss} ｜ below_30 ${p.below30} ｜ scored ${p.scored}（入站 ${p.discovered}）`);
  for (const m of p.nearMissList) console.log(`  ${m.score}  ${m.source}  ${m.title}`);
  const late = health.lateReviews;
  console.log(`\n== ⑦ 昨日进精选的「迟到稿」（其事件此前精选已停更 ≥3 天，复盘与翻旧账候选，人工复核卡面）== ${late.count} 条`);
  for (const m of late.list) console.log(`  +${m.gapDays}天  ${m.source}  ${m.title}`);
}

await closeDb();

function duration(seconds: number): string {
  const total = Math.floor(seconds);
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return (days ? `${days}天` : "") + `${hours}小时${String(minutes).padStart(2, "0")}分`;
}
