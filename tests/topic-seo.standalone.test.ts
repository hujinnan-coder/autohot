/// <reference lib="dom" />
// A topic page tells search engines it is a collection at its own address. It must not claim a list
// the page does not show, and a list it shows keeps its order and links to event pages only.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as cheerio from "cheerio";
import { siteUrl, topicLd } from "../apps/web/app/lib/seo.ts";
import { fakeApi, feedItem, startWebServer } from "../apps/web/tests/web-server.ts";

const topic = {
  path: "/topics/tutorials",
  name: "教程实践 最新动态",
  description: "值得阅读的教程与实践。",
  dateModified: "2026-10-02T08:00:00.000Z",
  lists: [] as Array<{ name: string; entries: Array<{ title: string; href: string | null }> }>,
};

test("a topic page is a collection at its own address", () => {
  const json = topicLd(topic);
  assert.equal(json["@type"], "CollectionPage");
  assert.equal(json.url, `${siteUrl()}/topics/tutorials`);
  assert.equal(json.dateModified, topic.dateModified);
  // Without a list it makes no empty claim.
  assert.equal("mainEntity" in json, false);
  assert.equal("mainEntity" in topicLd({ ...topic, lists: [{ name: "大事记", entries: [] }] }), false);
});

test("a list the page shows keeps its ordered entry names and public story links", () => {
  const json = topicLd({ ...topic, lists: [{ name: "大事记", entries: [
    { title: "正式发布", href: "/story/model-release" },
    { title: "历史节点", href: null },
  ] }] });
  const list = json.mainEntity as { numberOfItems: number; itemListElement: unknown[] };
  assert.equal(list.numberOfItems, 2);
  assert.deepEqual(list.itemListElement, [
    { "@type": "ListItem", position: 1, name: "正式发布", url: `${siteUrl()}/story/model-release` },
    { "@type": "ListItem", position: 2, name: "历史节点" },
  ]);
});

test("without module highlights a topic describes its live feed, even while the directory still has an old count", async (t) => {
  const definition = "汽车行业的最新进展。";
  const items = [
    feedItem({ id: "first", title: "新车上市", timelineAt: "2026-10-04T17:00:00Z" }),
    feedItem({ id: "second", title: "新车上市。" }),
    feedItem({ id: "third", title: "本月销量公布" }),
  ];
  const web = await startWebServer(fakeApi((url) => {
    if (!url.pathname.startsWith("/api/site/topics/")) return;
    const slug = url.pathname.split("/").at(-1)!;
    const total = slug === "empty" ? 0 : 25;
    return {
      topic: { slug, name: "测试主题", group: "field", groupName: "方向", definition, brand: null,
        total, recent: total, poolTotal: total, indexable: total > 0, latest: null },
      modules: {}, items: slug === "live" ? items : [], page: 1, pageCount: 1, pageSize: 30,
    };
  }));
  t.after(() => web.stop());
  async function page(slug: string) {
    const response = await fetch(`${web.origin}/topics/${slug}`);
    assert.equal(response.status, 200, web.logs());
    const $ = cheerio.load(await response.text());
    const collection = $("script[type='application/ld+json']").toArray().flatMap((node) => JSON.parse($(node).text()))
      .find((entry) => entry["@type"] === "CollectionPage");
    return { $, collection };
  }
  const { $, collection } = await page("live");
  assert.match($("meta[name=description]").attr("content")!, /10月5日更新：新车上市；本月销量公布/);
  assert.equal(collection.description, $("meta[property='og:description']").attr("content"));
  assert.equal(collection.dateModified, items[0]!.timelineAt);
  const names = collection.mainEntity.itemListElement.map((entry: { name: string }) => entry.name);
  assert.deepEqual(names, $("article h2").toArray().map((heading) => $(heading).text()));
  for (const slug of ["empty", "withdrawn"]) {
    const { $, collection } = await page(slug);
    assert.equal($("meta[name=description]").attr("content"), definition);
    assert.equal("mainEntity" in collection, false);
    assert.equal("dateModified" in collection, false);
  }
});
