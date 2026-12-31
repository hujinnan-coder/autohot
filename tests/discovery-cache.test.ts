// A cached sitemap must keep its original deadline in 200 and 304 responses. Otherwise an edge
// refill starts another five minutes; a failed rebuild must not renew an expired memory/disk copy.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rmdir, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, test } from "node:test";
import { config } from "@aihot/backend/config";
import { getBoss, stopBoss } from "@aihot/backend/jobs/queue";
import { loadSitemap, refreshSitemapNow } from "@aihot/backend/publication/sitemap";
import { sql, closeDb } from "@aihot/backend/db";
import { weakEtag } from "../apps/api/src/http/respond.ts";
import { buildApp } from "../apps/api/src/app.ts";
import { registerSchedules } from "../apps/worker/src/schedules.ts";

const app = await buildApp();
after(async () => { await app.close(); await closeDb(); });

const snapshotFile = path.join(config.dataDir, "sitemap-last.json");

test("an older worker's disk snapshot keeps its deadline and public discovery links", async (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  await mkdir(config.dataDir, { recursive: true });
  const keep = "<url><loc>https://example.org/old</loc></url>";
  const similar = `<url><loc>${config.siteUrl}/about</loc></url>`;
  const retired = `<url>\n<loc>${config.siteUrl}/about-old</loc>\n<changefreq>weekly</changefreq>\n<priority>0.7</priority>\n</url>`;
  const pagesXml = `<urlset>${keep}${retired}${similar}</urlset>`;
  const old = JSON.stringify({
    "sitemap.xml": "<sitemapindex></sitemapindex>",
    "pages.xml": pagesXml,
  });
  await writeFile(snapshotFile, old);
  const stamp = new Date(now - 240_000);
  await utimes(snapshotFile, stamp, stamp);
  const index = await app.inject("/sitemap.xml");
  assert.equal(index.body.match(/\/sitemaps\/google-news\.xml</g)?.length, 1);
  assert.ok(!index.body.includes("markdown.xml"));
  assert.ok(Number(/s-maxage=(\d+)/.exec(String(index.headers["cache-control"]))?.[1]) <= 60);
  const url = "/sitemaps/pages.xml";
  const pages = await app.inject({ url, headers: { "if-none-match": weakEtag("sitemap", pagesXml) } });
  assert.equal(pages.statusCode, 200);
  assert.notEqual(pages.headers.etag, weakEtag("sitemap", pagesXml));
  assert.equal(pages.body, `<urlset>${keep}${similar}</urlset>`);
  assert.equal((await app.inject("/sitemaps/constructor")).statusCode, 404);
  const cached = await app.inject({ url, headers: { "if-none-match": String(pages.headers.etag) } });
  assert.equal(cached.statusCode, 304);
  assert.ok(Number(/s-maxage=(\d+)/.exec(String(cached.headers["cache-control"]))?.[1]) <= 60);
  assert.equal(await readFile(snapshotFile, "utf8"), old);
});

test("sitemap responses and rebuild failures preserve the original freshness deadline", async (t) => {
  const now = Date.now() + 301_000;
  t.mock.timers.enable({ apis: ["Date"], now });
  const id = `discovery-${tag()}`;
  await sql`INSERT INTO sources (id,name,kind,tier,participation_mode,site_fulltext) VALUES (${id},'Discovery','rss','T1','editorial',true)`;
  // A full article: a page with only its summary stays out of the sitemap (publication/items.ts thinPageCondition).
  const body = "Discovery body. ".repeat(40);
  await sql`INSERT INTO articles (id,source_id,identity_key,url,title,timeline_at,discovered_at,body_status,body_text,body_html)
    VALUES (${id},${id},${id},${`https://example.org/${id}`},'Discovery',${new Date(now)},${new Date(now)},'ok',${body},${`<p>${body}</p>`})`;
  await sql`INSERT INTO publications (article_id,source_id,title,summary,url,timeline_at,discovered_at,sort_at,indexable,eligible,channel,body_mode)
    VALUES (${id},${id},'Discovery','Summary',${`https://example.org/${id}`},${new Date(now)},${new Date(now)},${new Date(now)},true,true,'news','full')`;
  // An index request and a section request can arrive together at the first rebuild.
  const [first, section] = await Promise.all([app.inject("/sitemap.xml"), app.inject("/sitemaps/items.xml")]);
  assert.equal(first.statusCode, 200);
  assert.ok(first.body.includes("/sitemaps/items.xml</loc>"));
  assert.equal(section.statusCode, 200);
  assert.ok(section.body.includes(`/items/${id}</loc>`));
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${id}`;
  t.mock.timers.tick(240_000);
  const cached = await app.inject({ url: "/sitemap.xml", headers: { "if-none-match": String(first.headers.etag) } });
  assert.equal(cached.statusCode, 304);
  const ttl = Number(String(cached.headers["cache-control"]).match(/s-maxage=(\d+)/)?.[1] ?? Infinity);
  assert.ok(ttl <= 60, `an aged response must not restart its TTL: ${cached.headers["cache-control"]}`);
  t.mock.timers.tick(61_000);
  const [warm, joined] = await Promise.all([loadSitemap(60_000), loadSitemap()]);
  assert.equal(joined, warm, "the requests share one rebuild when the cached document expires");
  assert.ok(!joined.files["items.xml"]?.includes(`/items/${id}</loc>`));
  const refreshed = await app.inject("/sitemaps/items.xml");
  assert.ok(!refreshed.body.includes(`/items/${id}</loc>`), "expired content must be rebuilt before it is sent");
  // A fresh snapshot from another process keeps its original deadline even after memory expires.
  t.mock.timers.tick(301_000);
  const stamp = new Date(Date.now() - 200_000);
  await utimes(snapshotFile, stamp, stamp);
  await sql`ALTER TABLE publications RENAME TO unavailable_publications`;
  try {
    const restored = await loadSitemap();
    assert.ok(restored.expiresAt > Date.now() && restored.expiresAt <= Date.now() + 100_000);
    await assert.rejects(refreshSitemapNow(), "a cached copy cannot turn a failed refresh into a success");
    assert.equal((await app.inject("/sitemap.xml")).statusCode, 200);
    t.mock.timers.tick(101_000);
    const failed = await app.inject("/sitemap.xml");
    assert.equal(failed.statusCode, 503, "a database outage cannot renew an expired sitemap");
    assert.match(String(failed.headers["cache-control"]), /no-store/);
  } finally {
    await sql`ALTER TABLE unavailable_publications RENAME TO publications`;
  }
});

test("the sitemap schedule publishes full XML but both job histories store only its summary", async (t) => {
  const boss = await getBoss();
  t.after(() => stopBoss());
  // Queue the job before the worker starts so its first poll picks it up.
  const queue = "cron.seo.sitemap";
  await boss.createQueue(queue, { policy: "singleton" });
  const id = await boss.send(queue, {});
  assert.ok(id);
  await registerSchedules(boss);
  const output = await t.waitFor(async () => {
    const [job] = await sql`SELECT state, output FROM pgboss.job WHERE name = ${queue} AND id = ${id}`;
    assert.equal(job?.state, "completed");
    return job.output;
  }, { timeout: 30_000 });
  const [run] = await sql`SELECT detail - 'owner' AS summary FROM job_runs WHERE job = 'seo.sitemap' AND status = 'ok' ORDER BY id DESC LIMIT 1`;
  const data = await readFile(snapshotFile);
  const files = JSON.parse(data.toString());
  assert.match(files["sitemap.xml"], /<sitemapindex /);
  assert.match(files["news.xml"], /<urlset /);
  assert.deepEqual(run.summary, output);
  assert.ok(output.expiresAt > Date.now());
  assert.equal(output.fileCount, Object.keys(files).length);
  assert.equal(files["sitemap.xml"].match(/\/sitemaps\/google-news\.xml</g)?.length, 1);
  assert.equal(output.rebuilt && output.saved, true);
  assert.ok(output.elapsedMs >= 0);
  assert.equal(output.entries["pages.xml"], files["pages.xml"].match(/<url>/g).length);
  assert.equal(output.entries["sitemap.xml"], files["sitemap.xml"].match(/<sitemap>/g).length);
  assert.equal(output.snapshotBytes, data.length);
  assert.equal(output.sha256, createHash("sha256").update(data).digest("hex"));
  assert.ok(!("files" in output));
  assert.ok(Buffer.byteLength(JSON.stringify(output)) < 2048);
  const concurrent = await Promise.all([refreshSitemapNow(), refreshSitemapNow()]);
  const published = createHash("sha256").update(await readFile(snapshotFile)).digest("hex");
  assert.ok(concurrent.some((result) => result.sha256 === published));
  // A failed rename must not be reported as a successful publish. A reader can still rebuild in memory.
  await rename(snapshotFile, snapshotFile + ".prev");
  await mkdir(snapshotFile);
  t.after(async () => {
    await rmdir(snapshotFile);
    await rename(snapshotFile + ".prev", snapshotFile);
  });
  await assert.rejects(refreshSitemapNow(), /EISDIR|ENOTDIR|EEXIST|EPERM/);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 301_000 });
  assert.equal((await app.inject("/sitemap.xml")).statusCode, 200);
});

for (const [i, problem] of ["future timestamp", "non-XML section"].entries()) {
  test(`a disk sitemap with a ${problem} is rebuilt before use`, async t => {
    const now = Date.now() + (i + 1) * 1_200_000;
    t.mock.timers.enable({ apis: ["Date"], now });
    await mkdir(config.dataDir, { recursive: true });
    const stamp = new Date(now + (i === 0 ? 600_000 : -60_000));
    await writeFile(snapshotFile, JSON.stringify({
      "sitemap.xml": "<sitemapindex><!-- old snapshot --><sitemap><loc>https://example.org/sitemaps/google-news.xml</loc></sitemap></sitemapindex>",
      "pages.xml": "<urlset/>",
      "news.xml": i === 0 ? "<urlset/>" : {},
    }));
    await utimes(snapshotFile, stamp, stamp);
    const index = await app.inject("/sitemap.xml");
    assert.equal(index.statusCode, 200);
    assert.ok(!index.body.includes("old snapshot"));
    assert.match(index.body, /\/sitemaps\/pages\.xml<\/loc>/);
  });
}

test("only nonempty public hot tabs belong in the page map", async () => {
  const { boardPaths } = await import("@aihot/backend/publication/board-map");
  const row = { title: "事件", trend: "up" as const, trendPct: 10, sourceCount: 1, badges: [] };
  assert.deepEqual(boardPaths([]), []);
  assert.deepEqual(boardPaths([row, row]), ["/hot?tab=rising"]);
  assert.deepEqual(boardPaths([{ ...row, trendPct: null, badges: ["new"] }]), ["/hot?tab=new"]);
  assert.deepEqual(boardPaths([{ ...row, trendPct: null, sourceCount: 2, badges: ["surge"] }]), ["/hot?tab=watch"]);
  assert.deepEqual(boardPaths([{ ...row, sourceCount: 2, badges: ["new"] }]),
    ["/hot?tab=watch", "/hot?tab=rising", "/hot?tab=new"]);
});
