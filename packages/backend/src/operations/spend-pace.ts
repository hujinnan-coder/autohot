import { addDays, BEIJING_TIMEZONE, beijingDate, beijingMidnight } from "@aihot/contracts/time";
import { SPEND_PLAN, spendLimits } from "@aihot/site/models";
import { sql } from "../db.ts";
import { deepSeekOffPeak } from "../providers/deepseek-pricing.ts";
import { costCapMonthSpend, readCostHardCap } from "../providers/receipts.ts";

const DAY = 86_400_000;

// The operating target is separate from admission. A quiet day can fund a busy news day.
// Only count complete Beijing days for the three-day trigger. Reservations consume headroom.
export function assessPace(now: Date, cap: number, spend: {
  start: Date; end: Date; settledCNY: number; reservedCNY: number;
}, recent: number[], peak: boolean) {
  const used = Math.round((spend.settledCNY + spend.reservedCNY) * 1e6) / 1e6;
  const days = (+spend.end - +spend.start) / DAY;
  const elapsed = (+now - +spend.start) / DAY;
  const daily = Math.min(SPEND_PLAN.daily, cap / days);
  const target = Math.min(SPEND_PLAN.monthly, daily * days);
  const forecast = used * days / Math.max(1, elapsed);
  const limits = spendLimits(cap);
  const available = Math.max(0, limits.collection - used);
  const allowance = available / Math.max(1 / DAY, days - elapsed);
  const dailyCNY = Math.floor(100 * Math.min(daily, allowance)) / 100;
  const coreOnly = used >= limits.auxiliary;
  const emergency = used >= limits.collection;
  // A reserve is planned, not an overrun. Compare the remaining allowance with the
  // collection budget's own daily pace so a low cap doesn't suppress work from day one.
  const tight = coreOnly || allowance < Math.min(daily, limits.collection / days);
  const conserve = tight || forecast > target || (recent.length === 3 && recent.every(n => n > daily));
  return { conserve, tight, peak, coreOnly, emergency, dailyCNY, forecast, target };
}

async function readPace(now: Date) {
  const cap = await readCostHardCap();
  if (!cap) return { conserve: false, tight: false, peak: false, coreOnly: false, emergency: false,
    dailyCNY: null, forecast: null, target: null };
  const day = beijingDate(now);
  const [month, recent, [period]] = await Promise.all([
    costCapMonthSpend(sql, now),
    sql<{ amount: number }[]>`
      SELECT sum(coalesce(settled_cny, reserved_cny))::float8 AS amount
      FROM receipt_attempts WHERE origin = 'live' AND reserved_cny IS NOT NULL
        AND started_at >= ${beijingMidnight(addDays(day, -3))} AND started_at < ${beijingMidnight(day)}
      GROUP BY (started_at AT TIME ZONE ${BEIJING_TIMEZONE})::date`,
    sql<{ peak: boolean }[]>`SELECT NOT ${deepSeekOffPeak(sql`${now}::timestamptz`)}
      AND ${deepSeekOffPeak(sql`${beijingMidnight(day)}::timestamptz`)} AS peak`,
  ]);
  return assessPace(now, cap.monthlyCNY, month, recent.map(d => d.amount), period!.peak);
}

// An incoming batch of stories shares one monthly scan per minute. Admission and settlement
// never use this sample. A new minute also covers every price boundary and the month rollover.
let sample: { minute: number; result: ReturnType<typeof readPace> } | undefined;
export function spendPace(now = new Date()) {
  if (process.env.NODE_ENV !== "production") return readPace(now);
  const minute = Math.floor(+now / 60_000);
  if (sample?.minute !== minute) {
    const result = readPace(now);
    sample = { minute, result };
    result.catch(() => { if (sample?.result === result) sample = undefined; });
  }
  return sample.result;
}
