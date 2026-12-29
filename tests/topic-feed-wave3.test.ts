// Per-topic summary RSS and llms.txt discovery against an isolated *_test database.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { sql, closeDb } from "@aihot/backend/db";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { publishArticle } from "@aihot/backend/publication/publish";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { TOPICS, findTopic } from "@aihot/backend/publication/topics";
import { SELECTION } from "@aihot/industry/selection";
import { isApiOwned } from "@aihot/contracts/http-policy";
import { buildApp } from "../apps/api/src/app.ts";

const app = await buildApp();
const T = `topicrss-${tag()}`;
const topic = TOPICS.find((t) => t.group !== "company" && !t.modelOf && t.tags.length > 0)!;

async function makeItem(label: string, tags: string[]) {
  const at = new Date(Date.now() - 5 * 60_000);
  const aid = (await upsertMaterial({
    sourceId: T, url: `https://example.org/original/${T}/${label}`, title: `${T} ${label}`,
    bodyText: "主题 RSS 测试正文内容，仅摘要进入订阅源。".repeat(20), bodyStatus: "ok", via: "fetch", publishedAt: at, discoveredAt: at,
  })).articleId;
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, output)
    VALUES (${aid}, 1, 'rule', 'pass', 'new-car', ${`${T} ${label}`}, '主题订阅摘要', 90, true, ${sql.json({ scope: "single" })})`;
  await publishArticle(aid, { releasedAt: at });
  await sql`UPDATE publications SET tags = ${tags}::text[] WHERE article_id = ${aid}`;
  return aid;
}

before(async () => {
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,site_fulltext,syndicate_fulltext)
    VALUES(${T}, ${`${T} source`}, 'rss', 'T1', 'editorial', true, true)`;
});

after(async () => {
  await app.close();
  await stopBoss();
  await closeDb();
});

test("topic RSS lists only matching browsable items, serves 304 and never full text; unknown slugs 404", async () => {
  const inside1 = await makeItem("主题内条目甲", topic.tags);
  const inside2 = await makeItem("主题内条目乙", topic.tags);
  await sql`UPDATE publications SET selected = false, visible_after = NULL WHERE article_id = ${inside2}`;
  const low = await makeItem("低于浏览线", topic.tags);
  await sql`UPDATE publications SET score = ${SELECTION.browseFloor - 1} WHERE article_id = ${low}`;
  const outside = await makeItem("主题外对照条目", ["topicrss-unrelated-tag"]);

  const res = await app.inject({ method: "GET", url: `/feed/topic/${topic.slug}.xml` });
  assert.equal(res.statusCode, 200);
  assert.match(String(res.headers["content-type"]), /application\/rss\+xml/);
  assert.ok(res.body.includes(`/feed/topic/${topic.slug}.xml`), "atom self link URL present");
  assert.ok(res.body.includes(`/items/${inside1}`), "contains inside item 1");
  assert.ok(res.body.includes(`/items/${inside2}`), "contains inside item 2");
  assert.ok(!res.body.includes(`/items/${low}`));
  assert.ok(!(await app.inject("/feed.xml")).body.includes(`/items/${inside2}`), "the front-page feed remains selected");
  assert.ok(!res.body.includes(`/items/${outside}`), "excludes non-member item");
  assert.ok(!res.body.includes("<content:encoded>"), "summary feed never inlines full body content");
  assert.ok(res.body.includes("rel=\"self\""), "atom self link present");

  const cond = await app.inject({ method: "GET", url: `/feed/topic/${topic.slug}.xml`, headers: { "if-none-match": String(res.headers.etag) } });
  assert.equal(cond.statusCode, 304);
  assert.equal(cond.body, "");

  assert.equal((await app.inject({ method: "GET", url: "/feed/topic/no-such-topic-999.xml" })).statusCode, 404);
  assert.equal((await app.inject({ method: "GET", url: `/feed/topic/${topic.slug}` })).statusCode, 404);
  assert.equal(isApiOwned(`/feed/topic/${topic.slug}.xml`), true, "web proxies topic feed path to API");

  const llms = await app.inject({ method: "GET", url: "/llms.txt" });
  assert.equal(llms.statusCode, 200);
  const sampleTopic = (TOPICS.find((t) => t.tags.length > 0) ?? TOPICS[0])!.slug;
  assert.ok(llms.body.includes(`/feed/topic/${sampleTopic}.xml`), "llms.txt lists topic RSS example");
  assert.ok(findTopic(sampleTopic));
});
