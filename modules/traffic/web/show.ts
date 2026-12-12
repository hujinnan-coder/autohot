// How the back office shows a count, a span of time and a day.
import { beijingTime } from "@aihot/contracts/time";

/** A count as shown: whole numbers to four digits, then 万. */
export function count(n: number): string {
  return n < 10_000 ? n.toLocaleString("zh-CN") : `${(n / 10_000).toFixed(n < 100_000 ? 1 : 0)} 万`;
}

/** A span of time in words: seconds to a tenth under ten, whole seconds under two minutes, minutes, hours. */
export function clock(ms: number): string {
  if (!Number.isFinite(ms) || ms < 500) return "—";
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)} 秒`;
  if (ms < 120_000) return `${Math.round(ms / 1000)} 秒`;
  if (ms < 600_000) return `${(ms / 60_000).toFixed(1)} 分钟`;
  if (ms < 3600_000) return `${Math.round(ms / 60_000)} 分钟`;
  return `${Math.floor(ms / 3600_000)} 小时${ms % 3600_000 >= 30_000 ? ` ${Math.round((ms % 3600_000) / 60_000)} 分` : ""}`;
}

const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];

/** A Beijing date (YYYY-MM-DD) as "12-10 周四": read as its own calendar day, in no clock's zone. */
export function dayLabel(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  if (!year || !month || !date) return day;
  return `${day.slice(5)} 周${WEEKDAYS[new Date(Date.UTC(year, month - 1, date)).getUTCDay()]}`;
}

/** The clock of an instant in Beijing, to the minute. */
export function minute(iso: string): string {
  return beijingTime(iso).slice(0, 5);
}
