// Process heartbeats for the runs view and the watchdog: one settings row per process role.
import { hostname } from "node:os";
import { sql } from "../db.ts";

const startedAt = new Date().toISOString();
const pendingBeats = new Map<string, Promise<void>>();

/** What a process writes to `settings.heartbeat.<role>` (the runs view and the watchdog read it). */
export type Heartbeat = {
  v: 2;
  pid: number;
  host: string;
  release: string;
  startedAt: string;
  at: string;
  clean?: boolean;
  stoppedAt?: string;
  port?: number;
  stopRequestedAt?: string;
};

async function beat(role: string, extra?: Record<string, unknown>) {
  const value: Heartbeat = { ...extra, v: 2, pid: process.pid, host: hostname(), release: process.env.AIHOT_RELEASE ?? "dev", startedAt, at: new Date().toISOString() };
  await sql`INSERT INTO settings (key, value, updated_by) VALUES (${`heartbeat.${role}`}, ${sql.json(value)}, ${role})
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`;
}

/** Beats now and every minute until the process exits. */
export function startHeartbeat(role: string, extra?: Record<string, unknown>): NodeJS.Timeout {
  const tick = () => {
    if (pendingBeats.has(role)) return;
    pendingBeats.set(role, beat(role, extra).catch(() => {}).finally(() => pendingBeats.delete(role)));
  };
  tick();
  const timer = setInterval(tick, 60_000);
  timer.unref();
  return timer;
}

export async function markStop(role: string, clean: boolean): Promise<void> {
  // A last beat already in flight could overwrite the marker even after its timer was cleared. The row is
  // also only ours while it still carries this process's startedAt: when a replacement process already
  // beats, the process it replaced must not mark the replacement as cleanly stopped.
  await pendingBeats.get(role);
  await sql`UPDATE settings SET value = value || ${sql.json({ clean, stoppedAt: new Date().toISOString() })}
    WHERE key = ${`heartbeat.${role}`} AND value->>'startedAt' = ${startedAt}`;
}

/** A stop was asked for (a deploy's signal). Written before the queues drain, so it stands even if the drain is cut off. */
export async function noteStopRequested(role: string): Promise<void> {
  // The same two guards as markStop: a beat in flight lands first, and the row is only ours while it carries
  // this process's startedAt.
  await pendingBeats.get(role);
  await sql`UPDATE settings SET value = value || ${sql.json({ stopRequestedAt: new Date().toISOString() })}
    WHERE key = ${`heartbeat.${role}`} AND value->>'startedAt' = ${startedAt}`;
}

export async function noteUncleanExit(role: string): Promise<void> {
  const [previous] = await sql<{ value: Heartbeat }[]>`SELECT value FROM settings WHERE key = ${`heartbeat.${role}`}`;
  // Heartbeats from older releases cannot say whether their process shut down cleanly.
  if (previous?.value.v !== 2 || previous.value.clean === true) return;
  // A stop that was asked for and cut off before the queues emptied is a deploy restart against jobs that run
  // for minutes, not a crash: ops.interrupted reports the jobs it cut. Only a process that ended unasked counts
  // (2026-12-26: nine deploys in a day read as a crash loop while the worker was fine).
  if (previous.value.stopRequestedAt) return;
  const now = new Date();
  const hourAgo = new Date(now.getTime() - 3600_000);
  await sql`INSERT INTO settings (key, value, updated_by)
    VALUES (${`alerts.unclean-exit.${role}`}, ${sql.json({ at: now.toISOString(), n: 1 })}, ${role})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value || jsonb_build_object('n', CASE
      WHEN (settings.value->>'at')::timestamptz > ${hourAgo} AND (settings.value->>'at')::timestamptz <= ${now}
      THEN (settings.value->>'n')::int + 1 ELSE 1 END), updated_by = EXCLUDED.updated_by, updated_at = now()`;
}
