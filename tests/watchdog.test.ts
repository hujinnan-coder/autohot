// The api and worker watchdogs: one alert when the heartbeat goes stale, none while it stays
// stale, one recovery when it comes back; a failed send is tried again at the next check.
import { stub, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { beijingAt } from "@aihot/contracts/time";
import { closeDb, sql } from "@aihot/backend/db";
import { markStop, noteStopRequested, noteUncleanExit, startHeartbeat } from "@aihot/backend/operations/heartbeat";
import { checkApiHeartbeat, checkWorkerHeartbeat } from "@aihot/backend/operations/watch";
import { sendAlert } from "@aihot/backend/notify/feishu";

const T = tag();
const DAYTIME = beijingAt("2026-10-20", "12:00").getTime();
const keys = ["heartbeat.worker", "heartbeat.api", "heartbeat.api:3001", "watchdog.worker", "watchdog.api", "watchdog.observed.worker", "watchdog.observed.api", "alerts.unclean-exit.worker"];
const envNames = ["FEISHU_APP_ID", "FEISHU_APP_SECRET", "FEISHU_ALERT_CHAT_ID", "FEISHU_ALERT_WEBHOOK_URL", "FEISHU_INTERNAL_CHAT_ID", "FEISHU_INTERNAL_ENABLED", "WEBHOOK_HUB_URL"];
const savedEnv = new Map(envNames.map((name) => [name, process.env[name]]));
const attempts: string[] = [];
const hooked: string[] = [];
// When Feishu got each webhook request: the custom bot's limits are counted there.
const hookedAt: number[] = [];
// Milliseconds the next webhook request takes to reach Feishu.
let hookDelay = 0;
const hookedBytes: number[] = [];
let failing = false;
const provider = await stub(async (_hit, req) => {
  if (req.url.endsWith("/auth/v3/tenant_access_token/internal")) return { code: 0, tenant_access_token: "fictional-token", expire: 7200 };
  const body = JSON.parse(req.body);
  if (req.url.endsWith(`/bot/v2/hook/test-${T}`)) {
    assert.equal(body.msg_type, "text");
    hooked.push(body.content.text as string);
    hookedAt.push(performance.now());
    hookedBytes.push(Buffer.byteLength(req.body));
    return failing ? { code: 19001, msg: "synthetic webhook failure" } : { StatusCode: 0, code: 0, msg: "success" };
  }
  assert.equal(body.receive_id, `oc_test_${T}`);
  attempts.push(JSON.parse(body.content).text as string);
  return failing ? { code: 99, msg: "synthetic send failure" } : { code: 0, data: { message_id: `message-${T}` } };
});
const realFetch = globalThis.fetch;
// Only the fictional Feishu transport goes to the local stub; any other destination is refused.
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  assert.equal(url.origin, "https://open.feishu.cn");
  if (url.pathname === `/open-apis/bot/v2/hook/test-${T}` && hookDelay) {
    const ms = hookDelay;
    hookDelay = 0;
    await new Promise((resolve) => setTimeout(resolve, ms));
  }
  return realFetch(`${provider.url}${url.pathname}${url.search}`, init);
}) as typeof fetch;

async function heartbeat(stale: boolean, role = "worker", now = DAYTIME, value: { v?: number; clean?: boolean; stopRequestedAt?: string } = {}) {
  const at = new Date(now - (stale ? 61 * 60_000 : 0));
  await sql`INSERT INTO settings(key,value,updated_by,updated_at) VALUES(${`heartbeat.${role}`},${sql.json(value)},'test',${at})
    ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value, updated_at=EXCLUDED.updated_at`;
}

async function watchdog(role: string) {
  const [row] = await sql<{ value: { state: "up" | "down"; since: string } }[]>`SELECT value FROM settings WHERE key = ${`watchdog.${role}`}`;
  return row?.value;
}

beforeEach(async () => {
  await sql`DELETE FROM settings WHERE key=ANY(${keys})`;
  attempts.length = 0;
  hooked.length = 0;
  hookedAt.length = 0;
  hookDelay = 0;
  hookedBytes.length = 0;
  failing = false;
  process.env.FEISHU_APP_ID = "test-app";
  process.env.FEISHU_APP_SECRET = "test-secret";
  process.env.FEISHU_ALERT_CHAT_ID = `oc_test_${T}`;
  delete process.env.FEISHU_ALERT_WEBHOOK_URL;
  delete process.env.FEISHU_INTERNAL_CHAT_ID;
  process.env.FEISHU_INTERNAL_ENABLED = "true";
  process.env.WEBHOOK_HUB_URL = "";
});
after(async () => {
  globalThis.fetch = realFetch;
  await provider.close();
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  await closeDb();
});

test("one alert when the worker stops, none while it stays stopped, one recovery when it is back", async () => {
  await heartbeat(false);
  await checkWorkerHeartbeat(DAYTIME);
  assert.equal(attempts.length, 0, "a first check that finds the worker running only records it");
  await heartbeat(true);
  await checkWorkerHeartbeat(DAYTIME);
  await checkWorkerHeartbeat(DAYTIME);
  assert.equal(attempts.length, 1);
  assert.match(attempts[0]!, /后台处理服务停了/);
  await heartbeat(false);
  await checkWorkerHeartbeat(DAYTIME);
  await checkWorkerHeartbeat(DAYTIME);
  assert.equal(attempts.length, 2);
  assert.match(attempts[1]!, /已恢复/);
});

test("the api watchdog alerts on the canonical heartbeat and reports recovery", async () => {
  await heartbeat(true, "api:3001");
  await checkApiHeartbeat(DAYTIME);
  assert.equal(attempts.length, 0);
  assert.equal(await watchdog("api"), undefined);

  await heartbeat(true, "api");
  await checkApiHeartbeat(DAYTIME);
  await checkApiHeartbeat(DAYTIME);
  assert.equal(attempts.length, 1);
  assert.match(attempts[0]!, /网站服务停了，读者打不开页面/);
  assert.equal((await watchdog("api"))?.state, "down");

  await heartbeat(false, "api", DAYTIME + 5 * 60_000);
  await checkApiHeartbeat(DAYTIME + 5 * 60_000);
  assert.equal(attempts.length, 2);
  assert.match(attempts[1]!, /已恢复：网站服务停了/);
  assert.equal((await watchdog("api"))?.state, "up");
});

// Dedicated database with heartbeat/watch keys reset per test, fake clock and local notifications.
test("a missing first heartbeat alerts once after grace and recovers on the first real beat", async () => {
  await checkWorkerHeartbeat(DAYTIME);
  await checkWorkerHeartbeat(DAYTIME + 30 * 60_000);
  assert.equal(attempts.length, 0);
  await checkWorkerHeartbeat(DAYTIME + 31 * 60_000);
  await checkWorkerHeartbeat(DAYTIME + 35 * 60_000);
  assert.equal(attempts.length, 1);
  assert.equal((await watchdog("worker"))?.since, new Date(DAYTIME).toISOString());
  await heartbeat(false, "worker", DAYTIME + 36 * 60_000);
  await checkWorkerHeartbeat(DAYTIME + 36 * 60_000);
  assert.match(attempts[1]!, /已恢复/);
});

test("a recovery and another outage at night give distinct incidents and ordered morning messages", async () => {
  const night = +beijingAt("2026-10-21", "01:00"), morning = +beijingAt("2026-10-21", "08:05");
  await heartbeat(true);
  await checkWorkerHeartbeat(DAYTIME);
  await heartbeat(false, "worker", night);
  await checkWorkerHeartbeat(night);
  assert.equal((await watchdog("observed.worker"))?.state, "up");
  await checkWorkerHeartbeat(night + 31 * 60_000);
  assert.equal((await watchdog("observed.worker"))?.state, "down");
  assert.equal(attempts.length, 1);
  await checkWorkerHeartbeat(morning);
  await checkWorkerHeartbeat(morning + 5 * 60_000);
  assert.equal(attempts.length, 3);
  assert.match(attempts[1]!, /已恢复/);
  assert.match(attempts[2]!, /后台处理服务停了/);
  assert.equal((await watchdog("worker"))?.since, new Date(night).toISOString());
});

test("quiet hours leave the last owner notification in place until a daytime check", async () => {
  const night = beijingAt("2026-10-20", "03:00").getTime();
  const morning = beijingAt("2026-10-20", "08:05").getTime();
  const nextNight = beijingAt("2026-10-21", "03:00").getTime();
  const nextMorning = beijingAt("2026-10-21", "08:05").getTime();
  const checks = [["worker", checkWorkerHeartbeat], ["api", checkApiHeartbeat]] as const;
  for (const [role, check] of checks) {
    await heartbeat(true, role, night);
    await check(night);
    assert.equal(await watchdog(role), undefined);
  }
  assert.equal(attempts.length, 0);

  for (const [role, check] of checks) {
    await check(morning);
    const down = await watchdog(role);
    assert.equal(down?.state, "down");
    await heartbeat(false, role, nextNight);
    const before: number = attempts.length;
    await check(nextNight);
    assert.deepEqual(await watchdog(role), down);
    assert.equal(attempts.length, before);
  }
  assert.equal(attempts.length, 2);

  for (const [role, check] of checks) {
    await heartbeat(false, role, nextMorning);
    await check(nextMorning);
    assert.equal((await watchdog(role))?.state, "up");
  }
  assert.equal(attempts.length, 4);
  assert.ok(attempts.slice(2).every((msg) => msg.includes("已恢复")));
});

test("a restart counts only unclean version two heartbeats and resets the count after an hour", async () => {
  const role = "worker";
  const key = `alerts.unclean-exit.${role}`;
  const record = async () => (await sql<{ value: { at: string; n: number } }[]>`SELECT value FROM settings WHERE key = ${key}`)[0]?.value;
  await heartbeat(false, role, DAYTIME, { v: 2, clean: true });
  await noteUncleanExit(role);
  assert.equal(await record(), undefined);
  await heartbeat(false, role);
  await noteUncleanExit(role);
  assert.equal(await record(), undefined);

  await heartbeat(false, role, DAYTIME, { v: 2 });
  await noteUncleanExit(role);
  assert.equal((await record())?.n, 1);
  await heartbeat(false, role, DAYTIME, { v: 2, clean: false });
  await noteUncleanExit(role);
  assert.equal((await record())?.n, 2);
  // A stop that was asked for (a deploy's signal) and cut off before the drain finished is a restart that
  // interrupted jobs, which ops.interrupted reports: it is not counted, whether it marked the stop or was
  // killed before it could.
  await heartbeat(false, role, DAYTIME, { v: 2, clean: false, stopRequestedAt: new Date(DAYTIME).toISOString() });
  await noteUncleanExit(role);
  assert.equal((await record())?.n, 2);
  await heartbeat(false, role, DAYTIME, { v: 2, stopRequestedAt: new Date(DAYTIME).toISOString() });
  await noteUncleanExit(role);
  assert.equal((await record())?.n, 2);
  // The mark is the stopped process's own: the next process's first beat writes the row afresh, so a crash of
  // its own is still counted.
  const timer = startHeartbeat(role);
  clearInterval(timer);
  await markStop(role, false);
  await noteUncleanExit(role);
  assert.equal((await record())?.n, 3);

  await heartbeat(false, role, DAYTIME, { v: 2, clean: false });
  await sql`UPDATE settings SET value = value || ${sql.json({ at: new Date(Date.now() - 61 * 60_000).toISOString() })} WHERE key = ${key}`;
  await noteUncleanExit(role);
  assert.equal((await record())?.n, 1);
});

test("a disabled channel cannot consume a transition, and a delayed round cannot fake a recovery", async () => {
  await heartbeat(true);
  process.env.FEISHU_INTERNAL_ENABLED = "false";
  await checkWorkerHeartbeat(DAYTIME);
  assert.equal(await watchdog("worker"), undefined, "disabled: nothing is stored, so a later check can still tell it");
  process.env.FEISHU_INTERNAL_ENABLED = "true";
  await checkWorkerHeartbeat(DAYTIME);
  assert.equal((await watchdog("worker"))?.state, "down");
  assert.equal(attempts.length, 1);
  // The heartbeat comes back for a while and the process dies again. A round that sampled its moment five
  // minutes after the down alert waits on the lock while an older round, sampled a minute before it, goes
  // first: the older one is judged at the newer moment, so the revived-looking heartbeat reads as stale.
  await heartbeat(true, "worker", DAYTIME + 30 * 60_000); // stamped 31 minutes before DAYTIME
  await checkWorkerHeartbeat(DAYTIME + 5 * 60_000);
  assert.equal(attempts.length, 1);
  assert.equal((await watchdog("worker"))?.state, "down");
  await checkWorkerHeartbeat(DAYTIME - 60_000);
  assert.equal(attempts.length, 1, "no false recovery from the delayed round");
  assert.equal((await watchdog("worker"))?.state, "down");
});

test("markStop and noteStopRequested only mark the heartbeat row of the process that wrote it", async () => {
  const timer = startHeartbeat("probe");
  clearInterval(timer);
  try {
    await markStop("probe", true);
    await noteStopRequested("probe");
    const [own] = await sql<{ value: { clean?: boolean; stopRequestedAt?: string } }[]>`SELECT value FROM settings WHERE key = 'heartbeat.probe'`;
    assert.equal(own?.value.clean, true, "its own row is marked");
    assert.ok(own?.value.stopRequestedAt, "the stop asked for is recorded");
    // A replacement process has beaten over it: the row no longer carries this process's startedAt.
    await sql`UPDATE settings SET value = jsonb_set(value || '{"clean":null,"stopRequestedAt":null}'::jsonb, '{startedAt}', '"2000-01-01T00:00:00.000Z"') WHERE key = 'heartbeat.probe'`;
    await markStop("probe", false);
    await noteStopRequested("probe");
    const [replaced] = await sql<{ value: { clean?: boolean | null; stopRequestedAt?: string | null } }[]>`SELECT value FROM settings WHERE key = 'heartbeat.probe'`;
    assert.equal(replaced?.value.clean, null, "another process's row is not marked");
    assert.equal(replaced?.value.stopRequestedAt, null, "nor recorded as asked to stop");
  } finally {
    await sql`DELETE FROM settings WHERE key = 'heartbeat.probe'`;
  }
});

test("a failed send is tried again at the next check", async () => {
  await heartbeat(true);
  failing = true;
  await assert.rejects(checkWorkerHeartbeat(DAYTIME), /synthetic send failure/);
  failing = false;
  await checkWorkerHeartbeat(DAYTIME);
  await checkWorkerHeartbeat(DAYTIME);
  assert.equal(attempts.length, 2, "the failed alert goes out at the next check, and only then");
  assert.ok(attempts.every((text) => text.includes("后台处理服务停了")));
});

test("with an alert webhook, alerts go to the group bot alone and need no message app", async () => {
  process.env.FEISHU_ALERT_WEBHOOK_URL = `https://open.feishu.cn/open-apis/bot/v2/hook/test-${T}`;
  delete process.env.FEISHU_APP_ID;
  delete process.env.FEISHU_APP_SECRET;
  await heartbeat(true);
  failing = true;
  await assert.rejects(checkWorkerHeartbeat(DAYTIME), /synthetic webhook failure/);
  failing = false;
  await checkWorkerHeartbeat(DAYTIME);
  assert.equal(attempts.length, 0, "nothing goes through the message app");
  assert.equal(hooked.length, 2, "a refused webhook send is tried again at the next check");
  assert.ok(hooked.every((text) => text.includes("后台处理服务停了")));
});

test("the alert webhook keeps within the custom bot's limits: 20 KB a request, 100 requests a minute", async () => {
  process.env.FEISHU_ALERT_WEBHOOK_URL = `https://open.feishu.cn/open-apis/bot/v2/hook/test-${T}`;
  const lines = Array.from({ length: 900 }, (_, i) => `第 ${i} 个信源：连续抓取失败，读者看不到它的新内容`);
  lines.push("长".repeat(9000));
  lines.push(...Array.from({ length: 400 }, () => String.raw`详情：{"error":"\"bad\" \\path\\"}`));
  await sendAlert("系统日报", lines);
  assert.ok(hooked.length >= 3);
  assert.ok(hookedBytes.every((n) => n <= 20 * 1024), `request sizes ${hookedBytes.join(", ")}`);
  assert.match(hooked.join(""), /^(【[^】]+】)?系统日报\n/);
  assert.ok(hooked.join("").endsWith(`系统日报\n${lines.join("\n")}`), "the pieces are the whole text, in order");
  for (let i = 1; i < hookedAt.length; i++) assert.ok(hookedAt[i]! - hookedAt[i - 1]! >= 600, `at most 100 a minute: gaps ${gaps()}`);
});

// A late timer, a busy process or a slow network: none of them may bring two requests closer at Feishu.
test("a request that reaches Feishu late still leaves 600 ms before the next one", async () => {
  process.env.FEISHU_ALERT_WEBHOOK_URL = `https://open.feishu.cn/open-apis/bot/v2/hook/test-${T}`;
  hookDelay = 300;
  await sendAlert("系统日报", Array.from({ length: 900 }, (_, i) => `第 ${i} 个信源：连续抓取失败，读者看不到它的新内容`));
  assert.ok(hookedAt.length >= 3);
  for (let i = 1; i < hookedAt.length; i++) assert.ok(hookedAt[i]! - hookedAt[i - 1]! >= 600, `gaps ${gaps()}`);
});

function gaps() {
  return hookedAt.slice(1).map((t, i) => Math.round(t - hookedAt[i]!)).join(", ");
}
