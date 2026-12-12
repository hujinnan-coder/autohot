// Traffic among the owner's alerts (operations/alerts.ts): readers stopped coming, or came in numbers the site has
// not seen. Each is read against the days before it at the same hour, so a quiet night or a slow news day is not
// an incident; and nothing is said until a week has been counted.
import type { Finding } from "@aihot/backend/notify/feishu";
import { addDays, beijingDate, beijingTime } from "@aihot/contracts/time";
import { sql } from "@aihot/backend/db";
import { rollupDay } from "./collect.ts";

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
  // Today is counted first: this runs between the day's quarter-hour counts, and an hour that is over must be
  // in them before it is held against a whole hour of the week before.
  try { await rollupDay(today); } catch { return null; }
  const hour = Number(beijingTime(now).slice(0, 2));
  const [first] = await sql<{ first: string | null }[]>`SELECT to_char(min(day), 'YYYY-MM-DD') AS first FROM analytics_daily WHERE dim = 'total' AND pv > 0`;
  if (!first?.first || addDays(first.first, 7) > today) return null;
  const days = Array.from({ length: 7 }, (_, i) => addDays(today, -(i + 1)));
  const rows = await sql<{ day: string; pv: number }[]>`
    SELECT to_char(day, 'YYYY-MM-DD') AS day, sum(pv)::int AS pv FROM analytics_daily
    WHERE dim = 'hour' AND day = ANY(${[...days, today]}) AND key::int < ${hour} GROUP BY day`;
  // A day with nothing by this hour is a day the site was not counted, not a quiet one.
  const counted = rows.filter((row) => row.pv > 0 && row.day !== today);
  if (counted.length < 6) return null;
  const mine = rows.find((row) => row.day === today)?.pv ?? 0;
  return { today: mine, usual: median(counted.map((row) => row.pv)), hour, days: counted.length };
}

/** Readers affected now. */
export async function trafficAlerts(nowMs: number): Promise<Finding[]> {
  const against = await todayAgainstLastWeek(nowMs);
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
  const against = await todayAgainstLastWeek(nowMs);
  if (!against || against.usual < 20 || against.today < against.usual * 5 || against.today - against.usual < 200) return [];
  return [{
    key: "traffic.spike", level: "later",
    title: "今天的读者是平时的五倍以上",
    impact: `今天到现在 ${against.today} 次页面浏览，平时到这个时段约 ${against.usual} 次`,
    action: "到后台「流量」看是哪一页、从哪里来的：是一条内容被大号转发，还是某个程序在逐页读取",
    detail: `北京 ${against.hour} 点：今天 ${against.today}，前 7 天同一时段的中位数 ${against.usual}`,
  }];
}
