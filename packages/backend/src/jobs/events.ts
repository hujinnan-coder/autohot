// Event jobs: serial grouping, debounced digests.
import type { PgBoss } from "pg-boss";
import { groupArticle } from "../events/group.ts";
import { composeStoryDigest } from "../events/digest.ts";
import { groupingPriority, settleNonEditorial } from "./content.ts";
import { enqueue, ensureQueue, QUEUES, work, type JobData } from "./queue.ts";
import { sql } from "../db.ts";
import { isHistorical, newsCondition } from "../content/materials.ts";
import { storyTexts, type StoryText } from "../publication/story-text.ts";

export async function registerEventJobs(boss: PgBoss) {
  // Serial on purpose: two reports of the same new fact must not both create it.
  await work(boss, QUEUES.group, { localConcurrency: 1, pollingIntervalSeconds: 0.5 }, async (data) => {
    const { articleId, signalOnly, regroup } = data;
    // A discussion post comes here straight from collection: record it first (settleNonEditorial).
    if (signalOnly && !(await settleNonEditorial(articleId)).group) return { verdict: "skipped" };
    const result = await groupArticle(articleId, { signalOnly, regroup });
    if (result.storyId && !result.verdict.startsWith("signal")) await enqueueDigest(result.storyId, regroup);
    return result;
  });
  await work(boss, QUEUES.digest, { localConcurrency: 3, pollingIntervalSeconds: 5 }, runDigestJob);
}

export async function runDigestJob({ storyId, automatic }: JobData["events.digest"]) {
  const result = await composeStoryDigest(storyId, { automatic });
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
export async function digestDebounceSeconds(storyId: number, now = new Date()): Promise<number> {
  return digestDebounce((await storyTexts([storyId], now)).get(storyId), now);
}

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
    const rows = await tx<{ id: string; participation_mode: string; backfill: boolean; published_at: Date | null; discovered_at: Date }[]>`
      SELECT a.id, s.participation_mode, a.backfill, a.published_at, a.discovered_at FROM articles a JOIN sources s ON s.id = a.source_id
      WHERE a.grouping_status = 'pending' AND a.created_at < now() - interval '3 minutes'
        AND (s.participation_mode = 'editorial' AND a.processing_state = 'analyzed' AND EXISTS (
              SELECT 1 FROM analyses an WHERE an.article_id = a.id AND an.input_revision = a.revision AND an.relevance = 'pass')
          OR s.participation_mode = 'hot_signal' AND a.processing_state = 'skipped' AND ${newsCondition})
        AND NOT EXISTS (SELECT 1 FROM pgboss.job j WHERE j.name = ${QUEUES.group}
          AND j.data->>'articleId' = a.id AND j.state IN ('created', 'active', 'retry'))
      ORDER BY a.created_at LIMIT 100 FOR UPDATE OF a SKIP LOCKED`;
    let enqueued = 0;
    for (const row of rows) {
      const signal = row.participation_mode !== "editorial";
      const priority = groupingPriority({ signal, historical: isHistorical(row) });
      const data = signal ? { articleId: row.id, signalOnly: true } : { articleId: row.id };
      if (await enqueue(QUEUES.group, data, { singletonKey: row.id, priority }, tx)) enqueued += 1;
    }
    return { enqueued };
  });
}
