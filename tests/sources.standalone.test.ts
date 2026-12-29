// Listing parsers on the page shapes Jina returns for real sites: card links that wrap an image, a title
// attribute, http links under https prefixes, and navigation that is no post. Also what made articles
// flip between versions: in-page anchors of an HTML listing and
// promotions a feed rotates inside its posts. A Next.js flight payload whose posts carry arrays of their
// own (LMSYS "categories":["sglang"]) was cut at the first "]" and read as no posts. A site that negotiates
// its language (Cursor) sent our default Chinese preference to its translation: a source's own language
// must reach every read of it. An announcement search (cninfo) is posted as a form, and its rows name
// no company: the title takes it from another field.
import "./setup.ts";
import assert from "node:assert/strict";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { after, test } from "node:test";
import { config } from "@aihot/backend/config";
import { extractFromUrl, pageRules } from "@aihot/backend/content/extract";
import { sanitizeBody, trimTrailingChrome } from "@aihot/backend/content/sanitize";
import { BROWSER_UA, DEFAULT_UA } from "@aihot/backend/lib/http-fetch";
import { unsupportedConfig } from "@aihot/backend/sources/config-keys";
import { fetchDetail, fetchWebList, fromHtml, fromMarkdown } from "@aihot/backend/sources/web-list";
import { fetchRss } from "@aihot/backend/sources/rss";
import { fetchJsonList, toDate } from "@aihot/backend/sources/json-list";
import { admitListing, noiseFiltered } from "@aihot/backend/sources/filters";
import { FetchError } from "@aihot/backend/sources/types";

const source = (config: Record<string, unknown>) => ({ id: "test-list", config }) as never;

const newsList = `<ul class="news">
  <li><a class="more" href="/index.html">更多</a><a class="post" href="/jgsj/zbys/wjfb/art/notice.html"><strong>第一条公告</strong></a><span class="fr">2026-11-16</span><p class="summary">第一条摘要</p></li>
  <li><a class="post" href="updates/second.html"><strong>第二条公告</strong></a><span class="fr">2026-11-15</span></li>
</ul>`;

const pages: Record<string, () => string> = {
  "/api/news.html": () => newsList,
  "/api/news.json": () => JSON.stringify({ data: { html: newsList } }),
  "/cdata-list": () => `<record><![CDATA[<li><a href="/posts/first">第一条公告</a><span>2026-11-17</span></li>]]></record>
    <record><![CDATA[<li><a href="/posts/second">第二条公告</a><span>2026-11-16</span></li>]]></record>`,
  "/summary-list": () => `<main>
    <article><a href="/posts/first">First post</a><p class="summary">A   card summary. <span class="more">查看更多&gt;</span></p></article>
    <article><a href="/posts/second">Second post</a><p class="summary" content="An attribute summary.">Visible text</p></article>
    <article><a href="/posts/third">Third post</a><p class="summary">Third   post</p></article>
    <article><a href="/posts/fourth">Fourth post</a><p class="summary"> <span class="more">查看更多&gt;</span></p></article>
  </main>`,
  // A news site's feed: a teaser that ends in "Read the full story", next to a post whose feed carries it whole.
  "/teaser.xml": () =>
    `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">` +
    `<entry><title>AMD is acquiring World Labs</title><link rel="alternate" href="https://example.org/amd-world-labs"/><published>2026-09-28T17:31:35-04:00</published>` +
    `<summary type="html">AMD announced today that it's acquiring World Labs.</summary>` +
    `<content type="html"><![CDATA[<p>${"AMD announced today that it is acquiring World Labs in an all-stock deal. ".repeat(8)}</p><p>Read the full story at Example News.</p>]]></content></entry>` +
    `<entry><title>A whole post</title><link rel="alternate" href="https://example.org/whole"/><published>2026-09-28T10:00:00Z</published>` +
    `<content type="html"><![CDATA[<p>${"The feed carries this post whole, paragraph after paragraph. ".repeat(30)}</p>]]></content></entry></feed>`,
  // A podcast whose feed summary is the whole episode note, in RSS and in Atom.
  "/notes.xml": () =>
    `<?xml version="1.0"?><rss version="2.0"><channel><title>Show</title><item><title>Episode 42</title><link>https://example.org/episodes/42</link>` +
    `<pubDate>Wed, 30 Sep 2026 00:00:00 GMT</pubDate><description>How leaders build confidence with their team.</description></item></channel></rss>`,
  "/notes.atom": () =>
    `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Episode 42</title><link rel="alternate" href="https://example.org/episodes/42"/>` +
    `<published>2026-09-30T00:00:00Z</published><summary type="html">How leaders build confidence with their team.</summary></entry></feed>`,
  // A list API that gives wall-clock times without a zone, and a page whose metadata does too.
  "/zoneless.json": () => JSON.stringify({ result: [{ id: "a", title: "采购公告", publishDate: "2026-09-30 17:43:58" }, { id: "b", title: "Zoned", publishDate: "2026-09-30T17:43:58Z" }, { id: "c", title: "Abbreviated zone", publishDate: "Wed, 30 Sep 2026 17:43:58 EST" }] }),
  "/zoneless-post": () => `<html><head><meta property="article:published_time" content="2026-09-30 17:43:58"></head><body><p>Post</p></body></html>`,
  // An article page that the site (cpcaauto) gives only to a read naming text/html in its Accept.
  "/picky-post": () => `<html><head><meta property="article:published_time" content="2026-12-27 09:30:00"></head><body><p>Post</p></body></html>`,
  // A Next.js page whose embedded posts hold arrays and brackets of their own.
  "/flight": () => `<html><body><script>self.__next_f.push([1,${JSON.stringify(`5:["$","div",null,{"children":[],"posts":${JSON.stringify([
    { slug: "first", title: "First [draft] post", categories: ["sglang", "news"] }, { slug: "second", title: "Second post", meta: { tags: [["a"]] } },
  ])},"after":["x"]}]\n`)}])</script></body></html>`,
  // A list API that gives calendar days as yyyymmdd.
  "/days.json": () => JSON.stringify({ data: { list: [{ seq: 695, ttl: "MCFlow", day: "20260922" }, { seq: 1, ttl: "Bad day", day: "20260230" }] } }),
  // Google Developers Blog: no date in the feed or in meta tags, only in JSON-LD.
  "/ld-post": () =>
    `<html><head><script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"WebSite","name":"Blog"},` +
    `{"@type":"BlogPosting","headline":"Turn REST APIs into MCP tools","datePublished":"2026-09-24"}]}</script></head><body><p>Post</p></body></html>`,
  // A site that negotiates its language: the article at /en/post, its translation at /zh/post.
  "/en/blog": () => `<a class="row" href="/en/post"><p>Improved token efficiency</p><time>Sep 23, 2026</time></a>`,
  "/en/post": () => article("Improved token efficiency", "Agents now finish longer runs with fewer tokens. ".repeat(8)),
  "/zh/post": () => article("提升 token 效率", "智能体现在能用更少的 token 完成更长的运行。".repeat(12)),
  "/en/feed.xml": () => `<rss version="2.0"><channel><item><title>Improved token efficiency</title><link>${site}/en/post</link><pubDate>Wed, 23 Sep 2026 12:00:00 GMT</pubDate></item></channel></rss>`,
  // liquid.ai/blog/lfm3 was 8.7 MB: the framework inlines the whole page payload again as script.
  "/large/post": () => article("LFM3", `Benchmarks for the new models. ${"Each row compares the same task. ".repeat(12)}</p><table><tr><th>Benchmark</th><th>LFM3</th></tr><tr><td><p>LiveClaw</p></td><td><p>45.60</p></td></tr></table><p>`)
    .replace("</body>", `<script>${"x".repeat(9 * 1024 * 1024)}</script></body>`),
  "/en/items.json": () => JSON.stringify([{ title: "Improved token efficiency", url: `${site}/en/post` }]),
  "/date-post": () => `<html><head><meta name="date" content="2026-09-11T19:58:33Z"></head><body><article><a href="/date-post">A real article</a><span title="Unix: 1789171113866">Sep 11, 2026</span></article></body></html>`,
  "/date-modified": () => `<meta property="article:modified_time" content="2026-10-14T00:00:00Z"><time itemprop="dateModified" datetime="2026-10-14T00:00:00Z">Updated today</time>`,
  "/date-unlabelled": () => `<time datetime="2026-10-14T00:00:00Z">2026-10-14</time>`,
  "/date-published": () => `<time itemprop="datePublished" datetime="2020-02-15T00:00:00Z">Published February 15, 2020</time>`,
  // A search API that answers 200 with a failure envelope: the reason is in message, and data is empty.
  "/error-envelope.json": () => JSON.stringify({ code: "200", success: false, message: "缺少必填参数", data: {} }),
  // The same failure under a field name no convention covers: the keys still show where the reason is.
  "/odd-envelope.json": () => JSON.stringify({ code: 500, errmsg: "参数错误", result: {} }),
  // The failure envelope most APIs use: data is null, so the path stops at a layer with no keys.
  "/null-envelope.json": () => JSON.stringify({ code: 1, msg: "token 已过期", data: null }),
  // An items path that points at an object, not an array.
  "/object-items.json": () => JSON.stringify({ total: 2, rows: [{ title: "A" }], items: { a: 1, b: 2 } }),
};
function article(title: string, text: string) {
  return `<html><head><title>${title}</title><meta property="article:published_time" content="2026-09-23T12:00:00Z"></head><body><article><h1>${title}</h1><p>${text}</p></article></body></html>`;
}
const requests: Array<{ path: string; language?: string; userAgent?: string; encoding?: string }> = [];
const server = http.createServer((req, res) => {
  const path = req.url ?? "";
  requests.push({ path, language: req.headers["accept-language"], userAgent: req.headers["user-agent"], encoding: req.headers["accept-encoding"] });
  if (path === "/consultations.json") {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      const accepted = req.method === "POST" && JSON.parse(body).pageNum === 1;
      res.writeHead(accepted ? 200 : 400, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { list: ["https://zxd.catarc.org.cn/zxd/portal/detail/zqyj/1", "https://example.org/other"]
        .map(url => ({ title: "汽车标准征求意见", url, zqyj_start_time: Date.parse("2026-12-14T00:00:00Z") })) } }));
    });
    return;
  }
  if (path === "/form.json") {
    // 巨潮资讯's announcement search: what its page posts as a form. The rows name no company.
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      const form = new URLSearchParams(body);
      const accepted = req.method === "POST" && req.headers["content-type"] === "application/x-www-form-urlencoded; charset=UTF-8"
        && form.get("pageNum") === "1" && form.get("stock") === "01211,gshk0001211";
      res.writeHead(accepted ? 200 : 400, { "content-type": "application/json" });
      res.end(JSON.stringify({ announcements: [
        { secName: "比亚迪股份", announcementTitle: "自愿公告2026年11月产销快报", announcementTime: Date.parse("2026-12-01T10:02:00Z"), adjunctUrl: "finalpage/2026-12-01/1225701018.PDF" },
        { secName: "", announcementTitle: "月报表", announcementTime: Date.parse("2026-12-01T10:00:00Z"), adjunctUrl: "finalpage/2026-12-01/1225701019.PDF" },
      ] }));
    });
    return;
  }
  if (path === "/news") {
    res.writeHead(302, { location: "/api/news.json" });
    return res.end();
  }
  if (path === "/en/post" && /^zh/.test(req.headers["accept-language"] ?? "")) {
    res.writeHead(307, { location: "/zh/post" });
    return res.end();
  }
  if (path === "/picky-post" && !/text\/html/.test(String(req.headers["accept"] ?? ""))) {
    res.writeHead(403, { "content-type": "text/html; charset=utf-8" });
    return res.end("refused");
  }
  const found = Object.hasOwn(pages, path);
  res.writeHead(found ? 200 : 404, { "content-type": path.endsWith(".json") ? "application/json" : "text/html; charset=utf-8" });
  res.end(found ? pages[path]!() : "");
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
const site = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
config.allowPrivateNetworkFetch = true;
after(() => new Promise<void>((resolve) => server.close(() => resolve())));

test("web lists extract HTML from a JSON field and resolve links against the final listing URL", async () => {
  const selectors = {
    itemSelector: ".news > li", linkSelector: "a.post", titleSelector: "strong",
    publishedAtSelector: ".fr", listSummarySelector: ".summary",
  };
  const wrapped = { ...selectors, url: `${site}/news`, htmlPath: "data.html" };
  assert.deepEqual(unsupportedConfig("web_list", wrapped), []);
  const expected = [
    { url: `${site}/jgsj/zbys/wjfb/art/notice.html`, title: "第一条公告", publishedAt: new Date("2026-11-16T00:00:00+08:00"), publicationTime: "2026-11-16", excerpt: "第一条摘要" },
    { url: `${site}/api/updates/second.html`, title: "第二条公告", publishedAt: new Date("2026-11-15T00:00:00+08:00"), publicationTime: "2026-11-15" },
  ];
  assert.deepEqual(await fetchWebList(source(wrapped)), expected);
  assert.deepEqual(await fetchWebList(source({ ...selectors, url: `${site}/api/news.html` })), expected);
});

test("web lists report the HTML path when the response cannot supply its string", async () => {
  for (const htmlPath of ["data.missing", "data"]) {
    await assert.rejects(fetchWebList(source({ url: `${site}/api/news.json`, htmlPath })),
      (error) => error instanceof FetchError && error.message.includes(`"${htmlPath}"`) && /string/.test(error.message));
  }
  await assert.rejects(fetchWebList(source({ url: `${site}/api/news.html`, htmlPath: "data.html" })),
    (error) => error instanceof FetchError && /data\.html.*response is not JSON/.test(error.message));
});

test("HTML web lists unwrap CDATA only when enabled", async () => {
  const listing = { url: `${site}/cdata-list`, itemSelector: "li", publishedAtSelector: "span" };
  const enabled = { ...listing, unwrapCdata: true };
  assert.deepEqual(unsupportedConfig("web_list", enabled), []);
  assert.deepEqual(unsupportedConfig("web_list", { ...listing, unwrapCdata: "true" }), ["unwrapCdata"]);
  assert.deepEqual(await fetchWebList(source(enabled)), [
    { url: `${site}/posts/first`, title: "第一条公告", publishedAt: new Date("2026-11-17T00:00:00+08:00"), publicationTime: "2026-11-17" },
    { url: `${site}/posts/second`, title: "第二条公告", publishedAt: new Date("2026-11-16T00:00:00+08:00"), publicationTime: "2026-11-16" },
  ]);
  await assert.rejects(fetchWebList(source(listing)), { message: "no items matched (html)" });
});

test("HTML list cards supply excerpts without requesting detail pages", async () => {
  const listing = { url: `${site}/summary-list`, itemSelector: "article" };
  const summary = { listSummarySelector: ".summary" };
  const drop = { listSummaryDropSelector: ".more" };
  assert.deepEqual(unsupportedConfig("web_list", { ...listing, ...summary, ...drop }), []);

  const start = requests.length;
  const excerpts = async (extra: Record<string, unknown>) => (await fetchWebList(source({ ...listing, ...extra }))).map((item) => item.excerpt);
  assert.deepEqual(await excerpts({}), [undefined, undefined, undefined, undefined]);
  assert.deepEqual(await excerpts(summary), ["A card summary. 查看更多>", "An attribute summary.", undefined, "查看更多>"]);
  assert.deepEqual(await excerpts({ ...summary, ...drop }), ["A card summary.", "An attribute summary.", undefined, undefined]);
  assert.deepEqual(requests.slice(start).map((hit) => hit.path), ["/summary-list", "/summary-list", "/summary-list"]);
});

test("Jina card links become posts with their own titles", () => {
  const md = [
    "[Skip to main content](http://example.org/blog/#main)",
    "[![Image 1: hero](https://cdn.example.org/a.jpg) ##### 智元发布GE-Act 2.0 新闻资讯 | 2026-09-20](https://example.org/blog/220.html \"智元发布GE-Act 2.0\")",
    "[![Image 2](https://cdn.example.org/b.png) ##### 小米18 Pro Max 测评 尾巴视频](http://example.org/blog/784.html)",
    "[![Image 3](https://cdn.example.org/c.png)](https://example.org/blog/carousel.html)",
    "# [Introducing v6](http://example.org/blog/introducing-v6)",
    "[2026](http://example.org/blog/2026) [Algorithms & Theory](http://example.org/blog/label/algorithms) [Next page](http://example.org/blog/page/2)",
  ].join("\n\n");
  const out = fromMarkdown(md, "https://example.org", source({ url: "https://r.jina.ai/http://example.org/blog/", allowUrlPrefixes: ["https://example.org/blog/"] }));
  assert.deepEqual(out, [
    { url: "https://example.org/blog/220.html", title: "智元发布GE-Act 2.0" },
    { url: "https://example.org/blog/784.html", title: "小米18 Pro Max 测评 尾巴视频" },
    { url: "https://example.org/blog/introducing-v6", title: "Introducing v6" },
  ]);
});

test("anchors into the listing page itself are navigation, not posts", () => {
  // mimo.xiaomi.com links its own sections (#paper, #blog, #join): all one address once the fragment goes.
  const html = [
    '<a href="/#paper">Paper</a>', '<a href="/#blog">Blog</a>', '<a href="https://example.org/#join">Join Us</a>',
    '<a href="/">Home</a>', '<a href="/blog/mimo-v2-6-tool-call">Diagnosing Tool-Call Repetition</a>',
  ].join("");
  const out = fromHtml(html, "https://example.org/", source({ url: "https://example.org/" }));
  assert.deepEqual(out.map((c) => c.url), ["https://example.org/blog/mimo-v2-6-tool-call"]);
});

test("posts addressed by a query on the listing's path are posts, its pages and filters are not", () => {
  // WordPress plain permalinks: every post is /?p=N on the listing's own path.
  const links: [string, string][] = [
    ["/?p=123", "First research announcement"], ["/?p=456&lang=en", "Second research announcement"],
    ["/?utm_source=nav", "Home with tracking"], ["/?paged=2", "Older posts page"], ["/?cat=3", "Research category"], ["/#about", "About this site"],
  ];
  const html = links.map(([href, text]) => `<a href="${href}">${text}</a>`).join("");
  const md = links.map(([href, text]) => `[${text}](https://example.org${href})`).join("\n\n");
  const posts = ["https://example.org/?p=123", "https://example.org/?p=456&lang=en"];
  assert.deepEqual(fromHtml(html, "https://example.org/", source({ url: "https://example.org/" })).map((c) => c.url), posts);
  assert.deepEqual(fromMarkdown(md, "https://example.org/", source({ url: "https://r.jina.ai/https://example.org/" })).map((c) => c.url), posts);
  // The listing's own query in another order, with tracking and a page number, is still the listing.
  const filtered = source({ url: "https://example.org/news?lang=en&kind=ai" });
  const out = fromHtml('<a href="/news?kind=ai&lang=en&utm_medium=x&page=2">Next page of news</a><a href="/news?kind=ai&lang=en&id=7">A news post</a>', "https://example.org/", filtered);
  assert.deepEqual(out.map((c) => c.url), ["https://example.org/news?kind=ai&lang=en&id=7"]);
  // Hosts still compare as written: www is another host.
  assert.equal(fromHtml('<a href="https://www.example.org/">Home on www</a>', "https://example.org/", source({ url: "https://example.org/" })).length, 1);
});

test("promotions a feed rotates inside its posts are left out of the body and media", async () => {
  // Microsoft Research's feed puts a different podcast or product promotion into each post on every load.
  const promo = (label: string, name: string) =>
    `<div class="border-bottom border-top mt-5 mb-5 msr-promo text-center alignwide" data-bi-aN="promo">` +
    `<p class="msr-promo__label text-uppercase"><span>${label}</span></p><div class="row"><div class="msr-promo__content">` +
    `<img src="https://example.org/${name}.jpg"><h2 class="h4">${name}</h2><p>Join Microsoft researchers.</p><a href="https://example.org/podcast">Listen now</a></div></div></div>`;
  const post = (p: string) => `<p>Skala is now available in the tools scientists use.</p><img src="/chart.png">${p}<p>From community release to native integration.</p><img data-src="/detail.png">`;
  const a = sanitizeBody(post(promo("PODCAST SERIES", "Ideas")), "https://example.org/post");
  const b = sanitizeBody(post(promo("", "Foundry Labs")), "https://example.org/post");
  assert.equal(a, b, "the same post whichever promotion it carried");
  assert.ok(!/PODCAST SERIES|Ideas|Foundry Labs|Listen now/.test(a));
  assert.ok(a.includes("native integration"), "the post's own text stays");
  for (const name of ["Ideas", "Foundry Labs"]) {
    const html = post(promo("PODCAST SERIES", name));
    pages["/promo.xml"] = () => `<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><item><title>Research</title><link>https://example.org/post</link><enclosure type="image/jpeg" url="https://example.org/cover.jpg"/><content:encoded><![CDATA[${html}]]></content:encoded></item></channel></rss>`;
    pages["/promo.atom"] = () => `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Research</title><link href="https://example.org/post"/><content type="html"><![CDATA[${html}]]></content></entry></feed>`;
    for (const path of ["/promo.xml", "/promo.atom"]) {
      const [item] = (await fetchRss({ id: "test-feed", config: { feedUrl: site + path, summaryIsBody: true }, participation_mode: "editorial" } as never)).candidates;
      assert.equal(item!.bodyHtml, a);
      assert.deepEqual(item!.media, [
        ...(path === "/promo.xml" ? [{ kind: "image", url: "https://example.org/cover.jpg" }] : []),
        { kind: "image", url: "https://example.org/chart.png" },
        { kind: "image", url: "https://example.org/detail.png" },
      ]);
    }
  }
});

test("related story cards inside feed content do not change the article body or media", async () => {
  const body = '<p>Seven new models are available.</p><img src="/chart.png">';
  for (const recommendation of ["Model announcement", "Keynote transcript"]) {
    const html = `${body}<section><h2>Related Stories</h2><div><article><h3><a href="/recommended">${recommendation}</a></h3><img src="/${recommendation}.png"></article></div></section><p>Published on the official blog.</p>`;
    pages["/related.xml"] = () => `<rss xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><item><title>Seven models</title><link>https://example.org/post</link><content:encoded><![CDATA[${html}]]></content:encoded></item></channel></rss>`;
    const [item] = (await fetchRss({ id: "test-feed", config: { feedUrl: site + "/related.xml", summaryIsBody: true }, participation_mode: "editorial" } as never)).candidates;
    assert.equal(item!.bodyText, "Seven new models are available. Published on the official blog.");
    assert.deepEqual(item!.media, [{ kind: "image", url: "https://example.org/chart.png" }]);
  }
  const authored = "<section><h2>Related work</h2><p>We compare earlier research.</p></section>";
  assert.match(sanitizeBody(authored), /We compare earlier research/);
});

test("a listing that links other articles in its teasers takes only the links that begin a line", () => {
  // A news listing through Jina: each headline stands on its own line; its teaser links older stories inline.
  const md = [
    "### [Amodei critics target Trump with hit piece before White House dinner](https://example.org/2026/09/27/amodei)",
    "[![Image 3: Scoop](https://example.org/a.jpg)](https://example.org/2026/09/27/dinner)",
    "[Scoop: Anthropic's Dario Amodei to have White House dinner](https://example.org/2026/09/27/dinner)",
    "[How Ed Sheeran's U.S. tour went off the rails in 3 weeks](https://example.org/2026/09/25/sheeran)[![Image 12: Ed Sheeran](https://example.org/b.jpg)](https://example.org/2026/09/25/sheeran)",
    "Ed Sheeran's two Gillette Stadium shows were canceled Friday, capping a [chaotic three weeks](https://example.org/2026/09/15/sheeran-loop).",
    "**Why it matters:** AI is energy-hungry. [Political divides](https://example.org/2026/09/24/climate-politics) can slow progress.",
    "[Go deeper (3 min. read)](https://example.org/2026/09/25/sheeran)",
  ].join("\n\n");
  const config = { url: "https://r.jina.ai/https://example.org/technology", allowUrlPrefixes: ["https://example.org/2"], linksStartLine: true };
  assert.deepEqual(fromMarkdown(md, "https://example.org", source(config)).map((c) => c.title), [
    "Amodei critics target Trump with hit piece before White House dinner",
    "Scoop: Anthropic's Dario Amodei to have White House dinner",
    "How Ed Sheeran's U.S. tour went off the rails in 3 weeks",
  ]);
  assert.equal(fromMarkdown(md, "https://example.org", source({ ...config, linksStartLine: undefined })).length, 5, "without the option prose links count");
});

test("feed text that only teases the article is a summary: the page is fetched before judging", async () => {
  const read = await fetchRss({ id: "test-feed", config: { feedUrl: `${site}/teaser.xml` }, participation_mode: "editorial", cursor: null } as never, { force: true });
  const [teaser, whole] = read.candidates;
  assert.equal(teaser!.bodyStatus, "pending");
  assert.equal(teaser!.bodyText, null);
  assert.equal(teaser!.excerpt, "AMD announced today that it's acquiring World Labs.");
  assert.equal(whole!.bodyStatus, "ok");
  assert.ok(whole!.bodyText!.length > 1200);
  // Discussion sources only need what the feed says; one a module reads (sources.uses) is read whole.
  const signal = await fetchRss({ id: "test-feed", config: { feedUrl: `${site}/teaser.xml` }, participation_mode: "hot_signal", uses: [], cursor: null } as never, { force: true });
  assert.equal(signal.candidates[0]!.bodyStatus, "ok");
  const used = await fetchRss({ id: "test-feed", config: { feedUrl: `${site}/teaser.xml` }, participation_mode: "isolated", uses: ["free-tokens"], cursor: null } as never, { force: true });
  assert.equal(used.candidates[0]!.bodyStatus, "pending");
  assert.equal(used.candidates[0]!.bodyText, null);
});

test("a source that declares its feed summary the body keeps a short one, in RSS and Atom; a teaser is still a summary", async () => {
  const note = "How leaders build confidence with their team.";
  const read = async (path: string, summaryIsBody?: boolean) =>
    (await fetchRss({ id: "test-feed", config: { feedUrl: `${site}${path}`, ...(summaryIsBody ? { summaryIsBody } : {}) }, participation_mode: "editorial", cursor: null } as never, { force: true })).candidates;
  for (const path of ["/notes.xml", "/notes.atom"]) {
    const [plain] = await read(path);
    assert.deepEqual([plain!.bodyStatus, plain!.bodyText, plain!.excerpt], ["pending", null, note], `${path}: a short summary sends the item to its page`);
    const [declared] = await read(path, true);
    assert.deepEqual([declared!.bodyStatus, declared!.bodyText, declared!.excerpt], ["ok", note, note], `${path}: declared, it is the body`);
  }
  assert.equal((await read("/teaser.xml", true))[0]!.bodyStatus, "pending", "a teaser still asks for the page");
  const alternate = await fetchRss({ id: "test-feed", config: { feedUrl: `${site}/teaser.xml`, detail: { bodyUrlSuffix: ".patch" } }, participation_mode: "isolated", uses: ["free-tokens"], cursor: null } as never, { force: true });
  assert.ok(alternate.candidates.length);
  assert.ok(alternate.candidates.every((c) => c.bodyStatus === "pending"), "an explicit body alternate also replaces long commit summaries");
});

test("hidden page parts are dropped whole, and a news page's closing blocks are trimmed", () => {
  // microsoft.ai posts carry <template> blocks of base64 that became 330,000 characters of "body".
  const html = sanitizeBody(
    `<p>MAI-Transcribe-2 is our most capable transcription model.</p><template><div><p>${"QUFB".repeat(500)}</p></div></template>` +
      `<svg><text>chart label</text></svg><p>Energy <math><mi>E</mi><annotation encoding="application/x-tex">E=mc^2</annotation></math> matters.</p>`,
    "https://example.org/post",
  );
  assert.ok(!/QUFB|chart label|mc\^2/.test(html), html);
  assert.ok(html.includes("most capable transcription model") && html.includes("Energy E matters"));
  // A linked chart in a paragraph of its own survives, also when a translation is cleaned again.
  const chart = '<p><a href="https://example.org/chart.png"><img src="https://example.org/chart.png" alt="B200 prices"></a></p>';
  assert.ok(sanitizeBody(sanitizeBody(`<p>Prices doubled.</p>${chart}<p> </p>`)).includes('alt="B200 prices"'));
  assert.equal(sanitizeBody("<p>Text.</p><p> <br></p><p><a href=\"https://example.org/\"></a></p>"), "<p>Text.</p>");
  // A newsletter wraps each picture in a link to its full size, with the picture inside a frame and icon buttons beside it.
  const figure =
    '<div class="captioned-image-container"><figure><a class="image-link" href="https://cdn.example.org/full.jpeg">' +
    '<div class="image2-inset"><picture><source type="image/webp" srcset="https://cdn.example.org/w_424.webp 424w">' +
    '<img src="https://cdn.example.org/w_1456.jpeg" width="500" height="625" alt=""></picture>' +
    '<div class="image-link-expand"><div><button type="button"><svg viewBox="0 0 20 20"><path d="M2 7"></path></svg></button></div></div>' +
    '</div></a><figcaption>Agents claimed an improvement.</figcaption></figure></div>';
  const kept = sanitizeBody(`<p>Results below.</p>${figure}<p>Next section.</p>`, "https://example.org/p/post");
  // The frame is not a paragraph: Markdown cannot hold one inside a link.
  assert.equal(kept, '<p>Results below.</p><figure><a href="https://cdn.example.org/full.jpeg"><picture><img src="https://cdn.example.org/w_1456.jpeg" width="500" height="625" alt=""></picture></a>' +
    "<figcaption>Agents claimed an improvement.</figcaption></figure><p>Next section.</p>");
  assert.equal(sanitizeBody(kept, "https://example.org/p/post"), kept, "cleaning again keeps it");
  assert.ok(sanitizeBody('<a href="https://example.org/t"><div>Title</div><div>Teaser</div></a>').includes("<p>Title</p><p>Teaser</p>"), "text in a link keeps its lines");
  // Links with nothing to show inside still go, however deep: an empty frame, an icon, a tracking pixel.
  for (const empty of ['<a href="https://example.org/a"><div><span> </span></div></a>', '<a href="https://example.org/b"><div><svg><path d="M1 1"></path></svg></div></a>', '<a href="https://example.org/c"><div><img src="https://example.org/px.gif" width="1" height="1"></div></a>']) {
    assert.equal(sanitizeBody(`<p>Text.</p><p>${empty}</p>`), "<p>Text.</p>", empty);
  }
  // A news site ends every article the same way.
  const article = "<p>MongoDB’s shares dropped by more than 17%.</p><h2>Topics</h2><p>More on the deal.</p><p>Subscribe to our plan to get the API.</p>";
  assert.equal(trimTrailingChrome(`${article}<p>Topics</p><p>Subscribe for the industry’s biggest tech news</p><h2>Latest in AI</h2>`), article);
  assert.equal(trimTrailingChrome(article), article);
});

test("a Chinese page's credit line and share headings go, its last sentence stays", () => {
  const article = "<p>合资品牌已经不再只是慢了一步的旁观者。</p><p>竞争格局都将是另一番景象。</p>";
  // A credit line is a whole block of its own, and it ends with a full stop like any other sentence.
  assert.equal(trimTrailingChrome(`${article}<p>某某网原创文章，未经授权禁止转载。详情见转载须知。</p>`), article);
  // Some pages put the share block after the credit line, others before it, and the headings come bare.
  assert.equal(trimTrailingChrome(`${article}<p>某某网原创文章，未经授权禁止转载。详情见转载须知。</p><p>分享：</p><p>相关文章</p>`), article);
  assert.equal(trimTrailingChrome(`${article}<p>分享：</p><p>相关文章</p><p>某某网原创文章，未经授权禁止转载。详情见转载须知。</p>`), article);
  // A bare image or video closing the body is the article's own, not an empty block.
  for (const media of ['<img src="https://example.org/a.png">', '<video src="https://example.org/a.mp4" controls></video>']) {
    assert.equal(trimTrailingChrome(`${article}${media}`), `${article}${media}`);
  }
  // An empty block between the article and its footer does not stop the trim.
  assert.equal(trimTrailingChrome(`${article}<p>某某网原创文章，未经授权禁止转载。详情见转载须知。</p><p></p><p>分享：</p><p>相关文章</p>`), article);
  // An article that simply ends on a rule or a blank paragraph keeps it.
  assert.equal(trimTrailingChrome(`${article}<hr>`), `${article}<hr>`);
  assert.equal(trimTrailingChrome(`${article}<p></p>`), `${article}<p></p>`);
  // The credit line can be split by links, and still goes with the body's last full stop.
  assert.equal(
    trimTrailingChrome(`${article}<p>某某网原创文章，<a href="https://example.org/terms">未经授权禁止转载</a>。详情见<a href="https://example.org/reprint">转载须知</a>。</p>`),
    article,
  );
  assert.equal(
    trimTrailingChrome("<p>循环还在加速，而我们到底何时踩刹车。（本文首发于某某App，作者｜某某）</p>"),
    "<p>循环还在加速，而我们到底何时踩刹车。</p>",
  );
  // A sentence that merely mentions a credit line is the article's own text.
  assert.equal(trimTrailingChrome("<p>该站声明未经授权禁止转载，但这篇报道仍然可以引用。</p>"), "<p>该站声明未经授权禁止转载，但这篇报道仍然可以引用。</p>");
  // And a page that ends with an ordinary sentence keeps it.
  assert.equal(trimTrailingChrome("<p>这句话就是文章的结尾。</p>"), "<p>这句话就是文章的结尾。</p>");
  // A long body costs one pass over its tail, so thousands of its own full stops change nothing.
  const long = "<p>这一句是正文。</p>".repeat(3000);
  assert.equal(trimTrailingChrome(`${long}<p>某某网原创文章，未经授权禁止转载。详情见转载须知。</p>`), long);
  // And so does a long last block that carries the credit itself.
  const sentences = "这一句是正文。".repeat(3000);
  assert.equal(trimTrailingChrome(`<p>前文。</p><p>${sentences}某某网原创文章，未经授权禁止转载。</p>`), `<p>前文。</p><p>${sentences}</p>`);
  assert.equal(trimTrailingChrome(`<p>前文。</p><p>${sentences}（本文首发于某某App）</p>`), `<p>前文。</p><p>${sentences}</p>`);
});

test("a Chinese closing sentence about a reprint or a copyright is the article's own", () => {
  const before = "<p>前文。</p>";
  for (const end of [
    "<p>法院认定该公司未经授权转载了大量文章。</p>",
    "<p>法院认定，AI 生成图片的版权归使用者所有。</p>",
    // The same sentence as a block of its own after another block, not only as the whole body.
    "<p>该站声明未经授权禁止转载，但这篇报道仍然可以引用。</p>",
    "<p>前文很长。法院最终认定，该公司未经授权转载了大量文章。</p>",
    // A conclusion that reads exactly like a credit after its own opening words.
    "<p>法院认定，版权归创作者所有。</p>",
    "<p>法院裁定，未经许可不得转载。</p>",
    "<p>结论如此。（论文的实验细节见本文首发时附带的数据）</p>",
    "<p>法院认定涉案作品为原创，版权归创作者所有。</p>",
    "<p>前文很长。法院认定涉案作品为原创，版权归创作者所有。</p>",
    "<p>平台上的原创内容，版权归创作者所有。</p>",
    "<p>结论如此。（本文首发时附带的数据集现已开放下载）</p>",
    "<p>详见项目主页的版权声明。</p>",
    // A rule about someone else's work, in the same words a credit uses.
    "<p>新规很明确。未经作者授权，平台不得转载。</p>",
    "<p>未经作者授权，平台不得转载。</p>",
    "<p>结论很简单。图片版权归摄影师所有。</p>",
    "<p>运行即可看到结果。（编译：make all）</p>",
    "<p>结论如此。（本文首发于 2023 年，数据已更新）</p>",
  ]) assert.equal(trimTrailingChrome(before + end), before + end);
  // The site's own label in front of the notice, and a copyright line that names what it covers, are still credits.
  for (const credit of ["某某网原创稿件，未经许可，不得转载。", "本文版权归某某网所有。", "版权归原作者所有。详见《版权声明》。", "责任编辑：某某"]) {
    assert.equal(trimTrailingChrome(`${before}<p>${credit}</p>`), before);
  }
  // A credit after the last sentence of the same block goes, and that sentence stays, however short.
  assert.equal(trimTrailingChrome(`${before}<p>正文最后一句。某某网原创文章，未经授权禁止转载。</p>`), `${before}<p>正文最后一句。</p>`);
  // A link that held only the credit goes with it.
  assert.equal(
    trimTrailingChrome(`${before}<p>正文最后一句。某某网原创文章，<a href="https://example.org/terms">未经授权禁止转载</a>。</p>`),
    `${before}<p>正文最后一句。</p>`,
  );
  // Only the last block is read and tidied: a credit before a closing image, and the blank spans of other blocks, stay.
  const pictured = `${before}<p>图前一句。（本文首发于某某App）</p><img src="https://example.org/a.png">`;
  assert.equal(trimTrailingChrome(pictured), pictured);
  assert.equal(
    trimTrailingChrome(`<p>OpenAI<span> </span>API。</p><p>正文最后一句。某某网原创文章，未经授权禁止转载。</p>`),
    `<p>OpenAI<span> </span>API。</p><p>正文最后一句。</p>`,
  );
  // Only what the cut emptied is tidied: a blank span between the last block's own words stays.
  assert.equal(
    trimTrailingChrome(`${before}<p>OpenAI<span> </span>API。某某网原创文章，未经授权禁止转载。</p>`),
    `${before}<p>OpenAI<span> </span>API。</p>`,
  );
  // Cutting the credit keeps the escaped text in front of it escaped.
  assert.equal(
    trimTrailingChrome(`${before}<p>&lt;img src=x onerror=alert(1)&gt;正文。（本文首发于某某App，作者｜某某）</p>`),
    `${before}<p>&lt;img src=x onerror=alert(1)&gt;正文。</p>`,
  );
});

test("news digests are dropped at listing admission while single events stay", () => {
  const source = { config: { ingestNoiseFilter: { keepIfMatches: ["沃尔沃"] } } };
  const drop = (title: string) => noiseFiltered({ title, url: "https://example.org/a" }, source);
  for (const title of [
    "【国际快讯】曝沃尔沃汽车与吉利洽谈工厂相关交易；欧洲议会表决弱化2035年汽车减排目标；斯凯孚出售汽车密封件业务",
    "汽车早报｜奔驰辟谣召回短信 广汽公布月销量", "车企发布财报；新车亮相丨汽车早参",
    "新闻早班车 | 客车交付 | 新品牌上市", "【行业政策】一周要闻回顾-20261214",
    "IT早报 1205：消息甲；消息乙", "2026广州车展重点新车盘点——自主品牌篇",
    "12月重点上市新车汇总 问界新M7/领克900L领衔", "【汽车新闻综述】多家车企发布新动向",
    "吉利银河M8、新款岚图泰山上市｜一周车闻", "新能源汽车周报（11月第三周）",
  ]) assert.equal(drop(title), true, title);
  for (const title of [
    "【快讯】领克900L上市", "【国际快讯】沃尔沃确认与吉利洽谈工厂交易",
    "沃尔沃发布会要点汇总", "单车配置盘点", "车展速递丨新车上市", "上市一周年回顾",
    "时代周报：车企回应传闻", "产销数据：销量增长；出口创新高；库存下降",
  ]) assert.equal(drop(title), false, title);
});

test("noise words match whatever their case", () => {
  // 笔记本 is noise, but the lower-case exemption agent keeps a post about an Agent product.
  const source = { config: { ingestNoiseFilter: { dropMarkers: ["笔记本", "iphone"], keepIfMatches: ["agent"] } } } as never;
  const c = (title: string, excerpt: string) => ({ url: "https://example.org/a", title, excerpt }) as never;
  assert.equal(noiseFiltered(c("Manus：正组建团队开发面向国内市场的产品", "与笔记本厂商合作的 Agent 产品"), source), false);
  assert.equal(noiseFiltered(c("新款笔记本开售", "首发价 4999 元"), source), true);
  assert.equal(noiseFiltered(c("iPhone 18 开售", ""), source), true);
});

test("a time without a zone is read in the source's offset, in JSON lists and in detail page metadata", async () => {
  const list = async (extra: Record<string, unknown> = {}) => (await fetchJsonList({ id: "test-json", config: { url: `${site}/zoneless.json`, itemsPath: "result", titlePaths: ["title"], urlTemplate: "https://example.org/p/{id}", publishedAtPath: "publishDate", ...extra } } as never))
    .map((c) => c.publishedAt?.toISOString());
  assert.deepEqual(await list(), ["2026-09-30T09:43:58.000Z", "2026-09-30T17:43:58.000Z", "2026-09-30T22:43:58.000Z"], "+08:00 by default, as list pages; a time with its zone keeps it");
  assert.deepEqual(await list({ publishedAtUtcOffset: "+00:00" }), ["2026-09-30T17:43:58.000Z", "2026-09-30T17:43:58.000Z", "2026-09-30T22:43:58.000Z"]);
  const detail = async (offset?: string) => (await fetchDetail(`${site}/zoneless-post`, { id: "test-feed", config: { detail: { maxFetches: 20, publishedAtUtcOffset: offset } } } as never, { date: true, title: false, summary: false, body: false })).publishedAt?.toISOString();
  assert.deepEqual([await detail(), await detail("+00:00")], ["2026-09-30T09:43:58.000Z", "2026-09-30T17:43:58.000Z"]);
});

test("an article page is asked for as HTML, so a site that refuses reads naming no Accept is still read", async () => {
  const got = await fetchDetail(`${site}/picky-post`, { id: "test-feed", config: { detail: { maxFetches: 20 } } } as never, { date: true, title: false, summary: false, body: false });
  assert.equal(got.publishedAt?.toISOString(), "2026-12-27T01:30:00.000Z");
});

test("a list API that takes a form is posted as one, and a title template names the company its rows leave out", async () => {
  const config = { url: `${site}/form.json`, method: "POST", bodyForm: { pageNum: 1, stock: "01211,gshk0001211" }, itemsPath: "announcements",
    titleTemplate: "{raw:secName}：{raw:announcementTitle}", titlePaths: ["announcementTitle"], publishedAtPath: "announcementTime", publishedAtUnit: "epoch_ms",
    urlTemplate: "https://static.cninfo.com.cn/{raw:adjunctUrl}", summaryPaths: ["announcementTitle"], summaryIsBody: true };
  assert.deepEqual(unsupportedConfig("json_list", config), []);
  const announcements = await fetchJsonList(source(config));
  assert.deepEqual(announcements.map(c => [c.title, c.url, c.bodyText]), [
    ["比亚迪股份：自愿公告2026年11月产销快报", "https://static.cninfo.com.cn/finalpage/2026-12-01/1225701018.PDF", "自愿公告2026年11月产销快报"],
    ["月报表", "https://static.cninfo.com.cn/finalpage/2026-12-01/1225701019.PDF", "月报表"],
  ], "a row without the company falls back to its own title");
  assert.deepEqual(unsupportedConfig("json_list", { ...config, bodyForm: "pageNum=1" }), ["bodyForm"]);
  assert.deepEqual(unsupportedConfig("json_list", { ...config, bodyForm: { pageNum: 1, stock: ["01211"] } }), ["bodyForm"]);
  assert.deepEqual(unsupportedConfig("json_list", { ...config, bodyJson: { pageNum: 1 } }), ["bodyForm"], "one request body");
  assert.deepEqual(unsupportedConfig("json_list", { ...config, titleTemplate: "公告" }), ["titleTemplate"], "a template that names no field gives every row the same title");
  assert.deepEqual(unsupportedConfig("json_list", { ...config, sectionIds: [1], url: `${site}/form.json?section={section}` }), ["sectionIds"], "sections are GET");
});

test("posts embedded in a flight payload keep their own arrays and brackets inside strings", async () => {
  const posts = await fetchJsonList({ id: "test-json", config: { url: `${site}/flight`, mode: "html_json_key", jsonKey: "posts", titlePaths: ["title"], urlTemplate: "https://example.org/blog/{slug}" } } as never);
  assert.deepEqual(posts.map((c) => [c.title, c.url]), [["First [draft] post", "https://example.org/blog/first"], ["Second post", "https://example.org/blog/second"]]);
});

test("a malformed JSON link field does not discard the following articles", async () => {
  pages["/slugs.json"] = () => JSON.stringify([0, { toString: null }, "\ud860", "  ", "版 本"].map(slug => ({ title: "Release", slug })));
  const listing = { url: site + "/slugs.json", titlePaths: ["title"], urlTemplate: "https://example.org/{slug}" };
  assert.deepEqual((await fetchJsonList(source(listing))).map(item => item.url), ["https://example.org/0", "https://example.org/%E7%89%88%20%E6%9C%AC"]);
  await assert.rejects(fetchJsonList(source({ ...listing, urlTemplate: "https://example.org/{missing}" })), /no items mapped/);
});

test("a broken JSON article address uses a valid configured fallback without changing valid links", async () => {
  const good = "https://example.org/post/?from=a#part";
  pages["/links.json"] = () => JSON.stringify(["http://[", "/relative", good].map((url, id) =>
    ({ title: "Release", id, url, date: "2026-11-01" })));
  const listing = { url: site + "/links.json", titlePaths: ["title"], urlTemplate: "{raw:url}", publishedAtPath: "date" };
  const items = await fetchJsonList(source({ ...listing, urlTemplateFallback: "https://example.org/{id}", publishedAtForFallbackUrl: true }));
  assert.deepEqual(items.map(item => [item.url, item.listingDatesOriginal]), [
    ["https://example.org/0", true], ["https://example.org/1", true], [good, undefined],
  ]);
  assert.deepEqual((await fetchJsonList(source(listing))).map(item => item.url), [good]);
  await assert.rejects(fetchJsonList(source({ ...listing, urlTemplate: "http://[", urlTemplateFallback: "/{id}" })), /no items mapped/);
});

test("a malformed numeric filter value cannot interrupt a JSON listing", async () => {
  pages["/scores.json"] = () => JSON.stringify([{ toString: null }, "9", 10, "11", "Infinity", "1e400"].map((score, id) => ({ title: "Release", id, score })));
  const listing = { url: site + "/scores.json", titlePaths: ["title"], urlTemplate: "https://example.org/{id}", minNumeric: { path: "score", min: 10 } };
  assert.deepEqual((await fetchJsonList(source(listing))).map(item => item.url), ["https://example.org/2", "https://example.org/3"]);
});

test("missing JSON epoch fields stay undated without losing an explicit zero", () => {
  for (const unit of ["epoch_s", "epoch_ms"]) {
    for (const value of ["  ", [], [null], [1700000020]]) {
      assert.deepEqual(toDate(value, unit, undefined), { publishedAt: null, publicationTime: null });
    }
    for (const zero of [0, "0"]) assert.equal(toDate(zero, unit, undefined).publicationTime, "1970-01-01T00:00:00.000Z");
  }
});

test("dates in yyyymmdd and in JSON-LD are read", async () => {
  const days = await fetchJsonList({ id: "test-json", config: { url: `${site}/days.json`, itemsPath: "data.list", titlePaths: ["ttl"], urlTemplate: "https://example.org/blog/view?seq={seq}", publishedAtPath: "day", publishedAtUnit: "yyyymmdd" } } as never);
  assert.deepEqual(days.map((c) => c.publishedAt?.toISOString() ?? null), ["2026-09-21T16:00:00.000Z", null], "calendar days use the source offset; February 30 is no date");
  const got = await fetchDetail(`${site}/ld-post`, { id: "test-feed", config: { detail: { maxFetches: 20 } } } as never, { date: true, title: false, summary: false, body: false });
  assert.equal(got.publishedAt?.toISOString(), "2026-09-23T16:00:00.000Z");
  assert.equal(got.publicationTime, "2026-09-24");
});

test("an items path that is not an array names the layer it stopped at, that layer's keys, and the API's reason", async () => {
  const items = (path: string, file: string) => fetchJsonList({ id: "test-json", config: { url: `${site}/${file}`, itemsPath: path, titlePaths: ["title"], urlTemplate: "{raw:url}" } } as never);
  await assert.rejects(items("data.items", "error-envelope.json"),
    /items path data\.items did not resolve to an array: found nothing at data \(keys: none\); upstream said: 缺少必填参数/);
  await assert.rejects(items("data.rows", "odd-envelope.json"),
    /found nothing at \(root\) \(keys: code, errmsg, result\)/, "a reason under an uncommon field is still visible as a key");
  await assert.rejects(items("items", "object-items.json"),
    /found an object with keys a, b/);
  await assert.rejects(items("data.items", "null-envelope.json"),
    /items path data\.items did not resolve to an array: found nothing at data \(null\); upstream said: token 已过期/);
  await assert.rejects(items("items.a.rows", "object-items.json"),
    /found nothing at items\.a \(a number\)/);
});

test("a source's language reaches its listing, detail page and article body, which stay in that language", async () => {
  const EN = "en-US,en;q=0.9";
  const sent = (path: string) => requests.filter((hit) => hit.path === path).at(-1)?.language;
  const listing = { url: `${site}/en/blog`, parseMode: "html", itemSelector: "a.row", titleSelector: "p", publishedAtSelector: "time", publishedAtUtcOffset: "+00:00" };
  const web = source({ ...listing, acceptLanguage: EN, detail: { publishedAtSelector: "meta[property='article:published_time']" } });
  const [item] = await fetchWebList(web);
  assert.equal(sent("/en/blog"), EN);
  assert.equal(item?.url, `${site}/en/post`, "the article keeps its own address");
  const detail = await fetchDetail(item!.url, web, { date: true, title: false, summary: false, body: true });
  assert.match(detail.body?.text ?? "", /^Agents now finish/);
  const body = await extractFromUrl(item!.url, "article:fixture", pageRules({ acceptLanguage: EN }));
  assert.match(body?.text ?? "", /^Agents now finish/);
  assert.equal(requests.some((hit) => hit.path === "/zh/post"), false, "no read was sent to the translation");
  await fetchRss(source({ feedUrl: `${site}/en/feed.xml`, acceptLanguage: EN }));
  assert.equal(sent("/en/feed.xml"), EN);
  await fetchJsonList(source({ url: `${site}/en/items.json`, titlePaths: ["title"], urlTemplate: "{raw:url}", acceptLanguage: EN }));
  assert.equal(sent("/en/items.json"), EN);

  // Without one, the default Chinese preference stays.
  await fetchWebList(source(listing));
  assert.match(sent("/en/blog") ?? "", /^zh-CN/);
  assert.match((await extractFromUrl(item!.url, "article:fixture", pageRules({})))?.text ?? "", /^智能体/);
});

test("RSS and web lists send the browser user agent only when configured", async () => {
  const feed = { feedUrl: `${site}/en/feed.xml` };
  const listing = { url: `${site}/en/blog`, parseMode: "html", itemSelector: "a.row", titleSelector: "p" };
  for (const [extra, userAgent] of [[{}, DEFAULT_UA], [{ browserUa: true }, BROWSER_UA]] as const) {
    const start = requests.length;
    await fetchRss(source({ ...feed, ...extra }));
    await fetchWebList(source({ ...listing, ...extra }));
    assert.deepEqual(requests.slice(start).map((hit) => [hit.path, hit.userAgent]), [
      ["/en/feed.xml", userAgent],
      ["/en/blog", userAgent],
    ]);
  }
});

test("a web list asks for its listing uncompressed only when configured", async () => {
  const listing = { url: `${site}/en/blog`, parseMode: "html", itemSelector: "a.row", titleSelector: "p" };
  for (const [extra, identity] of [[{}, false], [{ uncompressedListing: true }, true]] as const) {
    const start = requests.length;
    await fetchWebList(source({ ...listing, ...extra }));
    assert.equal(requests.slice(start)[0]?.encoding === "identity", identity);
  }
  // Only web lists implement it.
  for (const kind of ["rss", "json_list"] as const) assert.deepEqual(unsupportedConfig(kind, { uncompressedListing: true }), ["uncompressedListing"], kind);
});

test("a page of several megabytes is read directly, keeping its tables", async () => {
  const body = await extractFromUrl(`${site}/large/post`, "article:fixture", {}, { paidFallback: false });
  assert.equal(body?.via, "readability");
  assert.match(body?.html ?? "", /<table>.*LiveClaw.*45\.60.*<\/table>/s);
});

test("a source's language is an Accept-Language value, refused by kinds that read no pages", () => {
  for (const kind of ["rss", "web_list", "json_list"] as const) {
    assert.deepEqual(unsupportedConfig(kind, { acceptLanguage: "en-US,en;q=0.9" }), [], kind);
    for (const acceptLanguage of ["", " ", 1, null, ["en"], "en\r\nx-injected: 1"]) {
      assert.deepEqual(unsupportedConfig(kind, { acceptLanguage }), ["acceptLanguage"], `${kind} ${JSON.stringify(acceptLanguage)}`);
    }
  }
  for (const kind of ["x_search", "mp_account", "external"] as const) assert.deepEqual(unsupportedConfig(kind, { acceptLanguage: "en" }), ["acceptLanguage"], kind);
});

const mdSource = source({ url: "https://publisher.example/blog", allowUrlPrefixes: ["https://publisher.example/blog/"] });
const readRepeated = (labels: string[]) => fromMarkdown(labels.map(label => `[${label}](https://publisher.example/blog/new-release)`).join("\n\n"), "https://publisher.example", mdSource);

test("a repeated article takes its actual headline after an earlier call to action", () => {
  assert.deepEqual(readRepeated(["Read more", "A new model release", "Read more"]), [{ url: "https://publisher.example/blog/new-release", title: "A new model release" }]);
});

test("a clean headline replaces a repeated card label that swallowed its whole summary", () => {
  assert.equal(readRepeated(["An overlong card label with article description. ".repeat(4), "A concise actual headline"])[0]!.title, "A concise actual headline");
});

test("the first clean headline stays stable and a lone call to action can still be enriched from its detail page", () => {
  assert.equal(readRepeated(["A clean actual headline", "Another title for the same story", "Read more"])[0]!.title, "A clean actual headline");
  assert.equal(readRepeated(["Read more"])[0]!.title, "Read more");
});

test("parentheses in card image URLs cannot enter the headline or make it change with an asset deployment", () => {
  const headline = "Hallo, Deutschland! Mistral Opens German Hub in Munich";
  const card = (deployment: string) => `[![Image 5](https://publisher.example/_astro/Linkedin_Mistral02%20(1)_3Uubi.webp?dpl=${deployment}) ![Image 6](https://publisher.example/_astro/Linkedin_Mistral02%20(1)_3Uubi.webp?dpl=${deployment}) Company ## ${headline} September 28, 2026 By Mistral](https://publisher.example/blog/new-release)`;
  const expected = [{ url: "https://publisher.example/blog/new-release", title: `Company ${headline} September 28, 2026 By Mistral` }];
  for (const deployment of ["first", "second"]) assert.deepEqual(fromMarkdown(card(deployment), "https://publisher.example", mdSource), expected);
  assert.deepEqual(fromMarkdown(`[![Image](https://publisher.example/a_(b_(c)).webp)](https://publisher.example/blog/image-only)\n${card("third")}`, "https://publisher.example", mdSource), expected);
});

test("a listing uses the visible date when its tooltip is not a publication date", () => {
  const items = fromHtml(pages["/date-post"]!(), site, source({ url: site, itemSelector: "article", publishedAtSelector: "span[title^='Unix:']", publishedAtUtcOffset: "+00:00" }));
  assert.equal(items[0]!.publishedAt?.toISOString(), "2026-09-11T00:00:00.000Z");
});

test("a detail date selector reads meta content and an invalid tooltip does not mask visible text", async () => {
  for (const [publishedAtSelector, expected] of [["meta[name='date']", "2026-09-11T19:58:33.000Z"], ["span", "2026-09-11T00:00:00.000Z"]]) {
    const item = await fetchDetail(site + "/date-post", source({ detail: { publishedAtSelector, publishedAtAuthoritative: true, publishedAtUtcOffset: "+00:00" } }), { date: true, title: false, summary: false });
    assert.equal(item.publishedAt?.toISOString(), expected);
  }
});

test("generic detail metadata does not promote modified or unlabelled time elements to publication", async () => {
  const detailSource = source({ detail: { maxFetches: 1 } });
  for (const path of ["/date-modified", "/date-unlabelled"]) {
    const detail = await fetchDetail(site + path, detailSource, { date: true, title: false, summary: false });
    assert.equal(detail.publishedAt, null, path);
  }
  const published = await fetchDetail(site + "/date-published", detailSource, { date: true, title: false, summary: false });
  assert.equal(published.publishedAt?.toISOString(), "2020-02-15T00:00:00.000Z");
});

test("column labels cannot discard a normal report on high-voltage vehicle systems", async () => {
  const { default: manifest } = await import("@aihot/industry/sources.json", { with: { type: "json" } });
  const source = manifest.sources.find(s => s.id === "rss-rapporteur");
  assert.ok(source);
  assert.deepEqual(unsupportedConfig("rss", source.config), []);
  assert.deepEqual(unsupportedConfig("rss", { ingestNoiseFilter: { dropColumnLabels: [" "] } }), ["ingestNoiseFilter.dropColumnLabels"]);
  for (const title of ["High-voltage charging for electric cars", "800V battery voltage rises", "New harvest technology for EV factories"]) {
    assert.equal(noiseFiltered({ url: "https://example.org", title }, source), false, title);
  }
  for (const title of ["VOLTAGE: newsletter", "FIREPOWER — Europe", "Latest developments | THE HACK"]) {
    assert.equal(noiseFiltered({ url: "https://example.org", title }, source), true, title);
  }
});

test("automotive manifest parses official consultations, truck release dates and mobile news locally", async () => {
  const { default: manifest } = await import("@aihot/industry/sources.json", { with: { type: "json" } });
  const rule = (id: string) => manifest.sources.find(s => s.id === id)!.config;
  const consultations = source({ ...rule("web-catarc-consultations"), url: site + "/consultations.json" });
  const notices = admitListing(await fetchJsonList(consultations), consultations);
  assert.deepEqual(notices.map(n => [n.url, n.publishedAt?.toISOString()]), [
    ["https://zxd.catarc.org.cn/zxd/portal/detail/zqyj/1", "2026-12-14T00:00:00.000Z"],
  ]);
  const truck = source(rule("web-sinotruk-official-news"));
  const [release] = fromHtml(`<div class="news_list"><div class="news_text"><h1><a href="/sinotruk/1">新车交付</a></h1>
    <span>2026-12-12</span><p>历史日期 2020-01-01</p></div></div>`, "https://www.sinotruk.com", truck);
  assert.equal(release?.publicationTime, "2026-12-12");
  const china = source(rule("web-china-auto"));
  const news = fromHtml(`<div class="defList"><a class="item" href="/auto/new/1"><h3 class="item-tit">汽车产业动态</h3></a></div>`,
    "https://3g.china.com", china);
  assert.deepEqual(admitListing(news, china).map(n => n.url), ["https://auto.china.com/new/1"]);
  pages["/mobile/1"] = () => "<article><p>发布时间 2026 年 12 月 12 日 08:15</p></article>";
  const sample = source({ ...rule("web-china-auto"), itemUrlPrefixRewrite: { from: site + "/mobile/", to: site + "/desktop/" } });
  const detail = await fetchDetail(site + "/desktop/1", sample, { date: true, title: false, summary: false, body: false });
  assert.equal(detail.publishedAt?.toISOString(), "2026-12-12T00:15:00.000Z");
});

test("newspaper listings follow the issue directory and can have no matching original articles", async () => {
  pages["/edition"] = () => '<base href="/issues/16/"><li><a href="one.htm">汽车报道</a><span>本报</span></li><li><a href="two.htm">汽车消息</a><span>转载</span></li>';
  const rule = { url: site + "/edition", itemSelector: "li", itemFilterSelector: ":has(span:contains(本报))" };
  assert.deepEqual((await fetchWebList(source(rule))).map(c => c.url), [site + "/issues/16/one.htm"]);
  assert.deepEqual(admitListing(await fetchWebList(source(rule)), source({ ...rule, titleIncludes: ["航运"] })), []);
  assert.deepEqual(await fetchWebList(source({ ...rule, itemFilterSelector: ":has(em)" })), []);
  assert.equal(fromHtml('<base href="https://elsewhere.test/"><a href="a">标题</a>', site, source({}))[0]?.url, site + "/a");
});

test("company index reads dated local files and skips syndicated and off-topic stories", async () => {
  pages["/index.js"] = () => 'var PAGE_INDEX_MAP16=PAGE_INDEX_MAP = {"1":"mi4_sub_articles_20261216.js"}';
  const item = { title: "汽车出口", miOrigin: "中国证券报", pub_date: "2026-12-16 08:12", url: site + "/report" };
  pages["/mi4_sub_articles_20261216.js"] = () => "var MI4_PAGE_ARTICLE = " + JSON.stringify([item,
    { ...item, miOrigin: "转载" }, { ...item, title: "航运" }, { ...item, external_link: "https://example.org" }]);
  const rule = { url: site + "/index.js", adapter: "cs_company", titleIncludes: ["汽车"] };
  assert.deepEqual(unsupportedConfig("web_list", rule), []);
  const reports = admitListing(await fetchWebList(source(rule)), source(rule));
  assert.deepEqual(reports.map(c => [c.title, c.publishedAt?.toISOString()]), [["汽车出口", "2026-12-16T00:12:00.000Z"]]);
  pages["/index.js"] = () => 'PAGE_INDEX_MAP = {"1":"../other.js"}';
  await assert.rejects(fetchWebList(source(rule)), /invalid company news file/);
});

test("JSONP accepts only the named callback wrapping JSON and admits matching news", async () => {
  const rule = { url: site + "/news.jsonp", jsonpCallback: "news", itemsPath: "data.list", titlePaths: ["title"],
    urlTemplate: "{raw:url}", titleIncludes: ["EV"] };
  const items = JSON.stringify({ data: { list: [{ title: "New ev", url: site + "/ev" }, { title: "Other", url: site + "/other" }] } });
  pages["/news.jsonp"] = () => `news(${items});`;
  assert.deepEqual(unsupportedConfig("json_list", rule), []);
  assert.deepEqual(admitListing(await fetchJsonList(source(rule)), source(rule)).map(x => x.title), ["New ev"]);
  for (const script of [`other(${items})`, `news(${items});other(1)`]) {
    pages["/news.jsonp"] = () => script;
    await assert.rejects(fetchJsonList(source(rule)), FetchError);
  }
});

test("a fresh install previews its own enabled sources without turning on paid work or overwriting settings", () => {
  const cwd = mkdtempSync(join(tmpdir(), "source-preview-"));
  try {
    copyFileSync(join(import.meta.dirname, "../.env.example"), join(cwd, ".env.example"));
    mkdirSync(join(cwd, "industry"));
    writeFileSync(join(cwd, "industry/sources.json"), JSON.stringify({ sources: [
      { kind: "rss", config: { _aihot: { initialBackfillLimit: 7 } } },
      { kind: "web_list", config: {}, enabled: false }, { kind: "external", config: {} },
    ] }));
    const init = () => spawnSync(process.execPath, [join(import.meta.dirname, "../scripts/init-env.ts"), "--llm-key", "mock-only"], { cwd, encoding: "utf8" });
    const result = init();
    assert.equal(result.status, 0);
    assert.match(result.stdout, /启用 2 个信源.*1 个首次最多回填 7 条/);
    const settings = join(cwd, ".env");
    const env = parseEnv(readFileSync(settings, "utf8"));
    assert.equal(env.COLLECT_ENABLED, "false");
    assert.equal(env.MODEL_CALLS_ENABLED, "false");
    const existing = "COLLECT_ENABLED=true\nMODEL_CALLS_ENABLED=true\n";
    writeFileSync(settings, existing);
    assert.notEqual(init().status, 0);
    assert.equal(readFileSync(settings, "utf8"), existing);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
