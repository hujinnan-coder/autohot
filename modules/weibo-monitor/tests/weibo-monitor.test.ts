import { upsertMaterial } from "@aihot/backend/content/materials";
import { extraReads } from "../backend/scan.ts";
import "../../../tests/setup.ts";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import sharp from "sharp";
import { config } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";
import { ingestItems } from "@aihot/backend/ingest/items";
import { getBoss, stopBoss } from "@aihot/backend/jobs/queue";
import { accounts, nextDueAt, tickTime } from "../backend/accounts.ts";
import { scanAccount, scanDueAccounts } from "../backend/scan.ts";
import { parseTimeline } from "../backend/timeline.ts";

before(async () => { await getBoss(); });
after(async () => { await stopBoss(); await closeDb(); });

test("a Weibo calendar day uses Beijing time only in the worker's own scan", async () => {
  const sourceId = `weibopage-994${Date.now()}`;
  await sql`INSERT INTO sources(id,name,kind,config,enabled) VALUES (${sourceId},${sourceId},'external','{}',true)`;
  const item = { title: "往年试驾", publishedAt: "2025-09-08" };
  const url = `https://example.org/${sourceId}`;
  await sql.begin(tx => ingestItems({ sourceId, items: [{ ...item, url }] }, { collectorTx: tx }));
  await ingestItems({ sourceId, items: [{ ...item, url: url + "/push" }] });
  const rows = await sql`SELECT publication_time, published_at FROM articles WHERE source_id = ${sourceId} ORDER BY url`;
  assert.deepEqual(rows.map(row => [row.publication_time, row.published_at.toISOString()]), [
    ["2025-09-08", "2025-09-07T16:00:00.000Z"],
    ["2025-09-08", "2025-09-08T00:00:00.000Z"],
  ]);
});

test("a blocked paid fallback defers just that account and the next free scan still runs", async () => {
  process.env.JINA_API_KEY = "fixture";
  await sql`INSERT INTO settings(key,value) VALUES ('cost.hardCap','{"monthlyCNY":80}'),
    ('cost.hardCap.opening',jsonb_build_object('month',to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM'),'cny',78))`;
  const ids = [...accounts.keys()].sort().slice(0, 2);
  for (const id of ids) {
    await sql`INSERT INTO sources(id,name,kind,config) VALUES (${id},${id},'external','{}')`;
    await sql`INSERT INTO weibo_monitor_due VALUES (${id},'2000-01-01')`;
  }
  const calls: string[] = [];
  const scan = () => scanDueAccounts(async uid => {
    calls.push(uid);
    return calls.length === 1 ? null : parseTimeline("<div class=mod-fil-n>测试用户</div>", { uid });
  });
  assert.deepEqual(await scan(), { checked: 1, failed: 0, budgetStopped: true });
  assert.deepEqual(await scan(), { checked: 0, failed: 0, budgetStopped: false });
  assert.deepEqual(calls, ids.map(id => accounts.get(id)!.uid));
  assert.deepEqual((await sql`SELECT status FROM fetch_runs ORDER BY id`).map(r => r.status), ["skipped", "ok"]);
  assert.equal((await sql`SELECT id FROM receipts WHERE service='jina'`).length, 0);
});

test("an ingest storage failure records source health and next due and does not starve later due accounts", async (t) => {
  const n = String(Date.now() % 1_000_000).padStart(6, "0");
  const failUid = `991${n}`, okUid = `992${n}`;
  const failId = `weibopage-${failUid}`, okId = `weibopage-${okUid}`;
  const dropFixture = async () => {
    await sql`DROP TRIGGER IF EXISTS fail_weibo_ingest ON articles`;
    await sql`DROP FUNCTION IF EXISTS fail_weibo_ingest`;
  };
  await dropFixture();
  accounts.set(failId, { uid: failUid, name: "入库失败测试号", tier: "rest" });
  accounts.set(okId, { uid: okUid, name: "正常测试号", tier: "rest" });
  t.after(async () => {
    await dropFixture();
    accounts.delete(failId);
    accounts.delete(okId);
    await sql`DELETE FROM articles WHERE source_id IN (${failId}, ${okId})`;
    await sql`DELETE FROM fetch_runs WHERE source_id IN (${failId}, ${okId})`;
    await sql`DELETE FROM weibo_monitor_due WHERE source_id IN (${failId}, ${okId})`;
    await sql`DELETE FROM sources WHERE id IN (${failId}, ${okId})`;
  });

  for (const id of [failId, okId]) {
    await sql`INSERT INTO sources(id,name,kind,config,enabled) VALUES (${id},${id},'external','{}',true)`;
  }
  await sql`INSERT INTO weibo_monitor_due VALUES (${failId},'2000-01-01'),(${okId},'2000-01-02')`;
  await sql`UPDATE weibo_monitor_due SET next_due_at = now() + interval '2 days' WHERE source_id NOT IN (${failId}, ${okId})`;
  await sql.unsafe(`CREATE FUNCTION fail_weibo_ingest() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.source_id = '${failId}' THEN RAISE EXCEPTION 'injected weibo ingest failure'; END IF;
    RETURN NEW; END $$`);
  await sql`CREATE TRIGGER fail_weibo_ingest BEFORE INSERT ON articles FOR EACH ROW EXECUTE FUNCTION fail_weibo_ingest()`;

  const tick = tickTime(new Date());
  const publishedAt = new Date(tick.getTime() - 3600_000).toISOString();
  const result = await scanDueAccounts(async (uid) => ({
    items: [{ url: `https://m.weibo.cn/status/${uid}000001`, title: "新车上市测试", bodyText: "新车上市测试正文", author: uid, publishedAt, raw: {} }],
    avatar: null,
    profileUid: uid,
  }));
  assert.deepEqual(result, { checked: 2, failed: 1, budgetStopped: false });

  const [failSource] = await sql<{ fail_count: number; last_error: string | null; health: string }[]>`SELECT fail_count,last_error,health FROM sources WHERE id=${failId}`;
  assert.equal(failSource!.fail_count, 1);
  assert.match(failSource!.last_error ?? "", /injected weibo ingest failure/);
  assert.equal(failSource!.health, "degraded");
  const [failDue] = await sql<{ next_due_at: Date }[]>`SELECT next_due_at FROM weibo_monitor_due WHERE source_id=${failId}`;
  assert.equal(failDue!.next_due_at.toISOString(), nextDueAt("rest", tick).toISOString());
  assert.deepEqual((await sql`SELECT status FROM fetch_runs WHERE source_id=${failId}`).map(r => r.status), ["failed"]);

  const [okSource] = await sql<{ status: string; new_count: number }[]>`SELECT status,new_count FROM fetch_runs WHERE source_id=${okId}`;
  assert.deepEqual({ ...okSource }, { status: "ok", new_count: 1 });
  assert.equal(Number((await sql<{ n: string }[]>`SELECT count(*) AS n FROM articles WHERE source_id=${okId}`)[0]!.n), 1);
});

test("avatar image-proxy verification runs without holding the source row lock", async (t) => {
  const uid = `993${String(Date.now() % 1_000_000).padStart(6, "0")}`;
  const sourceId = `weibopage-${uid}`;
  accounts.set(sourceId, { uid, name: "头像锁测试号", tier: "rest" });
  const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: "#176b75" } }).png().toBuffer();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  let onRequested!: () => void;
  const requested = new Promise<void>((resolve) => { onRequested = resolve; });
  const server = createServer((_req, res) => {
    onRequested();
    void hold.then(() => {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(png);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const avatarUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/avatar-${Date.now()}.png`;
  const previousPrivate = config.allowPrivateNetworkFetch;
  config.allowPrivateNetworkFetch = true;
  await sql`INSERT INTO sources(id,name,kind,config,enabled) VALUES (${sourceId},${sourceId},'external','{}',true)`;
  await sql`INSERT INTO weibo_monitor_due VALUES (${sourceId},now())`;

  t.after(async () => {
    config.allowPrivateNetworkFetch = previousPrivate;
    release();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    accounts.delete(sourceId);
    await sql`DELETE FROM articles WHERE source_id=${sourceId}`;
    await sql`DELETE FROM fetch_runs WHERE source_id=${sourceId}`;
    await sql`DELETE FROM weibo_monitor_due WHERE source_id=${sourceId}`;
    await sql`DELETE FROM sources WHERE id=${sourceId}`;
  });

  const tick = tickTime(new Date());
  const scanning = scanAccount({ source_id: sourceId, next_due_at: new Date() }, tick, async () => ({
    items: [{ url: `https://m.weibo.cn/status/${uid}000002`, title: "头像验证测试", bodyText: "头像验证测试正文", author: uid, publishedAt: new Date(tick.getTime() - 600_000).toISOString(), raw: {} }],
    avatar: avatarUrl,
    profileUid: uid,
  }));
  await Promise.race([requested, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("avatar image was never requested")), 10_000))]);
  // The image request is still open: the account's sources row must not be locked by a write transaction yet.
  await sql`SELECT id FROM sources WHERE id=${sourceId} FOR UPDATE NOWAIT`;
  release();
  assert.equal(await scanning, "ok");
  assert.equal((await sql<{ icon_url: string | null }[]>`SELECT icon_url FROM sources WHERE id=${sourceId}`)[0]!.icon_url, avatarUrl);
});

test("extra public reads accelerate active pages without moving the regular slot or buying fallback", async () => {
  const id = "weibopage-2834292577";
  const vip = "weibopage-1243861097";
  const regular = new Date(Date.now() + 12 * 3600000);
  const tick = new Date();
  for (const key of [id, vip]) {
    await sql`INSERT INTO sources(id,name,kind,config,tags,last_ok_at,last_fetch_at)
      VALUES (${key},${key},'external','{}',${key === vip ? ["高管"] : ["车评人"]}::text[],now()-interval '5 hours',now()-interval '5 hours')`;
    await sql`INSERT INTO weibo_monitor_due(source_id,next_due_at) VALUES (${key},${regular})`;
  }
  assert.deepEqual((await extraReads(tick)).map(x => x.source_id), [vip]);
  await upsertMaterial({sourceId:id,via:"ingest",title:"New report",publishedAt:tick,url:"https://example.org/test-page-report"});
  assert.equal((await extraReads(tick)).length, 2);
  const calls: string[] = [];
  await scanDueAccounts(async uid => {
    calls.push(uid);
    return uid === "1243861097" ? null : parseTimeline("<div class=mod-fil-n>测试用户</div>", {uid});
  });
  assert.equal(calls.length, 2);
  assert.equal((await extraReads(new Date())).length, 0);
  assert.equal((await sql`SELECT id FROM receipts WHERE service='jina'`).length, 0);
  assert.equal((await sql`SELECT source_id FROM weibo_monitor_due WHERE next_due_at=${regular}`).length, 2);
  await sql`UPDATE articles SET discovered_at=now()-interval '25 hours' WHERE source_id=${id}`;
  assert.deepEqual((await extraReads(new Date(Date.now()+5*3600000))).map(x => x.source_id), [vip]);
});
