// Runs view: task timeline, queue backlog, source lag, error classes, process
// heartbeats, and the receipts and deliveries whose outcome needs an operator (resolved in
// operations/recover.ts and notify/deliver.ts).
import type { AdminRuns, BeforeJson } from "@aihot/contracts/admin";
import { sql } from "../db.ts";
import type { Heartbeat } from "../operations/heartbeat.ts";
import { audit } from "../audit.ts";
import { failureGroupSql, requeueFailed } from "../jobs/content.ts";
import { groupingOverview, waitingSelectedNews } from "../operations/grouping.ts";
import { awaitingRelease, budgetMessage, currentReceiptSubject } from "../providers/receipts.ts";
import { balanceRunway } from "../operations/balances.ts";
import { spendPace } from "../operations/spend-pace.ts";
import { selectedCondition } from "../publication/scope.ts";
import { paidSource } from "../sources/collect.ts";
import { judgedReports } from "../reports/edition.ts";
import { dueDaily } from "../reports/compose.ts";
import { addDays, beijingAt } from "@aihot/contracts/time";
import { EDITION_TIMES } from "@aihot/site";
import { config, isProduction } from "../config.ts";
import { DISK_USED_ALERT, diskUse } from "../operations/alerts.ts";

const STALE_HEARTBEAT_MS = 3 * 60_000;

type Runs = BeforeJson<AdminRuns>;

export async function runsOverview(): Promise<Runs> {
  // Only the worker initializes pg-boss. Before its first boot, the other diagnostics still work.
  const [{ emergency }, [tables]] = await Promise.all([
    spendPace(),
    sql<{ ready: boolean }[]>`SELECT to_regclass('pgboss.job') IS NOT NULL AND to_regclass('pgboss.schedule') IS NOT NULL AS ready`,
  ]);
  const queueReady = tables!.ready;
  const end = beijingAt(addDays(dueDaily(), 1), EDITION_TIMES.daily);
  const since = new Date(+end - 86_400_000);
  const pause = sql`CASE
    WHEN coalesce(last_error,'') LIKE ${budgetMessage("%", "provider")} THEN 'provider'
    WHEN coalesce(last_error,'') LIKE ${budgetMessage("%", "%")} THEN substring(last_error FROM '[(]([a-z]+)[)]$')
    WHEN ${emergency} AND (${paidSource()}) THEN 'emergency'
  END`;
  const [
    heartbeats,
    latest,
    timeline,
    queues,
    failedJobs,
    lagging,
    receipts,
    receiptIssues,
    deliveries,
    errors,
    ingest,
    grouping,
    [retrying],
    [sources], important, waits, [pipeline], judged, recoveries, runway, disk,
  ] = await Promise.all([
    sql<{ key: string; value: Heartbeat; updated_at: Date }[]>`SELECT key, value, updated_at FROM settings WHERE key LIKE 'heartbeat.%' ORDER BY key`,
    queueReady ? sql<Runs["jobs"]>`
      WITH current_jobs AS (
        -- Start with live schedules, so each indexed lookup reads one task rather than all history; a task
        -- scheduled under several keys is still one task.
        SELECT DISTINCT substring(name FROM 6) AS job FROM pgboss.schedule WHERE name LIKE 'cron.%'
      )
      SELECT current_jobs.job, latest.*, counts.failed_24h, counts.runs_24h,
        (SELECT finished_at FROM job_runs WHERE job = current_jobs.job AND status = 'ok' ORDER BY started_at DESC LIMIT 1) AS last_ok
      FROM current_jobs
      JOIN LATERAL (
        SELECT started_at, finished_at, status, left(error, 400) AS error FROM job_runs
        WHERE job = current_jobs.job ORDER BY started_at DESC, id DESC LIMIT 1
      ) latest ON true
      CROSS JOIN LATERAL (
        SELECT count(*) FILTER (WHERE status = 'failed')::int AS failed_24h, count(*)::int AS runs_24h
        FROM job_runs WHERE job = current_jobs.job AND started_at > now() - interval '24 hours'
      ) counts ORDER BY current_jobs.job` : [],
    sql<Runs["timeline"]>`SELECT id, job, started_at, finished_at, status, left(error, 300) AS error FROM job_runs ORDER BY started_at DESC, id DESC LIMIT 80`,
    queueReady ? sql<Runs["queues"]>`
      SELECT name, state, count(*)::int AS n, min(created_on) AS oldest FROM pgboss.job
      WHERE state IN ('created', 'retry', 'active') GROUP BY 1, 2 ORDER BY 1, 2` : [],
    queueReady ? sql<Runs["failedJobs"]>`
      SELECT name, count(*)::int AS failed, max(completed_on) AS last, left((array_agg(output::text ORDER BY completed_on DESC))[1], 300) AS last_output
      FROM pgboss.job WHERE state = 'failed' AND completed_on > now() - interval '24 hours' GROUP BY 1 ORDER BY 2 DESC, 1` : [],
    sql<Runs["lagging"]>`
      SELECT id, name, kind, health, fail_count, last_ok_at, last_fetch_at, next_fetch_at, interval_minutes, left(last_error, 200) AS last_error
      FROM sources
      WHERE enabled AND kind NOT IN ('mp_account', 'external') AND (${pause}) IS NULL
        AND (health = 'failing' OR next_fetch_at < now() - interval '30 minutes' OR last_ok_at < now() - make_interval(mins => greatest(interval_minutes * 6, 360)))
      ORDER BY health = 'failing' DESC, next_fetch_at, id LIMIT 60`,
    sql<{ status: string; n: number }[]>`SELECT status, count(*)::int AS n FROM receipts WHERE created_at > now() - interval '7 days' GROUP BY 1 ORDER BY 1`,
    sql<Runs["receipts"]["issues"]>`
      SELECT id, service, model, purpose, ${currentReceiptSubject()} AS subject, status, attempts, bodies_pruned,
             left(error, 240) AS error, created_at, updated_at FROM receipts r
      WHERE ${awaitingRelease(sql`r`)} OR (status = 'failed' AND updated_at > now() - interval '3 days')
        OR (status = 'pending' AND updated_at < now() - interval '15 minutes')
        OR (status = 'received' AND NOT bodies_pruned AND received_at < now() - interval '30 minutes')
      ORDER BY status = 'unknown' DESC, updated_at DESC, id DESC LIMIT 40`,
    sql<Runs["deliveries"]>`
      SELECT id, target_key, subject_kind, subject_id, status, attempts, left(response, 240) AS response, created_at, updated_at FROM deliveries
      WHERE status IN ('unknown', 'failed') OR (status = 'sending' AND updated_at < now() - interval '15 minutes')
      ORDER BY status = 'unknown' DESC, updated_at DESC, id DESC LIMIT 40`,
    sql<Runs["errors"]>`
      SELECT ${failureGroupSql()} AS error, count(*)::int AS n, max(discovered_at) AS last,
             (array_agg(id ORDER BY discovered_at DESC))[1] AS example
      FROM articles WHERE processing_state = 'failed' AND discovered_at > now() - interval '30 days' GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 20`,
    sql<Runs["ingest"]>`SELECT client, kind, status, left(error, 200) AS error, summary, created_at FROM ingest_events ORDER BY created_at DESC, id DESC LIMIT 20`,
    queueReady ? waitingSelectedNews() : [],
    // Articles waiting to retry after a passing provider problem (they are not failed).
    sql<{ n: number; next: Date | null }[]>`
      SELECT count(*)::int AS n, min(processing_retry_at) AS next FROM articles WHERE processing_state = 'new' AND processing_attempts > 0 AND processing_wait IS NULL`,
    sql<Runs["health"]["sources"][]>`
      SELECT count(*) FILTER (WHERE enabled)::int AS enabled,
        count(*) FILTER (WHERE enabled AND health = 'ok' AND reason IS NULL)::int AS healthy,
        count(*) FILTER (WHERE NOT enabled)::int AS disabled,
        count(*) FILTER (WHERE enabled AND reason <> 'provider')::int AS paused,
        count(*) FILTER (WHERE enabled AND reason = 'provider')::int AS provider
      FROM (SELECT enabled, health, ${pause} AS reason FROM sources WHERE kind <> 'external') s`,
    sql<Runs["health"]["important"]>`
      SELECT id, name, last_ok_at FROM sources WHERE enabled AND tier IN ('T1','T1_5') AND kind <> 'external'
      ORDER BY last_ok_at NULLS FIRST, id LIMIT 5`,
    sql<Runs["health"]["waits"]>`
      WITH pauses AS (
        SELECT 'source' AS step, ${pause} AS reason, id AS source_id,
          CASE WHEN last_error LIKE ${budgetMessage("%", "%")} THEN last_fetch_at ELSE next_fetch_at END AS since,
          next_fetch_at AS retry FROM sources WHERE enabled AND kind <> 'external'
        UNION ALL
        SELECT processing_wait->>'step', processing_wait->>'window', source_id, (processing_wait->>'since')::timestamptz,
          processing_retry_at FROM articles WHERE processing_state = 'new' AND processing_wait IS NOT NULL
        UNION ALL
        SELECT 'group', substring(grouping_error FROM '[(]([a-z]+)[)]$'), source_id, NULL, NULL FROM articles
          WHERE grouping_status = 'pending' AND processing_state = 'analyzed' AND grouping_error LIKE ${"%" + budgetMessage("%","%")}
      )
      SELECT step, reason, count(*)::int AS tasks, count(DISTINCT source_id)::int AS sources,
        min(since) FILTER (WHERE since <= now()) AS since, min(retry) FILTER (WHERE retry > now()) AS retry
      FROM pauses WHERE reason IS NOT NULL GROUP BY step, reason ORDER BY step, reason`,
    // Bound the comparison to recent editorial material. A manual decision or a downstream
    // selection rule can legitimately change the result, so flag stale versions separately.
    sql<Runs["health"]["pipeline"][]>`
      WITH recent AS (
        SELECT a.id, a.body_status, a.processing_state, a.grouping_status, an.relevance, an.id AS analysis_id,
          p.analysis_id AS published_id, ${selectedCondition(new Date())} AS selected, an.selected AS analyzed,
          o.article_id IS NOT NULL AS manual
        FROM articles a JOIN sources s ON s.id = a.source_id
        LEFT JOIN LATERAL (SELECT id, selected, relevance FROM analyses
          WHERE article_id = a.id AND input_revision = a.revision ORDER BY id DESC LIMIT 1) an ON true
        LEFT JOIN publications p ON p.article_id = a.id
        LEFT JOIN editorial_overrides o ON o.article_id = a.id
        WHERE a.discovered_at >= now() - interval '24 hours' AND s.participation_mode = 'editorial'
      ), compared AS (
        SELECT *, NOT manual AND selected AND NOT analyzed AS differs FROM recent
      )
      SELECT count(*) FILTER (WHERE body_status='unconfirmed')::int AS unconfirmed,
        count(*) FILTER (WHERE processing_state='new')::int AS analysis,
        count(*) FILTER (WHERE processing_state='analyzed' AND grouping_status='pending' AND relevance='pass')::int AS grouping,
        count(*) FILTER (WHERE analysis_id IS NOT NULL AND published_id IS DISTINCT FROM analysis_id AND NOT manual)::int AS publication,
        count(*) FILTER (WHERE differs)::int AS differences, min(id) FILTER (WHERE differs) AS example FROM compared`,
    judgedReports(since, end),
    sql<Runs["health"]["recoveries"]>`
      SELECT split_part(key,'.',3) AS role, (value->>'recoveredAt')::timestamptz AS at FROM settings
      WHERE key IN ('watchdog.observed.api','watchdog.observed.worker') AND value ? 'recoveredAt' ORDER BY at DESC`,
    balanceRunway(7),
    // Docker mounts the same data volume in the API and worker.
    isProduction ? diskUse(config.dataDir) : null,
  ]);
  const now = Date.now();
  return {
    checkedAt: new Date(now).toISOString(), queueReady,
    disk: disk && { ...disk, warning: disk.used / disk.total >= DISK_USED_ALERT },
    health: { sources: sources!, important, waits, pipeline: pipeline!, daily: { end, judged }, recoveries, runway },
    processes: heartbeats.map((h) => ({
      role: h.key.slice("heartbeat.".length),
      ...h.value,
      at: h.updated_at,
      alive: now - h.updated_at.getTime() < STALE_HEARTBEAT_MS,
    })),
    jobs: latest,
    timeline,
    queues,
    failedJobs,
    grouping: groupingOverview(grouping, now),
    lagging,
    receipts: { counts: Object.fromEntries(receipts.map((r) => [r.status, r.n])), issues: receiptIssues },
    deliveries,
    errors,
    retrying: { count: retrying?.n ?? 0, next: retrying?.next ?? null },
    ingest,
  };
}

/** Failed articles (one failure group, or all of the last 30 days) back into processing. */
export async function requeueFailedArticles(input: { group: string | null; reason: string }, actor: string) {
  if (!input.reason?.trim()) throw new Error("reason is required");
  const result = await requeueFailed(input.group);
  await audit(actor, "processing.requeue", input.group ? `failure:${input.group.slice(0, 80)}` : "failure:all", input.reason, null, result);
  return result;
}
