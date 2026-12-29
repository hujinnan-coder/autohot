// Google News sitemap: recent originals with attested first publication dates, capped at 1,000 URLs,
// advertised from robots.txt and the sitemap index.
import assert from "node:assert/strict";
import { test } from "node:test";
import { googleNewsUrlset } from "../packages/backend/src/publication/sitemap.ts";
import { siteUrl } from "../packages/backend/src/publication/links.ts";

const at = new Date("2026-12-26T10:00:00.000Z");
const recent = new Date("2026-12-26T01:00:00.000Z");
const stale = new Date("2026-12-23T00:00:00.000Z");

test("googleNewsUrlset emits the Google News namespace and publication identity", () => {
  const xml = googleNewsUrlset([
    { loc: "/items/50914f0a-38d5-41af-990e-d03310d18fb8", title: "比亚迪 & \"特斯拉\" <官宣>", originalNewsPublishedAt: recent },
  ], at);
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9" xmlns:news="http:\/\/www\.google\.com\/schemas\/sitemap-news\/0\.9">\n/);
  assert.ok(xml.endsWith("</urlset>\n"));
  assert.ok(xml.includes(`<loc>${siteUrl("/items/50914f0a-38d5-41af-990e-d03310d18fb8")}</loc>`));
  assert.ok(xml.includes("<news:name>AUTOHOT</news:name>"));
  assert.ok(xml.includes("<news:language>zh</news:language>"));
  assert.ok(xml.includes(`<news:publication_date>${recent.toISOString()}</news:publication_date>`));
  assert.ok(xml.includes("<news:title>比亚迪 &amp; &quot;特斯拉&quot; &lt;官宣&gt;</news:title>"));
  assert.equal(xml.match(/<url>/g)?.length, xml.match(/<\/url>/g)?.length);
  assert.equal(xml.match(/<news:news>/g)?.length, xml.match(/<\/news:news>/g)?.length);
});

test("googleNewsUrlset keeps only attested originals valid through cache expiry and caps at 1,000", () => {
  const xml = googleNewsUrlset([
    { loc: "/items/future", title: "Future", originalNewsPublishedAt: new Date(at.getTime() + 1000) },
    { loc: "/items/old", title: "Old", originalNewsPublishedAt: stale },
    { loc: "/items/notitle", originalNewsPublishedAt: recent },
    { loc: "/items/undated", title: "Undated" },
    { loc: "/items/abc", title: "An ordinary selection", newsAt: recent },
    { loc: "/items/expiring", title: "Aging out", originalNewsPublishedAt: new Date(at.getTime() - 48 * 3600_000 + 60_000) },
    { loc: "/story/abc", title: "Event collection", originalNewsPublishedAt: recent },
    { loc: "/daily/2026-12-25", title: "Daily digest", originalNewsPublishedAt: recent },
    { loc: "/admin/overview", title: "Private", originalNewsPublishedAt: recent },
    ...Array.from({ length: 1005 }, (_, i) => ({
      loc: `/items/${String(i).padStart(4, "0")}`,
      title: `新闻 ${i}`,
      originalNewsPublishedAt: new Date(recent.getTime() - i * 1000),
    })),
  ], at);
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  assert.equal(locs.length, 1000);
  for (const loc of locs) assert.ok(loc.includes("/items/"), `only article pages: ${loc}`);
  assert.ok(locs[0].endsWith("/items/0000"));
  assert.ok(locs[999].endsWith("/items/0999"));
  assert.ok(!xml.includes("/story/") && !xml.includes("/admin/") && !xml.includes("/daily/"));
});
