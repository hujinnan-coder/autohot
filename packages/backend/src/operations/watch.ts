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

type Observation = {
  state: "starting" | "up" | "down";
  since: string;
  lastCheckAt: string;
  recoveredAt?: string;
};

// Keep observations independent of the last owner notification. A night-time recovery ends the
// incident immediately, even if both its recovery and the next alert must wait until morning.
async function checkHeartbeat(down: Finding, watcher: "api" | "worker", now: number): Promise<void> {
  const watchdogKey = `watchdog.${down.key}`;
  const observedKey = `watchdog.observed.${down.key}`;
  const result = await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${watchdogKey}))`;
    const [hb] = await tx<{ updated_at: Date }[]>`SELECT updated_at FROM settings WHERE key = ${`heartbeat.${down.key}`}`;
    const records = await tx<{ key: string; value: Observation }[]>`
      SELECT key, value FROM settings WHERE key IN (${watchdogKey}, ${observedKey})`;
    const told = records.find(r => r.key === watchdogKey)?.value;
    const prior = records.find(r => r.key === observedKey)?.value ?? told;
    // A delayed check cannot undo a newer verdict. With no heartbeat at all, time from the
    // first observation, even across restarts of the other process.
    const at = Math.max(now, Date.parse(prior?.lastCheckAt ?? "") || 0);
    const stamp = new Date(at).toISOString();
    const last = hb?.updated_at ?? new Date(prior?.state === "up" ? prior.lastCheckAt : prior?.since ?? stamp);
    const stale = at - last.getTime() > STALE_MS;
    const state = stale ? "down" : hb ? "up" : "starting";
    const since = prior?.state === state ? prior.since : state === "up" ? stamp : last.toISOString();
    const recoveredAt = prior?.state === "down" && state === "up" ? stamp : prior?.recoveredAt;
    const observed: Observation = { state, since, lastCheckAt: stamp, ...(recoveredAt ? { recoveredAt } : {}) };
    const store = (key: string, value: Observation) => tx`
      INSERT INTO settings (key, value, updated_by) VALUES (${key}, ${tx.json(value)}, ${watcher})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`;
    await store(observedKey, observed);
    try {
      const woken = stale && await wakeAgent({ ...down, since: new Date(since) }, at);
      if (nightQuiet(at) || state === "starting") return;
      if (told?.state === "down") {
        if (stale && told.since === since) return;
        const recovered = recoveredAt ?? stamp;
        const msg = formatRecovery(down.title, new Date(told.since), Date.parse(recovered));
        if (await sendAlert(msg.title, msg.lines) !== "sent") return;
        await store(watchdogKey, { state: "up", since: recovered, lastCheckAt: stamp });
      }
      if (stale) {
        const shown = woken
          ? { ...down, action: "已自动通知 AI 排查重启；如果半小时还没收到“已恢复”再问 AI" }
          : down;
        const msg = formatAlert(shown, new Date(since), at);
        if (await sendAlert(msg.title, msg.lines) !== "sent") return;
      }
      if (stale || !told) await store(watchdogKey, observed);
    } catch (error) {
      // Commit the observation and any already accepted recovery before reporting a send failure.
      return { error };
    }
  });
  if (result) throw result.error;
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
