// Worker process: queues and schedules for collection, processing, events, reports and ops, and the site's
// modules (site/modules/server.ts).
import { assertProductionSecrets } from "@aihot/backend/config";
import { closeDb } from "@aihot/backend/db";
import { getBoss, stopBoss, workModuleQueues } from "@aihot/backend/jobs/queue";
import { installModules } from "@aihot/backend/modules";
import { SELECTION_POLICY_MODULE, SERVER_MODULES } from "@aihot/site/modules/server";
import { registerContentJobs } from "@aihot/backend/jobs/content";
import { registerSourceJobs } from "@aihot/backend/jobs/sources";
import { registerEventJobs } from "@aihot/backend/jobs/events";
import { registerNotifyJobs } from "@aihot/backend/jobs/notify";
import { registerPublicationJobs } from "@aihot/backend/jobs/publication";
import { registerSchedules } from "./schedules.ts";
import { ensureContentTargets } from "@aihot/backend/notify/deliver";
import { startHeartbeat } from "@aihot/backend/operations/heartbeat";
import { acquireWorkerInstance, LOCK_LOST_EXIT } from "@aihot/backend/operations/instance";
import { closeInterruptedRuns } from "@aihot/backend/jobs/runs";
import { logError } from "@aihot/backend/lib/log-error";

installModules([...SERVER_MODULES, ...SELECTION_POLICY_MODULE]);
assertProductionSecrets([["auth", "IMG_PROXY_SIGN_SECRET"]]);

const instance = await acquireWorkerInstance();

let heartbeat: NodeJS.Timeout | undefined;
let ready = false;
let stopping: Promise<void> | null = null;

/**
 * Drains the queues, then releases the lock and exits with `exitCode`. Idempotent: a later signal or the lock
 * check while it runs joins it, so the queues are drained once and the first cause decides the exit code.
 */
function shutdown(exitCode: number, cause: string): Promise<void> {
  if (stopping) return stopping;
  stopping = (async () => {
    const started = performance.now();
    console.log(JSON.stringify({ level: exitCode ? "error" : "info", msg: "worker stopping", cause, exitCode }));
    clearInterval(heartbeat);
    try {
      // Until startup has finished there is nothing to drain; a queue that is still starting goes with the process.
      if (ready) await stopBoss();
    } finally {
      await instance.release();
    }
    // Startup's own steps may still be awaiting the pool: leave it to the exit instead of pulling it from under them.
    if (!ready) return process.exit(exitCode);
    const closing = performance.now();
    await closeDb();
    console.log(JSON.stringify({ level: "info", msg: "worker stopped", elapsedMs: Math.round(performance.now() - started),
      databaseCloseMs: Math.round(performance.now() - closing) }));
    process.exit(exitCode);
  })().catch((error) => {
    console.error(JSON.stringify({ level: "error", msg: "worker shutdown failed", error: logError(error) }));
    process.exit(1);
  });
  return stopping;
}

// The lock's session ended or can no longer be read: from here nothing new starts, and what is running drains.
void instance.lost.then((loss) => {
  console.error(JSON.stringify({ level: "error", msg: "worker lost its instance lock", reason: loss.reason, detail: loss.detail }));
  return shutdown(LOCK_LOST_EXIT, `instance lock lost: ${loss.reason}`);
});

await ensureContentTargets();
await closeInterruptedRuns();
const boss = await getBoss({ supervise: true });
await registerContentJobs(boss);
if (process.env.COLLECT_ENABLED === "true") await registerSourceJobs(boss);
await registerEventJobs(boss);
await registerNotifyJobs(boss);
await registerPublicationJobs(boss);
await workModuleQueues(boss);
await registerSchedules(boss);
heartbeat = startHeartbeat("worker");
console.log(JSON.stringify({ level: "info", msg: "worker started", pid: process.pid }));
ready = true;
process.on("SIGTERM", () => { void shutdown(0, "SIGTERM"); });
process.on("SIGINT", () => { void shutdown(0, "SIGINT"); });
