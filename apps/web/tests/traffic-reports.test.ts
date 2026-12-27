// The traffic module's page script (modules/traffic/web/tracker.js) in a real browser, with the content security
// policy enforced. Each failure mode leaves the back office's counts quietly short:
// - the policy stops the script or its reports, so nothing is counted;
// - a page opened inside the site, or left for another site, is not reported;
// - the same time on a page is reported twice, on hiding and again on leaving;
// - a browser that must not be counted (driven by automation, or saying not to be tracked) reports anyway;
// - a report says more of where a reader came from or went than the count needs: a search's own words, a link's query.
import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { chromium, expect, webkit, type Browser } from "@playwright/test";
import type { DataRouter } from "react-router";
import { ADMIN } from "@aihot/site";
import { fakeApi, firefoxOrSkip, itemDetail, startWebServer, visit, type WebServer } from "./web-server.ts";

/** One report as the api receives it: the visit's token and what happened on its pages. */
interface Report { v: number; s?: string; e: Array<{ k: string; id: string; [more: string]: unknown }> }

const READER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const OUTSIDE = "https://example.org/article?token=not-the-counts#part";
const OUTSIDE_PAGE = "https://example.org/article";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const servers: WebServer[] = [];
after(async () => { for (const web of servers) await web.stop(); });

/** The site with its policy enforced, in front of an api that keeps what is reported to it. */
async function counted() {
  const reports: Report[] = [];
  const referrers: string[] = [];
  const api = fakeApi(async (url, res, req) => {
    if (url.pathname === "/api/site/track") {
      referrers.push(req.headers.referer ?? "");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      // A report whose body never arrived (its page was closed as it was sent) is not one.
      const body = Buffer.concat(chunks).toString();
      if (body) reports.push(JSON.parse(body) as Report);
      res.statusCode = 204;
      return res.end();
    }
    if (url.pathname === "/api/site/timeline") return { filters: { channel: "all", category: null, tag: null }, cards: [], nextCursor: null, dayCounts: [], hot: null };
    if (url.pathname === "/api/site/hot") return { entries: [] };
    if (url.pathname === "/api/site/items/outside-link") return itemDetail({ id: "outside-link", title: "原文在别的网站", links: { original: OUTSIDE } });
  });
  const web = await startWebServer(api, { CONTENT_SECURITY_POLICY: "enforce" });
  servers.push(web);
  const events = (k: string) => reports.flatMap((r) => r.e).filter((e) => e.k === k);
  /** Waits for a report: one sent as a page is left is still on its way. */
  const until = async (k: string, count: number) => {
    // A loaded machine can hold a first report back; ten seconds of waiting has never been too few.
    for (let i = 0; i < 200 && events(k).length < count; i++) await sleep(50);
    assert.ok(events(k).length >= count, `${count} "${k}" events did not arrive: ${JSON.stringify(reports)}`);
  };
  return { web, reports, referrers, events, until };
}

/** A browser driven by automation says so and is not counted; this one stands in for a reader's. */
function READS_AS_A_READER() {
  Object.defineProperty(navigator, "webdriver", { get: () => false });
}
/** A reader can opt out through their browser or through the site itself. */
function ASKS_NOT_TO_BE_TRACKED(how: string) {
  Object.defineProperty(navigator, "webdriver", { get: () => false });
  if (how === "GPC") Object.defineProperty(navigator, "globalPrivacyControl", { get: () => true });
  if (how === "DNT") Object.defineProperty(navigator, "doNotTrack", { get: () => "1" });
  if (how === "opted out") localStorage.setItem("autohot:traffic-off", "1");
}

const ENGINES: Array<[name: string, launch: (t: TestContext) => Promise<Browser | undefined>]> = [
  ["chromium", async () => chromium.launch({ channel: "chromium" })],
  ["webkit", async () => webkit.launch()],
  ["firefox", firefoxOrSkip],
];

for (const [name, launch] of ENGINES) {
  test(`a reader's page views, time on pages and click to another site reach the api (${name}), under the enforced policy`, async (t) => {
    const browser = await launch(t);
    // Where Firefox did not open, the test has been skipped.
    if (!browser) return;
    const { web, reports, events, until } = await counted();
    try {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, userAgent: READER_UA });
      await context.addInitScript(READS_AS_A_READER);
      const tab = await context.newPage();

      // Opened from a search engine: the report says which site the reader came from, not what they searched for.
      await tab.goto(`${web.origin}/`, { referer: "https://www.baidu.com/s?wd=一句话" });
      await tab.waitForFunction(() => (globalThis as { __reactRouterDataRouter?: DataRouter }).__reactRouterDataRouter?.state.initialized);
      await until("pv", 1);
      const first = events("pv")[0]!;
      assert.deepEqual([first.p, first.n, first.r], ["/", 1, "https://www.baidu.com"]);
      assert.ok(Number(first.w) > 0, "the page's width");
      assert.equal(typeof first.l, "string", "the browser's language");

      // A move inside the site: the page left reports its time, the new one is a page view that came from the site.
      await tab.locator('a[href="/hot"]:visible').first().click();
      await tab.waitForFunction(() => location.pathname === "/hot");
      await until("pv", 2);
      await until("en", 1);
      const left = events("en").find((e) => e.p === "/")!;
      assert.ok(Number(left.ms) > 0, "the time on the page that was left");
      const second = events("pv").find((e) => e.p === "/hot")!;
      assert.deepEqual([second.n, second.id !== first.id], [2, true]);
      assert.ok(!("r" in second), "a move inside the site came from the site");
      assert.equal(new Set(reports.map((r) => r.s)).size, 1, "one visit behind every report");
      assert.match(reports[0]!.s!, /^[0-9a-f]{32}$/);

      // Hidden, then gone: one stretch of reading, reported once. The wait first: a hide in the same
      // millisecond the page opened has nothing to report yet.
      await sleep(150);
      await tab.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await until("en", 2);
      await tab.evaluate(() => { window.dispatchEvent(new Event("pagehide")); });
      await sleep(300);
      assert.deepEqual(events("en").filter((e) => e.p === "/hot").map((e) => e.ms).length, 1, "the time on the page was reported twice");

      // A click to another site is reported as it is made, with the page it went to and none of the link's query.
      // The other site answers at once: the test never goes to it.
      await context.route(`${OUTSIDE_PAGE}**`, (route) => route.fulfill({ status: 200, body: "" }));
      await visit(tab, `${web.origin}/items/outside-link`);
      await tab.locator(`a[href="${OUTSIDE}"]:visible`).first().click();
      await until("ob", 1);
      const out = events("ob")[0]!;
      assert.deepEqual([out.p, out.u], ["/items/outside-link", OUTSIDE_PAGE]);
    } finally {
      await browser.close();
    }
  });
}

test("distribution attribution is a single tag on the landing view, with no raw query or fragment in the report", async () => {
  const { web, reports, referrers, events, until } = await counted();
  const browser = await chromium.launch({ channel: "chromium", args: ["--disable-back-forward-cache"] });
  try {
    const context = await browser.newContext({ userAgent: READER_UA });
    await context.addInitScript(READS_AS_A_READER);
    const tab = await context.newPage();
    let views = 0;
    const next = async () => {
      await until("pv", ++views);
      return events("pv")[views - 1]!;
    };
    await tab.goto(web.origin + "/?utm_source=github&token=not-the-counts#section", { referer: "https://glama.ai/private?token=not-the-counts" });
    const first = await next();
    assert.deepEqual([first.p, first.r, first.via, first.restored], ["/", "https://glama.ai", "github", undefined]);
    // Without the back/forward cache a new document may or may not retain its referrer.
    await tab.goto(web.origin + "/hot");
    assert.equal((await next()).p, "/hot");
    await tab.goBack();
    const restored = await next();
    const ref = await tab.evaluate(() => document.referrer ? new URL(document.referrer).origin : undefined);
    assert.deepEqual([restored.p, restored.n, restored.r, restored.via, restored.restored], ["/", 1, ref, undefined, true]);
    assert.notEqual(restored.id, first.id);
    await tab.reload();
    const reload = await next();
    assert.deepEqual([reload.n, reload.via], [3, undefined]);
    await tab.evaluate(() => history.pushState({}, "", "/hot#via=mcp-glama"));
    const spa = await next();
    assert.deepEqual([spa.n, spa.via], [2, undefined]);
    await tab.goto(web.origin + "/#via=mcp-mcptry");
    assert.equal((await next()).via, "mcp-mcptry");
    await tab.goto(web.origin + "/hot#via=mcp");
    assert.equal((await next()).via, "mcp");
    await tab.goto(web.origin + "/?utm_source=glama", { referer: web.origin + "/hot" });
    assert.equal((await next()).via, undefined);
    for (const params of ["utm_source=pages&utm_source=pages", "utm_source=github#via=mcp", "utm_source=not-the-counts", "a=1#via=mcp-glama&private=not-the-counts"]) {
      await tab.goto(web.origin + "/?" + params);
      assert.equal((await next()).via, undefined, params);
    }
    assert.equal(events("pv").length, views);
    assert.ok(events("pv").every((event) => !event.via || event.n === 1));
    assert.doesNotMatch(JSON.stringify([reports, referrers]), /not-the-counts|utm_source|#via=|#section/);
  } finally {
    await browser.close();
  }
});

test("a browser driven by automation, and one that says not to be tracked, report nothing", async () => {
  const { web, reports } = await counted();
  const browser = await chromium.launch({ channel: "chromium" });
  try {
    for (const how of ["driven by automation", "GPC", "DNT", "opted out"]) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, userAgent: READER_UA });
      if (how !== "driven by automation") await context.addInitScript(ASKS_NOT_TO_BE_TRACKED, how);
      const tab = await context.newPage();
      await visit(tab, `${web.origin}/#via=mcp-glama`);
      await tab.locator('a[href="/hot"]:visible').first().click();
      await tab.waitForFunction(() => location.pathname === "/hot");
      await sleep(500);
      assert.deepEqual(reports, [], `a browser ${how} was counted`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
});

test("on a phone the admin can filter browser versions and change the reporting range", { skip: !ADMIN }, async () => {
  const day = "2026-10-07";
  const api = fakeApi(({ pathname, searchParams }) => {
    if (pathname === "/api/admin/me" || pathname === "/api/admin/page-access") return { name: "站长", csrf: "fixture", dev: false };
    if (pathname === "/api/admin/nav-counts") return {};
    if (pathname === "/api/admin/traffic/status") return { firstDay: day, accepted: 8, waiting: 0, refused: {}, strangers: [], rawDays: 30, geo: true };
    if (pathname !== "/api/admin/traffic/browsers") return;
    const days = searchParams.get("days");
    if (days === "30") return { from: "2026-09-08", to: day, updated: "10:00", days: [], browsers: [], versions: [], apps: [], active: [] };
    if (days === "7") return {
      from: "2026-10-01", to: day, updated: "10:00", days: Array.from({ length: 7 }, (_, i) => `2026-10-0${i + 1}`),
      browsers: [
        { key: "chrome", label: "Chrome", pv: 5, uv: 2, daily: [{ day, pv: 5, uv: 2 }] },
        { key: "safari", label: "Safari", pv: 3, uv: 1, daily: [{ day, pv: 3, uv: 1 }] },
      ],
      versions: [
        { key: "chrome 131", label: "Chrome 131", browser: "chrome", pv: 5 },
        { key: "safari 17", label: "Safari 17", browser: "safari", pv: 3 },
      ],
      apps: [{ key: "wechat", label: "微信", pv: 2 }], active: [{ key: "chrome", label: "Chrome", uv: 1 }],
    };
  });
  const web = await startWebServer(api);
  servers.push(web);
  const browser = await chromium.launch({ channel: "chromium" });
  try {
    const page = await browser.newPage({ viewport: { width: 375, height: 812 }, hasTouch: true });
    await visit(page, `${web.origin}/admin/traffic?tab=browsers`);
    await expect(page.getByText("Safari 17", { exact: true })).toBeVisible();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.getByRole("button", { name: "Chrome", exact: true }).click();
    await expect(page.getByText("Safari 17", { exact: true })).toHaveCount(0);
    await expect(page.getByText("Chrome 131", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "近 30 天", exact: true }).click();
    await expect(page.getByText("所选时段暂无浏览器数据")).toBeVisible();
    await expect(page.getByText("Chrome 131", { exact: true })).toHaveCount(0);
  } finally {
    await browser.close();
  }
});

test("MCP execution, QA, probes and browser landings stay distinct, including on older reporting ranges", { skip: !ADMIN }, async () => {
  const day = "2026-10-07";
  const api = fakeApi(({ pathname, searchParams }) => {
    if (pathname === "/api/admin/me" || pathname === "/api/admin/page-access") return { name: "站长", csrf: "fixture", dev: false };
    if (pathname === "/api/admin/nav-counts") return {};
    if (pathname === "/api/admin/traffic/status") return { firstDay: day, accepted: 8, waiting: 0, refused: {}, strangers: [], rawDays: 30, geo: true };
    if (pathname !== "/api/admin/traffic/api") return;
    const days = searchParams.get("days");
    const base = {
      from: "2026-10-01", to: day, hits: 39, series: [{ at: day, hits: 39 }], exits: [], clients: [], statuses: [],
      byExit: [], paths: [], mediaErrors: { failed: 0, busy: 0 }, mcpToday: [{ operation: "POST 调用工具", status: "2xx", hits: 17 }],
    };
    if (days === "30") return base;
    if (days === "90") return { ...base, mcp: { days: 90, accounted: 0, unclassified: 39, rows: [], landings: [], landingDays: 0 } };
    const request = (operation: string, outcome: string, hits: number, signal = "tag") => ({
      operation, outcome, hits, signal, channel: "mcptry", tool: operation === "call" && outcome !== "rejected" ? "search" : "none",
    });
    return { ...base, mcp: {
      days: 7, accounted: 34, unclassified: 5, landingDays: 3, interrupted: [request("call", "unfinished", 2)],
      rows: [
        request("ping", "answered", 2), request("discover", "answered", 3), request("call", "success", 4),
        request("call", "tool_error", 2), request("call", "exception", 1), request("call", "unfinished", 1),
        request("call", "rejected", 5), request("call", "success", 7, "qa"), request("discover", "answered", 9, "probe"),
      ],
      visits: [
        { channel: "pages", signal: "tag", filtered: true, arrivals: 8, tenSeconds: 2, continued: 1, outbound: 0 },
        { channel: "mcp", signal: "mcp", filtered: false, arrivals: 6, tenSeconds: 5, continued: 2, outbound: 1 },
      ],
      landings: [
        { channel: "github", signal: "referrer", pv: 23, first: 9, engaged: 6, outbound: 2 },
        { channel: "glama", signal: "conflict", pv: 1, first: 1, engaged: 0, outbound: 0 },
        { channel: "mcptry", signal: "mcp", pv: 2, first: 1, engaged: 1, outbound: 0 },
      ],
    } };
  });
  const web = await startWebServer(api);
  servers.push(web);
  const browser = await chromium.launch({ channel: "chromium" });
  try {
    const page = await browser.newPage({ viewport: { width: 375, height: 812 }, hasTouch: true });
    await visit(page, web.origin + "/admin/traffic?tab=api");
    const heading = page.getByRole("heading", { name: "MCP 请求与站内引荐" });
    await expect(heading).toBeVisible();
    const exportLink = page.getByRole("link", { name: "14 天", exact: true });
    await expect(exportLink).toHaveAttribute("href", "/api/admin/traffic/api?days=14&to=2026-10-06");
    const [file] = await Promise.all([page.waitForEvent("download"), exportLink.click()]);
    assert.equal(file.suggestedFilename(), "traffic-2026-10-06-14d.json");
    assert.equal(await file.failure(), null);
    for (const [label, value] of Object.entries({ 心跳请求: 2, 工具发现请求: 3, 调用请求: 13, 进入工具执行: 8, 执行成功: 4, 执行出错: 3 })) {
      await expect(page.locator("dt").filter({ hasText: label }).locator("+ dd")).toHaveText(String(value));
    }
    await expect(page.getByRole("row").filter({ hasText: "已过滤" }).locator("td")).toHaveText(["8", "2", "1", "0"]);
    const behavior = page.getByRole("table").filter({ hasText: "续读" });
    await expect(behavior.getByRole("row").filter({ hasText: "MCP 链接" }).locator("td")).toHaveText(["6", "5", "2", "1"]);
    await expect(page.getByRole("row").filter({ hasText: "引荐域名" }).locator("td")).toHaveText(["23", "9", "6", "2"]);
    await expect(page.getByRole("row").filter({ hasText: "Glama" })).toContainText("来源冲突");
    await expect(page.getByRole("row").filter({ hasText: "MCPtry" })).toContainText("MCP 链接");
    await page.getByText(/^应答前断连/).click();
    await expect(page.getByRole("row").filter({ hasText: "结果未确认" })).toContainText("2");
    await page.getByText(/^请求明细/).click();
    await expect(page.getByRole("row").filter({ hasText: "调用被拒" })).toContainText("渠道标记");
    await page.getByText(/^质检明细/).click();
    await expect(page.getByRole("row").filter({ hasText: "质检" })).toContainText("7");
    await page.getByText(/^显式探测明细/).click();
    await expect(page.getByRole("row").filter({ hasText: "显式探测" })).toContainText("9");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

    await page.getByRole("button", { name: "近 30 天", exact: true }).click();
    await expect(heading).toHaveCount(0);
    await expect(page.getByRole("row").filter({ hasText: "POST 调用工具" })).toContainText("17");
    await page.getByRole("button", { name: "近 90 天", exact: true }).click();
    await expect(page.getByText("暂无可细分的 MCP 应答")).toBeVisible();
    await expect(page.getByText("暂无站内归因汇总")).toBeVisible();
    await expect(page.getByText("执行成功", { exact: true })).toHaveCount(0);
  } finally {
    await browser.close();
  }
});
