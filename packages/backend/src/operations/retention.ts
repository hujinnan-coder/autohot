// Daily housekeeping: expired leases, old run history, events the hub took, feedback screenshots left behind, derived
// caches and Content-Security-Policy reports, and the site's modules' own periods (their server.ts retention). Paid receipts keep their rows, amounts and usage — the ledger
// the cost views read; 30-day-idle received/completed receipts' bodies leave and are marked bodies_pruned so the next
// request buys again instead of reusing emptiness (providers/receipts.ts: pruneReceiptBodies). Attempt rows are not
// touched: the cost views estimate from usage and the refusal alerts read the last error. Embedding
// vectors are kept in the embeddings table, not twice (providers/embeddings.ts).
import { readdir, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { config } from "../config.ts";
import { sql } from "../db.ts";
import { pruneCspReports } from "./csp.ts";
import { expireFeedbackBans, pruneFeedbackSubmissionState, screenshotPath } from "./feedback.ts";
import { pruneReceiptBodies } from "../providers/receipts.ts";
import { serverModules } from "../modules.ts";

/** Removes files under `dir` last written more than `maxAgeMs` ago. */
async function removeOlderThan(dir: string, maxAgeMs: number, now: number, keep?: ReadonlySet<string>): Promise<number> {
  let removed = 0;
  function unavailable(error: NodeJS.ErrnoException) {
    if (keep && error.code !== "ENOENT") throw error;
  }
  const walk = async (d: string): Promise<void> => {
    const entries = await readdir(d, { withFileTypes: true }).catch(error => { unavailable(error); return []; });
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (keep?.has(p)) continue;
      if (e.isDirectory()) {
        await walk(p);
        continue;
      }
      const info = await stat(p).catch(error => { unavailable(error); return null; });
      if (info && now - info.mtimeMs > maxAgeMs) {
        try {
          await unlink(p);
          removed += 1;
        } catch (error) { unavailable(error as NodeJS.ErrnoException); }
      }
    }
  };
  await walk(dir);
  return removed;
}

/** Lock against reopening before touching a local file. Keep the handling record and any
 * earlier erasure notice. A failed unlink must leave the reference available for the next run. */
async function expireClosedFeedback(now: Date) {
  const contacts = new Date(+now - 30 * 86400_000);
  const bodies = new Date(+now - 180 * 86400_000);
  return sql.begin(async tx => {
    const due = await tx<{ id: number; screenshot_key: string | null }[]>`
      SELECT id, screenshot_key FROM feedback
      WHERE ((status IN ('resolved','spam') AND closed_at <= ${contacts}) OR erased_at IS NOT NULL OR screenshot_delete_pending)
        AND (email IS NOT NULL OR screenshot_key IS NOT NULL)
      ORDER BY id FOR UPDATE`;
    const stuck: number[] = [];
    for (const row of due) {
      const file = screenshotPath(row.screenshot_key);
      if (file) await unlink(file).catch(error => { if (error.code !== "ENOENT") stuck.push(row.id); });
    }
    if (due.length) await tx`UPDATE feedback SET email = NULL, forward_error = NULL,
      screenshot_delete_pending = id = ANY(${stuck}::bigint[]),
      screenshot_key = CASE WHEN id = ANY(${stuck}::bigint[]) THEN screenshot_key END, updated_at = now()
      WHERE id IN ${tx(due.map(r => r.id))}`;
    const expired = await tx`UPDATE feedback SET content = '（已到期清除）', page_url = NULL, forward_error = NULL, updated_at = now()
      WHERE status IN ('resolved','spam') AND closed_at <= ${bodies}
        AND (content NOT IN ('（已到期清除）', '（已按要求删除）') OR page_url IS NOT NULL OR forward_error IS NOT NULL)`;
    return { stuck, expiredFeedbackContacts: due.length, expiredFeedbackBodies: expired.count };
  });
}

export async function dailyRetention(now = new Date()) {
  // The modules' periods first (their aggregates before their deletions, as the engine's).
  const modules: Record<string, unknown> = {};
  for (const m of serverModules()) if (m.retention) Object.assign(modules, await m.retention(now));
  const leases = await sql`DELETE FROM delivery_leases WHERE expires_at < ${now}`;
  const expiredFeedbackBans = await sql.begin(tx => expireFeedbackBans(tx, now));
  const expiredFeedbackState = await pruneFeedbackSubmissionState(now);
  const { stuck, ...expiredFeedback } = await expireClosedFeedback(now);
  // Scheduled-task history: 30 days (failures 90) is enough for the runs view.
  const runs = await sql`DELETE FROM job_runs WHERE started_at < ${new Date(now.getTime() - 30 * 86400_000)} AND (status IS DISTINCT FROM 'failed' OR started_at < ${new Date(now.getTime() - 90 * 86400_000)})`;
  const monthMs = 30 * 86400_000;
  const heatHours = await sql`DELETE FROM story_heat_hourly WHERE hour < ${new Date(now.getTime() - monthMs)}`;
  // Paid receipts: bodies of receipts idle for 30 days leave (marked bodies_pruned). Attempt rows and
  // everything on them stay: the cost views estimate from usage and the refusal alerts read the last error.
  const receiptBodies = await pruneReceiptBodies(now);
  // Fetch history: the runs view and the weekly source reviews look back days; a month is ample.
  // Each source's latest ok and latest failed run stay whatever their age: sourcesFailing judges by
  // the last ok/failed row, and deleting it would report a recovery nobody earned.
  const fetchRuns = await sql`DELETE FROM fetch_runs
    WHERE started_at < ${new Date(now.getTime() - monthMs)}
      AND ( (status = 'ok' AND EXISTS (SELECT 1 FROM fetch_runs n WHERE n.source_id = fetch_runs.source_id AND n.status = 'ok' AND (n.started_at, n.id) > (fetch_runs.started_at, fetch_runs.id)))
         OR (status = 'failed' AND EXISTS (SELECT 1 FROM fetch_runs n WHERE n.source_id = fetch_runs.source_id AND n.status = 'failed' AND (n.started_at, n.id) > (fetch_runs.started_at, fetch_runs.id)))
         OR status NOT IN ('ok', 'failed') )`;
  // Events the hub took (notify/agent.ts): their readers look back a day (handoff counts) or a week (Token
  // 羊毛's effectiveness). Undelivered ones stay for their retries. An agent-only problem still open after
  // the month is handed over once more, which is wanted.
  const agentEvents = await sql`DELETE FROM settings WHERE key LIKE 'webhook.event.%' AND value->>'accepted' = 'true'
    AND (value->>'queuedAt')::timestamptz < ${new Date(now.getTime() - monthMs)}`;
  // The eight-day sweep is for orphaned uploads only. An open case may still need its only copy.
  let deletedScreenshots = 0;
  {
    const linked = await sql<{ screenshot_key: string }[]>`SELECT screenshot_key FROM feedback WHERE screenshot_key LIKE 'local:%'`;
    const keep = new Set(linked.flatMap(row => screenshotPath(row.screenshot_key) ?? []));
    deletedScreenshots = await removeOlderThan(path.join(config.dataDir, "feedback-screenshots"), 8 * 86400_000, now.getTime(), keep);
  }
  // Derived caches (proxied images, share cards and posters) are rebuilt on demand.
  const prunedCache = (await removeOlderThan(path.join(config.dataDir, "imgcache"), monthMs, now.getTime())) + (await removeOlderThan(path.join(config.dataDir, "ogcache"), monthMs, now.getTime()));
  // Content-Security-Policy reports (csp.ts), a file per Beijing day: the two clean weeks that let the policy be
  // enforced never need the month before.
  const deletedCspReports = await pruneCspReports(now);
  if (stuck.length) throw new Error(`Feedback screenshots not removed for reports: ${stuck.join(", ")}`);
  return {
    ...modules,
    deletedLeases: leases.count,
    expiredFeedbackBans,
    expiredFeedbackState,
    ...expiredFeedback,
    deletedJobRuns: runs.count,
    deletedHeatHours: heatHours.count,
    ...receiptBodies,
    deletedFetchRuns: fetchRuns.count,
    deletedAgentEvents: agentEvents.count,
    deletedScreenshots,
    prunedCache,
    deletedCspReports,
  };
}
