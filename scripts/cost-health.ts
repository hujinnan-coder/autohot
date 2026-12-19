// node scripts/cost-health.ts [monthly target in CNY]
// Compare rolling windows and reconstruct the current month's recorded reservations. No provider calls.
import { closeDb, one, sql, type Tx } from "@aihot/backend/db";
import { costCapMonthSpend, HARD_CAP_REFUSED_KEY, readCostHardCap } from "@aihot/backend/providers/receipts";
import { BEIJING_TIMEZONE, beijingDate } from "@aihot/contracts/time";
import { spendLimits } from "@aihot/site/models";

const DAY = 86_400_000;
const cny = (value: number) => Number(value.toFixed(6));
const target = Number(process.argv[2] ?? 1500);
if (!Number.isFinite(target) || target <= 0) throw new Error("月费目标须为正数");

async function windowStats(tx: Tx, end: Date) {
  const start = new Date(+end - DAY);
  const charges = one(await tx<{ settled_cny: number | null; held_cny: number; unpriced: number; failed_or_unknown: number }[]>`
    SELECT sum(settled_cny) AS settled_cny,
      coalesce(sum(reserved_cny) FILTER (WHERE settled_cny IS NULL), 0) AS held_cny,
      count(*) FILTER (WHERE reserved_cny IS NULL AND settled_cny IS NULL) AS unpriced,
      count(*) FILTER (WHERE status IN ('failed','unknown')) AS failed_or_unknown
    FROM receipt_attempts WHERE origin = 'live' AND started_at >= ${start} AND started_at < ${end}`);
  const services = await tx`
    SELECT service, count(*) AS attempts, round(sum(settled_cny), 4) AS settled_cny
    FROM receipt_attempts WHERE origin = 'live' AND started_at >= ${start} AND started_at < ${end}
    GROUP BY service ORDER BY 3 DESC NULLS LAST`;
  const events = await tx`
    SELECT r.purpose, count(*) AS completed, round(avg(a.settled_cny), 6) AS avg_cny,
      round(avg((a.usage->>'prompt_tokens')::int)) AS avg_input,
      round(avg((a.usage->>'prompt_cache_miss_tokens')::int)) AS avg_cache_miss,
      percentile_disc(0.95) WITHIN GROUP (ORDER BY a.latency_ms) AS p95_ms
    FROM receipt_attempts a JOIN receipts r ON r.id = a.receipt_id
    WHERE a.origin = 'live' AND a.started_at >= ${start} AND a.started_at < ${end}
      AND a.status = 'received' AND r.purpose IN ('story_digest','group_article')
    GROUP BY r.purpose ORDER BY r.purpose`;
  const coverage = await tx`
    SELECT s.kind, count(*) AS runs, count(*) FILTER (WHERE f.status = 'ok') AS ok,
      count(DISTINCT f.source_id) FILTER (WHERE f.status = 'ok') AS sources_ok,
      count(*) FILTER (WHERE f.status = 'failed') AS failed, sum(f.new_count) AS new_items
    FROM fetch_runs f JOIN sources s ON s.id = f.source_id
    WHERE f.started_at >= ${start} AND f.started_at < ${end} GROUP BY s.kind ORDER BY s.kind`;
  // Use the same cutoff for both cohorts, so yesterday's groupings have no extra day to complete.
  const processing = one(await tx`
    SELECT count(*) AS discovered, count(*) FILTER (WHERE grouped_at < ${end}) AS grouped,
      round((percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM grouped_at - discovered_at))
        FILTER (WHERE grouped_at < ${end}))::numeric) AS p95_group_seconds
    FROM articles WHERE discovered_at >= ${start} AND discovered_at < ${end} AND NOT backfill`);
  return { start, end, charges, services, events, coverage, processing };
}

// Amounts here are booked receipts only. Unpriced attempts (including pre-cap calls)
// must not be interpreted as zero-cost activity or counted a second time on top of openingCNY.
async function history(tx: Tx, now: Date, days: number) {
  const start = new Date(+now - days * DAY);
  const rows = await tx`
    SELECT (started_at AT TIME ZONE ${BEIJING_TIMEZONE})::date::text AS day, service,
           count(*) AS attempts, count(*) FILTER (WHERE reserved_cny IS NULL) AS outside_ledger,
           count(*) FILTER (WHERE attempt > 1) AS retries,
           count(*) FILTER (WHERE status IN ('failed','unknown')) AS failed_or_unknown,
           sum(settled_cny) AS settled_cny,
           coalesce(sum(reserved_cny) FILTER (WHERE settled_cny IS NULL), 0) AS held_cny
    FROM receipt_attempts
    WHERE origin = 'live' AND started_at >= ${start} AND started_at < ${now}
    GROUP BY 1, 2 ORDER BY 1, 2`;
  return { start, end: now, rows };
}

async function replay(tx: Tx, month: Awaited<ReturnType<typeof costCapMonthSpend>>, now: Date) {
  const limits = spendLimits(target);
  // No timestamps for opening spend or retrospective credits. A crossing time
  // inferred by moving either to midnight would be misleading.
  const [coverage] = await tx`
    SELECT count(*) FILTER (WHERE reserved_cny IS NULL) AS missing,
           count(*) FILTER (WHERE settled_cny IS NOT NULL AND (finished_at IS NULL OR finished_at < started_at)) AS undated
    FROM receipt_attempts WHERE origin = 'live' AND started_at >= ${month.start} AND started_at < ${now}`;
  if (month.openingCNY || month.creditCNY || coverage!.missing || coverage!.undated) {
    return { limits, coverage, crossings: null, reason: "期初、抵扣或逐笔记录不完整，无法还原触线时间" };
  }
  const [crossings] = await tx`
    WITH attempts AS (
      SELECT started_at, finished_at, reserved_cny, settled_cny FROM receipt_attempts
      WHERE origin = 'live' AND started_at >= ${month.start} AND started_at < ${now}
    ), changes AS (
      SELECT started_at AS at, reserved_cny AS delta FROM attempts
      UNION ALL
      SELECT finished_at, settled_cny - reserved_cny FROM attempts WHERE settled_cny IS NOT NULL AND finished_at <= ${now}
    ), running AS (
      SELECT at, sum(delta) OVER (ORDER BY at) AS used FROM changes
    )
    SELECT min(at) FILTER (WHERE used >= ${limits.auxiliary}) AS auxiliary,
           min(at) FILTER (WHERE used >= ${limits.collection}) AS collection,
           min(at) FILTER (WHERE used >= ${target}) AS cap, max(used) AS peak_cny FROM running`;
  return { limits, coverage, crossings };
}

try {
  const result = await sql.begin("isolation level repeatable read read only", async tx => {
    await tx`SET LOCAL statement_timeout = '15s'`;
    const { now } = one(await tx<{ now: Date }[]>`SELECT now() AS now`);
    const cap = await readCostHardCap(tx);
    if (!cap) throw new Error("未启用统一人民币账本，不能用结算列估算月费");
    const month = await costCapMonthSpend(tx, now);
    const [refusal] = await tx`SELECT value FROM settings WHERE key = ${HARD_CAP_REFUSED_KEY}
      AND value->>'month' = ${beijingDate(now).slice(0, 7)}`;
    const recent = await windowStats(tx, now);
    const previous = await windowStats(tx, new Date(+now - DAY));
    const daysRemaining = (+month.end - +now) / DAY;
    const spent = recent.charges.settled_cny;
    return {
      target, activeCapCNY: cap.monthlyCNY, targetMatchesCap: target === cap.monthlyCNY,
      usdRateConfigured: cap.usdCny !== null, activeLimits: spendLimits(cap.monthlyCNY),
      activeRemainingCNY: cny(cap.monthlyCNY - month.settledCNY - month.reservedCNY),
      recordedReplay: await replay(tx, month, now),
      last7Days: await history(tx, now, 7), last30Days: await history(tx, now, 30),
      month, refused: refusal?.value ?? null,
      remainingBeforeHoldsCNY: cny(target - month.settledCNY),
      remainingAfterHoldsCNY: cny(target - month.settledCNY - month.reservedCNY),
      atLastDayRate: spent == null || recent.charges.unpriced ? null : {
        thirtyOneDaysCNY: cny(spent * 31), monthEndCNY: cny(month.settledCNY + spent * daysRemaining),
      },
      recent, previous,
    };
  });
  console.log(JSON.stringify(result, null, 2));
} finally {
  await closeDb();
}
