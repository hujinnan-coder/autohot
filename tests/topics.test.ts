// Topic pages: which articles a topic takes, and their counts.
// Written before the code, from the ways it can go wrong:
// - a company topic takes an article about another company that only mentions it (several subjects,
//   its name nowhere in the title), or drops one about it whose title names it in English, in another
//   case, next to Chinese text, or only by a product (it is the article's only subject);
// - a Latin name matches inside another word ("Smartphone" is not smart); a headline naming a company
//   that is not a subject of the article gets in;
// - a technical-direction topic stops taking its tags;
// - withdrawn or not yet released articles appear in a list or a count;
// - an article or story page names a topic its reports do not belong to;
// - an article page cannot tell which of its tags are a topic's own, so they link to filtered lists;
// - a topic without content has no page, or an unknown slug or a page past the end has one.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { installModules } from "@aihot/backend/modules";
import { publishArticle } from "@aihot/backend/publication/publish";
import { TOPICS, TOPIC_PAGE_SIZE, loadFollowingItems, loadTopicPage, loadTopicReports, listTopicSummaries, topicPageCounts, topicsOfStory } from "@aihot/backend/publication/topics";
import type { FollowingFeed } from "@aihot/following/feed";
import type { FeedItemSummary } from "@aihot/contracts/site";
import { SERVER_MODULES } from "@aihot/site/modules/server";
import { buildApp } from "../apps/api/src/app.ts";

const T = tag();
const OFFICIAL = `test-topics-official-${T}`;
const MEDIA = `test-topics-media-${T}`;
installModules(SERVER_MODULES);
const app = await buildApp();

after(async () => {
  await app.close();
  await stopBoss();
  await closeDb();
});

let n = 0;
interface Report {
  source?: string;
  at: Date;
  title: string;
  originalTitle?: string;
  subjects?: string[];
  tags?: string[];
  score?: number;
  selected?: boolean;
  fact?: number;
  category?: string;
}

/** A published report; `fact` links it to a fact before publishing, as grouping would. */
async function report(r: Report): Promise<string> {
  n += 1;
  const { articleId } = await upsertMaterial({
    sourceId: r.source ?? MEDIA, url: `https://example.com/topics-${T}-${n}`, title: r.originalTitle ?? r.title, bodyText: "body", bodyHtml: "<p>body</p>", bodyStatus: "ok", via: "fetch", publishedAt: r.at,
  });
  await sql`UPDATE articles SET discovered_at = ${r.at}, timeline_at = ${r.at}, grouped_at = now() WHERE id = ${articleId}`;
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, subjects, tags)
            VALUES (${articleId}, 1, 'rule', 'pass', ${r.category ?? "new-car"}, ${r.title}, ${`摘要 ${n}`}, ${r.score ?? 80}, ${r.selected ?? true}, ${r.subjects ?? []}, ${[r.category === "tech" ? "技术发布" : r.category === "paper" ? "财报/业绩" : r.category === "tip" ? "评测/体验" : r.category === "industry" ? "行业动态" : r.category === "opinion" ? "观点/访谈" : "新车上市", ...(r.tags ?? [])]})`;
  if (r.fact) await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${r.fact}, ${articleId}, 'report')`;
  await publishArticle(articleId, { releasedAt: new Date(r.at.getTime() + 60_000) });
  return articleId;
}

async function story(title: string): Promise<{ id: number; publicId: string }> {
  const publicId = randomUUID();
  const [s] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title, first_report_at, latest_at) VALUES (${publicId}, ${title}, now(), now()) RETURNING id`;
  return { id: s!.id, publicId };
}

async function fact(storyId: number | null, title: string): Promise<number> {
  const [f] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`f-${T}-${randomUUID()}`}, ${storyId}, ${title}) RETURNING id`;
  return f!.id;
}

const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000);
const ids = (items: Array<{ id: string }>) => items.map((i) => i.id);
const page = async (slug: string, p = 1) => {
  const data = await loadTopicPage(slug, p, new Date());
  assert.ok(data, `${slug} page ${p}`);
  return data;
};
/** Every card of a topic, over all its pages. */
async function members(slug: string): Promise<string[]> {
  const first = await page(slug);
  const out = ids(first.items);
  for (let p = 2; p <= first.pageCount; p++) out.push(...ids((await page(slug, p)).items));
  return out;
}

const orderedFollowingIds: string[] = [];
let sharedFollowingId: string;
const pagedFollowingIds: string[] = [];
before(async () => {
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at) VALUES
    (${OFFICIAL}, 'Official', 'rss', 'T1', 'editorial', '2100-01-01'),
    (${MEDIA}, 'Media', 'rss', 'T2', 'editorial', '2100-01-01')`;

  // Include non-selected reports in overlapping topics and on both sides of the page boundary.
  for (const [i, brand] of ["bmw", "volvo", "bmw", "volvo"].entries()) {
    orderedFollowingIds.push(await report({ at: hoursAgo(2 + i), title: `${brand} 发布新车型 ${i} ${T}`, subjects: [brand] }));
  }
  sharedFollowingId = await report({ at: hoursAgo(2.5), title: `吉利和极氪发布联合公告 ${T}`, subjects: ["geely", "zeekr"], selected: false });
  for (let i = 0; i <= TOPIC_PAGE_SIZE; i++) {
    pagedFollowingIds.push(await report({ at: hoursAgo(2 + i), title: `比亚迪发布新车型 ${i} ${T}`, subjects: ["byd"], selected: i === 1 }));
  }
});

test("a company topic takes the articles about it, not the ones that only mention it", async () => {
  const about = await report({ at: hoursAgo(30), title: `FSD 推出新版本 ${T}`, subjects: ["tesla"] });
  const product = await report({ at: hoursAgo(31), title: `Model Y 新版上市 ${T}`, subjects: ["tesla"] });
  const english = await report({ at: hoursAgo(32), title: `新车上市 ${T}`, originalTitle: `Tesla launches a car ${T}`, subjects: ["tesla", "nio"] });
  const subpoena = await report({ at: hoursAgo(33), title: `加州检察长向 NIO 发出传票 ${T}`, subjects: ["nio", "tesla", "catl"] });
  const lowerCase = await report({ at: hoursAgo(34), title: `nio 公布新的安全框架 ${T}`, subjects: ["nio", "tesla"] });
  const pact = await report({ at: hoursAgo(35), title: `二十余家科技公司签署安全协议 ${T}`, subjects: ["nio", "tesla", "nissan"] });
  const metadata = await report({ at: hoursAgo(36), title: `Smartphone 标准发布，NIO 参与 ${T}`, subjects: ["smart", "nio"] });
  const adjacent = await report({ at: hoursAgo(37), title: `发布smart的新车 ${T}`, subjects: ["smart", "nio"] });
  const headline = await report({ at: hoursAgo(38), title: `Tesla 被一篇盘点提到 ${T}`, subjects: ["nissan"] });
  const agent = await report({ at: hoursAgo(39), title: `智能体框架发布 ${T}`, tags: ["智能驾驶"] });

  const tesla = await members("tesla");
  for (const id of [about, product, english]) assert.ok(tesla.includes(id), "about Tesla");
  for (const id of [subpoena, lowerCase, pact, headline]) assert.ok(!tesla.includes(id), "only mentions Tesla");
  const nio = await members("nio");
  for (const id of [subpoena, lowerCase, metadata]) assert.ok(nio.includes(id), "about NIO");
  for (const id of [english, pact]) assert.ok(!nio.includes(id), "only mentions NIO");
  const smart = await members("smart");
  assert.ok(smart.includes(adjacent), "smart next to Chinese text");
  assert.ok(!smart.includes(metadata), "Smartphone is not smart");
  assert.ok((await members("smart-driving")).includes(agent), "a technical direction takes its tag");

  // The article page names the topics it belongs to.
  const topicsOf = async (id: string) => {
    const res = await app.inject({ method: "GET", url: `/api/site/items/${id}` });
    return (JSON.parse(res.body) as { topics: Array<{ slug: string }> }).topics.map((t) => t.slug);
  };
  assert.deepEqual(await topicsOf(about), ["tesla", "launches"]);
  assert.deepEqual(await topicsOf(subpoena), ["nio", "launches"]);
  assert.deepEqual(await topicsOf(pact), ["launches"]);
  assert.deepEqual(await topicsOf(agent), ["smart-driving", "launches"]);
});

test("an article page says which of its tags are a topic's own", async () => {
  // A direction's or a form's tags, and the tag cards show for a company (its subject tag is never shown).
  const id = await report({ at: hoursAgo(3), title: `Tesla 开放智驾合作 ${T}`, subjects: ["tesla", "nio"], tags: ["智能驾驶", "合作/供应", "特斯拉", "蔚来", "框架"] });
  const res = await app.inject({ method: "GET", url: `/api/site/items/${id}` });
  const body = JSON.parse(res.body) as { tags: string[]; tagTopics: Record<string, string>; topics: Array<{ slug: string }> };
  assert.deepEqual(body.tags, ["新车上市", "智能驾驶", "合作/供应", "特斯拉", "蔚来", "框架"]);
  assert.deepEqual(body.tagTopics, { "新车上市": "launches", "智能驾驶": "smart-driving", "合作/供应": "partnerships", "特斯拉": "tesla", "蔚来": "nio" });
  // The company its title does not name is a topic of the tag, not of the article.
  assert.deepEqual(body.topics.map((t) => t.slug), ["tesla", "smart-driving", "launches", "partnerships"]);
});

test("renaming a company topic keeps its old full name usable for search", async () => {
  const id = await report({at: hoursAgo(2), title: `欧萌达 新模型上线 ${T}`, subjects: ['omoda'], selected: false});
  for (const query of ['欧萌达 / 捷酷', '捷酷 / 欧萌达']) {
    const res = await app.inject({method: 'GET', url: `/api/site/pool?q=${encodeURIComponent(query)}`});
    assert.equal(res.statusCode, 200);
    assert.ok(ids(JSON.parse(res.body).items).includes(id), 'full company names must still find subject-tagged reports');
  }
});

test("a story page names the topics of its reports", async () => {
  const launch = await story(`智能体框架 V2 发布 ${T}`);
  await report({ source: OFFICIAL, at: hoursAgo(26), title: `智能体框架 V2 发布 ${T}`, tags: ["智能驾驶"], fact: await fact(launch.id, "发布 V2") });
  assert.deepEqual(await topicsOfStory(launch.id), [{ slug: "smart-driving", name: "智能驾驶" }, { slug: "launches", name: "新车上市" }]);
});

test("topics and following group by current fact evidence, never by story or selection", async () => {
  const launch = await story("问界新车上市与交付");
  const sale = await fact(launch.id, "公布售价");
  const delivery = await fact(launch.id, "启动交付");
  const add = (hours: number, title: string, fact?: number, selected = false) =>
    report({ title, subjects: ["aito"], at: hoursAgo(hours), fact, selected });
  const latest = await add(2, "问界 M7 公布售价", sale);
  const next = await add(3, "问界 M7 启动交付", delivery);
  const other = await add(4, "问界 M7 首批交车", delivery);
  const alone = await add(5, "问界 M7 周报");
  const composite = await add(6, "问界 M7 等多款新车盘点", sale);
  const earlier = await add(30, "问界 M7 上市价格公布", sale, true);
  await sql`UPDATE analyses SET output = '{"scope":"composite"}'::jsonb WHERE article_id = ${composite}`;
  const links = (items: FeedItemSummary[]) => items.map(i => [i.id, i.sameFactAs]);
  const expected = [[latest, undefined], [next, undefined], [other, next], [alone, undefined], [composite, undefined], [earlier, latest]];
  const data = await page("aito-m7");
  assert.equal(data.topic.total, 6);
  assert.equal(data.items[0]?.selected, false);
  assert.equal(data.cardCount, 4);
  assert.deepEqual(ids(data.items), [latest, next, alone, composite]);
  assert.deepEqual(data.additionalReports, {
    [latest]: { count: 1, hasSelected: true }, [next]: { count: 1, hasSelected: false },
  });
  const expand = (id: string) => app.inject(`/api/site/topics/aito-m7/reports?lead=${id}`);
  assert.deepEqual(ids((await expand(latest)).json().items), [earlier]);
  assert.deepEqual(ids((await expand(next)).json().items), [other]);
  assert.equal((await app.inject(`/api/site/topics/aito-m7/reports?lead=${latest}&after=${next}`)).statusCode, 404);
  assert.deepEqual(links((await loadFollowingItems(["aito", "aito-m7"], 1)).items), expected);
  await sql`UPDATE fact_articles SET role = 'mention' WHERE article_id = ${other}`;
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${latest}`;
  const remaining = (await page("aito-m7")).items;
  assert.equal((await expand(latest)).statusCode, 404);
  assert.equal((await expand(next)).statusCode, 404);
  assert.deepEqual(ids(remaining), [next, other, alone, composite, earlier]);
  assert.ok(remaining.every(i => !i.sameFactAs), "neither a mention nor a withdrawn lead can fold other reports");
});

test("topic pagination counts facts before slicing, even with tied timestamps and more than a page of repeats", async () => {
  const launch = await fact(null, "问界 M8 上市");
  const add = (at: Date, title: string, fact?: number, score = 80) =>
    report({ at, title, subjects: ["aito"], selected: false, fact, score });
  const lead = await add(hoursAgo(2), "问界 M8 上市", launch);
  const tied = hoursAgo(48);
  const others = [], singles = [];
  for (let i = 0; i < 22; i++) others.push(await add(tied, `问界 M8 上市报道 ${i}`, launch));
  for (let i = 0; i < 20; i++) singles.push(await add(hoursAgo(3 + i), `问界 M8 进展 ${i}`));
  await add(hoursAgo(4), "问界 M8 低分稿", launch, 1);
  await add(hoursAgo(5), "问界品牌快讯", launch);
  const first = await page("aito-m8");
  assert.deepEqual([first.topic.total, first.cardCount, first.pageCount, first.items.length], [43, 21, 2, 20]);
  assert.deepEqual([...ids(first.items), ...ids((await page("aito-m8", 2)).items)], [lead, ...singles]);
  assert.equal(await loadTopicPage("aito-m8", 3), null);
  assert.equal(first.additionalReports[lead]?.count, 22);
  const discovery = async () => (await topicPageCounts(new Date(), true)).find(t => t.slug === "aito-m8")!;
  const before = await discovery();
  assert.equal(before.pages, 2);
  const path = `/api/site/topics/aito-m8/reports?lead=${lead}`;
  const a = (await app.inject(path)).json();
  assert.equal(a.items.length, 20);
  const b = (await app.inject(`${path}&after=${a.nextCursor}`)).json();
  assert.equal(b.nextCursor, null);
  assert.deepEqual([...ids(a.items), ...ids(b.items)], others.sort().reverse());
  await sql`UPDATE fact_articles SET role = 'mention' WHERE article_id = ${others[0]!}`;
  assert.notEqual((await discovery()).revision, before.revision);
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${lead}`;
  assert.equal((await app.inject(path)).statusCode, 404);
  assert.deepEqual(ids((await page("aito-m8", 2)).items), others.slice(0, 2));
});

test("a mixed headline cannot bridge launch, order results and deliveries; expansion uses the corrected boundary", async () => {
  const model = "xiaomi-yu7";
  const sale = await fact(null, "上市");
  const orders = await fact(null, "公布大定");
  const add = (h: number, title: string, fact?: number) =>
    report({ at: hoursAgo(h), title: "小米 YU7 " + title, subjects: ["xiaomi"], selected: false, fact });
  const priced = await add(18, "正式上市，售价 25.35 万元起", sale);
  const opened = await add(17, "上市，25.35 万元起并开启大定", sale);
  const duplicate = await add(16, "上市，起售价25.35万元", await fact(null, "公布价格"));
  const result = await add(15, "上市首小时大定突破 6,000 台", orders);
  const mixed = await add(14, "上市，售价25.35万元起，1小时获超6000张大定单", sale);
  const later = await add(13, "上市24小时大定突破6万台", sale);
  const next = await add(12, "24 小时大定达 60000 辆", sale);
  const locked = await add(11, "24 小时锁单达 60000 辆", sale);
  const early = await add(10, "开启预售，预售价25.35万元起");
  const extra = await add(9, "正式上市，售价25.35万元起");
  const first = await add(8, "开启全国大规模交付", await fact(null, "首批交付"));
  const buyer = await add(7, "首批交付，车主提车", await fact(null, "交车仪式"));
  const future = await add(6, "将于下月开启全国大规模交付");
  const review = await add(5, "上市，售价25.35万元起，独立试驾");
  const time = new Date();
  const page = (await loadTopicPage(model, 1, time))!;
  assert.equal(page.topic.total, 14);
  assert.deepEqual(ids(page.items), [review, future, buyer, extra, early, locked, next, mixed]);
  const other = async (lead: string) => ids((await loadTopicReports(model, lead, undefined, time))!.items);
  assert.deepEqual(await other(extra), [duplicate, opened, priced]);
  assert.deepEqual(await other(mixed), [result]);
  assert.deepEqual(await other(next), [later]);
  assert.deepEqual(await other(buyer), [first]);
  assert.equal(await loadTopicReports(model, mixed, opened, time), null);
  const followed = await loadFollowingItems(["xiaomi", model], 1, time);
  assert.equal(followed.items.find(i => i.id === result)?.sameFactAs, mixed);
  assert.equal(followed.items.find(i => i.id === opened)?.sameFactAs, extra);
  assert.equal((await sql`SELECT fact_id FROM publications WHERE article_id = ${mixed}`)[0]!.fact_id, sale);
});

test("exact duplicate evidence respects human decisions, mentions, roundups, model and date boundaries", async () => {
  const title = "小鹏 G9L 开启预售，预售价 23.99 万元起";
  const add = (h: number, fact?: number, text = title) =>
    report({ title: text, at: hoursAgo(h), selected: false, subjects: ["xpeng"], fact });
  const older = await add(30 * 24);
  const explicit = await add(20);
  await sql`INSERT INTO grouping_overrides (article_id) VALUES (${explicit})`;
  const manual = await add(19, await fact(null, "人工归属"));
  await sql`UPDATE fact_articles SET manual = true WHERE article_id = ${manual}`;
  const mention = await add(18, await fact(null, "仅提及"));
  await sql`UPDATE fact_articles SET role = 'mention' WHERE article_id = ${mention}`;
  const composite = await add(17);
  await sql`UPDATE analyses SET output = '{"scope":"composite"}'::jsonb WHERE article_id = ${composite}`;
  const otherYear = await add(16, undefined, "2028款" + title);
  const a = await add(15);
  const b = await add(14);
  const now = new Date();
  const data = (await loadTopicPage("xpeng-g9l", 1, now))!;
  assert.deepEqual(ids(data.items), [b, otherYear, composite, mention, manual, explicit, older]);
  assert.deepEqual(ids((await loadTopicReports("xpeng-g9l", b, undefined, now))!.items), [a]);
  await sql`UPDATE publications SET visibility='withdrawn' WHERE article_id = ${b}`;
  assert.equal(await loadTopicReports("xpeng-g9l", b, undefined, now), null);
  assert.equal((await loadTopicPage("xpeng-g9l", 1, now))!.items[0]!.id, a);
});

test("a number has to belong to the model and metric; neither a company total nor a sibling model can supply it", async () => {
  const sales = await fact(null, "公司与车型数据");
  const add = (h: number, title: string, group?: number) =>
    report({ title, at: hoursAgo(h), subjects: ["li-auto"], selected: false, fact: group });
  const a = await add(10, "理想 i6 累计交付超 12 万台", sales);
  const b = await add(9, "理想i6累计交付120000辆", sales);
  const brand = await add(8, "理想i6发布会，理想累计交付12万辆", sales);
  const sold = await add(7, "理想i6累计销量突破12万辆", sales);
  const other = await add(6, "理想i6首月交付破两万，理想L6累计交付12万辆");
  const review = await add(5, "试驾理想i6，理想i6累计交付超12万辆");
  const more = await add(4, "理想i6累计交付超13万辆", sales);
  const data = await page("li-auto-i6");
  assert.deepEqual(ids(data.items), [more, review, other, sold, brand, b]);
  assert.deepEqual(ids((await loadTopicReports("li-auto-i6", b, undefined, new Date()))!.items), [a]);
});

test("withdrawn articles stay out of lists and counts", async () => {
  const kept = await report({ at: hoursAgo(5), title: `雷克萨斯 发布新模型 ${T}`, subjects: ["lexus"], selected: false });
  const withdrawn = await report({ at: hoursAgo(4), title: `雷克萨斯 撤回的消息 ${T}`, subjects: ["lexus"], selected: false });
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${withdrawn}`;

  const data = await page("lexus");
  assert.deepEqual(ids(data.items), [kept]);
  assert.equal(data.topic.total, 1);
  const summary = (await listTopicSummaries()).topics.find((t) => t.slug === "lexus")!;
  assert.equal(summary.latest?.title, `雷克萨斯 发布新模型 ${T}`, "the index shows the newest public article");
});

test("the directory, archive and brand group count the reports readers can browse", async () => {
  const directory = (await listTopicSummaries()).topics;
  const brand = directory.find((t) => t.slug === "byd")!;
  assert.equal(brand.total, pagedFollowingIds.length);
  assert.equal(brand.recent, pagedFollowingIds.length);
  assert.equal(brand.indexable, true);
  const first = await page("byd");
  assert.equal(first.pageCount, 2);
  assert.equal(first.items[0]!.selected, false);
  assert.equal(first.items[1]!.selected, true);
  assert.equal(brand.latest?.title, first.items[0]!.title);
  const second = await page("byd", 2);
  assert.deepEqual(second.topic.latest, brand.latest);
  assert.deepEqual([...ids(first.items), ...ids(second.items)], pagedFollowingIds);
  assert.equal(await loadTopicPage("byd", 3, new Date()), null);
  const group = await page("geely-group");
  assert.equal(group.topic.total, group.items.length, "both brands hit the group but only count once");
  assert.equal(ids(group.items).filter((id) => id === sharedFollowingId).length, 1);
});

test("every topic has a page; unknown topics and pages past the end have none", async () => {
  const empty = await page("maserati");
  assert.equal(empty.topic.indexable, false, "a topic without content is not indexed");
  assert.deepEqual(empty.items, []);
  assert.equal(await loadTopicPage("not-a-topic", 1, new Date()), null);
  assert.equal(await loadTopicPage("maserati", 2, new Date()), null);
  const index = await app.inject({ method: "GET", url: "/api/site/topics" });
  const detail = await app.inject({ method: "GET", url: "/api/site/topics/maserati" });
  for (const response of [index, detail]) {
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["cache-control"], "public, max-age=60, s-maxage=60");
    assert.match(String(response.headers["x-accel-expires"]), /^@\d+$/);
  }
  const body = JSON.parse(index.body) as { groups: Array<{ key: string }>; topics: Array<{ slug: string }> };
  assert.deepEqual(body.groups.map((g) => g.key), ["company", "model", "field", "genre"]);
  assert.deepEqual(body.topics.map((t) => t.slug).sort(), TOPICS.map((t) => t.slug).sort(), "the index lists every topic");
});

const followingFeed = (slugs: string[], pages = 1) => app.inject({
  url: `/api/site/following/feed?slugs=${encodeURIComponent(slugs.join(","))}&pages=${pages}`,
});

test("following combines two topics and orders their items by descending timeline time", async () => {
  const res = await followingFeed(["bmw", "volvo"]);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["cache-control"], "public, max-age=30, s-maxage=30");
  assert.equal(res.headers.etag, undefined);
  const body = res.json<FollowingFeed>();
  assert.deepEqual(ids(body.items), orderedFollowingIds);
  assert.equal(body.served, 2);
});

test("following returns one copy of a report from two topics", async () => {
  for (const slug of ["geely", "zeekr"]) assert.deepEqual(ids((await page(slug)).items), [sharedFollowingId]);
  const res = await followingFeed(["geely", "zeekr"]);
  assert.equal(res.statusCode, 200);
  const body = res.json<FollowingFeed>();
  assert.equal(body.served, 2);
  assert.deepEqual(ids(body.items), [sharedFollowingId]);
});

test("following paginates each topic and keeps topics with fewer pages", async () => {
  const first = await followingFeed(["byd", "bmw"]);
  assert.equal(first.statusCode, 200);
  assert.equal(first.json<FollowingFeed>().hasMore, true);
  assert.ok(!ids(first.json<FollowingFeed>().items).includes(pagedFollowingIds.at(-1)!));

  const second = await followingFeed(["byd", "bmw"], 2);
  assert.equal(second.statusCode, 200);
  const body = second.json<FollowingFeed>();
  assert.equal(body.hasMore, false);
  assert.equal(body.served, 2);
  assert.deepEqual(ids(body.items).sort(), [...pagedFollowingIds, ...orderedFollowingIds.filter((_, i) => i % 2 === 0)].sort());
});

test("following's batched read returns the same items as merging individual topic pages", async () => {
  const slugs = ["geely", "zeekr", "byd", "maserati"];
  const pages = 2;
  const now = new Date();
  const oldItems = new Map<string, FeedItemSummary>();
  for (const slug of slugs) {
    for (let p = 1; p <= pages; p++) {
      const topicPage = await loadTopicPage(slug, p, now);
      for (const item of topicPage?.items ?? []) oldItems.set(item.id, item);
    }
  }
  const expected = ids([...oldItems.values()].sort((a, b) => b.timelineAt.localeCompare(a.timelineAt)));
  assert.ok(expected.includes(sharedFollowingId) && expected.includes(pagedFollowingIds.at(-1)!));
  assert.deepEqual(ids((await loadFollowingItems(slugs, pages, now)).items), expected);
});

test("following accepts 30 topics and rejects 31", async () => {
  const slugs = TOPICS.slice(0, 31).map(topic => topic.slug);
  assert.equal(slugs.length, 31);
  assert.equal((await followingFeed(slugs)).statusCode, 400);
  const res = await followingFeed(slugs.slice(0, 30), 10);
  assert.equal(res.statusCode, 200);
  const body = res.json<FollowingFeed>();
  assert.equal(body.served, 30);
  assert.ok(body.items.length <= 30 * 10 * TOPIC_PAGE_SIZE);
});

test("following ignores unknown slugs and repeated topics", async () => {
  const res = await followingFeed(["geely", "not-a-topic", "geely"]);
  assert.equal(res.statusCode, 200);
  const body = res.json<FollowingFeed>();
  assert.equal(body.served, 1);
  assert.deepEqual(ids(body.items), [sharedFollowingId]);
});

test("following with no slug returns an empty feed", async () => {
  const res = await app.inject("/api/site/following/feed");
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json<FollowingFeed>(), { items: [], hasMore: false, served: 0 });
});

test("following checks current topic membership and withdrawals even while counts are cached", async () => {
  const slugs = ["geely"];
  assert.deepEqual(ids((await loadFollowingItems(slugs, 1)).items), [sharedFollowingId]);
  await sql`UPDATE publications SET tags = ARRAY['entity:zeekr'] WHERE article_id = ${sharedFollowingId}`;
  assert.deepEqual(ids((await loadFollowingItems(slugs, 1)).items), []);
  assert.deepEqual(ids((await loadFollowingItems(["zeekr"], 1)).items), [sharedFollowingId]);
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${sharedFollowingId}`;
  assert.deepEqual(ids((await loadFollowingItems(["zeekr"], 1)).items), []);
});

test("source and destination must agree, and a buying guide cannot bridge two trade-in reports", async () => {
  const add = (h: number, title: string) =>
    report({ at: hoursAgo(h), title, subjects: ["li-auto", "tesla"], selected: false });
  const a = await add(9, "理想i6置换来源第一由宝马3系变为特斯拉Model Y");
  const b = await add(8, "理想 i6 置换来源变化：Model Y 车主占比升至第一");
  const reverse = await add(7, "理想i6置换来源第一由特斯拉Model Y变为宝马3系");
  const guide = await add(6, "理想i6置换主力变为Model Y，两个车型怎么选");
  for (const slug of ["li-auto-i6", "tesla-model-y"]) {
    const data = await page(slug);
    assert.deepEqual(ids(data.items).filter(id => [a, b, reverse, guide].includes(id)), [guide, reverse, b]);
    assert.deepEqual(ids((await loadTopicReports(slug, b, undefined, new Date()))!.items), [a]);
  }
});

test("an edition and result can match across weeks, changing country counts and delivery windows stay apart", async () => {
  const add = (h: number, title: string, fact?: number) =>
    report({ at: hoursAgo(h), title, subjects: ["tesla"], selected: false, fact });
  const a = await add(24 * 22, "德国 TÜV 2027 报告：特斯拉 Model Y 首检缺陷率 18.5%");
  const b = await add(11, "TÜV 2027 报告：特斯拉 Model Y 缺陷率18.5%垫底");
  const previous = await add(10, "德国 TÜV 2026 报告：特斯拉 Model Y 首检缺陷率 18.5%");
  const ranking = await fact(null, "月度排名");
  const five = await add(9, "特斯拉 Model Y 在澳大利亚等五国拿下11月全动力车型销量第一", ranking);
  const eight = await add(8, "特斯拉Model Y 11月在8国全品类销量第一", ranking);
  const delivery = await fact(null, "最新交期");
  const first = await add(7, "美国 Model Y L 交付延至2027年", delivery);
  const next = await add(6, "特斯拉 Model Y L 美国交付延至2027年", delivery);
  await sql`UPDATE publications SET summary=CASE WHEN article_id=${first} THEN '交付从2-4月改为2027年3-5月' ELSE '交付从3-5月改为2027年4-6月' END
      WHERE article_id IN (${first},${next})`;
  const data = await page("tesla-model-y");
  assert.deepEqual(ids(data.items).filter(id => [a,b,previous,five,eight,first,next].includes(id)), [next,first,eight,five,previous,b]);
  assert.deepEqual(ids((await loadTopicReports("tesla-model-y", b, undefined, new Date()))!.items), [a]);
});

test("filing year is optional, but a later tax catalogue and a conflicting issue cannot join the filing", async () => {
  const filing = await fact(null, "工信部新车申报");
  const catalogue = await fact(null, "购置税目录");
  const add = (h: number, title: string, fact?: number) =>
    report({ at: hoursAgo(h), title, subjects: ["xiaomi"], selected: false, fact });
  const a = await add(18, "2027款小米 SU7 Ultra 进入工信部第414批新车申报", filing);
  const b = await add(17, "小米 SU7 Ultra 完成工信部第414批新车申报", filing);
  const c = await add(16, "小米 SU7 Ultra 入选第三十八批减免购置税目录", catalogue);
  const d = await add(15, "小米 SU7 Ultra 进入第38批购置税减免目录", filing);
  const other = await add(14, "小米SU7 Ultra 进入工信部第415批新车申报");
  const regular = await add(13, "小米 SU7 进入工信部第414批新车申报");
  const data = await page("xiaomi-su7");
  assert.deepEqual(ids(data.items).filter(id => [a,b,c,d,other,regular].includes(id)), [regular, other, d, b]);
  const reports = async (lead: string) => ids((await loadTopicReports("xiaomi-su7", lead, undefined, new Date()))!.items);
  assert.deepEqual(await reports(b), [a]);
  assert.deepEqual(await reports(d), [c]);
});
