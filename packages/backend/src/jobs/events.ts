// Event jobs: serial grouping, debounced digests.
import type { PgBoss } from "pg-boss";
import { groupArticle } from "../events/group.ts";
import { composeStoryDigest } from "../events/digest.ts";
import { sweepCards } from "../events/cardSweep.ts";
import { settleNonEditorial } from "./content.ts";
import { groupingPriority } from "./priority.ts";
import { enqueue, ensureQueue, QUEUES, work, type JobData } from "./queue.ts";
import { sql } from "../db.ts";
import { BudgetExceededError, budgetMessage } from "../providers/receipts.ts";
import { editorAllowsRecovery } from "../publication/scope.ts";
import { isHistorical, newsCondition } from "../content/materials.ts";
import { storyTexts, type StoryText } from "../publication/story-text.ts";

export async function registerEventJobs(boss: PgBoss) {
  // Serial on purpose: two reports of the same new fact must not both create it.
  await work(boss, QUEUES.group, { localConcurrency: 1, pollingIntervalSeconds: 0.5 }, runGroupingJob);
  await work(boss, QUEUES.digest, { localConcurrency: 3, pollingIntervalSeconds: 5 }, runDigestJob);
  await work(boss, QUEUES.cards, { localConcurrency: 1, pollingIntervalSeconds: 5 }, runCardsSettleJob);
}

/** A stage opened in grouping (预热卡在上市时过期那一步): the line's remaining cards read against the new
 * stage card now, so the teasers leave with the launch instead of at the next quarter past. The job is
 * best effort — the hourly sweep reads every line regardless — and deduped per line (a burst's later
 * stage openings need no second run; the sweep reads the line as it stands when it starts).
 */
export async function runCardsSettleJob({ lines }: JobData["events.cards"]) {
  return sweepCards({ lines, apply: true });
}

export async function runGroupingJob(data: JobData["events.group"]) {
  const { articleId, signalOnly, regroup, resumeRevision } = data;
  // The first failure already left the report pending. A correction or a new revision has its own job.
  if (resumeRevision !== undefined) {
    const [waiting] = await sql`SELECT 1 FROM articles WHERE id = ${articleId} AND revision = ${resumeRevision}
      AND grouping_status = 'pending' AND grouping_error LIKE ${"%" + budgetMessage("%", "%")}
      AND ${editorAllowsRecovery(sql`articles.id`)}`;
    if (!waiting) return { verdict: "skipped" };
  }
  if (signalOnly && !(await settleNonEditorial(articleId)).group) return { verdict: "skipped" };
  try {
    const result = await groupArticle(articleId, { signalOnly, queuedRegroup: regroup, resumeRevision });
    if (result.storyId && !result.verdict.startsWith("signal")) await enqueueDigest(result.storyId, result.regrouped || regroup);
    if (result.settleLines?.length) {
      // A minute's wait lets the burst's other reports group first, so one settle reads them all.
      await enqueue(QUEUES.cards, { lines: result.settleLines }, { singletonKey: result.settleLines.join("|"), startAfter: 60 });
    }
    return result;
  } catch (error) {
    if (!(error instanceof BudgetExceededError)) throw error;
    const [row] = await sql<{ revision: number; published_at: Date | null; discovered_at: Date; backfill: boolean; selected: boolean | null }[]>`
      SELECT a.revision, a.published_at, a.discovered_at, a.backfill, an.selected FROM articles a
      LEFT JOIN LATERAL (SELECT selected FROM analyses WHERE article_id = a.id AND input_revision = a.revision ORDER BY id DESC LIMIT 1) an ON true
      WHERE a.id = ${articleId} AND a.grouping_status = 'pending' AND a.grouping_error = ${String(error)}`;
    if (row) await enqueue(QUEUES.group, { ...data, resumeRevision: row.revision }, {
      singletonKey: `waiting:${articleId}:${row.revision}`, startAfter: error.retryAfterSeconds,
      priority: regroup ? 1 : groupingPriority({ signal: !!signalOnly, historical: isHistorical(row), selected: row.selected === true }),
    });
    return { verdict: "waiting" };
  }
}

export async function runDigestJob({ storyId, automatic }: JobData["events.digest"]) {
  const result = await composeStoryDigest(storyId, { automatic }).catch(async (error) => {
    if (!(error instanceof BudgetExceededError)) throw error;
    // Do not hold up corrections. The handler resolves current evidence and checks for unchanged
    // inputs before sending, so a rewrite that has since completed does not buy another digest.
    await enqueue(QUEUES.digest, { storyId, automatic }, {
      singletonKey: `story:${storyId}:budget:${automatic ? "routine" : "immediate"}`,
      startAfter: error.retryAfterSeconds, priority: automatic ? -1 : 0,
    });
    return { updated: false, deferUntil: undefined };
  });
  if (result.deferUntil) {
    // A correction, a selection or a regroup must never wait behind an off-peak job.
    await enqueue(QUEUES.digest, { storyId, automatic: true }, {
      singletonKey: `story:${storyId}:offpeak`, startAfter: result.deferUntil,
    });
  }
  return result;
}

/**
 * Reports arriving in a burst cost one rewrite. While a story's digest still stands — the reports it
 * was written from all remain public evidence, so readers keep seeing it (publication/story-text.ts)
 * — the rewrite grouping asks for waits this long after the last one. A story's first digest, one
 * whose evidence went away, and an editor's regroup are written as before. A big story's digest is
 * held back longer: every rewrite sends all of its reports, so two hours of them go into one. The
 * newest report is on the event page from the start either way; only the digest's wording waits.
 */
export const DIGEST_DEBOUNCE_SECONDS = 30 * 60;
/** From this many reports in a digest on, each of its rewrites costs several of a small story's. */
export const BIG_STORY_REPORTS = 11;
export const BIG_STORY_DEBOUNCE_SECONDS = 2 * 60 * 60;

/** Seconds until the rewrite of a story whose digest still stands is due; 0 when it is due now. */
function digestDebounce(text: StoryText | undefined, now: Date): number {
  if (!text?.digest || !text.digestUpdatedAt) return 0;
  const wait = text.digestReports >= BIG_STORY_REPORTS ? BIG_STORY_DEBOUNCE_SECONDS : DIGEST_DEBOUNCE_SECONDS;
  const age = (now.getTime() - text.digestUpdatedAt.getTime()) / 1000;
  return Math.min(wait, Math.max(0, wait - age));
}

/**
 * The digest rewrite grouping asks for: at once when `immediate` (a regroup) or while the story has no digest
 * standing, otherwise held back while the digest still stands.
 */
export async function enqueueDigest(storyId: number, immediate?: boolean): Promise<string | null> {
  const now = new Date();
  const text = immediate ? undefined : (await storyTexts([storyId], now)).get(storyId);
  const wait = digestDebounce(text, now);
  // The queue holds one waiting job per key. A rewrite that waits keeps a key of its own — under the key an
  // editor's change (rewrite, correction, withdrawal) is sent with, a burst of reports would leave one job
  // waiting up to two hours and hold that change behind it — and names the digest it was told from: every
  // request made under one digest names the same moment, so a job an earlier digest left waiting neither
  // holds back nor stands in for what a later digest asks for. A rewrite that is due now goes under the
  // editor's key all the same: it runs within the minute either way. The job an earlier digest left still
  // runs at its own time: at worst it rewrites once ahead of the newer digest's schedule. It is never dropped
  // in favour of a later job — that job may end without a digest written (events/digest.ts).
  if (!immediate && text?.digest && text.digestVersion !== null && wait > 60) {
    return enqueue(QUEUES.digest, { storyId, automatic: true }, { singletonKey: `story:${storyId}:later:${text.digestVersion}`, startAfter: wait });
  }
  return enqueue(QUEUES.digest, immediate ? { storyId } : { storyId, automatic: true },
    { singletonKey: immediate ? `story:${storyId}:regroup` : `story:${storyId}`, startAfter: 60 });
}

/**
 * Material that needs grouping (needsGrouping: a passed report, a discussion post while it is news)
 * left pending without a job: a lost job, or a wait groupArticle leaves pending (budget, provider
 * outage, shutdown) that outlasted the job's retries. Terminal failures need a receipt release or an
 * explicit rerun. No separate cross-hour retry ladder for failed rows (#400): refusals and
 * uncertain paid outcomes must keep their existing recovery paths.
 */
export async function sweepUngrouped(): Promise<{ enqueued: number }> {
  await ensureQueue(QUEUES.group);
  return sql.begin(async (tx) => {
    const rows = await tx<{ id: string; participation_mode: string; manual: boolean; backfill: boolean; published_at: Date | null; discovered_at: Date; selected: boolean | null }[]>`
      SELECT a.id, s.participation_mode, a.regroup_revision IS NOT DISTINCT FROM a.revision AS manual, a.backfill, a.published_at, a.discovered_at,
        (SELECT an.selected FROM analyses an WHERE an.article_id = a.id AND an.input_revision = a.revision ORDER BY an.id DESC LIMIT 1) AS selected
      FROM articles a JOIN sources s ON s.id = a.source_id
      WHERE a.grouping_status = 'pending' AND a.created_at < now() - interval '3 minutes'
        AND ${editorAllowsRecovery(sql`a.id`)}
        AND (s.participation_mode = 'editorial' AND a.processing_state = 'analyzed' AND (
              SELECT an.relevance FROM analyses an WHERE an.article_id = a.id AND an.input_revision = a.revision ORDER BY an.id DESC LIMIT 1) = 'pass'
          OR s.participation_mode = 'hot_signal' AND a.processing_state = 'skipped' AND ${newsCondition})
        AND NOT EXISTS (SELECT 1 FROM pgboss.job j WHERE j.name = ${QUEUES.group}
          AND j.data->>'articleId' = a.id AND j.state IN ('created', 'active', 'retry'))
      ORDER BY a.created_at LIMIT 100 FOR UPDATE OF a SKIP LOCKED`;
    let enqueued = 0;
    for (const row of rows) {
      const signal = row.participation_mode !== "editorial";
      const priority = row.manual ? 1 : groupingPriority({ signal, historical: isHistorical(row), selected: row.selected === true });
      const data = { articleId: row.id, ...(signal && { signalOnly: true }), ...(row.manual && { regroup: true }) };
      if (await enqueue(QUEUES.group, data, { singletonKey: row.id, priority }, tx)) enqueued += 1;
    }
    return { enqueued };
  });
}
