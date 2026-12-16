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
  const api = fakeApi(async (url, res, req) => {
    if (url.pathname === "/api/site/track") {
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
  return { web, reports, events, until };
}

/** A browser driven by automation says so and is not counted; this one stands in for a reader's. */
function READS_AS_A_READER() {
  Object.defineProperty(navigator, "webdriver", { get: () => false });
}
/** A reader's browser that asked not to be tracked (Global Privacy Control). */
function ASKS_NOT_TO_BE_TRACKED() {
  Object.defineProperty(navigator, "webdriver", { get: () => false });
  Object.defineProperty(navigator, "globalPrivacyControl", { get: () => true });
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
      // The other site answers at once: the test never goes to it.
      await context.route(`${OUTSIDE_PAGE}**`, (route) => route.fulfill({ status: 200, body: "" }));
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

test("a browser driven by automation, and one that says not to be tracked, report nothing", async () => {
  const { web, reports } = await counted();
  const browser = await chromium.launch({ channel: "chromium" });
  try {
    for (const [how, init] of [["driven by automation", undefined], ["saying not to be tracked", ASKS_NOT_TO_BE_TRACKED]] as const) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, userAgent: READER_UA });
      if (init) await context.addInitScript(init);
      const tab = await context.newPage();
      await visit(tab, `${web.origin}/`);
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
