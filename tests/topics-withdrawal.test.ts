// A withdrawn report leaves the topic pages at once, though the topic index behind them
// is kept for a minute. Its own file: the index is cached per process, and this needs it cold.
// The way it can go wrong: the page's or the index page's latest headline still shows the title from
// the cached index after the withdrawal. Corrections can also leave an old headline or keep a report in
// a company it no longer belongs to; check them before cache expiry.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { publishArticle } from "@aihot/backend/publication/publish";
import { TOPIC_PAGE_SIZE, listTopicSummaries, loadFollowingItems, loadTopicPage } from "@aihot/backend/publication/topics";
import { overrideFields } from "@aihot/backend/admin/content";

const T = tag();
const SOURCE = `test-topics-withdrawal-${T}`;
let older: string;
let newer: string;
let corrected: string;

before(async () => {
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at) VALUES (${SOURCE}, 'Media', 'rss', 'T2', 'editorial', '2100-01-01')`;
  older = await report(1, 3);
  newer = await report(2, 1);
  corrected = await report(3, 2, "xpeng");
  // Warm the directory before withdrawals and corrections.
  await listTopicSummaries();
});
after(async () => {
  await stopBoss();
  await closeDb();
});

async function report(n: number, hoursAgo: number, subject = "zeekr"): Promise<string> {
  const at = new Date(Date.now() - hoursAgo * 3600_000);
  const { articleId } = await upsertMaterial({
    sourceId: SOURCE, url: `https://example.com/withdrawal-${T}-${n}`, title: `ZEEKR report ${n}`, bodyText: "body", bodyHtml: "<p>body</p>", bodyStatus: "ok", via: "fetch", publishedAt: at,
  });
  await sql`UPDATE articles SET discovered_at = ${at}, timeline_at = ${at}, grouped_at = now() WHERE id = ${articleId}`;
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, subjects, tags)
            VALUES (${articleId}, 1, 'rule', 'pass', 'new-car', ${`${subject} 消息 ${n}`}, '摘要', 80, true, ${[subject]}, ${['新车上市']})`;
  await publishArticle(articleId, { releasedAt: new Date(at.getTime() + 60_000) });
  return articleId;
}

test("a withdrawn report leaves the topic page and the index while the topic index is still cached", async () => {
  // Both are read into the cached index.
  const before = await loadTopicPage("zeekr", 1);
  assert.ok(before?.items.some((i) => i.id === newer));
  assert.equal((await listTopicSummaries()).topics.find((t) => t.slug === "zeekr")?.latest?.title, `zeekr 消息 2`);

  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${newer}`;
  const page = await loadTopicPage("zeekr", 1);
  assert.equal(page?.topic.total, 1);
  assert.equal(page?.topic.latest?.title, `zeekr 消息 1`, "the page's last update");
  assert.equal((await listTopicSummaries()).topics.find((t) => t.slug === "zeekr")?.latest?.title, `zeekr 消息 1`, "the index page's headline");
  assert.deepEqual(page?.items.map((i) => i.id), [older], "the list (rows were always checked again)");
});

test("a correction refreshes named content and its topic membership before the index expires", async () => {
  const title = `XPENG 更正后的模型消息 ${T}`;
  await overrideFields(corrected, { fields: { title }, version: 0, reason: "更正标题" }, "test-topics");
  const retitled = await loadTopicPage("xpeng", 1);
  assert.equal(retitled?.items[0]?.title, title, "the list");
  assert.equal(retitled?.topic.latest?.title, title, "the page headline");
  assert.equal((await listTopicSummaries()).topics.find((t) => t.slug === "xpeng")?.latest?.title, title, "the directory headline");

  await overrideFields(corrected, { fields: { category: "market" }, version: 1, reason: "实际是教程" }, "test-topics");
  const reclassified = await loadTopicPage("xpeng", 1);
  assert.equal(reclassified?.items[0]?.id, corrected, "it remains a selected report");

  await overrideFields(corrected, { fields: { tags: ["评测/体验", "entity:omoda"] }, version: 2, reason: "更正主体公司" }, "test-topics");
  const moved = await loadTopicPage("xpeng", 1);
  assert.deepEqual(moved?.items, [], "the old topic list drops it");
  assert.equal(moved?.topic.latest, null, "the old topic headline drops it");
  assert.equal((await listTopicSummaries()).topics.find((t) => t.slug === "xpeng")?.latest, null, "the directory drops the old membership");
  assert.equal((await loadTopicPage("omoda", 1, new Date()))?.items[0]?.id, corrected, "the corrected membership is retained");
});

test("new reports and withdrawals move the last page immediately even with a warm directory", async () => {
  const ids: string[] = [];
  for (let i = 0; i < TOPIC_PAGE_SIZE; i++) ids.push(await report(10 + i, 2, "byd"));
  await sql`UPDATE publications SET selected = false, visible_after = NULL, timeline_at = now() - interval '2 hours'
    WHERE article_id = ANY(${ids}::text[])`;
  assert.equal((await loadTopicPage("byd", 1))?.pageCount, 1);
  const newest = await report(100, 1, "byd");
  const first = (await loadTopicPage("byd", 1))!;
  const last = (await loadTopicPage("byd", 2))!;
  assert.equal(first.pageCount, 2);
  assert.equal(last.topic.total, TOPIC_PAGE_SIZE + 1);
  assert.equal(last.items.length, 1);
  const expected = [newest, ...ids.sort().reverse()];
  assert.deepEqual([...first.items, ...last.items].map(item => item.id), expected);
  assert.deepEqual((await loadFollowingItems(["byd"], 2)).items.map(item => item.id), expected);
  // A stale source id must not take a slot that disappears when cards join sources.
  await sql`UPDATE publications SET source_id = ${SOURCE + "-missing"} WHERE article_id = ${newest}`;
  const complete = await loadTopicPage("byd", 1);
  assert.equal(complete?.topic.total, TOPIC_PAGE_SIZE);
  assert.deepEqual(complete?.items.map(item => item.id), ids);
  const followed = await loadFollowingItems(["byd"], 1);
  assert.deepEqual(followed.items.map(item => item.id), ids);
  assert.equal(followed.hasMore, false);
  await sql`UPDATE publications SET source_id = ${SOURCE} WHERE article_id = ${newest}`;
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${newest}`;
  assert.equal(await loadTopicPage("byd", 2), null);
  assert.equal((await loadTopicPage("byd", 1))?.pageCount, 1);
  await sql`UPDATE sources SET participation_mode = 'isolated' WHERE id = ${SOURCE}`;
  assert.equal((await loadTopicPage("byd", 1))?.topic.total, 0);
  assert.deepEqual((await loadFollowingItems(["byd"], 1)).items, []);
});
