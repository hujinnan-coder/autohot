// Google News sitemap route against an isolated *_test database.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { tag } from "./setup.ts";
import { sql, closeDb } from "@aihot/backend/db";
import { publishArticle } from "@aihot/backend/publication/publish";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { isApiOwned } from "@aihot/contracts/http-policy";
import { ORIGINAL_NEWS } from "@aihot/site";
import { siteUrl } from "@aihot/backend/publication/links";
import { buildApp } from "../apps/api/src/app.ts";

const app = await buildApp();
const T = `gn-${tag()}`;
let pairId: string;
let loneId: string;
let originalId: string;
let ordinaryId: string;

async function makeReport(key: string) {
  const at = new Date(Date.now() - 10 * 60_000);
  const body = "完整的测试正文内容，供新闻站点地图验证使用。".repeat(30);
  const aid = (await upsertMaterial({
    sourceId: T, url: `https://example.org/original/${key}`, title: `${T} 报道 ${key}`,
    bodyText: body, bodyHtml: `<p>${body}</p>`, bodyStatus: "ok", via: "fetch", publishedAt: at, discoveredAt: at,
  })).articleId;
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, output)
    VALUES (${aid}, 1, 'rule', 'pass', 'new-car', ${`${T} 报道 ${key}`}, '测试摘要', 90, true, ${sql.json({ scope: "single" })})`;
  await publishArticle(aid, { releasedAt: at });
  return aid;
}

async function makeStory(name: string, count: number) {
  const publicId = randomUUID();
  const [s] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title, latest_at) VALUES (${publicId}, ${`${T} ${name}`}, now()) RETURNING id`;
  for (let i = 0; i < count; i++) {
    const aid = await makeReport(`${name}-${i}`);
    const [f] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`${T}-${name}-f${i}`}, ${s!.id}, ${`${T} 事实 ${i}`}) RETURNING id`;
    await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${f!.id}, ${aid}, 'report') ON CONFLICT DO NOTHING`;
    await sql`UPDATE publications SET story_id = ${s!.id} WHERE article_id = ${aid}`;
  }
  return publicId;
}

before(async () => {
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,site_fulltext,syndicate_fulltext)
    VALUES(${T}, ${`${T} source`}, 'rss', 'T1', 'editorial', true, true)`;
  pairId = await makeStory("双源事件", 2);
  loneId = await makeStory("单源事件", 1);
  originalId = await makeReport("本站原创");
  ordinaryId = await makeReport("普通转载");
  const [original] = await sql`SELECT published_at FROM publications WHERE article_id = ${originalId}`;
  ORIGINAL_NEWS.set(originalId, { sourceId: T, firstPublishedAt: original!.published_at.toISOString() });
});

after(async () => { ORIGINAL_NEWS.delete(originalId); await app.close(); await closeDb(); });

test("google-news.xml is API-owned, valid, and advertised from both robots.txt and the index", async () => {
  assert.equal(isApiOwned("/sitemaps/google-news.xml"), true);

  const res = await app.inject({ method: "GET", url: "/sitemaps/google-news.xml" });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers["content-type"] ?? "", /application\/xml/);
  const xml = res.body;
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9" xmlns:news="http:\/\/www\.google\.com\/schemas\/sitemap-news\/0\.9">\n/);
  assert.ok(xml.endsWith("</urlset>\n"));
  assert.equal(xml.match(/<url>/g)?.length, xml.match(/<\/url>/g)?.length);
  assert.equal(xml.match(/<news:news>/g)?.length, xml.match(/<\/news:news>/g)?.length);
  assert.equal(xml.match(/<news:title>/g)?.length, xml.match(/<\/news:title>/g)?.length);
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  assert.ok(!locs.includes(siteUrl(`/story/${pairId}`)), "an event page is a collection, even with multiple reports");
  assert.ok(!locs.includes(siteUrl(`/story/${loneId}`)), "noindex single-report event is excluded");
  assert.ok(!locs.includes(siteUrl(`/items/${ordinaryId}`)), "selection is not proof of original publication");
  assert.deepEqual(locs, [siteUrl(`/items/${originalId}`)]);
  assert.ok(xml.includes("<news:name>AUTOHOT</news:name>"));
  assert.ok(xml.includes("<news:language>zh</news:language>"));
  assert.ok(xml.includes(`${T} 报道 本站原创`));
  const notModified = await app.inject({ method: "GET", url: "/sitemaps/google-news.xml", headers: { "if-none-match": res.headers.etag! } });
  assert.equal(notModified.statusCode, 304);
  assert.equal(notModified.body, "");

  const robots = await app.inject({ method: "GET", url: "/robots.txt" });
  assert.equal(robots.statusCode, 200);
  assert.ok(robots.body.includes(`Sitemap: ${siteUrl("/sitemaps/google-news.xml")}`));

  const index = await app.inject({ method: "GET", url: "/sitemap.xml" });
  assert.equal(index.statusCode, 200);
  assert.equal(index.body.split(`<loc>${siteUrl("/sitemaps/google-news.xml")}</loc>`).length - 1, 1);
  assert.ok(!index.body.includes("markdown.xml"), "markdown catalog still out of the HTML index");
});
