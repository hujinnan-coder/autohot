// Paid requests (models, SocialData, Jina; historical Dajiala records retained) go through here.
//
// 1. A logical request has a stable key bound to task, input revision, provider, model, prompt and config.
// 2. Before calling, a placeholder row and an attempt row are persisted; budgets count attempts.
// 3. The raw response is saved before any business write; recovery reuses a received response.
// 4. A request whose outcome is unknown (timeout after sending, crash mid-flight) is not re-sent by the
//    caller. ops.recover releases it once after 30 minutes (operations/recover.ts), so a lost answer
//    costs at most one repeat; after that it waits for the admin. A primary handed to a backup stays
//    unknown for billing and is not automatically released or sent again.
// 5. With the monthly cost hard cap set (settings cost.hardCap, the admin costs page), every service draws
//    on one allowance per Beijing calendar month. Before sending, the request reserves the most it can cost
//    by what is known then; the receipt settles it to what it did cost, never above the reservation. A
//    request the provider turned away (a 4xx answer) releases its reservation; any other failure or an
//    unknown outcome keeps it, since it may have been billed — unless the call vouches that the service
//    states it was not (a read Reader's platform fails), and then it is released like a turned-away one.
//    An answer already received is reused without
//    reserving or charging again. A request admitted while no cap was set and answered under one is
//    accounted for when its answer arrives.
import { AsyncLocalStorage } from "node:async_hooks";
import { addDays, beijingDate, beijingMidnight, monthRange } from "@aihot/contracts/time";
import { spendLimits } from "@aihot/site/models";
import { sql, type Db } from "../db.ts";
import { sha256, stableJson } from "../lib/ids.ts";
import { shutdownSignal } from "../lib/shutdown.ts";
import { priceFor, type ServicePrice } from "./pricing.ts";
import { deepSeekOffPeak } from "./deepseek-pricing.ts";

/** The text of a spent budget's error; with `%` for both parts it is the LIKE pattern that finds every saved one. */
export const budgetMessage = (service: string, window: string) => `Budget for ${service} exhausted (${window})`;

export class BudgetExceededError extends Error {
  readonly service: string;
  /** The limit that refused: a request-count window (minute, hour, day), the provider stop, or one of the cost cap's reasons. */
  readonly window: string;
  readonly retryAfterSeconds: number;
  constructor(service: string, window: string, retryAfterSeconds: number) {
    super(budgetMessage(service, window));
    this.service = service;
    this.window = window;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class ReceiptBusyError extends Error {}

export class ReceiptUnknownError extends Error {
  readonly receiptId: number;
  constructor(receiptId: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.receiptId = receiptId;
  }
}

/** Raised by a call when the provider clearly did not accept (and will not bill) the request. */
export class ProviderRejectedError extends Error {
  readonly status: number | null;
  readonly retryable: boolean;
  readonly accessRefused: boolean;
  /** The call vouches that the service states a request it answered this way was not done and is not charged for. */
  readonly unbilled: boolean;
  constructor(message: string, status: number | null, retryable: boolean, accessRefused = false, unbilled = false) {
    super(message);
    this.status = status;
    this.retryable = retryable;
    this.accessRefused = accessRefused;
    this.unbilled = unbilled;
  }
}

/** Model calls are switched off (MODEL_CALLS_ENABLED=false), or the model has no address or key: nothing was sent. */
export class ModelUnavailableError extends Error {}

/** A received answer that cannot be used; rejectReceivedResponse lets a later attempt pay for a fresh one. */
export class ModelOutputError extends Error {
  readonly receiptId: number | null;
  constructor(message: string, receiptId: number | null = null) {
    super(message);
    this.receiptId = receiptId;
  }
}

/**
 * What a failed paid call says about the work that made it. Each caller keeps its own policy per kind:
 * - off: model calls are switched off or the model is not configured
 * - budget: the service's budget window is full (or set to 0); nothing was sent
 * - busy: the same request is in flight elsewhere; nothing was sent
 * - outage: the provider turned the request away for now (rate limit, server error, no connection), unbilled
 * - unknown: it may have been billed and is not sent again until released (operations/recover.ts)
 * - refused: the provider refused it; the same request would be refused again
 * - unusable: an answer came back that cannot be used
 * - other: anything else (the database, a bug)
 * A worker that is stopping is the worker's state, not the error's: callers that stop on it check shutdownSignal.
 */
export type FailureKind = "off" | "budget" | "busy" | "outage" | "unknown" | "refused" | "unusable" | "other";

export function failureKind(error: unknown): FailureKind {
  if (error instanceof ModelUnavailableError) return "off";
  if (error instanceof BudgetExceededError) return "budget";
  if (error instanceof ReceiptBusyError) return "busy";
  if (error instanceof ProviderRejectedError) return error.retryable ? "outage" : "refused";
  if (error instanceof ReceiptUnknownError) return "unknown";
  if (error instanceof ModelOutputError) return "unusable";
  return "other";
}

/** The receipt a failed call leaves to look at: its unusable answer, or the request whose outcome is unknown. */
export function failedReceiptId(error: unknown): number | null {
  return error instanceof ModelOutputError || error instanceof ReceiptUnknownError ? error.receiptId : null;
}

/** The provider boundary accepts both OpenAI-compatible nested errors and flat provider errors. */
function rejectionDetail(body: string): { code: string; message: string } {
  let data: unknown;
  try { data = JSON.parse(body); } catch { return { code: "", message: body }; }
  if (!data || typeof data !== "object") return { code: "", message: body };
  const root = data as Record<string, unknown>;
  const error = root.error && typeof root.error === "object" ? root.error as Record<string, unknown> : root;
  return {
    code: typeof error.code === "string" || typeof error.code === "number" ? String(error.code) : typeof error.type === "string" ? error.type : "",
    message: typeof error.message === "string" ? error.message : typeof root.error === "string" ? root.error : body,
  };
}

// Codes from the vendors' references: https://help.aliyun.com/en/model-studio/error-code,
// https://docs.bigmodel.cn/cn/api/api-code, https://help.openai.com/en/articles/5955604-troubleshooting-api-rate-limits-and-429-errors,
// https://github.com/anomalyco/opencode/blob/8c173a8f3805d8e749d44311054b07e37a1b2ce1/packages/ai/src/provider-error.ts (GoUsageLimitError).
/** Account or spending refusals, shared by live requests and their saved alert evidence. */
export function providerAccessRefused(service: string, error: string): boolean {
  // Dajiala answers 200 and reports in a code of its own: 20001 is its balance used up (providers/dajiala.ts), which
  // every later request meets until the account is topped up. Its other codes are about one account or article.
  if (service === "dajiala" && /^dajiala \S+ code 20001(?::|$)/.test(error)) return true;
  return httpAccessRefused(service, error);
}

/** The refusals a provider states in its HTTP status. */
function httpAccessRefused(service: string, error: string): boolean {
  const http = /(?:^| )HTTP (\d{3})(?:: ?| )([\s\S]*)$/.exec(error);
  if (!http) return false;
  const status = Number(http[1]);
  if ([401, 402, 403].includes(status)) return true;
  if (status !== 429) return false;
  const { code, message } = rejectionDetail(http[2]!);
  if (["GoUsageLimitError", "FreeUsageLimitError", "CreditLimitExceeded", "credit_balance_exhausted", "organization_usage_limit_exceeded", "organization_spend_limit_exceeded", "project_spend_limit_exceeded"].includes(code)) return true;
  if (service === "zhipu" && ["1113", "1308", "1309", "1310", "1311", "1314", "1315", "1316", "1317", "1318", "1319", "1320", "1321"].includes(code)) return true;
  if (service === "dashscope") {
    if (["CommodityNotPurchased", "PrepaidBillOverdue", "PostpaidBillOverdue", "BudgetLimitExceeded"].includes(code)) return true;
    // AllocationQuota / insufficient_quota usually means TPM throttling here, not spent money.
    if (["Throttling.AllocationQuota", "insufficient_quota"].includes(code) && message.trim() === "Free allocated quota exceeded.") return true;
  }
  // A bare quota/limit/insufficient word is not evidence that buying capacity is required.
  return /\binsufficient (?:account |credit )?balance\b|\b(?:credit )?balance (?:is )?(?:exhausted|insufficient)\b|账户.*欠费|余额不足/i.test(message);
}

/**
 * A refusal that every later request would meet too: the account cannot pay or the plan is spent.
 * A 401/403 can be about one resource (a private post), and a 429 can be a TPM/RPM throttle, so neither
 * stops anything; the alert layer still reports them. Only the line assertAccepted writes is read here
 * (`<service> HTTP <status>: …`): Dajiala's code of its own is reported (providerAccessRefused), and its
 * text may quote another's status.
 */
export function providerSpendingRefused(service: string, error: string): boolean {
  const http = /^\S+ HTTP (\d{3})(?:: ?| )([\s\S]*)$/.exec(error);
  if (!http) return false;
  const status = Number(http[1]);
  if (status === 402) return true;
  if (status !== 429) return false;
  return httpAccessRefused(service, error);
}

/**
 * A provider's safety or content-inspection filter declined this input or output (Zhipu 1301,
 * DashScope DataInspectionFailed, DeepSeek Content Exists Risk, OpenAI-compatible content_filter).
 */
export function providerContentRefused(error: unknown): boolean {
  return failureKind(error) === "refused"
    && /contentFilter|"1301"|DataInspectionFailed|data_inspection_failed|content_filter|Content Exists Risk/i.test((error as Error).message);
}

/** A temporary rate limit can pass; account/spending refusals need access restored first. `unbilled` is the caller's
 * word that the service states a request answered this way is not charged for; the reservation is then released. */
export function assertAccepted(service: string, status: number, body: string, unbilled = false): void {
  if (status >= 200 && status < 300) return;
  const { code, message } = rejectionDetail(body);
  // Keep the structured code before truncating verbose text, so saved evidence classifies the same way.
  const detail = code ? JSON.stringify({ code, message: message.slice(0, 500) }) : body.slice(0, 500);
  const error = `${service} HTTP ${status}: ${detail}`;
  const accessRefused = providerAccessRefused(service, error);
  throw new ProviderRejectedError(error, status, status >= 500 || (status === 429 && !accessRefused), accessRefused, unbilled);
}

export interface CallOutcome {
  response: unknown;
  requestId?: string | null;
  usage?: Record<string, unknown> | null;
  cost?: { amount: number; currency: string; basis: "actual" | "estimated" } | null;
}

/**
 * What bounds the cost of one request by what is known before it is sent. The cost hard cap reserves
 * against it; a request without one is not sent while the cap is set, because nothing bounds its cost.
 */
export type CostBound =
  /** Priced by tokens: at most `inputTokens` in and `maxOutputTokens` out, at the prices of the service and model. */
  | { inputTokens: number; maxOutputTokens: number }
  /** Priced per request: at most the per-request ceiling entered for the service (service_prices.per_request). */
  | { perRequest: true }
  /** Nothing is charged for it (a local model). */
  | { free: true };

/** The bound of a service priced per request. */
export const PER_REQUEST: CostBound = { perRequest: true };
/** The bound of a call nothing is charged for: a local model, a service's free tier. */
export const FREE: CostBound = { free: true };

export interface ReceiptRequest {
  service: string;
  model?: string | null;
  purpose: string;
  subject?: string | null;
  /** Everything that determines the output. Hashed into the logical key; only a redacted summary is stored. */
  identity: unknown;
  /** Stored for diagnosis; must not contain secrets. */
  requestSummary?: Record<string, unknown>;
  /** Distinguishes an explicit re-run (e.g. admin "re-evaluate") from recovery of the same request. */
  attemptTag?: string;
  /** A backup request continues this logical request without resending its unknown primary (marked on the primary). */
  fallbackFor?: string;
  costBound?: CostBound;
  /** Also apply the collection ceiling when buying a new post. Its response remains reusable for a later repair. */
  collecting?: boolean;
  /** Does not alter logical identity. Only production work may use the reserve. */
  workload?: "auxiliary" | "essential_digest";
  /** Only this attempt's actual endpoint can establish the direct off-peak tariff. */
  directDeepSeek?: boolean;
}

export interface ReceiptResult {
  receiptId: number;
  response: unknown;
  reused: boolean;
}

const PENDING_STALE_MS = 10 * 60 * 1000;

export function logicalKeyFor(req: ReceiptRequest): string {
  const identity = sha256(stableJson(req.identity));
  return [req.service, req.purpose, req.model ?? "-", identity, req.attemptTag ?? "0"].join(":");
}

export async function receiptState(req: ReceiptRequest): Promise<{ status: string; bodiesPruned: boolean } | null> {
  const [row] = await sql<{ status: string; bodies_pruned: boolean }[]>`SELECT status, bodies_pruned FROM receipts WHERE logical_key = ${logicalKeyFor(req)}`;
  return row ? { status: row.status, bodiesPruned: row.bodies_pruned } : null;
}

interface ReceiptRow {
  id: number;
  status: string;
  billing_archived_at: Date | null;
  response: unknown;
  bodies_pruned: boolean;
  created_at: Date;
  updated_at: Date;
}

/** How long a provider's access/billing refusal stops new calls to it. */
export const PROVIDER_STOP_SECONDS = 900;
/** The stop is a state, not a finding: the refused-provider alert (operations/alerts.ts) stays open until a
 * newer successful call, so the stop expiring never reads as a recovery. Like that alert it is per model:
 * a quota can be one model's (dashscope's free quota), and the service's other models stay callable. */
export const providerStopKey = (service: string, model?: string | null) => `provider.stop.${service}${model == null ? "" : `:${encodeURIComponent(model)}`}`;

/** Until when new calls under this stop are held, in epoch milliseconds; null when they may be sent. */
async function stopUntil(tx: Db, key: string): Promise<number | null> {
  const [row] = await tx<{ value: { until?: string } }[]>`SELECT value FROM settings WHERE key = ${key}`;
  const until = Date.parse(row?.value?.until ?? "");
  return Number.isFinite(until) && until > Date.now() ? until : null;
}

/** Record the stop an access refusal implies; refusedAt is on the database's clock, like the attempts' started_at. */
async function stopForRefusal(tx: Db, key: string): Promise<void> {
  const until = new Date(Date.now() + PROVIDER_STOP_SECONDS * 1000).toISOString();
  await tx`INSERT INTO settings (key, value, updated_by) VALUES (${key}, jsonb_build_object('until', ${until}::text, 'refusedAt', now()), 'receipts')
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
}

/** An answer to a call sent after the refusal proves access is back; one already in flight may have had the last of the quota. */
async function clearStop(tx: Db, key: string, attemptId: number): Promise<void> {
  await tx`DELETE FROM settings WHERE key = ${key}
           AND coalesce((value->>'refusedAt')::timestamptz, 'epoch') < (SELECT started_at FROM receipt_attempts WHERE id = ${attemptId})`;
}

async function checkBudget(tx: Db, service: string, model?: string | null): Promise<void> {
  // A model that refused on access or billing is not called again until its stop runs out: one refused
  // request per cooldown, not one per article. Requests already in flight cannot be stopped.
  const stopped = await stopUntil(tx, providerStopKey(service, model));
  if (stopped !== null) throw new BudgetExceededError(service, "provider", Math.ceil((stopped - Date.now()) / 1000));
  const [budget] = await tx<{ per_minute: number; per_hour: number; per_day: number }[]>`
    SELECT per_minute, per_hour, per_day FROM budgets WHERE service = ${service}`;
  if (!budget) return; // default rows come with the migrations; a service an operator removed is unlimited
  // Every request sent counts, retries of the same logical request included.
  const [counts] = await tx<{ minute: number; hour: number; day: number }[]>`
    SELECT
      count(*) FILTER (WHERE started_at > now() - interval '1 minute') AS minute,
      count(*) FILTER (WHERE started_at > now() - interval '1 hour') AS hour,
      count(*) AS day
    FROM receipt_attempts
    WHERE service = ${service} AND origin = 'live' AND started_at > now() - interval '1 day'`;
  const c = counts!;
  if (budget.per_minute <= 0 || budget.per_hour <= 0 || budget.per_day <= 0) {
    throw new BudgetExceededError(service, "stopped", 3600);
  }
  if (c.minute >= budget.per_minute) throw new BudgetExceededError(service, "minute", 60);
  if (c.hour >= budget.per_hour) throw new BudgetExceededError(service, "hour", 600);
  if (c.day >= budget.per_day) throw new BudgetExceededError(service, "day", 3600);
}

/** The monthly cost hard cap (settings `cost.hardCap`, set on the admin costs page). */
export interface CostHardCap {
  /** The most every paid service together may cost in one Beijing calendar month, in CNY. */
  monthlyCNY: number;
  /** CNY per USD, as the operator entered it; a call priced in USD is refused while it is unset. */
  usdCny: number | null;
}

const HARD_CAP_KEY = "cost.hardCap";
/**
 * What the current month had cost before the cap was switched on (admin/costs.ts writes it when the cap
 * is saved): attempts made with no cap set carry no reservation, so their spend is counted from here.
 */
const HARD_CAP_OPENING_KEY = "cost.hardCap.opening";
/**
 * Every decision against the cap holds this transaction lock: admitting a request, saving the cap, and
 * accounting for a request that was in flight when the cap was switched on. It is taken before any
 * receipt row: the first request of a fallback updates the receipt of the call it backs up, which a retry
 * of that call holds while it waits here.
 */
const HARD_CAP_LOCK = "cost:hardCap";
/** Why and how often the cap refused to send, for the alert layer (operations/alerts.ts). */
export const HARD_CAP_REFUSED_KEY = "cost.hardCap.refused";
/** The windows a refusal by the cap carries: the month's allowance is spent, or the cost of this request cannot be known. */
const CAP_WINDOWS: ReadonlySet<string> = new Set(["month", "unpriced", "rate"]);

export interface CostCapRefusal {
  month: string;
  refusals: number;
  firstAt: string;
  lastAt: string;
  /** Refusals by reason: month (the allowance is spent), unpriced (no bound or price), rate (USD without a rate). */
  reasons: Record<string, number>;
  services: Record<string, number>;
}

/** Null while no cap is set: nothing is reserved and every call goes as before. */
export async function readCostHardCap(db: Db = sql): Promise<CostHardCap | null> {
  const [row] = await db<{ value: { monthlyCNY?: number | null; usdCny?: number | null } }[]>`SELECT value FROM settings WHERE key = ${HARD_CAP_KEY}`;
  const monthlyCNY = row?.value.monthlyCNY;
  if (typeof monthlyCNY !== "number" || !(monthlyCNY > 0)) return null;
  const usdCny = row!.value.usdCny;
  return { monthlyCNY, usdCny: typeof usdCny === "number" && usdCny > 0 ? usdCny : null };
}

/**
 * The cap's lock, held to the end of the transaction, and the cap as it stands under it: null when none
 * is set. For whoever changes what the month counts (the cap itself, or the spend of a request that
 * started without a reservation).
 */
export async function lockCostHardCap(tx: Db): Promise<CostHardCap | null> {
  await tx`SELECT pg_advisory_xact_lock(hashtext(${HARD_CAP_LOCK}))`;
  return readCostHardCap(tx);
}

/** [start, end) of the Beijing calendar month `now` falls in. */
function beijingMonth(now: Date): { start: Date; end: Date } {
  const range = monthRange(beijingDate(now).slice(0, 7))!;
  return { start: beijingMidnight(range.start), end: beijingMidnight(addDays(range.end, 1)) };
}

/**
 * Rounds up to the millionth of a yuan, the precision the columns keep. A double's own error is not
 * rounded up with it (0.01 × 7.2 is a hair above 0.072 in binary and is not a millionth more); for
 * amounts that must be exact whatever their size, cnyCeil6 does the arithmetic in the database.
 */
export const ceil6 = (amount: number) => (Number.isFinite(amount) && amount > 0 ? Math.ceil(amount * 1e6 - 1e-6) / 1e6 : 0);

/**
 * The month the cap counts, placed by the database clock (or by `now`): its [start, end) and what it
 * had cost before the cap was switched on. started_at is written with the database clock too, so a
 * request is counted in the month its row names even when the two are written either side of midnight.
 */
async function capMonth(db: Db, now?: Date) {
  now ??= (await db<{ now: Date }[]>`SELECT now() AS now`)[0]!.now;
  const { start, end } = beijingMonth(now);
  const rows = await db<{ key: string; value: { month: string; cny?: number; through?: string; grossCNY?: number } }[]>`
    SELECT key, value FROM settings WHERE key IN (${HARD_CAP_OPENING_KEY}, 'cost.hardCap.reconciliation')
      AND value->>'month' = ${beijingDate(now).slice(0, 7)}`;
  const opening = rows.find(r => r.key === HARD_CAP_OPENING_KEY)?.value.cny;
  const openingCNY = typeof opening === "number" && opening > 0 ? ceil6(opening) : 0;
  // A verified supplier discount on earlier, already settled receipts. One audited monthly
  // adjustment, never a rewrite of usage, opening spend or reservations with an unknown outcome.
  const credit = rows.find(r => r.key === "cost.hardCap.reconciliation")?.value;
  const through = credit?.through && new Date(credit.through);
  const adjustment = through && through > start && through <= now &&
    typeof credit?.cny === "number" && credit.cny > 0 &&
    typeof credit.grossCNY === "number" && credit.grossCNY >= 2 * credit.cny
    ? { through, gross: credit.grossCNY, amount: credit.cny.toFixed(6) } : null;
  const discount = (gross: ReturnType<typeof sql>) => adjustment
    ? sql`CASE WHEN ${gross} >= ${adjustment.gross}::numeric THEN ${adjustment.amount}::numeric ELSE 0 END`
    : sql`0::numeric`;
  return { start, end, openingCNY, cutoff: adjustment?.through ?? start, discount };
}

/**
 * The month's CNY so far: settled attempts at what they cost plus what was spent before the cap was
 * switched on, and the rest (in flight, or of unknown outcome) at what they reserved.
 */
export async function costCapMonthSpend(db: Db = sql, now?: Date) {
  const { start, end, openingCNY, cutoff, discount } = await capMonth(db, now);
  const [row] = await db<{ settled: number; reserved: number; credit: number }[]>`
    SELECT coalesce(sum(settled_cny), 0)::float8 AS settled,
           (${discount(sql`sum(a.settled_cny) FILTER (WHERE a.started_at < ${cutoff})`)})::float8 AS credit,
           coalesce(sum(reserved_cny) FILTER (WHERE settled_cny IS NULL), 0)::float8 AS reserved
    FROM receipt_attempts a
    WHERE origin = 'live' AND reserved_cny IS NOT NULL AND started_at >= ${start} AND started_at < ${end}`;
  return { start, end, openingCNY, creditCNY: row!.credit, settledCNY: row!.settled + openingCNY - row!.credit, reservedCNY: row!.reserved };
}

/**
 * Retention (站长 2026-12-13 同意, run by ops.retention): a receipt idle for 30 days keeps its row,
 * status, amounts and usage — the ledger the cost views read — but its request/response bodies leave
 * and `bodies_pruned` marks that claim() must buy again instead of reusing emptiness. Only
 * received/completed receipts are pruned: failed and unknown ones keep everything (their request
 * links a backup receipt via fallbackReceiptId, unknowns feed awaitingRelease, failures are the
 * evidence for provider incidents and refusal alerts). Attempt rows are not touched at all: the
 * per-service cost views estimate from usage and the refusal alerts read their last error.
 */
export async function pruneReceiptBodies(now: Date): Promise<{ prunedReceiptBodies: number }> {
  const cutoff = new Date(now.getTime() - 30 * 86400_000);
  const bodies = await sql`UPDATE receipts SET request = NULL, response = NULL, bodies_pruned = true
    WHERE updated_at < ${cutoff} AND status IN ('received', 'completed') AND NOT bodies_pruned
      AND (request IS NOT NULL OR response IS NOT NULL)`;
  return { prunedReceiptBodies: bodies.count };
}

/** A service_prices row with its rates as decimal text, for arithmetic that stays exact. */
type PricedRow = ServicePrice & { input_text: string | null; cached_text: string | null; output_text: string | null; per_request_text: string | null };

/** The price row that applies to `service` and `model` (the model's own, else the service-wide one). */
async function pricedRow(tx: Db, service: string, model: string | null): Promise<PricedRow | undefined> {
  const rows = await tx<PricedRow[]>`
    SELECT p.*, p.input_per_mtok::text AS input_text, p.cached_per_mtok::text AS cached_text,
           p.output_per_mtok::text AS output_text, p.per_request::text AS per_request_text
    FROM service_prices p WHERE p.service = ${service} AND p.model IN (${model ?? ""}, '')`;
  return rows.find((row) => row === priceFor(rows, service, model));
}

/** CNY per unit of a currency, as decimal text: 1 for CNY, the saved rate for USD, refused without one. */
function rateText(service: string, currency: string, usdCny: number | null): string {
  if (currency === "CNY") return "1";
  if (currency === "USD" && usdCny !== null) return String(usdCny);
  throw new BudgetExceededError(service, "rate", 3600);
}

/**
 * `tokens × rate per million`, summed over the terms and times `rate`, rounded up to the millionth of
 * a yuan: the database's exact decimals, not a double's (10,000.10 × 7.9 comes out a hair above
 * 79,000.79 in binary, and a hair above is a refusal for a request that fits exactly).
 */
async function cnyCeil6(tx: Db, terms: ReadonlyArray<readonly [number, string]>, rate: string, halfPrice = sql`false`): Promise<number> {
  const [row] = await tx<{ amount: number }[]>`
    SELECT ceil(coalesce(sum(t.tokens::numeric * t.rate::numeric), 0) * ${rate}::numeric
           * CASE WHEN ${halfPrice} THEN 0.5 ELSE 1 END)::float8 / 1e6 AS amount
    FROM unnest(${terms.map(([tokens]) => tokens)}::numeric[], ${terms.map(([, per]) => per)}::text[]) AS t(tokens, rate)`;
  return row!.amount;
}

/** Whether a bound read back from a saved request is one of the three kinds this file writes. */
function isCostBound(value: unknown): value is CostBound {
  if (!value || typeof value !== "object") return false;
  const bound = value as Record<string, unknown>;
  return bound.free === true || bound.perRequest === true
    || (typeof bound.inputTokens === "number" && typeof bound.maxOutputTokens === "number");
}

/**
 * The most one request can cost in CNY, from what is known before it is sent. A token-priced call takes
 * its input bound at the dearer of the entered input rates (a cached token is never charged more than
 * that) and its output cap at the list price: the off-peak discount is not counted on, so the cap is
 * reached no later than the bill. A per-request service takes the per-request ceiling the operator
 * entered. Refused when that cannot be known: no bound, no price, or USD without a rate. Nothing, for
 * a request whose bound says nothing is charged for it.
 */
async function mostCny(tx: Db, req: Pick<ReceiptRequest, "service" | "model" | "costBound">, cap: CostHardCap): Promise<number> {
  const bound = req.costBound;
  if (!bound) throw new BudgetExceededError(req.service, "unpriced", 3600);
  if ("free" in bound) return 0;
  if ("perRequest" in bound) {
    const price = await pricedRow(tx, req.service, null);
    if (!price?.per_request_text) throw new BudgetExceededError(req.service, "unpriced", 3600);
    // The ceiling is per request: a million of them at the same figure is it in yuan.
    return cnyCeil6(tx, [[1_000_000, price.per_request_text]], rateText(req.service, price.currency, cap.usdCny));
  }
  const price = await pricedRow(tx, req.service, req.model ?? null);
  const input = !price?.input_text ? null
    : price.cached_text && Number(price.cached_text) > Number(price.input_text) ? price.cached_text : price.input_text;
  if ((bound.inputTokens > 0 && input === null) || (bound.maxOutputTokens > 0 && !price?.output_text)) {
    throw new BudgetExceededError(req.service, "unpriced", 3600);
  }
  return cnyCeil6(tx, [[bound.inputTokens, input ?? "0"], [bound.maxOutputTokens, price!.output_text ?? "0"]], rateText(req.service, price!.currency, cap.usdCny));
}

/**
 * What the request reserves against the cost hard cap before it is sent, in CNY. The caller holds the
 * cap's lock and the cap as read under it. The comparison is the database's, in exact decimals, over
 * the reservation rounded up to the precision of its column: a request that fits exactly is not
 * refused, and what is stored is never below what was admitted. A refusal is re-checked in an hour,
 * like a spent day: what is in flight may settle below its reservation, and the operator may raise the
 * cap. A request nothing is charged for is not compared at all: the cap does not stop what is free.
 */
async function reserveForCap(tx: Db, req: ReceiptRequest, cap: CostHardCap): Promise<number | BudgetExceededError> {
  const reserved = await mostCny(tx, req, cap);
  if (reserved === 0) return 0;
  const { start, end, openingCNY, cutoff, discount } = await capMonth(tx);
  // Keep the last part of the month available to finish reports already in the pipeline.
  const ceiling = admissionCeiling(req, cap.monthlyCNY);
  // Only claimants holding HARD_CAP_LOCK fold the cache. Writers append changes in their
  // own transaction (record_receipt_cost_change). Consume exactly the rows visible to
  // this statement: a concurrent commit missed here is still there for the next claim.
  // Loss of the unlogged cache, a different month or a changed cutoff requires the ledger
  // from the very same snapshot. The opening, credit terms and limits are always live.
  const [row] = await tx<{ over: boolean; deferred: boolean }[]>`
    WITH tracking AS (
      SELECT count(*) = 2 AS enabled FROM pg_trigger
      WHERE tgrelid = 'receipt_attempts'::regclass AND tgenabled IN ('O', 'A')
        AND tgname IN ('receipt_cost_changes', 'receipt_cost_reset')
    ), entries AS (
      DELETE FROM receipt_cost_cache RETURNING started_at, amount, settled, cutoff
    ), folded AS (
      SELECT sum(amount) AS amount,
             sum(settled) FILTER (WHERE cutoff IS NOT NULL OR started_at < ${cutoff}) AS gross
      FROM entries WHERE started_at >= ${start} AND started_at < ${end}
      HAVING (SELECT enabled FROM tracking) AND count(cutoff) = 1 AND max(cutoff) = ${cutoff}
         AND max(started_at) FILTER (WHERE cutoff IS NOT NULL) = ${start}
         AND sum(amount) <> 'NaN'::numeric
    ), totals AS (
      SELECT amount, gross FROM folded
      UNION ALL
      SELECT amount, gross
      FROM (
        SELECT coalesce(sum(coalesce(settled_cny, reserved_cny)), 0) AS amount,
               coalesce(sum(settled_cny) FILTER (WHERE started_at < ${cutoff}), 0) AS gross
        FROM receipt_attempts
        WHERE origin = 'live' AND reserved_cny IS NOT NULL AND started_at >= ${start} AND started_at < ${end}
      ) ledger WHERE NOT EXISTS (SELECT FROM folded)
    ), saved AS (
      INSERT INTO receipt_cost_cache (started_at, amount, settled, cutoff)
      SELECT ${start}, amount, gross, ${cutoff} FROM totals WHERE (SELECT enabled FROM tracking)
    )
    SELECT total > ${String(cap.monthlyCNY)}::numeric AS over, total > ${String(ceiling)}::numeric AS deferred
    FROM (SELECT amount - (${discount(sql`gross`)})
            + ${openingCNY.toFixed(6)}::numeric + ${reserved.toFixed(6)}::numeric AS total
          FROM totals) spending`;
  if (row!.over) return new BudgetExceededError(req.service, "month", 3600);
  if (row!.deferred) return new BudgetExceededError(req.service, "priority", 3600);
  return reserved;
}

// Maintenance entry points can reuse production scoring/grouping helpers.
// The caller cannot raise priority by supplying a subject or a purpose from an API.
// Queue jobs can call several providers, including through review and retry paths.
// Scope downgrades only, never upgrades, and stays local to this asynchronous job.
const auxiliaryJob = new AsyncLocalStorage<true>();
export function asAuxiliary<T>(run: () => T): T {
  return auxiliaryJob.run(true, run);
}
const maintenance = /[\\/]scripts[\\/]/.test(process.argv[1] ?? "");
function admissionCeiling(req: ReceiptRequest, limit: number) {
  const { collection, auxiliary } = spendLimits(limit);
  if (maintenance || auxiliaryJob.getStore() || req.workload === "auxiliary") return auxiliary;
  switch (req.purpose) {
    case "source_listing": case "source_fetch": case "mp_history":
      return collection;
    case "mp_article":
      return req.collecting === false ? limit : collection;
    case "story_digest":
      return req.workload === "essential_digest" ? limit : auxiliary;
    case "prefilter_article": case "score_article": case "structure_article":
    case "understand_article": case "summarize_article": case "mend_wording":
    case "embedding": case "group_article": case "group_card": case "group_card_review":
    case "group_signal": case "group_review": case "group_story": case "group_story_review":
    case "report_daily": case "report_weekly": case "report_monthly":
      return limit;
    default:
      return auxiliary;
  }
}

/**
 * Gives their reservation to the month's attempts that have none and are not finished: sent while no
 * cap was set, still in flight or of an unknown outcome. From the moment the cap is switched on they
 * hold what they can cost, like any other request. Their bound is the one saved with the request;
 * attempts older than that (none saved) are only counted, as nothing can bound them now. Refused, as
 * a request would be, when a saved bound cannot be priced: the saving is not done then.
 */
export async function reserveUnreservedAttempts(tx: Db, start: Date, cap: CostHardCap): Promise<{ reserved: number; unbounded: number }> {
  const rows = await tx<{ id: number; service: string; model: string | null; bound: unknown }[]>`
    SELECT a.id, r.service, r.model, r.request->'costBound' AS bound
    FROM receipt_attempts a JOIN receipts r ON r.id = a.receipt_id
    WHERE a.origin = 'live' AND a.reserved_cny IS NULL AND a.status IN ('pending', 'unknown') AND a.started_at >= ${start}`;
  let unbounded = 0;
  for (const row of rows) {
    if (!isCostBound(row.bound)) {
      unbounded += 1;
      continue;
    }
    const reserved = await mostCny(tx, { service: row.service, model: row.model, costBound: row.bound }, cap);
    await tx`UPDATE receipt_attempts SET reserved_cny = ${reserved} WHERE id = ${row.id}`;
  }
  return { reserved: rows.length - unbounded, unbounded };
}

/** Notes a refusal by the cap for the alert layer: this Beijing month's count, by reason and by service. */
async function noteCapRefusal(req: ReceiptRequest, error: BudgetExceededError): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${HARD_CAP_REFUSED_KEY}))`;
    // Read once the count is this transaction's to change, so a refusal noted later never carries an earlier time.
    const now = new Date().toISOString();
    const [row] = await tx<{ value: CostCapRefusal }[]>`SELECT value FROM settings WHERE key = ${HARD_CAP_REFUSED_KEY}`;
    const month = beijingDate(now).slice(0, 7);
    const value: CostCapRefusal = row?.value.month === month ? row.value : { month, refusals: 0, firstAt: now, lastAt: now, reasons: {}, services: {} };
    value.refusals += 1;
    value.lastAt = now;
    value.reasons[error.window] = (value.reasons[error.window] ?? 0) + 1;
    value.services[req.service] = (value.services[req.service] ?? 0) + 1;
    await tx`INSERT INTO settings (key, value, updated_by) VALUES (${HARD_CAP_REFUSED_KEY}, ${tx.json(value as never)}, 'receipts')
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  });
}

/** The rate saved with the cap, also while no cap is set: a reservation made under it is settled at it whatever the cap is now. */
async function savedUsdCny(tx: Db): Promise<number | null> {
  const [row] = await tx<{ value: { usdCny?: number | null } }[]>`SELECT value FROM settings WHERE key = ${HARD_CAP_KEY}`;
  const rate = row?.value.usdCny;
  return typeof rate === "number" && rate > 0 ? rate : null;
}

/**
 * What the attempt cost in CNY once its outcome is known, never more than it reserved, and settled by
 * what the answer says whatever the cap is now: a reservation made under it stays accounted for. A
 * token-priced answer is settled by its usage at the entered prices, and only when those price the
 * whole of it: a rate the reservation needed that has been withdrawn since, or (for a call with output
 * to pay for) a usage without its output count, leaves the reservation standing rather than guessing
 * low. What the provider reports is taken as it comes, within reason: no negative counts, and no more
 * cached tokens than input tokens. A per-request service is settled by the cost the caller recorded,
 * which may be above the ceiling reserved for it: that ceiling is the operator's figure. A request the
 * provider did not take cost nothing.
 */
async function settledCny(tx: Db, req: ReceiptRequest, reserved: number, outcome: CallOutcome, attemptId: number): Promise<number> {
  const bound = req.costBound;
  if (!bound || "free" in bound) return 0;
  try {
    const usdCny = await savedUsdCny(tx);
    if ("perRequest" in bound) {
      return outcome.cost ? cnyCeil6(tx, [[1_000_000, String(outcome.cost.amount)]], rateText(req.service, outcome.cost.currency, usdCny)) : reserved;
    }
    const usage = (outcome.usage ?? {}) as Record<string, unknown>;
    const prompt = Math.max(0, Number(usage.prompt_tokens) || 0);
    const completion = Math.max(0, Number(usage.completion_tokens) || 0);
    // Embeddings have no output to pay for: their usage names no output count.
    if (!prompt || (bound.maxOutputTokens > 0 && usage.completion_tokens == null)) return reserved;
    const price = await pricedRow(tx, req.service, req.model ?? null);
    if (!price?.input_text || (completion > 0 && !price.output_text)) return reserved;
    const cached = Math.min(prompt, Math.max(0, Number((usage.prompt_tokens_details as Record<string, unknown> | undefined)?.cached_tokens ?? usage.prompt_cache_hit_tokens) || 0));
    const cachedRate = price.cached_text && Number(price.cached_text) <= Number(price.input_text) ? price.cached_text : price.input_text;
    // Keep the full reservation until usage is known. A request may finish in a different tariff window.
    const halfPrice = req.directDeepSeek && !outcome.cost
      ? sql`EXISTS (SELECT 1 FROM receipt_attempts a WHERE a.id = ${attemptId} AND ${deepSeekOffPeak(sql`a.started_at`)})`
      : sql`false`;
    const estimate = await cnyCeil6(tx, [
      [prompt - cached, price.input_text], [cached, cachedRate], [completion, price.output_text ?? "0"],
    ], rateText(req.service, price.currency, usdCny), halfPrice);
    return Math.min(estimate, reserved);
  } catch (error) {
    if (error instanceof BudgetExceededError) return reserved;
    throw error;
  }
}

/**
 * The reservation to settle for an attempt whose outcome has arrived: its own, or, for a request
 * admitted while no cap was set and answered under one (one whose admission overlapped the moment the
 * cap was switched on), the bound of its request, so that it is accounted for like any other. Null
 * when there is still no cap, or when its cost cannot be bounded now (it was sent, so it is not
 * refused for that).
 */
async function reservationToSettle(tx: Db, req: ReceiptRequest, reserved: number | null): Promise<number | null> {
  if (reserved !== null) return reserved;
  const cap = await lockCostHardCap(tx);
  if (!cap) return null;
  try {
    return await mostCny(tx, req, cap);
  } catch (error) {
    if (error instanceof BudgetExceededError) return null;
    throw error;
  }
}

/**
 * Runs a paid request at most once per logical key and returns its raw response.
 * A caller persisting business results completes the receipt in the same transaction.
 */
export async function paidRequest(req: ReceiptRequest, call: () => Promise<CallOutcome>, beforeRequest?: (tx: Db) => Promise<void>): Promise<ReceiptResult> {
  const logicalKey = logicalKeyFor(req);

  const claim = () => sql.begin(async (tx) => {
    // Serialise budget checks per service so concurrent workers cannot overshoot.
    await tx`SELECT pg_advisory_xact_lock(hashtext(${"budget:" + req.service}))`;
    // Even an uncapped claim must commit before activation scans in-flight attempts.
    // The provider call happens outside this transaction.
    const cap = await lockCostHardCap(tx);
    const [existing] = await tx<ReceiptRow[]>`
      SELECT id, status, billing_archived_at, response, bodies_pruned, created_at, updated_at FROM receipts WHERE logical_key = ${logicalKey} FOR UPDATE`;
    // A receipt whose bodies retention pruned is not reusable — the answer is gone, buy it again.
    // A stored-but-empty answer (socialdata keeps its 404s as a null response) reuses as before.
    if (existing && (existing.status === "received" || existing.status === "completed") && !existing.bodies_pruned)
      return { kind: "reuse" as const, row: existing };
    // Finish business writes from saved answers during shutdown, but never reserve or send the
    // next paid page/batch. An answer already in flight still saves below, without this check.
    shutdownSignal.signal.throwIfAborted();
    // A backup can be claimed after the primary timed out. Serialize that claim with archiving,
    // just as a regular claim locks its own receipt. No new attempt on either route after review.
    if (req.fallbackFor) {
      const [primary] = await tx<{ id: number; billing_archived_at: Date | null }[]>`
        SELECT id, billing_archived_at FROM receipts WHERE logical_key = ${req.fallbackFor} FOR UPDATE`;
      if (primary?.billing_archived_at) throw new ReceiptUnknownError(primary.id, `Receipt ${primary.id} archived without retry`);
    }
    if (existing) {
      if (existing.billing_archived_at) throw new ReceiptUnknownError(existing.id, `Receipt ${existing.id} archived without retry`);
      if (existing.status === "pending") {
        if (Date.now() - existing.updated_at.getTime() < PENDING_STALE_MS) return { kind: "busy" as const, row: existing };
        await markUnknown(tx, existing.id, "placeholder went stale without a recorded result");
        return { kind: "unknown" as const, row: existing };
      }
      if (existing.status === "unknown") return { kind: "unknown" as const, row: existing };
      // failed, or received/completed whose bodies retention pruned (bodies_pruned): a fresh paid attempt on this receipt is allowed.
    }
    await checkBudget(tx, req.service, req.model);
    const reserved = cap ? await reserveForCap(tx, req, cap) : null;
    // Commit a rebuilt total even if the very first comparison refused. No request,
    // attempt or hook has been written at this point.
    if (reserved instanceof BudgetExceededError) return { kind: "refused" as const, error: reserved };
    await beforeRequest?.(tx);
    if (existing) {
      // The fresh answer ends the pruned state (the next request of this key reuses), and the
      // request summary returns so a cap switched on mid-flight can bound this attempt. A takeover
      // marker from an older attempt would outlive its meaning — a request whose primary attempt
      // times out must be releasable — so a non-fallback attempt drops it, and a fallback re-buy
      // writes its own below.
      const [r] = await tx<{ attempts: number }[]>`
        UPDATE receipts SET status = 'pending', attempts = attempts + 1, error = NULL, bodies_pruned = false,
               request = (coalesce(request, '{}'::jsonb) || ${tx.json({ ...(req.requestSummary ?? {}), costBound: req.costBound ?? null } as never)})
                 ${req.fallbackFor ? sql`` : sql`- 'fallbackReceiptId'`}, updated_at = now()
        WHERE id = ${existing.id} RETURNING attempts`;
      const attemptId = await startAttempt(tx, existing.id, r!.attempts, req, reserved);
      // A backup re-bought on an existing receipt takes the primary over just like a new one would:
      // without the marker the primary's unknown outcome would queue for automatic release.
      if (req.fallbackFor) await tx`UPDATE receipts SET request = coalesce(request, '{}'::jsonb) || ${tx.json({ fallbackReceiptId: existing.id } as never)}
        WHERE logical_key = ${req.fallbackFor}`;
      return { kind: "call" as const, id: existing.id, attemptId, reserved };
    }
    const [row] = await tx<{ id: number }[]>`
      INSERT INTO receipts (logical_key, service, model, purpose, subject, status, request, attempts)
      VALUES (${logicalKey}, ${req.service}, ${req.model ?? null}, ${req.purpose}, ${req.subject ?? null}, 'pending',
              ${tx.json({ ...(req.requestSummary ?? {}), costBound: req.costBound ?? null } as never)}, 1)
      RETURNING id`;
    if (req.fallbackFor) {
      await tx`UPDATE receipts SET request = request || ${tx.json({ fallbackReceiptId: row!.id })}
               WHERE logical_key = ${req.fallbackFor}`;
    }
    const attemptId = await startAttempt(tx, row!.id, 1, req, reserved);
    return { kind: "call" as const, id: row!.id, attemptId, reserved };
  });
  let claimed: Awaited<ReturnType<typeof claim>>;
  try {
    claimed = await claim();
    if (claimed.kind === "refused") throw claimed.error;
  } catch (error) {
    // Refusals are noted separately so the alert layer can tell the operator.
    if (error instanceof BudgetExceededError && CAP_WINDOWS.has(error.window)) await noteCapRefusal(req, error);
    throw error;
  }

  if (claimed.kind === "reuse") return { receiptId: claimed.row.id, response: claimed.row.response, reused: true };
  if (claimed.kind === "busy") throw new ReceiptBusyError(`Receipt ${claimed.row.id} is in flight`);
  if (claimed.kind === "unknown") {
    throw new ReceiptUnknownError(claimed.row.id, `Receipt ${claimed.row.id} has an unknown outcome; it is released once automatically, then from the admin`);
  }

  const { id: receiptId, attemptId, reserved } = claimed;
  const started = performance.now();
  let outcome: CallOutcome;
  try {
    outcome = await call();
  } catch (error) {
    // The same classification the alert layer uses, narrowed to what no later request can avoid: an
    // account/spending refusal (not a throttle or a private resource) also stops new calls to the service.
    const spendingRefused = error instanceof ProviderRejectedError && providerSpendingRefused(req.service, error.message);
    const status = error instanceof ProviderRejectedError ? "failed" : "unknown";
    // A request that never reached the provider, or got a 4xx answer, was not done and so not billed, and so
    // is one the call vouches the service states it did not do (a read Reader's platform fails). A 5xx, a
    // timeout answer, or an answer cut off by the provider's filter may have been.
    const turnedAway = error instanceof ProviderRejectedError
      && (error.unbilled || error.status === null || (error.status >= 400 && error.status < 500 && error.status !== 408));
    // "unknown": the request may have reached the provider (timeout, reset): do not re-send automatically.
    const message = (error instanceof ProviderRejectedError ? error.message : String(error)).slice(0, 2000);
    await sql.begin(async (tx) => {
      // The reservation first, under the cap's lock, before the receipt's rows are locked.
      const held = await reservationToSettle(tx, req, reserved);
      await tx`UPDATE receipts SET status = ${status}, error = ${message}, updated_at = now() WHERE id = ${receiptId}`;
      await tx`UPDATE receipt_attempts SET status = ${status}, error = ${message}, latency_ms = ${Math.round(performance.now() - started)}, finished_at = now() WHERE id = ${attemptId}`;
      // A reservation stays with the month unless the provider turned the request away: an outcome not
      // known to be unbilled may have been, and keeps it until someone settles it by hand.
      if (held !== null) await tx`UPDATE receipt_attempts SET reserved_cny = ${held}, settled_cny = ${turnedAway ? 0 : null} WHERE id = ${attemptId}`;
      if (spendingRefused) await stopForRefusal(tx, providerStopKey(req.service, req.model));
    });
    // The first transport failure needs the same durable identity as a later unknown-result retry.
    if (status === "unknown") throw new ReceiptUnknownError(receiptId, message, { cause: error });
    throw error;
  }

  await sql.begin(async (tx) => {
    const held = await reservationToSettle(tx, req, reserved);
    const settled = held === null ? null : await settledCny(tx, req, held, outcome, attemptId);
    await tx`
      UPDATE receipts SET
        status = 'received',
        response = ${tx.json((outcome.response ?? null) as never)},
        request_id = ${outcome.requestId ?? null},
        usage = ${outcome.usage ? tx.json(outcome.usage as never) : null},
        cost = ${outcome.cost?.amount ?? null},
        currency = ${outcome.cost?.currency ?? null},
        cost_basis = ${outcome.cost?.basis ?? null},
        received_at = now(),
        updated_at = now()
      WHERE id = ${receiptId}`;
    await tx`
      UPDATE receipt_attempts SET
        status = 'received', request_id = ${outcome.requestId ?? null}, usage = ${outcome.usage ? tx.json(outcome.usage as never) : null},
        cost = ${outcome.cost?.amount ?? null}, currency = ${outcome.cost?.currency ?? null}, cost_basis = ${outcome.cost?.basis ?? null},
        latency_ms = ${Math.round(performance.now() - started)}, finished_at = now(),
        reserved_cny = ${held}, settled_cny = ${settled}
      WHERE id = ${attemptId}`;
    // A real answer is the only proof that access is back; it releases a stop without waiting for it.
    await clearStop(tx, providerStopKey(req.service, req.model), attemptId);
  });
  return { receiptId, response: outcome.response, reused: false };
}

async function startAttempt(tx: Db, receiptId: number, attempt: number, req: ReceiptRequest, reserved: number | null): Promise<number> {
  const [row] = await tx<{ id: number }[]>`
    INSERT INTO receipt_attempts (receipt_id, attempt, service, model, status, reserved_cny, subject)
    VALUES (${receiptId}, ${attempt}, ${req.service}, ${req.model ?? null}, 'pending', ${reserved}, ${req.subject ?? ""})
    RETURNING id`;
  return row!.id;
}

async function markUnknown(tx: Db, receiptId: number, reason: string) {
  await tx`UPDATE receipts SET status = 'unknown', error = ${reason}, updated_at = now() WHERE id = ${receiptId}`;
  await tx`UPDATE receipt_attempts SET status = 'unknown', error = ${reason}, finished_at = now() WHERE receipt_id = ${receiptId} AND status = 'pending'`;
}

/**
 * Placeholders left behind by a process that stopped mid-request (crash, kill) become "unknown", so
 * they are released like any other unknown outcome even when nothing retries them.
 */
export async function markStalePendingReceipts(): Promise<number> {
  const reason = "placeholder went stale without a recorded result";
  return sql.begin(async (tx) => {
    // Recheck status and age when the row lock is acquired: a response may commit while we wait.
    const stale = await tx<{ id: number }[]>`
      UPDATE receipts SET status = 'unknown', error = ${reason}, updated_at = now()
      WHERE status = 'pending' AND updated_at < ${new Date(Date.now() - PENDING_STALE_MS)} RETURNING id`;
    if (stale.length) {
      await tx`UPDATE receipt_attempts SET status = 'unknown', error = ${reason}, finished_at = now()
               WHERE receipt_id IN ${tx(stale.map((r) => r.id))} AND status = 'pending'`;
    }
    return stale.length;
  });
}

/**
 * An unknown receipt that still has to be released (by ops.recover once, then by an operator:
 * operations/recover.ts). A primary its backup continued stays unknown for billing only.
 */
export function awaitingRelease(receipt: ReturnType<typeof sql> = sql`receipts`) {
  return sql`(${receipt}.status = 'unknown' AND ${receipt}.billing_archived_at IS NULL AND ${receipt}.request->>'fallbackReceiptId' IS NULL)`;
}

/** Leave the original outcome, error, request, timestamps and all cost reservations intact. */
export async function archiveUnknownReceipt(db: Db, id: number, attempts: number) {
  const [row] = await db<{ service: string; model: string | null; purpose: string; subject: string | null }[]>`
    UPDATE receipts r SET billing_archived_at = now()
    WHERE id = ${id} AND attempts = ${attempts} AND ${awaitingRelease(sql`r`)}
    RETURNING service, model, purpose, ${currentReceiptSubject()} AS subject`;
  return row;
}

// r.subject is the original payer. Null on an attempt means legacy data, an empty string means
// a new call had no subject. Keep the original receipt intact for the old ledger.
export const currentReceiptSubject = () => sql`nullif(coalesce((SELECT a.subject FROM receipt_attempts a
  WHERE a.receipt_id = r.id AND a.attempt = r.attempts), r.subject), '')`;

/**
 * Releases an unknown receipt: marked failed, so the next attempt of its request calls again (who
 * releases and when: operations/recover.ts). Null when the receipt is not, or no longer, unknown.
 * `billed: false` is an operator's finding that the provider did not charge for it: what it reserved
 * against the cost hard cap returns to the month. Anything else leaves that reservation where it is.
 */
export async function releaseUnknownReceipt(db: Db, id: number, error: string, billed: boolean | null = null) {
  // Re-check the takeover marker in the write: a backup's new or re-bought attempt may have claimed
  // the primary while the releaser was working down its list, and releasing it would revive the old
  // request next to the backup's fresh one. (Markers only describe the current attempt: a primary
  // re-attempted on its own drops the old one at claim.)
  const [released] = await db<{ id: number; subject: string | null; purpose: string }[]>`
    UPDATE receipts r SET status = 'failed', error = ${error}, updated_at = now()
    WHERE id = ${id} AND ${awaitingRelease(sql`r`)} RETURNING id, ${currentReceiptSubject()} AS subject, purpose`;
  if (released) await db`UPDATE receipt_attempts SET status = 'failed', error = ${error}, settled_cny = CASE WHEN ${billed === false} THEN 0 ELSE settled_cny END
                         WHERE receipt_id = ${id} AND status = 'unknown'`;
  return released ?? null;
}

/** `storedElsewhere`: a top-level field of the answer the caller's write now keeps (embeddings: the vectors), dropped from the receipt. */
export async function completeReceipt(db: Db, receiptId: number, storedElsewhere?: string): Promise<void> {
  // Only a receipt whose answer is in (received) or already counted (completed) moves: a pending one
  // belongs to a later attempt — a re-buy started while an earlier reuser was still finishing — and
  // flipping it here would let a third request reuse emptiness.
  await db`UPDATE receipts SET status = 'completed', completed_at = coalesce(completed_at, now()), updated_at = now()
    WHERE id = ${receiptId} AND status IN ('received', 'completed')`;
  if (storedElsewhere) await db`UPDATE receipts SET response = response - ${storedElsewhere}::text WHERE id = ${receiptId}`;
}

/** Marks a received response that could not be used (e.g. unparsable) so a fresh attempt can be made. */
export async function rejectReceivedResponse(receiptId: number, reason: string): Promise<void> {
  await sql`UPDATE receipts SET status = 'failed', error = ${reason.slice(0, 2000)}, updated_at = now() WHERE id = ${receiptId}`;
}
