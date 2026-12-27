// Content processing: body extraction when the source needs it → analysis → publish → event grouping.
// Every article reaches the queues through queueProcessing, which records when it was queued. A failed
// step records when to try again, and the sweep (content.sweep) is the timer that queues it then; it
// also queues articles whose job was never created or has waited half an hour. A provider outage makes
// an article wait and retry with backoff; only a permanent refusal or exhausted retries end in
// "failed", which the admin re-queues in bulk.
import type { PgBoss } from "pg-boss";
import { beijingAt, beijingDate, beijingTime } from "@aihot/contracts/time";
import { sql, type Db } from "../db.ts";
import { extractArticleBody, pageFetchable } from "../content/extract.ts";
import { analyzeArticle } from "../editorial/analyze.ts";
import { isHistorical, newsCondition } from "../content/materials.ts";
import { publishArticle, republishTx } from "../publication/publish.ts";
import { editorAllowsRecovery, selectedCondition } from "../publication/scope.ts";
import { asAuxiliary, BudgetExceededError, failedReceiptId, failureKind, readCostHardCap } from "../providers/receipts.ts";
import { deepSeekOffPeak } from "../providers/deepseek-pricing.ts";
import { shortHash } from "../lib/ids.ts";
import { editorialPolicy } from "../modules.ts";
import { readsWhole } from "../sources/uses.ts";
import { enqueue, QUEUES, shutdownSignal, work } from "./queue.ts";

/** Minutes to wait after the n-th failed attempt; one more failure after the last ends in "failed". */
const RETRY_MINUTES = [5, 10, 20, 40, 60, 120, 240, 360];
/** Unusable model output is retried less: each retry is a paid call. */
const MAX_OUTPUT_FAILURES = 3;
/** Extraction gives up after this many errors and the article is judged on what it has. */
const MAX_EXTRACT_FAILURES = 3;
/** An article queued this long ago is queued again, in case its job was lost. */
const QUEUED_STALE = "30 minutes";

type Step = "extract" | "analyze";

interface Route {
  step: Step;
  /** Not an editorial source: no analysis; the post goes straight to event grouping as discussion evidence. */
  signal: boolean;
  historical: boolean;
}

/**
 * The article's next step: its body first while none is confirmed and the source asks for full text,
 * when there is only a title or a feed summary (the analysis judges the whole article), or when an X
 * post links an X Article (fetched before judging; a discussion post only while it is news, as
 * history adds no heat). A post of a source a module reads (sources.uses) is fetched like a report
 * while it is news: the module reads all of it.
 */
async function route(articleId: string, db: Db): Promise<Route | null> {
  const [row] = await db<{ body_status: string; participation_mode: string; kind: string; config: Record<string, unknown>; uses: string[]; url: string; bare: boolean; backfill: boolean; published_at: Date | null; discovered_at: Date }[]>`
    SELECT a.body_status, s.participation_mode, s.kind, s.config, s.uses, a.url, (coalesce(a.body_text, '') = '' AND a.x_post IS NULL) AS bare,
           a.backfill, a.published_at, a.discovered_at
    FROM articles a JOIN sources s ON s.id = a.source_id WHERE a.id = ${articleId}`;
  if (!row) return null;
  const historical = isHistorical(row);
  const signal = row.participation_mode !== "editorial";
  const whole = readsWhole(row) && (!signal || !historical);
  const pending = row.body_status === "pending";
  const wantsBody = row.config.fetchPublicContent === true || !!row.config.detail || row.kind === "web_list";
  const needsPage = whole && pageFetchable(row.url, row.kind) && (wantsBody || row.bare);
  const needsXArticle = row.kind === "x_search" && (whole || (row.participation_mode === "hot_signal" && !historical));
  return { step: pending && (needsPage || needsXArticle) ? "extract" : "analyze", signal, historical };
}

/**
 * Queue order (pg-boss serves higher priority first): a report the analysis selected, which only waits
 * for grouping before it can reach the front page, ahead of the rest of today's reports (the serial
 * queue works off a burst for the better part of an hour); discussion evidence waits behind reports,
 * and history (a new source's first import, a backfill) behind both, so neither holds up today's news.
 */
const PRIORITY = { candidate: 1, live: 0, liveSignal: -1, history: -2 } as const;

/** A grouping job's place in that order, for repairs and regroups as for the first queueing. */
export function groupingPriority(a: { signal: boolean; historical: boolean; selected?: boolean }): number {
  return a.historical ? PRIORITY.history : a.signal ? PRIORITY.liveSignal : a.selected ? PRIORITY.candidate : PRIORITY.live;
}

/** Only defer when the next window actually has a discount. Use the caller's connection: a batch
 * import can already hold a transaction, and needs neither a spend scan nor another pool slot. */
async function historyStart(articleId: string, db: Db): Promise<Date | undefined> {
  const now = new Date();
  const time = beijingTime(now);
  const end = time >= "09:00" && time < "12:00" ? "12:00" : time >= "14:00" && time < "18:00" ? "18:00" : null;
  if (!end || !(await readCostHardCap(db))) return;
  const start = new Date(+beijingAt(beijingDate(now), end) + (parseInt(shortHash(articleId, 8), 16) % 900) * 1000);
  const [row] = await db<{ cheaper: boolean }[]>`
    SELECT NOT ${deepSeekOffPeak(sql`${now}::timestamptz`)} AND ${deepSeekOffPeak(sql`${start}::timestamptz`)} AS cheaper`;
  if (row?.cheaper) return start;
}

/**
 * The one way to hand an article to processing. `attemptTag` makes an explicit re-evaluation a new
 * (paid) request; the same tag reuses its receipt. With `db`, the job commits with the caller's write.
 * Posts of non-editorial sources skip the analysis queue: they only need recording and grouping.
 */
export async function queueProcessing(articleId: string, opts: { step?: Step; attemptTag?: string; db?: Db; reason?: "first-body" | "recovery"; resumeRevision?: number } = {}): Promise<string | null> {
  const db = opts.db ?? sql;
  const r = await route(articleId, db);
  if (!r) return null;
  const step = opts.step ?? r.step;
  const automaticArchive = r.historical && !r.signal && step === "analyze" && !opts.step && !opts.attemptTag && opts.reason !== "recovery";
  if (automaticArchive) {
    const startAfter = await historyStart(articleId, db);
    if (startAfter) {
      // The sweep's 30 minutes count from when the job becomes runnable. Keep the marker and
      // the job atomic, and give it a separate key so it never holds up a correction or retry.
      const defer = async (tx: Db) => {
        const [row] = await tx`UPDATE articles SET processing_queued_at = ${startAfter}
          WHERE id = ${articleId} AND revision = ${opts.reason === "first-body" ? 2 : 1}
            AND processing_state = 'new' AND processing_attempt_tag IS NULL AND processing_queued_at IS NULL
            AND processing_attempts = 0 AND processing_retry_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM analyses WHERE article_id = ${articleId}) RETURNING id`;
        if (!row) return undefined;
        return enqueue(QUEUES.analyze, { articleId, deferredUntil: +startAfter },
          { singletonKey: `archive:${articleId}:${+startAfter}`, priority: PRIORITY.history, startAfter }, tx);
      };
      const job = opts.db ? await defer(opts.db) : await sql.begin(defer);
      if (job !== undefined) return job;
    }
  }
  // A repeated discovery must not replace a deferred marker with an immediate job. A changed
  // revision clears that marker, and explicit work and the recovery sweep still take precedence.
  const resume = opts.resumeRevision === undefined ? {} : { resumeRevision: opts.resumeRevision };
  const [queued] = await db<{ processing_attempt_tag: string | null }[]>`
    UPDATE articles SET processing_queued_at = now(), processing_attempt_tag = coalesce(${opts.attemptTag ?? null}, processing_attempt_tag)
    WHERE id = ${articleId} AND (${!automaticArchive} OR processing_queued_at IS NULL)
      AND (${opts.resumeRevision === undefined
        ? sql`processing_wait IS NULL`
        : sql`${currentWait(opts.resumeRevision, step)} AND (processing_queued_at IS NULL OR processing_queued_at < now() - ${QUEUED_STALE}::interval)`})
    RETURNING processing_attempt_tag`;
  if (!queued) return null;
  // Extraction and the sweep only carry articleId; retain the current evaluation's paid identity.
  const attemptTag = queued.processing_attempt_tag ?? undefined;
  if (step === "extract") return enqueue(QUEUES.extractBody, { articleId, ...resume }, { singletonKey: articleId, priority: r.historical ? PRIORITY.history : PRIORITY.live }, opts.db);
  if (r.signal && !attemptTag) {
    return enqueue(QUEUES.group, { articleId, signalOnly: true }, { singletonKey: articleId, priority: groupingPriority(r) }, opts.db);
  }
  const tagged = !!attemptTag;
  return enqueue(QUEUES.analyze, { articleId, attemptTag, ...resume },
    { singletonKey: tagged ? `manual:analyze:${articleId}:${attemptTag}` : articleId, priority: tagged ? 1 : r.historical ? PRIORITY.history : PRIORITY.live }, opts.db);
}

/**
 * Whether processed material goes on to event grouping: an editorial report its analysis passed
 * (history too, which groupArticle settles without founding events), or a discussion post while it is
 * news. Everything else is finished once processed, and its grouping stays pending.
 */
export function needsGrouping(m: { participationMode: string; historical: boolean; relevance?: string | null }): boolean {
  return m.participationMode === "editorial" ? m.relevance === "pass" : m.participationMode === "hot_signal" && !m.historical;
}

/**
 * A post of a non-editorial source: recorded (hot_signal material only feeds heat; isolated material
 * never reaches public surfaces). Returns whether it is discussion evidence to group.
 */
export async function settleNonEditorial(articleId: string): Promise<{ group: boolean }> {
  const [row] = await sql<{ participation_mode: string; backfill: boolean; published_at: Date | null; discovered_at: Date }[]>`
    UPDATE articles a SET processing_state = 'skipped', processing_wait = NULL, processing_attempts = 0, processing_retry_at = NULL, processing_queued_at = NULL
    FROM sources s WHERE s.id = a.source_id AND a.id = ${articleId} AND s.participation_mode <> 'editorial'
    RETURNING s.participation_mode, a.backfill, a.published_at, a.discovered_at`;
  if (!row) return { group: false };
  await publishArticle(articleId);
  return { group: needsGrouping({ participationMode: row.participation_mode, historical: isHistorical(row) }) };
}

// A manual edit, a withdrawn report or a newer version supersedes the paused job. Check both
// when booking the slot and when consuming it: a job may sit behind live work in pg-boss.
const committedWait = sql`processing_wait IS NOT NULL AND processing_state IN ('analyzed', 'blocked') AND processing_wait ? 'analysisId'
  AND processing_wait->>'attemptTag' IS NOT DISTINCT FROM processing_attempt_tag`;

function currentWait(revision: number, step: Step) {
  return sql`(articles.processing_state = 'new' OR (${committedWait})) AND articles.revision = ${revision}
    AND articles.processing_wait->>'revision' = articles.revision::text
    AND articles.processing_wait->>'step' = ${step}
    AND ${editorAllowsRecovery(sql`articles.id`)}`;
}

async function processingInput(articleId: string, resumeRevision?: number, attemptTag?: string) {
  const [row] = await sql<{ participation_mode: string; revision: number; processing_attempt_tag: string | null; backfill: boolean; published_at: Date | null; discovered_at: Date; processing_queued_at: Date | null; committed: boolean }[]>`
    SELECT s.participation_mode, articles.revision, articles.processing_attempt_tag, articles.backfill, articles.published_at, articles.discovered_at, articles.processing_queued_at,
      (${committedWait}) AS committed
    FROM articles JOIN sources s ON s.id = articles.source_id WHERE articles.id = ${articleId}
      ${resumeRevision === undefined ? sql`` : sql`AND ${currentWait(resumeRevision, "analyze")}
        AND processing_attempt_tag IS NOT DISTINCT FROM ${attemptTag ?? null}`}`;
  return row ? { ...row, historical: isHistorical(row) } : null;
}

// The analysis and its receipts are already committed. Finish the projection and handoff together,
// or leave the marker intact so a queue retry or a later sweep can complete the same decision.
async function publishCommitted(articleId: string, revision: number, attemptTag?: string) {
  return sql.begin(async (tx) => {
    const [row] = await tx<{ relevance: string; selected: boolean; backfill: boolean; published_at: Date | null; discovered_at: Date }[]>`
      SELECT an.relevance, an.selected, articles.backfill, articles.published_at, articles.discovered_at
      FROM articles JOIN sources s ON s.id = articles.source_id
      JOIN LATERAL (SELECT id, relevance, selected FROM analyses
        WHERE article_id = articles.id AND input_revision = articles.revision ORDER BY id DESC LIMIT 1) an ON true
      WHERE articles.id = ${articleId} AND s.participation_mode = 'editorial' AND ${currentWait(revision, "analyze")}
        AND processing_attempt_tag IS NOT DISTINCT FROM ${attemptTag ?? null}
        AND processing_wait->>'analysisId' = an.id::text FOR UPDATE OF articles`;
    if (!row) return { state: "stale" };
    await republishTx(tx, articleId);
    if (row.relevance === "pass") await enqueue(QUEUES.group, { articleId },
      { singletonKey: articleId, priority: groupingPriority({ signal: false, historical: isHistorical(row), selected: row.selected }) }, tx);
    await tx`UPDATE articles SET processing_attempts = 0, processing_retry_at = NULL, processing_queued_at = NULL, processing_wait = NULL
      WHERE id = ${articleId}`;
    return { state: row.relevance };
  });
}

/**
 * The analysis job: the article's current revision through analysis and publication; failures wait,
 * retry or end in "failed" (afterFailure). attemptTag makes an explicit re-evaluation a new (paid)
 * request; the same tag reuses its receipt.
 */
export async function processArticle(articleId: string, opts: { attemptTag?: string; deferredUntil?: number; resumeRevision?: number } = {}): Promise<{ state: string; retryAt?: Date }> {
  const row = await processingInput(articleId, opts.resumeRevision, opts.attemptTag);
  if (!row) return { state: "missing" };
  // A manual evaluation supersedes automatic work already in the queue.
  if (row.processing_attempt_tag && row.processing_attempt_tag !== opts.attemptTag) return { state: "stale" };
  if (row.committed) return publishCommitted(articleId, row.revision, opts.attemptTag);
  // A revision, manual evaluation or retry has its own queue time and supersedes the old job.
  if (opts.deferredUntil !== undefined && row.processing_queued_at?.getTime() !== opts.deferredUntil) return { state: "stale" };
  try {
    const run = () => processRevision(articleId, row, opts);
    return await (row.backfill || opts.attemptTag ? asAuxiliary(run) : run());
  } catch (error) {
    if (opts.resumeRevision !== undefined && (await processingInput(articleId, opts.resumeRevision, opts.attemptTag))?.committed) throw error;
    return afterFailure(articleId, row.revision, error);
  }
}

async function processRevision(articleId: string, row: NonNullable<Awaited<ReturnType<typeof processingInput>>>, opts: { attemptTag?: string; resumeRevision?: number }): Promise<{ state: string }> {
  if (row.participation_mode !== "editorial") {
    // Normally queued straight for grouping (queueProcessing); an explicit re-evaluation lands here.
    const { group } = await settleNonEditorial(articleId);
    if (group) await enqueue(QUEUES.group, { articleId, signalOnly: true }, { singletonKey: articleId, priority: groupingPriority({ signal: true, historical: row.historical }) });
    return { state: "skipped" };
  }
  try {
    const result = await analyzeArticle(articleId, { attemptTag: opts.attemptTag });
    if (!result) return { state: "missing" };
    // Only a title or a feed summary: the article page first; extraction queues the analysis again.
    if (result.needsBody || !result.output) {
      const [ready] = await sql`UPDATE articles SET processing_wait = NULL, processing_retry_at = NULL
        WHERE id = ${articleId} AND revision = ${row.revision} AND processing_state = 'new'
          AND processing_attempt_tag IS NOT DISTINCT FROM ${opts.attemptTag ?? null} RETURNING id`;
      if (!ready) return { state: "stale" };
      await queueProcessing(articleId, { step: "extract" });
      return { state: "fetching-body" };
    }
    if (result.stale) return { state: "stale" }; // the newer revision has its own job
    if (opts.resumeRevision !== undefined) return publishCommitted(articleId, row.revision, opts.attemptTag);
    await publishArticle(articleId);
    if (needsGrouping({ participationMode: row.participation_mode, historical: row.historical, relevance: result.output.relevance })) await enqueue(QUEUES.group, { articleId }, { singletonKey: articleId, priority: groupingPriority({ signal: false, historical: row.historical, selected: result.output.selected }) });
    await sql`UPDATE articles SET processing_attempts = 0, processing_retry_at = NULL, processing_queued_at = NULL, processing_wait = NULL
              WHERE id = ${articleId} AND revision = ${row.revision}`;
    return { state: result.output.relevance };
  } catch (error) {
    if (shutdownSignal.signal.aborted) throw error;
    if (failureKind(error) === "unknown") {
      // The provider may have billed this request: stop; ops.recover releases it once and requeues the article.
      await sql`UPDATE articles SET processing_state = 'failed', processing_wait = NULL, processing_error = ${`receipt ${failedReceiptId(error)} outcome unknown`}
                WHERE id = ${articleId} AND revision = ${row.revision}`;
      return { state: "unknown-receipt" };
    }
    throw error;
  }
}

// Waiting for capacity is independent of the technical retry ladder. Preserve the first refusal
// across sweeps so a long wait is visible.
async function waitForCapacity(articleId: string, revision: number, step: Step, error: unknown) {
  const budget = error instanceof BudgetExceededError ? error : null;
  const window = budget?.window ?? failureKind(error);
  const retryAt = new Date(Date.now() + 1000 * (budget?.retryAfterSeconds ?? (window === "busy" ? 60 : 600)));
  const [row] = await sql`UPDATE articles SET processing_state = 'new', processing_error = ${String(error instanceof Error ? error.message : error).slice(0, 500)},
      processing_retry_at = ${retryAt}, processing_queued_at = NULL,
      processing_wait = ${sql.json({ step, revision, window, service: budget?.service ?? null })}
        || jsonb_build_object('since', coalesce(processing_wait->'since', to_jsonb(now())))
    WHERE id = ${articleId} AND revision = ${revision} AND processing_state = 'new'
      AND (${step !== "extract"} OR body_status = 'pending') RETURNING id`;
  return row ? { state: "waiting", retryAt } : { state: "stale" };
}

/** Waits and retries for passing trouble; marks "failed" for refusals and exhausted retries. */
async function afterFailure(articleId: string, revision: number, error: unknown): Promise<{ state: string; retryAt?: Date }> {
  // Let pg-boss retry this job after restart, reusing settled receipts. A deploy is not an article
  // failure and must neither consume processing_attempts nor turn an incomplete chain terminal.
  if (shutdownSignal.signal.aborted) throw error;
  const message = String(error instanceof Error ? error.message : error).slice(0, 500);
  const kind = failureKind(error);
  if (kind === "busy" || kind === "budget") return waitForCapacity(articleId, revision, "analyze", error);
  const [a] = await sql<{ processing_attempts: number }[]>`SELECT processing_attempts FROM articles WHERE id = ${articleId} AND revision = ${revision}`;
  if (!a) return { state: "stale" };
  const attempts = a.processing_attempts + 1;
  const refused = kind === "refused";
  const exhausted = attempts > RETRY_MINUTES.length || (kind === "unusable" && attempts >= MAX_OUTPUT_FAILURES);
  if (refused || exhausted) {
    await sql`UPDATE articles SET processing_state = 'failed', processing_wait = NULL, processing_error = ${message}, processing_attempts = ${attempts},
                processing_retry_at = NULL, processing_queued_at = NULL WHERE id = ${articleId} AND revision = ${revision}`;
    return { state: "failed" };
  }
  const retryAt = new Date(Date.now() + RETRY_MINUTES[attempts - 1]! * 60_000);
  await sql`UPDATE articles SET processing_state = 'new', processing_wait = NULL, processing_error = ${message}, processing_attempts = ${attempts},
              processing_retry_at = ${retryAt}, processing_queued_at = NULL WHERE id = ${articleId} AND revision = ${revision}`;
  return { state: "retrying", retryAt };
}

export async function registerContentJobs(boss: PgBoss) {
  await work(boss, QUEUES.analyze, { localConcurrency: 6, pollingIntervalSeconds: 2 }, ({ articleId, ...opts }) => processArticle(articleId, opts));
}

/**
 * Body extraction before analysis. Failures are retried a few times; after that the article is judged
 * on the excerpt it has ("unconfirmed" body, never a wrong one).
 */
export async function registerExtractionJobs(boss: PgBoss) {
  await work(boss, QUEUES.extractBody, { localConcurrency: 4, pollingIntervalSeconds: 2 }, async ({ articleId, resumeRevision }) => {
    const [input] = await sql<{ revision: number; first: boolean }[]>`
      SELECT revision, revision = 1 AND processing_attempts = 0 AND processing_retry_at IS NULL AS first
      FROM articles WHERE id = ${articleId}
        ${resumeRevision === undefined ? sql`` : sql`AND ${currentWait(resumeRevision, "extract")} AND body_status = 'pending'`}`;
    if (!input) return { state: "missing" };
    try {
      const state = await extractArticleBody(articleId);
      // Extraction's failures do not count against the analysis that follows (a new revision starts over anyway).
      const unchanged = state !== "skipped" && (await sql`UPDATE articles SET processing_attempts = 0, processing_retry_at = NULL, processing_wait = NULL, processing_error = NULL
        WHERE id = ${articleId} AND revision = ${input.revision}`).count > 0;
      // A newer revision may still need a body after this task's result was discarded.
      await queueProcessing(articleId, { reason: state === "ok" && input.first && !unchanged ? "first-body" : "recovery" });
      return { state };
    } catch (error) {
      // A deploy is not the article's failure: pg-boss retries this job after the restart, as for analysis.
      if (shutdownSignal.signal.aborted) throw error;
      const kind = failureKind(error);
      if (kind === "budget" || kind === "busy" || kind === "outage")
        return waitForCapacity(articleId, input.revision, "extract", error);
      if (kind === "unknown") {
        await sql`UPDATE articles SET processing_state = 'failed', processing_wait = NULL,
          processing_error = ${`receipt ${failedReceiptId(error)} outcome unknown`}, processing_queued_at = NULL
          WHERE id = ${articleId} AND revision = ${input.revision} AND body_status = 'pending'`;
        return { state: "unknown-receipt" };
      }
      const message = String(error instanceof Error ? error.message : error).slice(0, 500);
      const [a] = await sql<{ processing_attempts: number }[]>`
        UPDATE articles SET processing_wait = NULL, processing_attempts = processing_attempts + 1, processing_error = ${`extract: ${message}`},
          processing_queued_at = NULL, processing_retry_at = now() + interval '10 minutes'
        WHERE id = ${articleId} AND revision = ${input.revision} AND body_status <> 'ok' RETURNING processing_attempts`;
      if (!a) {
        await queueProcessing(articleId, { reason: "recovery" });
        return { state: "skipped" };
      }
      if (a.processing_attempts < MAX_EXTRACT_FAILURES) return { state: "retrying" };
      await sql`UPDATE articles SET body_status = 'unconfirmed', processing_attempts = 0, processing_retry_at = NULL
        WHERE id = ${articleId} AND revision = ${input.revision} AND body_status = 'pending'`;
      await queueProcessing(articleId, { reason: "recovery" });
      return { state: "unconfirmed" };
    }
  });
}

/**
 * The retry timer (content.sweep): articles waiting for processing whose retry time has come, whose
 * job was never created (a crash between write and enqueue), or whose job has waited half an hour
 * (pg-boss refuses the duplicate while it still exists). Returns the jobs actually created.
 */
export async function sweepUnprocessed(): Promise<{ enqueued: number }> {
  // Newest first, but the oldest waiting articles keep a fixed slice: a backlog that outgrows one
  // round's limit (a provider outage does that) would otherwise freeze its tail forever, with the
  // newest 500 chosen again every round while never-queued articles piled up unseen (12-04 to 12-12).
  const rows = await sql<{ id: string; revision: number; step: Step | null }[]>`
    WITH waiting AS (
      SELECT a.id, a.revision, a.discovered_at, processing_wait->>'step' AS step, processing_attempt_tag IS NOT NULL AS manual,
        CASE WHEN processing_wait IS NOT NULL AND ${newsCondition} THEN
          EXISTS (SELECT 1 FROM sources s WHERE s.id = a.source_id AND s.tier IN ('T1', 'T1_5'))
          OR EXISTS (SELECT 1 FROM publications p WHERE p.article_id = a.id AND ${selectedCondition(new Date())})
        ELSE false END AS important
      FROM articles a
      WHERE (processing_state = 'new' OR (${committedWait})) AND created_at < now() - interval '3 minutes'
        AND (processing_retry_at IS NULL OR processing_retry_at <= now())
        AND (processing_queued_at IS NULL OR processing_queued_at < now() - ${QUEUED_STALE}::interval)
        AND (processing_wait IS NULL OR (processing_wait->>'revision' = revision::text
          AND ${editorAllowsRecovery(sql`a.id`)}))
    )
    (SELECT * FROM waiting WHERE step IS NULL ORDER BY discovered_at DESC LIMIT 450)
    UNION
    (SELECT * FROM waiting WHERE step IS NULL ORDER BY discovered_at ASC LIMIT 50)
    UNION
    (SELECT * FROM waiting WHERE step IS NOT NULL ORDER BY manual DESC, important DESC, discovered_at DESC LIMIT 27)
    UNION
    (SELECT * FROM waiting WHERE step IS NOT NULL ORDER BY discovered_at LIMIT 3)
    ORDER BY manual DESC, important DESC, discovered_at DESC`;
  let enqueued = 0;
  for (const r of rows) {
    const resume = r.step ? { step: r.step, resumeRevision: r.revision } : {};
    if (await queueProcessing(r.id, { reason: "recovery", ...resume })) enqueued += 1;
  }
  return { enqueued };
}

/** An unknown outcome in analysis or extraction stops the article until the receipt is released. */
const ARTICLE_STEPS = new Set(["prefilter_article", "score_article", "structure_article", "understand_article", "summarize_article", "mend_wording"]);

/**
 * After a receipt is released (operations/recover.ts), the article that stopped on it goes straight
 * back to processing: one action, not two. Returns whether it was queued.
 */
export async function resumeAfterRelease(receipt: { id: number; purpose: string; subject: string | null }, db: Db): Promise<boolean> {
  const isAnalysisStep = ARTICLE_STEPS.has(receipt.purpose) || Boolean(editorialPolicy().analysisPurposes?.includes(receipt.purpose));
  const extraction = receipt.purpose === "body_fallback" || receipt.purpose === "x_article";
  if (!extraction && !isAnalysisStep) return false;
  const match = /^article:([^@:#]+)@([0-9]+)$/.exec(receipt.subject ?? "");
  if (!match) return false;
  const article = match[1]!;
  const [a] = await db`UPDATE articles SET processing_state = 'new', processing_attempts = 0, processing_retry_at = NULL, processing_error = NULL
                        WHERE id = ${article} AND revision::text = ${match[2]!} AND processing_state = 'failed'
                          AND (processing_error IS NULL OR processing_error IN ('unknown receipt', 'receipt outcome unknown', ${`receipt ${receipt.id} outcome unknown`}))
                          AND (${!extraction} OR body_status = 'pending')
                          AND ${editorAllowsRecovery(sql`articles.id`)}
                        RETURNING id`;
  return !!a && !!(await queueProcessing(article, { step: extraction ? "extract" : "analyze", db }));
}

/** How the runs page groups failures: the message with ids and numbers masked. */
export const failureGroupSql = (column = "processing_error") =>
  sql.unsafe(`regexp_replace(left(coalesce(${column}, '(no message)'), 120), '[0-9a-f]{8,}|[0-9]{4,}', '…', 'g')`);

/**
 * Admin: failed articles of the last 30 days back into processing, all or one failure group. The
 * first ones are queued now; the sweep picks up the rest within minutes.
 */
export async function requeueFailed(group: string | null): Promise<{ requeued: number }> {
  const rows = await sql<{ id: string }[]>`
    UPDATE articles SET processing_state = 'new', processing_attempts = 0, processing_retry_at = NULL, processing_error = NULL
    WHERE processing_state = 'failed' AND discovered_at > now() - interval '30 days'
      AND (${group}::text IS NULL OR ${failureGroupSql()} = ${group})
    RETURNING id`;
  for (const r of rows.slice(0, 500)) await queueProcessing(r.id, { reason: "recovery" });
  return { requeued: rows.length };
}
