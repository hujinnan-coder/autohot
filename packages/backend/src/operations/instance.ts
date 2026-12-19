import { setTimeout as sleep } from "node:timers/promises";
import postgres from "postgres";
import { config } from "../config.ts";
import { sql } from "../db.ts";

/**
 * Exit status of a worker that stopped because it could no longer prove it holds the instance lock.
 * Neither 0 (a normal stop) nor 1 (a crash), so the restart reason can be read off the exit code.
 */
export const LOCK_LOST_EXIT = 75;

/** Why a worker stopped trusting its instance lock. */
export interface LockLoss {
  /** closed: the database ended the lock's session; timeout: a check got no answer in time; unheld: the session no longer had the lock; error: the check failed. */
  reason: "closed" | "timeout" | "unheld" | "error";
  detail: string;
  at: Date;
}

export interface WorkerInstance {
  /** Resolves once the lock can no longer be confirmed held; never rejects. A normal release does not resolve it. */
  lost: Promise<LockLoss>;
  /** Unlock and close the lock's session. Idempotent and never throws: a session that is already gone has released its lock itself. */
  release(): Promise<void>;
}

class CheckTimeout extends Error {}

/**
 * Hold the worker lock on one dedicated PostgreSQL session, and stop the worker when that session can no longer
 * be shown to hold it.
 *
 * The session is a connection of its own, not one reserved from the pool: when a pooled connection's backend
 * ends, nothing reports it, and the next query on that handle throws from a timer callback, uncaught. Here the
 * end of the session is an event, and the check below runs on the session itself.
 */
export async function acquireWorkerInstance(
  { key = "worker_instance", waitMs = 540_000, intervalMs = 5000, checkIntervalMs = 5000, checkTimeoutMs = 10_000 }: {
    key?: string; waitMs?: number; intervalMs?: number; checkIntervalMs?: number; checkTimeoutMs?: number;
  } = {},
): Promise<WorkerInstance> {
  // Kept from when the lock held one of the pool's connections: the worker has never been run on a single
  // pooled connection, and still refuses to start on one.
  if (sql.options.max < 2) throw new Error(`DATABASE_POOL_MAX is ${sql.options.max}; the worker needs at least 2`);

  let state: "acquiring" | "held" | "lost" | "released" = "acquiring";
  let disconnected = false;
  let resolveLost!: (loss: LockLoss) => void;
  const lost = new Promise<LockLoss>((resolve) => { resolveLost = resolve; });
  /** Records the first loss only; a loss after a release started, or during the wait for the lock, is none. */
  const lose = (reason: LockLoss["reason"], detail: string) => {
    if (state !== "held") return;
    state = "lost";
    clearTimeout(timer);
    resolveLost({ reason, detail, at: new Date() });
  };

  const session = postgres(config.databaseUrl, {
    max: 1,
    // The lock lives and dies with this one session: nothing may close it for idling or replace it of old age.
    max_lifetime: null,
    fetch_types: false,
    connect_timeout: 10,
    onnotice: () => {},
    // A session-level advisory lock ends with its session, so a closed connection is a released lock.
    onclose: () => {
      disconnected = true;
      lose("closed", "the database closed the lock's connection");
    },
  });

  let timer: NodeJS.Timeout | undefined;
  let checking: Promise<void> | null = null;
  /** Set when a statement timed out: the session is not answering, so there is no point in unlocking on it. */
  let unanswered = false;
  /** A statement on the lock's session that gives up when the session has not answered it in time. */
  function bounded<Rows extends readonly postgres.MaybeRow[]>(statement: postgres.PendingQuery<Rows>): Promise<Rows> {
    let timeout: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_, reject) => { timeout = globalThis.setTimeout(() => reject(new CheckTimeout()), checkTimeoutMs); });
    return Promise.race([statement, expired]).catch((error) => {
      unanswered ||= error instanceof CheckTimeout;
      throw error;
    }).finally(() => clearTimeout(timeout));
  }

  function schedule() {
    if (state !== "held") return;
    timer = setTimeout(() => {
      // One check at a time: the next is timed once this one has settled, so a slow database piles up none.
      checking = check().finally(() => { checking = null; schedule(); });
    }, checkIntervalMs);
    timer.unref();
  }

  async function check(): Promise<void> {
    if (state !== "held") return;
    try {
      // Whether this very session still holds this very lock: that the database answers says nothing, a
      // reconnected session answers just as well with no lock on it.
      const [row] = await bounded(session<{ held: boolean }[]>`
        SELECT EXISTS (SELECT 1 FROM pg_locks
          WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
            AND classid = ((hashtext(${key})::bigint >> 32) & 4294967295)::oid
            AND objid = (hashtext(${key})::bigint & 4294967295)::oid AND objsubid = 1) AS held`);
      if (state === "held" && !row?.held) lose("unheld", "the lock's session no longer holds it");
    } catch (error) {
      // Past a timeout the session is not answering, whether the lock is still considered held or a release is waiting.
      if (state !== "held") return;
      // An in-flight query can observe the backend termination before onclose.
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (code === "ECONNRESET" || code === "CONNECTION_CLOSED" || code === "57P01" || code === "EPIPE") {
        lose("closed", "the database closed the lock's connection");
        return;
      }
      lose(error instanceof CheckTimeout ? "timeout" : "error",
        error instanceof CheckTimeout ? `the lock check got no answer within ${checkTimeoutMs} ms` : `the lock check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  let releasing: Promise<void> | null = null;
  function release(): Promise<void> {
    return (releasing ??= (async () => {
      const held = state === "held";
      state = "released";
      clearTimeout(timer);
      // A check that already went out settles on its own; its answer no longer counts, only whether it came.
      await checking;
      // A statement on a disconnected client would try to open a new session, which cannot unlock the old one.
      if (held && !unanswered && !disconnected) {
        try {
          await bounded(session`SELECT pg_advisory_unlock(hashtext(${key}))`);
        } catch {
          // The session is gone or not answering: its lock goes when it ends below.
        }
      }
      // A session that answers is closed politely; one that does not is cut off at once.
      await session.end({ timeout: held && !unanswered && !disconnected ? 5 : 0 }).catch(() => {});
    })());
  }

  const started = performance.now();
  const deadline = started + waitMs;
  let waiting = false;
  try {
    do {
      const [row] = await bounded(session<{ locked: boolean; pid: number }[]>`
        SELECT pg_try_advisory_lock(hashtext(${key})) AS locked, pg_backend_pid() AS pid`);
      if (row?.locked) {
        state = "held";
        schedule();
        // When a waiting worker got the lock, and on which session: "worker started" comes only after the rest of its startup.
        console.log(JSON.stringify({ level: "info", msg: "instance lock acquired", key, session: row.pid, waitedMs: Math.round(performance.now() - started) }));
        return { lost, release };
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      if (!waiting) {
        console.log(JSON.stringify({ level: "info", msg: "another worker is running, waiting for it to exit" }));
        waiting = true;
      }
      await sleep(Math.min(intervalMs, remaining));
    } while (performance.now() < deadline);
    throw new Error(`Another worker is running and did not exit after waiting ${waitMs / 1000} seconds`);
  } catch (error) {
    await session.end({ timeout: 0 }).catch(() => {});
    throw error;
  }
}
