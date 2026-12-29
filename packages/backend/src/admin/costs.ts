import type { AdminCosts, BeforeJson } from "@aihot/contracts/admin";
import { addDays, beijingDate, beijingMidnight, monthRange } from "@aihot/contracts/time";
import { z } from "zod";
import { audit, Conflict } from "../audit.ts";
import { credential } from "../config.ts";
import { one, sql, type Db } from "../db.ts";
import { balanceRunway, dailyAttemptCosts, deepseekServices, estimateAttemptUsage, platformBalances, uncostedAttemptTotals, type AttemptUsage } from "../operations/balances.ts";
import { BudgetExceededError, ceil6, costCapMonthSpend, HARD_CAP_REFUSED_KEY, lockCostHardCap, reserveUnreservedAttempts, type CostCapRefusal } from "../providers/receipts.ts";
import { PER_REQUEST_SERVICES, priceFor, type ServicePrice } from "../providers/pricing.ts";
import { spendPace } from "../operations/spend-pace.ts";

type Budget = Pick<AdminCosts["budget"], "monthlyCNY" | "monthlyUSD" | "alertBalance">;
type HardCapSettings = Pick<AdminCosts["hardCap"], "monthlyCNY" | "usdCny">;
type Price = AdminCosts["prices"][number];
type Spend = { amount: number; currency: string };

const budgetKey = "cost.budget";
const budgetAmount = z.number().nonnegative().nullish();
const budgetInput = z.object({ monthlyCNY: budgetAmount, monthlyUSD: budgetAmount, alertBalance: budgetAmount });
/**
 * The hard cap is a limit or nothing: a zero would read as "spend nothing", which is what pausing is
 * for. Bounded to what an attempt's column can hold, and a rate to what no currency has left.
 */
const hardCapInput = z.object({
  monthlyCNY: z.number().positive().max(99_999_999).nullish(),
  usdCny: z.number().positive().max(10_000).nullish(),
  recalculate: z.boolean().optional(),
});
/** Rates are kept to the millionth: one that would be stored as another number is refused, not quietly changed. */
const sixDecimals = (value: number) => Math.round(value * 1e6) / 1e6 === value;
const tokenPrice = z.number().nonnegative().max(99_999_999.999999).refine(sixDecimals, "最多 6 位小数").nullable().default(null);
/** Above zero, and not so little that the column keeps it as zero: a per-request ceiling of zero lets a charged service through for nothing. */
const perRequestPrice = z.number().min(0.000001).max(99_999_999.999999).refine(sixDecimals, "最多 6 位小数").nullable().default(null);
const priceInput = z.object({
  service: z.string().trim().min(1),
  model: z.string(), // An empty model is the service-wide fallback.
  currency: z.enum(["CNY", "USD"]),
  inputPerMtok: tokenPrice,
  cachedPerMtok: tokenPrice,
  outputPerMtok: tokenPrice,
  perRequest: perRequestPrice,
  /** The costs page's "add a row": refused when the row exists, so it cannot overwrite its rates with blanks. */
  createOnly: z.boolean().optional().default(false),
});

const numeric = (value: number | string | null) => value === null ? null : Number(value);

function budgetValues(input?: Partial<Budget>): Budget {
  return {
    monthlyCNY: input?.monthlyCNY ?? null,
    monthlyUSD: input?.monthlyUSD ?? null,
    alertBalance: input?.alertBalance ?? null,
  };
}

async function readBudget(db: Db = sql) {
  const [row] = await db<{ value: Budget }[]>`SELECT value FROM settings WHERE key = ${budgetKey}`;
  return row?.value;
}

export async function updateCostBudget(input: unknown, actor: string): Promise<Budget> {
  const next = budgetValues(budgetInput.parse(input));
  const subject = `settings:${budgetKey}`;
  return sql.begin(async (tx) => {
    // A new key has no row to lock before recording its previous value.
    await tx`SELECT pg_advisory_xact_lock(hashtext(${subject}))`;
    const before = await readBudget(tx);
    await tx`INSERT INTO settings (key, value, updated_by) VALUES (${budgetKey}, ${tx.json(next)}, ${actor})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`;
    await audit(actor, "costs.budget", subject, null, before, next, { db: tx });
    return next;
  });
}

const hardCapKey = "cost.hardCap";
/** The month's spend made before the cap was switched on; providers/receipts.ts counts it with the month. */
const hardCapOpeningKey = "cost.hardCap.opening";

/**
 * What the month [start, end) had cost with no reservation against a cap, in the calls that are
 * finished: what was spent before the cap was switched on, or while it was off. Attempts made under a
 * cap are left to their own reservation, and ones not finished are given one (reserveUnreservedAttempts).
 * Calls whose tokens no price covers cannot be put in a figure and are counted apart. The total is CNY
 * at the rate about to be saved; a spend in another currency waits for its rate.
 */
function openingRows(tx: Db, start: Date, end: Date) {
  return tx<CostRow[]>`
    WITH usage AS (
      SELECT a.service, a.model, ${attemptCostTotals(deepseekServices())}
      FROM receipt_attempts a
      WHERE a.origin = 'live' AND a.reserved_cny IS NULL AND a.status IN ('received', 'failed')
        AND a.started_at >= ${start} AND a.started_at < ${end}
      GROUP BY a.service, a.model, a.currency
    )
    SELECT u.*, ${usagePrices} FROM usage u`;
}

const needsOpeningPrice = (row: CostRow) => !chargedSpend(row) && !estimateWithTokens(row) &&
  (Number(row.tokens_in_uncosted) > 0 || Number(row.tokens_out_uncosted) > 0);

async function spendBeforeCap(tx: Db, start: Date, end: Date, usdCny: number | null): Promise<{ cny: number; unpriced: number }> {
  const rows = await openingRows(tx, start, end);
  const totals = new Map<string, number>();
  let unpriced = 0;
  for (const row of rows) {
    addAttemptSpend(totals, row);
    if (needsOpeningPrice(row)) unpriced += row.calls;
  }
  let cny = 0;
  for (const { amount, currency } of spendAmounts(totals)) {
    if (currency === "CNY") cny += amount;
    else if (currency === "USD" && usdCny !== null) cny += amount * usdCny;
    else throw new Conflict(`本月已有 ${amount.toFixed(2)} ${currency} 的花费，开启硬上限前先填${currency === "USD" ? "美元汇率" : `${currency} 兑人民币的汇率`}`);
  }
  if (!Number.isFinite(cny)) throw new Conflict("本月花费折算后超出了能记录的范围");
  return { cny: ceil6(cny), unpriced };
}

/**
 * Sets or clears the monthly cost hard cap (providers/receipts.ts reads it before every paid request).
 * Switched on, it counts what the month has already cost without it, and gives a reservation to the
 * requests sent without it that are not finished. `now` defaults to the database clock, the one
 * attempts are dated with.
 */
export async function updateCostHardCap(input: unknown, actor: string, now?: number): Promise<HardCapSettings> {
  const next = hardCapInput.parse(input);
  const subject = `settings:${hardCapKey}`;
  return sql.begin(async (tx) => {
    // The cap's own lock: no request is admitted, and none that started without a cap is accounted for, meanwhile.
    await lockCostHardCap(tx);
    now ??= (await tx<{ now: Date }[]>`SELECT now() AS now`)[0]!.now.getTime();
    const range = monthRange(beijingDate(now).slice(0, 7))!;
    const start = beijingMidnight(range.start), end = beijingMidnight(addDays(range.end, 1));
    // The stored setting, not readCostHardCap's view: a cleared cap still has a rate worth recording.
    const [row] = await tx<{ value: HardCapSettings }[]>`SELECT value FROM settings WHERE key = ${hardCapKey}`;
    const before = row?.value ?? null;
    const value: HardCapSettings = { monthlyCNY: next.monthlyCNY ?? null, usdCny: next.usdCny ?? null };
    if (next.recalculate && (!value.monthlyCNY || before?.monthlyCNY !== value.monthlyCNY || (before.usdCny ?? null) !== value.usdCny)) {
      throw new Conflict("上限或汇率已变化，请核对后再重算。");
    }
    if (!next.recalculate) await tx`INSERT INTO settings (key, value, updated_by) VALUES (${hardCapKey}, ${tx.json(value as never)}, ${actor})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`;
    const opening = value.monthlyCNY === null ? null : await (async () => {
      const spent = await spendBeforeCap(tx, start, end, value.usdCny);
      const held = await reserveUnreservedAttempts(tx, start, { monthlyCNY: value.monthlyCNY!, usdCny: value.usdCny }).catch((error: unknown) => {
        if (error instanceof BudgetExceededError) {
          throw new Conflict(`有开启前发出、还没结束的付费请求算不出费用上界（${error.message}）：补上缺的单价或汇率后再保存`);
        }
        throw error;
      });
      return { month: beijingDate(now).slice(0, 7), cny: spent.cny, unpriced: spent.unpriced, unbounded: held.unbounded };
    })();
    if (opening) {
      await tx`INSERT INTO settings (key, value, updated_by) VALUES (${hardCapOpeningKey}, ${tx.json(opening as never)}, 'costs')
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
    } else {
      await tx`DELETE FROM settings WHERE key = ${hardCapOpeningKey}`;
    }
    const notes = opening ? [
      next.recalculate && "按当前上限重算",
      `本月开启前已花 ¥${opening.cny}`,
      opening.unpriced && `${opening.unpriced} 次调用没有单价、未计入`,
      opening.unbounded && `${opening.unbounded} 笔未结束的旧请求没有上界、未计入`,
    ].filter(Boolean).join("；") : null;
    await audit(actor, "costs.hardCap", subject, notes, before, value, { db: tx });
    return value;
  });
}

function serializePrice(row: ServicePrice): Price {
  return {
    service: row.service, model: row.model, currency: row.currency,
    inputPerMtok: numeric(row.input_per_mtok), cachedPerMtok: numeric(row.cached_per_mtok),
    outputPerMtok: numeric(row.output_per_mtok), perRequest: numeric(row.per_request),
  };
}

async function listPrices(db: Db = sql) {
  const rows = await db<ServicePrice[]>`SELECT * FROM service_prices ORDER BY service, model`;
  return rows.map(serializePrice);
}

export async function upsertCostPrice(input: unknown, actor: string): Promise<Price[]> {
  const { service, model, currency, inputPerMtok, cachedPerMtok, outputPerMtok, perRequest, createOnly } = priceInput.parse(input);
  const subject = `${service}/${model}`;
  return sql.begin(async (tx) => {
    // Serialize updates to this price, including simultaneous first inserts.
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`costs.price:${subject}`}))`;
    const [before] = await tx<ServicePrice[]>`SELECT * FROM service_prices WHERE service = ${service} AND model = ${model}`;
    if (before && createOnly) throw new Conflict(`${subject} 的单价已经有了：改它请用“改价”，不要新增`);
    const after = one(await tx<ServicePrice[]>`
      INSERT INTO service_prices (service, model, currency, input_per_mtok, cached_per_mtok, output_per_mtok, per_request)
      VALUES (${service}, ${model}, ${currency}, ${inputPerMtok}, ${cachedPerMtok}, ${outputPerMtok}, ${perRequest})
      ON CONFLICT (service, model) DO UPDATE SET currency = EXCLUDED.currency, input_per_mtok = EXCLUDED.input_per_mtok,
        cached_per_mtok = EXCLUDED.cached_per_mtok, output_per_mtok = EXCLUDED.output_per_mtok, per_request = EXCLUDED.per_request, updated_at = now()
      RETURNING *`);
    await audit(actor, "costs.price", subject, null, before ? serializePrice(before) : null, serializePrice(after), { db: tx });
    return listPrices(tx);
  });
}

interface CostTotals extends Omit<AttemptUsage, "service" | "model" | "prices"> {
  calls: number;
  actual_cost: number | string | null;
  recorded_cost: number | string | null;
  currency: string | null;
}

type CostRow = CostTotals & AttemptUsage;

interface UsageRow extends Pick<AttemptUsage, "service" | "model" | "prices"> {
  purpose: string;
  totals: { all: CostTotals & { tokens_in: number | string | null; tokens_out: number | string | null }; retry?: CostTotals; failed?: CostTotals };
}

function attemptCostTotals(services: string[]) {
  return sql`count(*)::int AS calls,
    ${uncostedAttemptTotals(services)},
    sum(a.cost) FILTER (WHERE a.cost_basis = 'actual') AS actual_cost,
    sum(a.cost) FILTER (WHERE a.cost_basis = 'estimated') AS recorded_cost,
    max(a.currency) AS currency`;
}

const usagePrices = sql`(SELECT coalesce(jsonb_agg(p), '[]'::jsonb) FROM service_prices p
                        WHERE p.service = u.service AND p.model IN (u.model, '')) AS prices`;

function estimateWithTokens(row: CostRow) {
  if (row.tokens_in_uncosted === null && row.tokens_out_uncosted === null && !Number(row.tokens_cached ?? 0)) return null;
  return estimateAttemptUsage(row);
}

function subsetCost(group: UsageRow, totals: CostTotals | undefined) {
  if (!totals) return null;
  const estimate = estimateWithTokens({ ...group, ...totals });
  if (totals.actual_cost === null && totals.recorded_cost === null && estimate === null) return null;
  return Number(totals.actual_cost ?? 0) + Number(totals.recorded_cost ?? 0) + (estimate?.amount ?? 0);
}

function addSpend(totals: Map<string, number>, { amount, currency }: Spend) {
  totals.set(currency, (totals.get(currency) ?? 0) + amount);
}

function spendAmounts(totals: Map<string, number>): Spend[] {
  return [...totals].filter(([, amount]) => amount !== 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, amount]) => ({ amount, currency }));
}

function chargedSpend(row: CostTotals): Spend | null {
  if (!row.currency || (row.actual_cost === null && row.recorded_cost === null)) return null;
  return { currency: row.currency, amount: Number(row.actual_cost ?? 0) + Number(row.recorded_cost ?? 0) };
}

function addAttemptSpend(totals: Map<string, number>, row: CostRow) {
  const charged = chargedSpend(row);
  if (charged) addSpend(totals, charged);
  const estimate = estimateWithTokens(row);
  if (estimate) addSpend(totals, estimate);
  return estimate;
}

async function topSubjects(since: Date, services: string[]): Promise<AdminCosts["topSubjects"]> {
  const rows = await sql<(CostRow & { subject: string })[]>`
    WITH usage AS (
      SELECT regexp_replace(coalesce(a.subject, r.subject), '@[0-9]+$', '') AS subject, a.service, a.model, ${attemptCostTotals(services)}
      FROM receipt_attempts a JOIN receipts r ON r.id = a.receipt_id
      WHERE a.origin = 'live' AND a.started_at >= ${since} AND coalesce(a.subject, r.subject) LIKE 'article:%'
      GROUP BY 1, a.service, a.model, a.currency
    )
    SELECT u.*, ${usagePrices} FROM usage u`;
  const subjects = new Map<string, { calls: number; spend: Map<string, number>; estimates: Map<string, number> }>();
  for (const row of rows) {
    const subject = subjects.get(row.subject) ?? { calls: 0, spend: new Map(), estimates: new Map() };
    subject.calls += row.calls;
    const estimate = addAttemptSpend(subject.spend, row);
    if (estimate) addSpend(subject.estimates, estimate);
    subjects.set(row.subject, subject);
  }

  // The subject contract reports one currency. Use the same CNY-first ranking as the cost page.
  return [...subjects].map(([subject, { calls, spend, estimates }]) => {
    const currency = ["CNY", "USD", ...spend.keys()].find((code) => spend.get(code))
      ?? spend.keys().next().value ?? null;
    const cost = currency === null ? null : spend.get(currency)!;
    const estimated = currency === null ? undefined : estimates.get(currency);
    const estimate = currency !== null && estimated !== undefined ? { amount: estimated, currency } : null;
    return { subject, calls, cost, currency, estimate };
  }).sort((a, b) => (b.cost || b.calls / 1e9) - (a.cost || a.calls / 1e9) || a.subject.localeCompare(b.subject)).slice(0, 10);
}

async function monthlyAttemptCosts(today: string, services: string[]): Promise<AdminCosts["monthly"]> {
  const [year, month] = today.split("-").map(Number) as [number, number, number];
  const months = Array.from({ length: 6 }, (_, i) => new Date(Date.UTC(year, month - 6 + i, 1)).toISOString().slice(0, 7));
  const nextMonth = new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10);
  const rows = await sql<(CostRow & { month: string })[]>`
    WITH usage AS (
      SELECT date_trunc('month', a.started_at AT TIME ZONE 'Asia/Shanghai') AS month_start, a.service, a.model,
             ${attemptCostTotals(services)}
      FROM receipt_attempts a
      WHERE a.origin = 'live' AND a.started_at >= ${beijingMidnight(`${months[0]}-01`)}
        AND a.started_at < ${beijingMidnight(nextMonth)}
      GROUP BY 1, a.service, a.model, a.currency
    )
    SELECT u.*, to_char(u.month_start, 'YYYY-MM') AS month, ${usagePrices} FROM usage u`;
  const totals = new Map(months.map((label) => [label, new Map<string, number>()]));
  for (const row of rows) addAttemptSpend(totals.get(row.month)!, row);
  return [...totals].map(([month, spend]) => ({ month, spend: spendAmounts(spend) }));
}

async function pipelineSpend(since: Date, services: string[]): Promise<Record<string, number>> {
  const rows = await sql<CostRow[]>`
    WITH usage AS (
      SELECT a.service, a.model, ${attemptCostTotals(services)}
      FROM receipt_attempts a JOIN receipts r ON r.id = a.receipt_id
      WHERE a.origin = 'live' AND a.started_at >= ${since}
        AND r.purpose IN ('prefilter_article', 'score_article', 'understand_article', 'summarize_article', 'structure_article')
      GROUP BY a.service, a.model, a.currency
    )
    SELECT u.*, ${usagePrices} FROM usage u`;
  const totals = new Map<string, number>();
  for (const row of rows) addAttemptSpend(totals, row);
  return Object.fromEntries(spendAmounts(totals).map(({ currency, amount }) => [currency, amount]));
}

/**
 * The cost hard cap as the costs page shows it: the setting (the rate saved with it included, also while
 * no cap is set), what the month has settled and still holds, this month's refusals, and the services
 * called in the last 24 hours that the cap would refuse as priced now (what to enter before switching
 * it on). The check asks for what admitting a request needs, not for what past answers happened to
 * report: a token-priced call needs its input rate, and its output rate unless it has no output to pay
 * for (embeddings).
 */
async function hardCapOverview(localServices: string[], now: number): Promise<AdminCosts["hardCap"]> {
  const [stored, month, opening, refusal, called, rows] = await Promise.all([
    sql<{ value: Partial<HardCapSettings> }[]>`SELECT value FROM settings WHERE key = ${hardCapKey}`,
    costCapMonthSpend(sql, new Date(now)),
    sql<{ value: { month: string; unpriced?: number } }[]>`SELECT value FROM settings WHERE key = ${hardCapOpeningKey}`,
    sql<{ value: CostCapRefusal }[]>`SELECT value FROM settings WHERE key = ${HARD_CAP_REFUSED_KEY}`,
    sql<{ service: string; model: string | null; embedding: boolean }[]>`
      SELECT a.service, a.model, r.purpose = 'embedding' AS embedding
      FROM receipt_attempts a JOIN receipts r ON r.id = a.receipt_id
      WHERE a.origin = 'live' AND a.started_at > now() - interval '1 day' GROUP BY a.service, a.model, r.purpose`,
    sql<ServicePrice[]>`SELECT * FROM service_prices`,
  ]);
  const saved = stored[0]?.value;
  const positive = (value: unknown): value is number => typeof value === "number" && value > 0;
  const monthlyCNY = positive(saved?.monthlyCNY) ? saved.monthlyCNY : null;
  const usdCny = positive(saved?.usdCny) ? saved.usdCny : null;
  const thisMonth = beijingDate(month.start).slice(0, 7);
  const blockers: AdminCosts["hardCap"]["blockers"] = [];
  for (const { service, model, embedding } of called) {
    if (localServices.includes(service)) continue;
    // Jina without an API key is its free tier: charged nothing, so the cap has nothing to reserve.
    if (service === "jina" && !credential("collectors", "JINA_API_KEY")) continue;
    const perRequest = PER_REQUEST_SERVICES.has(service);
    const price = priceFor(rows, service, perRequest ? null : model);
    const unpriced = !price || (perRequest
      ? price.per_request == null
      : price.input_per_mtok == null || (!embedding && price.output_per_mtok == null));
    const reason = unpriced ? "unpriced" : price.currency !== "CNY" && (price.currency !== "USD" || usdCny === null) ? "rate" : null;
    const priceModel = perRequest ? null : model;
    if (reason && !blockers.some((b) => b.service === service && b.model === priceModel && b.reason === reason)) blockers.push({ service, model: priceModel, reason });
  }
  const active = monthlyCNY !== null;
  const openingUnpriced = active && opening[0]?.value.month === thisMonth ? opening[0].value.unpriced ?? 0 : 0;
  if (openingUnpriced) {
    // The missing rate may belong to a model last used well before the 24-hour checks above.
    const range = monthRange(thisMonth)!;
    for (const row of await openingRows(sql, beijingMidnight(range.start), beijingMidnight(addDays(range.end, 1)))) {
      if (blockers.some(b => b.service === row.service && b.model === row.model)) continue;
      const reason = needsOpeningPrice(row) ? "unpriced" : !usdCny && estimateWithTokens(row)?.currency === "USD" ? "rate" : null;
      if (reason) blockers.push({ service: row.service, model: row.model, reason });
    }
  }
  const pace = active ? await spendPace(new Date(now)) : null;
  return {
    monthlyCNY, usdCny,
    creditCNY: active ? month.creditCNY : 0,
    pace: pace?.dailyCNY == null ? null : {
      dailyCNY: pace.dailyCNY, forecastCNY: pace.forecast, targetCNY: pace.target,
      mode: pace.emergency ? "emergency" : pace.coreOnly ? "core" : pace.tight ? "tight" : pace.conserve ? "conserve" : "normal",
    },
    openingCNY: active ? month.openingCNY : 0,
    openingUnpriced,
    settledCNY: active ? month.settledCNY : 0, reservedCNY: active ? month.reservedCNY : 0,
    refused: refusal[0]?.value.month === thisMonth ? refusal[0].value : null,
    blockers,
  };
}

export async function costsOverview(days = 7): Promise<BeforeJson<AdminCosts>> {
  days = Math.min(90, Number(days) || 7);
  const now = Date.now();
  const since = new Date(now - days * 86400_000);
  const today = beijingDate(now);
  const services = deepseekServices();
  // A loopback embeddings endpoint (a local model) has no provider charge. Report that apart from receipt totals,
  // under both names the embeddings provider uses: its own endpoint, and DashScope's for a DashScope key.
  const loopback = (name: string) => ["127.0.0.1", "localhost", "[::1]"].includes(URL.parse(credential("models", name) ?? "")?.hostname ?? "");
  const localServices = [
    ...(loopback("EMBEDDING_BASE_URL") ? ["embedding"] : []),
    ...(!credential("models", "EMBEDDING_API_KEY") && loopback("DASHSCOPE_BASE_URL") ? ["dashscope"] : []),
  ];
  // A failed retry belongs to both subsets. Aggregate each scope with the same pricing inputs.
  const usageQuery = sql<UsageRow[]>`
    WITH usage AS (
      SELECT a.service, a.model, r.purpose, scope.name,
             sum((a.usage->>'prompt_tokens')::bigint) AS tokens_in, sum((a.usage->>'completion_tokens')::bigint) AS tokens_out,
             ${attemptCostTotals(services)}
      FROM receipt_attempts a JOIN receipts r ON r.id = a.receipt_id
      CROSS JOIN LATERAL (VALUES ('all', true), ('retry', a.attempt >= 2),
                                ('failed', a.status IN ('failed', 'unknown'))) AS scope(name, included)
      WHERE a.started_at >= ${since} AND a.origin = 'live' AND scope.included
      GROUP BY a.service, a.model, r.purpose, scope.name
    )
    SELECT u.service, u.model, u.purpose, jsonb_object_agg(u.name, to_jsonb(u)) AS totals, ${usagePrices}
    FROM usage u GROUP BY u.service, u.model, u.purpose ORDER BY u.service, u.model, u.purpose`;
  const dailyCosts = dailyAttemptCosts(since);
  const [usage, platform, dailyUsage, runway, budgets, settings, prices, monthly, subjects, pipelineCost, hardCap, outputCounts] = await Promise.all([
    usageQuery,
    platformBalances(days),
    dailyCosts,
    balanceRunway(days, dailyCosts),
    sql<{ service: string; per_day: number; used_24h: number }[]>`
      SELECT b.service, b.per_day,
             (SELECT count(*)::int FROM receipt_attempts a
              WHERE a.service = b.service AND a.origin = 'live'
                AND a.started_at > now() - interval '24 hours') AS used_24h
      FROM budgets b ORDER BY b.service`,
    readBudget(),
    listPrices(),
    monthlyAttemptCosts(today, services),
    topSubjects(since, services),
    pipelineSpend(since, services),
    hardCapOverview(localServices, now),
    sql<{ selected: number; reports: number }[]>`
      SELECT (SELECT count(DISTINCT article_id)::int FROM selected_ledger WHERE op = 'upsert' AND changed_at >= ${since}) AS selected,
             (SELECT count(*)::int FROM reports WHERE generated_at >= ${since}) AS reports`,
  ]);
  const byDay = new Map<string, { calls: number; spend: Map<string, number> }>();
  for (const row of dailyUsage) {
    const day = byDay.get(row.day) ?? { calls: 0, spend: new Map<string, number>() };
    day.calls += row.calls;
    for (const spend of row.spend) addSpend(day.spend, spend);
    byDay.set(row.day, day);
  }
  const daily: AdminCosts["daily"] = [];
  for (const [day, { calls, spend }] of byDay) {
    const amounts = spendAmounts(spend);
    if (amounts.length > 0) daily.push({ day, calls, spend: amounts });
  }

  const monthSpend = { CNY: 0, USD: 0, ...Object.fromEntries(monthly.at(-1)!.spend.map(({ currency, amount }) => [currency, amount])) };
  const elapsedDays = Number(today.slice(8));
  const monthDays = Number(monthRange(today.slice(0, 7))!.end.slice(8));
  const forecast = Object.fromEntries(Object.entries(monthSpend).map(([currency, amount]) => [currency, amount / elapsedDays * monthDays]));

  const rows = usage.map((group) => {
    const { service, model, purpose, totals } = group;
    const u = totals.all;
    return {
      service, model, purpose, calls: u.calls, retried: totals.retry?.calls ?? 0,
      tokensIn: Number(u.tokens_in ?? 0), tokensOut: Number(u.tokens_out ?? 0),
      actualCost: numeric(u.actual_cost), recordedCost: numeric(u.recorded_cost),
      wasteCost: subsetCost(group, totals.retry), failedCost: subsetCost(group, totals.failed),
      currency: u.currency, estimate: estimateAttemptUsage({ ...group, ...u }),
    };
  });
  const { selected, reports } = one(outputCounts);
  return {
    days, localServices, rows, platform, daily, runway, prices, monthly, hardCap,
    topSubjects: subjects,
    budget: { ...budgetValues(settings), monthSpend, forecast },
    budgets: budgets.map((b) => ({ service: b.service, perDay: b.per_day, used24h: b.used_24h })),
    outputs: { selectedArticles: selected, reports, pipelineCost },
  };
}
