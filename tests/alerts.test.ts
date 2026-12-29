// Ops alerts reach the site's operators: a problem is announced once, repeated no more than its level
// allows (four-hourly for reader impact), closed with one recovery message.
import { stub, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test, type TestContext } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { audit } from "@aihot/backend/audit";
import { isProduction } from "@aihot/backend/config";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { getBoss, stopBoss } from "@aihot/backend/jobs/queue";
import { checkAlerts, collectFindings, diskCheck, diskFinding, diskUse, providerStops, sendDigest, type AlertState } from "@aihot/backend/operations/alerts";
import { edgeAge, edgeStaleCheck, staleEdge } from "@aihot/backend/operations/edge-cache";
import { CAPABILITIES, invalidateModelCache, modelFor, modelRoute, stepsOnService } from "@aihot/backend/editorial/models";
import { installModules, serverModules } from "@aihot/backend/modules";
import { MODELS } from "@aihot/backend/providers/llm";
import { assertAccepted, paidRequest, providerAccessRefused, providerSpendingRefused } from "@aihot/backend/providers/receipts";
import { READER_WORDING } from "@aihot/industry/wording";
import { resolveDelivery } from "@aihot/backend/notify/deliver";
import { runsOverview } from "@aihot/backend/admin/runs";
import { sourceDriftOf } from "@aihot/backend/sources/drift";
import { addDays, beijingAt, beijingDate } from "@aihot/contracts/time";

process.env.COLLECT_ENABLED = "false";
process.env.MODEL_CALLS_ENABLED = "false";

const T = tag();
const SOURCE = `test-alerts-${T}`;
const DAYTIME = beijingAt(beijingDate(Date.now()), "12:00").getTime();
const stuckIds: string[] = [];
const messages: string[] = [];
let feishu: Awaited<ReturnType<typeof stub>>;

async function alertEntry(key: string): Promise<AlertState[string] | undefined> {
  const [row] = await sql<{ entry: AlertState[string] | null }[]>`SELECT value->${key}::text AS entry FROM settings WHERE key = 'alerts.state'`;
  return row?.entry ?? undefined;
}

before(async () => {
  feishu = await stub((_hit, req) => {
    messages.push(JSON.parse(req.body).content.text);
    return { code: 0 };
  });
  Object.assign(process.env, { FEISHU_INTERNAL_ENABLED: "true", FEISHU_ALERT_WEBHOOK_URL: feishu.url, WEBHOOK_HUB_URL: "" });
  await getBoss(); // collectFindings reads the job tables
  await sql`INSERT INTO sources (id, name, kind, next_fetch_at) VALUES (${SOURCE}, 'Test alerts', 'rss', '2100-01-01')`;
  // Ten new articles that have waited three hours: new content is stuck, readers see nothing new.
  for (let i = 0; i < 10; i++) {
    const { articleId } = await upsertMaterial({ sourceId: SOURCE, url: `https://example.com/${T}-${i}`, title: `stuck ${i}`, bodyStatus: "none", via: "fetch" });
    stuckIds.push(articleId);
  }
  // One left over from yesterday: it outlives this episode, so it must not be what dates it.
  const { articleId: straggler } = await upsertMaterial({ sourceId: SOURCE, url: `https://example.com/${T}-old`, title: "stuck since yesterday", bodyStatus: "none", via: "fetch" });
  stuckIds.push(straggler);
  await sql`UPDATE articles SET discovered_at = ${new Date(DAYTIME - 3 * 3600_000)}, processing_state = 'new' WHERE id IN ${sql(stuckIds)}`;
  await sql`UPDATE articles SET discovered_at = ${new Date(DAYTIME - 40 * 3600_000)} WHERE id = ${straggler}`;
});
after(async () => {
  await feishu?.close();
  await stopBoss();
  await closeDb();
});

test("an outage is announced once, repeated every four hours, and closed with one recovery", async () => {
  process.env.COLLECT_ENABLED = "true";
  process.env.MODEL_CALLS_ENABLED = "true";
  try {
    const t0 = DAYTIME;
    const stuck = (sent: string[]) => sent.filter((k) => k.startsWith("content.process"));

    let r = await checkAlerts(t0);
    assert.deepEqual(stuck(r.sent), ["content.process"]);
    // The episode is dated from when it was first seen: the article left over from yesterday is a fact in
    // the detail, not the start of a backlog that built up in the last three hours.
    const [state] = await sql<{ value: Record<string, { since: string }> }[]>`SELECT value FROM settings WHERE key = 'alerts.state'`;
    assert.equal(Date.parse(state!.value["content.process"]!.since), t0, "the episode is not dated by the oldest waiting article");
    const finding = (await collectFindings(t0)).find((f) => f.key === "content.process")!;
    assert.equal(finding.adminPath, "/admin/runs");
    assert.match(finding.detail!, /最老的一篇 .* 收进/);
    r = await checkAlerts(t0 + 50 * 60_000);
    assert.deepEqual(stuck(r.sent), [], "no repeat within the four hours");
    r = await checkAlerts(t0 + 3 * 3600_000 + 50 * 60_000);
    assert.deepEqual(stuck(r.sent), [], "still inside the four-hour window");
    r = await checkAlerts(t0 + 4 * 3600_000 + 61 * 60_000);
    assert.deepEqual(stuck(r.sent), ["content.process"], "four-hourly reminder while it lasts");

    await sql`UPDATE articles SET processing_state = 'analyzed' WHERE id IN ${sql(stuckIds)}`;
    r = await checkAlerts(t0 + 4 * 3600_000 + 70 * 60_000);
    assert.deepEqual(stuck(r.sent), ["content.process:recovered"]);
    r = await checkAlerts(t0 + 4 * 3600_000 + 80 * 60_000);
    assert.deepEqual(stuck(r.sent), []);
  } finally {
    process.env.COLLECT_ENABLED = "false";
    process.env.MODEL_CALLS_ENABLED = "false";
  }
});

test("a due repeat waits for morning and an announced incident can recover overnight", async () => {
  const day = "2026-10-20";
  const nextDay = addDays(day, 1);
  const started = beijingAt(day, "19:00");
  const key = "content.process";
  const notices = () => messages.filter((m) => m.includes("新内容卡住了，进不了网站"));
  const before = notices().length;
  process.env.COLLECT_ENABLED = "true";
  process.env.MODEL_CALLS_ENABLED = "true";
  try {
    await sql`UPDATE articles SET processing_state = 'new', discovered_at = ${new Date(started.getTime() - 3 * 3600_000)} WHERE id IN ${sql(stuckIds)}`;
    assert.ok((await checkAlerts(started.getTime())).sent.includes(key));
    assert.equal(notices().length, before + 1);

    await checkAlerts(beijingAt(nextDay, "00:05").getTime());
    assert.equal(notices().length, before + 1);
    assert.equal((await alertEntry(key))?.sentAt, started.toISOString());
    assert.equal((await alertEntry(key))?.undeliveredAt, undefined);

    assert.ok((await checkAlerts(beijingAt(nextDay, "08:05").getTime())).sent.includes(key));
    assert.equal(notices().length, before + 2);
    assert.match(notices().at(-1)!, /仍未恢复/);

    const announced = await alertEntry(key);
    await sql`UPDATE articles SET processing_state = 'analyzed' WHERE id IN ${sql(stuckIds)}`;
    await checkAlerts(beijingAt(addDays(day, 2), "03:00").getTime());
    assert.equal(notices().length, before + 2);
    assert.deepEqual(await alertEntry(key), announced);
    assert.ok((await checkAlerts(beijingAt(addDays(day, 2), "08:05").getTime())).sent.includes(`${key}:recovered`));
    assert.match(notices().at(-1)!, /已恢复/);
  } finally {
    process.env.COLLECT_ENABLED = "false";
    process.env.MODEL_CALLS_ENABLED = "false";
    await sql`UPDATE articles SET processing_state = 'analyzed' WHERE id IN ${sql(stuckIds)}`;
    await sql`UPDATE settings SET value = value - ${key}::text WHERE key = 'alerts.state'`;
  }
});

test("an incident that opens and clears overnight stays off the group chat", async () => {
  const day = "2026-10-23";
  const key = "content.process";
  process.env.COLLECT_ENABLED = "true";
  process.env.MODEL_CALLS_ENABLED = "true";
  try {
    const before = messages.length;
    await sql`UPDATE articles SET processing_state = 'new', discovered_at = ${beijingAt(day, "00:00")} WHERE id IN ${sql(stuckIds)}`;
    assert.ok((await checkAlerts(beijingAt(day, "03:00").getTime())).open.includes(key));
    const entry = await alertEntry(key);
    assert.ok(entry);
    assert.equal(entry.sentAt, undefined);
    assert.equal(entry.undeliveredAt, undefined);
    assert.equal(messages.length, before);

    await sql`UPDATE articles SET processing_state = 'analyzed' WHERE id IN ${sql(stuckIds)}`;
    await checkAlerts(beijingAt(day, "03:10").getTime());
    assert.equal(await alertEntry(key), undefined);
    assert.equal(messages.length, before);
    const morning = await checkAlerts(beijingAt(day, "08:05").getTime());
    assert.ok(!morning.sent.some((k) => k.startsWith(key)));
    assert.ok(!messages.slice(before).some((m) => m.includes("新内容卡住了，进不了网站")));
  } finally {
    process.env.COLLECT_ENABLED = "false";
    process.env.MODEL_CALLS_ENABLED = "false";
    await sql`UPDATE articles SET processing_state = 'analyzed' WHERE id IN ${sql(stuckIds)}`;
    await sql`UPDATE settings SET value = value - ${key}::text WHERE key = 'alerts.state'`;
  }
});

test("an expired missing report is kept overnight and closed with a morning notice", async () => {
  const key = "report.daily:2026-10-01";
  const since = beijingAt("2026-10-01", "12:00").toISOString();
  const entry = { title: "2026-10-01 的日报还没生成", since, sentAt: since };
  await sql`INSERT INTO settings (key, value) VALUES ('alerts.state', ${sql.json({ [key]: entry })})
    ON CONFLICT (key) DO UPDATE SET value = settings.value || EXCLUDED.value`;
  try {
    const before = messages.length;
    const night = await checkAlerts(beijingAt("2026-10-08", "03:00").getTime());
    assert.ok(night.open.includes(key));
    assert.deepEqual(await alertEntry(key), entry);
    assert.equal(messages.length, before);

    const morning = await checkAlerts(beijingAt("2026-10-08", "08:05").getTime());
    assert.ok(morning.sent.includes(`${key}:expired`));
    assert.ok(messages.slice(before).some((m) => m.includes("2026-10-01 的日报没能补出，停止提醒")));
    assert.equal(await alertEntry(key), undefined);
  } finally {
    await sql`UPDATE settings SET value = value - ${key}::text WHERE key = 'alerts.state'`;
  }
});

// 10-26 16:00–19:00 the egress proxy dropped: a quarter of the sources fetched each hour failed while the others
// kept bringing articles, so the stall alert stayed quiet and nobody heard. A handful failing is theirs to follow up.
test("many sources failing within the hour is announced while the rest still collect", async () => {
  process.env.COLLECT_ENABLED = "true";
  const now = Date.now();
  const ids = Array.from({ length: 300 }, (_, i) => `${SOURCE}-fetch-${i}`);
  const run = (some: string[], status: "ok" | "failed", minutesAgo: number) => sql`
    INSERT INTO fetch_runs (source_id, started_at, finished_at, status, error)
    SELECT id, ${new Date(now - minutesAgo * 60_000)}, ${new Date(now - minutesAgo * 60_000)}, ${status},
      ${status === "failed" ? "Client network socket disconnected before secure TLS connection was established" : null}
    FROM unnest(${some}::text[]) id`;
  const fetching = async (at = now, open?: Parameters<typeof collectFindings>[1]) =>
    (await collectFindings(at, open)).find((f) => f.key === "content.fetch");
  try {
    await sql`INSERT INTO sources (id, name, kind, next_fetch_at) SELECT id, id, 'rss', '2100-01-01' FROM unnest(${ids}::text[]) id`;
    await run(ids, "ok", 90);
    await run(ids.slice(60), "ok", 20);
    await run(ids.slice(0, 49), "failed", 20);
    assert.equal(await fetching(), undefined, "49 failing sources are each one's own follow-up");
    await run(ids.slice(49, 60), "failed", 15);
    const finding = await fetching();
    assert.equal(finding?.level, "now");
    assert.equal(finding.adminPath, "/admin/sources?health=failing");
    assert.match(finding!.impact!, /300 个信源.*60 个/);
    assert.equal(finding!.since!.getTime(), now - 20 * 60_000, "dated by the first failure still standing");
    // A failing source is not fetched again for hours (its backoff), while the others keep being fetched: neither
    // time passing nor more successes elsewhere is recovery. Nor is pausing collection.
    const open = { "content.fetch": { title: finding!.title, since: finding!.since!.toISOString() } };
    const later = now + 2 * 3600_000;
    await run(ids.slice(60), "ok", -100);
    assert.equal((await fetching(later))?.key, "content.fetch", "still failing two hours on, with nothing refetched");
    process.env.COLLECT_ENABLED = "false";
    const resumed = now + 9 * 3600_000;
    assert.equal((await fetching(resumed, open))?.key, "content.fetch", "paused nine hours: nothing proven");
    process.env.COLLECT_ENABLED = "true";
    await run(ids.slice(60), "ok", -535);
    assert.equal((await fetching(resumed))?.key, "content.fetch", "resumed: the others fetched first prove nothing about these");
    await run(ids.slice(0, 60), "ok", -538);
    assert.equal(await fetching(resumed), undefined, "a source whose next fetch worked no longer counts");
  } finally {
    await sql`DELETE FROM sources WHERE id IN ${sql(ids)}`;
    process.env.COLLECT_ENABLED = "false";
  }
});

test("successful but empty channels compare the same active publishers and recover on actual new reports", async () => {
  let now = +beijingAt("2026-12-29", "12:00");
  const ago = (week: number, hours = 1) => new Date(now - (week * 168 + hours) * 3600_000);
  const groups = [
    ["weibo", "json_list", "external", "json_list"], ["wechat", "mp_account", "mp_account", "mp_account"],
    ["x", "x_search", "x_search", "x_search"], ["official", "web_list", "rss", "json_list"], ["media", "rss", "web_list", "json_list"],
  ] as const;
  const sources = groups.flatMap(([channel, ...kinds]) => kinds.map((kind, i) => ({
    id: `${kind === "external" ? "weibopage" : channel}-${T}-${i}`, kind, name: channel === "weibo" ? ["车讯甲", "车讯乙", "车讯丙"][i]! : channel,
    tier: channel === "official" && !i ? "T1" : "T2", tags: channel === "official" && i ? ["官方"] : [],
  })));
  const ids = sources.map(s => s.id);
  const extra = `weibo-${T}-3`;
  const key = "content.channel.weibo";
  const findings = async () => (await collectFindings(now)).filter(f => f.key.startsWith("content.channel."));
  const posts = (which: string[], week: number, n: number, backfill = false, hours = 1) => sql`
    INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at, backfill)
    SELECT id, source, id, 'https://example.org/' || id, id, ${ago(week, hours)}, ${ago(week, hours)}, ${backfill}
    FROM (SELECT source, source || '-' || ${tag()}::text || '-' || i AS id
          FROM unnest(${which}::text[]) source CROSS JOIN generate_series(1, ${n}::int) i) p`;
  const runs = (which: string[], week: number, status = "ok", n = 1) => sql`
    INSERT INTO fetch_runs (source_id, started_at, finished_at, status)
    SELECT source, ${ago(week)}, ${ago(week)}, ${status}
    FROM unnest(${which}::text[]) source CROSS JOIN generate_series(1, ${n}::int)`;
  try {
    process.env.COLLECT_ENABLED = "true";
    await sql`INSERT INTO sources ${sql(sources, "id", "name", "kind", "tags", "tier")}`;
    for (const week of [1, 2, 3]) await posts(ids, week, week === 2 ? 20 : 2);
    await posts(ids, 0, 20, true);
    await posts(ids, 0, 10, false, -1);
    await posts(ids, 0, 20, false, 25);
    for (const week of [1, 2, 3]) await runs(ids, week);
    assert.deepEqual(await findings(), [], "no successful checks yet");
    await runs(ids, 0);
    assert.deepEqual(await findings(), [], "one busy week does not turn a quiet channel into a busy one");
    for (const week of [1, 3]) await posts(ids, week, 2);
    const all = await findings();
    assert.deepEqual(all.map(f => f.key).sort(), groups.map(([c]) => "content.channel." + c).sort());
    assert.ok(all.every(f => f.impact?.includes("0 篇新稿") && f.impact.includes("中位数是 12 篇")));
    await sql`DELETE FROM fetch_runs WHERE source_id = ${ids[0]!} AND started_at = ${ago(3)}`;
    assert.ok(!(await findings()).some(f => f.key === key), "a publisher missing a comparable week cannot establish the baseline");
    await runs([ids[0]!], 3);
    // The daily channels can legitimately deliver at the other end of the day.
    await posts(ids, 0, 2, false, 18);
    assert.deepEqual((await findings()).map(f => f.key).sort(), ["content.channel.media", "content.channel.official", "content.channel.x"]);
    await sql`DELETE FROM articles WHERE source_id IN ${sql(ids)} AND discovered_at = ${ago(0, 18)}`;
    await runs(ids.slice(3, 6), 0, "failed");
    for (const week of [1, 2, 3]) await runs(ids.slice(6, 9), week, "ok", 3);
    await sql`UPDATE sources SET enabled = false WHERE id = ${ids[9]!}`;
    await sql`UPDATE sources SET participation_mode = 'isolated' WHERE id = ${ids[12]!}`;
    assert.deepEqual((await findings()).map(f => f.key), [key], "failed, slowed, disabled and non-editorial sources are excluded");
    // Rank by the absolute drop, then stable source id. The fourth decline stays out of the message.
    await sql`INSERT INTO sources (id, name, kind) VALUES (${extra}, '车讯丁', 'json_list')`;
    for (const week of [1, 2, 3]) {
      await runs([extra], week);
      await posts([extra], week, 3);
      await posts([ids[1]!], week, 56);
    }
    await runs([extra], 0);
    await posts([ids[1]!], 0, 1);
    const detail = (await findings()).find(f => f.key === key)!.detail!;
    assert.match(detail, /车讯乙 1\/60 篇、车讯甲 0\/4 篇、车讯丙 0\/4 篇/);
    assert.doesNotMatch(detail, /车讯丁/);
    // Now only one source declined, the others stayed flat or grew.
    await posts([ids[0]!, ids[2]!, extra], 0, 4);
    const single = (await findings()).find(f => f.key === key)!.detail!;
    assert.match(single, /车讯乙 1\/60 篇/);
    assert.doesNotMatch(single, /车讯[甲丙丁]/);
    assert.ok((await checkAlerts(now)).sent.includes(key));
    assert.ok(messages.some(m => m.includes("微博抓取成功") && m.includes("车讯乙 1/60 篇")), "the direct operator alert carries the sample too");
    process.env.COLLECT_ENABLED = "false";
    assert.ok((await checkAlerts(now)).open.includes(key), "a paused collector is not a recovery");
    process.env.COLLECT_ENABLED = "true";
    await runs(ids.slice(0, 3), 0, "failed");
    assert.ok((await checkAlerts(now)).open.includes(key), "an outage does not prove recovery either");
    await runs(ids.slice(0, 3), 0);
    await posts(ids.slice(0, 3), 0, 1);
    assert.ok((await checkAlerts(now)).sent.includes(key + ":recovered"));
    assert.ok(!(await checkAlerts(now)).open.includes(key));

    // 国内休刊不能触发下降提醒或宣布恢复，X 仍有海外发布者。节后两周历史足够时继续检查。
    const holidayIds = ids.slice(0, 9);
    now = +beijingAt("2026-05-01", "12:00");
    for (const week of [0, 1, 2, 3]) {
      await runs(holidayIds, week);
      if (week > 0) await posts(holidayIds, week, 4);
    }
    const pending = new Set<string>();
    const holiday = await collectFindings(now, { [key]: { title: "微博", since: ago(0).toISOString() } }, pending);
    assert.deepEqual(holiday.filter(f => f.key.startsWith("content.channel.")).map(f => f.key), ["content.channel.x"]);
    assert.ok(pending.has(key));
    now = +beijingAt("2026-05-08", "12:00");
    await runs(holidayIds, 0);
    assert.ok((await findings()).some(f => f.key === key && f.impact?.includes("中位数是 12 篇")));
  } finally {
    process.env.COLLECT_ENABLED = "false";
    const allIds = [...ids, extra];
    await sql`DELETE FROM articles WHERE source_id IN ${sql(allIds)}`;
    await sql`DELETE FROM sources WHERE id IN ${sql(allIds)}`;
  }
});

// A restart, a paused valve, or old failures leaving the initial detection window cannot
// close an open incident. A partial repair must keep the remaining work visible.
test("content incidents survive restarts, pauses, aging failures and partial recovery", async () => {
  process.env.COLLECT_ENABLED = "true";
  process.env.MODEL_CALLS_ENABLED = "true";
  const now = DAYTIME;
  const sent = (result: Awaited<ReturnType<typeof checkAlerts>>) => result.sent.filter(k => k.startsWith("content.process"));
  try {
    await sql`UPDATE articles SET processing_state='new',discovered_at=${new Date(now - 3 * 3600_000)} WHERE id IN ${sql(stuckIds)}`;
    assert.deepEqual(sent(await checkAlerts(now)), ["content.process"]);
    await sql`INSERT INTO settings(key,value) VALUES('heartbeat.worker',${sql.json({ startedAt: new Date(now + 60_000).toISOString() })})`;
    assert.deepEqual(sent(await checkAlerts(now + 2 * 60_000)), [], "a restart does not resolve the backlog");
    assert.ok((await collectFindings(now + 2 * 60_000)).some(f => f.key === "content.process"));
    process.env.MODEL_CALLS_ENABLED = "false";
    assert.deepEqual(sent(await checkAlerts(now + 3 * 60_000)), [], "pausing processing is not recovery");
    process.env.MODEL_CALLS_ENABLED = "true";
    await sql`UPDATE articles SET discovered_at=${new Date(now - 3600_000)} WHERE id IN ${sql(stuckIds)}`;
    assert.deepEqual(sent(await checkAlerts(now + 4 * 60_000)), [], "requeued failed work is not complete before the two-hour waiting threshold");
    await sql`UPDATE articles SET processing_state='failed',discovered_at=${new Date(now - 2 * 3600_000)} WHERE id IN ${sql(stuckIds)}`;
    assert.deepEqual(sent(await checkAlerts(now + 4 * 3600_000 + 60_000)), ["content.process"], "unresolved failures do not age out");
    await sql`UPDATE articles SET processing_state='analyzed' WHERE id IN ${sql(stuckIds.slice(1))}`;
    assert.deepEqual(sent(await checkAlerts(now + 4 * 3600_000 + 3 * 60_000)), [], "one unfinished article still blocks recovery");
    await sql`UPDATE articles SET processing_state='analyzed' WHERE id=${stuckIds[0]!}`;
    assert.deepEqual(sent(await checkAlerts(now + 4 * 3600_000 + 4 * 60_000)), ["content.process:recovered"]);
  } finally {
    await sql`DELETE FROM settings WHERE key='heartbeat.worker'`;
    await sql`UPDATE articles SET processing_state='analyzed' WHERE id IN ${sql(stuckIds)}`;
    process.env.COLLECT_ENABLED = "false";
    process.env.MODEL_CALLS_ENABLED = "false";
  }
});

// Alerts about a paid service name the steps currently routed to it: the admin choice, else a valid
// environment choice, else the site default. Failed calls a step made before it moved do not list it;
// module steps count alike, and a step with nothing to do (an empty word list) is left out.
test("refusal and spent-budget alerts name the steps currently routed to the provider", async () => {
  const label = CAPABILITIES.score.label.split("（")[0]!;
  const fallback = CAPABILITIES.score.default;
  const other = Object.keys(MODELS).find((key) => MODELS[key]!.service !== MODELS[fallback]!.service)!;
  const services = [MODELS[fallback]!.service, MODELS[other]!.service];
  const installed = serverModules();
  const envs = Object.fromEntries(["SCORE_MODEL", "ALERT_TEST_MODEL"].map((key) => [key, process.env[key]]));
  const budgets = await sql`SELECT * FROM budgets WHERE service IN ${sql(services)}`;
  // Both services refused three scoring calls in the last hour and spent their daily budget.
  for (const service of services) {
    const [receipt] = await sql<{ id: number }[]>`INSERT INTO receipts(logical_key,service,purpose,status)
      VALUES (${`alert-routing-${service}`},${service},'score_article','failed') RETURNING id`;
    for (let attempt = 1; attempt <= 3; attempt++) {
      await sql`INSERT INTO receipt_attempts(receipt_id,service,attempt,status,error,origin)
        VALUES(${receipt!.id},${service},${attempt},'failed','HTTP 402 insufficient balance','live')`;
    }
    await sql`INSERT INTO budgets(service,per_minute,per_hour,per_day) VALUES(${service},0,0,3) ON CONFLICT(service) DO UPDATE SET per_day=3`;
  }
  try {
    for (const [route, env, admin, current] of [
      ["the site default", undefined, undefined, services[0]],
      ["an environment choice", other, undefined, services[1]],
      ["the admin choice over the environment", other, fallback, services[0]],
      ["a valid environment choice over an unknown admin choice", other, "unknown-model", services[1]],
      ["the default over an unknown environment choice", "unknown-model", undefined, services[0]],
    ] as const) {
      if (env === undefined) delete process.env.SCORE_MODEL; else process.env.SCORE_MODEL = env;
      await sql`DELETE FROM settings WHERE key = 'models.score'`;
      if (admin) await sql`INSERT INTO settings(key,value) VALUES ('models.score', ${sql.json({ model: admin })})`;
      invalidateModelCache();
      const findings = await collectFindings();
      for (const service of services) for (const key of [`provider.refused.${service}`, `budget.day.${service}`]) {
        const finding = findings.find((f) => f.key === key)!;
        assert.equal(finding.impact!.includes(label), service === current, `${route}: ${key}`);
        if (key.startsWith("budget.day.")) assert.equal(finding.level, "today");
      }
    }
    installModules([...installed, { name: "alert-test", models: { alertTest: { label: "模块测试步骤（说明）", env: "ALERT_TEST_MODEL", purposes: [] } } }]);
    process.env.ALERT_TEST_MODEL = other;
    assert.ok((await providerStops(services[1]!)).includes("模块测试步骤"));
    const wording = CAPABILITIES.wording.label.split("（")[0]!;
    assert.equal((await providerStops(MODELS[await modelFor("wording")]!.service)).includes(wording), READER_WORDING.length > 0);
  } finally {
    installModules(installed);
    for (const [key, value] of Object.entries(envs)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await sql`DELETE FROM settings WHERE key = 'models.score'`;
    await sql`DELETE FROM receipts WHERE logical_key LIKE 'alert-routing-%'`;
    await sql`DELETE FROM budgets WHERE service IN ${sql(services)}`;
    if (budgets.length) await sql`INSERT INTO budgets ${sql(budgets)}`;
    invalidateModelCache();
  }
});

test("Jina costs above the Beijing month's threshold are announced to the owner", async () => {
  const env = process.env.ALERT_JINA_COST_CNY;
  const now = Date.parse("2027-01-01T00:30:00+08:00");
  const prefix = `jina-month-${T}-`;
  const monthly = async () => (await collectFindings(now)).find(f => f.key === "budget.month.jina");
  delete process.env.ALERT_JINA_COST_CNY;
  try {
    assert.equal(await monthly(), undefined, "no Jina receipts");
    await sql`INSERT INTO receipts (logical_key, service, purpose, status, cost, created_at) VALUES
      (${prefix + "previous"}, 'jina', 'jina_read', 'completed', 20, '2026-12-31T23:59:59+08:00'),
      (${prefix + "other"}, 'deepseek', 'score_article', 'completed', 20, '2027-01-01T00:00:00+08:00'),
      (${prefix + "free"}, 'jina', 'jina_read', 'completed', NULL, '2027-01-01T00:00:00+08:00'),
      (${prefix + "first"}, 'jina', 'jina_read', 'completed', 7.50, '2027-01-01T00:00:00+08:00')`;
    assert.equal(await monthly(), undefined, "only 7.50 yuan counts toward January");
    await sql`INSERT INTO receipts (logical_key, service, purpose, status, cost, created_at)
      VALUES (${prefix + "second"}, 'jina', 'jina_read', 'completed', 0.50, '2027-01-01T00:15:00+08:00')`;
    assert.equal(await monthly(), undefined, "exactly at the threshold");
    await sql`UPDATE receipts SET cost = 0.75 WHERE logical_key = ${prefix + "second"}`;
    const finding = await monthly();
    assert.equal(finding?.level, "today");
    assert.equal(finding.adminPath, "/admin/costs");
    assert.equal(finding.owner, "only");
    assert.match(finding.impact!, /8\.25 元.*8 元/);
    process.env.ALERT_JINA_COST_CNY = "9";
    assert.equal(await monthly(), undefined, "the override takes precedence over the default");
    // Tagged receipts in this test's DB. A December receipt bought again in January belongs
    // to January once, even if the same key was replayed later without paying.
    await sql`INSERT INTO receipt_attempts(receipt_id, service, attempt, origin, status, cost, started_at)
      SELECT id, 'jina', 2, 'live', 'received', 1, '2027-01-01T00:01:00+08:00'
      FROM receipts WHERE logical_key = ${prefix + "previous"}`;
    await sql`INSERT INTO receipt_attempts(receipt_id, service, attempt, origin, status, cost, started_at)
      SELECT id, 'jina', 3, 'replay', 'received', 1, '2027-01-01T00:02:00+08:00'
      FROM receipts WHERE logical_key = ${prefix + "previous"}`;
    assert.match((await monthly())!.impact!, /9\.25 元.*9 元/);
  } finally {
    if (env === undefined) delete process.env.ALERT_JINA_COST_CNY; else process.env.ALERT_JINA_COST_CNY = env;
    await sql`DELETE FROM receipts WHERE logical_key LIKE ${prefix + "%"}`;
  }
});

test("local-only backups are a digest finding only after a backup exists", async () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("DB_BACKUP_STORE_")));
  for (const key of Object.keys(env)) delete process.env[key];
  const now = Date.now();
  const backup = async () => (await collectFindings(now)).filter((f) => f.key.startsWith("backup."));
  try {
    await sql`DELETE FROM settings WHERE key = 'backup.last'`;
    assert.deepEqual(await backup(), []);
    await sql`INSERT INTO settings (key, value) VALUES ('backup.last', ${sql.json({
      at: new Date(now).toISOString(), uploaded: false, objects: [{ key: "local-only:fixture.dump" }],
    })})`;
    const [finding, ...rest] = await backup();
    assert.deepEqual(rest, []);
    assert.equal(finding?.key, "backup.local-only");
    assert.equal(finding.level, "later");
    assert.match(finding.detail ?? "", /最近一次.*本机只保留最近 2 份/);
  } finally {
    Object.assign(process.env, env);
    await sql`DELETE FROM settings WHERE key = 'backup.last'`;
  }
});

// Backup failures may overwrite the latest-attempt summary. Alert age must use the last successful
// run; repeated failures must not reset it. With no success ever, age starts at the first attempt.
test("backup failures still escalate after fifty hours without a success", async () => {
  Object.assign(process.env, {
    DB_BACKUP_STORE_SECRET_ID: "test-backup-key", DB_BACKUP_STORE_SECRET_KEY: "test-backup-secret",
    DB_BACKUP_STORE_BUCKET: "test-bucket", DB_BACKUP_STORE_REGION: "test-region",
  });
  const now = Date.now();
  const old = new Date(now - 51 * 3600_000);
  try {
    await sql`INSERT INTO settings (key, value) VALUES ('backup.last', ${sql.json({ at: new Date(now).toISOString(), uploaded: false, filesError: "tar failed" })})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    await sql`INSERT INTO job_runs (job, started_at, finished_at, status) VALUES ('ops.backup', ${old}, ${old}, 'ok')`;
    await sql`INSERT INTO job_runs (job, started_at, finished_at, status) VALUES ('ops.backup', ${new Date(now)}, ${new Date(now)}, 'failed')`;
    const backup = async () => (await collectFindings(now)).filter((f) => f.key.startsWith("backup."));
    assert.equal((await backup())[0]?.level, "today", "the fresh failed attempt must not hide a stale successful backup");
    await sql`DELETE FROM job_runs WHERE job = 'ops.backup'`;
    await sql`INSERT INTO job_runs (job, started_at, finished_at, status) VALUES ('ops.backup', ${old}, ${old}, 'failed')`;
    await sql`DELETE FROM settings WHERE key = 'backup.last'`;
    assert.equal((await backup())[0]?.level, "today", "never-successful backups must also escalate");
    await sql`UPDATE job_runs SET started_at = ${new Date(now)}, finished_at = ${new Date(now)} WHERE job = 'ops.backup'`;
    assert.equal((await backup())[0]?.level, "later", "a first failed attempt does not claim two days of failure");
  } finally {
    for (const key of Object.keys(process.env)) if (key.startsWith("DB_BACKUP_STORE_")) delete process.env[key];
  }
});

// Baidu push failures: an hour of "please retry later" is not news; a day of them, or a revoked token that
// never heals, is a follow-up until one run succeeds again.
test("a Baidu push failing for a day is a follow-up; one success clears it", async () => {
  const now = Date.now();
  const hours = (h: number) => new Date(now - h * 3600_000);
  const finding = async () => (await collectFindings(now)).find((f) => f.key === "seo.baidu-push");
  try {
    await sql`INSERT INTO job_runs (job, started_at, finished_at, status) VALUES ('seo.baidu-push', ${hours(30)}, ${hours(30)}, 'ok')`;
    await sql`INSERT INTO job_runs (job, started_at, finished_at, status, error)
      VALUES ('seo.baidu-push', ${hours(20)}, ${hours(20)}, 'failed', 'Error: Baidu push failed: 401 token is not valid')`;
    assert.equal(await finding(), undefined, "failing for less than a day can be Baidu having a bad hour");
    await sql`UPDATE job_runs SET started_at = ${hours(26)}, finished_at = ${hours(26)} WHERE job = 'seo.baidu-push' AND status = 'failed'`;
    await sql`INSERT INTO job_runs (job, started_at, finished_at, status, error)
      VALUES ('seo.baidu-push', ${hours(1)}, ${hours(1)}, 'failed', 'Error: Baidu push failed: 401 token is not valid')`;
    const open = await finding();
    assert.equal(open?.level, "later");
    assert.match(open?.detail ?? "", /401 token is not valid/);
    await sql`INSERT INTO job_runs (job, started_at, finished_at, status) VALUES ('seo.baidu-push', ${hours(0.5)}, ${hours(0.5)}, 'ok')`;
    assert.equal(await finding(), undefined);
  } finally {
    await sql`DELETE FROM job_runs WHERE job = 'seo.baidu-push'`;
  }
});

// Failure cases: scoring succeeded but identity work failed outside processing_state; a short normal
// wait creates noise; withdrawn/rejected/completed items stay counted; unknown paid work is called
// harmless or automatically recoverable after its one automatic release has already been used;
// a successful repair leaves an alert open; the runs page cannot identify the affected news;
// a new material revision inherits the original candidate's old timestamp and immediately alerts.
test("selected identity delays show reader impact, recovery state and the affected articles", async () => {
  const now = Date.now();
  const checkAt = beijingAt(addDays(beijingDate(now), 1), "12:00").getTime();
  const source = "grouping-alert-source";
  const make = async (id: string, age: number, state: "pending" | "failed" | "complete", candidate = true, visibility = "public") => {
    const at = new Date(now - age * 60_000);
    await sql`INSERT INTO articles(id,source_id,identity_key,url,title,published_at,discovered_at,timeline_at,grouping_status,grouping_error)
      VALUES(${id},${source},${id},${`https://example.com/${id}`},${id},${at},${at},${at},${state},${state === "failed" ? "identity provider timed out" : null})`;
    await sql`INSERT INTO publications(article_id,source_id,title,summary,eligible,selected,selection_candidate,visibility,
      selected_ready_at,discovered_at,timeline_at,sort_at,url,category,channel)
      VALUES(${id},${source},${`新闻 ${id}`},'摘要',true,false,${candidate},${visibility},${at},${at},${at},${at},${`https://example.com/${id}`},'industry','news')`;
  };
  process.env.COLLECT_ENABLED = "true";
  process.env.MODEL_CALLS_ENABLED = "true";
  try {
    await sql`INSERT INTO sources(id,name,kind,tier,participation_mode) VALUES(${source},'Grouping alerts','rss','T1','editorial')`;
    await make("group-alert-brief", 2, "pending");
    await make("group-alert-revision", 48 * 60, "pending");
    await sql`INSERT INTO article_revisions(article_id,revision,title,created_at)
      VALUES('group-alert-revision',1,'current material revision',${new Date(now)})`;
    await make("group-alert-done", 30, "complete");
    await make("group-alert-rejected", 30, "failed", false);
    await make("group-alert-withdrawn", 30, "failed", true, "withdrawn");
    const finding = async () => (await collectFindings(now)).find((f) => f.key === "content.grouping");
    assert.equal(await finding(), undefined, "normal waits and content no longer eligible do not alert");

    await make("group-alert-failed", 20, "failed");
    let warning = await finding();
    assert.equal(warning?.level, "now");
    assert.match(warning!.impact!, /1 条.*精选/);
    assert.match(warning!.heals!, /人工|处理后/);
    assert.match(warning!.detail!, /group-alert-failed/);
    const runs = await runsOverview();
    assert.equal(runs.grouping.waiting, 3, "the runs page includes normal waits but no false candidates");
    assert.equal(runs.grouping.needsAttention, 1);
    assert.ok(runs.grouping.items.some((item) => item.articleId === "group-alert-failed" && item.recovery === "manual"));

    const [receipt] = await sql<{ id: number }[]>`INSERT INTO receipts(logical_key,service,purpose,subject,status)
      VALUES('group-alert-receipt','deepseek','event_identity','article:group-alert-failed','unknown') RETURNING id`;
    await sql`UPDATE articles SET grouping_receipt_id=${receipt!.id} WHERE id='group-alert-failed'`;
    warning = await finding();
    assert.match(warning!.heals!, /自动/);
    assert.match(warning!.heals!, /30 分钟/);
    await sql`INSERT INTO receipt_attempts(receipt_id,service,attempt,status,error)
      VALUES(${receipt!.id},'deepseek',1,'failed','自动放行：结果未知超过 30 分钟，未核对是否计费')`;
    warning = await finding();
    assert.match(warning!.heals!, /人工|处理后/);
    assert.match(warning!.detail!, new RegExp(`#${receipt!.id}`));

    await checkAlerts(checkAt);
    await sql`UPDATE articles SET grouping_status='complete' WHERE id IN ('group-alert-brief','group-alert-revision')`;
    await sql`UPDATE publications SET selected_ready_at=${new Date(now)} WHERE article_id='group-alert-failed'`;
    assert.ok((await finding())?.key, "restarting identity work must not hide an open incident for another ten minutes");
    assert.ok(!(await checkAlerts(checkAt + 60_000)).sent.includes("content.grouping:recovered"));
    await sql`UPDATE articles SET grouping_status='complete',grouped_at=now(),grouping_receipt_id=NULL WHERE id='group-alert-failed'`;
    assert.equal(await finding(), undefined, "successful identity repair clears the reader-impact finding");
    assert.ok((await checkAlerts(checkAt + 2 * 60_000)).sent.includes("content.grouping:recovered"));
    assert.equal((await runsOverview()).grouping.needsAttention, 0);
  } finally {
    process.env.COLLECT_ENABLED = "false";
    process.env.MODEL_CALLS_ENABLED = "false";
    await sql`DELETE FROM publications WHERE source_id=${source}`;
    await sql`DELETE FROM articles WHERE source_id=${source}`;
    await sql`DELETE FROM sources WHERE id=${source}`;
    await sql`DELETE FROM receipt_attempts WHERE receipt_id IN (SELECT id FROM receipts WHERE logical_key='group-alert-receipt')`;
    await sql`DELETE FROM receipts WHERE logical_key='group-alert-receipt'`;
    await sql`UPDATE settings SET value=value-'content.grouping' WHERE key='alerts.state'`;
  }
});

test("the ops digest does not describe unknown paid work as harmless or already retried", async () => {
  const before = messages.length;
  await sql`INSERT INTO receipts(logical_key,service,purpose,status) VALUES('digest-unknown-impact','deepseek','event_identity','unknown')`;
  await sendDigest();
  const message = messages.slice(before).join("\n");
  assert.match(message, /结果.*未知|结果.*确认/);
  assert.doesNotMatch(message, /以下事项不影响读者|自动重试过一次/);
});

// The request and alert layers must agree: TPM quota errors are temporary, spending
// refusals need attention, and an unrelated input error mentioning "balance" is not an outage.
test("provider alerts use the same 429 spending classification as paid requests", async () => {
  const cases: [string, number, unknown, boolean][] = [
    ["zhipu", 429, { error: { code: "1113", message: "account unavailable" } }, true],
    ["dashscope", 429, { error: { code: "insufficient_quota", message: "You exceeded your current quota, please check your plan and billing details." } }, false],
    ["dashscope", 429, { code: "BudgetLimitExceeded", message: "budget reached" }, true],
    ["llm", 429, { error: { message: "x".repeat(900), code: "credit_balance_exhausted" } }, true],
    ["mimo", 400, { error: { message: "invalid balance parameter" } }, false],
  ];
  for (const [service, status, body, expected] of cases) {
    const purpose = `alert-429-${tag()}`;
    try {
      await assert.rejects(paidRequest({ service, purpose, identity: purpose }, async () => {
        assertAccepted(service, status, JSON.stringify(body));
        return { response: null };
      }));
      const finding = (await collectFindings()).find(f => f.key === `provider.refused.${service}`);
      assert.equal(!!finding, expected, `${service}: ${JSON.stringify(body)}`);
      if (finding) assert.equal(finding.owner, true, "only the owner can pay or fix the account");
    } finally {
      await sql`DELETE FROM receipts WHERE purpose=${purpose}`;
    }
  }
});

// Window expiry, resending and an explicit drop are not successful delivery.
test("failed deliveries remain open after a day and through resend until confirmed", async () => {
  const now = DAYTIME;
  await sql`INSERT INTO notify_targets(key,purpose,kind) VALUES('lifecycle','content','log')`;
  const [d] = await sql<{ id: number }[]>`INSERT INTO deliveries(target_key,subject_kind,subject_id,dedupe_key,status,updated_at)
    VALUES('lifecycle','test','1','1','failed',${new Date(now - 23 * 3600_000)}) RETURNING id`;
  assert.ok((await checkAlerts(now)).open.includes("deliveries.failed"));
  assert.ok((await checkAlerts(now+25*3600_000)).open.includes("deliveries.failed"), "age does not resend the card");
  await sql`UPDATE deliveries SET status='sending',attempts=1,updated_at=now() WHERE id=${d!.id}`;
  assert.ok((await checkAlerts(now+25*3600_000+60_000)).open.includes("deliveries.failed"), "starting the resend is not arrival");
  await sql`UPDATE deliveries SET status='unknown' WHERE id=${d!.id}`;
  await resolveDelivery(d!.id, {outcome:"sent",note:"confirmed in group"}, "test");
  assert.ok((await checkAlerts(now+25*3600_000+120_000)).sent.includes("deliveries.failed:recovered"));
});

test("a refused provider stays open without a newer successful call", async () => {
  const now=DAYTIME;
  const [r]=await sql<{id:number}[]>`INSERT INTO receipts(logical_key,service,purpose,status) VALUES('lifecycle-refusal','deepseek','summarize_article','failed') RETURNING id`;
  try {
    for(let n=1;n<=3;n++) await sql`INSERT INTO receipt_attempts(receipt_id,attempt,service,status,error,started_at) VALUES(${r!.id},${n},'deepseek','failed','deepseek HTTP 402 insufficient balance',${new Date(now-60_000)})`;
    assert.ok((await checkAlerts(now)).open.includes("provider.refused.deepseek"));
    await sql`UPDATE receipt_attempts SET started_at=${new Date(now-2*3600_000)} WHERE receipt_id=${r!.id}`;
    assert.ok((await checkAlerts(now+2*3600_000)).open.includes("provider.refused.deepseek"), "silence cannot establish restored access");
    await sql`INSERT INTO receipt_attempts(receipt_id,attempt,service,status,started_at) VALUES(${r!.id},4,'deepseek','received',${new Date(now+2*3600_000)})`;
    assert.ok((await checkAlerts(now+2*3600_000+60_000)).sent.includes("provider.refused.deepseek:recovered"));
  } finally { await sql`DELETE FROM receipts WHERE id = ${r!.id}`; }
});

// Dajiala answers 200 and reports in a code of its own: its balance running out (20001) is cleared only by a
// top-up. Until 2026-12-11 the alert read the HTTP status alone, and an afternoon of it raised nothing.
test("a Dajiala balance refusal alerts like an HTTP 402; its other codes do not", async () => {
  const keys = ["lifecycle-dajiala-gone", "lifecycle-dajiala-balance"];
  const clean = () => sql`DELETE FROM receipts WHERE logical_key = ANY(${keys}::text[])`;
  try {
    // What a run that broke off half way left, in the copy of the database this file has to itself.
    await clean();
    await sql`DELETE FROM receipt_attempts WHERE service = 'dajiala' AND status = 'failed'`;
    const [gone] = await sql<{ id: number }[]>`INSERT INTO receipts(logical_key,service,purpose,status) VALUES(${keys[0]!},'dajiala','mp_history','failed') RETURNING id`;
    const [balance] = await sql<{ id: number }[]>`INSERT INTO receipts(logical_key,service,purpose,status) VALUES(${keys[1]!},'dajiala','mp_history','failed') RETURNING id`;
    const refused = async () => (await collectFindings()).some(f => f.key === "provider.refused.dajiala");
    assert.equal(providerAccessRefused("deepseek", "dajiala post_history code 20001: 金额不足，请充值"), false, "the code is Dajiala's alone");
    // Reporting the service is one thing, holding calls back another: the stop reads the status line of an
    // HTTP answer alone, not a status that Dajiala's text quotes.
    assert.equal(providerSpendingRefused("dajiala", "dajiala post_history code 20001: 上游 HTTP 402: denied"), false, "Dajiala's balance code stops nothing");
    assert.equal(providerSpendingRefused("dajiala", "dajiala post_history code 20001: 上游 HTTP 429: rate limited"), false);
    assert.equal(providerSpendingRefused("deepseek", "deepseek HTTP 402 insufficient balance"), true);
    await sql`INSERT INTO receipt_attempts(receipt_id,attempt,service,status,error) VALUES(${gone!.id},1,'dajiala','failed','dajiala post_history code 104: 原始id不存在')`;
    assert.equal(await refused(), false, "one account gone is not the service refusing us");
    await sql`INSERT INTO receipt_attempts(receipt_id,attempt,service,status,error) VALUES(${balance!.id},1,'dajiala','failed','dajiala post_history code 20001: 金额不足，请充值')`;
    const finding = (await collectFindings()).find(f => f.key === "provider.refused.dajiala");
    assert.ok(finding, "the balance running out is reported");
    assert.equal(finding!.owner, true, "only the owner can top up");
    assert.match(finding!.detail ?? "", /金额不足/);
    await sql`INSERT INTO receipt_attempts(receipt_id,attempt,service,status) VALUES(${balance!.id},2,'dajiala','received')`;
    assert.equal(await refused(), false, "a call that went through after the top-up clears it");
  } finally { await clean(); }
});

// Seed only adds: a source retired or switched off in the manifest keeps collecting until its row is changed by
// hand. The day's comparison is kept with the runs, so this no longer waits for an operator's machine to be awake.
test("sources the database and the manifest disagree about are reported until a later comparison comes back clean", async () => {
  const mine = tag();
  const now = DAYTIME;
  const record = (detail: Record<string, unknown>, ago: string) => sql`
    INSERT INTO job_runs (job, status, started_at, finished_at, detail)
    VALUES ('ops.source-drift', 'ok', ${new Date(now)}::timestamptz - ${ago}::interval, ${new Date(now)}::timestamptz - ${ago}::interval, ${sql.json({ tag: mine, manifest: 3, database: 3, ...detail } as never)})`;
  const drift = (findings: Awaited<ReturnType<typeof collectFindings>>) => findings.find(f => f.key === "sources.drift");
  const problems = [{ kind: "dbOnManifestOff", id: `web-${mine}`, name: "清单已停用的信源" }];
  // The clock moves a day ahead below, and a round rewrites the alert settings: they go back as they were found.
  const settings = await sql<{ key: string; value: unknown }[]>`SELECT key, value FROM settings WHERE key IN ('alerts.state', 'alerts.returns')`;
  // What a run that broke off left would be read as the latest comparison.
  await sql`DELETE FROM job_runs WHERE job = 'ops.source-drift'`;
  try {
    // The comparison itself: both ways; a module's readers (kind external) live in the database alone unless
    // the manifest lists them; of two entries with one id the first is read, as seed does.
    assert.deepEqual(sourceDriftOf(
      [
        { id: "rss-a", name: "甲", kind: "rss", enabled: true },
        { id: "web-retired", name: "乙", kind: "web_list", enabled: true },
        { id: "rss-off", name: "丙", kind: "rss", enabled: false },
        { id: "weibopage-1", name: "丁", kind: "external", enabled: true },
        { id: "ext-gone", name: "庚", kind: "external", enabled: true },
        { id: "rss-gone", name: "己", kind: "rss", enabled: true },
      ],
      [
        { id: "rss-a", name: "甲", enabled: true },
        { id: "rss-off", name: "丙", enabled: true },
        { id: "rss-new", name: "戊", enabled: true },
        { id: "rss-gone", name: "己", enabled: false },
        { id: "ext-gone", name: "庚", enabled: false },
        { id: "rss-off", name: "丙的重复条目", enabled: false },
      ]),
      { manifest: 5, database: 6, problems: [
        { kind: "dbOnManifestMissing", id: "web-retired", name: "乙" },
        { kind: "dbOnManifestOff", id: "ext-gone", name: "庚" },
        { kind: "dbOnManifestOff", id: "rss-gone", name: "己" },
        { kind: "manifestOnDbMissing", id: "rss-new", name: "戊" },
        { kind: "manifestOnDbOff", id: "rss-off", name: "丙" },
      ] });
    assert.equal(drift(await collectFindings()), undefined, "no comparison yet is nothing to report");
    await record({ problems: [] }, "2 hours");
    assert.equal(drift(await collectFindings()), undefined, "agreement is nothing to report");
    await record({ problems: [{ kind: "configMismatch", name: "普通采集配置" }] }, "110 minutes");
    assert.ok((await checkAlerts(now)).sent.includes("sources.drift"));
    await record({ problems: [{ kind: "configMismatch", name: "标签样本", autoSelection: "unexpectedlyAllowed" }] }, "100 minutes");
    assert.ok((await checkAlerts(now + 60_000)).sent.includes("sources.drift"), "new unintended eligibility escalates inside the daily window");
    assert.ok(!(await checkAlerts(now + 120_000)).sent.includes("sources.drift"), "the same risk keeps the daily cooldown");
    await record({ problems: [
      ...Array.from({ length: 15 }, (_, i) => ({ kind: "configMismatch", name: `采集项${i}` })),
      { kind: "configMismatch", name: "分级样本", fields: ["tier"] },
      { kind: "configMismatch", name: "标签样本", autoSelection: "unexpectedlyAllowed" },
      { kind: "configMismatch", name: "授权样本", fields: ["site_fulltext"] },
      ...problems,
    ] }, "90 minutes");
    const found = drift(await collectFindings());
    assert.ok(found, "a retired source still enabled in the database is reported");
    assert.equal(found.level, "today");
    assert.equal(found.owner, true, "which side is the latest decision is the owner's to say");
    assert.match(found.action ?? "", /自动精选限制未生效：标签样本/);
    assert.match(found.action ?? "", /信源分级与清单不同：分级样本/);
    assert.match(found.action ?? "", /全文权限与清单不同：授权样本/);
    assert.match(found.action ?? "", /清单已停用、数据库还开着：清单已停用的信源/, "the message names the source");
    assert.ok((await checkAlerts(now + 180_000)).sent.includes("sources.drift"), "new full-text drift is not suppressed by the earlier selection notice");
    assert.ok(!(await checkAlerts(now + 240_000)).sent.includes("sources.drift"));
    assert.ok(messages.some(m => /清单已停用、数据库还开着：清单已停用的信源/.test(m)), "the owner is told which source");
    // A day went by without a comparison: that is not the drift gone, and the owner hears that none ran.
    const nextDay = await checkAlerts(now + 27 * 3600_000);
    assert.ok(!nextDay.sent.includes("sources.drift:recovered"), "a missed day does not read as a recovery");
    assert.match(drift(await collectFindings(now + 27 * 3600_000))!.action ?? "", /之后没有跑成/);
    // Nor is a later record that says nothing (another version's, a damaged one).
    await record({}, "1 hour");
    await record({ problems: "damaged" }, "30 minutes");
    assert.ok(drift(await collectFindings()), "a record without a result is not a clean comparison");
    await record({ problems: [null, ...problems] }, "20 minutes");
    assert.match(drift(await collectFindings())!.action ?? "", /清单已停用的信源/, "an entry that says nothing is skipped, and the round goes on");
    await record({ problems: [] }, "0 minutes");
    assert.ok((await checkAlerts(now + 27 * 3600_000 + 60_000)).sent.includes("sources.drift:recovered"), "a clean comparison closes it");
  } finally {
    await sql`DELETE FROM job_runs WHERE job = 'ops.source-drift'`;
    await sql`DELETE FROM settings WHERE key IN ('alerts.state', 'alerts.returns')`;
    for (const row of settings) await sql`INSERT INTO settings (key, value, updated_by) VALUES (${row.key}, ${sql.json(row.value as never)}, 'alerts')`;
  }
});

const MISSING_PRICES = "cost.prices.missing";
const PRICE_TEST_SERVICE = "test-cost-prices";

async function priceAttempt(t: TestContext, cost: number | null) {
  const [r] = await sql<{ id: number }[]>`INSERT INTO receipts (logical_key, service, purpose, status)
    VALUES (${`cost-prices-${tag()}`}, ${PRICE_TEST_SERVICE}, 'test', 'completed') RETURNING id`;
  t.after(async () => {
    await sql`DELETE FROM receipts WHERE id = ${r!.id}`;
    await sql`UPDATE settings SET value = value - ${MISSING_PRICES}::text WHERE key = 'alerts.state'`;
  });
  await sql`INSERT INTO receipt_attempts (receipt_id, attempt, service, origin, status, cost, currency, cost_basis)
    VALUES (${r!.id}, 1, ${PRICE_TEST_SERVICE}, 'live', ${cost === null ? "pending" : "received"},
      ${cost}, ${cost === null ? null : "CNY"}, ${cost === null ? null : "actual"})`;
}

test("an uncosted live attempt reaches the 09:00 digest when no prices have been entered", async (t) => {
  await priceAttempt(t, null);
  const result = await checkAlerts();
  // A "later" follow-up never goes out as an immediate alert, whatever earlier tests left in the tables.
  assert.ok(!result.open.includes(MISSING_PRICES));
  assert.ok(!result.sent.includes(MISSING_PRICES));

  const before = messages.length;
  await sendDigest();
  const digest = messages.slice(before).join("\n");
  assert.match(digest, /过去 24 小时 \d+ 次付费调用没有费用记录/);
  assert.match(digest, /录入峰值单价/);
});

test("entering a price clears the missing-price follow-up the same day", async (t) => {
  await priceAttempt(t, null);
  await sendDigest();
  await sql`INSERT INTO service_prices (service, model, currency, input_per_mtok) VALUES (${PRICE_TEST_SERVICE}, '', 'CNY', 0.1)`;
  t.after(async () => { await sql`DELETE FROM service_prices WHERE service = ${PRICE_TEST_SERVICE}`; });

  const before = messages.length;
  await sendDigest();
  assert.ok(!messages.slice(before).join("\n").includes("成本页没有单价"));
});

test("recorded attempt costs do not raise the missing-price follow-up", async (t) => {
  await priceAttempt(t, 0.1);
  // The count is global over the last day: drop what other cases left uncosted so absence is decisive.
  await sql`DELETE FROM receipt_attempts WHERE cost IS NULL`;
  const result = await checkAlerts();
  assert.ok(!result.open.includes(MISSING_PRICES));
  assert.ok(!result.sent.includes(MISSING_PRICES));
  const before = messages.length;
  await sendDigest();
  assert.ok(!messages.slice(before).join("\n").includes("成本页没有单价"));
});

async function costAlertsAt(day: string, time = "08:10") {
  return (await checkAlerts(beijingAt(day, time).getTime())).sent.filter((key) => key.startsWith("cost."));
}

test("low account balance alerts once per Beijing day and reports recovery", async () => {
  const account = "DEEPSEEK_API_KEY";
  const key = `cost.balance.${account}`;
  const day = "2026-11-12";
  const snapshot = (balance: number, time: string, date = day) => sql`
    INSERT INTO provider_balances (service, account, currency, balance, is_available, raw, fetched_at)
    VALUES ('deepseek', ${account}, 'CNY', ${balance}, true, ${sql.json({ test: T })}, ${beijingAt(date, time)})`;
  try {
    await sql`INSERT INTO settings (key, value) VALUES ('cost.budget', ${sql.json({ alertBalance: 10 })})`;
    await snapshot(5, "00:05");
    await snapshot(20, "00:00");
    const before = messages.length;
    assert.deepEqual(await costAlertsAt(day, "03:00"), []);
    assert.equal(await alertEntry(key), undefined);
    assert.equal(messages.length, before);
    assert.deepEqual(await costAlertsAt(day), [key]);
    assert.deepEqual(await costAlertsAt(day, "08:20"), []);

    await snapshot(10, "08:25");
    assert.deepEqual(await costAlertsAt(day, "08:30"), [`${key}:recovered`]);
    await snapshot(9, "08:35");
    assert.deepEqual(await costAlertsAt(day, "08:40"), [], "a same-day relapse still respects the daily limit");
    assert.deepEqual(await costAlertsAt(addDays(day, 1)), [key]);

    const recoveryDay = addDays(day, 2);
    const announced = await alertEntry(key);
    const beforeRecovery = messages.length;
    await snapshot(10, "02:55", recoveryDay);
    assert.deepEqual(await costAlertsAt(recoveryDay, "03:00"), []);
    assert.deepEqual(await alertEntry(key), announced);
    assert.equal(messages.length, beforeRecovery);
    assert.deepEqual(await costAlertsAt(recoveryDay), [`${key}:recovered`]);
  } finally {
    await sql`DELETE FROM provider_balances WHERE raw->>'test' = ${T}`;
    await sql`DELETE FROM settings WHERE key = 'cost.budget'`;
    await sql`UPDATE settings SET value = value - ${key}::text WHERE key = 'alerts.state'`;
  }
});

test("yesterday's spend is compared with the previous seven active Beijing days", async () => {
  const day = "2024-03-12";
  const yesterday = addDays(day, -1);
  const key = `cost.spike.${yesterday}`;
  const [r] = await sql<{ id: number }[]>`INSERT INTO receipts (logical_key, service, purpose, status)
    VALUES ('cost-spike', 'test-cost', 'test', 'completed') RETURNING id`;
  const attempt = (n: number, date: string, amount: number, service = "test-cost") => sql`
    INSERT INTO receipt_attempts (receipt_id, attempt, service, status, started_at, cost, currency, cost_basis)
    VALUES (${r!.id}, ${n}, ${service}, 'received', ${beijingAt(date, "23:59")}, ${amount}, 'CNY', 'actual')`;
  try {
    // Gaps push some baseline days outside the initial window, and the eighth active day is excluded.
    for (let n = 1; n <= 7; n++) await attempt(n, addDays(yesterday, -n * 2), 4);
    await attempt(8, addDays(yesterday, -16), 100);
    await attempt(9, yesterday, 10);
    assert.deepEqual(await costAlertsAt(day), [], "spend must exceed ¥10");
    await attempt(10, yesterday, 2, "test-cost-other");
    assert.deepEqual(await costAlertsAt(day, "08:20"), [key]);
    assert.deepEqual(await costAlertsAt(day, "08:30"), []);
    assert.deepEqual(await costAlertsAt(addDays(day, 1)), [], "the dated notice expires without a recovery card");
  } finally {
    await sql`DELETE FROM receipts WHERE id = ${r!.id}`;
    await sql`UPDATE settings SET value = value - ${key}::text WHERE key = 'alerts.state'`;
  }
});

test("the monthly forecast compares each currency with its budget and sends once per Beijing day", async () => {
  const day = "2024-05-10";
  const key = "cost.overbudget.2024-05";
  const [r] = await sql<{ id: number }[]>`INSERT INTO receipts (logical_key, service, purpose, status)
    VALUES ('cost-forecast', 'test-cost', 'test', 'completed') RETURNING id`;
  try {
    await sql`INSERT INTO settings (key, value) VALUES ('cost.budget', ${sql.json({ monthlyCNY: 100, monthlyUSD: 5 })})`;
    await sql`INSERT INTO receipt_attempts (receipt_id, attempt, service, status, started_at, cost, currency, cost_basis)
      VALUES (${r!.id}, 1, 'test-cost', 'received', ${beijingAt(day, "00:05")}, 20, 'CNY', 'actual'),
             (${r!.id}, 2, 'test-cost', 'received', ${beijingAt(day, "00:05")}, 3, 'USD', 'actual')`;
    assert.deepEqual(await costAlertsAt(day), [key]);
    const [state] = await sql<{ title: string }[]>`SELECT value->${key}::text->>'title' AS title FROM settings WHERE key = 'alerts.state'`;
    assert.equal(state?.title, "本月预计 $9.30 超 5 美元预算");
    assert.deepEqual(await costAlertsAt(day, "23:50"), []);
    assert.deepEqual(await costAlertsAt(addDays(day, 1)), [key]);
  } finally {
    await sql`DELETE FROM receipts WHERE id = ${r!.id}`;
    await sql`DELETE FROM settings WHERE key = 'cost.budget'`;
    await sql`UPDATE settings SET value = value - ${key}::text WHERE key = 'alerts.state'`;
  }
});

test("refusals by the cost hard cap are told once a Beijing day, and again only for refusals since the last telling", async () => {
  const day = "2024-05-10";
  const key = "cost.hardcap.2024-05";
  const refusal = { month: "2024-05", refusals: 4, firstAt: beijingAt(addDays(day, -1), "08:00").toISOString(), lastAt: beijingAt(day, "00:05").toISOString(), reasons: { month: 3, unpriced: 1 }, services: { jina: 3, deepseek: 1 } };
  const set = (value: object) => sql`INSERT INTO settings (key, value) VALUES ('cost.hardCap.refused', ${sql.json(value as never)})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  const title = async () => (await sql<{ title: string }[]>`SELECT value->${key}::text->>'title' AS title FROM settings WHERE key = 'alerts.state'`)[0]?.title;
  try {
    await sql`INSERT INTO settings (key, value) VALUES ('cost.hardCap', ${sql.json({ monthlyCNY: 3000, usdCny: null })})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    await set(refusal);
    assert.deepEqual(await costAlertsAt(day), [key]);
    assert.equal(await title(), "本月付费额度到了硬上限，付费调用被拒发");
    assert.deepEqual(await costAlertsAt(day, "23:50"), []);
    // The next day, with no refusal since: not told again. The prices may have been entered, or the cap raised.
    assert.deepEqual(await costAlertsAt(addDays(day, 1)), []);
    // A refusal since the last telling is.
    await set({ ...refusal, refusals: 5, reasons: { month: 4, unpriced: 1 }, lastAt: beijingAt(addDays(day, 1), "08:00").toISOString() });
    assert.deepEqual(await costAlertsAt(addDays(day, 2)), [key]);
    // Only what the cap could not price: said in its own words.
    await set({ ...refusal, refusals: 7, reasons: { unpriced: 6, rate: 1 }, lastAt: beijingAt(addDays(day, 2), "08:00").toISOString() });
    assert.deepEqual(await costAlertsAt(addDays(day, 3)), [key]);
    assert.equal(await title(), "硬上限开着，但有调用算不出费用上界、发不出去");
  } finally {
    await sql`DELETE FROM settings WHERE key IN ('cost.hardCap', 'cost.hardCap.refused')`;
    await sql`UPDATE settings SET value = value - ${key}::text WHERE key = 'alerts.state'`;
  }
});

test("a deliberately dropped delivery closes without claiming successful delivery", async () => {
  const now = DAYTIME;
  const [d] = await sql<{ id: number }[]>`INSERT INTO deliveries(target_key,subject_kind,subject_id,dedupe_key,status)
    VALUES('lifecycle','test','drop','drop','failed') RETURNING id`;
  await checkAlerts(now);
  await resolveDelivery(d!.id, { outcome: "drop", note: "owner accepted the missing old card" }, "test");
  const result = await checkAlerts(now + 60_000);
  assert.ok(result.sent.includes("deliveries.failed:closed"));
  assert.ok(!result.sent.includes("deliveries.failed:recovered"));
});

// Success on a different model proves neither the old allowance nor the old work recovered.
// Switching away changes the current impact, while the unresolved old limit remains explicit.
test("provider recovery follows the refused model and current routing", async () => {
  const now = DAYTIME;
  const before = process.env.PREFILTER_MODEL;
  const beforeFeedback = process.env.FEEDBACK_MODEL;
  process.env.PREFILTER_MODEL = "qwen3.7-flash";
  // The other step on this model stays away, so the prefilter's switch below leaves it unused.
  process.env.FEEDBACK_MODEL = "qwen3.8-flash";
  const [r] = await sql<{ id: number }[]>`INSERT INTO receipts(logical_key,service,model,purpose,status)
    VALUES('refusal-model-scope','dashscope','qwen3.7-flash','prefilter_article','failed') RETURNING id`;
  try {
    for (let attempt = 1; attempt <= 3; attempt++) await sql`INSERT INTO receipt_attempts(receipt_id,attempt,service,model,status,error,started_at)
      VALUES(${r!.id},${attempt},'dashscope','qwen3.7-flash','failed','dashscope HTTP 429: {"code":"BudgetLimitExceeded"}',${new Date(now-60_000)})`;
    await checkAlerts(now);
    await sql`UPDATE receipt_attempts SET started_at=${new Date(now-2*3600_000)} WHERE receipt_id=${r!.id}`;
    await sql`INSERT INTO receipt_attempts(receipt_id,attempt,service,model,status)
      VALUES(${r!.id},4,'dashscope','qwen3.8-flash','received')`;
    assert.ok((await checkAlerts(now+2*3600_000)).open.includes('provider.refused.dashscope:qwen3.7-flash'), 'another model cannot prove recovery');
    let finding=(await collectFindings(now+2*3600_000)).find(f=>f.key==='provider.refused.dashscope:qwen3.7-flash')!;
    assert.match(finding.impact!, /精选预筛/);
    assert.doesNotMatch(finding.impact!, /结构抽取/);
    process.env.PREFILTER_MODEL = "qwen3.8-flash";
    invalidateModelCache();
    finding=(await collectFindings(now+2*3600_000)).find(f=>f.key==='provider.refused.dashscope:qwen3.7-flash')!;
    assert.equal(finding.level,'later');
    assert.match(finding.impact!, /当前.*未使用.*旧限制.*未验证/);
    assert.ok(!(await checkAlerts(now+2*3600_000+60_000)).sent.includes('provider.refused.dashscope:qwen3.7-flash:recovered'));
    await sql`INSERT INTO receipt_attempts(receipt_id,attempt,service,model,status,started_at)
      VALUES(${r!.id},5,'dashscope','qwen3.7-flash','received',${new Date(now+2*3600_000)})`;
    assert.ok((await checkAlerts(now+2*3600_000+120_000)).sent.includes('provider.refused.dashscope:qwen3.7-flash:recovered'));
  } finally {
    if (before===undefined) delete process.env.PREFILTER_MODEL; else process.env.PREFILTER_MODEL=before;
    if (beforeFeedback===undefined) delete process.env.FEEDBACK_MODEL; else process.env.FEEDBACK_MODEL=beforeFeedback;
    invalidateModelCache();
    await sql`DELETE FROM receipts WHERE id=${r!.id}`;
  }
});

// The evaluated fallback is an active route even when no primary uses that supplier.
test("provider impact includes the same evaluated fallback as modelRoute", async () => {
  const envs = Object.fromEntries(Object.values(CAPABILITIES).map(c => [c.env, process.env[c.env]]));
  MODELS["test-primary"] = { ...MODELS["deepseek-flash"]!, key: "test-primary" };
  MODELS["test-backup"] = { ...MODELS["glm-5.3-flash"]!, key: "test-backup", fallbackFor: { summarize: "test-primary" } };
  try {
    for (const c of Object.values(CAPABILITIES)) process.env[c.env] = "test-primary";
    invalidateModelCache();
    const route = await modelRoute("summarize");
    assert.equal(route.fallbackModel, "test-backup");
    const steps = await stepsOnService("zhipu", new Set(["glm-5.3-flash"]));
    assert.ok(steps.includes("标题摘要"), "the fallback can fail and stop articles even without a primary on this supplier");
    assert.ok(!steps.includes("精选评分"), "an unevaluated fallback is not invented for other steps");
  } finally {
    for (const [key, value] of Object.entries(envs)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    delete MODELS["test-primary"];
    delete MODELS["test-backup"];
    invalidateModelCache();
  }
});

test("a refusal first seen after switching models survives the first-hour window", async () => {
  const before = process.env.PREFILTER_MODEL;
  const beforeFeedback = process.env.FEEDBACK_MODEL;
  const now = Date.now();
  process.env.PREFILTER_MODEL = "qwen3.8-flash";
  process.env.FEEDBACK_MODEL = "qwen3.8-flash";
  invalidateModelCache();
  const key = "provider.refused.dashscope:qwen3.7-flash";
  const [r] = await sql<{ id: number }[]>`INSERT INTO receipts(logical_key,service,model,purpose,status)
    VALUES('refusal-already-switched','dashscope','qwen3.7-flash','prefilter_article','failed') RETURNING id`;
  try {
    await sql`INSERT INTO receipt_attempts(receipt_id,attempt,service,model,status,error,started_at)
      VALUES(${r!.id},1,'dashscope','qwen3.7-flash','failed','dashscope HTTP 429: {"code":"BudgetLimitExceeded"}',${new Date(now-60_000)})`;
    await checkAlerts(now);
    const finding = (await collectFindings(now+2*3600_000)).find(f => f.key===key);
    assert.equal(finding?.level, "later", "a switched-away limit is still unverified after the detection window");
    await sql`INSERT INTO receipt_attempts(receipt_id,attempt,service,model,status,started_at)
      VALUES(${r!.id},2,'dashscope','qwen3.7-flash','received',${new Date(now+2*3600_000)})`;
    const recovered = await checkAlerts(now+2*3600_000+60_000);
    assert.ok(!recovered.open.includes(key));
    assert.ok(!recovered.sent.includes(`${key}:recovered`), "an incident never announced separately has no unsolicited recovery notice");
  } finally {
    if (before===undefined) delete process.env.PREFILTER_MODEL; else process.env.PREFILTER_MODEL=before;
    if (beforeFeedback===undefined) delete process.env.FEEDBACK_MODEL; else process.env.FEEDBACK_MODEL=beforeFeedback;
    invalidateModelCache();
    await sql`DELETE FROM receipts WHERE id=${r!.id}`;
  }
});

test("a process that stopped mid-run is told that day, by the runs it left", async () => {
  // The runs' own records say "skipped" (jobs/runs.ts closes them without repeating the work); only the
  // audit trail says a process was cut off. Dated far in the past, so no other test's window sees the rows.
  const now = Date.parse("2020-01-02T06:00:00Z");
  const reason = `test interrupted ${T}`;
  assert.equal((await collectFindings(now)).some(f => f.key === "ops.interrupted"), false);
  const left = (job: string, exit: string) =>
    audit("ops.recover", "run.interrupted", `job_runs:${job}:${exit}`, reason, { job, detail: { owner: { birth: exit } } }, { status: "skipped" });
  await left("ops.backup", "boot:p1");
  await left("ops.backup", "boot:p2");
  await left("weibo-monitor.scan", "boot:p2");
  await audit("ops.recover", "run.interrupted", "fetch_runs:7", reason, { source_id: "s", detail: { owner: { birth: "boot:p2" } } }, { status: "skipped" });
  await sql`UPDATE audit_log SET created_at = ${new Date(now - 3600_000)} WHERE action = 'run.interrupted' AND reason = ${reason}`;
  try {
    const found = (await collectFindings(now)).filter(f => f.key === "ops.interrupted");
    assert.equal(found.length, 1);
    assert.deepEqual([found[0]!.level, found[0]!.title], ["today", "后台进程意外退出，4 个任务被中断"]);
    assert.equal(found[0]!.since?.toISOString(), new Date(now - 3600_000).toISOString());
    for (const part of ["退出 2 次", "ops.backup", "weibo-monitor.scan", "1 次信源抓取"]) assert.ok(found[0]!.detail!.includes(part), part);
    assert.equal((await collectFindings(now - 2 * 3600_000)).some(f => f.key === "ops.interrupted"), false, "future rows are outside the window");
    assert.equal((await collectFindings(now + 25 * 3600_000)).some(f => f.key === "ops.interrupted"), false, "a day without an exit closes it");
  } finally {
    await sql`DELETE FROM audit_log WHERE action = 'run.interrupted' AND reason = ${reason}`;
  }
});

test("recent unclean exits share one finding and a crash loop raises its level", async () => {
  const now = DAYTIME;
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  const record = (role: string, minutesAgo: number, n: number) => sql`
    INSERT INTO settings (key, value) VALUES (${`alerts.unclean-exit.${role}`}, ${sql.json({ at: at(minutesAgo), n })})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  const findings = (time = now) => collectFindings(time).then((all) => all.filter((f) => f.key === "ops.unclean-exit"));
  try {
    await record("worker", 120, 1);
    let found = await findings();
    assert.equal(found.length, 1);
    assert.equal(found[0]!.level, "today");
    assert.equal(found[0]!.title, "worker 服务上次异常退出，已自动重启恢复");
    assert.equal(found[0]!.since?.toISOString(), at(120));

    await record("api", 30, 3);
    found = await findings();
    assert.equal(found.length, 1);
    assert.equal(found[0]!.level, "now");
    assert.equal(found[0]!.title, "api 服务反复异常退出，正在崩溃循环");
    assert.match(found[0]!.detail!, /api：30 分钟前，3 次.*worker：2 小时前，1 次/);
    assert.equal(found[0]!.since?.toISOString(), at(120));
    assert.equal((await findings(now + 3600_000))[0]?.title, "api/worker 服务上次异常退出，已自动重启恢复");
    assert.deepEqual(await findings(now + 24 * 3600_000), []);
  } finally {
    await sql`DELETE FROM settings WHERE key IN ('alerts.unclean-exit.api', 'alerts.unclean-exit.worker')`;
  }
});

test("a crash-loop escalation tells again inside the repeat window", async () => {
  const now = DAYTIME;
  const record = (minutesAgo: number, n: number) => sql`
    INSERT INTO settings (key, value) VALUES ('alerts.unclean-exit.api', ${sql.json({ at: new Date(now - minutesAgo * 60_000).toISOString(), n })})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  const told = (time: number) => checkAlerts(time).then((r) => r.sent.filter((k) => k.startsWith("ops.unclean-exit")));
  try {
    await record(30, 1);
    assert.deepEqual(await told(now), ["ops.unclean-exit"], "today's notice");
    await record(5, 3);
    const before = messages.length;
    assert.deepEqual(await told(now + 10 * 60_000), ["ops.unclean-exit"], "the escalation to now tells again inside the 4h window");
    assert.ok(messages.slice(before).some((m) => m.includes("崩溃循环")), "the morning-after notice is not repeated; the loop wording is");
    assert.deepEqual(await told(now + 20 * 60_000), [], "same severity stays within the repeat window");
    await record(70, 1); // the loop is more than an hour old: the finding falls back to today
    assert.deepEqual(await told(now + 30 * 60_000), [], "a downgrade waits inside the repeat window like any repeat");
  } finally {
    await sql`DELETE FROM settings WHERE key = 'alerts.unclean-exit.api'`;
  }
});

test("only running jobs past four hours are stuck and backups have their own check", async () => {
  const now = DAYTIME;
  const job = `ops.stuck-test-${T}`;
  const overdue = new Date(now - 5 * 3600_000);
  const findings = () => collectFindings(now).then((all) => all.filter((f) => f.key === "ops.stuck"));
  await sql`INSERT INTO job_runs (job, started_at, status) VALUES
    ('ops.backup', ${overdue}, 'running'), (${job}, ${overdue}, 'ok'), (${job}, ${new Date(now - 4 * 3600_000)}, 'running')`;
  try {
    assert.deepEqual(await findings(), []);
    await sql`INSERT INTO job_runs (job, started_at, status) VALUES (${job}, ${overdue}, 'running')`;
    const found = await findings();
    assert.equal(found.length, 1);
    assert.equal(found[0]!.level, "today");
    assert.equal(found[0]!.detail, `${job}：1 次，最久卡了 5 小时`);
    assert.equal(found[0]!.since?.toISOString(), overdue.toISOString());
  } finally {
    await sql`DELETE FROM job_runs WHERE job = ${job} OR (job = 'ops.backup' AND started_at = ${overdue} AND status = 'running')`;
  }
});

test("a disk nearly full is the owner's to clear that day; a development machine's disk is not reported", async () => {
  assert.deepEqual(diskFinding({ used: 33.9 * 1024 ** 3, total: 40 * 1024 ** 3 }), []);
  assert.deepEqual(diskFinding({ used: NaN, total: 40 * 1024 ** 3 }), [], "a reading that is not a number is no finding");
  assert.deepEqual(diskFinding({ used: 1, total: 0 }), []);
  const [full] = diskFinding({ used: 34 * 1024 ** 3, total: 40 * 1024 ** 3 }, "/data");
  assert.deepEqual([full?.key, full?.level, full?.title], ["disk.usage", "today", "服务器磁盘快满了（已用 85%）"]);
  assert.match(full!.detail!, /\/data 所在磁盘已用 34 GB \/ 40 GB/);
  const empty = { type: 0, bfree: 100, bavail: 100, files: 0, ffree: 0 };
  assert.deepEqual(await diskUse("/data", async () => ({ ...empty, bsize: 4096, blocks: 1000 })), { used: 900 * 4096, total: 1000 * 4096 });
  assert.equal(await diskUse("/data", async () => { throw new Error("EACCES"); }), null);
  assert.equal(await diskUse("/data", async () => ({ ...empty, bsize: 0, blocks: 0 })), null);
  assert.equal(await diskUse("/data", async () => ({ ...empty, bsize: 4096, blocks: 100, bavail: 101 })), null, "more free than there is reads as nothing");
  // The check itself reads the disk of the data directory, in production only.
  if (!isProduction) assert.equal((await collectFindings(Date.now())).some(f => f.key === "disk.usage"), false);
  // A reading that went missing does not close an incident already told, nor start one.
  const told = { "disk.usage": { title: "服务器磁盘快满了（已用 85%）", since: new Date().toISOString() } };
  assert.deepEqual(diskCheck(null, {}), [], "nothing is told without a reading");
  for (const nonsense of [null, { used: NaN, total: 100 }, { used: -1, total: 100 }]) {
    const [kept] = diskCheck(nonsense, told, "/data");
    assert.deepEqual([kept?.key, kept?.level, kept?.title], ["disk.usage", "today", "服务器磁盘快满了（用量读不到）"], `reading ${JSON.stringify(nonsense)}`);
    assert.match(kept!.detail!, /\/data 所在磁盘的用量这次读不到/);
    assert.doesNotMatch(kept!.detail!, /\d%/);
  }
  assert.equal(diskCheck({ used: 33.9 * 1024 ** 3, total: 40 * 1024 ** 3 }, told).length, 0, "a reading below the line closes it");
});

test("edge probes read cache headers from a 200 answer", async () => {
  const url = "https://edge.example/";
  assert.deepEqual(await edgeAge(url, async () => new Response(null, {
    headers: { Age: "723", "Cache-Control": "public, max-age=60, s-maxage=60" },
  })), { url, age: 723, maxAge: 60 });
  assert.deepEqual(await edgeAge(url, async () => new Response()), { url, age: null, maxAge: null }, "no Age header: nothing is cached in front of the site");
  // A CDN that merges repeated headers writes "720, 0".
  assert.equal((await edgeAge(url, async () => new Response(null, { headers: { Age: "720, 0" } })))?.age, 720);
  // A header that is there but is not a number of seconds does not read as a missing one.
  for (const value of ["abc", "720x", "1e3", "9".repeat(400)]) {
    assert.equal(await edgeAge(url, async () => new Response(null, { headers: { Age: value } })), null, value.slice(0, 12));
  }
  assert.equal((await edgeAge(url, async () => new Response(null, { headers: { "Cache-Control": "s-maxage=60" } })))?.maxAge, null, "s-maxage is not max-age");
  assert.equal(await edgeAge(url, async () => { throw new Error("request failed"); }), null);
  // Only a 200 answer is a cached copy: an error page, a redirect or any other status says nothing.
  for (const status of [502, 302, 204, 206]) {
    assert.equal(await edgeAge(url, async () => new Response(null, { status, headers: { Age: "723" } })), null, String(status));
  }
});

test("an old edge copy is reported once using the oldest reading", () => {
  const home = { url: "https://edge.example/", age: 700, maxAge: 60 };
  const timeline = { ...home, url: "https://edge.example/api/site/timeline", age: 90 };
  const [stale] = edgeStaleCheck([home, timeline], {});
  assert.deepEqual([stale?.key, stale?.level, stale?.agentFirst], ["site.stale", "now", true]);
  assert.match(stale!.title, /11 分钟/);
  assert.ok(stale!.detail!.includes(home.url), "the detail names the address whose copy is old");
  assert.match(stale!.detail!, /\b700\b/);
  assert.match(stale!.detail!, /\b60\b/, "the detail says what the origin allows");

  assert.deepEqual(edgeStaleCheck([{ ...home, age: 90 }, timeline], {}), []);
  assert.deepEqual(edgeStaleCheck([{ ...home, age: null }, { ...timeline, age: null }], {}), [], "no CDN in front of the site is no incident");
  const [partial] = edgeStaleCheck([{ ...home, maxAge: null }, null], {});
  assert.equal(partial?.key, "site.stale");
  assert.ok(partial!.detail!.includes(home.url));
  const [olderTimeline] = edgeStaleCheck([home, { ...timeline, age: 800 }], {});
  assert.ok(olderTimeline!.detail!.includes(timeline.url));
});

test("an open edge incident closes only when every address answered", () => {
  const open = { "site.stale": { title: "CDN 上的副本已 11 分钟没换", since: new Date().toISOString() } };
  const home = { url: "https://edge.example/", age: 8, maxAge: 60 };
  const timeline = { ...home, url: "https://edge.example/api/site/timeline", age: 5 };
  // One address not answering does not show recovery: the incident stays, without starting another.
  const [kept] = edgeStaleCheck([null, timeline], open);
  assert.equal(kept?.key, "site.stale");
  assert.match(kept!.title, /读不到/);
  assert.match(kept!.detail!, /1 个地址/);
  const [none] = edgeStaleCheck([null, null], open);
  assert.match(none!.title, /读不到/);
  assert.match(none!.detail!, /2 个地址/);
  // Every address answered with a fresh copy: recovered.
  assert.deepEqual(edgeStaleCheck([home, timeline], open), []);
  // Answered without an Age header: the site is no longer behind a CDN.
  const plain = { ...home, age: null };
  assert.deepEqual(edgeStaleCheck([plain, { ...plain, url: timeline.url }], open), []);
  // Nothing is kept or started without an incident.
  assert.deepEqual(edgeStaleCheck([null, null], {}), []);
  assert.deepEqual(edgeStaleCheck([null, timeline], {}), []);
});

test("edge cache age must be above ten minutes", () => {
  const home = { url: "https://edge.example/", age: 600, maxAge: 60 };
  assert.deepEqual(edgeStaleCheck([home], {}), []);
  assert.equal(edgeStaleCheck([{ ...home, age: 601 }], {}).length, 1);
});

test("edge probes send no requests outside production", async (t) => {
  // The tests never run as the production site (setup.ts). Should that stop holding, this fails instead of skipping.
  assert.equal(isProduction, false);
  const read = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected edge request"); });
  assert.deepEqual(await staleEdge(Date.now(), {}), []);
  assert.equal(read.mock.callCount(), 0);
});

test("provider runway warns two days before a prepaid balance runs dry", async () => {
  const balanceFlag = process.env.PROVIDER_BALANCE_ENABLED;
  process.env.PROVIDER_BALANCE_ENABLED = "true";
  const prefix = `runway-${T}`;
  const [receipt] = await sql`INSERT INTO receipts (logical_key, service, purpose, status, created_at)
    VALUES (${prefix}, 'deepseek', 'score_article', 'completed', now() - interval '2 days') RETURNING id`;
  // Three active days over the last week at 30 CNY a day; the snapshot leaves 50.
  for (const [attempt, daysAgo] of [[1, 1], [2, 3], [3, 5]] as const) {
    await sql`INSERT INTO receipt_attempts (receipt_id, service, attempt, status, origin, started_at, cost, cost_basis, currency)
      VALUES (${receipt!.id}, 'deepseek', ${attempt}, 'received', 'live', now() - ${daysAgo} * interval '1 day', 30, 'actual', 'CNY')`;
  }
  await sql`INSERT INTO provider_balances (service, account, currency, balance, granted, topped_up, is_available, raw)
    VALUES ('deepseek', 'DEEPSEEK_API_KEY', 'CNY', 50, NULL, NULL, true, '{}'::jsonb)`;
  try {
    const warned = (await collectFindings()).find((f) => f.key.startsWith("provider.runway."));
    assert.ok(warned, "50 CNY at 30 a day leaves a single day of runway");
    assert.match(warned!.title, /1 天内/);
    assert.ok(warned!.title.includes("DeepSeek"));
    // A comfortable balance does not warn.
    await sql`UPDATE provider_balances SET balance = 5000 WHERE account = 'DEEPSEEK_API_KEY'`;
    assert.equal((await collectFindings()).some((f) => f.key.startsWith("provider.runway.")), false);
  } finally {
    if (balanceFlag === undefined) delete process.env.PROVIDER_BALANCE_ENABLED; else process.env.PROVIDER_BALANCE_ENABLED = balanceFlag;
    await sql`DELETE FROM provider_balances WHERE account = 'DEEPSEEK_API_KEY'`;
    await sql`DELETE FROM receipt_attempts WHERE receipt_id = ${receipt!.id}`;
    await sql`DELETE FROM receipts WHERE id = ${receipt!.id}`;
  }
});

test("a hand-entered SocialData snapshot joins the runway like a fetched one", async () => {
  const balanceFlag = process.env.PROVIDER_BALANCE_ENABLED;
  process.env.PROVIDER_BALANCE_ENABLED = "true";
  const prefix = `runway-sd-${T}`;
  const [receipt] = await sql`INSERT INTO receipts (logical_key, service, purpose, status, created_at)
    VALUES (${prefix}, 'socialdata', 'x_search', 'completed', now() - interval '2 days') RETURNING id`;
  // Active on three of the last seven days at $0.20 a day; the hand-entered snapshot leaves $0.20.
  for (const [attempt, daysAgo] of [[1, 1], [2, 3], [3, 5]] as const) {
    await sql`INSERT INTO receipt_attempts (receipt_id, service, attempt, status, origin, started_at, cost, cost_basis, currency)
      VALUES (${receipt!.id}, 'socialdata', ${attempt}, 'received', 'live', now() - ${daysAgo} * interval '1 day', 0.20, 'estimated', 'USD')`;
  }
  await sql`INSERT INTO provider_balances (service, account, currency, balance, granted, topped_up, is_available, raw)
    VALUES ('socialdata', 'SOCIALDATA_API_KEY', 'USD', 0.20, NULL, NULL, true, '{"source":"manual"}'::jsonb)`;
  try {
    const warned = (await collectFindings()).find((f) => f.key.startsWith("provider.runway."));
    assert.ok(warned, "$0.20 at $0.20 a day leaves a single day of runway");
    assert.ok(warned!.title.includes("SocialData"));
    assert.match(warned!.impact!, /X（推特）/);
    const key = warned.key;
    assert.ok((await checkAlerts(DAYTIME)).sent.includes(key));
    const low = await alertEntry(key);
    // An in-flight charge, then an unknown bill, cannot prove that anyone topped up the balance.
    await sql`INSERT INTO receipt_attempts (receipt_id, service, attempt, status, origin, started_at)
      VALUES (${receipt!.id}, 'socialdata', 4, 'pending', 'live', now())`;
    const check = async (minutes: number) => (await checkAlerts(DAYTIME + minutes * 60_000)).sent.filter(k => k.startsWith(key));
    assert.deepEqual(await check(10), []);
    await sql`UPDATE receipt_attempts SET status = 'unknown' WHERE receipt_id = ${receipt!.id} AND attempt = 4`;
    assert.deepEqual(await check(20), []);
    assert.deepEqual(await alertEntry(key), low);
    await sql`UPDATE receipt_attempts SET status = 'failed', settled_cny = 0 WHERE receipt_id = ${receipt!.id} AND attempt = 4`;
    assert.deepEqual(await check(30), [], "a confirmed low balance continues the same incident");
    assert.deepEqual(await alertEntry(key), low);
    await sql`UPDATE provider_balances SET balance = 50 WHERE account = 'SOCIALDATA_API_KEY'`;
    assert.deepEqual(await check(40), [`${key}:recovered`]);
    assert.deepEqual(await check(50), []);
    assert.equal(await alertEntry(key), undefined);
    assert.equal((await collectFindings()).some((f) => f.key.startsWith("provider.runway.")), false);
  } finally {
    if (balanceFlag === undefined) delete process.env.PROVIDER_BALANCE_ENABLED; else process.env.PROVIDER_BALANCE_ENABLED = balanceFlag;
    await sql`DELETE FROM provider_balances WHERE account = 'SOCIALDATA_API_KEY'`;
    await sql`DELETE FROM receipt_attempts WHERE receipt_id = ${receipt!.id}`;
    await sql`DELETE FROM receipts WHERE id = ${receipt!.id}`;
  }
});
