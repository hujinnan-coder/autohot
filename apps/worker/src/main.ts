// Worker process: queues and schedules for collection, processing, events, reports and ops, and the site's
// modules (site/modules/server.ts).
import { assertProductionSecrets } from "@aihot/backend/config";
import { closeDb } from "@aihot/backend/db";
import { getBoss, LOCK_LOSS_STOP_TIMEOUT_MS, refuseNewJobs, STOP_TIMEOUT_MS, stopBoss, workModuleQueues } from "@aihot/backend/jobs/queue";
import { installModules } from "@aihot/backend/modules";
import { SELECTION_POLICY_MODULE, SERVER_MODULES } from "@aihot/site/modules/server";
import { registerContentJobs } from "@aihot/backend/jobs/content";
import { registerSourceJobs } from "@aihot/backend/jobs/sources";
import { registerEventJobs } from "@aihot/backend/jobs/events";
import { registerNotifyJobs } from "@aihot/backend/jobs/notify";
import { registerPublicationJobs } from "@aihot/backend/jobs/publication";
import { registerSchedules } from "./schedules.ts";
import { ensureContentTargets } from "@aihot/backend/notify/deliver";
import { markStop, noteStopRequested, noteUncleanExit, startHeartbeat } from "@aihot/backend/operations/heartbeat";
import { startApiWatchdog } from "@aihot/backend/operations/watch";
import { acquireWorkerInstance, LOCK_LOST_EXIT } from "@aihot/backend/operations/instance";
import { closeInterruptedRuns } from "@aihot/backend/jobs/runs";
import { logError } from "@aihot/backend/lib/log-error";

installModules([...SERVER_MODULES, ...SELECTION_POLICY_MODULE]);
assertProductionSecrets([["auth", "IMG_PROXY_SIGN_SECRET"]]);

const instance = await acquireWorkerInstance();

// stopBoss also awaits database calls without their own deadline. The normal 500 s limit leaves
// time for releasing the lock and closing the pool within Compose's 515 s stop grace period.
const DRAIN_MARGIN_MS = 30_000;

let heartbeat: NodeJS.Timeout | undefined;
let ready = false;
let stopping: Promise<void> | null = null;
let rearmDrain: ((drainMs: number) => void) | undefined;
let rearmExit: ((drainMs: number) => void) | undefined;

async function drainQueues(drainMs: number, cause: string, lockLost: boolean): Promise<boolean> {
  const started = performance.now();
  let timer: NodeJS.Timeout | undefined;
  let deadline = Infinity;
  const cutoff = new Promise<{ status: "cutoff" }>((resolve) => {
    rearmDrain = (ms) => {
      const timeoutMs = ms + DRAIN_MARGIN_MS;
      const nextDeadline = performance.now() + timeoutMs;
      if (nextDeadline >= deadline) return;
      deadline = nextDeadline;
      clearTimeout(timer);
      timer = setTimeout(() => resolve({ status: "cutoff" }), timeoutMs);
    };
    rearmDrain(drainMs);
  });
  const stopped = stopBoss({ timeoutMs: drainMs, refuseNewJobs: lockLost }).then(
    () => ({ status: "stopped" as const }),
    (error: unknown) => ({ status: "failed" as const, error }),
  );
  try {
    const result = await Promise.race([stopped, cutoff]);
    if (result.status === "failed") throw result.error;
    if (result.status === "stopped") return true;
    console.error(JSON.stringify({ level: "error", msg: "queue drain cut off", cause, waitedMs: Math.round(performance.now() - started) }));
    return false;
  } finally {
    clearTimeout(timer);
    rearmDrain = undefined;
  }
}

/**
 * Drains the queues, then releases the lock and exits with `exitCode`. Idempotent: a later signal or the lock
 * check while it runs joins it, so the queues are drained once and the first cause decides the exit code.
 * `asked` is set when a signal asked for the stop.
 */
function shutdown(exitCode: number, cause: string, drainMs: number, asked = false): Promise<void> {
  if (stopping) return stopping;
  const wasReady = ready;
  const lockLost = exitCode === LOCK_LOST_EXIT;
  stopping = (async () => {
    const started = performance.now();
    console.log(JSON.stringify({ level: exitCode ? "error" : "info", msg: "worker stopping", cause, exitCode }));
    // One absolute deadline covers the drain, even a blocked heartbeat, the lock and the pool.
    // A lost lock may shorten it after the drain has returned. Leave 5 s of the Compose grace.
    let deadline = Infinity;
    let timer: NodeJS.Timeout | undefined;
    let stage = "queues";
    rearmExit = (ms) => {
      const delay = ms + DRAIN_MARGIN_MS + 10_000;
      const next = performance.now() + delay;
      if (next >= deadline) return;
      deadline = next;
      clearTimeout(timer);
      timer = setTimeout(() => {
        console.error(JSON.stringify({ level: "error", msg: "worker shutdown cut off", cause, stage,
          elapsedMs: Math.round(performance.now() - started) }));
        process.exit(exitCode || 1);
      }, delay);
    };
    rearmExit(drainMs);
    clearInterval(heartbeat);
    // Recorded before the drain: cut off at the deadline, this stop interrupted jobs (ops.interrupted covers
    // them) and the next start must not count it as a crash.
    if (asked) await noteStopRequested("worker").catch(() => {});
    let drained = false;
    try {
      // Until startup has finished there is nothing to drain; a queue that is still starting goes with the process.
      if (wasReady) drained = await drainQueues(drainMs, cause, lockLost);
    } finally {
      // Mark before the lock is released: a successor reading the heartbeat afterwards must see it. A drain
      // cut off at the deadline interrupted work in flight (ops.interrupted covers the tasks); marking it
      // clean would hide the stop from the restart check.
      stage = "heartbeat";
      await markStop("worker", exitCode === 0 && (drained || !wasReady)).catch(() => {});
      stage = "instance";
      await instance.release();
    }
    // Startup's own steps may still be awaiting the pool: leave it to the exit instead of pulling it from under them.
    if (!wasReady) return process.exit(exitCode);
    let databaseCloseMs: number | undefined;
    if (drained) {
      const closing = performance.now();
      stage = "database";
      await closeDb();
      databaseCloseMs = Math.round(performance.now() - closing);
    }
    console.log(JSON.stringify({ level: "info", msg: "worker stopped", elapsedMs: Math.round(performance.now() - started), databaseCloseMs }));
    process.exit(exitCode);
  })().catch((error) => {
    console.error(JSON.stringify({ level: "error", msg: "worker shutdown failed", error: logError(error) }));
    process.exit(lockLost ? LOCK_LOST_EXIT : 1);
  });
  return stopping;
}

process.on("SIGTERM", () => { void shutdown(0, "SIGTERM", STOP_TIMEOUT_MS, true); });
process.on("SIGINT", () => { void shutdown(0, "SIGINT", STOP_TIMEOUT_MS, true); });

// A fetch may still return jobs after shutdown has begun, including during an existing signal drain.
void instance.lost.then((loss) => {
  refuseNewJobs();
  rearmDrain?.(LOCK_LOSS_STOP_TIMEOUT_MS);
  rearmExit?.(LOCK_LOSS_STOP_TIMEOUT_MS);
  console.error(JSON.stringify({ level: "error", msg: "worker lost its instance lock", reason: loss.reason, detail: loss.detail }));
  return shutdown(LOCK_LOST_EXIT, `instance lock lost: ${loss.reason}`, LOCK_LOSS_STOP_TIMEOUT_MS);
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
if (!stopping) await noteUncleanExit("worker").catch(() => {});
if (!stopping) {
  heartbeat = startHeartbeat("worker");
  startApiWatchdog();
  console.log(JSON.stringify({ level: "info", msg: "worker started", pid: process.pid }));
  ready = true;
}
