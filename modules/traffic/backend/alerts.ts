// Traffic among the owner's alerts (operations/alerts.ts): readers stopped coming, or came in numbers the site has
// not seen. Each is read against the days before it at the same hour, so a quiet night or a slow news day is not
// an incident; and nothing is said until a week has been counted.
import type { Finding } from "@aihot/backend/notify/feishu";
import { addDays, beijingDate, beijingTime } from "@aihot/contracts/time";
import { sql } from "@aihot/backend/db";
import { flushTraffic, KIND } from "./collect.ts";

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : Math.round((sorted[middle - 1]! + sorted[middle]!) / 2);
};

/** Today's page views so far against the last seven days at the same hour. Only the hours that are over are
 *  compared, on both sides: an hour half gone must not be held against a whole one. */
export async function todayAgainstLastWeek(nowMs: number): Promise<{ today: number; usual: number; hour: number; days: number } | null> {
  const now = new Date(nowMs);
  const today = beijingDate(now);
  await flushTraffic();
  const hour = Number(beijingTime(now).slice(0, 2));
  if (hour === 0) return null;
  const start = addDays(today, -7);
  const hours = Array.from({ length: hour }, (_, i) => String(i));
  // One snapshot across retention and rollups. Like rollupDay, keep the stored hours for a sealed day
  // or one with no reports left. Otherwise count just the page views, even between scheduled rollups.
  const [counts] = await sql<{ today: number; previous: number[] }[]>`
    SELECT CASE
      WHEN EXISTS (SELECT 1 FROM analytics_daily WHERE day = ${today} AND dim = 'sealed')
        OR NOT EXISTS (SELECT 1 FROM analytics_events WHERE day = ${today})
      THEN (SELECT coalesce(sum(pv), 0)::int FROM analytics_daily
            WHERE day = ${today} AND dim = 'hour' AND key = ANY(${hours}))
      ELSE (SELECT count(*)::int FROM analytics_events
            WHERE day = ${today} AND kind = ${KIND.pageview} AND hour < ${hour})
    END AS today, ARRAY(
      SELECT sum(pv)::int FROM analytics_daily
      WHERE day >= ${start} AND day < ${today} AND dim = 'hour' AND key = ANY(${hours})
      GROUP BY day HAVING sum(pv) > 0
    ) AS previous
    WHERE EXISTS (SELECT 1 FROM analytics_daily WHERE dim = 'total' AND pv > 0 AND day <= ${start})`;
  // A day with nothing by this hour is a day the site was not counted, not a quiet one.
  if (!counts || counts.previous.length < 6) return null;
  return { today: counts.today, usual: median(counts.previous), hour, days: counts.previous.length };
}

// The alert pass runs module alerts and follow-ups back to back with the exact same timestamp. Share one
// comparison between those two calls only; never across timestamps or in the
// exported todayAgainstLastWeek itself, which callers expect to recount.
let lastRound: { nowMs: number; value: ReturnType<typeof todayAgainstLastWeek> } | null = null;
function roundComparison(nowMs: number) {
  if (!lastRound || lastRound.nowMs !== nowMs) lastRound = { nowMs, value: todayAgainstLastWeek(nowMs) };
  return lastRound.value;
}

/** Readers affected now. */
export async function trafficAlerts(nowMs: number): Promise<Finding[]> {
  const against = await roundComparison(nowMs);
  if (!against || against.hour < 9 || against.usual < 40) return [];
  if (against.today > against.usual * 0.2 || against.usual - against.today < 30) return [];
  return [{
    key: "traffic.drop", level: "now",
    title: "来看网站的读者比平时少了八成以上",
    impact: `今天到现在 ${against.today} 次页面浏览，平时到这个时段约 ${against.usual} 次`,
    heals: "读者回来后自动恢复",
    action: "先在手机上打开首页看一眼：打不开、空白或一直加载，就是页面本身出了问题；页面正常的话，多是入口（搜索、推送、平台）今天没有带人来",
    detail: `北京 ${against.hour} 点：今天 ${against.today}，前 7 天同一时段的中位数 ${against.usual}（${against.days} 天有数）`,
  }];
}

/** A follow-up: many more readers than usual, most often a link from somewhere big, or a program reading the site. */
export async function trafficFollowUps(nowMs: number): Promise<Finding[]> {
  const against = await roundComparison(nowMs);
  if (!against || against.usual < 20 || against.today < against.usual * 5 || against.today - against.usual < 200) return [];
  return [{
    key: "traffic.spike", level: "later",
    title: "今天的读者是平时的五倍以上",
    impact: `今天到现在 ${against.today} 次页面浏览，平时到这个时段约 ${against.usual} 次`,
    action: "到后台「流量」看是哪一页、从哪里来的：是一条内容被大号转发，还是某个程序在逐页读取",
    detail: `北京 ${against.hour} 点：今天 ${against.today}，前 7 天同一时段的中位数 ${against.usual}`,
  }];
}
