import { setTimeout } from "node:timers/promises";
import { sql } from "../db.ts";

/** Hold the worker lock on one reserved PostgreSQL session until the queues have drained. */
export async function acquireWorkerInstance(
  { key = "worker_instance", waitMs = 540_000, intervalMs = 5000 }: { key?: string; waitMs?: number; intervalMs?: number } = {},
): Promise<{ release(): Promise<void> }> {
  const reserved = await sql.reserve();
  const deadline = performance.now() + waitMs;
  let waiting = false;
  try {
    do {
      const [row] = await reserved<{ locked: boolean }[]>`SELECT pg_try_advisory_lock(hashtext(${key})) AS locked`;
      if (row?.locked) {
        return {
          async release() {
            try {
              await reserved`SELECT pg_advisory_unlock(hashtext(${key}))`;
            } finally {
              reserved.release();
            }
          },
        };
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      if (!waiting) {
        console.log(JSON.stringify({ level: "info", msg: "another worker is running, waiting for it to exit" }));
        waiting = true;
      }
      await setTimeout(Math.min(intervalMs, remaining));
    } while (performance.now() < deadline);
    throw new Error(`Another worker is running and did not exit after waiting ${waitMs / 1000} seconds`);
  } catch (error) {
    reserved.release();
    throw error;
  }
}
