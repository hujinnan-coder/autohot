// Paid requests: an answer already received is reused, every request actually sent counts against the
// budget (retries of one logical request included), a lost answer is bought again at most once, an
// answer cut off at the output limit says so, and the valve stops calls before they are sent.
// With the monthly cost hard cap set, a request reserves the most it can cost before it is sent and is
// settled to what it did cost (never more); services share one allowance a Beijing month, which counts
// what the month cost before the cap was switched on; an outcome not known to be unbilled keeps its
// reservation until an operator finds it was, a reused answer is not charged again, and what cannot be
// priced is not sent.
import { gate, stub, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { beijingAt, beijingDate } from "@aihot/contracts/time";
import { z } from "zod";
import { config } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";
import { chatJson } from "@aihot/backend/providers/llm";
import { StructureSchema } from "@aihot/backend/editorial/analyze";
import { embeddingsAvailable } from "@aihot/backend/providers/embeddings";
import { asAuxiliary, assertAccepted, costCapMonthSpend, failureKind, FREE, HARD_CAP_REFUSED_KEY, ProviderRejectedError, BudgetExceededError, logicalKeyFor, markStalePendingReceipts, ModelOutputError, paidRequest, PER_REQUEST, pruneReceiptBodies, providerStopKey, readCostHardCap, ReceiptUnknownError, releaseUnknownReceipt, type CostCapRefusal } from "@aihot/backend/providers/receipts";
import { autoReleaseUnknownReceipts } from "@aihot/backend/operations/recover";
import { spendLimits } from "@aihot/site/models";
import { assessPace } from "@aihot/backend/operations/spend-pace";
import { updateCostHardCap } from "@aihot/backend/admin/costs";
import { Conflict } from "@aihot/backend/audit";

const usage = { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 };
let answer: (hit: number) => string = () => '{"ok":true}';
const provider = await stub((hit) => ({ id: `stub-${hit}`, choices: [{ message: { content: answer(hit) } }], usage }));
process.env.DEEPSEEK_BASE_URL = `${provider.url}/v1`;
process.env.DEEPSEEK_API_KEY = "test-key";

const ask = (subject: string) =>
  chatJson({ model: "deepseek-flash", purpose: "invariant_test", subject, promptVersion: "t1", system: "s", user: `input ${subject}`, schema: z.object({ ok: z.boolean() }) });

after(async () => {
  await provider.close();
  await closeDb();
});

// HTTP 429 also carries account/plan refusals; the same "insufficient_quota" code means
// temporary TPM throttling at DashScope. A generic quota match gets both decisions wrong.
test("429 distinguishes documented spending refusals from request and token rate limits", () => {
  const cases: [string, unknown, "refused" | "outage"][] = [
    ["llm", { type: "GoUsageLimitError", message: "Go usage limit exceeded" }, "refused"],
    ["llm", { type: "error", error: { type: "GoUsageLimitError", message: "Go usage limit exceeded" } }, "refused"],
    ["llm", { error: { type: "FreeUsageLimitError", message: "Rate limit exceeded. Please try again later." } }, "refused"],
    ["zhipu", { error: { code: "1113", message: "account unavailable" } }, "refused"],
    ["zhipu", { error: { code: 1308, message: "usage window exhausted" } }, "refused"],
    ["zhipu", { error: { code: "1309", message: "subscription expired" } }, "refused"],
    ["zhipu", { error: { code: "1310", message: "weekly or monthly limit reached" } }, "refused"],
    ["dashscope", { code: "BudgetLimitExceeded", message: "budget reached" }, "refused"],
    ["dashscope", { error: { code: "PrepaidBillOverdue", message: "service expired" } }, "refused"],
    ["dashscope", { error: { code: "PostpaidBillOverdue", message: "service expired" } }, "refused"],
    ["dashscope", { code: "CommodityNotPurchased", message: "subscription missing" }, "refused"],
    ["dashscope", { code: "Throttling.AllocationQuota", message: "Free allocated quota exceeded." }, "refused"],
    ["llm", { error: { message: "x".repeat(900), code: "credit_balance_exhausted" } }, "refused"],
    ["llm", { error: { code: "organization_usage_limit_exceeded" } }, "refused"],
    ["llm", { error: { code: "organization_spend_limit_exceeded" } }, "refused"],
    ["llm", { error: { code: "project_spend_limit_exceeded" } }, "refused"],
    ["mimo", { error: { message: "Insufficient balance" } }, "refused"],
    ["zhipu", { error: { code: "1302", message: "请求频率过高" } }, "outage"],
    ["zhipu", { error: { code: "1305", message: "服务暂时不可用" } }, "outage"],
    ["dashscope", { error: { code: "insufficient_quota", message: "You exceeded your current quota, please check your plan and billing details." } }, "outage"],
    ["dashscope", { code: "Throttling.AllocationQuota", message: "Allocated quota exceeded, please increase your quota limit." }, "outage"],
    ["dashscope", { code: "Throttling.RateQuota", message: "Requests rate limit exceeded, please try again later." }, "outage"],
    ["dashscope", { code: "Throttling.ResourceExhausted", message: "Too many requests." }, "outage"],
    ["deepseek", { error: { message: "Rate limit reached" } }, "outage"],
    ["mimo", { error: { message: "quota exceeded" } }, "outage"],
    ["llm", { error: { code: "insufficient_quota", message: "quota exceeded" } }, "outage"],
    ["llm", { error: { code: "slow_down", message: "rate limit reached" } }, "outage"],
  ];
  for (const [service, response, expected] of cases) {
    assert.throws(() => assertAccepted(service, 429, JSON.stringify(response)), (error: unknown) => {
      assert.ok(error instanceof ProviderRejectedError);
      assert.equal(failureKind(error), expected, `${service}: ${JSON.stringify(response)}`);
      return true;
    });
  }
});

test("the migrations seed a budget for every paid service", async () => {
  const rows = await sql<{ service: string }[]>`SELECT service FROM budgets`;
  const services = new Set(rows.map((r) => r.service));
  for (const s of ["jina", "socialdata", "dajiala", "zhipu", "deepseek", "mimo", "dashscope"]) assert.ok(services.has(s), `no budget for ${s}`);
});

test("an answer already received is reused instead of bought again", async () => {
  answer = () => '{"ok":true}';
  const subject = `reuse-${tag()}`;
  const before = provider.hits();
  const first = await ask(subject);
  const second = await ask(subject);
  assert.equal(provider.hits() - before, 1);
  assert.equal(first.reused, false);
  assert.equal(second.reused, true);
  assert.equal(second.receiptId, first.receiptId);
});

test("a receipt whose bodies retention pruned is bought again, not reused as empty", async () => {
  answer = () => '{"ok":true}';
  const subject = `prune-${tag()}`;
  const before = provider.hits();
  const first = await ask(subject);
  assert.equal(provider.hits() - before, 1);
  await sql`UPDATE receipts SET updated_at = now() - interval '40 days' WHERE id = ${first.receiptId}`;
  const pruned = await pruneReceiptBodies(new Date());
  assert.ok(pruned.prunedReceiptBodies >= 1, "the 40-day-idle receipt's bodies leave");
  const [stored] = await sql<{ request: unknown; response: unknown; attempts: number; bodies_pruned: boolean }[]>`
    SELECT request, response, attempts, bodies_pruned FROM receipts WHERE id = ${first.receiptId}`;
  assert.equal(stored!.response, null);
  assert.equal(stored!.bodies_pruned, true);
  assert.equal(stored!.attempts, 1);
  const again = await ask(subject);
  assert.equal(provider.hits() - before, 2, "the pruned answer is bought again");
  assert.equal(again.reused, false);
  assert.equal(again.receiptId, first.receiptId, "the fresh attempt lands on the same receipt");
  const [row] = await sql<{ attempts: number; status: string; bodies_pruned: boolean; request: { costBound?: unknown } | null }[]>`
    SELECT attempts, status, bodies_pruned, request FROM receipts WHERE id = ${first.receiptId}`;
  assert.equal(row!.attempts, 2);
  assert.equal(row!.status, "received");
  assert.equal(row!.bodies_pruned, false, "the fresh answer ends the pruned state");
  assert.ok(row!.request?.costBound, "the request summary returns with the re-buy");
  const third = await ask(subject);
  assert.equal(provider.hits() - before, 2, "the bought-back answer reuses again");
  assert.equal(third.reused, true);
  assert.equal((await pruneReceiptBodies(new Date())).prunedReceiptBodies, 0, "the re-buy restarted the 30 days");
});

test("a re-buy in flight carries its bound when the cost cap switches on", async () => {
  const s = `rebuy-cap-${tag()}`;
  const request = { service: s, purpose: "invariant_test", identity: { rebuy: tag() }, costBound: { inputTokens: 100_000, maxOutputTokens: 0 } };
  // A received receipt whose bodies retention pruned (its request is gone with them).
  const [seeded] = await sql<{ id: number }[]>`
    INSERT INTO receipts (logical_key, service, purpose, status, request, attempts, updated_at)
    VALUES (${logicalKeyFor(request)}, ${s}, 'invariant_test', 'received', NULL, 1, now() - interval '40 days')
    RETURNING id`;
  await sql`UPDATE receipts SET bodies_pruned = true WHERE id = ${seeded!.id}`;
  await price({ service: s, currency: "CNY", input: 2 });
  const started = gate();
  let release!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  let sent = 0;
  let inFlight: Promise<{ reused: boolean }> | undefined;
  try {
    inFlight = paidRequest(request, async () => {
      sent += 1;
      started.open();
      await held;
      return { response: {}, usage: { prompt_tokens: 10, completion_tokens: 0 } };
    });
    await started.promise;
    // The cap switches on while the re-buy is pending: its restored request bound lists the attempt
    // for the opening (reserved against the month) instead of refusing the cap as an unbounded spend.
    await updateCostHardCap({ monthlyCNY: 5 }, "test");
    const [pending] = await sql<{ reserved_cny: string | null }[]>`
      SELECT a.reserved_cny::text FROM receipt_attempts a JOIN receipts r ON r.id = a.receipt_id
      WHERE r.logical_key = ${logicalKeyFor(request)} AND a.status = 'pending'`;
    assert.equal(pending!.reserved_cny, "0.200000", "the in-flight re-buy is reserved from its restored bound");
    release();
    const result = await inFlight;
    assert.equal(sent, 1);
    assert.equal(result.reused, false);
    const spend = await costCapMonthSpend(sql);
    assert.ok(spend.settledCNY > 0, "the in-flight re-buy settled within its restored bound");
  } finally {
    release?.();
    await inFlight?.catch(() => {});
    await setCap(null);
    await sql`DELETE FROM settings WHERE key = 'cost.hardCap.opening'`;
    await sql`DELETE FROM receipt_attempts WHERE receipt_id IN (SELECT id FROM receipts WHERE logical_key = ${logicalKeyFor(request)})`;
    await sql`DELETE FROM receipts WHERE logical_key = ${logicalKeyFor(request)}`;
    await dropPrices(s);
  }
});

test("a stored-but-empty answer is still reused after its receipt ages — pruning is the only re-buy trigger", async () => {
  const s = `retention-empty-${tag()}`;
  const request = { service: s, purpose: "invariant_test", identity: { empty: tag() } };
  const [seeded] = await sql<{ id: number }[]>`
    INSERT INTO receipts (logical_key, service, purpose, status, request, attempts, updated_at)
    VALUES (${logicalKeyFor(request)}, ${s}, 'invariant_test', 'received', '{}', 1, now() - interval '40 days')
    RETURNING id`;
  let sent = 0;
  const call = async () => { sent += 1; return { response: {}, usage: { prompt_tokens: 1, completion_tokens: 1 } }; };
  const reused = await paidRequest(request, call);
  assert.equal(reused.reused, true, "an empty stored answer reuses, like socialdata's 404s");
  assert.equal(sent, 0);
  await sql`DELETE FROM receipts WHERE id = ${seeded!.id}`;
});

test("retention prunes old completed bodies but not failed/unknown ones, and leaves attempts untouched", async () => {
  const s = `retention-${tag()}`;
  const T = `prune-month-${tag()}`;
  const key = (k: string) => `${T}-${k}`;
  // Month end: the 30-day cutoff reaches inside the current month, which the cap sums.
  const now = new Date("2026-01-31T03:30:00+08:00");
  const seed = async (k: string, status: string, startedAt: Date, settledCny: number | null) => {
    const [r] = await sql<{ id: number }[]>`
      INSERT INTO receipts (logical_key, service, purpose, status, request, attempts, updated_at)
      VALUES (${key(k)}, ${s}, 'invariant_test', ${status}, '{"note":"keep me"}', 1, ${startedAt}) RETURNING id`;
    // reserved_cny not null is what puts an attempt in the cap's sums.
    await sql`INSERT INTO receipt_attempts (receipt_id, attempt, service, status, reserved_cny, settled_cny, usage, error, started_at)
      VALUES (${r!.id}, 1, ${s}, 'failed', ${settledCny}, ${settledCny}, '{"prompt_tokens":1}', 'refusal evidence', ${startedAt})`;
    return r!.id;
  };
  try {
    await seed("completed-old", "completed", new Date("2025-12-20T10:00:00+08:00"), 0.25);
    await seed("received-old", "received", new Date("2025-12-20T11:00:00+08:00"), null);
    await seed("failed-old", "failed", new Date("2025-12-20T12:00:00+08:00"), null);
    await seed("unknown-old", "unknown", new Date("2025-12-20T13:00:00+08:00"), null);
    await seed("completed-month", "completed", new Date("2026-01-15T10:00:00+08:00"), 0.125);

    const pruned = await pruneReceiptBodies(now);
    const rows = await sql<{ request: { note?: string } | null; bodies_pruned: boolean }[]>`
      SELECT request, bodies_pruned FROM receipts WHERE logical_key LIKE ${`${T}-%`} ORDER BY updated_at`;
    assert.deepEqual(rows.map((row) => [row.request?.note ?? null, row.bodies_pruned]), [
      [null, true],        // completed + idle 30 days: bodies leave
      [null, true],        // received + idle 30 days: bodies leave too
      ["keep me", false],  // failed: the refusal evidence stays
      ["keep me", false],  // unknown: awaitingRelease and the backup link stay
      ["keep me", false],  // younger than the cutoff anyway
    ], "only idle received/completed receipts lose their bodies");
    assert.equal(pruned.prunedReceiptBodies, 2);

    // Attempts are untouched: the cost views estimate from usage, refusal alerts read the last error.
    const attempts = await sql<{ usage: unknown; error: string | null }[]>`
      SELECT a.usage, a.error FROM receipt_attempts a JOIN receipts r ON r.id = a.receipt_id
      WHERE r.logical_key LIKE ${`${T}-%`} ORDER BY a.started_at`;
    assert.deepEqual(attempts.map((row) => [row.usage, row.error]),
      Array.from({ length: 5 }, () => [{ prompt_tokens: 1 }, "refusal evidence"]));

    // The month the cap sums is unchanged.
    const spend = await costCapMonthSpend(sql, now);
    assert.equal(Math.round(spend.settledCNY * 1e6) / 1e6, 0.125);
  } finally {
    await sql`DELETE FROM receipt_attempts WHERE receipt_id IN (SELECT id FROM receipts WHERE logical_key LIKE ${`${T}-%`})`;
    await sql`DELETE FROM receipts WHERE logical_key LIKE ${`${T}-%`}`;
  }
});

test("stale recovery waiting on a response transaction preserves its committed answer and attempt", async () => {
  const request = { service: "invariant-recovery-race", purpose: "invariant_test", identity: { race: tag() } };
  const asked = gate();
  const answer = gate();
  let sent = 0;
  const first = paidRequest(request, async () => {
    sent += 1;
    asked.open();
    await answer.promise;
    return { response: { saved: true } };
  });
  await asked.promise;
  const [row] = await sql<{ id: number }[]>`SELECT id FROM receipts WHERE logical_key = ${logicalKeyFor(request)}`;
  await sql`UPDATE receipts SET updated_at = now() - interval '11 minutes' WHERE id = ${row!.id}`;

  // Hold only the attempt row: paidRequest can write its received response, but cannot commit yet.
  const locked = gate();
  const release = gate();
  const blocker = sql.begin(async (tx) => {
    await tx`SELECT id FROM receipt_attempts WHERE receipt_id = ${row!.id} FOR UPDATE`;
    locked.open();
    await release.promise;
  });
  await locked.promise;
  const waitingOn = async (query: string) => {
    for (let i = 0; i < 500; i++) {
      const waiting = await sql`SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE ${query}`;
      if (waiting.length) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`transaction never waited on ${query}`);
  };
  let sweep: Promise<number> | undefined;
  try {
    answer.open();
    await waitingOn("%UPDATE receipt_attempts SET%");
    sweep = markStalePendingReceipts();
    await waitingOn("%UPDATE receipts SET status =%");
  } finally {
    release.open();
    await blocker;
  }
  await first;
  assert.equal(await sweep, 0, "a completed response no longer counts as stale pending");
  const again = await paidRequest(request, async () => {
    sent += 1;
    return { response: { saved: false } };
  });
  assert.equal(sent, 1);
  assert.equal(again.reused, true);
  assert.deepEqual(again.response, { saved: true });
  const [attempt] = await sql<{ status: string }[]>`SELECT status FROM receipt_attempts WHERE receipt_id = ${row!.id}`;
  assert.equal(attempt!.status, "received");
});

test("a fully received non-object model response is unusable output, not an unknown paid outcome", async () => {
  const malformed = await stub(() => null);
  const original = process.env.DEEPSEEK_BASE_URL;
  const subject = `malformed-${tag()}`;
  process.env.DEEPSEEK_BASE_URL = `${malformed.url}/v1`;
  try {
    await assert.rejects(ask(subject), ModelOutputError);
    const [r] = await sql`SELECT status,response FROM receipts WHERE subject=${subject}`;
    assert.equal(r!.status, "failed");
    assert.equal(r!.response.unparsable, "null", "the received provider payload remains inspectable");
    assert.equal(malformed.hits(), 1);
  } finally {
    process.env.DEEPSEEK_BASE_URL = original;
    await malformed.close();
  }
});

test("a complete structure missing only its outer brace is reused without changing the paid answer", async () => {
  const data = { scope: "single", category: null, tags: [], subjects: [],
    fact: { title: "交付时间公布", evidence: "即日起交付", conditions: [{ quote: "仅限指定地区" }] } };
  const missingBrace = JSON.stringify(data).slice(0, -1);
  let content = missingBrace, finish = "stop";
  const service = await stub(() => ({ choices: [{ message: { content }, finish_reason: finish }], usage }));
  const original = process.env.DEEPSEEK_BASE_URL;
  process.env.DEEPSEEK_BASE_URL = `${service.url}/v1`;
  const request = (purpose = "structure_article") => ({
    model: "deepseek-flash", purpose, subject: tag(), promptVersion: "t1", system: "s", user: tag(), schema: StructureSchema,
  });
  try {
    const opts = request();
    const first = await chatJson(opts);
    assert.deepEqual(first.data, data);
    assert.equal((await chatJson(opts)).reused, true);
    assert.equal(service.hits(), 1);
    const [saved] = await sql`SELECT response, attempts FROM receipts WHERE id = ${first.receiptId}`;
    assert.equal(saved!.attempts, 1);
    assert.equal(saved!.response.choices[0].message.content, missingBrace);

    await assert.rejects(chatJson(request("other_step")), ModelOutputError);
    finish = "length";
    await assert.rejects(chatJson(request()), /finish_reason=length/);
    finish = "stop";
    for (content of [missingBrace.slice(0, -1), missingBrace + " partial", missingBrace.replace('"tags":[],', ''),
      missingBrace.replace('"single"', '"invalid"'), missingBrace.slice(0, -8)]) {
      await assert.rejects(chatJson(request()), ModelOutputError);
    }
  } finally {
    process.env.DEEPSEEK_BASE_URL = original;
    await service.close();
  }
});

test("an answer cut off at the output limit is a failed paid answer that says so", async () => {
  const cut = await stub(() => ({ id: "stub-cut", choices: [{ message: { content: "" }, finish_reason: "length" }], usage }));
  const original = process.env.DEEPSEEK_BASE_URL;
  const subject = `length-${tag()}`;
  process.env.DEEPSEEK_BASE_URL = `${cut.url}/v1`;
  try {
    await assert.rejects(
      chatJson({ model: "deepseek-flash-think", purpose: "invariant_test", subject, promptVersion: "t1", system: "s", user: `input ${subject}`, schema: z.object({ ok: z.boolean() }) }),
      (error: unknown) => error instanceof ModelOutputError && /finish_reason=length/.test(error.message));
    const [r] = await sql`SELECT status, error FROM receipts WHERE subject=${subject}`;
    assert.equal(r!.status, "failed");
    assert.match(r!.error, /finish_reason=length/);
  } finally {
    process.env.DEEPSEEK_BASE_URL = original;
    await cut.close();
  }
});

test("retries of unusable answers stop at the budget, and every request sent is counted", async () => {
  answer = () => "sorry, not json";
  const subject = `budget-${tag()}`;
  // Leave room for exactly two more requests in every window.
  const [c] = await sql<{ minute: number; hour: number; day: number }[]>`
    SELECT count(*) FILTER (WHERE started_at > now() - interval '1 minute')::int AS minute,
           count(*) FILTER (WHERE started_at > now() - interval '1 hour')::int AS hour,
           count(*)::int AS day
    FROM receipt_attempts WHERE service = 'deepseek' AND origin = 'live' AND started_at > now() - interval '1 day'`;
  await sql`UPDATE budgets SET per_minute = ${c!.minute + 2}, per_hour = ${c!.hour + 2}, per_day = ${c!.day + 2} WHERE service = 'deepseek'`;

  const before = provider.hits();
  const outcomes: string[] = [];
  for (let i = 0; i < 5; i++) {
    // What a job retry does: the same logical request again.
    await ask(subject).then(
      () => outcomes.push("ok"),
      (error: unknown) => outcomes.push(error instanceof ModelOutputError ? "unusable" : error instanceof BudgetExceededError ? "budget" : String(error)),
    );
  }
  assert.equal(provider.hits() - before, 2, "requests sent");
  assert.deepEqual(outcomes, ["unusable", "unusable", "budget", "budget", "budget"]);
  const attempts = await sql<{ status: string; tokens: number }[]>`
    SELECT a.status, (a.usage->>'total_tokens')::int AS tokens
    FROM receipt_attempts a JOIN receipts r ON r.id = a.receipt_id WHERE r.subject = ${subject} ORDER BY a.attempt`;
  assert.deepEqual(attempts.map((a) => a.tokens), [100, 100], "each attempt keeps its own usage");
});

// Failure mode: two workers can both see the last budget slot before either saves its attempt.
test("concurrent distinct requests cannot both spend the last service budget slot", async () => {
  const service = `invariant-concurrent-budget-${tag()}`;
  await sql`INSERT INTO budgets (service, per_minute, per_hour, per_day) VALUES (${service}, 1, 100, 100)`;
  const locked = gate();
  const release = gate();
  const blocker = sql.begin(async (tx) => {
    // Reads still run, but an attempt cannot commit until both workers reach a database lock.
    await tx`LOCK TABLE receipt_attempts IN SHARE MODE`;
    locked.open();
    await release.promise;
  });
  await locked.promise;
  let sent = 0;
  const send = async () => { sent += 1; return { response: { ok: true } }; };
  const outcomes: Promise<PromiseSettledResult<unknown>>[] = [];
  const request = (identity: string) => {
    outcomes.push(paidRequest({ service, purpose: "invariant_test", identity }, send).then(
      (value) => ({ status: "fulfilled" as const, value }),
      (reason: unknown) => ({ status: "rejected" as const, reason }),
    ));
  };
  const waitForBlocked = async (count: number) => {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const rows = await sql`SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND state = 'active'`;
      if (rows.length === count) return;
      assert.ok(Date.now() < deadline, `expected ${count} requests at the database barrier, saw ${rows.length}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  try {
    request("first");
    await waitForBlocked(1);
    request("second");
    await waitForBlocked(2);
  } finally {
    release.open();
    await blocker;
  }
  const results = await Promise.all(outcomes);
  assert.equal(sent, 1, "only one request may reach the paid provider");
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.ok(results.some((r) => r.status === "rejected" && r.reason instanceof BudgetExceededError));
  const [attempts] = await sql<{ count: number }[]>`SELECT count(*) FROM receipt_attempts WHERE service = ${service}`;
  assert.equal(attempts!.count, 1, "the refused request must not reserve another paid attempt");
});

// Failure modes: checking only the shortest window loses sustained-spend limits; counting expired
// attempts never restores the allowance. Exercise each longer window without exhausting the others.
for (const window of [
  { name: "hour", insideMs: 2 * 60_000, expiredMs: 61 * 60_000, perHour: 1, perDay: 100 },
  { name: "day", insideMs: 2 * 3_600_000, expiredMs: 25 * 3_600_000, perHour: 100, perDay: 1 },
]) test(`the ${window.name} budget independently refuses a paid request until its attempt expires`, async () => {
  const service = `invariant-${window.name}-budget-${tag()}`;
  await sql`INSERT INTO budgets (service, per_minute, per_hour, per_day)
    VALUES (${service}, 100, ${window.perHour}, ${window.perDay})`;
  let sent = 0;
  const send = async () => { sent += 1; return { response: { ok: true } }; };
  const first = await paidRequest({ service, purpose: "invariant_test", identity: "first" }, send);
  await sql`UPDATE receipt_attempts SET started_at = ${new Date(Date.now() - window.insideMs)} WHERE receipt_id = ${first.receiptId}`;

  const next = { service, purpose: "invariant_test", identity: "next" };
  await assert.rejects(paidRequest(next, send), BudgetExceededError);
  assert.equal(sent, 1, "the exhausted window prevents sending, even when the other windows have room");

  await sql`UPDATE receipt_attempts SET started_at = ${new Date(Date.now() - window.expiredMs)} WHERE receipt_id = ${first.receiptId}`;
  const resumed = await paidRequest(next, send);
  assert.equal(resumed.reused, false);
  assert.equal(sent, 2, "an expired attempt no longer consumes the service allowance");
});

test("with the valve off nothing is sent", async () => {
  config.modelCallsEnabled = false;
  try {
    const before = provider.hits();
    await assert.rejects(ask(`valve-${tag()}`), /disabled/);
    assert.equal(provider.hits(), before);
    process.env.DASHSCOPE_API_KEY = "test-key";
    assert.equal(embeddingsAvailable(), false);
  } finally {
    config.modelCallsEnabled = true;
    delete process.env.DASHSCOPE_API_KEY;
  }
});

test("an unknown outcome is released automatically once, so a lost answer costs at most one repeat", async () => {
  // A service without a budget row: the budget tests above may have used up deepseek's.
  const req = { service: "invariant-unbudgeted", purpose: "invariant_test", subject: `lost-${tag()}`, identity: { lost: tag() } };
  let sent = 0;
  const lost = () => {
    sent += 1;
    return Promise.reject(new Error("socket hang up after sending"));
  };
  const status = async () => (await sql<{ status: string }[]>`SELECT status FROM receipts WHERE subject = ${req.subject}`)[0]!.status;
  const age = () => sql`UPDATE receipts SET updated_at = now() - interval '31 minutes' WHERE subject = ${req.subject}`;

  await assert.rejects(paidRequest(req, lost));
  assert.equal(await status(), "unknown");
  await autoReleaseUnknownReceipts();
  assert.equal(await status(), "unknown", "not within half an hour");

  await age();
  await autoReleaseUnknownReceipts();
  assert.equal(await status(), "failed");
  await assert.rejects(paidRequest(req, lost));
  assert.equal(sent, 2, "one repeat after the release");

  await age();
  await autoReleaseUnknownReceipts();
  assert.equal(await status(), "unknown", "a second loss waits for the admin");
  await assert.rejects(paidRequest(req, lost), ReceiptUnknownError);
  assert.equal(sent, 2);
});

// The classification the alert layer already uses: a TPM/RPM throttle may pass; an account, spending or
// access refusal stops new calls, because the same request would be refused again in a minute.
test("a throttle is not a spent account: only an access or billing refusal stops calls", () => {
  const throttle = (body: string) => assert.throws(
    () => assertAccepted("dashscope", 429, body),
    (error: unknown) => error instanceof ProviderRejectedError && error.retryable && !error.accessRefused,
  );
  throttle('{"code":"Throttling.AllocationQuota","message":"Allocated quota exceeded"}');
  throttle('{"error":{"code":"insufficient_quota","message":"You exceeded your current quota, please check your plan and billing details."}}');
  const refused = (body: string) => assert.throws(
    () => assertAccepted("dashscope", 429, body),
    (error: unknown) => error instanceof ProviderRejectedError && error.accessRefused,
  );
  refused('{"code":"CommodityNotPurchased","message":"product not purchased"}');
  refused('{"type":"error","error":{"type":"GoUsageLimitError","message":"Go plan usage limit reached"}}');
  refused('{"error":{"message":"insufficient balance"}}');
});

test("an access refusal stops new calls until the cooldown, and a real answer releases the stop", async () => {
  const service = `invariant-stop-${tag()}`;
  let sent = 0;
  const refuse = async () => {
    sent += 1;
    assertAccepted(service, 402, '{"error":{"message":"insufficient balance"}}');
    return { response: null };
  };
  try {
    await assert.rejects(paidRequest({ service, purpose: "invariant_test", identity: "first" }, refuse), ProviderRejectedError);
    assert.equal(sent, 1);
    const [stop] = await sql<{ value: { until: string } }[]>`SELECT value FROM settings WHERE key = ${providerStopKey(service)}`;
    assert.ok(stop, "the refusal records a stop");
    // The attempt keeps the provider's own words, so the refused-provider alert classifies it the same way.
    const [attempt] = await sql<{ error: string }[]>`SELECT error FROM receipt_attempts WHERE service = ${service} ORDER BY id DESC LIMIT 1`;
    assert.match(attempt!.error, /insufficient balance/);

    // The next logical request is stopped before it is sent.
    await assert.rejects(paidRequest({ service, purpose: "invariant_test", identity: "second" }, refuse), BudgetExceededError);
    assert.equal(sent, 1, "no request reaches the provider while the stop holds");

    // A stop, not a verdict: once the cooldown runs out a probe is allowed.
    await sql`UPDATE settings SET value = jsonb_build_object('until', ${new Date(Date.now() - 1000).toISOString()}::text) WHERE key = ${providerStopKey(service)}`;
    const ok = await paidRequest({ service, purpose: "invariant_test", identity: "third" }, async () => { sent += 1; return { response: { ok: true } }; });
    assert.ok(ok.receiptId);
    assert.equal(sent, 2, "calls resume after the cooldown");
    assert.equal((await sql`SELECT 1 FROM settings WHERE key = ${providerStopKey(service)}`).length, 0, "a received answer releases the stop");
  } finally {
    await sql`DELETE FROM receipts WHERE service = ${service}`;
    await sql`DELETE FROM settings WHERE key = ${providerStopKey(service)}`;
  }
});

test("a TPM throttle does not stop the service", async () => {
  const service = `invariant-throttle-${tag()}`;
  let sent = 0;
  try {
    await assert.rejects(paidRequest({ service, purpose: "invariant_test", identity: "throttle" }, async () => {
      sent += 1;
      assertAccepted(service, 429, '{"code":"Throttling.AllocationQuota","message":"Allocated quota exceeded"}');
      return { response: null };
    }), ProviderRejectedError);
    assert.equal(sent, 1);
    assert.equal((await sql`SELECT 1 FROM settings WHERE key = ${providerStopKey(service)}`).length, 0, "a temporary throttle leaves the service callable");
  } finally {
    await sql`DELETE FROM receipts WHERE service = ${service}`;
  }
});
test("a resource-level 403 (a private account) stops nothing", async () => {
  const service = `invariant-private-${tag()}`;
  try {
    await assert.rejects(paidRequest({ service, purpose: "invariant_test", identity: "private" }, async () => {
      assertAccepted(service, 403, '{"error":{"message":"Forbidden: user privacy settings"}}');
      return { response: null };
    }), ProviderRejectedError);
    assert.equal((await sql`SELECT 1 FROM settings WHERE key = ${providerStopKey(service)}`).length, 0, "one private resource does not stop the service");
  } finally {
    await sql`DELETE FROM receipts WHERE service = ${service}`;
  }
});

test("one model's spent quota stops that model, not the service's other models", async () => {
  // dashscope's free quota is per model: the refused-provider alert is per model too (operations/alerts.ts).
  const vision = `vision-${tag()}`;
  const text = `text-${tag()}`;
  try {
    await assert.rejects(paidRequest({ service: "dashscope", model: vision, purpose: "invariant_test", identity: "vision" }, async () => {
      assertAccepted("dashscope", 429, '{"code":"Throttling.AllocationQuota","message":"Free allocated quota exceeded."}');
      return { response: null };
    }), ProviderRejectedError);
    assert.equal((await sql`SELECT 1 FROM settings WHERE key = ${providerStopKey("dashscope", vision)}`).length, 1, "the refused model is stopped");
    let sent = 0;
    await paidRequest({ service: "dashscope", model: text, purpose: "invariant_test", identity: "text" }, async () => { sent += 1; return { response: { ok: true } }; });
    assert.equal(sent, 1, "another model of the same service is still called");
  } finally {
    await sql`DELETE FROM receipts WHERE service = 'dashscope' AND model IN (${vision}, ${text})`;
    await sql`DELETE FROM settings WHERE key = ${providerStopKey("dashscope", vision)}`;
  }
});

test("an answer to a call sent before the refusal does not release the stop", async () => {
  // Concurrent calls: one already in flight may have had the last of the quota and answer after another is refused.
  const service = `invariant-inflight-${tag()}`;
  const held = gate();
  const sent = gate();
  try {
    const early = paidRequest({ service, purpose: "invariant_test", identity: "early" }, async () => { sent.open(); await held.promise; return { response: { ok: true } }; });
    await sent.promise;
    await assert.rejects(paidRequest({ service, purpose: "invariant_test", identity: "refused" }, async () => {
      assertAccepted(service, 402, '{"error":{"message":"insufficient balance"}}');
      return { response: null };
    }), ProviderRejectedError);
    held.open();
    await early;
    assert.equal((await sql`SELECT 1 FROM settings WHERE key = ${providerStopKey(service)}`).length, 1, "the stop holds");
    await assert.rejects(paidRequest({ service, purpose: "invariant_test", identity: "next" }, async () => ({ response: null })), BudgetExceededError);
  } finally {
    await sql`DELETE FROM receipts WHERE service = ${service}`;
    await sql`DELETE FROM settings WHERE key = ${providerStopKey(service)}`;
  }
});

// ---- The monthly cost hard cap (settings cost.hardCap) ----

const setCap = (cap: { monthlyCNY: number; usdCny?: number | null } | null) => cap
  ? sql`INSERT INTO settings (key, value, updated_by) VALUES ('cost.hardCap', ${sql.json(cap as never)}, 'test')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`
  : sql`DELETE FROM settings WHERE key = 'cost.hardCap'`;
const price = (row: { service: string; model?: string; currency?: string; input?: number | null; cached?: number | null; output?: number | null; perRequest?: number | null }) => sql`
  INSERT INTO service_prices (service, model, currency, input_per_mtok, cached_per_mtok, output_per_mtok, per_request)
  VALUES (${row.service}, ${row.model ?? ""}, ${row.currency ?? "CNY"}, ${row.input ?? null}, ${row.cached ?? null}, ${row.output ?? null}, ${row.perRequest ?? null})
  ON CONFLICT (service, model) DO UPDATE SET currency = EXCLUDED.currency, input_per_mtok = EXCLUDED.input_per_mtok,
    cached_per_mtok = EXCLUDED.cached_per_mtok, output_per_mtok = EXCLUDED.output_per_mtok, per_request = EXCLUDED.per_request`;
const dropPrices = (...services: string[]) => sql`DELETE FROM service_prices WHERE service IN ${sql(services)}`;
/** The attempts of the cap tests: cleared first, so each test has the month to itself. */
const clearCapSpend = () => sql`DELETE FROM receipts WHERE service LIKE 'cap-%' OR subject LIKE 'cap-model-%'`;
const attemptsOf = async (key: string) => (await sql<{ reserved_cny: number | null; settled_cny: number | null; status: string }[]>`
  SELECT a.reserved_cny, a.settled_cny, a.status FROM receipt_attempts a JOIN receipts r ON r.id = a.receipt_id
  WHERE r.logical_key = ${key} ORDER BY a.id`).map((row) => ({ ...row }));
const spend = async () => { const m = await costCapMonthSpend(); return [m.settledCNY, m.reservedCNY]; };
const refusedByCap = (window: string) => (error: unknown) => error instanceof BudgetExceededError && error.window === window;

test("pace uses whole Beijing days, keeps headroom for core work and returns to normal in the new month", () => {
  const period = { start: beijingAt("2026-12-01", "00:00"), end: beijingAt("2027-01-01", "00:00") };
  const pace = (total: number, recent = [60, 61, 61]) => assessPace(beijingAt("2026-12-16", "00:00"), 2000,
    { ...period, settledCNY: total - 10, reservedCNY: 10 }, recent, false);
  assert.equal(pace(900).conserve, false);
  assert.equal(pace(900, [61, 61, 61]).conserve, true);
  assert.equal(pace(910).conserve, true);
  assert.equal(pace(1118).dailyCNY, 52);
  assert.equal(pace(1118).tight, true);
  assert.equal(pace(1900).coreOnly, true);
  assert.equal(pace(1950).emergency, true);
  assert.equal(pace(1990).dailyCNY, 0);
  assert.equal(assessPace(period.start, 2000, { ...period, settledCNY: 0, reservedCNY: 0 }, [], false).dailyCNY, 60);
  assert.equal(assessPace(period.start, 1000, { ...period, settledCNY: 0, reservedCNY: 0 }, [], false).tight, false);
});

test("at least 2.5% is left for core work without relaxing the earlier fixed ceilings", () => {
  assert.deepEqual(spendLimits(1500), { auxiliary: 1462.5, collection: 1462.5, coreReserve: 37.5 });
  assert.deepEqual(spendLimits(1800), { auxiliary: 1755, collection: 1755, coreReserve: 45 });
  assert.deepEqual(spendLimits(1950), { auxiliary: 1900, collection: 1901.25, coreReserve: 48.75 });
  assert.deepEqual(spendLimits(2000), { auxiliary: 1900, collection: 1950, coreReserve: 50 });
  assert.deepEqual(spendLimits(3000), { auxiliary: 1900, collection: 1950, coreReserve: 1050 });
  assert.equal(spendLimits(0.01).collection, 0.00975);
  assert.equal(spendLimits(0.000001).collection, 0);
  assert.equal(spendLimits(0.000041).collection, 0.000039);
});

test("the reserve alone does not trigger conservation at month start and reservations do count towards both lines", () => {
  const start = beijingAt("2026-11-01", "00:00"), end = beijingAt("2026-12-01", "00:00");
  const pace = (cap: number, settledCNY = 0, reservedCNY = 0) =>
    assessPace(start, cap, { start, end, settledCNY, reservedCNY }, [], false);
  assert.equal(pace(1500).target, 1500);
  assert.equal(pace(1500, 1462, 0.499999).emergency, false);
  assert.equal(pace(1500, 1462, 0.5).emergency, true);
  assert.equal(pace(1800).conserve, false);
  assert.equal(pace(1800).dailyCNY, 58.5);
  assert.equal(pace(1800).target, 1800);
  assert.equal(pace(1800, 1754, 1).emergency, true);
  assert.equal(pace(1950, 1899, 1).coreOnly, true);
  assert.equal(pace(1950, 1899, 1).emergency, false);
  assert.equal(pace(1950, 1900, 1.25).emergency, true);
});

test("a confirmed adjustment credits earlier settlements once, never the opening or a reserved call", async () => {
  const service = `cap-reconcile-${tag()}`;
  await clearCapSpend();
  await setCap({ monthlyCNY: 10 });
  await price({ service, perRequest: 6 });
  const req = (k: number) => ({ service, purpose: "score_article", identity: { k }, costBound: PER_REQUEST });
  const send = async () => ({ response: { ok: true } });
  try {
    await paidRequest(req(1), send);
    const [clock] = await sql<{ now: Date }[]>`SELECT now() AS now`;
    const now = clock!.now;
    const credit = { month: beijingDate(now).slice(0, 7), through: now.toISOString(), grossCNY: 6, cny: 2 };
    await sql`INSERT INTO settings (key, value) VALUES ('cost.hardCap.reconciliation', ${sql.json(credit)})`;
    assert.deepEqual(await spend(), [4, 0]);
    await paidRequest(req(2), send);
    assert.deepEqual(await spend(), [10, 0]);
    await assert.rejects(paidRequest(req(3), send), refusedByCap("month"));
    const month = await costCapMonthSpend();
    assert.equal((await costCapMonthSpend(sql, month.end)).creditCNY, 0);
    await sql`UPDATE settings SET value = ${sql.json({ ...credit, grossCNY: 12 })} WHERE key = 'cost.hardCap.reconciliation'`;
    assert.deepEqual(await spend(), [12, 0], "later charges cannot satisfy an earlier reconciliation");
  } finally {
    await sql`DELETE FROM settings WHERE key = 'cost.hardCap.reconciliation'`;
    await setCap(null);
    await clearCapSpend();
    await dropPrices(service);
  }
});

for (const [monthlyCNY, collection, core] of [[1500, 1462.5, 37.5], [1800, 1755, 45], [1950, 1901.25, 48.75], [1.000001, 0.975, 0.025001]] as const)
test(`paid collection cannot use the final core allowance of the ¥${monthlyCNY} cap`, async () => {
  const service = `cap-low-${tag()}`;
  await clearCapSpend();
  await setCap({ monthlyCNY });
  await price({ service, perRequest: collection });
  const request = (purpose: string) => ({ service, purpose, identity: { purpose }, costBound: PER_REQUEST });
  try {
    await paidRequest(request("source_listing"), async () => {
      assert.deepEqual(await spend(), [0, collection]);
      await price({ service, perRequest: 0.000001 });
      for (const purpose of ["source_fetch", "mp_history", "body_fallback", "eval_story_digest", "eval_relation_pair", "story_digest", "translate_body", "product_node", "unclassified"]) {
        await assert.rejects(paidRequest(request(purpose), async () => assert.fail("using core reserve")), refusedByCap("priority"));
      }
      for (const purpose of ["score_article", "group_article", "prefilter_article"]) {
        await assert.rejects(asAuxiliary(async () => {
          await Promise.resolve();
          return paidRequest(request(purpose), async () => assert.fail("queued backfill spent reserve"));
        }), refusedByCap("priority"));
        await assert.rejects(paidRequest({ ...request(purpose), workload: "auxiliary" }, async () => assert.fail("evaluation spent reserve")), refusedByCap("priority"));
      }
      return { response: {} };
    });
    await price({ service, perRequest: core });
    await paidRequest(request("score_article"), async () => ({ response: {} }));
    await assert.rejects(paidRequest(request("report_daily"), async () => assert.fail("over budget")), refusedByCap("month"));
    assert.deepEqual(await spend(), [monthlyCNY, 0]);
  } finally {
    await setCap(null);
    await clearCapSpend();
    await dropPrices(service);
  }
});

test("paid lookups yield to ongoing reporting, then the hard cap applies even to reports", async () => {
  const service = `cap-priority-${tag()}`;
  await clearCapSpend();
  await setCap({ monthlyCNY: 2000 });
  await price({ service, perRequest: 1900 });
  const req = (purpose: string, k: number) => ({ service, purpose, identity: { k }, costBound: PER_REQUEST });
  const send = async () => ({ response: { ok: true } });
  try {
    await paidRequest(req("score_article", 1), send);
    await price({ service, perRequest: 50 });
    await assert.rejects(paidRequest(req("x_rename_check", 2), send), refusedByCap("priority"));
    await paidRequest(req("mp_history", 3), send);
    await assert.rejects(paidRequest(req("source_listing", 4), send), refusedByCap("priority"));
    await paidRequest(req("report_daily", 5), send);
    await assert.rejects(paidRequest(req("report_daily", 6), send), refusedByCap("month"));
    assert.deepEqual(await spend(), [2000, 0]);
  } finally {
    await setCap(null);
    await clearCapSpend();
    await dropPrices(service);
  }
});

test("the cost cap reserves the most a request can cost before sending and settles it to what it cost", async () => {
  const T = tag();
  const tokens = `cap-tokens-${T}`, each = `cap-each-${T}`;
  await price({ service: tokens, model: "m", input: 2, cached: 0.2, output: 8 });
  await price({ service: each, perRequest: 0.5 });
  await setCap({ monthlyCNY: 10 });
  await clearCapSpend();
  try {
    const byTokens = { service: tokens, model: "m", purpose: "invariant_test", identity: { t: T, k: 1 }, costBound: { inputTokens: 1_000_000, maxOutputTokens: 250_000 } };
    await paidRequest(byTokens, async () => ({ response: { ok: true }, usage: { prompt_tokens: 200_000, completion_tokens: 50_000 } }));
    // A million input tokens at ¥2 and 250k output tokens at ¥8 reserve ¥4; 200k and 50k settle to ¥0.80.
    assert.deepEqual(await attemptsOf(logicalKeyFor(byTokens)), [{ reserved_cny: 4, settled_cny: 0.8, status: "received" }]);

    const perRequest = { service: each, purpose: "invariant_test", identity: { t: T, k: 2 }, costBound: PER_REQUEST };
    await paidRequest(perRequest, async () => ({ response: { ok: true }, cost: { amount: 0.014, currency: "CNY", basis: "estimated" } }));
    assert.deepEqual(await attemptsOf(logicalKeyFor(perRequest)), [{ reserved_cny: 0.5, settled_cny: 0.014, status: "received" }]);
    assert.deepEqual(await spend(), [0.814, 0]);
  } finally {
    await setCap(null);
    await clearCapSpend();
    await dropPrices(tokens, each);
  }
});

test("services running at the same time share one monthly allowance: the last of it is taken once", async () => {
  const T = tag();
  const a = `cap-race-a-${T}`, b = `cap-race-b-${T}`;
  await price({ service: a, input: 1, output: 0 });
  await price({ service: b, input: 1, output: 0 });
  await setCap({ monthlyCNY: 1 });
  await clearCapSpend();
  try {
    // The first is held in flight (its reservation committed) until the second has been answered.
    const entered = gate<void>(), release = gate<void>();
    const sent: string[] = [];
    const first = paidRequest({ service: a, purpose: "score_article", identity: { t: T, k: 1 }, costBound: { inputTokens: 600_000, maxOutputTokens: 0 } }, async () => {
      sent.push(a);
      entered.open();
      await release.promise;
      return { response: { ok: true }, usage: { prompt_tokens: 100_000, completion_tokens: 0 } };
    });
    await entered.promise;
    // Each would reserve ¥0.60 of the ¥1.00: while the first holds its ¥0.60, the second is refused before it is sent.
    await assert.rejects(paidRequest({ service: b, purpose: "score_article", identity: { t: T, k: 2 }, costBound: { inputTokens: 600_000, maxOutputTokens: 0 } }, async () => {
      sent.push(b);
      return { response: { ok: true }, usage: { prompt_tokens: 100_000, completion_tokens: 0 } };
    }), refusedByCap("month"));
    assert.deepEqual(sent, [a]);
    assert.deepEqual(await spend(), [0, 0.6]);
    release.open();
    assert.equal((await first).reused, false);
    // The first settled at its usage, so ¥0.90 of the allowance is back. An answer that reports no
    // usage is not guessed below its bound: it settles at what it reserved.
    const next = { service: a, purpose: "score_article", identity: { t: T, k: "next" }, costBound: { inputTokens: 900_000, maxOutputTokens: 0 } };
    assert.equal((await paidRequest(next, async () => ({ response: { ok: true } }))).reused, false);
    assert.deepEqual(await attemptsOf(logicalKeyFor(next)), [{ reserved_cny: 0.9, settled_cny: 0.9, status: "received" }]);
    assert.deepEqual(await spend(), [1, 0]);
  } finally {
    await setCap(null);
    await clearCapSpend();
    await dropPrices(a, b);
  }
});

test("a request the cap refuses is never sent; one the provider turns away gives its reservation back", async () => {
  const T = tag();
  const s = `cap-refuse-${T}`;
  await price({ service: s, input: 1, output: 0 });
  await setCap({ monthlyCNY: 1 });
  await sql`DELETE FROM settings WHERE key = ${HARD_CAP_REFUSED_KEY}`;
  try {
    const request = (k: string, tokens: number) => ({ service: s, purpose: "score_article", identity: { t: T, k }, costBound: { inputTokens: tokens, maxOutputTokens: 0 } });
    await paidRequest(request("spent", 900_000), async () => ({ response: {}, usage: { prompt_tokens: 900_000 } }));
    let sends = 0;
    await assert.rejects(paidRequest(request("too-big", 200_000), async () => { sends += 1; return { response: {} }; }), refusedByCap("month"));
    assert.equal(sends, 0);
    // One that fits is sent. The provider turning it away means it is not billed: its ¥0.10 returns.
    await assert.rejects(paidRequest(request("turned-away", 100_000), async () => {
      sends += 1;
      throw new ProviderRejectedError("stub HTTP 429: rate limited", 429, true);
    }), ProviderRejectedError);
    assert.equal(sends, 1);
    // The retry of the same request reserves again (a second attempt of the same receipt) and goes through.
    await paidRequest(request("turned-away", 100_000), async () => ({ response: {}, usage: { prompt_tokens: 100_000 } }));
    assert.deepEqual(await attemptsOf(logicalKeyFor(request("turned-away", 0))), [
      { reserved_cny: 0.1, settled_cny: 0, status: "failed" },
      { reserved_cny: 0.1, settled_cny: 0.1, status: "received" },
    ]);
    assert.deepEqual(await spend(), [1, 0]);
    // What the cap refused is noted for the alert layer, and asks for a re-check in an hour like a spent day.
    const [note] = await sql<{ value: CostCapRefusal }[]>`SELECT value FROM settings WHERE key = ${HARD_CAP_REFUSED_KEY}`;
    assert.equal([note.value.month, note.value.refusals, note.value.reasons.month, note.value.services[s]].join(" "), `${beijingDate(new Date()).slice(0, 7)} 1 1 1`);
    await assert.rejects(paidRequest(request("still-full", 100_000), async () => ({ response: {} })), (error: unknown) => error instanceof BudgetExceededError && error.retryAfterSeconds === 3600);
  } finally {
    await setCap(null);
    await sql`DELETE FROM settings WHERE key = ${HARD_CAP_REFUSED_KEY}`;
    await clearCapSpend();
    await dropPrices(s);
  }
});

test("an unknown outcome keeps its reservation, and a reused answer is not charged again", async () => {
  const T = tag();
  const s = `cap-unknown-${T}`;
  await price({ service: s, input: 1, output: 0 });
  await setCap({ monthlyCNY: 1 });
  await clearCapSpend();
  try {
    const request = { service: s, purpose: "invariant_test", identity: { t: T }, costBound: { inputTokens: 600_000, maxOutputTokens: 0 } };
    await assert.rejects(paidRequest(request, async () => { throw new Error("timeout"); }), ReceiptUnknownError);
    assert.deepEqual(await attemptsOf(logicalKeyFor(request)), [{ reserved_cny: 0.6, settled_cny: null, status: "unknown" }]);
    assert.deepEqual(await spend(), [0, 0.6]);
    // Released for a retry, it stays charged: it may have been billed. The retry has to reserve again.
    const [receipt] = await sql<{ id: number }[]>`SELECT id FROM receipts WHERE logical_key = ${logicalKeyFor(request)}`;
    await releaseUnknownReceipt(sql, receipt!.id, "released");
    assert.deepEqual(await spend(), [0, 0.6]);
    let sends = 0;
    await assert.rejects(paidRequest(request, async () => { sends += 1; return { response: {} }; }), refusedByCap("month"));
    assert.equal(sends, 0);

    const ok = { service: s, purpose: "invariant_test", identity: { t: T, k: "ok" }, costBound: { inputTokens: 300_000, maxOutputTokens: 0 } };
    await paidRequest(ok, async () => ({ response: { ok: true }, usage: { prompt_tokens: 50_000 } }));
    const before = await spend();
    // A second ask for the same answer reuses it: nothing sent, nothing reserved, nothing charged.
    assert.equal((await paidRequest(ok, async () => { throw new Error("must not be sent"); })).reused, true);
    assert.deepEqual(await spend(), before);
    assert.equal((await attemptsOf(logicalKeyFor(ok))).length, 1);
  } finally {
    await setCap(null);
    await clearCapSpend();
    await dropPrices(s);
  }
});

test("the allowance is the Beijing calendar month a request starts in", async () => {
  const T = tag();
  const s = `cap-month-${T}`;
  await price({ service: s, input: 1, output: 0 });
  await setCap({ monthlyCNY: 1 });
  await clearCapSpend();
  try {
    const { start } = await costCapMonthSpend();
    // Started in the last second of the previous month, answered after: it settles into that month.
    const late = { service: s, purpose: "invariant_test", identity: { t: T, k: "late" }, costBound: { inputTokens: 900_000, maxOutputTokens: 0 } };
    await paidRequest(late, async () => {
      await sql`UPDATE receipt_attempts SET started_at = ${new Date(+start - 1000)} WHERE status = 'pending' AND reserved_cny IS NOT NULL`;
      return { response: {}, usage: { prompt_tokens: 900_000 } };
    });
    assert.deepEqual(await attemptsOf(logicalKeyFor(late)), [{ reserved_cny: 0.9, settled_cny: 0.9, status: "received" }]);
    assert.deepEqual(await spend(), [0, 0]);
    // The new month starts with the whole allowance: a request that needs ¥0.95 of the ¥1.00 goes through.
    await paidRequest({ service: s, purpose: "invariant_test", identity: { t: T, k: "new-month" }, costBound: { inputTokens: 950_000, maxOutputTokens: 0 } }, async () => ({ response: {}, usage: { prompt_tokens: 50_000, completion_tokens: 0 } }));
    assert.deepEqual(await spend(), [0.05, 0]);
  } finally {
    await setCap(null);
    await clearCapSpend();
    await dropPrices(s);
  }
});

test("a call the cap cannot price is not sent, USD needs the entered rate, and with no cap nothing is reserved", async () => {
  const T = tag();
  const usd = `cap-usd-${T}`;
  await price({ service: usd, currency: "USD", perRequest: 0.01 });
  await setCap({ monthlyCNY: 1000 });
  await clearCapSpend();
  await sql`DELETE FROM settings WHERE key = ${HARD_CAP_REFUSED_KEY}`;
  try {
    let sends = 0;
    const call = async () => { sends += 1; return { response: {}, cost: { amount: 0.002, currency: "USD", basis: "estimated" as const } }; };
    const request = { service: usd, purpose: "invariant_test", identity: { t: T }, costBound: PER_REQUEST };
    await assert.rejects(paidRequest(request, call), refusedByCap("rate"));
    await assert.rejects(paidRequest({ service: usd, purpose: "invariant_test", identity: { t: T, k: "no-bound" } }, call), refusedByCap("unpriced"));
    await assert.rejects(paidRequest({ service: `cap-no-price-${T}`, purpose: "invariant_test", identity: { t: T }, costBound: { inputTokens: 10, maxOutputTokens: 10 } }, call), refusedByCap("unpriced"));
    assert.equal(sends, 0);
    const [note] = await sql<{ value: CostCapRefusal }[]>`SELECT value FROM settings WHERE key = ${HARD_CAP_REFUSED_KEY}`;
    assert.deepEqual([note.value.reasons, note.value.refusals], [{ rate: 1, unpriced: 2 }, 3]);

    await setCap({ monthlyCNY: 1000, usdCny: 7.2 });
    await paidRequest(request, call);
    assert.deepEqual(await attemptsOf(logicalKeyFor(request)), [{ reserved_cny: 0.072, settled_cny: 0.0144, status: "received" }]);

    // A call nothing is charged for (a local model, a free tier) needs no price and settles to nothing.
    const free = { service: `cap-free-${T}`, purpose: "invariant_test", identity: { t: T }, costBound: FREE };
    await paidRequest(free, async () => ({ response: {}, cost: { amount: 0.5, currency: "CNY", basis: "estimated" as const } }));
    assert.deepEqual(await attemptsOf(logicalKeyFor(free)), [{ reserved_cny: 0, settled_cny: 0, status: "received" }]);
    assert.deepEqual(await spend(), [0.0144, 0]);
    // Nothing is charged for it, so the cap does not refuse it even once the month is over.
    await setCap({ monthlyCNY: 0.01, usdCny: 7.2 });
    await paidRequest({ service: `cap-free-2-${T}`, purpose: "invariant_test", identity: { t: T }, costBound: FREE }, async () => ({ response: {} }));
    assert.deepEqual(await spend(), [0.0144, 0]);

    await setCap(null);
    const off = { ...request, identity: { t: T, k: "off" } };
    await paidRequest(off, call);
    assert.deepEqual(await attemptsOf(logicalKeyFor(off)), [{ reserved_cny: null, settled_cny: null, status: "received" }]);
    assert.equal(sends, 2);
  } finally {
    await setCap(null);
    await sql`DELETE FROM settings WHERE key = ${HARD_CAP_REFUSED_KEY}`;
    await clearCapSpend();
    await dropPrices(usd);
  }
});

test("the cap reserves peak prices and settles direct DeepSeek usage at the attempt's verified Beijing tariff", async (t) => {
  const service = `cap-direct-${tag()}`;
  await clearCapSpend();
  await price({ service, model: "m", input: 4, cached: 2, output: 6 });
  await setCap({ monthlyCNY: 1_000 });
  t.after(async () => {
    await setCap(null);
    await clearCapSpend();
    await dropPrices(service);
  });
  const cases = [
    ["2026-10-01", "10:00", true, 4], // holiday
    ["2026-10-10", "10:00", true, 8], // adjusted working Saturday
    ["2026-10-24", "10:00", true, 4],
    ["2026-10-26", "09:00", true, 8],
    ["2026-10-26", "12:00", true, 4],
    ["2026-10-26", "14:00", true, 8],
    ["2026-10-26", "18:00", true, 4],
    ["2026-10-26", "18:00", false, 8], // relay
    ["2027-01-02", "00:00", true, 4],
    ["2027-01-31", "10:00", true, 8], // adjusted working Sunday
    ["2027-02-08", "10:00", true, 4],
    ["2028-01-02", "00:00", true, 8], // no verified calendar
  ] as const;
  for (const [day, time, directDeepSeek, settled] of cases) {
    const request = {
      service, model: "m", purpose: "invariant_test", identity: { day, time, directDeepSeek }, directDeepSeek,
      costBound: { inputTokens: 1_500_000, maxOutputTokens: 500_000 },
    };
    const key = logicalKeyFor(request);
    await paidRequest(request, async () => {
      // Pin the persisted start, independent of the database clock when the response arrives.
      await sql`UPDATE receipt_attempts SET started_at = ${beijingAt(day, time)}
        WHERE receipt_id = (SELECT id FROM receipts WHERE logical_key = ${key})`;
      return { response: {}, usage: { prompt_tokens: 1_500_000, prompt_cache_hit_tokens: 500_000, completion_tokens: 500_000 } };
    });
    assert.deepEqual(await attemptsOf(key), [{ reserved_cny: 9, settled_cny: settled, status: "received" }]);
  }
});

test("a model call under the cap reserves by its prompt and output cap, and is not sent without a price", async () => {
  await setCap({ monthlyCNY: 1000 });
  await clearCapSpend();
  // The tests above left deepseek's request-count budget tight; only the cost cap may refuse here.
  const [budget] = await sql<{ per_minute: number; per_hour: number; per_day: number }[]>`SELECT per_minute, per_hour, per_day FROM budgets WHERE service = 'deepseek'`;
  await sql`UPDATE budgets SET per_minute = 100000, per_hour = 100000, per_day = 100000 WHERE service = 'deepseek'`;
  answer = () => '{"ok":true}';
  try {
    const subject = `cap-model-${tag()}`;
    const before = provider.hits();
    await assert.rejects(ask(subject), refusedByCap("unpriced"));
    assert.equal(provider.hits(), before, "not sent while the model has no price");
    await price({ service: "deepseek", model: "deepseek-flash", input: 2, cached: 0.2, output: 8 });
    const { receiptId } = await ask(subject);
    assert.equal(provider.hits() - before, 1);
    const [row] = await sql<{ reserved_cny: number; settled_cny: number }[]>`SELECT reserved_cny, settled_cny FROM receipt_attempts WHERE receipt_id = ${receiptId}`;
    // 1500 output tokens at ¥8 a million, and the short prompt at ¥2: a bound above the 80 + 20 tokens the stub reports.
    assert.ok(row!.reserved_cny > 0.012 && row!.reserved_cny < 0.0122, String(row!.reserved_cny));
    assert.equal(row!.settled_cny, 0.00032);

    // An image inlined as a data URL is covered by its bytes; one the provider would fetch from an
    // address is not bounded by the request, so under the cap it is not sent.
    const parts = (url: string) => [{ type: "text" as const, text: "input" }, { type: "image_url" as const, image_url: { url } }];
    const imageAsk = (url: string) => chatJson({ model: "deepseek-flash", purpose: "invariant_test", subject: `cap-model-${tag()}`, promptVersion: "t1", system: "s", user: parts(url), schema: z.object({ ok: z.boolean() }) });
    const hits = provider.hits();
    await assert.rejects(imageAsk("https://example.com/a.png"), refusedByCap("unpriced"));
    assert.equal(provider.hits(), hits);
    const inline = await imageAsk("data:image/png;base64,iVBORw0KGgo=");
    // Its bytes, plus the fixed minimum any inlined image is billed at least.
    const bytes = Buffer.byteLength(`s\n${JSON.stringify(parts("data:image/png;base64,iVBORw0KGgo="))}`, "utf8") + 64 + 256;
    const [image] = await sql<{ reserved_cny: number }[]>`SELECT reserved_cny FROM receipt_attempts WHERE receipt_id = ${inline.receiptId}`;
    assert.ok(Math.abs(image!.reserved_cny - (bytes * 2 + 1500 * 8) / 1e6) < 1e-6, String(image!.reserved_cny));
  } finally {
    await sql`UPDATE budgets SET per_minute = ${budget!.per_minute}, per_hour = ${budget!.per_hour}, per_day = ${budget!.per_day} WHERE service = 'deepseek'`;
    await setCap(null);
    await clearCapSpend();
    await dropPrices("deepseek");
  }
});

test("a request sent with no cap and answered under one is accounted for from its bound", async () => {
  const T = tag();
  const s = `cap-switched-on-${T}`;
  await price({ service: s, input: 1, output: 0 });
  await setCap(null);
  await clearCapSpend();
  try {
    const request = (k: string) => ({ service: s, purpose: "invariant_test", identity: { t: T, k }, costBound: { inputTokens: 300_000, maxOutputTokens: 0 } });
    // Admitted with no cap (nothing reserved); the cap is switched on while the request is in flight.
    await paidRequest(request("answered"), async () => { await setCap({ monthlyCNY: 1 }); return { response: {}, usage: { prompt_tokens: 50_000, completion_tokens: 0 } }; });
    assert.deepEqual(await attemptsOf(logicalKeyFor(request("answered"))), [{ reserved_cny: 0.3, settled_cny: 0.05, status: "received" }]);
    const unknown = async (k: string) => {
      try {
        await paidRequest(request(k), async () => { await setCap({ monthlyCNY: 1 }); throw new Error("socket hang up"); });
      } catch (error) {
        assert.ok(error instanceof ReceiptUnknownError);
        return error.receiptId;
      }
      throw new Error("expected an unknown outcome");
    };
    await setCap(null);
    const billed = await unknown("billed");
    const notBilled = await unknown("not-billed");
    // Each outcome not known to be unbilled holds what its request could have cost.
    assert.deepEqual(await spend(), [0.05, 0.6]);
    // The operator's finding that the provider did bill leaves it spent; that it did not returns it.
    await releaseUnknownReceipt(sql, billed, "人工核对：供应商已计费但结果未取回", true);
    assert.deepEqual(await spend(), [0.05, 0.6]);
    await releaseUnknownReceipt(sql, notBilled, "人工核对：供应商未计费", false);
    assert.deepEqual(await spend(), [0.05, 0.3]);
  } finally {
    await setCap(null);
    await clearCapSpend();
    await dropPrices(s);
  }
});

test("only a request the provider turned away costs nothing: a 5xx, a timeout answer or a cut-off answer keeps its reservation", async () => {
  const T = tag();
  const s = `cap-turned-away-${T}`;
  await price({ service: s, input: 1, output: 0 });
  await setCap({ monthlyCNY: 1000 });
  await clearCapSpend();
  try {
    const cases: Array<[ProviderRejectedError, number | null]> = [
      [new ProviderRejectedError("stub HTTP 429: rate limited", 429, true), 0],
      [new ProviderRejectedError("stub HTTP 404: no such model", 404, false), 0],
      [new ProviderRejectedError("stub HTTP 400: bad request", 400, false), 0],
      [new ProviderRejectedError("connect failed: ECONNREFUSED", null, true), 0],
      [new ProviderRejectedError("stub HTTP 408: request timeout", 408, true), null],
      [new ProviderRejectedError("stub HTTP 500: internal error", 500, true), null],
      [new ProviderRejectedError("stub HTTP 502: bad gateway", 502, true), null],
      [new ProviderRejectedError("stub finish_reason=content_filter: content_filter", 200, false), null],
    ];
    for (const [error, settled] of cases) {
      const request = { service: s, purpose: "invariant_test", identity: { t: T, message: error.message }, costBound: { inputTokens: 100_000, maxOutputTokens: 0 } };
      await assert.rejects(paidRequest(request, async () => { throw error; }), ProviderRejectedError);
      assert.deepEqual(await attemptsOf(logicalKeyFor(request)), [{ reserved_cny: 0.1, settled_cny: settled, status: "failed" }], error.message);
    }
    // The four turned away gave ¥0.40 back; the other four hold ¥0.40 until someone finds they were not billed.
    assert.deepEqual(await spend(), [0, 0.4]);
  } finally {
    await setCap(null);
    await clearCapSpend();
    await dropPrices(s);
  }
});

test("a request the call vouches was not done is not billed: a vouched-for 500 and 503 give the reservation back, the same answers without the word keep it", async () => {
  const T = tag();
  const s = `cap-reader-${T}`;
  const named = { service: "jina", purpose: "invariant_test", identity: { t: T }, costBound: PER_REQUEST };
  await price({ service: s, perRequest: 0.3 });
  await setCap({ monthlyCNY: 1000 });
  await clearCapSpend();
  try {
    // What assertAccepted raises for a call that vouches, and for one that does not.
    const refused = (status: number, body: string, unbilled: boolean) => {
      try { assertAccepted(s, status, body, unbilled); } catch (error) { return error as ProviderRejectedError; }
      throw new Error("expected a refusal");
    };
    const cases: Array<[ProviderRejectedError, number | null]> = [
      [refused(503, "upstream connect error or disconnect/reset before headers", true), 0],
      [refused(500, "server error", true), 0],
      [refused(429, "rate limited", false), 0],
      // Not vouched for: the same statuses, or a read cut off after it ran, may have been billed.
      [refused(503, "upstream connect error", false), null],
      [refused(504, "gateway timeout", false), null],
      [refused(502, "bad gateway", false), null],
      [new ProviderRejectedError("stub finish_reason=content_filter: content_filter", 200, false, false), null],
    ];
    for (const [error, settled] of cases) {
      const request = { service: s, purpose: "invariant_test", identity: { t: T, message: `${error.message} ${error.unbilled}` }, costBound: PER_REQUEST };
      await assert.rejects(paidRequest(request, async () => { throw error; }), ProviderRejectedError);
      assert.deepEqual(await attemptsOf(logicalKeyFor(request)), [{ reserved_cny: 0.3, settled_cny: settled, status: "failed" }], error.message);
    }
    // The service's name is not the word: a call to jina that nobody vouched for keeps its reservation too.
    await price({ service: "jina", perRequest: 0.3 });
    await assert.rejects(paidRequest(named, async () => { throw new ProviderRejectedError("jina HTTP 503: upstream connect error or disconnect/reset before headers", 503, true); }), ProviderRejectedError);
    assert.deepEqual(await attemptsOf(logicalKeyFor(named)), [{ reserved_cny: 0.3, settled_cny: null, status: "failed" }]);

    // The three released gave ¥0.90 back; the other five hold ¥1.50 until someone finds they were not billed.
    assert.deepEqual(await spend(), [0, 1.5]);
  } finally {
    // Its receipt is under the service's own name, out of clearCapSpend's reach.
    await sql`DELETE FROM receipts WHERE logical_key = ${logicalKeyFor(named)}`;
    await setCap(null);
    await clearCapSpend();
    await dropPrices(s, "jina");
  }
});

test("a token-priced settlement never exceeds the reservation, and stands at it when the answer cannot be priced whole", async () => {
  const T = tag();
  const s = `cap-settle-${T}`;
  await price({ service: s, model: "m", input: 2, cached: 0.2, output: 8 });
  await setCap({ monthlyCNY: 1000 });
  await clearCapSpend();
  try {
    const request = (k: string, tokens: number) => ({ service: s, model: "m", purpose: "invariant_test", identity: { t: T, k }, costBound: { inputTokens: tokens, maxOutputTokens: 0 } });
    const attempt = async (req: ReturnType<typeof request>) => (await attemptsOf(logicalKeyFor(req)))[0];
    const rates = () => sql`UPDATE service_prices SET output_per_mtok = 8, input_per_mtok = 2 WHERE service = ${s}`;
    // For a call with output to pay for, a usage without its output count is not taken as having output nothing.
    await paidRequest({ ...request("no-output-count", 0), costBound: { inputTokens: 100_000, maxOutputTokens: 100_000 } }, async () => ({ response: {}, usage: { prompt_tokens: 1_000 } }));
    // The output rate withdrawn while the request was in flight: the whole reservation stands, not the input alone.
    await paidRequest(request("rate-withdrawn", 100_000), async () => {
      await sql`UPDATE service_prices SET output_per_mtok = NULL WHERE service = ${s}`;
      return { response: {}, usage: { prompt_tokens: 1_000, completion_tokens: 100 } };
    });
    // A rate raised while in flight does not settle above the reservation.
    await rates();
    await paidRequest(request("rate-raised", 1_000), async () => {
      await sql`UPDATE service_prices SET input_per_mtok = 200 WHERE service = ${s}`;
      return { response: {}, usage: { prompt_tokens: 1_000, completion_tokens: 0 } };
    });
    await rates();
    assert.deepEqual(await attempt(request("no-output-count", 0)), { reserved_cny: 1, settled_cny: 1, status: "received" });
    assert.deepEqual(await attempt(request("rate-withdrawn", 0)), { reserved_cny: 0.2, settled_cny: 0.2, status: "received" });
    assert.deepEqual(await attempt(request("rate-raised", 0)), { reserved_cny: 0.002, settled_cny: 0.002, status: "received" });
  } finally {
    await setCap(null);
    await clearCapSpend();
    await dropPrices(s);
  }
});

test("a request that fits the allowance exactly is admitted, and a reservation is stored rounded up to the column's precision", async () => {
  const T = tag();
  const s = `cap-exact-${T}`;
  await price({ service: s, input: 1, output: 0 });
  await setCap({ monthlyCNY: 0.3 });
  await clearCapSpend();
  try {
    const request = (k: string, tokens: number) => ({ service: s, purpose: "score_article", identity: { t: T, k }, costBound: { inputTokens: tokens, maxOutputTokens: 0 } });
    await paidRequest(request("tenth", 100_000), async () => ({ response: {}, usage: { prompt_tokens: 100_000 } }));
    // ¥0.10 settled, then exactly the remaining ¥0.20: 0.1 + 0.2 is not above 0.3.
    await paidRequest(request("fifth", 200_000), async () => ({ response: {}, usage: { prompt_tokens: 0 } }));
    assert.deepEqual(await spend(), [0.3, 0]);
    // A millionth of a yuan more does not fit.
    await assert.rejects(paidRequest(request("one-more", 1), async () => ({ response: {} })), refusedByCap("month"));
  } finally {
    await setCap(null);
    await clearCapSpend();
    await dropPrices(s);
  }
  // Four ten-millionths of a yuan reserve one millionth, not nothing.
  await price({ service: s, input: 0.4 });
  await setCap({ monthlyCNY: 1 });
  try {
    const tiny = { service: s, purpose: "score_article", identity: { t: T, k: "tiny" }, costBound: { inputTokens: 1, maxOutputTokens: 0 } };
    await paidRequest(tiny, async () => ({ response: {}, usage: { prompt_tokens: 1, completion_tokens: 0 } }));
    // A cost below the column's precision is not stored as nothing: it takes the millionth it rounds up to.
    assert.deepEqual(await attemptsOf(logicalKeyFor(tiny)), [{ reserved_cny: 0.000001, settled_cny: 0.000001, status: "received" }]);
  } finally {
    await setCap(null);
    await clearCapSpend();
    await dropPrices(s);
  }
});

test("what nothing is charged for never stands in the month's comparison, and a request that fits a large allowance exactly is admitted", async () => {
  const T = tag();
  const s = `cap-exact-decimals-${T}`;
  await price({ service: s, currency: "USD", input: 10_000.1 });
  await setCap({ monthlyCNY: 79_000.79, usdCny: 7.9 });
  await clearCapSpend();
  try {
    // A million tokens at $10,000.10 a million, at 7.9: ¥79,000.79 to the cent. In a double the product
    // is a hair above, which would refuse a request that fits the allowance exactly.
    const exact = { service: s, purpose: "score_article", identity: { t: T, k: "exact" }, costBound: { inputTokens: 1_000_000, maxOutputTokens: 0 } };
    await paidRequest(exact, async () => ({ response: {}, usage: { prompt_tokens: 1_000_000, completion_tokens: 0 } }));
    assert.deepEqual(await attemptsOf(logicalKeyFor(exact)), [{ reserved_cny: 79_000.79, settled_cny: 79_000.79, status: "received" }]);
    // The allowance is now used to the last millionth, and a free call still goes through.
    await assert.rejects(paidRequest({ service: s, purpose: "score_article", identity: { t: T, k: "more" }, costBound: { inputTokens: 1, maxOutputTokens: 0 } }, async () => ({ response: {} })), refusedByCap("month"));
    await paidRequest({ service: `cap-free-exact-${T}`, purpose: "score_article", identity: { t: T }, costBound: FREE }, async () => ({ response: {} }));
  } finally {
    await setCap(null);
    await clearCapSpend();
    await dropPrices(s);
  }
});

test("a call with no output to pay for is settled by its input count alone, and usage is taken within reason", async () => {
  const T = tag();
  const s = `cap-vectors-${T}`;
  await price({ service: s, model: "v", input: 1, cached: 0.1, output: 2 });
  await setCap({ monthlyCNY: 1000 });
  await clearCapSpend();
  try {
    const request = (k: string, costBound: { inputTokens: number; maxOutputTokens: number }) => ({ service: s, model: "v", purpose: "invariant_test", identity: { t: T, k }, costBound });
    // Embeddings report prompt_tokens and total_tokens only: no output count, and none needed.
    const vectors = { service: s, model: "v", purpose: "embedding", identity: { t: T, k: "vectors" }, costBound: { inputTokens: 30_000, maxOutputTokens: 0 } };
    await paidRequest(vectors, async () => ({ response: {}, usage: { prompt_tokens: 10_000, total_tokens: 10_000 } }));
    assert.deepEqual(await attemptsOf(logicalKeyFor(vectors)), [{ reserved_cny: 0.03, settled_cny: 0.01, status: "received" }]);
    // More cached tokens than input tokens, or negative counts, are clipped, not subtracted.
    await paidRequest(request("odd", { inputTokens: 30_000, maxOutputTokens: 10_000 }), async () => ({ response: {}, usage: { prompt_tokens: 10_000, completion_tokens: -5, prompt_tokens_details: { cached_tokens: 40_000 } } }));
    assert.deepEqual((await attemptsOf(logicalKeyFor(request("odd", { inputTokens: 0, maxOutputTokens: 0 }))))[0], { reserved_cny: 0.05, settled_cny: 0.001, status: "received" });
  } finally {
    await setCap(null);
    await clearCapSpend();
    await dropPrices(s);
  }
});

test("a reservation made under the cap is settled by its answer after the cap is cleared", async () => {
  const T = tag();
  const s = `cap-cleared-${T}`;
  await price({ service: s, input: 1, output: 0 });
  await setCap({ monthlyCNY: 1000 });
  await clearCapSpend();
  try {
    const request = { service: s, purpose: "invariant_test", identity: { t: T }, costBound: { inputTokens: 8_000_000, maxOutputTokens: 0 } };
    await paidRequest(request, async () => { await setCap(null); return { response: {}, usage: { prompt_tokens: 1_000_000, completion_tokens: 0 } }; });
    assert.deepEqual(await attemptsOf(logicalKeyFor(request)), [{ reserved_cny: 8, settled_cny: 1, status: "received" }]);
  } finally {
    await setCap(null);
    await clearCapSpend();
    await dropPrices(s);
  }
});

test("enabling the cap waits for an uncommitted admission before admitting a second service", async () => {
  const a = `cap-start-${tag()}`, b = `cap-new-${tag()}`;
  await clearCapSpend();
  await setCap(null);
  await price({ service: a, perRequest: 83.5 });
  await price({ service: b, perRequest: 1450 });
  const checking = gate(), commit = gate(), sent = gate(), finish = gate();
  const pending = paidRequest({ service: a, purpose: "score_article", identity: a, costBound: PER_REQUEST }, async () => {
    sent.open();
    await finish.promise;
    return { response: {} };
  }, async () => {
    checking.open();
    await commit.promise;
  });
  await checking.promise;
  let saved = false;
  const activation = updateCostHardCap({ monthlyCNY: 1500 }, "test").then(() => { saved = true; });
  try {
    const deadline = Date.now() + 5000;
    while (!saved) {
      const blocked = await sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
        AND state = 'active' AND wait_event_type = 'Lock'`;
      if (blocked.length || saved) break;
      assert.ok(Date.now() < deadline, "waiting for the budget change to reach the database");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    commit.open();
    await Promise.all([activation, sent.promise]);
    assert.deepEqual(await spend(), [0, 83.5]);
    await assert.rejects(paidRequest({ service: b, purpose: "source_listing", identity: b, costBound: PER_REQUEST },
      async () => assert.fail("overlapping admission escaped the new cap")), refusedByCap("month"));
    finish.open();
    await pending;
    assert.deepEqual(await spend(), [83.5, 0]);
  } finally {
    commit.open();
    finish.open();
    await Promise.allSettled([pending, activation]);
    await updateCostHardCap({ monthlyCNY: null }, "test");
    await clearCapSpend();
    await dropPrices(a, b);
  }
});

test("switching the cap on gives the requests in flight the reservation of their saved bound", async () => {
  const T = tag();
  const s = `cap-inflight-${T}`, dead = `cap-inflight-dead-${T}`;
  await price({ service: s, input: 1, output: 0 });
  await setCap(null);
  await clearCapSpend();
  // Declared outside the try, so the finally can let the held request go after a failed assertion.
  const release = gate<void>();
  try {
    const entered = gate<void>();
    // Sent with no cap set; the cap is switched on (through the admin's own saving) while it is in flight.
    const inFlight = { service: s, purpose: "invariant_test", identity: { t: T, k: "in-flight" }, costBound: { inputTokens: 600_000, maxOutputTokens: 0 } };
    const pending = paidRequest(inFlight, async () => {
      entered.open();
      await release.promise;
      return { response: {}, usage: { prompt_tokens: 100_000, completion_tokens: 0 } };
    });
    await entered.promise;
    await updateCostHardCap({ monthlyCNY: 1 }, "test");
    assert.deepEqual(await attemptsOf(logicalKeyFor(inFlight)), [{ reserved_cny: 0.6, settled_cny: null, status: "pending" }]);
    const unboundedBefore = (await sql<{ value: { unbounded: number } }[]>`SELECT value FROM settings WHERE key = 'cost.hardCap.opening'`)[0]!.value.unbounded;
    // So it is the month's to spend from that moment: a request for the last ¥0.50 is refused, one for ¥0.40 goes.
    await assert.rejects(paidRequest({ service: s, purpose: "invariant_test", identity: { t: T, k: "too-much" }, costBound: { inputTokens: 500_000, maxOutputTokens: 0 } }, async () => ({ response: {} })), refusedByCap("month"));
    release.open();
    await pending;
    assert.deepEqual(await attemptsOf(logicalKeyFor(inFlight)), [{ reserved_cny: 0.6, settled_cny: 0.1, status: "received" }]);
    await paidRequest({ service: s, purpose: "invariant_test", identity: { t: T, k: "fits" }, costBound: { inputTokens: 500_000, maxOutputTokens: 0 } }, async () => ({ response: {}, usage: { prompt_tokens: 100_000, completion_tokens: 0 } }));
    assert.deepEqual(await spend(), [0.2, 0]);

    // An attempt older than the saved bounds (none recorded) cannot be bounded: it is counted apart, not refused.
    const [old] = await sql<{ id: number }[]>`
      INSERT INTO receipts (logical_key, service, purpose, status, request, attempts) VALUES (${`cap-old-${T}`}, ${s}, 'invariant_test', 'unknown', '{}', 1) RETURNING id`;
    await sql`INSERT INTO receipt_attempts (receipt_id, attempt, service, status) VALUES (${old!.id}, 1, ${s}, 'unknown')`;
    // One with a saved bound that no price covers would be refused as a request is: the saving is not done.
    const [deadRow] = await sql<{ id: number }[]>`
      INSERT INTO receipts (logical_key, service, purpose, status, request, attempts)
      VALUES (${`cap-dead-${T}`}, ${dead}, 'invariant_test', 'unknown', ${sql.json({ costBound: { inputTokens: 10, maxOutputTokens: 10 } } as never)}, 1) RETURNING id`;
    await sql`INSERT INTO receipt_attempts (receipt_id, attempt, service, status) VALUES (${deadRow!.id}, 1, ${dead}, 'unknown')`;
    await assert.rejects(updateCostHardCap({ monthlyCNY: 5 }, "test"), Conflict);
    assert.equal((await readCostHardCap())?.monthlyCNY, 1, "a refused saving leaves the cap as it was");
    await sql`UPDATE receipt_attempts SET status = 'failed' WHERE receipt_id = ${deadRow!.id}`;
    await updateCostHardCap({ monthlyCNY: 5 }, "test");
    const [opening] = await sql<{ value: { unbounded: number } }[]>`SELECT value FROM settings WHERE key = 'cost.hardCap.opening'`;
    assert.equal(opening!.value.unbounded, unboundedBefore + 1, "the attempt with no saved bound is counted apart");
  } finally {
    release.open();
    await setCap(null);
    await sql`DELETE FROM settings WHERE key = 'cost.hardCap.opening'`;
    await sql`DELETE FROM receipt_attempts WHERE receipt_id IN (SELECT id FROM receipts WHERE logical_key IN ${sql([`cap-old-${T}`, `cap-dead-${T}`])})`;
    await sql`DELETE FROM receipts WHERE logical_key IN ${sql([`cap-old-${T}`, `cap-dead-${T}`])}`;
    await clearCapSpend();
    await dropPrices(s);
  }
});

test("the bound of a request is saved with its receipt", async () => {
  const { receiptId } = await paidRequest({ service: `cap-saved-bound-${tag()}`, purpose: "invariant_test", identity: { t: tag() }, costBound: { inputTokens: 12, maxOutputTokens: 3456 } }, async () => ({ response: {} }));
  const [row] = await sql<{ bound: unknown }[]>`SELECT request->'costBound' AS bound FROM receipts WHERE id = ${receiptId}`;
  assert.deepEqual(row!.bound, { inputTokens: 12, maxOutputTokens: 3456 });
  await sql`DELETE FROM receipts WHERE id = ${receiptId}`;
});

test("the last microyuan at each 1500 CNY boundary is usable exactly once", async () => {
  const service = `cap-micro-${tag()}`;
  let calls = 0;
  const run = async (purpose: string, amount: number, key: number) => {
    await price({ service, perRequest: amount });
    return paidRequest({ service, purpose, identity: { key }, costBound: PER_REQUEST }, async () => {
      calls++;
      return { response: {} };
    });
  };
  await clearCapSpend();
  await setCap({ monthlyCNY: 1500 });
  try {
    await run("source_listing", 1462.499999, 1);
    await assert.rejects(run("source_listing", 0.000002, 2), refusedByCap("priority"));
    await run("source_listing", 0.000001, 3);
    assert.deepEqual(await spend(), [1462.5, 0]);
    await assert.rejects(run("eval_story_digest", 0.000001, 4), refusedByCap("priority"));
    await run("group_article", 37.499999, 5);
    await assert.rejects(run("score_article", 0.000002, 6), refusedByCap("month"));
    await run("score_article", 0.000001, 7);
    await assert.rejects(run("report_daily", 0.000001, 8), refusedByCap("month"));
    assert.deepEqual(await spend(), [1500, 0]);
    assert.equal(calls, 4);
  } finally {
    await setCap(null);
    await clearCapSpend();
    await dropPrices(service);
  }
});
