// Cron-style schedules (Asia/Shanghai), the engine's and then the site's modules'. Each run is recorded in
// job_runs; missed slots run once.
import type { PgBoss } from "pg-boss";
import { ensureQueue, recordRun } from "@aihot/backend/jobs/queue";
import { serverModules, type Scheduled } from "@aihot/backend/modules";
import { sweepUnprocessed } from "@aihot/backend/jobs/content";
import { translatePending } from "@aihot/backend/editorial/translate";
import { adaptIntervals, scheduleDueSources } from "@aihot/backend/sources/collect";
import { scheduleMpReconcile } from "@aihot/backend/sources/mp";
import { followXRenames } from "@aihot/backend/sources/x-renames";
import { dajialaConfigured } from "@aihot/backend/providers/dajiala";
import { refreshSourceIcons } from "@aihot/backend/sources/icons";
import { computeHotRanking, snapshotHeat } from "@aihot/backend/events/hot";
import { consolidateProductKeys, linkRelatedStories } from "@aihot/backend/events/consolidate";
import { sweepCards } from "@aihot/backend/events/cardSweep";
import { composeDueReports } from "@aihot/backend/reports/compose";
import { dailyRetention } from "@aihot/backend/operations/retention";
import { submitIndexNow } from "@aihot/backend/operations/indexnow";
import { refreshSitemapNow } from "@aihot/backend/publication/sitemap";
import { submitBaiduPush } from "@aihot/backend/operations/baidu-push";
import { balancesEnabled, fetchProviderBalances } from "@aihot/backend/operations/balances";
import { checkAlerts, sendDigest } from "@aihot/backend/operations/alerts";
import { recoverStaleWork } from "@aihot/backend/operations/recover";
import { forwardPendingFeedback } from "@aihot/backend/operations/feedback";
import { backupConfigured, runBackup } from "@aihot/backend/operations/backup";
import { sourceHealthWeekly } from "@aihot/backend/operations/reports";
import { selectionHealth } from "@aihot/backend/operations/selection-health";
import { checkSourceDrift } from "@aihot/backend/operations/source-drift";

const collecting = process.env.COLLECT_ENABLED === "true";

// Exported for the test that runs a registered timer as the worker would (tests/news-value.test.ts).
export const ENGINE_SCHEDULES: Scheduled[] = [
  { name: "content.sweep", cron: "*/5 * * * *", run: sweepUnprocessed },
  // Full-text translations of newly selected items (model calls; off with MODEL_CALLS_ENABLED=false).
  { name: "content.translate", cron: "*/5 * * * *", run: () => translatePending() },
  { name: "hot.rank", cron: "*/5 * * * *", run: () => computeHotRanking() },
  { name: "hot.snapshot", cron: "2 * * * *", run: () => snapshotHeat() },
  { name: "stories.links", cron: "12 * * * *", run: linkRelatedStories },
  // Launch bursts split one event into same-product stories whose roots differ; this sweep compares
  // their latest major facts and merges only on two SAME_OCCURRENCE verdicts (receipts make unchanged
  // pairs free, so an hourly run costs model calls only where a line actually moved).
  { name: "stories.key-consolidate", cron: "42 * * * *", run: consolidateProductKeys },
  // Cards grouping never compared (a fact that gained a selected report after it was joined, a line that
  // grew before reports faced its cards) are read against each other and give way report by report, never
  // by a merge (events/cardSweep.ts). Unchanged pairs are free, so hourly costs only where a line moved.
  // It applies: sweepCards without `apply` only reports (scripts/sweep-cards.ts reads a list first).
  { name: "cards.sweep", cron: "27 * * * *", run: () => sweepCards({ apply: true }) },
  // Every issue that is due and not written yet, each from its edition time (site/site.ts EDITION_TIMES)
  // at the next half hour; a missed or failed one at the next run.
  { name: "reports.compose", cron: "0,30 * * * *", missed: "once", run: () => composeDueReports() },
  // The deletions the privacy notice promises, once their retention periods are over.
  { name: "ops.retention", cron: "30 3 * * *", missed: "once", run: () => dailyRetention() },
  // IndexNow for added, changed and removed discovery URLs, hourly so a new story or report reaches Bing,
  // and the AI answers that search it, within the hour (off unless INDEXNOW_SUBMIT_ENABLED).
  { name: "seo.indexnow", cron: "50 * * * *", missed: "once", run: () => submitIndexNow() },
  // Sitemap snapshot on the shared data volume every 2 minutes (TTL 5 minutes), so API requests read a file.
  { name: "seo.sitemap", cron: "*/2 * * * *", missed: "once", run: () => refreshSitemapNow() },
  // Baidu's push for URLs new since the last run, within its daily quota (off unless BAIDU_PUSH_ENABLED).
  { name: "seo.baidu-push", cron: "55 * * * *", missed: "once", run: () => submitBaiduPush() },
  // Read provider balances for cost reconciliation (off unless PROVIDER_BALANCE_ENABLED).
  // One catch-up GET refreshes the balance after downtime.
  ...(balancesEnabled() ? [{ name: "ops.balances", cron: "*/15 * * * *", missed: "once" as const, run: fetchProviderBalances }] : []),
  // Work a stopped process left half way becomes visible, and unknown paid requests get their one
  // automatic release; ops.alerts runs in parallel and sees the result by its next run at the latest.
  { name: "ops.recover", cron: "*/10 * * * *", run: () => recoverStaleWork() },
  // State checks every half hour: alerts changed little between ten-minute runs and the scan kept a worker busy.
  { name: "ops.alerts", cron: "*/30 * * * *", run: () => checkAlerts() },
  // One message with other follow-ups and their actual impact (nothing when there are none).
  { name: "ops.digest", cron: "0 9 * * *", missed: "once", run: () => sendDigest() },
  // The day's selection check, kept with the runs: 2026-12-07 to 12-11 went without one because the machine
  // that ran it was asleep each morning. What the checks read of an operator's judgment stays with them.
  { name: "ops.selection-health", cron: "10 9 * * *", missed: "once", run: async () => selectionHealth(new Date()) },
  // The database's sources against the manifest; ops.alerts reports what it finds.
  { name: "ops.source-drift", cron: "30 9 * * *", missed: "once", run: checkSourceDrift },
  // Feedback that did not reach the internal Feishu chat when it was sent (off with FEISHU_INTERNAL_ENABLED).
  { name: "feedback.forward", cron: "*/10 * * * *", run: () => forwardPendingFeedback() },
  // The dump and upload take well over an hour, past the default 3600 s job expiry: pg-boss re-ran it
  // every night (two dumps, two uploads, two local copies), so this one timer outlives the default.
  ...(backupConfigured() ? [{ name: "ops.backup", cron: "10 4 * * *", missed: "once" as const, expireInSeconds: 4 * 3600, run: () => runBackup() }] : []),
  { name: "reports.source-health", cron: "0 9 * * 1", missed: "once", run: () => sourceHealthWeekly() },
  ...(collecting
    ? [
        { name: "sources.schedule", cron: "* * * * *", run: () => scheduleDueSources() },
        { name: "sources.adapt-intervals", cron: "20 4 * * *", missed: "once" as const, run: adaptIntervals },
        // X accounts quiet for a day: a renamed one is followed to its new handle (SocialData, paid per lookup).
        { name: "sources.x-renames", cron: "50 4 * * *", missed: "once" as const, run: () => followXRenames() },
        // Icons are read from the sources' own sites, so they stop with collection. Every two hours:
        // a source newly added by an operator or seed gets its icon the same day it joins.
        { name: "sources.icons", cron: "40 */2 * * *", missed: "once" as const, run: () => refreshSourceIcons() },
      ]
    : []),
  // WeChat official accounts through Dajiala (paid), each once per its interval; only with its key.
  ...(collecting && dajialaConfigured() ? [{ name: "sources.mp-reconcile", cron: "*/15 * * * *", run: () => scheduleMpReconcile() }] : []),
];

export async function registerSchedules(boss: PgBoss) {
  const schedules = [...ENGINE_SCHEDULES, ...serverModules().flatMap((m) => m.schedules ?? [])].filter((s) => s.when?.() ?? true);
  for (const s of schedules) {
    const queue = `cron.${s.name}`;
    await ensureQueue(queue, { policy: "singleton", retryLimit: 1, expireInSeconds: s.expireInSeconds ?? 3600 });
    await boss.schedule(queue, s.cron, {}, { tz: "Asia/Shanghai", missed: s.missed ?? "skip" });
    // Schedules fire at minute boundaries; a 15 s pickup keeps them on time with a third of the polling.
    await boss.work(queue, { pollingIntervalSeconds: 15 }, async () => recordRun(s.name, s.run));
  }
  // Retired or disabled timers must leave no queued work behind, including queues an earlier release
  // already unscheduled. pg-boss deletes the queue's jobs and schedules; job_runs retains its audit.
  const current = new Set(schedules.map((s) => `cron.${s.name}`));
  for (const old of await boss.getQueues()) {
    if (old.name.startsWith("cron.") && !current.has(old.name)) await boss.deleteQueue(old.name);
  }
}
