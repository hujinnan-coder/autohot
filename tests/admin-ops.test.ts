// Operations that must act on what they were meant for: releasing an unknown receipt of any analysis
// step puts its article back into processing; a selected card is not sent again to a group that
// already got another report of the same fact.
import { tag, stub } from "./setup.ts";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { config } from "@aihot/backend/config";
import { MODULES } from "@aihot/site/modules";
import { runsOverview } from "@aihot/backend/admin/runs";
import { archiveReceipt, autoReleaseUnknownReceipts, releaseReceipt } from "@aihot/backend/operations/recover";
import { logicalKeyFor, paidRequest, ReceiptUnknownError } from "@aihot/backend/providers/receipts";
import { navCounts } from "@aihot/backend/admin/navigation";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { getBoss, stopBoss } from "@aihot/backend/jobs/queue";
import { pushSelected } from "@aihot/backend/notify/selected";
import { publishArticle } from "@aihot/backend/publication/publish";

const T = tag();
const SOURCE = `test-ops-${T}`;
const savedEnv: Array<[string, string | undefined]> = [];
const stubs: Array<{ close: () => Promise<void> }> = [];
// config is a module-load snapshot: mutating it (not process.env) is what the running code sees.
const savedConfigValve = config.dingtalkContentPushEnabled;
const setEnv = (key: string, value: string) => {
  savedEnv.push([key, process.env[key]]);
  process.env[key] = value;
};
after(async () => {
  config.dingtalkContentPushEnabled = savedConfigValve;
  for (const [key, value] of savedEnv.reverse()) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  for (const stub of stubs.reverse()) await stub.close();
  await stopBoss();
  await closeDb();
});

let n = 0;
async function article(selected = false) {
  n += 1;
  if (n === 1) await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at) VALUES (${SOURCE}, 'Ops', 'rss', 'T1', 'editorial', '2100-01-01')`;
  const { articleId } = await upsertMaterial({ sourceId: SOURCE, url: `https://example.com/ops-${T}-${n}`, title: `Ops ${n} ${T}`, bodyText: "b", bodyHtml: "<p>b</p>", bodyStatus: "ok", via: "fetch", publishedAt: new Date() });
  if (selected) {
    await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected)
              VALUES (${articleId}, 1, 'rule', 'pass', 'industry', ${`标题${n}-${T}`}, ${`摘要${n}-${T}`}, 90, true)`;
  }
  return articleId;
}

// Each test file starts with a migrated database, before this process has started pg-boss.
test("the runs overview stays read-only while the queue is not initialized", async () => {
  const tables = async () => (await sql`SELECT to_regclass('pgboss.job') AS jobs, to_regclass('pgboss.schedule') AS schedule`)[0]!;
  const before = await tables();
  const overview = await runsOverview();
  assert.equal(overview.queueReady, !!(before.jobs && before.schedule));
  assert.deepEqual(await tables(), before);
  assert.equal(typeof overview.health.sources.enabled, "number");
  assert.equal(overview.disk, null, "a test server does not report its disk as the production disk");
});

test("the applications badge counts only pending decisions", { skip: !MODULES.some(m => m.name === "reader-accounts") }, async () => {
  const before = (await navCounts()).readerApplications!;
  const emails = ["pending", "approved", "rejected"].map((status) => `${status}-${T}@example.test`);
  try {
    await sql`INSERT INTO reader_applications (email, name, company, job_title, wechat, reason, status)
      VALUES (${emails[0]!}, '申请人', '公司', '职位', '微信', '原因', 'pending'),
             (${emails[1]!}, '申请人', '公司', '职位', '微信', '原因', 'approved'),
             (${emails[2]!}, '申请人', '公司', '职位', '微信', '原因', 'rejected')`;
    assert.equal((await navCounts()).readerApplications, before + 1);
    await sql`UPDATE reader_applications SET status = 'rejected' WHERE email = ${emails[0]!}`;
    assert.equal((await navCounts()).readerApplications, before);
  } finally {
    await sql`DELETE FROM reader_applications WHERE email IN ${sql(emails)}`;
  }
});

test("releasing an unknown receipt of an analysis step puts the article back", async () => {
  const id = await article();
  await sql`UPDATE articles SET processing_state = 'failed', processing_error = 'receipt outcome unknown' WHERE id = ${id}`;
  const [r] = await sql<{ id: number }[]>`
    INSERT INTO receipts (logical_key, service, purpose, subject, status) VALUES (${`test-${T}`}, 'glm', 'score_article', ${`article:${id}@1`}, 'unknown') RETURNING id`;
  const out = await releaseReceipt(r!.id, { billed: false, note: "checked" }, "test");
  assert.equal(out?.requeued, true);
  const [a] = await sql<{ processing_state: string }[]>`SELECT processing_state FROM articles WHERE id = ${id}`;
  assert.notEqual(a!.processing_state, "failed");
});

test("billing archive keeps the evidence and blocks release, recovery, re-purchase and fallback", async () => {
  await getBoss();
  const req = { service: "archive-test", purpose: "embedding", subject: `batch:${T}`, identity: { batch: T } };
  let calls = 0;
  const lose = async () => { calls++; throw new Error("lost response"); };
  await assert.rejects(paidRequest(req, lose), ReceiptUnknownError);
  const [r] = await sql<{ id: number }[]>`SELECT id FROM receipts WHERE logical_key=${logicalKeyFor(req)}`;
  const id = r!.id;
  await sql`UPDATE receipt_attempts SET reserved_cny = 5 WHERE receipt_id = ${id}`;
  await sql`UPDATE receipts SET updated_at = now() - interval '1 hour' WHERE id = ${id}`;
  const ledger = () => sql`SELECT r.status, r.attempts, r.error, r.request, r.updated_at, to_jsonb(a) AS attempt
    FROM receipts r JOIN receipt_attempts a ON a.receipt_id=r.id WHERE r.id=${id}`;
  const before = await ledger();
  const n = (await navCounts()).runs;
  assert.ok(n && n > 0);
  const input = { billed: null, note: "no provider ID", attempts: 1 };
  await assert.rejects(archiveReceipt(id, { ...input, attempts: 2 }, "test"), /已变化/);
  await assert.rejects(archiveReceipt(id, { ...input, note: "  " }, "test"));
  await assert.rejects(archiveReceipt(id, { ...input, billed: "false" }, "test"));
  const result = await archiveReceipt(id, input, "test");
  assert.equal(result.requeued, false);
  assert.equal((await navCounts()).runs, n - 1);
  assert.ok(!(await runsOverview()).receipts.issues.some(x => x.id === id));
  await assert.rejects(archiveReceipt(id, input, "test"), /已归档/);
  await assert.rejects(releaseReceipt(id, { billed: false, note: "old dialog" }, "test"), /已归档/);
  await autoReleaseUnknownReceipts();
  await assert.rejects(paidRequest(req, lose), ReceiptUnknownError);
  await assert.rejects(paidRequest({ ...req, service: "backup", fallbackFor: logicalKeyFor(req) }, lose), ReceiptUnknownError);
  assert.equal(calls, 1);
  assert.deepEqual(await ledger(), before);
  const entries = await sql`SELECT action, actor, reason, after FROM audit_log WHERE subject=${`receipt:${id}`}`;
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.action, "receipt.archive");
  assert.equal(entries[0]!.reason, input.note);
  assert.equal(entries[0]!.after.billed, null);
  assert.equal(entries[0]!.after.requeued, false);
});

test("timed-out listings and finished article work archive once, without releasing or charging again", async () => {
  await getBoss();
  const id = await article();
  const source = "weibopage-1650647872";
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at)
    VALUES (${source}, 'fixture', 'external', 'T1', 'editorial', '2100-01-01')`;
  const [run] = await sql`INSERT INTO fetch_runs(source_id) VALUES (${source}) RETURNING id`;
  let calls = 0;
  const timeout = async () => { calls++; throw new Error("TimeoutError: The operation was aborted due to timeout"); };
  const listing = { service: "jina", purpose: "source_listing", subject: "weibo:1650647872", identity: { round: T } };
  const body = { service: "jina", purpose: "body_fallback", subject: `article:${id}@1`, identity: { body: T } };
  const uncertain = { service: "test", purpose: "write_report", subject: T, identity: { report: T } };
  for (const req of [listing, body, uncertain]) await assert.rejects(paidRequest(req, timeout), ReceiptUnknownError);
  const [r] = await sql`SELECT id FROM receipts WHERE logical_key = ${logicalKeyFor(listing)}`;
  await sql`UPDATE receipt_attempts SET reserved_cny = 0.3 WHERE receipt_id = ${r!.id}`;
  const sweep = () => autoReleaseUnknownReceipts(Date.now() + 31 * 60_000);
  assert.equal((await sweep()).archived, 0, "running fetch, pending article and unknown dependency");
  await sql`UPDATE fetch_runs SET status='failed', found_count=0, new_count=0, finished_at=now() WHERE id=${run!.id}`;
  assert.equal((await autoReleaseUnknownReceipts()).archived, 0, "allow the round to finish");
  await Promise.all([sweep(), sweep()]);
  const [entry] = await sql`SELECT r.status, r.billing_archived_at, a.reserved_cny, a.settled_cny FROM receipts r
    JOIN receipt_attempts a ON a.receipt_id=r.id WHERE r.id=${r!.id}`;
  assert.ok(entry!.billing_archived_at);
  assert.equal(entry!.status, "unknown");
  assert.equal(entry!.reserved_cny, 0.3);
  assert.equal(entry!.settled_cny, null);
  const events = await sql`SELECT action, actor, after FROM audit_log WHERE subject = ${"receipt:" + r!.id}`;
  assert.equal(events.length, 1);
  assert.equal(events[0]!.action, "receipt.archive");
  assert.equal(events[0]!.actor, "ops.recover");
  assert.equal(events[0]!.after.billed, null);
  assert.equal(events[0]!.after.requeued, false);
  await sql`UPDATE articles SET processing_state='analyzed', grouping_status='pending' WHERE id=${id}`;
  assert.equal((await sweep()).archived, 0);
  await sql`UPDATE articles SET grouping_status='complete' WHERE id=${id}`;
  assert.equal((await sweep()).archived, 1);
  assert.equal((await sweep()).archived, 0);
  for (const req of [listing, body, uncertain]) await assert.rejects(paidRequest(req, timeout), ReceiptUnknownError);
  assert.equal(calls, 3);
  assert.ok((await runsOverview()).receipts.issues.some(x => x.subject === T));
});

test("a blocked article keeps its pending receipt and a backup takeover cannot be archived", async () => {
  await getBoss();
  const id = await article();
  await sql`UPDATE articles SET processing_state = 'failed' WHERE id=${id}`;
  const [r] = await sql<{ id: number }[]>`INSERT INTO receipts(logical_key,service,purpose,subject,status,attempts)
    VALUES (${`blocked-${T}`},'test','score_article',${`article:${id}@1`},'unknown',2) RETURNING id`;
  const input = { attempts: 2, billed: true, note: "reviewed" };
  await assert.rejects(archiveReceipt(r!.id, input, "test"), /等待处理/);
  assert.ok((await runsOverview()).receipts.issues.some(x => x.id === r!.id));
  await sql`UPDATE receipts SET request='{"fallbackReceiptId":1}' WHERE id=${r!.id}`;
  await assert.rejects(archiveReceipt(r!.id, input, "test"), /备用服务/);
  assert.equal((await sql`SELECT id FROM audit_log WHERE subject=${`receipt:${r!.id}`}`).length, 0);
});

test("the runs overview flags received receipts by the age of the answer", async () => {
  await getBoss();
  const stale = `received-stale-${T}`;
  const fresh = `received-fresh-${T}`;
  await sql`INSERT INTO receipts (logical_key, service, purpose, subject, status, created_at, received_at)
    VALUES (${stale}, 'glm', 'score_article', ${stale}, 'received', now() - interval '1 hour', now() - interval '31 minutes'),
           (${fresh}, 'glm', 'score_article', ${fresh}, 'received', now() - interval '1 hour', now() - interval '29 minutes')`;
  try {
    const { receipts, queueReady } = await runsOverview();
    assert.equal(queueReady, true);
    assert.deepEqual(receipts.issues.filter(issue => issue.subject === stale || issue.subject === fresh)
      .map(issue => [issue.subject, issue.status]), [[stale, "received"]]);
  } finally {
    await sql`DELETE FROM receipts WHERE logical_key IN (${stale}, ${fresh})`;
  }
});

// A dedicated DB, tagged rows and no worker. The same observations feed both counts and lists.
test("the runs page distinguishes stopped and budget-limited feeds and reports selection drift", async () => {
  await getBoss();
  const paused = `${SOURCE}-paused`, stopped = `${SOURCE}-stopped`;
  const selected = await article(true);
  await sql`INSERT INTO sources (id, name, kind, enabled, last_error, next_fetch_at, last_fetch_at)
    VALUES (${paused}, 'waiting', 'x_search', true, 'Budget for socialdata exhausted (day)', now()-interval '1 hour',now()-interval '2 hours'),
           (${stopped}, 'stopped', 'rss', false, null, now()-interval '1 hour', null)`;
  try {
    await sql`UPDATE articles SET processing_state='analyzed', grouping_status='complete', grouped_at=now() WHERE id=${selected}`;
    await publishArticle(selected);
    await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,score,selected)
      VALUES (${selected},1,'rule','pass',10,false)`;
    const { health, lagging } = await runsOverview();
    assert.equal(health.sources.paused, 1);
    assert.ok(health.sources.disabled >= 1);
    assert.equal(lagging.some(r => r.id === paused || r.id === stopped), false);
    assert.ok(health.waits.some(row => row.reason === "day" && row.step === "source" && row.sources === 1));
    assert.equal(health.pipeline.publication, 1);
    assert.equal(health.pipeline.example, selected);
    await sql`INSERT INTO editorial_overrides(article_id,fields,reason,version,updated_by)
      VALUES (${selected}, '{"selected":true}', 'preserve manual selection',1,'test')`;
    assert.equal((await runsOverview()).health.pipeline.differences, 0);
  } finally {
    await sql`DELETE FROM sources WHERE id IN (${paused},${stopped})`;
  }
});

test("a report grouped into a fact already sent to a group is not sent there again", async () => {
  await sql`INSERT INTO notify_targets (key, purpose, kind, enabled, enabled_at, note) VALUES (${`test-target-${T}`}, 'content', 'log', true, now() - interval '1 day', 'test')`;
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, title) VALUES (${`ops-${T}`}, 'fact') RETURNING id`;
  const sent = await article(true);
  const later = await article(true);
  for (const id of [sent, later]) {
    await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact!.id}, ${id}, 'report')`;
    await sql`UPDATE articles SET grouping_status = 'complete', grouped_at = now() WHERE id = ${id}`;
    await publishArticle(id);
  }
  // The first was sent to the group under an earlier fact's key.
  await sql`INSERT INTO deliveries (target_key, subject_kind, subject_id, dedupe_key, status) VALUES (${`test-target-${T}`}, 'selected', ${sent}, ${`selected:fact:old-${T}`}, 'sent')`;
  await pushSelected(later);
  const rows = await sql`SELECT 1 FROM deliveries WHERE target_key = ${`test-target-${T}`} AND subject_id = ${later}`;
  assert.equal(rows.length, 0);
});

test("the content group gets first-party and near-first-party sources only", async () => {
  const media = `${SOURCE}-t2`;
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at) VALUES (${media}, 'Media', 'rss', 'T2', 'editorial', '2100-01-01')`;
  const { articleId } = await upsertMaterial({ sourceId: media, url: `https://example.com/ops-t2-${T}`, title: `Ops T2 ${T}`, bodyText: "b", bodyHtml: "<p>b</p>", bodyStatus: "ok", via: "fetch", publishedAt: new Date() });
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected)
            VALUES (${articleId}, 1, 'rule', 'pass', 'industry', ${`标题T2-${T}`}, ${`摘要T2-${T}`}, 90, true)`;
  await sql`UPDATE articles SET grouping_status = 'complete', grouped_at = now() WHERE id = ${articleId}`;
  await publishArticle(articleId);
  assert.deepEqual(await pushSelected(articleId), { status: "skipped", reason: "not a first-party source" });
});

test("an enabled DingTalk target receives signed markdown", async () => {
  const secret = `SEC-${T}`;
  const bodies: Array<{ url: string; body: string }> = [];
  const dingtalk = await stub((_hit, req) => {
    bodies.push({ url: req.url, body: req.body });
    return { errcode: 0, errmsg: "ok" };
  });
  stubs.push(dingtalk);
  setEnv("FEISHU_CONTENT_PUSH_ENABLED", "false");
  setEnv("DINGTALK_CONTENT_PUSH_ENABLED", "true");
  config.dingtalkContentPushEnabled = true; // config is a load-time snapshot: the running code reads this
  setEnv("DINGTALK_PUSH_WEBHOOK_URL", `${dingtalk.url}/robot/send?access_token=tok-${T}`);
  setEnv("DINGTALK_PUSH_SECRET", secret);
  await sql`INSERT INTO notify_targets (key, purpose, kind, enabled, enabled_at, config_ref, note)
            VALUES (${`test-dingtalk-${T}`}, 'content', 'dingtalk_webhook', true, now() - interval '1 day', 'DINGTALK_PUSH_WEBHOOK_URL', 'test')`;

  const id = await article(true);
  await sql`UPDATE articles SET grouping_status = 'complete', grouped_at = now() WHERE id = ${id}`;
  await publishArticle(id);
  assert.equal((await pushSelected(id)).status, "pushed");

  assert.ok(bodies.length >= 1, "the webhook was called");
  const last = bodies[bodies.length - 1]!;
  const [pub] = await sql<{ title: string }[]>`SELECT title FROM publications WHERE article_id = ${id}`;
  const message = JSON.parse(last.body) as { msgtype: string; markdown: { title: string; text: string } };
  assert.equal(message.msgtype, "markdown");
  assert.equal(message.markdown.title, pub!.title);
  assert.ok(message.markdown.text.includes(pub!.title), "the title is in the text");
  assert.ok(message.markdown.text.includes("原文"), "the original link is in the text");
  // The signature: HMAC-SHA256 of "timestamp\nsecret", base64 — the robot's 加签 rule. searchParams
  // already decodes the URL-encoded sign the sender appends, so compare the raw base64.
  const url = new URL(last.url, "http://127.0.0.1");
  const timestamp = url.searchParams.get("timestamp")!;
  const sign = url.searchParams.get("sign")!;
  const expected = createHmac("sha256", secret).update(`${timestamp}\n${secret}`).digest("base64");
  assert.equal(sign, expected);
  await dingtalk.close();
});

test("a dingtalk target with its channel valve off records a skip and sends nothing", async () => {
  config.dingtalkContentPushEnabled = false;
  await sql`UPDATE notify_targets SET enabled = false WHERE key IN (${`test-dingtalk-${T}`}, ${`test-target-${T}`})`;
  const dingtalk = await stub(() => ({ errcode: 0 }));
  stubs.push(dingtalk);
  setEnv("DINGTALK_CONTENT_PUSH_ENABLED", "false");
  setEnv("DINGTALK_PUSH_WEBHOOK_URL", `${dingtalk.url}/robot/send?access_token=off-${T}`);
  await sql`INSERT INTO notify_targets (key, purpose, kind, enabled, enabled_at, config_ref, note)
            VALUES (${`test-dingtalk-off-${T}`}, 'content', 'dingtalk_webhook', true, now() - interval '1 day', 'DINGTALK_PUSH_WEBHOOK_URL', 'test')`;
  const id = await article(true);
  await sql`UPDATE articles SET grouping_status = 'complete', grouped_at = now() WHERE id = ${id}`;
  await publishArticle(id);
  const out = await pushSelected(id);
  assert.equal(out.status, "skipped");
  assert.deepEqual(out.targets?.map((t) => t.status), ["skipped"]);
  await dingtalk.close();
});

test("DingTalk markdown keeps an original link with brackets whole and dates like the Feishu card", async () => {
  const { dingtalkMarkdown } = await import("@aihot/backend/notify/dingtalk");
  const { text } = dingtalkMarkdown({
    title: "t", sourceName: "s", published: "11月7日发布", summary: null, reason: null, reasonLabel: "r",
    articleId: "a1", url: "https://en.wikipedia.org/wiki/Claude_(language_model) x",
  });
  assert.ok(text.includes("s · 11月7日发布"), text);
  assert.ok(text.includes("(https://en.wikipedia.org/wiki/Claude_%28language_model%29%20x)"), text);
});

test("a push with no DingTalk form records a skip at an enabled DingTalk target", async () => {
  config.dingtalkContentPushEnabled = true;
  const key = `test-dingtalk-cardonly-${T}`;
  await sql`INSERT INTO notify_targets (key, purpose, kind, enabled, enabled_at, config_ref, note)
            VALUES (${key}, 'content', 'dingtalk_webhook', true, now() - interval '1 day', 'DINGTALK_PUSH_WEBHOOK_URL', 'test')`;
  const { deliverContent } = await import("@aihot/backend/notify/deliver");
  const out = await deliverContent({ subjectKind: "test", subjectId: `cardonly-${T}`, dedupeKey: `cardonly-${T}`, contentAt: new Date(), card: { any: 1 }, targetKey: key });
  assert.deepEqual(out, [{ target: key, status: "skipped" }]);
  config.dingtalkContentPushEnabled = false;
});
