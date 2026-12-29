/// <reference lib="dom" />
// SEO/GEO additions: real <link rel="alternate" type="text/markdown"> links (outside robots-disallowed
// /api/), article OG timestamps, story JSON-LD image/about, and SSR internal links to indexable
// /story/ pages on story, home and topic pages (with graceful fallback when hub API is unavailable).
import assert from "node:assert/strict";
import { test } from "node:test";
import * as cheerio from "cheerio";
import type { StoryDetail } from "@aihot/contracts/site";
import { fakeApi, feedItem, itemDetail, startWebServer } from "../apps/web/tests/web-server.ts";

const at = "2026-10-04T08:00:00.000Z";
const later = "2026-10-04T10:00:00.000Z";

function storyFixture(publicId: string, title: string, over: Partial<StoryDetail> = {}): StoryDetail {
  const item = feedItem({ id: `${publicId}-i1`, title: `${title}报道1` });
  return {
    publicId, title, status: "active", reportCount: 3, selectedReportCount: 1, sourceCount: 2,
    firstReportAt: at, latestAt: later, digest: `${title}的当前综述。`, digestUpdatedAt: later,
    summary: null, excerpt: null, latest: item.title, latestReport: { id: item.id },
    whyHot: { participants48h: 3, newParticipants6h: 1, recentReports24h: 2, observationComplete: true, rank: null },
    developments: [], officialReports: [],
    timeline: [{ id: item.id, title: item.title, summary: item.summary, source: { name: "Fixture", firstParty: true }, publishedAt: at, selected: true }],
    timelinePage: { order: "desc", filter: "all", page: 1, pageCount: 1, total: 1 },
    heat: [], related: [], topics: [{ slug: "byd", name: "比亚迪" }], mentions: [], ...over,
  } as StoryDetail;
}

function ldTypes($: cheerio.CheerioAPI) {
  return $("script[type='application/ld+json']").toArray().flatMap((n) => JSON.parse($(n).text())) as Array<Record<string, unknown>>;
}

test("story pages expose markdown alternate, OG timestamp, image/about JSON-LD and SSR neighbor links", async (t) => {
  const main = storyFixture("main-story", "主事件", {
    related: [{ publicId: "dup-neighbor", title: "策展关联事件", relation: "related" } as StoryDetail["related"][number]],
  });
  const web = await startWebServer(fakeApi((url) => {
    if (url.pathname === "/api/site/meta") return { changelogVersion: "1" };
    if (url.pathname === "/api/site/stories/main-story") return main;
    if (url.pathname === "/api/site/story-hubs/neighbors/main-story") {
      return { items: [
        { publicId: "dup-neighbor", title: "策展关联事件重复项" },
        { publicId: "topic-neighbor", title: "同主题最新事件" },
        { publicId: "second-neighbor", title: "另一关联事件" },
      ] };
    }
    return undefined;
  }));
  t.after(() => web.stop());

  const res = await fetch(`${web.origin}/story/main-story`);
  assert.equal(res.status, 200, web.logs());
  const $ = cheerio.load(await res.text());
  assert.equal($("link[rel=alternate][type='text/markdown']").attr("href"), `${web.origin}/md/story/main-story`);
  assert.equal($("meta[property='article:modified_time']").attr("content"), later);

  const collection = ldTypes($).find((x) => x["@type"] === "CollectionPage")!;
  assert.equal(collection.image, `${web.origin}/og/stories/main-story.png`);
  assert.equal(collection.isAccessibleForFree, true);
  assert.equal("datePublished" in collection, false);
  assert.deepEqual(collection.about, [{ "@type": "Thing", name: "比亚迪", url: `${web.origin}/topics/byd` }]);

  // Deduped neighbor links rendered in SSR HTML: curated first, then topical neighbors.
  const storyHrefs = $("a[href^='/story/']").map((_, a) => $(a).attr("href")).get();
  const uniqueHrefs = new Set(storyHrefs);
  assert.ok(uniqueHrefs.has("/story/dup-neighbor"), "curated neighbor linked");
  assert.ok(uniqueHrefs.has("/story/topic-neighbor"), "topical neighbor linked in SSR");
  assert.ok(uniqueHrefs.has("/story/second-neighbor"), "second neighbor linked in SSR");
  const dupLinks = $("a[href='/story/dup-neighbor']").length;
  assert.equal(dupLinks, 1, "duplicate neighbor deduped");
});

test("home and topic pages link indexable story hubs and topic chips, and degrade cleanly without hub API", async (t) => {
  const withHubs = await startWebServer(fakeApi((url) => {
    if (url.pathname === "/api/site/meta") return { changelogVersion: "1" };
    if (url.pathname === "/api/site/timeline") {
      return { filters: { channel: "all", category: null, tag: null }, cards: [{ key: "c1", anchorAt: "2026-10-04T08:00:00.000Z", item: feedItem({ id: "c1", title: "精选条目" }), group: null }], nextCursor: null, hot: null, dayCounts: {} };
    }
    if (url.pathname === "/api/site/story-hubs/recent") {
      return { items: [{ publicId: "hub-ev-1", title: "首页内链事件一" }], topics: [{ slug: "byd", name: "比亚迪" }] };
    }
    if (url.pathname.startsWith("/api/site/topics/")) {
      const page = Number(url.searchParams.get("page") ?? 1);
      return {
        topic: { slug: "byd", name: "比亚迪", group: "company", groupName: "品牌", definition: "比亚迪最新动态。", brand: null,
          total: 60, recent: 10, poolTotal: 200, indexable: true, latest: null },
        modules: {}, items: [feedItem({ id: "t1", title: "比亚迪条目" })], page, pageCount: 2, pageSize: 20, cardCount: 40, additionalReports: {},
      };
    }
    if (url.pathname === "/api/site/story-hubs/topic/byd") {
      return { items: [{ publicId: "topic-ev-1", title: "比亚迪事件追踪条目" }] };
    }
    return undefined;
  }));
  t.after(() => withHubs.stop());

  const homeHtml = await (await fetch(`${withHubs.origin}/`)).text();
  const $h = cheerio.load(homeHtml);
  assert.equal($h("a[href='/story/hub-ev-1']").length, 1, "home links recent indexable story");
  assert.equal($h("section[aria-label='事件追踪与主题导航'] a[href='/topics/byd']").length, 1, "home links topic hub");

  const t1 = cheerio.load(await (await fetch(`${withHubs.origin}/topics/byd`)).text());
  assert.equal(t1("[aria-label='比亚迪相关事件'] a[href='/story/topic-ev-1']").length, 1, "topic links story hub");
  assert.equal(t1("link[rel=next]").attr("href"), `${withHubs.origin}/topics/byd/page/2`);
  assert.equal(t1("link[rel=prev]").length, 0);

  const t2 = cheerio.load(await (await fetch(`${withHubs.origin}/topics/byd/page/2`)).text());
  assert.equal(t2("link[rel=prev]").attr("href"), `${withHubs.origin}/topics/byd`);
  assert.equal(t2("link[rel=next]").length, 0);
  assert.equal(t2("[aria-label='比亚迪相关事件']").length, 0, "archive page keeps only its own feed");

  // When hub endpoints fail, pages still render 200 with their primary content.
  const noHubs = await startWebServer(fakeApi((url) => {
    if (url.pathname === "/api/site/timeline") {
      return { filters: { channel: "all", category: null, tag: null }, cards: [{ key: "c1", anchorAt: "2026-10-04T08:00:00.000Z", item: feedItem({ id: "c1", title: "兜底精选条目" }), group: null }], nextCursor: null, hot: null, dayCounts: {} };
    }
    return undefined; // hubs 404
  }));
  t.after(() => noHubs.stop());
  const fallbackHome = await fetch(`${noHubs.origin}/`);
  assert.equal(fallbackHome.status, 200);
  assert.ok((await fallbackHome.text()).includes("兜底精选条目"));
});

test("item and report markdown alternates and timestamps respect availability and report kind", async (t) => {
  const web = await startWebServer(fakeApi((url) => {
    if (url.pathname === "/api/site/meta") return { changelogVersion: "1" };
    if (url.pathname === "/api/site/items/md-item") return itemDetail({ id: "md-item", title: "可导出条目", markdownAvailable: true });
    if (url.pathname === "/api/site/items/no-md-item") return itemDetail({ id: "no-md-item", title: "不可导出条目", markdownAvailable: false });
    if (url.pathname.startsWith("/api/site/reports/daily/") && !url.pathname.includes("navigation")) {
      return { kind: "daily", key: "2026-10-04", issueNumber: 1, title: "日报", generatedAt: at, lead: { title: "头条标题", leadParagraph: "导读" },
        leadItemId: "x", overview: null, highlights: [], sections: [], flashes: [], cover: null, metrics: {}, readingMinutes: 1, prev: null, next: null, mentions: [] };
    }
    if (url.pathname.startsWith("/api/site/reports/daily/") && url.pathname.includes("navigation")) return { items: [] };
    if (url.pathname.startsWith("/api/site/reports/weekly/") && !url.pathname.includes("navigation")) {
      return { kind: "weekly", key: "2026-W40", issueNumber: 1, title: "周报", generatedAt: at, lead: { title: "周报头条", leadParagraph: "周报导读" },
        leadItemId: "x", overview: "导读", highlights: [], sections: [], flashes: [], cover: null, metrics: {}, readingMinutes: 1, prev: null, next: null, mentions: [] };
    }
    if (url.pathname.startsWith("/api/site/reports/weekly/") && url.pathname.includes("navigation")) return { items: [] };
    return undefined;
  }));
  t.after(() => web.stop());

  const mdItem = cheerio.load(await (await fetch(`${web.origin}/items/md-item`)).text());
  assert.equal(mdItem("link[rel=alternate][type='text/markdown']").attr("href"), `${web.origin}/md/items/md-item`);
  assert.equal(mdItem("meta[property='article:published_time']").attr("content"), at);

  const noMd = cheerio.load(await (await fetch(`${web.origin}/items/no-md-item`)).text());
  assert.equal(noMd("link[rel=alternate][type='text/markdown']").length, 0);

  const daily = cheerio.load(await (await fetch(`${web.origin}/daily/2026-10-04`)).text());
  assert.equal(daily("link[rel=alternate][type='text/markdown']").attr("href"), `${web.origin}/md/daily/2026-10-04`);
  assert.equal(daily("meta[property='article:published_time']").attr("content"), at);

  const weekly = cheerio.load(await (await fetch(`${web.origin}/weekly/2026-W40`)).text());
  assert.equal(weekly("link[rel=alternate][type='text/markdown']").attr("href"), `${web.origin}/md/weekly/2026-W40`);
});
