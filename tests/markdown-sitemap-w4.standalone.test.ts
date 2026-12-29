// Markdown catalog for AI search: only pages with a real /md/ reader are mirrored, and the catalog is
// advertised from llms.txt rather than the HTML sitemap index so it does not compete for HTML crawl budget.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markdownPath, markdownUrlset } from "../packages/backend/src/publication/sitemap.ts";
import { siteUrl } from "../packages/backend/src/publication/links.ts";
import { llmsTxt } from "../packages/backend/src/publication/llms.ts";

test("markdownPath mirrors exactly the readers backed by /md/", () => {
  assert.equal(markdownPath("/hot"), "/md/hot");
  assert.equal(markdownPath("/story/50914f0a-38d5-41af-990e-d03310d18fb8"), "/md/story/50914f0a-38d5-41af-990e-d03310d18fb8");
  assert.equal(markdownPath("/daily/2026-12-26"), "/md/daily/2026-12-26");
  assert.equal(markdownPath("/weekly/2026-W51"), "/md/weekly/2026-W51");
  assert.equal(markdownPath("/monthly/2026-11"), "/md/monthly/2026-11");
  for (const bad of [
    "/daily/archive", "/daily", "/weekly", "/monthly", "/topics/byd", "/topics", "/", "/all",
    "/about", "/admin/overview", "/items/abc", "/story/x%0d%0afoo", "/story/../../etc/passwd",
    "/md/hot", "/sitemap.xml", "/feed.xml",
  ]) assert.equal(markdownPath(bad), null, `must not mirror ${bad}`);
});

test("markdownUrlset emits valid, deduplicated mirror URLs with lastmod only", () => {
  const at = new Date("2026-12-26T01:00:00.000Z");
  const xml = markdownUrlset([
    { loc: "/hot", lastmod: at },
    { loc: "/hot", lastmod: at },
    { loc: "/story/50914f0a-38d5-41af-990e-d03310d18fb8", lastmod: at, changefreq: "daily", priority: 0.5 },
    { loc: "/daily/2026-12-26", lastmod: at },
    { loc: "/weekly/2026-W51", lastmod: at },
    { loc: "/monthly/2026-11", lastmod: at },
    { loc: "/daily/archive" },
    { loc: "/topics/byd" },
    { loc: "/admin/overview" },
  ]);
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">\n/);
  assert.ok(xml.endsWith("</urlset>\n"));
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  assert.deepEqual(locs, [
    siteUrl("/md/hot"),
    siteUrl("/md/story/50914f0a-38d5-41af-990e-d03310d18fb8"),
    siteUrl("/md/daily/2026-12-26"),
    siteUrl("/md/weekly/2026-W51"),
    siteUrl("/md/monthly/2026-11"),
  ]);
  assert.equal(xml.match(/<lastmod>/g)?.length, 5);
  assert.equal(xml.match(/<changefreq>|<priority>/g), null);
  assert.equal(xml.match(/<url>/g)?.length, xml.match(/<\/url>/g)?.length);
  assert.equal(xml.match(/<loc>/g)?.length, xml.match(/<\/loc>/g)?.length);
  assert.ok(!xml.includes("/admin/") && !xml.includes("/daily/archive"));
});

test("llms.txt advertises the Markdown sitemap", () => {
  const text = llmsTxt({
    hasDailies: false, hasWeekly: false, hasMonthly: false,
    topics: [{ slug: "sample", name: "Example", definition: "Example topic" }],
    tools: [],
    modules: { api: [], pace: [], pages: [], topics: [], access: [], guideClients: [], ways: [] },
  });
  assert.ok(text.includes(`[Markdown 全文站点地图](${siteUrl("/sitemaps/markdown.xml")})`));
});
