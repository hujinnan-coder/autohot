// Several selected reports of one fact give v1 and RSS the timeline representative, and sync gets
// the stored seat. A better report taking over removes the old representative; a broken
// snapshot page asks for a new snapshot, and a database outage during sync is a retryable answer, never
// a reason to discard the client's snapshot.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { publishArticle, rebuildPublicationTimeline, type V1ItemPayload } from "@aihot/backend/publication/publish";
import { channelOf } from "@aihot/backend/publication/rules";
import { SEAT_COLUMNS, seatDrift, type SeatRow } from "@aihot/backend/publication/seats";
import { factsWithoutHolder } from "@aihot/backend/operations/selection-health";
import { installModules } from "@aihot/backend/modules";
import { ITEM_COPY } from "@aihot/site";
import { encodeCursor, decodeCursor, queryBinding } from "@aihot/backend/lib/cursor";
import { itemFeed } from "@aihot/backend/publication/feeds";
import { loadTimeline } from "@aihot/backend/publication/timeline";
import { v1Items } from "@aihot/backend/publication/v1";
import type { PoolResponse } from "@aihot/contracts/site";
import { buildApp } from "../apps/api/src/app.ts";
import { resolveAuthor, resolveNewPosts, resumeWeiboLinks } from "../modules/weibo-monitor/backend/resolve-links.ts";
import { readerOf } from "@aihot/backend/events/cards";

const T = tag();
const MEDIA = `test-seats-media-${T}`;
const OFFICIAL = `test-seats-official-${T}`;
const WEIBO = `weibo-${T}`;
const WEIBO_PAGE = `weibopage-other-${T}`;
const X = `test-seats-x-${T}`;
const app = await buildApp();

before(async () => {
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at) VALUES
    (${MEDIA}, 'Media', 'rss', 'T2', 'editorial', '2100-01-01'),
    (${OFFICIAL}, 'Official', 'rss', 'T1', 'editorial', '2100-01-01'),
    (${WEIBO}, 'Weibo account', 'json_list', 'T2', 'editorial', '2100-01-01'),
    (${WEIBO_PAGE}, 'Other Weibo account', 'external', 'T2', 'editorial', '2100-01-01'),
    (${X}, 'X account', 'x_search', 'T2', 'editorial', '2100-01-01')`;
});
after(async () => {
  await app.close();
  await stopBoss();
  await closeDb();
});

// Reports arrive a second apart, the first a minute ago: their order and the windows that end at the reader's
// clock hold even when the VM's clock steps back (on the CI VMs by as much as 0.4 s).
const start = Date.now() - 60_000;
let n = 0;
async function report(source: string, fact: number, options: { at?: Date; publishedAt?: Date; score?: number; selected?: boolean; tag?: string } = {}) {
  n += 1;
  const at = options.at ?? new Date(start + n * 1000);
  const { articleId } = await upsertMaterial({
    sourceId: source, url: `https://example.com/seats-${T}-${n}`, title: `Seat ${n} ${T}`, bodyText: "body", bodyHtml: "<p>body</p>", bodyStatus: "ok", via: "fetch", publishedAt: options.publishedAt ?? at, discoveredAt: at,
  });
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, reason_zh, score, selected, tags)
            VALUES (${articleId}, 1, 'rule', 'pass', 'industry', ${`标题${n}-${T}`}, ${`摘要${n}-${T}`}, ${`理由${n}`}, ${options.score ?? 80}, ${options.selected ?? true}, ${[options.tag ?? `t-${T}`]})`;
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact}, ${articleId}, 'report')`;
  await sql`UPDATE articles SET grouping_status = 'complete', grouped_at = now() WHERE id = ${articleId}`;
  await publishArticle(articleId, { releasedAt: at });
  return articleId;
}

const get = async (url: string) => {
  const res = await app.inject({ method: "GET", url });
  const json = /json/.test(String(res.headers["content-type"] ?? "")) ? JSON.parse(res.body) : null;
  return { status: res.statusCode, json, body: res.body };
};

test("one fact holds one selected seat on v1, RSS and the sync ledger", async () => {
  const [story] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title, first_report_at, latest_at) VALUES (${randomUUID()}, ${`S-${T}`}, now(), now()) RETURNING id`;
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`seat-${T}`}, ${story!.id}, 'Acquisition') RETURNING id`;
  const snapshot = (await get("/api/v1/selected/snapshot?fields=minimal&limit=1000")).json as { cursor: string };

  const first = await report(MEDIA, fact!.id);
  const second = await report(MEDIA, fact!.id);
  const official = await report(OFFICIAL, fact!.id);

  // This test's reports only.
  const items = (await get(`/api/v1/items?mode=selected&window=24h&limit=100&q=${T}`)).json.items as Array<{ id: string }>;
  const ours = items.map((i) => i.id).filter((id) => [first, second, official].includes(id));
  assert.deepEqual(ours, [official], "only the first-party representative");
  const all = (await get(`/api/v1/items?mode=all&window=24h&limit=100&q=${T}`)).json.items as Array<{ id: string; selected: boolean }>;
  assert.deepEqual(all.filter((i) => [first, second].includes(i.id)).map((i) => i.selected), [false, false], "the others are public but not in the seat");

  const rss = (await get("/feed.xml")).body;
  assert.ok(rss.includes(official) && !rss.includes(first) && !rss.includes(second));

  const snap = (await get("/api/v1/selected/snapshot?fields=minimal&limit=1000")).body;
  assert.ok(snap.includes(official) && !snap.includes(first) && !snap.includes(second));

  // Changes since before: the media report was added, then left when the official one arrived.
  const changes = (await get(`/api/v1/selected/changes?cursor=${encodeURIComponent(snapshot.cursor)}&limit=100`)).json.changes as Array<{ op: string; id?: string; item?: { id: string } }>;
  const net = new Map<string, string>();
  for (const c of changes) net.set(c.id ?? c.item!.id, c.op);
  assert.equal(net.get(official), "upsert");
  assert.equal(net.get(first), "remove");
  assert.ok(!net.has(second) || net.get(second) === "remove");
  // 全部动态 and the item page list every report; the ones that yield the seat say which report stands
  // for the fact, and the recommendation reason goes with the seat.
  const pool = (await get(`/api/site/pool?q=${T}`)).json.items as Array<{ id: string; reason: string | null; sameEvent?: { id: string } | null }>;
  assert.equal(pool.find((i) => i.id === first)?.sameEvent?.id, official);
  assert.equal(pool.find((i) => i.id === first)?.reason, null);
  assert.equal(pool.find((i) => i.id === official)?.sameEvent ?? null, null);
  const detail = (await get(`/api/site/items/${first}`)).json as { reason: string | null; sameEvent?: { id: string } | null };
  assert.equal(detail.sameEvent?.id, official);
  assert.equal(detail.reason, null);
  assert.ok(!(await get(`/items/${first}/markdown`)).body.includes(ITEM_COPY.reasonLabel));
  assert.ok((await get(`/items/${official}/markdown`)).body.includes(ITEM_COPY.reasonLabel));
  // The website still folds every report of the fact into the reading group.
  const home = (await get(`/api/site/timeline?limit=40&tag=${encodeURIComponent(`t-${T}`)}`)).json.cards as Array<{ item: { id: string }; group: { reportCount: number } | null }>;
  const card = home.find((c) => c.item.id === official);
  assert.equal(card?.group?.reportCount, 3);

  // A later evaluation of the same product is another news item in every selected outlet.
  // It must not replace the launch, inherit its copy, or lift its original timeline position.
  const timelineQuery = { channel: "all" as const, category: null, tag: `t-${T}`, now: new Date() };
  const before = await loadTimeline(timelineQuery);
  const [evaluation] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title)
    VALUES (${`evaluation-${T}`}, ${story!.id}, 'New evaluation') RETURNING id`;
  const evaluated = await report(MEDIA, evaluation!.id);
  const after = await loadTimeline({ ...timelineQuery, now: new Date() });
  assert.deepEqual(after.cards.map(c => c.item.id), [evaluated, official]);
  assert.equal(after.cards.find(c => c.item.id === official)!.anchorAt, before.cards[0]!.anchorAt);
  assert.equal(after.cards[0]!.item.source.name, 'Media');
  assert.equal(after.cards[0]!.group, null, 'one report needs no duplicate-report expansion');
  const selected = (await get(`/api/v1/items?mode=selected&window=24h&limit=100&q=${T}`)).json.items as Array<{ id: string }>;
  assert.deepEqual(selected.map(i => i.id), [evaluated, official]);
  const feed = (await get('/feed.xml')).body;
  assert.ok(feed.includes(evaluated) && feed.includes(official) && !feed.includes(first));
  const agent = (await get('/api/v1/agent/latest?limit=30')).body;
  assert.ok(agent.includes(evaluated) && agent.includes(official) && !agent.includes(first));

});

test("a later first-party report replaces the timeline card in RSS and v1 even while the seat still points to the press", async () => {
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, title)
    VALUES (${`late-card-${T}`}, 'Late first-party confirmation') RETURNING id`;
  const at = new Date("2026-05-23T02:00:00Z");
  const now = new Date(+at + 2 * 3600_000);
  const first = await report(MEDIA, fact!.id, { at });
  const timeline = { channel: "all", category: "industry", tag: `t-${T}`, now } as const;
  const api = { mode: "selected", window: "24h", by: "timeline", category: "industry", q: null, limit: 100, cursor: null } as const;
  const check = async (expected: string) => {
    const cards = (await loadTimeline(timeline)).cards.filter((c) => c.key === `f${fact!.id}`);
    assert.deepEqual(cards.map((c) => c.item.id), [expected]);
    const items = (await v1Items(api, now)).items;
    assert.deepEqual(items.map((i) => [i.id, i.selected]), [[expected, true]]);
    const rss = await itemFeed("selected", "industry", { now });
    assert.deepEqual([...rss.matchAll(/<guid isPermaLink="false">([^<]+)<\/guid>/g)].map((m) => m[1]), [expected]);
  };
  await check(first);
  const official = await report(OFFICIAL, fact!.id, { at: new Date(+at + 3600_000) });
  await sql`UPDATE publications SET seat = (article_id = ${first}) WHERE article_id IN ${sql([first, official])}`;
  try {
    await check(official);
  } finally {
    await sql`UPDATE publications SET seat = (article_id = ${official}) WHERE article_id IN ${sql([first, official])}`;
  }
});

test("a report discovered after Beijing midnight keeps the selected representative's publication time", async () => {
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, title)
    VALUES (${`cross-midnight-${T}`}, 'Launch') RETURNING id`;
  const officialAt = new Date("2026-01-01T16:05:00Z");
  const publicAt = new Date("2026-01-01T15:55:00Z");
  const discoveredAt = new Date("2026-01-01T16:10:00Z");
  const official = await report(OFFICIAL, fact!.id, { at: officialAt });
  const earlier = await report(MEDIA, fact!.id, { at: discoveredAt, publishedAt: publicAt, selected: false });
  const query = { channel: "all" as const, category: null, tag: `t-${T}`, now: new Date("2026-01-01T16:20:00Z") };
  const checkTimeline = async () => {
    const timeline = await loadTimeline(query);
    assert.deepEqual(timeline.cards.map((card) => [card.item.id, card.anchorAt]), [[official, officialAt.toISOString()]]);
    assert.deepEqual(timeline.dayCounts, { "2026-01-02": 1 });
  };
  await checkTimeline();

  // Recreate the discovered-time timestamps stored before the previous cutover.
  await sql`UPDATE articles SET timeline_at = discovered_at WHERE id = ${earlier}`;
  await sql`UPDATE publications SET timeline_at = discovered_at, sort_at = discovered_at WHERE article_id IN (${official}, ${earlier})`;
  await rebuildPublicationTimeline();
  await checkTimeline();
  assert.deepEqual(await rebuildPublicationTimeline(), { articles: 0, publications: 0 });
});

test("a representative stays at its own time when an earlier foldable report belongs to its fact", async () => {
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, title)
    VALUES (${`representative-time-${T}`}, 'Launch') RETURNING id`;
  const now = new Date();
  const own = `rep-time-${T}`;
  const early = await report(MEDIA, fact!.id, { at: new Date(+now - 3 * 60 * 60_000), tag: own });
  const [otherFact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, title)
    VALUES (${`middle-time-${T}`}, 'Other news') RETURNING id`;
  const middle = await report(MEDIA, otherFact!.id, { at: new Date(+now - 60 * 60_000), tag: own });
  const representative = await report(OFFICIAL, fact!.id, { at: new Date(+now - 30 * 60_000), tag: own });

  const timeline = await loadTimeline({ channel: "all", category: null, tag: own, now: new Date() });
  assert.deepEqual(timeline.cards.map((card) => card.item.id), [representative, middle]);
  assert.equal(timeline.cards[0]!.anchorAt, new Date(+now - 30 * 60_000).toISOString());
  assert.ok(!timeline.cards.some((card) => card.item.id === early));
});

test("Weibo source IDs take precedence over X data in the publication channel", () => {
  assert.equal(channelOf("weibo-123", "json_list", false), "weibo");
  assert.equal(channelOf("weibopage-456", "external", false), "weibo");
  assert.equal(channelOf("weibo-123", "json_list", true), "weibo");
  assert.equal(channelOf("weibopage-456", "x_search", true), "weibo");
  assert.equal(channelOf(X, "x_search", false), "x");
  assert.equal(channelOf(MEDIA, "rss", true), "x");
  assert.equal(channelOf(MEDIA, "rss", false), "news");
});

test("resolving a selected Weibo post publishes its real link to v1 sync clients", async () => {
  const uid = String(Date.now());
  const source = `weibopage-${uid}`;
  const profile = `https://m.weibo.cn/u/${uid}`;
  const mid = `${uid}01`;
  const realUrl = `https://m.weibo.cn/status/${mid}`;
  const text = `微博新帖正文 ${T}`;
  const at = new Date(Date.now() - 60_000);
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode)
    VALUES (${source}, ${source}, 'external', 'T2', 'editorial')`;
  const { articleId } = await upsertMaterial({ sourceId: source, url: `${profile}?weibo_post=${T}`,
    title: text, bodyText: text, bodyStatus: "ok", via: "fetch", publishedAt: at, discoveredAt: at });
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected)
    VALUES (${articleId}, 1, 'rule', 'pass', 'new-car', ${text}, '对外摘要', 90, true)`;
  await publishArticle(articleId, { releasedAt: at });
  const isSelected = async () => (await sql<{ selected: boolean }[]>`
    SELECT selected FROM publications WHERE article_id = ${articleId}`)[0]?.selected;
  assert.equal(await isSelected(), false);
  assert.equal(await readerOf(articleId), null, "no card comparison for a post that cannot be opened");
  const snapshot = await get("/api/v1/selected/snapshot?limit=1000");
  assert.equal(snapshot.status, 200);
  assert.ok(!(snapshot.json.items as V1ItemPayload[]).some(item => item.id === articleId));

  await sql`INSERT INTO editorial_overrides (article_id, fields, reason, updated_by)
    VALUES (${articleId}, '{"selected":true}', 'editor selected the post', 'test')`;
  await publishArticle(articleId);
  assert.equal(await isSelected(), false, "an editorial override still needs a direct link");
  await sql`DELETE FROM editorial_overrides WHERE article_id = ${articleId}`;

  await resolveAuthor(source, [{ article_id: articleId, revision: 1, source_id: source, title: text, body_text: text,
    timeline_at: at, published_at: at }], [{ mid, text }], new AbortController().signal);
  assert.equal(await isSelected(), true);
  assert.ok(await readerOf(articleId), "with its own link it is compared like any selected report");

  const changes = await get(`/api/v1/selected/changes?cursor=${encodeURIComponent(snapshot.json.cursor)}`);
  assert.equal(changes.status, 200);
  const upsert = (changes.json.changes as Array<{ op: string; item?: V1ItemPayload }>)
    .find(change => change.op === "upsert" && change.item?.id === articleId);
  assert.equal(upsert?.item?.links.original, realUrl);
});

test("resolves a newly scanned Weibo repost and short post from one timeline capture", async () => {
  const uid = `${Date.now()}1`;
  const source = `weibopage-${uid}`;
  const profile = `https://m.weibo.cn/u/${uid}`;
  const at = new Date(Date.now() - 60_000);
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode)
    VALUES (${source}, ${source}, 'external', 'T2', 'editorial')`;

  const original = { mid: `${uid}01`, text: `原帖正文 ${T}` };
  const short = { mid: `${uid}03`, text: `普通短帖 ${T}` };
  // The repost's comment starts with the short post's whole text: the short post still takes its own card.
  const repost = { mid: `${uid}02`, text: `${short.text} 加了一句`, retweeted: original };
  const fresh = { mid: `${uid}04`, text: `还没发布的短帖 ${T}` };
  const capturedUids: string[] = [];
  const capture = async (uid: string) => {
    capturedUids.push(uid);
    return [repost, short, fresh];
  };
  assert.deepEqual(await resolveNewPosts(source, { capture }), { resolved: 0, skipped: 0, failed: 0 });
  assert.deepEqual(capturedUids, []);

  // Only this source owns these fixtures. The two published ones wait on their placeholder links.
  const expected = new Map<string, { url: string; selected: boolean }>();
  for (const { mid, bodyText, raw } of [
    { mid: repost.mid, bodyText: `${repost.text} ${original.text}`, raw: { weibo_repost: { comment: repost.text, origin_mid: original.mid } } },
    { mid: short.mid, bodyText: short.text, raw: null },
  ]) {
    const { articleId } = await upsertMaterial({ sourceId: source, url: `${profile}?weibo_post=${mid}`,
      title: bodyText, bodyText, raw, bodyStatus: "ok", via: "fetch", publishedAt: at, discoveredAt: at });
    await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected)
      VALUES (${articleId}, 1, 'rule', 'pass', 'new-car', ${bodyText}, '对外摘要', 90, true)`;
    await sql`UPDATE articles SET grouping_status = 'complete', grouped_at = ${at} WHERE id = ${articleId}`;
    await publishArticle(articleId, { releasedAt: at });
    expected.set(articleId, { url: `https://m.weibo.cn/status/${mid}`, selected: true });
  }
  // A scan commits its articles before the first publication: such a one only changes its address.
  const { articleId: unpublished } = await upsertMaterial({ sourceId: source, url: `${profile}?weibo_post=${fresh.mid}`,
    title: fresh.text, bodyText: fresh.text, bodyStatus: "ok", via: "fetch", publishedAt: at, discoveredAt: at });

  assert.deepEqual(await resolveNewPosts(source, { capture }), { resolved: 3, skipped: 0, failed: 0 });
  assert.deepEqual(capturedUids, [uid]);
  const linked = await sql<{ id: string; url: string; selected: boolean }[]>`
    SELECT a.id, a.url, p.selected FROM articles a JOIN publications p ON p.article_id = a.id WHERE a.source_id = ${source}`;
  assert.deepEqual(new Map(linked.map(({ id, url, selected }) => [id, { url, selected }])), expected);
  const [unpublishedRow] = await sql<{ url: string; published: boolean }[]>`
    SELECT a.url, EXISTS (SELECT 1 FROM publications p WHERE p.article_id = a.id) AS published FROM articles a WHERE a.id = ${unpublished}`;
  assert.deepEqual(unpublishedRow, { url: `https://m.weibo.cn/status/${fresh.mid}`, published: false });
});

// File-local database copy. Each scenario has its own author and synthetic URL identities.
async function pendingWeibo(key: number, bodies: string[]) {
  const source = `weibopage-916100${key}`;
  const at = new Date("2026-12-16T01:30:00Z");
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode)
    VALUES (${source}, ${source}, 'external', 'T2', 'editorial')`;
  const rows = [];
  for (const body of bodies) {
    const url = `https://m.weibo.cn/u/916100${key}?weibo_post=${rows.length}`;
    const { articleId } = await upsertMaterial({ sourceId: source, url, title: body,
      bodyText: body, bodyStatus: "ok", via: "fetch", publishedAt: at, discoveredAt: at });
    rows.push({ article_id: articleId, source_id: source, title: body, body_text: body,
      timeline_at: at, published_at: at, revision: 1 });
  }
  return { source, rows, at };
}

test("Weibo links prefer whole posts over a shared prefix and never invent a tie breaker", async () => {
  const prefix = "新车今日正式上市".repeat(10);
  const { source, rows, at } = await pendingWeibo(1, [prefix + "甲", prefix + "乙", "同文同刻", "单独一条"]);
  const posts = [
    { mid: "701", text: prefix + "乙" }, { mid: "702", text: prefix + "甲" },
    { mid: "703", text: "同文同刻", createdAt: at }, { mid: "704", text: "同文同刻", createdAt: at },
    { mid: "705", text: "单独一条" },
  ];
  const signal = new AbortController().signal;
  await Promise.all([resolveAuthor(source, rows, posts, signal), resolveAuthor(source, rows, posts, signal)]);
  await resolveAuthor(source, rows, posts, signal);
  const linked = await sql`SELECT title, url FROM articles WHERE source_id = ${source}`;
  const urls = new Map(linked.map(r => [r.title, r.url]));
  assert.equal(urls.get(prefix + "甲"), "https://m.weibo.cn/status/702");
  assert.equal(urls.get(prefix + "乙"), "https://m.weibo.cn/status/701");
  assert.match(urls.get("同文同刻"), /weibo_post=/);
  assert.equal(urls.get("单独一条"), "https://m.weibo.cn/status/705");
  const again = await upsertMaterial({ sourceId: source, url: urls.get("单独一条"), title: "单独一条",
    bodyText: "单独一条", bodyStatus: "ok", via: "fetch", publishedAt: at });
  assert.equal(again.articleId, rows[3]!.article_id, "a later scan with a direct status address reuses the resolved item");
  assert.equal(again.created, false);
});

test("a Weibo mid can only be assigned once, including simultaneous captures from two profiles", async () => {
  const a = await pendingWeibo(3, ["只打一条"]);
  const b = await pendingWeibo(4, ["只打一条"]);
  const signal = new AbortController().signal;
  const resolve = ({source,rows}: typeof a) => resolveAuthor(source, rows, [{ mid: "789", text: "只打一条" }], signal);
  const results = await Promise.all([resolve(a), resolve(b)]);
  assert.equal(results.reduce((n, r) => n + r.resolved, 0), 1);
  assert.equal((await resolve(a)).resolved + (await resolve(b)).resolved, 0);
  assert.equal((await sql`SELECT 1 FROM articles WHERE url = 'https://m.weibo.cn/status/789'`).count, 1);
});

test("similar Weibo reposts require the quoted text to agree, even for a historical origin mid", async () => {
  const prefix = "车企公布了本月销量和细分市场排名".repeat(4);
  const comment = "值得一看";
  const text = (tail: string) => comment + " @厂商: " + prefix + tail;
  const { source, rows } = await pendingWeibo(5, [text("甲"), text("乙"), text("丙")]);
  for (const row of rows) {
    const origin_mid = row === rows[2] ? "983" : null;
    await sql`UPDATE articles SET raw=${sql.json({ weibo_repost: { comment, origin_mid } })} WHERE id=${row.article_id}`;
  }
  const posts = ["甲", "乙", "第三方引用"].map((tail, i) => ({
    mid: String(971 + i), text: comment, retweeted: { mid: String(981 + i), text: prefix + tail },
  }));
  const result = await resolveAuthor(source, rows, posts, new AbortController().signal);
  assert.deepEqual(result, { resolved: 2, skipped: 1, failed: false });
  const linked = await sql`SELECT title,url FROM articles WHERE source_id=${source}`;
  const urls = new Map(linked.map(r => [r.title, r.url]));
  assert.equal(urls.get(text("甲")), "https://m.weibo.cn/status/971");
  assert.equal(urls.get(text("乙")), "https://m.weibo.cn/status/972");
  assert.match(urls.get(text("丙")), /weibo_post=/);
});

test("a failed Weibo publication rolls back, resumes without recapture, and never reuses a stale revision", async () => {
  const { source, rows, at } = await pendingWeibo(2, ["发布失败", "更新版本"]);
  const signal = new AbortController().signal;
  for (const row of rows) {
    await sql`INSERT INTO analyses (article_id,input_revision,origin,relevance,title_zh,summary_zh,score,selected)
      VALUES (${row.article_id},1,'rule','pass',${row.title},'有效摘要',90,true)`;
    await publishArticle(row.article_id, { releasedAt: at });
  }
  await sql`CREATE FUNCTION interrupt_link() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'injected link failure'; END $$`;
  await sql`CREATE TRIGGER fail_link BEFORE UPDATE ON publications FOR EACH ROW EXECUTE FUNCTION interrupt_link()`;
  try {
    const result = await resolveAuthor(source, rows, rows.map((r,i) => ({ mid: String(806+i), text: r.title })), signal);
    assert.equal(result.failed, true);
    assert.equal(result.resolved, 0);
  } finally {
    await sql`DROP TRIGGER fail_link ON publications`;
    await sql`DROP FUNCTION interrupt_link()`;
  }
  const ids = rows.map(r => r.article_id);
  assert.equal((await sql`SELECT 1 FROM articles WHERE id = ANY(${ids}) AND url LIKE '%weibo_post=%'`).length, 2);
  await sql`UPDATE articles SET revision = revision+1 WHERE id = ${ids[1]}`;
  assert.equal((await resumeWeiboLinks(AbortSignal.abort())).resolved, 0);
  assert.deepEqual(await resumeWeiboLinks(signal), { resolved: 1, failed: false });
  assert.deepEqual(await resumeWeiboLinks(signal), { resolved: 0, failed: false });
  const ledger = await sql`SELECT article_id, payload->'links'->>'original' AS url FROM selected_ledger WHERE article_id = ANY(${ids})`;
  assert.deepEqual([...ledger], [{ article_id: ids[0], url: "https://m.weibo.cn/status/806" }]);
  const [unchanged] = await sql`SELECT url FROM articles WHERE id = ${ids[1]}`;
  assert.match(unchanged!.url, /weibo_post=/);
});

test("selected Weibo posts yield to the latest post from the same source on the same fact when no press covers the story", async () => {
  const [story] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title) VALUES (${randomUUID()}, ${`Weibo-${T}`}) RETURNING id`;
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`weibo-seat-${T}`}, ${story!.id}, 'Launch') RETURNING id`;
  const old = await report(WEIBO, fact!.id, { score: 98 });
  const otherAccount = await report(WEIBO_PAGE, fact!.id);
  const latestAt = new Date(start + (n + 1) * 1000);
  const latest = await report(WEIBO, fact!.id, { at: latestAt, score: 90 });
  const lowerScore = await report(WEIBO, fact!.id, { at: latestAt, score: 80 });
  const unselected = await report(WEIBO, fact!.id, { score: 99, selected: false });

  // Without press coverage the earliest report is the fact's representative and each account's
  // latest post holds its own seat; a superseded post of an account folds to that account's latest.
  const seats = await sql<{ article_id: string; channel: string; selected: boolean; seat: boolean }[]>`
    SELECT article_id, channel, selected, seat FROM publications WHERE fact_id = ${fact!.id}`;
  assert.deepEqual(new Set(seats.filter((r) => r.seat).map((r) => r.article_id)), new Set([old, latest, otherAccount, unselected]));
  assert.deepEqual(seats.find((r) => r.article_id === lowerScore), { article_id: lowerScore, channel: "weibo", selected: true, seat: false });
  assert.deepEqual(seats.find((r) => r.article_id === unselected), { article_id: unselected, channel: "weibo", selected: false, seat: true });

  const pool = (await get(`/api/site/pool?q=${T}`)).json.items as Array<{ id: string; channel: string; x: unknown; sameEvent?: { id: string } | null }>;
  const cards = new Map(pool.map((item) => [item.id, item]));
  assert.equal(cards.get(lowerScore)?.sameEvent?.id, latest);
  for (const id of [old, latest, otherAccount, unselected]) {
    assert.equal(cards.get(id)?.channel, "weibo");
    assert.equal(cards.get(id)?.x, null);
    assert.equal(cards.get(id)?.sameEvent ?? null, null);
  }

  const [followUp] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`weibo-follow-up-${T}`}, ${story!.id}, 'Follow-up') RETURNING id`;
  const representative = await report(WEIBO, followUp!.id, { score: 95 });
  const update = await report(WEIBO, followUp!.id, { score: 85 });
  const followUpSeats = await sql<{ article_id: string }[]>`SELECT article_id FROM publications WHERE fact_id = ${followUp!.id} AND seat`;
  assert.deepEqual(new Set(followUpSeats.map((r) => r.article_id)), new Set([representative, update]));

  // Once the press joins the story, ordinary Weibo seats yield across its facts while media take the slot.
  const official = await report(OFFICIAL, fact!.id);
  const news = await report(MEDIA, fact!.id);
  const x = await report(X, fact!.id);
  const afterPress = await sql<{ article_id: string; seat: boolean }[]>`
    SELECT article_id, seat FROM publications WHERE fact_id = ${fact!.id}`;
  assert.deepEqual(new Set(afterPress.filter((r) => r.seat).map((r) => r.article_id)), new Set([official, unselected]));
  const afterPool = (await get(`/api/site/pool?q=${T}`)).json.items as Array<{ id: string; sameEvent?: { id: string } | null }>;
  const afterCards = new Map(afterPool.map((item) => [item.id, item]));
  for (const id of [news, x, old, latest]) assert.equal(afterCards.get(id)?.sameEvent?.id, official);
});

test("a broken or empty snapshot page asks for a new snapshot", async () => {
  for (const page of ["", "not-a-page", "ax1.eyJrIjoicGFnZSJ9"]) {
    const res = await get(`/api/v1/selected/snapshot?page=${encodeURIComponent(page)}`);
    assert.equal(res.status, 409, `page=${page}`);
    assert.equal(res.json.code, "snapshot_required");
  }
});

test("the press owns the story: a retelling after the press folds, a scoop before it keeps its seat", async () => {
  const pressTag = `press-story-${T}`;
  const [story] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title) VALUES (${randomUUID()}, ${`Press-story-${T}`}) RETURNING id`;
  const [launch] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`press-launch-${T}`}, ${story!.id}, 'Launch') RETURNING id`;
  const [followUp] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`press-follow-${T}`}, ${story!.id}, 'Follow-up') RETURNING id`;
  const weiboScoop = await report(WEIBO, followUp!.id, { score: 95, tag: pressTag });

  // The Weibo post arrives first and holds its seat.
  let seats = await sql<{ article_id: string; seat: boolean }[]>`SELECT article_id, seat FROM publications WHERE fact_id = ${followUp!.id}`;
  assert.equal(seats.find((r) => r.article_id === weiboScoop)?.seat, true, "a story the press has not covered keeps its Weibo seat");
  let timeline = await loadTimeline({ channel: "all", category: null, tag: pressTag, now: new Date() });
  assert.deepEqual(timeline.cards.map((c) => c.item.id), [weiboScoop]);

  // The press reports a LATER development on another fact: the scoop keeps its seat, each fact has its card.
  const mediaDepth = await report(MEDIA, launch!.id, { score: 60, tag: pressTag });
  seats = await sql<{ article_id: string; seat: boolean }[]>`SELECT article_id, seat FROM publications WHERE fact_id = ${followUp!.id}`;
  assert.equal(seats.find((r) => r.article_id === weiboScoop)?.seat, true, "media reporting later never folds the earlier scoop");
  timeline = await loadTimeline({ channel: "all", category: null, tag: pressTag, now: new Date() });
  assert.deepEqual(timeline.cards.map((c) => c.item.id), [mediaDepth, weiboScoop]);

  // A Weibo retelling posted after the press folds across the story; the account's first post stays the card.
  const weiboRetell = await report(WEIBO, followUp!.id, { score: 88, tag: pressTag });
  seats = await sql<{ article_id: string; seat: boolean }[]>`SELECT article_id, seat FROM publications WHERE fact_id = ${followUp!.id}`;
  assert.equal(seats.find((r) => r.article_id === weiboRetell)?.seat, false, "a Weibo post after the press folds");
  assert.equal(seats.find((r) => r.article_id === weiboScoop)?.seat, true, "the account's scooping post still holds the fact");
  timeline = await loadTimeline({ channel: "all", category: null, tag: pressTag, now: new Date() });
  assert.deepEqual(timeline.cards.map((c) => c.item.id), [mediaDepth, weiboScoop]);

  // One list can contain both a post with its own fact holder and a post relying on earlier press.
  const [other] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`press-other-${T}`}, ${story!.id}, 'Other') RETURNING id`;
  const otherRetell = await report(WEIBO_PAGE, other!.id, { tag: pressTag });
  const pressPool = async (): Promise<PoolResponse["items"]> => (await get(`/api/site/pool?tag=${pressTag}`)).json.items;
  const pool = await pressPool();
  assert.equal(pool.find((r) => r.id === weiboRetell)?.sameEvent?.id, weiboScoop);
  assert.equal(pool.find((r) => r.id === otherRetell)?.sameEvent?.id, mediaDepth);

  // Same-fact press folds the account's posts at any time: the official confirmation takes the fact.
  const official = await report(OFFICIAL, followUp!.id, { score: 70, tag: pressTag });
  seats = await sql<{ article_id: string; seat: boolean }[]>`SELECT article_id, seat FROM publications WHERE fact_id = ${followUp!.id}`;
  assert.equal(seats.find((r) => r.article_id === official)?.seat, true);
  assert.equal(seats.find((r) => r.article_id === weiboRetell)?.seat, false);
  assert.equal(seats.find((r) => r.article_id === weiboScoop)?.seat, false, "on the same fact the press wins whenever it reported");
  timeline = await loadTimeline({ channel: "all", category: null, tag: pressTag, now: new Date() });
  assert.deepEqual(timeline.cards.map((c) => c.item.id), [official, mediaDepth]);

  // A scheduled same-fact holder cannot be linked yet. It still takes precedence over earlier press.
  await sql`UPDATE publications SET visible_after = now() + interval '1 day' WHERE article_id = ${official}`;
  const pending = await pressPool();
  const retelling = pending.find((r) => r.id === weiboRetell);
  assert.ok(retelling);
  assert.equal(retelling.sameEvent ?? null, null);
  assert.equal(pending.find((r) => r.id === otherRetell)?.sameEvent?.id, mediaDepth);

  // Even a non-selected public press report on the story folds a later Weibo retelling (e.g. promo rehash).
  const rehashTag = `press-rehash-${T}`;
  const [rehashStory] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title) VALUES (${randomUUID()}, ${`Rehash-${T}`}) RETURNING id`;
  const [rehashFact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`rehash-fact-${T}`}, ${rehashStory!.id}, 'Show') RETURNING id`;
  await report(MEDIA, rehashFact!.id, { score: 38, selected: false, tag: rehashTag });
  const weiboRehash = await report(WEIBO, rehashFact!.id, { score: 60, selected: true, tag: rehashTag });
  seats = await sql<{ article_id: string; seat: boolean }[]>`SELECT article_id, seat FROM publications WHERE fact_id = ${rehashFact!.id}`;
  // 未过线的媒体报道同样算「媒体已报过」（站长 12-02 杭州案拍板：盖世 38 分挡得住炒冷饭帖）——
  // 媒体壳稿没拿到卡面权力，但它是事实上的先报，微博后到的跟报不因媒体没过线而翻红。
  assert.equal(seats.find((r) => r.article_id === weiboRehash)?.seat, false, "a below-threshold press report still folds a later Weibo retelling");
  timeline = await loadTimeline({ channel: "all", category: null, tag: rehashTag, now: new Date() });
  assert.deepEqual(timeline.cards.map((c) => c.item.id), []);

  // A story the press never touches keeps Weibo seats per source (the scoop case).
  const soloTag = `solo-scoop-${T}`;
  const [solo] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title) VALUES (${randomUUID()}, ${`Solo-${T}`}) RETURNING id`;
  const [soloFact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`solo-fact-${T}`}, ${solo!.id}, 'Scoop') RETURNING id`;
  const scoop = await report(WEIBO, soloFact!.id, { score: 75, tag: soloTag });
  seats = await sql<{ article_id: string; seat: boolean }[]>`SELECT article_id, seat FROM publications WHERE fact_id = ${soloFact!.id}`;
  assert.equal(seats.find((r) => r.article_id === scoop)?.seat, true, "a Weibo scoop the press never covered stays selected");
  timeline = await loadTimeline({ channel: "all", category: null, tag: soloTag, now: new Date() });
  assert.deepEqual(timeline.cards.map((c) => c.item.id), [scoop]);
});

test("a party account keeps its seat and card after the press, and the seat rule reads no drift where the settling folded", async () => {
  const party = `weibo-owner-${T}`;
  const own = `party-press-${T}`;
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode) VALUES (${party}, 'Party account', 'json_list', 'T2', 'editorial')`;
  installModules([{ name: "test-seats", independentSelectedSources: [party] }]);
  try {
    // Counted against what the database copy already held: rows other runs left in the template are not this file's.
    const holderlessBefore = await factsWithoutHolder(new Date());
    const [story] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title) VALUES (${randomUUID()}, ${`Party-story-${T}`}) RETURNING id`;
    const [launch] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`party-launch-${T}`}, ${story!.id}, 'Launch') RETURNING id`;
    const [word] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`party-word-${T}`}, ${story!.id}, 'Word') RETURNING id`;
    const press = await report(MEDIA, launch!.id, { at: new Date(start - 2 * 3_600_000), tag: own });
    // Posted an hour after the press, on another fact of the story: an ordinary account would fold here.
    const post = await report(party, word!.id, { at: new Date(start - 3_600_000), tag: own });
    assert.equal((await sql`SELECT seat FROM publications WHERE article_id = ${post}`)[0]!.seat, true, "the party's post holds its seat");
    const timeline = await loadTimeline({ channel: "all", category: null, tag: own, now: new Date() });
    assert.deepEqual(timeline.cards.map((c) => c.item.id), [post, press], "each fact has its card, the party's word first");

    // The seats the settling wrote are the ones the dry run (scripts/reseat-all.ts) computes, the folded Weibo
    // posts of the earlier tests included: nothing reads as a drift, and no fact that should hold a seat lacks one.
    const mine = [MEDIA, OFFICIAL, WEIBO, WEIBO_PAGE, X, party];
    const drift = async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- SEAT_COLUMNS 的 storyPress 联合类型让泛型推导不可赋值
      const rows = await sql<any[]>`
        SELECT p.fact_id, ${SEAT_COLUMNS} FROM publications p JOIN sources s ON s.id = p.source_id JOIN facts f ON f.id = p.fact_id
        WHERE p.fact_id IS NOT NULL AND p.source_id IN ${sql(mine)}`;
      const byFact = new Map<number, Array<SeatRow & { fact_id: number; storyPress?: boolean }>>();
      for (const { fact_id, ...row } of rows) byFact.set(fact_id, [...(byFact.get(fact_id) ?? []), row]);
      return [...byFact].flatMap(([factId, reports]) => seatDrift(reports).map((report) => `${factId}:${report.article_id}`));
    };
    assert.deepEqual(await drift(), []);
    assert.equal(await factsWithoutHolder(new Date()), holderlessBefore, "a fact whose only selected reports fold holds no seat by rule");
    // A seat gone missing is found both ways.
    await sql`UPDATE publications SET seat = false WHERE article_id = ${post}`;
    assert.deepEqual(await drift(), [`${word!.id}:${post}`]);
    assert.equal(await factsWithoutHolder(new Date()), holderlessBefore + 1);
    await sql`UPDATE publications SET seat = true WHERE article_id = ${post}`;
  } finally {
    installModules([]);
  }
});

// Failure cases: JSON-decodable but incomplete/invalid cursors (including a watermark beyond the
// ledger) and a temporary database outage. Neither may become usable sync state or tell clients to
// discard good state.
test('malformed cursor fields are client errors, never database errors or usable sync state', async () => {
  const snapshot = (await get('/api/v1/selected/snapshot?limit=1')).json;
  const sync = decodeCursor('ax1', snapshot.cursor);
  const page = { ...sync, k: 'page', a: 'anchor', t: new Date().toISOString() };
  for (const patch of [{ w: -1 }, { w: 0.5 }, { w: 1e100 }, { a: null }, { a: 3 }, { t: null }, { t: 'invalid' }, { w: Number(sync.w) + 1 }]) {
    const res = await get(`/api/v1/selected/snapshot?page=${encodeCursor('ax1', { ...page, ...patch })}`);
    assert.deepEqual([res.status, res.json.code], [409, 'snapshot_required'], JSON.stringify(patch));
  }
  for (const w of [-1, 0.5, 1e100]) {
    const res = await get(`/api/v1/selected/changes?cursor=${encodeCursor('ax1', { ...sync, w })}`);
    assert.deepEqual([res.status, res.json.code], [409, 'snapshot_required'], String(w));
  }
  const c = queryBinding({ m: 'all', w: '7d', b: 'timeline', c: null, q: null });
  const res = await get(`/api/v1/items?mode=all&cursor=${encodeCursor('it3', { a: 1e100, i: 'anchor', c })}`);
  assert.deepEqual([res.status, res.json.code], [400, 'invalid_cursor']);
});

test('a sync database failure is retryable without replacing the client snapshot', async () => {
  const cursor = (await get('/api/v1/selected/snapshot')).json.cursor;
  await sql`ALTER TABLE selected_ledger RENAME TO selected_ledger_unavailable`;
  try {
    const res = await app.inject({ method: 'GET', url: `/api/v1/selected/changes?cursor=${encodeURIComponent(cursor)}` });
    assert.deepEqual([res.statusCode, res.json().code], [503, 'temporarily_unavailable']);
    assert.equal(res.headers['retry-after'], '30');
    assert.equal(res.headers['cache-control'], 'no-store');
  } finally {
    await sql`ALTER TABLE selected_ledger_unavailable RENAME TO selected_ledger`;
  }
});
