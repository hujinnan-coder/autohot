// Free listing reads: one retry after a dropped connection or an upstream 500, YouTube's intermittent
// missing feed included, and nothing else is read twice. Without live services or a database.
import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import { after, mock, test } from "node:test";
import timersPromises from "node:timers/promises";
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { config } from "@aihot/backend/config";
import { fetchListing } from "@aihot/backend/sources/listing-fetch";
import { fetchRss } from "@aihot/backend/sources/rss";
import { fetchDetail, fetchWebList } from "@aihot/backend/sources/web-list";
import { fetchJsonList } from "@aihot/backend/sources/json-list";
import type { SourceRow } from "@aihot/backend/sources/types";

const previousDispatcher = getGlobalDispatcher();
const previousPrivate = config.allowPrivateNetworkFetch;
const previousProxy = config.egressProxyUrl;
const mockAgent = new MockAgent();
mockAgent.disableNetConnect();
setGlobalDispatcher(mockAgent);
config.allowPrivateNetworkFetch = true;
config.egressProxyUrl = null;
// The pause before the retry is not what is under test.
mock.method(timersPromises, "setTimeout", async () => undefined);
syncBuiltinESMExports();
after(async () => {
  mock.restoreAll();
  syncBuiltinESMExports();
  config.allowPrivateNetworkFetch = previousPrivate;
  config.egressProxyUrl = previousProxy;
  setGlobalDispatcher(previousDispatcher);
  await mockAgent.close();
});

const origin = "https://publisher.invalid";
const channelPath = "/feeds/videos.xml?channel_id=UCV03SRZXJEz-hchIAogeJOg";
const youtube = "https://www.youtube.com";
const xml = '<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>A new video</title><link href="https://www.youtube.com/watch?v=video"/><published>2026-10-02T19:44:06Z</published></entry></feed>';
const source = (kind: string, config: Record<string, unknown>, cursor: SourceRow["cursor"] = null) =>
  ({ id: "listing-retry", kind, config, cursor, participation_mode: "editorial" }) as SourceRow;
const dropped = (message = "Client network socket disconnected before secure TLS connection was established") =>
  Object.assign(new Error(message), { code: "ECONNRESET" });

test("free detail reads recover from a dropped connection or 502, but never repeat a refusal", async () => {
  const s = { ...source("web_list", { detail: { publishedAtRegex: "(2026-12-17 09:15)" } }), id: "web-saic-official-news" };
  const need = { date: true, title: false, summary: false };
  for (const path of ["/reset-detail", "/gateway-detail"]) {
    const first = mockAgent.get(origin).intercept({ path });
    if (path === "/reset-detail") first.replyWithError(dropped());
    else first.reply(502, "temporary");
    mockAgent.get(origin).intercept({ path }).reply(200, "<p>2026-12-17 09:15</p>");
    const id = path === "/reset-detail" ? "web-news18a-dujia" : "web-saic-official-news";
    assert.equal((await fetchDetail(origin + path, { ...s, id }, need)).publishedAt?.toISOString(), "2026-12-17T01:15:00.000Z");
  }
  mockAgent.get(origin).intercept({ path: "/denied-detail" }).reply(403, "refused");
  await assert.rejects(fetchDetail(origin + "/denied-detail", s, need), /403/);
});

test("Top Gear keeps dated news and one copy of a review without scheduling body recovery", async () => {
  const { readFileSync } = await import("node:fs");
  const { admitListing } = await import("@aihot/backend/sources/filters");
  const s = JSON.parse(readFileSync(new URL("../industry/sources.json", import.meta.url), "utf8")).sources.find((r: SourceRow) => r.id === "web-topgear-uk");
  s.config.url = origin + "/topgear";
  const card = (path: string, title: string) => `<li class="dr-post"><h3><a class="discover-feed-item-link" href="${path}">${title}</a></h3><time datetime="2026-12-16T05:02:14Z"></time></li>`;
  const base = "https://www.topgear.com/";
  mockAgent.get(origin).intercept({ path: "/topgear" }).reply(200, [
    card(base+"car-reviews/polestar/5","Polestar 5 review"), card(base+"car-reviews/polestar/old","Polestar 5 review"),
    card(base+"car-news/electric/byd","BYD builds UK chargers"), card(base+"car-news/gaming/forza","Arcade race"),
    card(base+"car-news/list/best","Best EVs"), card(base+"car-news/top-gear-tv/show","TG on TV"),
    card(base+"car-news/electric/picks","Here are our favourites"), card("https://example.org/car-news/story","Other"),
  ].join(""));
  const items = admitListing(await fetchWebList(s), s);
  assert.deepEqual(items.map(x => x.title), ["Polestar 5 review", "BYD builds UK chargers"]);
  assert.ok(items.every(x => x.bodyStatus === "unconfirmed" && x.publishedAt?.toISOString() === "2026-12-16T05:02:14.000Z"));
});

test("overseas search keeps only relevant headlines from the requested site without paid recovery", async () => {
  const path = "/news?q=site%3Aexample.org%20BYD";
  const entries = [
    ["Chinese cars face tariffs", "auto.example.org"],
    ["Китайские автомобили на рынке", "example.org"],
    ["BYD opens a plant", "example.org"],
    ["China trade statistics", "example.org"],
    ["Used 2024 BYD SUV", "example.org"],
    ["Used EVs recalled over battery fires by BYD", "example.org"],
    ["Used cars for sale - BYD safety recall checked", "example.org"],
    ["Used BYD for sale - safety recall checked", "example.org"],
    ["Used 2025 BYD SUV for sale $24900 - safety recall completed", "example.org"],
    ["Geely sales", "wrongexample.org"],
  ].map(([title, host], i) => `<item><title>${title} - Daily</title><link>https://news.google.com/rss/articles/${i}</link><source url="https://${host}">Daily</source><pubDate>Wed, 16 Dec 2026 10:00:00 GMT</pubDate></item>`).join("");
  mockAgent.get(origin).intercept({ path }).reply(200, "<rss><channel>" + entries + "</channel></rss>");
  const result = await fetchRss({ ...source("rss", { feedUrl: origin + path }), id: "rss-overseas-example-org" });
  assert.deepEqual(result.candidates.map(c => c.title), ["Chinese cars face tariffs", "Китайские автомобили на рынке", "BYD opens a plant", "Used EVs recalled over battery fires by BYD"]);
  assert.ok(result.candidates.every(c => c.bodyStatus === "unconfirmed" && !c.bodyText && c.publishedAt));
});

test("overseas feeds strip only the matching source label and require a web publisher", async () => {
  const path = "/edition?q=site%3Aexample.org%20Geely";
  const entries = [
    ["Geely sales - down 12%", "https://example.org", "Daily"],
    ["BYD deliveries - Auto-News", "https://example.org", "Auto-News"],
    ["Economic outlook - China Auto-News", "https://example.org", "China Auto-News"],
    ["BYD new model - Daily", "ftp://example.org", "Daily"],
    ["Geely update - Daily", "https://www.stage.example.org", "Daily"],
    ["80 mg pills - Daily", "https://example.org", "Daily"],
    ["China erhöht die Zölle für Elektroautos - Daily", "https://example.org", "Daily"],
    ["Chirey retira 800 autos - Daily", "https://example.org", "Daily"],
    ["Wuling menarik ribuan mobil listrik - Daily", "https://example.org", "Daily"],
    ["GAC เรียกคืนรถยนต์ไฟฟ้า - Daily", "https://example.org", "Daily"],
    ["Чанган объявил отзыв автомобилей - Daily", "https://example.org", "Daily"],
  ].map(([title, publisher, name], i) => `<item><title>${title}</title><link>https://news.google.com/rss/articles/${i}</link><source url="${publisher}">${name}</source></item>`).join("");
  mockAgent.get(origin).intercept({ path }).reply(200, "<rss><channel>" + entries + "</channel></rss>");
  const result = await fetchRss({ ...source("rss", { feedUrl: origin + path }), id: "rss-overseas-example-org" });
  assert.deepEqual(result.candidates.map(c => c.title), [
    "Geely sales - down 12%", "BYD deliveries", "China erhöht die Zölle für Elektroautos",
    "Chirey retira 800 autos", "Wuling menarik ribuan mobil listrik", "GAC เรียกคืนรถยนต์ไฟฟ้า", "Чанган объявил отзыв автомобилей",
  ]);
});

test("supplemental French feeds keep available excerpts without requesting body recovery", async () => {
  for (const id of ["rss-bevolt", "rss-leblogauto", "rss-flotauto"]) {
    mockAgent.get(origin).intercept({ path: "/" + id }).reply(200,
      '<rss><channel><item><title>Industrie</title><link>https://example.org/article</link><description>Official summary</description></item></channel></rss>');
    const [item] = (await fetchRss({ ...source("rss", { feedUrl: origin + "/" + id }), id })).candidates;
    assert.equal(item!.excerpt, "Official summary");
    assert.equal(item!.bodyStatus, "none");
  }
});

test("FT Companies keeps RSS corrections and never schedules extraction of the subscription form", async () => {
  const s = { ...source("rss", { feedUrl: origin + "/companies" }), id: "rss-ft-companies" };
  for (const title of ["First headline", "Updated headline"]) {
    mockAgent.get(origin).intercept({ path: "/companies" }).reply(200,
      `<rss><channel><item><title>${title}</title><link>https://www.ft.com/content/example</link><description>News summary</description></item></channel></rss>`);
    const [item] = (await fetchRss(s)).candidates;
    assert.equal(item!.title, title);
    assert.equal(item!.excerpt, "News summary");
    assert.equal(item!.bodyStatus, "none");
    assert.equal(item!.bodyText, null);
  }
});

test("RSS, HTML and JSON listings recover from a dropped connection, a second drop fails", async () => {
  for (const [kind, path, body] of [
    ["rss", "/rss.xml", xml],
    ["web_list", "/blog", '<a href="/blog/post"><h3>A new post</h3><p>October 02, 2026</p></a>'],
    ["json_list", "/items", JSON.stringify([{ title: "A new post", url: origin + "/post" }])],
  ] as const) {
    mockAgent.get(origin).intercept({ path }).replyWithError(dropped());
    mockAgent.get(origin).intercept({ path }).reply(200, body);
    const items = kind === "rss" ? (await fetchRss(source(kind, { feedUrl: origin + path }))).candidates
      : kind === "web_list" ? await fetchWebList(source(kind, { url: origin + path, parseMode: "html", itemSelector: "a:has(h3)", titleSelector: "h3", publishedAtSelector: "p", publishedAtUtcOffset: "+00:00" }))
      : await fetchJsonList(source(kind, { url: origin + path, titlePaths: ["title"], urlTemplate: "{raw:url}" }));
    assert.equal(items.length, 1, kind);
    assert.match(items[0]!.title, /^A new /);
  }
  const failure = dropped("Socket closed");
  mockAgent.get(origin).intercept({ path: "/twice" }).replyWithError(failure).times(2);
  mockAgent.get(origin).intercept({ path: "/twice" }).reply(200, "Must not be read");
  await assert.rejects(fetchListing(origin + "/twice"), (error: Error) => (error.cause as NodeJS.ErrnoException)?.code === failure.code);
  assert.equal(mockAgent.pendingInterceptors().filter(i => i.path === "/twice").length, 1);
});

test("YouTube's intermittent 404 is retried with the same validators and accepts a valid 304", async () => {
  const s = source("rss", { feedUrl: youtube + channelPath });
  mockAgent.get(youtube).intercept({ path: channelPath }).reply(200, xml, { headers: { etag: '"saved"' } });
  const first = await fetchRss(s);
  assert.equal(first.candidates.length, 1);
  s.cursor = { rss: first.validator };
  for (const status of [404, 304]) {
    mockAgent.get(youtube).intercept({ path: channelPath, headers: { "if-none-match": '"saved"' } }).reply(status, "");
  }
  const second = await fetchRss(s);
  assert.equal(second.notModified, true);
  assert.deepEqual(second.candidates, []);
  assert.equal(second.validator.etag, '"saved"');
});

test("upstream 500 is retried once, but ordinary missing URLs and access/rate refusals are read once", async () => {
  mockAgent.get(origin).intercept({ path: "/temporary" }).reply(500, "Temporary error");
  mockAgent.get(origin).intercept({ path: "/temporary" }).reply(200, "Recovered");
  assert.equal((await fetchListing(origin + "/temporary")).text(), "Recovered");
  for (const [host, path, status] of [
    [origin, "/missing", 404], [origin, "/auth", 401], [origin, "/verify", 403], [origin, "/rate", 429],
    ["https://www.youtube.com.evil.invalid", channelPath, 404], [youtube, "/watch?v=missing", 404],
  ] as const) {
    let hits = 0;
    mockAgent.get(host).intercept({ path }).reply(status, () => { hits++; return "Refused"; }).persist();
    assert.equal((await fetchListing(host + path)).status, status);
    assert.equal(hits, 1, host + path);
  }
});

test("publishedAtPageData pairs a card's URL with the exact publish time in the page's embedded JSON", async () => {
  // 易车作者页形态：DOM 卡片只渲染日期（fills midnight），the embedded Nuxt JSON (URL-encoded, its quotes
  // escaped) carries publishTimestamp per entry, and the page prose has a bare "%" a naive decode throws on.
  const entry = (path: string, ts: number) => encodeURIComponent(
    `\\"coverImgs\\":[],\\"publishTimestamp\\":${ts},\\"ts\\":\\"x\\",\\"newsDetail\\":\\"${"z".repeat(400)}\\",\\"publishMode\\":0,\\"newsUrl\\":\\"${path}\\",\\"mLinkUrl\\":\\"https://m.example.com${path}\\"`,
  );
  const page = [
    '<div class="item"><h2 class="title"><a href="https://news.example.com/data/20261204/10115187112.html">One</a></h2>',
    '<div class="bottom-right"><span>2026-12-04</span></div></div>',
    '<div class="item"><h2 class="title"><a href="https://news.example.com/data/20261204/21115200959.html">Two</a></h2>',
    '<div class="bottom-right"><span>2026-12-04</span></div></div>',
    '<div class="item"><h2 class="title"><a href="https://news.example.com/data/20261204/30115300000.html">Three</a></h2>',
    '<div class="bottom-right"><span>2026-12-03</span></div></div>',
    `<script>window.__NUXT__=${entry("/data/20261204/10115187112.html", 1796390739000)};</script>`,
    `Progress is 100% ready. <script>window.__DATA=${entry("/data/20261204/30115300000.html", 1796304000000)};</script>`,
  ].join("");
  mockAgent.get(origin).intercept({ path: "/pagemeta" }).reply(200, page);
  const items = await fetchWebList(source("web_list", {
    url: origin + "/pagemeta", parseMode: "html", itemSelector: ".item", linkSelector: "h2.title a", titleSelector: "h2.title a",
    publishedAtSelector: ".bottom-right span", publishedAtUtcOffset: "+08:00", publishedAtPageData: true,
    allowUrlPrefixes: ["https://news.example.com/"],
  }));
  assert.equal(items.length, 3);
  assert.deepEqual(items.map((i) => i.publishedAt?.toISOString()), [
    "2026-12-04T13:25:39.000Z", // 21:25:39 Beijing: page data wins over the midnight the date fills
    "2026-12-03T16:00:00.000Z", // no pairing data: the listing's date-only reading (midnight Beijing) stays
    "2026-12-03T13:20:00.000Z", // the second entry's timestamp, on its own merit
  ]);
});
