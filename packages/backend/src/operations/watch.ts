// The api and worker watch each other's heartbeat because a stopped process cannot report its own death.
// Each watchdog keeps its state in settings and sends its own alerts.
import { nightQuiet } from "@aihot/contracts/time";
import { sql } from "../db.ts";
import { wakeAgent, flushAgentEvents } from "../notify/agent.ts";
import { formatAlert, formatRecovery, sendAlert, type Finding } from "../notify/feishu.ts";

// The process manager restarts a crashed process within seconds and a deploy restarts it on purpose;
// half an hour without a heartbeat means those did not help.
const STALE_MS = 30 * 60_000;

const WORKER_DOWN: Finding = {
  key: "worker",
  level: "now",
  title: "后台处理服务停了，网站不会出现新内容",
  impact: "新内容的采集、处理、推送和日报全部暂停，网站停在旧内容上",
  heals: "系统自动重启没有成功",
  action: "把这条发给 AI 排查重启",
};

const API_DOWN: Finding = {
  key: "api",
  level: "now",
  title: "网站服务停了，读者打不开页面",
  impact: "所有页面和接口都会打不开或报错",
  heals: "系统自动重启没有成功",
  action: "把这条发给 AI 排查重启",
};

/**
 * Alerts once when a heartbeat is older than half an hour, and once when it recovers. The stored state
 * stays put on send errors so the next check can retry. The lock prevents duplicate sends during a deploy.
 */
async function checkHeartbeat(down: Finding, watcher: "api" | "worker", now: number): Promise<void> {
  const heartbeatKey = `heartbeat.${down.key}`;
  const watchdogKey = `watchdog.${down.key}`;
  const [hb] = await sql<{ updated_at: Date }[]>`SELECT updated_at FROM settings WHERE key = ${heartbeatKey}`;
  if (!hb) return;
  if (nightQuiet(now)) {
    // Wake the agent with the same occurrence ID without consuming the morning group alert.
    if (now - hb.updated_at.getTime() > STALE_MS) {
      await wakeAgent({ ...down, since: hb.updated_at }, now);
      await flushAgentEvents();
    }
    return;
  }
  const wentDown = await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${watchdogKey}))`;
    const [hb] = await tx<{ updated_at: Date }[]>`SELECT updated_at FROM settings WHERE key = ${heartbeatKey}`;
    if (!hb) return null;
    const [prior] = await tx<{ value: { state: "up" | "down"; since: string; lastCheckAt?: string } }[]>`SELECT value FROM settings WHERE key = ${watchdogKey}`;
    // A check that waited on the lock must not undo a newer round's verdict: a round whose moment passed
    // while it waited is judged at the newer of the two. The last check's own stamp only counts while it
    // is still recent enough to matter, so a night's gap (quiet checks write no state) does not skew this.
    const lastCheck = prior ? Date.parse(prior.value.lastCheckAt ?? "") : NaN;
    const at = Number.isFinite(lastCheck) && lastCheck > now - STALE_MS ? Math.max(now, lastCheck) : now;
    const stale = at - hb.updated_at.getTime() > STALE_MS;
    const state = stale ? "down" : "up";
    if (prior?.value.state === state) {
      // The verdict is unchanged, but this check must still be stamped: a delayed earlier round is judged
      // at the newer moment only if the newer round recorded itself.
      await tx`UPDATE settings SET value = value || ${tx.json({ lastCheckAt: new Date(at).toISOString() })} WHERE key = ${watchdogKey}`;
      return stale ? { since: new Date(prior.value.since) } : null;
    }
    // A first check that finds the process running only records it. A transition is stored only after its
    // message was accepted: a disabled channel must not consume the telling (the next check retries).
    if (stale) {
      const woken = await wakeAgent({ ...down, since: hb.updated_at }, now);
      const shown = woken
        ? { ...down, action: "已自动通知 AI 排查重启；如果半小时还没收到“已恢复”再问 AI" }
        : down;
      const msg = formatAlert(shown, hb.updated_at, at);
      if (await sendAlert(msg.title, msg.lines) !== "sent") return null;
    } else if (prior) {
      const msg = formatRecovery(down.title, new Date(prior.value.since), at);
      if (await sendAlert(msg.title, msg.lines) !== "sent") return null;
    }
    // "since" of a down state is the last heartbeat, so the recovery can say how long it lasted.
    const since = stale ? hb.updated_at : new Date(at);
    await tx`INSERT INTO settings (key, value, updated_by) VALUES (${watchdogKey}, ${tx.json({ state, since: since.toISOString(), lastCheckAt: new Date(at).toISOString() })}, ${watcher})
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`;
    return stale ? { since: hb.updated_at } : null;
  });
  // The hub deduplicates uncertain sends by their persisted occurrence ID.
  if (wentDown) await wakeAgent({ ...down, since: wentDown.since }, now);
  await flushAgentEvents();
}

export function checkWorkerHeartbeat(now = Date.now()): Promise<void> {
  return checkHeartbeat(WORKER_DOWN, "api", now);
}

export function checkApiHeartbeat(now = Date.now()): Promise<void> {
  return checkHeartbeat(API_DOWN, "worker", now);
}

export function startWorkerWatchdog(): NodeJS.Timeout {
  const timer = setInterval(() => void checkWorkerHeartbeat().catch(() => {}), 5 * 60_000);
  timer.unref();
  return timer;
}

export function startApiWatchdog(): NodeJS.Timeout {
  const timer = setInterval(() => void checkApiHeartbeat().catch(() => {}), 5 * 60_000);
  timer.unref();
  return timer;
}
