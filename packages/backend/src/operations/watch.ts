// The api and worker watch each other's heartbeat because a stopped process cannot report its own death.
// Each watchdog keeps its state in settings and sends its own alerts.
import { nightQuiet } from "@aihot/contracts/time";
import { sql, type Tx } from "../db.ts";
import { wakeAgent, flushAgentEvents } from "../notify/agent.ts";
import { formatAlert, formatRecovery, sendAlert, type Finding } from "../notify/feishu.ts";
import type { Heartbeat } from "./heartbeat.ts";

// The process manager restarts a crashed process within seconds and a deploy restarts it on purpose;
// half an hour without a heartbeat means those did not help.
const STALE_MS = 30 * 60_000;
const WATCH_INTERVAL_MS = 5 * 60_000;
// ops.alerts has also run every 30 minutes in production. Allow two such intervals.
const ALERTS_STALE_MS = 60 * 60_000;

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

const ALERTS_STALLED: Finding = {
  key: "alerts",
  level: "now",
  title: "网站自动巡检没有按时完成",
  impact: "后台仍在运行，但新故障可能没能及时发现",
  action: "检查 ops.alerts 的调度和失败记录，确认巡检能完整跑完",
  detail: "核对 job_runs 中 ops.alerts 最近一次成功的结束时间，检查调度和卡住的步骤。",
};

type Observation = {
  state: "starting" | "up" | "down";
  since: string;
  lastCheckAt: string;
  recoveredAt?: string;
};

async function readBeat(tx: Tx, key: string, at: number, prior?: Observation) {
  const scan = key === ALERTS_STALLED.key;
  const [hb] = await tx<{ updated_at: Date; value: Heartbeat }[]>`
    SELECT updated_at, value FROM settings WHERE key = ${`heartbeat.${scan ? "worker" : key}`}`;
  if (!scan) {
    const missingSince = prior?.state === "up" ? prior.lastCheckAt : prior?.since;
    return { last: hb?.updated_at ?? new Date(missingSince ?? at), starting: !hb, limit: STALE_MS };
  }
  // A missing or stopped worker has its own alarm. A live worker can still miss every scan.
  if (!hb || hb.value.stopRequestedAt || hb.value.stoppedAt || at - hb.updated_at.getTime() >= WATCH_INTERVAL_MS) return;
  // recordRun only marks success after checkAlerts returns, including its final dispatch.
  const [run] = await tx<{ finished: Date | null }[]>`
    SELECT max(finished_at) AS finished FROM job_runs WHERE job = 'ops.alerts' AND status = 'ok'`;
  const finished = run!.finished;
  const started = Date.parse(hb.value.startedAt) || 0;
  if (finished && started <= finished.getTime()) return { last: finished, starting: false, limit: ALERTS_STALE_MS };

  // With no history, count from the first observation. A restart after an old scan gets
  // one grace period. Further restarts cannot renew it or resolve an open incident.
  const waiting = prior && prior.state !== "up" && (!finished || Date.parse(prior.since) >= finished.getTime());
  const last = new Date(waiting ? prior.since : finished ? started : at);
  return { last, starting: true, limit: ALERTS_STALE_MS };
}

// Keep observations independent of the last owner notification. A night-time recovery ends the
// incident immediately, even if both its recovery and the next alert must wait until morning.
async function checkHeartbeat(down: Finding, watcher: "api" | "worker", now: number): Promise<void> {
  const watchdogKey = `watchdog.${down.key}`;
  const observedKey = `watchdog.observed.${down.key}`;
  const result = await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${watchdogKey}))`;
    const records = await tx<{ key: string; value: Observation }[]>`
      SELECT key, value FROM settings WHERE key IN (${watchdogKey}, ${observedKey})`;
    const told = records.find(r => r.key === watchdogKey)?.value;
    const prior = records.find(r => r.key === observedKey)?.value ?? told;
    // A delayed check cannot undo a newer verdict. With no heartbeat at all, time from the
    // first observation, even across restarts of the other process.
    const at = Math.max(now, Date.parse(prior?.lastCheckAt ?? "") || 0);
    const stamp = new Date(at).toISOString();
    const beat = await readBeat(tx, down.key, at, prior);
    if (!beat) return;
    const stale = at - beat.last.getTime() > beat.limit;
    const state = stale ? "down" : beat.starting ? "starting" : "up";
    const continuing = state !== "starting" && prior?.state === state;
    const since = continuing ? prior.since : state === "up" ? stamp : beat.last.toISOString();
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
        const action = down === ALERTS_STALLED ? "已自动通知 AI 排查巡检任务" : "已自动通知 AI 排查重启；如果半小时还没收到“已恢复”再问 AI";
        const shown = woken ? { ...down, action } : down;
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
  if (down !== ALERTS_STALLED) await flushAgentEvents();
}

export function checkWorkerHeartbeat(now = Date.now()): Promise<void> {
  return checkHeartbeat(WORKER_DOWN, "api", now);
}

export function checkApiHeartbeat(now = Date.now()): Promise<void> {
  return checkHeartbeat(API_DOWN, "worker", now);
}

export function checkAlertHeartbeat(now = Date.now()): Promise<void> {
  return checkHeartbeat(ALERTS_STALLED, "api", now);
}

export function startWorkerWatchdog(): NodeJS.Timeout {
  const timer = setInterval(async () => {
    // Finish retrying pending notifications before a new scan alarm can enqueue one.
    await checkWorkerHeartbeat().catch(() => {});
    await checkAlertHeartbeat().catch(() => {});
  }, WATCH_INTERVAL_MS);
  timer.unref();
  return timer;
}

export function startApiWatchdog(): NodeJS.Timeout {
  const timer = setInterval(() => void checkApiHeartbeat().catch(() => {}), WATCH_INTERVAL_MS);
  timer.unref();
  return timer;
}
