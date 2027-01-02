// Backend SEO/GEO endpoints and SQL link hubs against an isolated *_test database:
// indexable-only neighbors, /md/ inline Markdown outside /api/ (gzip + 304 + canonical Link, source
// licensing respected), /llms-full.txt, llms.txt content links, robots.txt groups and bot crawl counters.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { after, before, test } from "node:test";
import { sql, closeDb } from "@aihot/backend/db";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { publishArticle } from "@aihot/backend/publication/publish";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { recentIndexableStories, storyNeighbors, topicStories } from "@aihot/backend/publication/link-hubs";
import { recordBotCrawls } from "@aihot/backend/operations/bot-crawls";
import { buildApp } from "../apps/api/src/app.ts";
import { trackBotRequest } from "../apps/web/app/lib/bot-stats.server.ts";

const app = await buildApp();
const T = `seogeo-${tag()}`;
const tagA = `${T}-tag-a`;
const sharedTag = `${T}-shared`;

async function makeReport(key: string, tags: string[], suffix: string) {
  const at = new Date(Date.now() - 10 * 60_000);
  const aid = (await upsertMaterial({
    sourceId: T, url: `https://example.org/original/${key}/${suffix}`, title: `${T} 报道 ${suffix}`,
    bodyText: "完整的测试正文内容，供内链与导出验证使用。".repeat(30), bodyStatus: "ok", via: "fetch", publishedAt: at, discoveredAt: at,
  })).articleId;
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, output)
    VALUES (${aid}, 1, 'rule', 'pass', 'new-car', ${`${T} 报道 ${suffix}`}, '测试摘要', 90, true, ${sql.json({ scope: "single" })})`;
  await publishArticle(aid, { releasedAt: at });
  await sql`UPDATE publications SET tags = ${tags}::text[] WHERE article_id = ${aid}`;
  return aid;
}

async function makeStory(name: string, count: number, tags: string[]) {
  const publicId = randomUUID();
  const [s] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title, latest_at) VALUES (${publicId}, ${`${T} ${name}`}, now()) RETURNING id`;
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const aid = await makeReport(name, tags, `${name}-${i}`);
    ids.push(aid);
    const [f] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`${T}-${name}-f${i}`}, ${s!.id}, ${`${T} 事实 ${i}`}) RETURNING id`;
    await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${f!.id}, ${aid}, 'report') ON CONFLICT DO NOTHING`;
    await sql`UPDATE publications SET story_id = ${s!.id} WHERE article_id = ${aid}`;
  }
  return { id: s!.id, publicId, ids };
}

let sA: { id: number; publicId: string; ids: string[] };
let sB: { id: number; publicId: string; ids: string[] };
let sThin: { id: number; publicId: string; ids: string[] };

before(async () => {
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,site_fulltext,syndicate_fulltext)
    VALUES(${T}, ${`${T} source`}, 'rss', 'T1', 'editorial', true, true)`;
  sA = await makeStory("事件A", 3, [tagA, sharedTag, "topic:company:byd"]);
  sB = await makeStory("事件B", 3, [sharedTag]);
  sThin = await makeStory("薄事件", 1, [sharedTag]);

  const entry = { itemId: sA.ids[0], title: `${T} 报道`, summary: "测试摘要" };
  await sql`INSERT INTO reports (kind, key, window_start, window_end, content, generated_at)
    VALUES ('daily', '2097-05-20', now() - interval '1 day', now(), ${sql.json({ sections: [{ label: "新车", items: [entry] }], flashes: [] })}, now())`;
  await sql`INSERT INTO reports (kind, key, window_start, window_end, content, generated_at)
    VALUES ('weekly', '2097-W21', now() - interval '7 days', now(), ${sql.json({ overview: "本周总述测试", themes: [{ heading: "电动化主题", summary: "板块导读", storyRefs: [{ itemId: sA.ids[0], storyId: sA.publicId, title: `${T} 周度条目`, summary: "周度摘要" }] }] })}, now())`;
  await sql`INSERT INTO reports (kind, key, window_start, window_end, content, generated_at)
    VALUES ('monthly', '2097-05', now() - interval '30 days', now(), ${sql.json({ overview: "本月总述测试", themes: [{ heading: "智能驾驶主题", storyRefs: [{ itemId: sA.ids[0], storyId: sA.publicId, title: `${T} 月度条目`, summary: "月度摘要" }] }] })}, now())`;
});

after(async () => { await app.close(); await stopBoss(); await closeDb(); });

test("link hubs return only indexable stories and never the story itself or single-report pages", async () => {
  // The same article cited by two facts is still only one public report.
  const [duplicate] = await sql`INSERT INTO facts (public_id, story_id, title)
    VALUES (${T + "-duplicate"}, ${sThin.id}, '第二个事实') RETURNING id`;
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${duplicate.id}, ${sThin.ids[0]!}, 'report')`;
  const { value: neighbors } = await storyNeighbors(sA.id, 10);
  const ids = neighbors.map((n) => n.publicId);
  assert.ok(ids.includes(sB.publicId), "tag-sharing multi-report neighbor linked");
  assert.ok(!ids.includes(sThin.publicId), "thin 1-report story excluded from neighbors");
  assert.ok(!ids.includes(sA.publicId), "story never links to itself");

  const { value: recent } = await recentIndexableStories(30);
  assert.ok(recent.some((r) => r.publicId === sA.publicId));
  assert.ok(!recent.some((r) => r.publicId === sThin.publicId));

  // Topic tags: tagA is a real tag string only if TOPICS includes it; non-existent topic returns [].
  assert.deepEqual((await topicStories("no-such-topic-slug-xyz")).value, []);
});

test("model hubs require a browsable report about that model, not just the brand tag", async () => {
  const model = await makeStory("问界 M7", 3, ["entity:aito"]);
  await sql`UPDATE publications SET selected = false, title = '问界 M7 新版' WHERE article_id = ${model.ids[0]!}`;
  await sql`UPDATE publications SET title = '问界 M8 发布', visibility = 'withdrawn' WHERE article_id = ${model.ids[1]!}`;
  const exact = (await topicStories("aito-m7")).value;
  assert.deepEqual(exact.map(s => [s.publicId, s.modelMatch]), [[model.publicId, true]]);
  const related = (await topicStories("aito-m8")).value;
  assert.deepEqual(related.map(s => [s.publicId, s.modelMatch]), [[model.publicId, false]], "a withdrawn report cannot turn a brand link into a model link");
});

test("story neighbors HTTP endpoint and robots.txt serve indexable-only links and safe crawler rules", async () => {
  const r = await app.inject({ method: "GET", url: `/api/site/story-hubs/neighbors/${sA.publicId}`, headers: { "accept-encoding": "gzip" } });
  assert.equal(r.statusCode, 200);
  const body = r.headers["content-encoding"] === "gzip" ? JSON.parse(gunzipSync(r.rawPayload).toString("utf8")) : r.json();
  assert.ok(body.items.some((x: { publicId: string }) => x.publicId === sB.publicId));
  assert.ok(!body.items.some((x: { publicId: string }) => x.publicId === sThin.publicId));

  const hub = await app.inject({ method: "GET", url: "/api/site/story-hubs/recent" });
  assert.equal(hub.statusCode, 200);
  assert.ok(Array.isArray(hub.json().items) && Array.isArray(hub.json().topics));

  const robots = await app.inject({ method: "GET", url: "/robots.txt" });
  assert.equal(robots.statusCode, 200);
  const text = robots.body;
  assert.match(text, /Sitemap: https?:\/\/[^\s]+\/sitemap\.xml/);
  assert.match(text, /Allow: \/md\//);
  assert.match(text, /User-agent: OAI-SearchBot/);
  assert.match(text, /User-agent: Baiduspider/);
  // Every bot-specific group must keep the private path disallows.
  const groups = text.split(/\n\s*\n/).filter((g) => g.trim().startsWith("User-agent:"));
  assert.ok(groups.length >= 10, "multiple explicit bot groups present");
  for (const g of groups) {
    if (/^Disallow: \/$/m.test(g)) {
      assert.doesNotMatch(g, /^Allow:/m, "training-only agents have no exceptions");
      continue;
    }
    assert.ok(g.includes("Disallow: /admin/"), `group missing /admin/: ${g.slice(0, 40)}`);
    assert.ok(g.includes("Disallow: /api/"), `group missing /api/: ${g.slice(0, 40)}`);
    assert.ok(g.includes("Disallow: /more"), `group missing /more: ${g.slice(0, 40)}`);
  }
});

test("/md/ story, daily, item and hot serve inline Markdown with canonical Link, gzip and 304, and llms files link them", async () => {
  // /md/story/:publicId
  const md = await app.inject({ method: "GET", url: `/md/story/${sA.publicId}`, headers: { "accept-encoding": "gzip" } });
  assert.equal(md.statusCode, 200);
  assert.match(String(md.headers["content-type"]), /text\/markdown/);
  assert.equal(md.headers["content-disposition"], undefined, "inline Markdown has no attachment disposition");
  assert.match(String(md.headers.link), new RegExp(`/story/${sA.publicId}>; rel="canonical"`));
  assert.ok(md.headers.etag);
  const plain = md.headers["content-encoding"] === "gzip" ? gunzipSync(md.rawPayload).toString("utf8") : md.body;
  assert.ok(plain.includes("原文出处") && plain.includes(`https://example.org/original/${encodeURIComponent("事件A")}/`), "original source URLs included");

  const cond = await app.inject({ method: "GET", url: `/md/story/${sA.publicId}`, headers: { "if-none-match": String(md.headers.etag) } });
  assert.equal(cond.statusCode, 304);
  assert.equal(cond.rawPayload.length, 0);

  // /md/daily/:key
  const daily = await app.inject({ method: "GET", url: "/md/daily/2097-05-20" });
  assert.equal(daily.statusCode, 200);
  assert.match(daily.body, /日报/);
  assert.match(String(daily.headers.link), /<[^>]+\/daily\/2097-05-20>; rel="canonical"/);

  // /md/items/:id and /md/hot and robots-disallowed /api/ independence
  for (const [kind, key, marker] of [["weekly", "2097-W21", "周报"], ["monthly", "2097-05", "月报"]] as const) {
    const r = await app.inject({ method: "GET", url: `/md/${kind}/${key}` });
    assert.equal(r.statusCode, 200, `${kind} markdown status`);
    assert.match(String(r.headers["content-type"]), /text\/markdown/);
    assert.equal(r.headers["content-disposition"], undefined);
    assert.ok(r.body.includes(marker) && r.body.includes("总述"), `${kind} renders overview`);
    assert.match(String(r.headers.link), new RegExp(`/${kind}/${key}>; rel="canonical"`));
    const bad = await app.inject({ method: "GET", url: `/md/${kind}/not-a-period` });
    assert.equal(bad.statusCode, 404);
  }

  const item = await app.inject({ method: "GET", url: `/md/items/${sA.ids[0]}` });
  assert.equal(item.statusCode, 200);
  assert.equal(item.headers["content-disposition"], undefined);

  const hot = await app.inject({ method: "GET", url: "/md/hot" });
  assert.ok([200, 404].includes(hot.statusCode)); // depends on whether shared DB has current hot entries
  if (hot.statusCode === 200) assert.match(String(hot.headers["content-type"]), /text\/markdown/);

  const full = await app.inject({ method: "GET", url: "/llms-full.txt", headers: { "accept-encoding": "gzip" } });
  assert.equal(full.statusCode, 200);
  assert.match(String(full.headers["content-type"]), /text\/plain/);
  const fullText = full.headers["content-encoding"] === "gzip" ? gunzipSync(full.rawPayload).toString("utf8") : full.body;
  assert.ok(fullText.includes("llms.txt") || fullText.includes("/md/story/"));

  const llms = await app.inject({ method: "GET", url: "/llms.txt" });
  assert.equal(llms.statusCode, 200);
  assert.ok(llms.body.includes("/md/story/"), "llms.txt lists direct Markdown story URLs");
  assert.ok(llms.body.includes("/llms-full.txt"), "llms.txt links llms-full.txt");
  assert.ok(llms.body.includes("/md/daily/"), "llms.txt links latest daily Markdown");
  assert.ok(llms.body.includes("/md/weekly/2097-W21"), "llms.txt links latest weekly Markdown");
  assert.ok(llms.body.includes("/md/monthly/2097-05"), "llms.txt links latest monthly Markdown");

  // /md/ and /llms-full.txt must be proxied by web (isApiOwned), not handled by React Router HTML routes.
  const { isApiOwned } = await import("@aihot/contracts/http-policy");
  assert.equal(isApiOwned("/md/story/abc"), true);
  assert.equal(isApiOwned("/llms-full.txt"), true);
});

test("bot crawl counter aggregates known labels and drops unknown labels or PII fields", async () => {
  const beforeRes = await sql<{ value: Record<string, Record<string, { hits: number }>> }[]>`SELECT value FROM settings WHERE key = 'seo.bot-crawls'`;
  const day = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
  const prior = beforeRes[0]?.value?.[day]?.["OAI-SearchBot"]?.hits ?? 0;
  const res = await recordBotCrawls({ "OAI-SearchBot": { hits: 7, sitemap: 2, md: 1 }, EvilBot: { hits: 999 }, GPTBot: { hits: 3, extra: "bad" } });
  assert.equal(res.accepted, 2);
  const [row] = await sql<{ value: Record<string, Record<string, { hits: number; sitemap: number; md: number }>> }[]>`SELECT value FROM settings WHERE key = 'seo.bot-crawls'`;
  assert.equal(row!.value[day]!["OAI-SearchBot"]!.hits, prior + 7);
  assert.equal(row!.value[day]!["OAI-SearchBot"]!.sitemap! >= 2, true);
  assert.ok(!("EvilBot" in row!.value[day]!));
});

test("Claude search requests reach the crawl counter as aggregate counts only", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let batch: unknown;
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    batch = JSON.parse(String(options.body));
    return new Response(null, { status: 204 });
  });
  const ua = "Mozilla/5.0 (compatible; Claude-SearchBot/1.0; +https://anthropic.com)";
  trackBotRequest("GET", "/md/items/example-id", ua);
  trackBotRequest("HEAD", "/sitemap.xml", ua);
  trackBotRequest("POST", "/md/hot", ua);
  t.mock.timers.tick(60_000);
  assert.deepEqual(batch, { "Claude-SearchBot": { hits: 2, sitemap: 1, md: 1 } });
  assert.deepEqual(await recordBotCrawls(batch), { accepted: 1 });
});

test("neighbor refresh keeps its old deadline and removes a withdrawn article before serving expired links", async (t) => {
  const tag = T + "-expire";
  const a = await makeStory("from", 2, [tag]);
  const b = await makeStory("into", 2, [tag]);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const initial = await storyNeighbors(a.id);
  assert.deepEqual(initial.value.map(s => s.publicId), [b.publicId]);
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${b.ids[0]!}`;
  t.mock.timers.tick(initial.expiresAt - Date.now() - 5_000);
  const [first, second] = await Promise.all([storyNeighbors(a.id), storyNeighbors(a.id)]);
  assert.equal(first.expiresAt, initial.expiresAt);
  assert.equal(second.expiresAt, initial.expiresAt);
  t.mock.timers.tick(5_001);
  assert.deepEqual((await storyNeighbors(a.id)).value, []);
});
