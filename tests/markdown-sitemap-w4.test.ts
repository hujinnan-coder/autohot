// Markdown catalog route and llms.txt discovery against an isolated *_test database.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeDb } from "@aihot/backend/db";
import { isApiOwned } from "@aihot/contracts/http-policy";
import { siteUrl } from "@aihot/backend/publication/links";
import { buildApp } from "../apps/api/src/app.ts";

const app = await buildApp();
after(async () => { await app.close(); await closeDb(); });

test("markdown sitemap is API-owned, valid, and advertised only from llms.txt", async () => {
  assert.equal(isApiOwned("/sitemaps/markdown.xml"), true);

  const res = await app.inject({ method: "GET", url: "/sitemaps/markdown.xml" });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers["content-type"] ?? "", /application\/xml/);
  const xml = res.body;
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">\n/);
  assert.ok(xml.endsWith("</urlset>\n"));
  assert.equal(xml.match(/<url>/g)?.length, xml.match(/<\/url>/g)?.length);
  assert.equal(xml.match(/<loc>/g)?.length, xml.match(/<\/loc>/g)?.length);
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  assert.ok(locs.length > 0, "at least the hot-list mirror is present");
  assert.ok(locs.includes(siteUrl("/md/hot")));
  for (const loc of locs) {
    assert.ok(loc.startsWith(`${siteUrl("/md/")}`), `only /md/ mirrors: ${loc}`);
    assert.ok(!loc.includes("/admin/") && !loc.includes("/daily/archive") && !loc.endsWith(".data"));
  }
  assert.equal(res.headers.etag, await app.inject({ method: "GET", url: "/sitemaps/markdown.xml" }).then((r) => r.headers.etag));
  const notModified = await app.inject({ method: "GET", url: "/sitemaps/markdown.xml", headers: { "if-none-match": res.headers.etag! } });
  assert.equal(notModified.statusCode, 304);
  assert.equal(notModified.body, "");

  const llms = await app.inject({ method: "GET", url: "/llms.txt" });
  assert.equal(llms.statusCode, 200);
  assert.ok(llms.body.includes(`[Markdown 全文站点地图](${siteUrl("/sitemaps/markdown.xml")})`));

  const index = await app.inject({ method: "GET", url: "/sitemap.xml" });
  assert.equal(index.statusCode, 200);
  assert.ok(!index.body.includes("markdown.xml"), "kept out of the HTML sitemap index");
});
