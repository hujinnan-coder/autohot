// Run after `npm run build -w @aihot/web`. Real production server/router, synthetic HTTP API only.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { Agent, get, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import * as cheerio from "cheerio";
import { ADMIN, DEPLOYMENT } from "@aihot/site";
import { SIGN_IN_HOME } from "@aihot/contracts/admin";
import { isPrivatePage } from "@aihot/contracts/http-policy";
import type { ReportDetail, StoryDetail, StoryReportView } from "@aihot/contracts/site";
import { CATEGORY_KEYS } from "@aihot/contracts/taxonomy";
import { UNSAFE_decodeViaTurboStream } from "react-router";
import { fakeApi, FIXTURE_AT, itemDetail, startWebServer, type WebServer } from "./web-server.ts";
import { isTrustedProxy, normalizeAddress, parseRange, parseTrustedProxies } from "../app/lib/proxy-trust.server.ts";

/** A health probe's no-store describes the probe itself, not the page data. */
const NO_UPSTREAM: Record<string, string> = {
  "agent.tsx": "/api/health returns no-store; forwarding it would reduce the page's 300 seconds to zero",
};
const MINUTE_ROUTES = ["report-detail.tsx", "report-latest.tsx", "daily-archive.tsx", "story.tsx", "hot.tsx"];

// Start just after the first comma. Ignore commas inside literals, objects, arrays and nested calls.
function hasUpstream(args: string): boolean {
  let depth = 0;
  let afterSecondArg = false;
  for (const [token] of args.matchAll(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|\S/g)) {
    if (token.startsWith("//") || token.startsWith("/*")) continue;
    if (depth === 0 && token === ")") return false;
    if (afterSecondArg) return true;
    if (depth === 0 && token === ",") afterSecondArg = true;
    if (token === "(" || token === "{" || token === "[") depth++;
    if (token === ")" || token === "}" || token === "]") depth--;
  }
  return false;
}

test("route cache architecture forwards upstream headers for long-lived API pages", () => {
  const routes = new URL("../app/routes/", import.meta.url);
  const files = readdirSync(routes).filter((file) => file.endsWith(".tsx"));
  for (const file of Object.keys(NO_UPSTREAM)) assert.ok(files.includes(file), `${file}: remove the obsolete NO_UPSTREAM entry`);
  for (const file of MINUTE_ROUTES) assert.ok(files.includes(file), `${file}: update the one-minute cache guard`);
  for (const file of files) {
    const source = readFileSync(new URL(file, routes), "utf8");
    const calls = [...source.matchAll(/\bcachedPage\s*\(\s*(\d+)\s*,/g)];
    const longLived = calls.filter((call) => Number(call[1]) > 60);
    const reason = NO_UPSTREAM[file];
    if (/\bcachedPage\s*\(/.test(source)) {
      // An admin-only page is kept by no cache of its own (Cache-Control: no-store): no upstream deadline reaches it.
      const noStore = /export const headers\b[^\n]*"Cache-Control": "no-store"/.test(source);
      if (!noStore) assert.match(source, /export\s*\{\s*pageHeaders\s+as\s+headers\s*\}/, `${file}: export pageHeaders as headers`);
    }
    if (reason) {
      assert.ok(longLived.length, `${file}: remove the obsolete NO_UPSTREAM entry`);
      for (const call of calls) {
        assert.ok(!hasUpstream(source.slice(call.index + call[0].length)), `${file}: NO_UPSTREAM forbids the third argument (${reason})`);
      }
    } else if (longLived.length && /\b(?:apiGet|loadOr404)\s*[<(]/.test(source)) {
      for (const call of longLived) {
        assert.ok(hasUpstream(source.slice(call.index + call[0].length)), `${file}: cachedPage needs a third argument`);
      }
      assert.match(source, /\bresponseHeaders\s*:/, `${file}: collect upstream responseHeaders`);
    }
    if (MINUTE_ROUTES.includes(file)) {
      assert.match(source, /\bresponseHeaders\s*:\s*upstream\b/, `${file}: collect the upstream deadline`);
      assert.ok(calls.length > 0 && longLived.length === 0, `${file}: cachedPage must use at most 60 seconds`);
      for (const call of calls) {
        assert.ok(hasUpstream(source.slice(call.index + call[0].length)), `${file}: cachedPage needs a third argument`);
      }
    }
  }
});

let web: WebServer | undefined;
let origin: string;
let deadline: number;
let itemDeadline: number;
let itemFreshness = 60;
let reportDeadline: number;
let reportFreshness = 60;
const reportKey = "2026-10-04";
const storyRequests: string[] = [];
const storyReports: StoryReportView[] = Array.from({ length: 205 }, (_, i) => ({
  id: `story-report-${i}`, title: `报道 ${i}`, summary: null, source: { name: "Fixture", firstParty: false },
  publishedAt: new Date(Date.parse(FIXTURE_AT) - i * 60_000).toISOString(), selected: i < 201,
}));
const selectedStoryReports = storyReports.filter((report) => report.selected);
/** Root metadata answers only after the selected deadline has passed: a slow sibling loader. */
let metaAfterDeadline = false;
/** The api covering a failed or slow home timeline read with its previous answer, which no cache may keep. */
let timelineKept = false;
const apiCookies: Array<string | undefined> = [];
const api = fakeApi(async (url, res, req) => {
  apiCookies.push(req.headers.cookie);
  if (url.pathname === "/api/site/meta") {
    // Past the deadline on the wall clock the server reads: timers run on another clock, and a CI VM
    // stepping its wall clock back mid-wait would otherwise answer before the deadline.
    while (metaAfterDeadline && Date.now() < deadline * 1000 + 50) await new Promise((resolve) => setTimeout(resolve, deadline * 1000 + 50 - Date.now()));
    return { changelogVersion: "2026-09-28T12:00" };
  }
  if (url.pathname === "/api/site/timeline") {
    const filters = { channel: "all", category: url.searchParams.get("category"), tag: null };
    if (!timelineKept) {
      res.setHeader("X-Accel-Expires", `@${deadline}`);
      res.setHeader("Cache-Control", "public, max-age=30, s-maxage=30");
    } else res.setHeader("Cache-Control", "no-store");
    return { filters, cards: [], nextCursor: null, dayCounts: [], hot: null };
  }
  if (url.pathname === "/api/site/hot") return { entries: [] };
  if (url.pathname === `/api/site/reports/daily/${reportKey}`) {
    res.setHeader("X-Accel-Expires", `@${Math.floor(Date.now() / 1000) + 60}`);
    return {
      kind: "daily", key: reportKey, issueNumber: 1, title: "测试日报", generatedAt: "2026-10-04T00:00:00Z",
      lead: { title: "测试日报", leadParagraph: "本期测试导读。" }, leadItemId: null, overview: null, highlights: [], sections: [], flashes: [], cover: null,
      metrics: {}, readingMinutes: 1, prev: null, next: null, mentions: [],
    } satisfies ReportDetail;
  }
  if (url.pathname === `/api/site/reports/daily/navigation/${reportKey}`) {
    reportDeadline = Math.floor(Date.now() / 1000) + reportFreshness;
    res.setHeader("X-Accel-Expires", `@${reportDeadline}`);
    return { items: [] };
  }
  if (url.pathname === "/api/site/echo-client") return { forwarded: req.headers["x-forwarded-for"], real: req.headers["x-real-ip"] };
  if (url.pathname === "/api/site/download") {
    res.setHeader("Content-Type", "text/markdown; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="article.md"');
    return res.end("# Article");
  }
  if (url.pathname === "/api/site/items/freshness" || url.pathname === "/api/site/items/freshness/original") {
    itemDeadline = Math.floor(Date.now() / 1000) + itemFreshness;
    res.setHeader("X-Accel-Expires", `@${itemDeadline}`);
    res.setHeader("Cache-Control", "public, max-age=60, s-maxage=60");
    return itemDetail({ id: "freshness", title: "测试条目" });
  }
  if (url.pathname === "/api/site/contact") return { wechatQr: "/qr.png", feishuQr: "/qr.png" };
  if (url.pathname === "/api/site/stories/merged") {
    res.statusCode = 308;
    return { mergedInto: "surviving-story" };
  }
  if (url.pathname === "/api/site/stories/fixture") {
    storyRequests.push(req.url!);
    const order = url.searchParams.get("order") === "asc" ? "asc" : "desc";
    const filter = url.searchParams.get("filter") === "selected" ? "selected" : "all";
    const reports = filter === "selected" ? selectedStoryReports : storyReports;
    const ordered = order === "asc" ? reports.toReversed() : reports;
    const pageCount = Math.ceil(ordered.length / 100);
    const page = Math.min(Number(url.searchParams.get("page") ?? 1), pageCount);
    return {
      publicId: "fixture", title: "测试事件", status: "settled", reportCount: storyReports.length, selectedReportCount: selectedStoryReports.length,
      sourceCount: 1, firstReportAt: storyReports.at(-1)!.publishedAt, latestAt: FIXTURE_AT, digest: null, digestUpdatedAt: null,
      summary: null, excerpt: null, latest: null, latestReport: null,
      whyHot: { participants48h: 0, newParticipants6h: 0, recentReports24h: 0, observationComplete: true, rank: null },
      developments: [], officialReports: [],
      timeline: ordered.slice((page - 1) * 100, page * 100), timelinePage: { order, filter, page, pageCount, total: ordered.length },
      heat: [], related: [], topics: [], mentions: [],
    } satisfies StoryDetail;
  }
  if (url.pathname.startsWith("/api/admin/")) {
    res.statusCode = 401;
    return { code: "not_found" };
  }
});

function httpTest(name: string, body: () => Promise<void>) {
  test(name, async () => {
    if (!web) {
      deadline = Math.floor(Date.now() / 1000) + 20;
      web = await startWebServer(api);
      origin = web.origin;
    }
    await body();
  });
}
after(() => web?.stop());

httpTest("public route subsets produce the same complete navigation data; filters still differ", async () => {
  const answers = await Promise.all(["", "?_routes=root", "?_routes=routes%2Fhome", "?_routes=unknown"].map(async (query) => {
    const res = await fetch(`${origin}/_.data${query}`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("Cache-Control")!, /^public,/);
    assert.equal(res.headers.get("X-Accel-Expires"), `@${deadline}`);
    assert.doesNotMatch(res.headers.get("Cache-Control")!, /stale/);
    const body = await res.text();
    assert.ok(body.includes("root") && body.includes("routes/home"));
    return body;
  }));
  assert.ok(answers.every((body) => body === answers[0]));
  const category = CATEGORY_KEYS.at(-1)!;
  const filtered = await fetch(`${origin}/_.data?category=${category}&_routes=root`);
  const body = await filtered.text();
  assert.ok(body.includes(category));
  assert.notEqual(body, answers[0]);
});

httpTest("navigation streams are plain text for download managers, including errors", async () => {
  for (const [pathname, status] of [["/_.data?_routes=root", 200], ["/items/missing.data", 404]] as const) {
    const res = await fetch(origin + pathname);
    assert.equal(res.status, status, pathname);
    assert.equal(res.headers.get("Content-Type"), "text/plain; charset=utf-8", pathname);
    assert.equal(res.headers.get("Content-Disposition"), null, pathname);
    assert.ok((await res.text()).length > 0, pathname);
  }
  const download = await fetch(origin + "/api/site/download");
  assert.equal(download.headers.get("Content-Type"), "text/markdown; charset=utf-8");
  assert.equal(download.headers.get("Content-Disposition"), 'attachment; filename="article.md"');
  assert.equal(await download.text(), "# Article");
});

httpTest("HTML and navigation share freshness; cookies do not personalize public results", async () => {
  const html = await fetch(`${origin}/`);
  assert.equal(html.status, 200);
  assert.equal(html.headers.get("X-Accel-Expires"), `@${deadline}`);
  assert.match(await html.text(), /精选/);
  // The api's deadline also fixes the result's own expiry, so reads seconds apart compare byte for byte.
  const plain = await fetch(`${origin}/_.data`);
  const signedIn = await fetch(`${origin}/_.data?_routes=root`, { headers: { cookie: "admin_session=private; reader=returning" } });
  assert.match(plain.headers.get("Cache-Control")!, /^public,/);
  assert.equal(plain.headers.get("X-Accel-Expires"), `@${deadline}`);
  assert.equal(signedIn.headers.get("Set-Cookie"), null);
  assert.equal(await signedIn.text(), await plain.text());
  assert.ok(apiCookies.every((cookie) => !cookie));
});

httpTest("missing routes cannot be hidden by a root-only request; errors and redirects stay uncached", async () => {
  for (const pathname of ["/items/missing.data?_routes=root", "/does-not-exist.data?_routes=root", "/items/missing"]) {
    const res = await fetch(origin + pathname);
    assert.equal(res.status, 404, pathname);
    assert.equal(res.headers.get("Cache-Control"), "private, no-store");
    assert.equal(res.headers.get("X-Accel-Expires"), "0");
    await res.text();
  }
  for (const [pathname, target] of [["/story/merged.data?_routes=root", "/story/surviving-story"], ["/_.data?q=search&_routes=root", "/all?q=search"]]) {
    const res = await fetch(origin + pathname);
    assert.equal(res.status, 202);
    assert.equal(res.headers.get("Cache-Control"), "private, no-store");
    assert.match(await res.text(), new RegExp(target.replace("?", "\\?")));
  }
});

httpTest("admin data and actions never become public cache entries", async () => {
  if (ADMIN) {
    const admin = await fetch(`${origin}/admin/sources.data?_routes=admin-layout`);
    assert.equal(admin.status, 202);
    assert.equal(admin.headers.get("Cache-Control"), "private, no-store");
    assert.equal(admin.headers.get("X-Accel-Expires"), "0");
    assert.match(await admin.text(), /api\/auth\/login/);
  } else {
    const none = await fetch(`${origin}/admin/sources`);
    assert.equal(none.status, 404, "a site without admin pages has none");
    await none.text();
  }
  const action = await fetch(`${origin}/hot.data`, { method: "POST" });
  assert.equal(action.status, 405);
  assert.equal(action.headers.get("Cache-Control"), "private, no-store");
  assert.equal(action.headers.get("X-Accel-Expires"), "0");
  await action.text();
});

httpTest("gray pages are private like the admin's, whatever their route asks for", async () => {
  for (const pathname of ["/preview", "/preview/", "/preview/models", "/Preview/models", "/admin", "/admin/runs", "/admin/expiry"]) assert.equal(isPrivatePage(pathname), true, pathname);
  for (const pathname of ["/", "/previews", "/all", "/items/preview", "/administer"]) assert.equal(isPrivatePage(pathname), false, pathname);
  for (const pathname of ["/preview/missing", "/preview/missing.data", "/preview/missing.data?_routes=root"]) {
    const res = await fetch(origin + pathname);
    assert.equal(res.headers.get("Cache-Control"), "private, no-store", pathname);
    assert.equal(res.headers.get("X-Accel-Expires"), "0", pathname);
    await res.text();
  }
});

httpTest("browser freshness shares the selected deadline, including slow sibling loaders", async () => {
  const savedDeadline = deadline;
  try {
    deadline = Math.floor(Date.now() / 1000) + 20;
    for (const pathname of ["/", "/_.data?_routes=routes%2Fhome"]) {
      const res = await fetch(origin + pathname);
      const cc = res.headers.get("Cache-Control")!;
      const browser = Number(cc.match(/(?:^|,)\s*max-age=(\d+)/)![1]);
      const shared = Number(cc.match(/(?:^|,)\s*s-maxage=(\d+)/)![1]);
      assert.ok(browser > 0 && browser === shared);
      assert.ok(Date.parse(res.headers.get("Date")!) / 1000 + browser <= deadline);
      assert.equal(res.headers.get("X-Accel-Expires"), `@${deadline}`);
      assert.match(cc, /must-revalidate/);
      assert.doesNotMatch(cc, /stale/);
      await res.text();
    }
    // The selected loader initially grants a positive TTL (at least a whole second), but root metadata
    // finishes after it.
    deadline = Math.floor(Date.now() / 1000) + 2;
    metaAfterDeadline = true;
    await Promise.all(["/", "/_.data?_routes=routes%2Fhome"].map(async (pathname) => {
      const res = await fetch(origin + pathname);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("Cache-Control"), "no-cache");
      assert.equal(res.headers.get("X-Accel-Expires"), "0");
      await res.text();
    }));
  } finally {
    deadline = savedDeadline;
    metaAfterDeadline = false;
  }
});

httpTest("a home page built from the timeline's previous answer is kept by no cache", async () => {
  timelineKept = true;
  try {
    for (const pathname of ["/", "/_.data?_routes=routes%2Fhome"]) {
      const res = await fetch(origin + pathname);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("Cache-Control"), "no-cache", pathname);
      assert.equal(res.headers.get("X-Accel-Expires"), "0", pathname);
      await res.text();
    }
  } finally {
    timelineKept = false;
  }
});

httpTest("item and original pages share the upstream deadline, at most a minute", async () => {
  for (const seconds of [60, 20]) {
    itemFreshness = seconds;
    for (const path of ["/items/freshness.data", "/items/freshness/original.data"]) {
      const res = await fetch(origin + path);
      assert.equal(res.status, 200, path);
      assert.equal(res.headers.get("X-Accel-Expires"), `@${itemDeadline}`, path);
      const cc = res.headers.get("Cache-Control")!;
      const browser = Number(cc.match(/(?:^|,)\s*max-age=(\d+)/)![1]);
      const shared = Number(cc.match(/(?:^|,)\s*s-maxage=(\d+)/)![1]);
      assert.ok(browser > 0 && browser <= seconds && shared === browser, path);
      await res.text();
    }
  }
});

httpTest("report detail honors its upstream deadline, including one shorter than a minute", async () => {
  for (const seconds of [60, 20]) {
    reportFreshness = seconds;
    const res = await fetch(`${origin}/daily/${reportKey}`);
    assert.equal(res.status, 200);
    const expiry = res.headers.get("X-Accel-Expires") ?? "";
    assert.match(expiry, /^@\d+$/);
    assert.ok(Number(expiry.slice(1)) <= reportDeadline);
    if (seconds < 60) assert.equal(expiry, `@${reportDeadline}`);
    assert.match(await res.text(), /本期测试导读/);
  }
});

// A tab opened before a page lost its loader still asks for that page's result, and its router rejects
// a missing one before React's release recovery can run.
httpTest("a page without a loader still answers navigation with an empty result", async () => {
  const res = await fetch(`${origin}/terms.data?_routes=routes%2Fterms`);
  assert.equal(res.status, 200);
  const { value } = await UNSAFE_decodeViaTurboStream(res.body!, globalThis);
  const result = value as Record<string, { data: unknown }>;
  assert.ok("routes/terms" in result, "an already open router must be able to unwrap its requested route");
  assert.equal(result["routes/terms"]!.data, null);
});

// An event's order, filter and page live in its address: the page asks the api only for values it knows and
// sends nothing for the defaults, and the pager keeps the view while it moves a page.
httpTest("story navigation only forwards recognized non-default timeline parameters", async () => {
  const from = storyRequests.length;
  for (const query of ["?order=asc&filter=selected&page=2", "?order=sideways&filter=nope&page=abc", "", "?order=desc&filter=all&page=1"]) {
    const res = await fetch(`${origin}/story/fixture.data${query}`);
    assert.equal(res.status, 200, query);
    await res.text();
  }
  const asked = storyRequests.slice(from).map((url) => {
    const { pathname, searchParams } = new URL(url, "http://fixture");
    return [pathname, [...searchParams].sort()];
  });
  assert.deepEqual(asked, [
    ["/api/site/stories/fixture", [["filter", "selected"], ["order", "asc"], ["page", "2"]]],
    ["/api/site/stories/fixture", []], ["/api/site/stories/fixture", []], ["/api/site/stories/fixture", []],
  ]);
  // An event that was merged sends the reader on with the view of the old address.
  for (const [query, kept] of [["order=asc&page=2", "?order=asc&page=2"], ["order=sideways&page=abc", ""]]) {
    const res = await fetch(`${origin}/story/merged?${query}`, { redirect: "manual" });
    assert.equal(res.status, 308, query);
    assert.equal(res.headers.get("location"), `/story/surviving-story${kept}`);
    await res.text();
  }
});

httpTest("the story pager links to adjacent report pages and keeps their order and filter", async () => {
  const res = await fetch(`${origin}/story/fixture?order=asc&filter=selected&page=2`);
  assert.equal(res.status, 200);
  const $ = cheerio.load(await res.text());
  const pager = $('nav[aria-label="报道翻页"]');
  assert.match(pager.text(), /第 2 \/ 3 页 · 共 201 篇精选报道/);
  const links = pager.find("a").toArray().map((link) => [$(link).text(), $(link).attr("href")]);
  assert.deepEqual(links, [
    ["上一页", "/story/fixture?order=asc&filter=selected"],
    ["下一页", "/story/fixture?order=asc&filter=selected&page=3"],
  ]);
  // The filter is a switch: a group of pressed buttons, not tabs, for it swaps no panels.
  const filter = $('[role="group"][aria-label="报道筛选"] button');
  assert.deepEqual(filter.toArray().map((tab) => [$(tab).text(), $(tab).attr("aria-pressed")]), [["全部报道205", "false"], ["精选报道201", "true"]]);
  assert.equal($('[role="tablist"]').length, 0, "the page names no tabs");
});

httpTest("browser caching preserves noindex and private sign-in responses", async () => {
  const feedback = await fetch(origin + "/feedback");
  assert.equal(feedback.status, 200);
  assert.match(await feedback.text(), /name="robots" content="noindex/);
  assert.equal(feedback.headers.get("Cache-Control"), "public, max-age=300, s-maxage=300, must-revalidate");
  const login = await fetch(origin + "/admin/login");
  assert.equal(login.status, ADMIN ? 200 : 404, "a site without admin pages has no admin sign-in either");
  assert.equal(login.headers.get("Cache-Control"), "private, no-store");
  if (ADMIN) assert.equal(login.headers.get("X-Robots-Tag"), "noindex, nofollow");
  await login.text();
});

test("a signed-in admin is sent past the sign-in page", { skip: !ADMIN && "this site has no admin pages" }, async () => {
  const api = fakeApi((url, res, req) => {
    if (url.pathname === "/api/admin/me") {
      if (req.headers.cookie?.includes("aihot_admin=fixture")) return { name: "Fixture admin", csrf: "fixture", dev: false };
      res.statusCode = 401;
      return { code: "unauthorized" };
    }
    if (url.pathname === "/api/auth/options") return { password: true };
  });
  const signedIn = await startWebServer(api);
  try {
    const res = await fetch(`${signedIn.origin}/admin/login?return=%2Fadmin%2Fcontent`, { headers: { cookie: "aihot_admin=fixture" }, redirect: "manual" });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "/admin/content");
    await res.text();
    for (const [target, location] of [["javascript:alert(1)", SIGN_IN_HOME], ["//evil.example/admin", SIGN_IN_HOME], ["/x/..//evil.example", SIGN_IN_HOME], ["https://evil.example/admin", "/admin"], ["/free-preview", "/free-preview"]]) {
      const away = await fetch(`${signedIn.origin}/admin/login?return=${encodeURIComponent(target!)}`, { headers: { cookie: "aihot_admin=fixture" }, redirect: "manual" });
      assert.equal(away.headers.get("location"), location, target);
      await away.text();
    }
    const anonymous = await fetch(`${signedIn.origin}/admin/login?return=%2Fadmin`, { redirect: "manual" });
    assert.equal(anonymous.status, 200, "without a session the page still offers the ways in");
    await anonymous.text();
  } finally {
    await signedIn.stop();
  }
});

httpTest("a visitor cannot name its own address to the api without a trusted proxy in front", async () => {
  const res = await fetch(`${origin}/api/site/echo-client`, { headers: { "X-Forwarded-For": "6.6.6.6", "X-Real-IP": "6.6.6.6" } });
  assert.deepEqual(await res.json(), { forwarded: "127.0.0.1", real: "127.0.0.1" });
});

test("a proxy is named by an address or a block, never by everyone", () => {
  // One address has one form: a server listening on `::` reports an IPv4 peer mapped, a zone names a link,
  // and a proxy may add the sender's port.
  for (const [given, address] of [
    ["::ffff:192.0.2.1", "192.0.2.1"], ["FE80::1%eth0", "fe80::1"], ["2001:DB8::1", "2001:db8::1"], ["[2001:db8::1]", "2001:db8::1"],
    ["192.0.2.1:5678", "192.0.2.1"], ["[2001:db8::1]:5678", "2001:db8::1"],
  ]) {
    assert.equal(normalizeAddress(given!), address, given);
  }
  for (const bad of ["192.0.2", "unknown", "", "example.com", "192.0.2.1:5678:9"]) assert.equal(normalizeAddress(bad), null, bad);

  const named = parseTrustedProxies("10.1.0.0/16, 2001:db8::/32,192.0.2.9");
  for (const [address, trusted] of [
    ["10.1.2.3", true], ["10.1.255.255", true], ["::ffff:10.1.2.3", true], ["10.2.1.1", false],
    ["2001:db8::1", true], ["2001:db8:ffff::1", true], ["2001:db9::1", false], ["::ffff:2001:db8::1", false],
    ["192.0.2.9", true], ["192.0.2.10", false], ["::1", false],
  ] as const) assert.equal(isTrustedProxy(named, address), trusted, address);
  assert.equal(isTrustedProxy(named, null), false, "what is not an address is not a proxy");

  // Left unset, the list is this machine's own loopback.
  const loopback = parseTrustedProxies(undefined);
  for (const [address, trusted] of [["127.0.0.1", true], ["127.255.255.254", true], ["::ffff:127.0.0.1", true], ["::1", true], ["172.18.0.1", false], ["192.168.1.1", false]] as const) {
    assert.equal(isTrustedProxy(loopback, address), trusted, address);
  }
  assert.equal(isTrustedProxy(parseTrustedProxies("fc00::/7"), "fd12:3456::1"), true);
  assert.equal(isTrustedProxy(parseTrustedProxies("fc00::/7"), "fe00::1"), false);

  // A /0 block is every address there is, and the rest cannot be read.
  for (const refused of ["0.0.0.0/0", "::/0", "10.0.0.0/33", "2001:db8::/129", "10.0.0.1/", "/24", "10.0.0.1/-8", "example.com", "10.0.0.1/abc"]) {
    assert.equal(parseRange(refused), null, refused);
  }
  assert.deepEqual(parseRange("192.0.2.9"), parseRange("192.0.2.9/32"));
  assert.throws(() => parseTrustedProxies("10.0.0.1, everyone"), /TRUSTED_PROXIES names "everyone"/);
  assert.throws(() => parseTrustedProxies("10.0.0.0/8 ::/0"), /TRUSTED_PROXIES names "::\/0"/);
});

// With TRUST_PROXY on, the forwarded address is read for a connection from a named proxy only. A visitor
// reaching the web server from anywhere else — the port published to every interface — is the address on
// their own connection, whatever they name: the limit that counts visitors cannot be slipped past.
test("with TRUST_PROXY on, only a connection from a named proxy speaks for the visitor", async () => {
  const echo = async (env: NodeJS.ProcessEnv, headers: Record<string, string>) => {
    const server = await startWebServer(fakeApi((url, _res, req) => {
      if (url.pathname === "/api/site/echo-client") return { forwarded: req.headers["x-forwarded-for"], real: req.headers["x-real-ip"] };
    }), { TRUST_PROXY: "true", READER_WALL_ENABLED: "false", ...env });
    try {
      const res = await fetch(`${server.origin}/api/site/echo-client`, { headers: { "X-Forwarded-For": "6.6.6.6, 203.0.113.7", "X-Real-IP": "6.6.6.6", ...headers } });
      return await res.json();
    } finally { await server.stop(); }
  };
  // Unset, the list is the loopback: the reverse proxy on this machine.
  assert.deepEqual(await echo({}, {}), { forwarded: "203.0.113.7", real: "203.0.113.7" });
  // The proxy added the visitor's port: it is not part of the address.
  assert.deepEqual(await echo({}, { "X-Forwarded-For": "6.6.6.6, 203.0.113.7:5678" }), { forwarded: "203.0.113.7", real: "203.0.113.7" });
  // Reached directly from an address that is not named.
  assert.deepEqual(await echo({ TRUSTED_PROXIES: "192.0.2.0/24" }, {}), { forwarded: "127.0.0.1", real: "127.0.0.1" });
  // What the proxy named is not an address: the visitor counts as the proxy's own.
  assert.deepEqual(await echo({}, { "X-Forwarded-For": "6.6.6.6, unknown" }), { forwarded: "127.0.0.1", real: "127.0.0.1" });
  // A list that cannot be read stops the server before it listens.
  await assert.rejects(echo({ TRUSTED_PROXIES: "0.0.0.0/0" }, {}), /TRUSTED_PROXIES names "0\.0\.0\.0\/0"/);
});

// A CDN that fetches the web port itself is told from everyone else by a key it sends (ORIGIN_PULL_SECRET):
// pages, static files, redirects and the api all stay closed without it, and only then is a proxy trusted.
test("with an origin pull secret, only the requests that carry it are answered", async () => {
  const css = readdirSync(new URL("../build/client/assets/", import.meta.url)).find((file) => file.endsWith(".css"));
  assert.ok(css, "the built site has a stylesheet");
  const reached: string[] = [];
  const keyed = await startWebServer(fakeApi((url, _res, req) => {
    reached.push(url.pathname);
    if (url.pathname === "/api/site/echo-client") return { forwarded: req.headers["x-forwarded-for"], real: req.headers["x-real-ip"] };
  }), { ORIGIN_PULL_SECRET: "pull-key", TRUST_PROXY: "true", READER_WALL_ENABLED: "false" });
  const key = { "X-Origin-Pull": "pull-key" };
  const send = (path: string, headers: Record<string, string> = {}, method = "GET") =>
    fetch(`${keyed.origin}${path}`, { headers, method, redirect: "manual" });
  try {
    for (const [path, headers, method] of [
      ["/about", {}, "GET"], ["/api/health", {}, "GET"], [`/assets/${css}`, {}, "GET"], ["/about/", {}, "GET"], ["/api/feedback", {}, "POST"],
      ["/about", { "X-Origin-Pull": "pull-kez" }, "GET"], ["/api/health", { "X-Origin-Pull": "pull-key, pull-key" }, "GET"],
    ] as Array<[string, Record<string, string>, string]>) {
      const res = await send(path, headers, method);
      assert.equal(res.status, 403, `${method} ${path} with ${JSON.stringify(headers)}`);
      assert.equal(res.headers.get("Cache-Control"), "no-store", path);
      await res.text();
    }
    assert.deepEqual(reached, [], "none of them reached the api");
    // An alias of the site's address may point at this machine rather than at the CDN: its way to the site's
    // own address needs no key.
    const [alias] = DEPLOYMENT.hostRedirects;
    if (alias) {
      const res = await send("/about?q=1", { "x-forwarded-host": alias });
      assert.equal(res.status, 301);
      assert.equal(res.headers.get("location"), `${keyed.origin}/about?q=1`);
      await res.text();
    }
    for (const [path, status] of [["/about", 200], ["/api/health", 200], [`/assets/${css}`, 200], ["/about/", 301]] as const) {
      const res = await send(path, key);
      assert.equal(res.status, status, path);
      await res.text();
    }
    // Carried, the request came through the proxy: the visitor is the address the proxy added, the last one.
    const echoed = await send("/api/site/echo-client", { ...key, "X-Forwarded-For": "6.6.6.6, 203.0.113.7" });
    assert.deepEqual(await echoed.json(), { forwarded: "203.0.113.7", real: "203.0.113.7" });
  } finally { await keyed.stop(); }
});

// The real listener must own its ephemeral port; reserving and releasing one before spawn races
// another CI process. Canonical URLs still have to identify the listener's actual address.
test("a web server assigned port zero serves its own canonical address", async () => {
  const ephemeral = await startWebServer(fakeApi(), { WEB_PORT: "0", SITE_URL: "http://127.0.0.1:0" });
  try {
    const response = await fetch(`${ephemeral.origin}/about`);
    assert.equal(response.status, 200);
    assert.ok((await response.text()).includes(`rel="canonical" href="${ephemeral.origin}/about"`));
  } finally { await ephemeral.stop(); }
});

test("SSR keeps reaching an API that answers 503 and opens the circuit on transport failures", async () => {
  const path = "/items/circuit";
  let hits = 0;
  let unavailable = true;
  const upstream = fakeApi((url, res) => {
    if (url.pathname === `/api/site${path}`) hits++;
    if (unavailable) {
      res.statusCode = 503;
      return { code: "unavailable" };
    }
    if (url.pathname === `/api/site${path}`) return itemDetail({ id: "circuit", title: "测试条目" });
  });
  const server = await startWebServer(upstream);
  const port = (upstream.address() as AddressInfo).port;
  const read = async (status: number) => {
    const res = await fetch(server.origin + path, { signal: AbortSignal.timeout(1_000) });
    assert.equal(res.status, status);
    if (status === 503) assert.equal(res.headers.get("Cache-Control"), "private, no-store");
    await res.text();
  };
  try {
    for (let i = 1; i <= 4; i++) {
      await read(503);
      assert.equal(hits, i, "an HTTP 503 must not trip the circuit");
    }

    await new Promise<void>((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve()));
    for (let i = 0; i < 4; i++) await read(503);

    // A refused connection is fast too. Restart behind the open circuit and check that it is bypassed.
    unavailable = false;
    upstream.listen(port, "127.0.0.1");
    await once(upstream, "listening");
    await read(503);
    assert.equal(hits, 4, "SSR must not contact the API while the circuit is open");
    assert.equal(server.logs().match(/"msg":"ssr api circuit open"/g)?.length, 1);

    await delay(5_000);
    await read(200);
    assert.equal(hits, 5);
  } finally {
    await server.stop();
  }
});

test("SIGTERM exits promptly with an idle keep-alive connection", async () => {
  const server = await startWebServer(fakeApi());
  const agent = new Agent({ keepAlive: true });
  try {
    const request = get(server.origin + "/about", { agent, signal: AbortSignal.timeout(2_000) });
    const [res] = (await once(request, "response")) as [IncomingMessage];
    assert.equal(res.statusCode, 200);
    const idle = once(agent, "free", { signal: AbortSignal.timeout(2_000) });
    res.resume();
    await idle;

    server.kill("SIGTERM");
    const code = await Promise.race([
      server.exited,
      delay(2_000, undefined, { ref: false }).then(() => assert.fail("web ignored SIGTERM")),
    ]);
    assert.equal(code, 0);
  } finally {
    agent.destroy();
    await server.stop();
  }
});

httpTest("immutable assets negotiate precompressed bytes without changing content or cache policy", async () => {
  const dir = new URL("../build/client/assets/", import.meta.url);
  const name = readdirSync(dir).find(file => file.endsWith(".css") && readFileSync(new URL(file, dir)).length > 1024)!;
  const original = readFileSync(new URL(name, dir));
  for (const [accept, encoding] of [
    ["gzip, br", "br"], ["br;q=0.2, gzip", "gzip"], ["br;q=0, *;q=1", "gzip"],
    ["gzip;q=0, br;q=0", null], ["identity, br;q=0.5", null],
  ] as const) {
    const url = origin + "/assets/" + name;
    const headers = { "Accept-Encoding": accept };
    const res = await fetch(url, { headers });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Content-Encoding"), encoding);
    assert.match(res.headers.get("Content-Type")!, /^text\/css/);
    assert.match(res.headers.get("Vary")!, /Accept-Encoding/i);
    assert.match(res.headers.get("Cache-Control")!, /immutable/);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), original);
    const head = await fetch(url, { method: "HEAD", headers });
    assert.equal(head.headers.get("Content-Length"), res.headers.get("Content-Length"));
    assert.equal(head.headers.get("Content-Encoding"), encoding);
    assert.equal(await head.text(), "");
  }
});
