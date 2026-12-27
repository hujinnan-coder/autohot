// Failure modes, fixed before changing the sign-in page, the admin's account menu or its sign-out form:
// - a wrong password signs nobody in, and the page says so without opening the admin;
// - on a phone, where the sidebar with the account is hidden, there is no way out, or the way out cannot be
//   reached and used from a keyboard;
// - signing out leaves the session in place, so the admin's pages stay open;
// - the public 更多 tab sends visitors to a sign-in screen, or the signed-in 我的 tab fails to revalidate.
import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { chromium, expect, webkit, type Browser } from "@playwright/test";
import { ADMIN, NAV } from "@aihot/site";
import { MODULES } from "@aihot/site/modules";
import { fakeApi, firefoxOrSkip, FIXTURE_AT, startWebServer, visit, type WebServer } from "./web-server.ts";

const PASSWORD = "fixture-password";
const COOKIE = "aihot_admin=fixture";
const HOME = "/admin/audit";
const OUT = "退出登录";

test("the admin opens on runs and shares its navigation with reader approvals at 390 px", {
  skip: (!ADMIN || !MODULES.some(m => m.name === "reader-accounts")) && "requires the admin and reader accounts",
}, async (t) => {
  let healthy = true;
  const api = fakeApi((url) => {
    switch (url.pathname) {
      case "/api/admin/me": return { name: "站长", csrf: "fixture", dev: false };
      case "/api/admin/page-access": return { name: "站长" };
      case "/api/admin/nav-counts": return { readerApplications: 3 };
      case "/api/admin/reader-applications": return { applications: [] };
      case "/api/admin/runs": return {
        queueReady: true, checkedAt: FIXTURE_AT, disk: { used: 25 * 1024 ** 3, total: 100 * 1024 ** 3, warning: false },
        processes: [{ role: "worker", at: FIXTURE_AT, startedAt: FIXTURE_AT, alive: healthy }],
        jobs: [{ job: "ops.alerts", status: healthy ? "ok" : "failed", failed_24h: 0, runs_24h: 1 }],
        health: { sources: { enabled: 0, paused: 0, provider: 0, disabled: 0 }, important: [], pipeline: {}, daily: { end: FIXTURE_AT }, recoveries: [], runway: [], waits: [] },
        grouping: { waiting: 0 }, receipts: { counts: {}, issues: [] }, retrying: { count: 0 },
        timeline: [], queues: [], failedJobs: [], lagging: [], deliveries: [], errors: [], ingest: [],
      };
    }
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const web = await startWebServer(api);
  t.after(() => web.stop());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
  await visit(page, `${web.origin}/admin`);
  await expect(page).toHaveURL(`${web.origin}/admin/runs`);
  await expect(page.getByText("现在一切正常 · 16:00 检查")).toBeVisible();
  await expect(page.getByText("25.0%", { exact: true })).toBeVisible();
  await expect(page.getByText("运行巡检", { exact: true })).toBeVisible();
  const approvals = page.getByRole("navigation").getByRole("link", { name: /申请审批\s*3/ });
  await approvals.click();
  await expect(page).toHaveURL(`${web.origin}/admin/reader-applications`);
  await expect(approvals).toBeInViewport();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(page.getByRole("complementary").getByRole("link", { name: /申请审批\s*3/ })).toBeVisible();
  healthy = false;
  await page.getByRole("navigation").getByRole("link", { name: "运行", exact: true }).click();
  await expect(page.getByText("有 2 处需要你看")).toBeVisible();
  await page.getByRole("link", { name: "定时任务", exact: true }).click();
  await expect(page).toHaveURL(`${web.origin}/admin/runs#scheduled-jobs`);
  await expect(page.getByRole("heading", { name: "定时任务", exact: true })).toBeInViewport();
});

test("RSS address and advanced JSON stay in sync, and a merge gets a live target preview", { skip: !ADMIN && "this site has no admin pages" }, async (t) => {
  const api = fakeApi((url) => {
    switch (url.pathname) {
      case "/api/admin/me": return { name: "站长", csrf: "fixture", dev: false };
      case "/api/admin/sources/rss-fixture": return {
        source: { id: "rss-fixture", kind: "rss", name: "示例信源", tier: "T1", interval_minutes: 30, participation_mode: "editorial", tags: [], uses: [], config: { feedUrl: "https://example.test/one", limit: 2 }, updated_at: FIXTURE_AT },
        history: [], runs: [], items: [], stats: { total: 0, last7d: 0, selected: 0 }, useLabels: {},
      };
      case "/api/admin/content/fixture": return {
        article: { id: "fixture", source_id: "rss-fixture", source_name: "示例信源", title: "示例报道", source_kind: "rss", url: "https://example.test/article", revision: 1, body_status: "ok", processing_state: "analyzed" },
        membership: [{ fact_id: 1, fact_title: "示例事实", story_id: 10, story_title: "当前事件", role: "primary" }],
        discoveries: [], revisions: [], analyses: [], ledger: [], decisions: [], deliveries: [], history: [],
      };
      case "/api/admin/stories/21": return { title: "另一场发布会", reportCount: 5 };
    }
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const web = await startWebServer(api);
  t.after(() => web.stop());
  const page = await browser.newPage();
  await visit(page, `${web.origin}/admin/sources/rss-fixture`);
  const address = page.getByLabel(/订阅地址/);
  const json = page.getByLabel("采集配置（JSON）");
  await expect(address).toHaveValue("https://example.test/one");
  await expect(json).toBeHidden();
  await address.fill("https://example.test/two");
  await page.getByText("高级设置", { exact: true }).click();
  assert.deepEqual(JSON.parse(await json.inputValue()), { feedUrl: "https://example.test/two", limit: 2 });
  await json.fill('{"feedUrl":"https://example.test/three","limit":2}');
  await expect(address).toHaveValue("https://example.test/three");
  await json.fill("{");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByText(/配置不是合法 JSON/)).toBeVisible();

  await visit(page, `${web.origin}/admin/content/fixture`);
  await page.getByRole("button", { name: "把这个事件并入…" }).click();
  const dialog = page.getByRole("dialog", { name: "合并事件" });
  const target = dialog.getByLabel(/并入的目标事件编号/);
  await target.fill("21");
  await expect(dialog.getByText("另一场发布会 · 5 篇报道")).toBeVisible();
  await target.fill("9999");
  await expect(dialog.getByText("没有这个事件")).toBeVisible();
  await expect(dialog.getByText("另一场发布会 · 5 篇报道")).toBeHidden();
});

/** The admin's API as far as signing in and out goes: the session is the cookie, and nothing else is kept. */
const api = (onSessionRead?: () => void) => fakeApi(async (url, res, req) => {
  if (url.pathname === "/api/admin/me") onSessionRead?.();
  if (url.pathname.startsWith("/api/site/")) return;
  const signedIn = req.headers.cookie?.includes(COOKIE) ?? false;
  const signInPage = (returnTo: string | null = HOME, error?: string) => `/admin/login?${new URLSearchParams({ return: returnTo ?? HOME, ...(error ? { error } : {}) })}`;
  if (url.pathname === "/api/auth/login") { res.statusCode = 302; res.setHeader("Location", signInPage(url.searchParams.get("return"))); res.end(); return; }
  if (url.pathname === "/api/auth/options") return { password: true };
  if (url.pathname === "/api/auth/password" && req.method === "POST") {
    let body = "";
    for await (const chunk of req) body += chunk;
    const right = new URLSearchParams(body).get("password") === PASSWORD;
    res.statusCode = 303;
    if (right) res.setHeader("Set-Cookie", `${COOKIE}; Path=/; HttpOnly; SameSite=Lax`);
    res.setHeader("Location", right ? (new URLSearchParams(body).get("return") ?? HOME) : signInPage(new URLSearchParams(body).get("return"), "wrong"));
    res.end();
    return;
  }
  if (url.pathname === "/api/auth/logout" && req.method === "POST") {
    res.statusCode = 303;
    res.setHeader("Set-Cookie", "aihot_admin=; Path=/; Max-Age=0");
    res.setHeader("Location", signInPage());
    res.end();
    return;
  }
  if (!signedIn) { res.statusCode = 401; return { code: "unauthorized" }; }
  if (url.pathname === "/api/admin/me") return { name: "Fixture admin", csrf: "fixture", dev: false };
  if (url.pathname === "/api/admin/nav-counts") return {};
  if (url.pathname === "/api/admin/audit") return { page: 1, rows: [] };
});

const servers: WebServer[] = [];
after(async () => { for (const web of servers) await web.stop(); });

const sessionOf = (browser: Browser) => browser.contexts()[0]!.cookies();
const hasSession = async (browser: Browser) => (await sessionOf(browser)).some((cookie) => cookie.name === "aihot_admin" && cookie.value === "fixture");
const activeLabel = (page: import("@playwright/test").Page) => page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
/** Tabs forward until the button named `label` has the focus: the keyboard's way to it. */
const tabTo = async (page: import("@playwright/test").Page, label: string) => {
  for (let i = 0; i < 15 && (await activeLabel(page)) !== label; i += 1) await page.keyboard.press("Tab");
  assert.equal(await activeLabel(page), label, `Tab reaches the ${label} button`);
};
const signIn = async (page: import("@playwright/test").Page, password: string, landing: RegExp) => {
  await page.fill("#password", password);
  await Promise.all([page.waitForURL(landing, { waitUntil: "networkidle" }), page.click("button[type=submit]")]);
  await visit(page, page.url());
};

const DEVICES: Array<[device: string, launch: (t: TestContext) => Promise<Browser | undefined>, phone: boolean, engine: "chromium" | "webkit" | "firefox"]> = [
  ["a computer", async () => chromium.launch({ channel: "chromium" }), false, "chromium"],
  ["a phone", async () => chromium.launch({ channel: "chromium" }), true, "chromium"],
  ["a computer, WebKit", async () => webkit.launch(), false, "webkit"],
  ["a phone, WebKit", async () => webkit.launch(), true, "webkit"],
  ["a computer, Firefox", firefoxOrSkip, false, "firefox"],
  ["a phone, Firefox", firefoxOrSkip, true, "firefox"],
];

for (const [device, launch, phone, engine] of DEVICES) {
  test(`the admin signs in and back out on ${device}, from the keyboard too`, { skip: !ADMIN && "this site has no admin pages" }, async (t) => {
    const browser = await launch(t);
    // Where Firefox did not open, the test has been skipped.
    if (!browser) return;
    const web = await startWebServer(api());
    servers.push(web);
    try {
      // A phone is a narrow screen that cannot hover: the touch styles (targets of 44 px) follow `hover: none`.
      const context = await browser.newContext(phone ? { viewport: { width: 390, height: 844 }, hasTouch: true } : { viewport: { width: 1280, height: 900 } });
      const page = await context.newPage();

      await page.goto(`${web.origin}${HOME}`, { waitUntil: "networkidle" });
      assert.equal(new URL(page.url()).pathname, "/admin/login", "the admin's pages send a visitor to the sign-in page");

      // A wrong password lands back on the sign-in page with the reason, signed out.
      await signIn(page, "not-the-password", /error=wrong/);
      await page.getByText("密码不对，再试一次。").waitFor({ state: "visible" });
      assert.equal(await hasSession(browser), false);
      await page.goto(`${web.origin}${HOME}`, { waitUntil: "networkidle" });
      assert.equal(new URL(page.url()).pathname, "/admin/login", "the admin's pages are still closed");

      await signIn(page, PASSWORD, new RegExp(`${HOME}$`));
      assert.equal(await hasSession(browser), true);
      await page.getByText("Fixture admin").first().waitFor({ state: "attached" });

      if (phone) {
        // No sidebar on a phone: the way out is in the account menu at the end of the top bar.
        assert.equal(await page.locator("aside").isVisible(), false);
        const account = page.getByRole("button", { name: "账号" });
        // Only WebKit holds the touch emulation (a screen that cannot hover, where the touch styles apply).
        const touch = engine === "webkit" && (await page.evaluate(() => matchMedia("(hover: none)").matches));
        if (touch) {
          const box = await account.boundingBox();
          assert.ok(box && box.width >= 44 && box.height >= 44, `the account button is a touch target: ${JSON.stringify(box)}`);
        }
        // Tab reaches it where Tab moves through buttons (Chromium). WebKit's, like Safari's defaults, passes over them
        // and Firefox's follows the system's keyboard setting, so there they take the focus directly.
        if (engine === "chromium") await tabTo(page, "账号");
        else await account.focus();
        await page.keyboard.press("Enter");
        const entry = page.getByRole("menuitem", { name: OUT });
        await entry.waitFor({ state: "visible" });
        assert.equal(await entry.evaluate((element) => document.activeElement === element), true, "opening the menu focuses its entry");
        if (touch) {
          await page.waitForTimeout(300); // the menu's opening animation
          const target = await entry.boundingBox();
          assert.ok(target && target.height >= 44, `the entry is a touch target: ${JSON.stringify(target)}`);
        }
        await Promise.all([page.waitForURL(/\/admin\/login/, { waitUntil: "networkidle" }), page.keyboard.press("Enter")]);
      } else {
        const out = page.getByRole("button", { name: OUT });
        assert.equal(await out.count(), 1, "one way out is in reach: the sidebar's");
        await out.focus();
        await Promise.all([page.waitForURL(/\/admin\/login/, { waitUntil: "networkidle" }), page.keyboard.press("Enter")]);
      }

      assert.equal(new URL(page.url()).pathname, "/admin/login");
      assert.equal(await hasSession(browser), false, "signing out ends the session");
      await page.goto(`${web.origin}${HOME}`, { waitUntil: "networkidle" });
      assert.equal(new URL(page.url()).pathname, "/admin/login", "and the admin's pages are closed again");
    } finally {
      await browser.close();
    }
  });
}

test("public tools are reachable without a session check on phones and narrow desktops", async () => {
  let reads = 0;
  const web = await startWebServer(api(() => { reads++; }));
  servers.push(web);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
    const response = await page.goto(web.origin + "/starred", { waitUntil: "networkidle" });
    assert.match(response!.headers()["cache-control"]!, /^public/);
    assert.match(response!.headers().vary!, /cookie/i);
    const nav = page.getByRole("navigation", { name: "底部导航" });
    await expect(nav.locator('a[href="/more"]')).toHaveCount(0);
    await nav.getByRole("link", { name: "更多" }).tap();
    await expect(page).toHaveURL(web.origin + "/tools");
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { name: "更多" })).toBeVisible();
    for (const to of ["/starred", "/changelog", "/about", "/feedback", "/terms", "/privacy"]) {
      await expect(main.locator(`a[href="${to}"]`)).toBeVisible();
    }
    await expect(main.locator('a[href="/topics"]')).toHaveCount(NAV.hidden.includes("/topics") ? 0 : 1);
    await expect(main.locator('a[href="/following"]')).toHaveCount(MODULES.some(m => m.name === "following") ? 1 : 0);
    await expect(main.locator('a[href="/agent"],a[href="/account"],a[href^="/admin"]')).toHaveCount(0);
    await main.getByRole("radio", { name: "深色" }).click();
    await main.getByLabel("字体").selectOption("browser");
    await main.getByRole("link", { name: "收藏" }).tap();
    await page.locator("header").getByRole("button", { name: "更多" }).tap();
    await expect(page).toHaveURL(web.origin + "/tools");
    await expect(main.getByLabel("字体")).toHaveValue("browser");
    await page.setViewportSize({ width: 250, height: 740 });
    await expect(nav.getByRole("link", { name: "更多" })).toBeVisible();
    await expect(nav.locator('a[href="/hot"]')).toHaveCount(NAV.hidden.includes("/hot") ? 0 : 1);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.setViewportSize({ width: 768, height: 1024 });
    await expect(page.getByRole("complementary", { name: "栏目快捷入口" }).getByRole("link", { name: "更多" })).toHaveAttribute("href", "/tools");
    await page.setViewportSize({ width: 1280, height: 900 });
    const sidebar = page.getByRole("complementary", { name: "站点侧栏" });
    await expect(sidebar.getByRole("link", { name: "收藏" })).toBeVisible();
    await expect(sidebar.locator('a[href="/topics"]')).toHaveCount(NAV.hidden.includes("/topics") ? 0 : 1);
    assert.equal(reads, 0);
    await page.route("**/api/site/feedback", route => route.fulfill({ json: { id: 1 } }));
    await main.locator('a[href="/feedback"]').click();
    await main.locator("textarea").fill("来自收藏页的合成反馈");
    const submitted = page.waitForRequest("**/api/site/feedback");
    await main.locator('form button[type="submit"]').click();
    assert.match((await submitted).postData()!, /name="pageUrl"\s+https?:\/\/[^/]+\/starred\s/);
  } finally {
    await browser.close();
  }
});

test('a direct visit to "我的" requires signing in and the tab follows the session', { skip: !ADMIN && "this site has no admin pages" }, async () => {
  const browser = await chromium.launch();
  const web = await startWebServer(api());
  servers.push(web);
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
    const page = await context.newPage();
    const nav = page.getByRole("navigation", { name: "底部导航" });
    await page.goto(`${web.origin}/more`, { waitUntil: "networkidle" });
    await page.waitForURL(/\/admin\/login\?return=%2Fmore$/, { waitUntil: "networkidle" });
    await signIn(page, PASSWORD, /\/more$/);
    // The page's own row: the hidden sidebar's entry of the same name does not count.
    await page.locator("main").getByRole("link", { name: "收藏" }).waitFor({ state: "visible" });
    assert.equal(new URL(page.url()).pathname, "/more");
    const response = await page.goto(web.origin + "/starred", { waitUntil: "networkidle" });
    assert.equal(response!.headers()["cache-control"], "private, no-store");
    assert.equal(response!.headers()["x-accel-expires"], "0");
    await nav.getByRole("link", { name: "我的" }).tap();
    await expect(page).toHaveURL(web.origin + "/more");
    await page.locator("main").getByRole("link", { name: "收藏" }).tap();
    await context.clearCookies();
    await nav.getByRole("link", { name: "我的" }).tap();
    await page.waitForURL(/\/admin\/login\?return=%2Fmore$/);
    await context.addCookies([{ name: "aihot_admin", value: "expired", url: web.origin }]);
    await page.goto(web.origin + "/starred", { waitUntil: "networkidle" });
    await expect(nav.getByRole("link", { name: "更多" })).toHaveAttribute("href", "/tools");
  } finally {
    await browser.close();
  }
});
