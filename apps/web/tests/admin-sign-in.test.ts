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
        figureIssues: [],
        article: { id: "fixture", source_id: "rss-fixture", source_name: "示例信源", title: "示例报道", source_kind: "rss", url: "https://example.test/article", revision: 1, body_status: "ok", processing_state: "analyzed" },
        membership: [{ fact_id: 1, fact_title: "示例事实", story_id: 10, story_title: "当前事件", role: "primary" }],
        discoveries: [], revisions: [], analyses: [], ledger: [], decisions: [], deliveries: [], history: [],
      };
      case "/api/admin/stories/merge-options": return {
        from: { id: 10, publicId: "current", title: "当前事件", reports: 1, merged: false },
        matches: url.searchParams.get("q") === "21" ? [{ id: 21, publicId: "next", title: "另一场发布会", reports: 5, merged: false }] : [],
      };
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
  const target = dialog.getByLabel("并入哪个事件");
  await target.fill("21");
  await expect(dialog.getByRole("link", { name: /另一场发布会.*5 篇报道/ })).toBeVisible();
  await target.fill("9999");
  await expect(dialog.getByText(/找不到目标事件/)).toBeVisible();
  await expect(dialog.getByRole("link", { name: /另一场发布会.*5 篇报道/ })).toBeHidden();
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
    assert.doesNotMatch(response!.headers().vary ?? "", /cookie/i);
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

test("a feedback response clears only the submitted draft and keeps the original article on return", async t => {
  const web = await startWebServer(api());
  t.after(() => web.stop());
  const browser = await chromium.launch({ channel: "chromium" });
  t.after(() => browser.close());
  for (const width of [390, 1366]) {
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    const open = (article: string) => visit(page, `${web.origin}/feedback?from=/items/${article}`);
    const input = page.locator("textarea");
    const submit = page.getByRole("button", { name: "发送反馈" });
    await open("a");
    await input.fill("第一句");
    await open("b");
    await expect(input).toHaveValue("第一句");
    await expect(page.getByText("关联页面 · /items/a")).toBeVisible();
    const held = Promise.withResolvers<void>();
    await page.route("**/api/site/feedback", async route => {
      await held.promise;
      await route.fulfill({ json: { id: 12 } });
    });
    const sent = page.waitForRequest("**/api/site/feedback");
    await submit.click();
    const body = (await sent).postData()!;
    await input.fill("第一句，补充一句");
    held.resolve();
    assert.match(body, /第一句/);
    assert.match(body, /name="pageUrl"\s+\/items\/a\s/);
    assert.doesNotMatch(body, /补充一句/);
    await expect(page.getByText(/之后的修改尚未发送/)).toBeVisible();
    await open("b");
    await expect(input).toHaveValue("第一句，补充一句");
    await page.locator('input[type="file"]').setInputFiles({ name: "draft.png", mimeType: "image/png", buffer: await input.screenshot() });
    await expect(page.getByText(/截图仅保留在当前页面/)).toBeVisible();
    await page.getByRole("button", { name: "移除关联页面" }).click();
    await open("b");
    await expect(page.getByAltText("截图预览")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "移除关联页面" })).toHaveCount(0);
    await submit.click();
    await expect(page.getByText("收到了，谢谢你")).toBeVisible();
    await open("b");
    await expect(input).toHaveValue("");
    await page.evaluate(() => { Storage.prototype.setItem = () => { throw new Error("full"); }; });
    await input.fill("存储已满");
    await expect(page.getByText(/本机无法保存草稿/)).toBeVisible();
    await page.close();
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

// A slow or conflicting write must not lose the form, or make a sent request look reversible.
for (const phone of [false, true]) {
  test(`admin editing on ${phone ? "a phone" : "a computer"}`, { skip: !ADMIN && "this site has no admin pages" }, async (t) => {
    const at = "2026-12-15T10:00:00.000Z";
    const later = "2026-12-15T10:01:00.000Z";
    const issues = [{ field: "标题", kind: "车价", reason: "价格类型不一致", copy: "指导价19.98万元", original: "预售价19.98万元" }];
    const feedback = { id: 1, content: "首条反馈", created_at: at, updated_at: at, status: "new", kind: "suggestion", note: "" };
    const source = {
      name: "编辑中的信源", created_at: at, updated_at: at, enabled: true, tags: [], uses: [], interval_minutes: 10,
      health: "ok", tier: "T2", participation_mode: "editorial", config: { query: "from:original" },
      selection_class: null, owner_entity_id: null, signal_group_id: null, site_fulltext: false, syndicate_fulltext: false,
    };
    const original = { id: 1, publicId: "original", title: "原事件", reports: 5, merged: false };
    const target = { id: 2, publicId: "target", title: "目标事件", reports: 7, merged: false };
    const hardCap = {
      monthlyCNY: 100, usdCny: null, openingUnpriced: 1, openingCNY: 1, settledCNY: 10, reservedCNY: 2,
      blockers: [{ service: "x", model: "usd", reason: "rate" }, { service: "y", model: "model-y", reason: "unpriced" }],
    };
    const gap = { story: "s1", title: "车辆召回", participants: 3, focus: "召回", label: "待核实", version: 0,
      reports: [{ id: "test", title: "扩大范围", source: "测试信源" }] };
    const writes: Record<string, unknown>[] = [];
    const failed = Promise.withResolvers<void>();
    const preview = Promise.withResolvers<void>();
    const sent = Promise.withResolvers<void>();
    const web = await startWebServer(fakeApi(async (url, res, req) => {
      const path = url.pathname.replace(/^\/api\/admin\//, "");
      if (req.method !== "GET" && url.pathname.startsWith("/api/admin/")) {
        let body = "";
        for await (const chunk of req) body += chunk;
        const input = body ? JSON.parse(body) : {};
        writes.push({ path, ...input });
        if (path === "daily-gaps") {
          gap.label = input.label;
          gap.version++;
          return { label: gap.label };
        }
        if (path === "feedback/1") {
          if (input.version !== feedback.updated_at) { res.statusCode = 409; return { detail: "反馈已更新" }; }
          Object.assign(feedback, input);
        }
        if (path === "feedback/1/erase") { await failed.promise; res.statusCode = 500; return { detail: "删除失败" }; }
        if (path === "content/test/rerun") await sent.promise;
        if (path === "sources/x_search") {
          if (input.patch.config && input.previous.config.query !== source.config.query) {
            res.statusCode = 409;
            return { detail: "配置已更新" };
          }
          Object.assign(source, input.patch, { updated_at: later });
          return { ...source, id: "x_search" };
        }
        if (path === "sources/preview") {
          if (input.config.query === "from:next") await preview.promise;
          return { count: 1, ms: 3, items: [{ title: "当前预览条目", url: "https://example.org/news" }] };
        }
        if (path === "costs/prices") hardCap.blockers = hardCap.blockers.filter(b => b.reason !== "unpriced");
        if (path === "costs/hard-cap") Object.assign(hardCap, { openingUnpriced: 0, openingCNY: 4, settledCNY: 13 });
        return {};
      }
      if (path === "me") return { name: "测试管理员", csrf: "fixture", dev: false };
      if (path === "nav-counts") return {};
      if (path === "feedback/1") return feedback;
      if (path === "feedback") {
        const status = url.searchParams.get("status");
        const rows = !status || status === feedback.status ? [feedback] : [];
        return { rows, counts: { [feedback.status]: 1 }, kinds: { [feedback.kind]: 1 }, ideas: [], bans: [], page: 1 };
      }
      if (path.startsWith("sources/")) {
        const kind = path.slice(8);
        return {
          source: { ...source, id: kind, kind }, history: [], useLabels: {}, runs: [], stats: { total: 1, last7d: 1, selected: 0 },
          items: [{ id: "test", title: "上报样例", discovered_at: at, processing_state: "ok" }],
        };
      }
      if (path === "daily-gaps") return { editions: ["2026-12-15", "2026-12-14"],
        date: url.searchParams.get("date") ?? "2026-12-15", items: url.searchParams.has("date") ? [] : [gap] };
      if (path === "figure-review") return { checked: 2, items: [
        { id: "test", title: "一条报道", source: "测试信源", issues },
        { id: "image", title: "销量图表", source: "测试信源", issues: [
          { field: "摘要", kind: "数量", reason: "文字材料不足", copy: "交付2万辆", original: null },
        ] },
      ] };
      if (path === "content/test") return {
        figureIssues: issues,
        article: { id: "test", title: "一条报道", source_id: "a", source_name: "测试信源", url: "https://example.org/a", discovered_at: at, timeline_at: at },
        membership: [{ fact_id: 1, story_id: 1, story_public_id: "original", story_title: "原事件" }],
        discoveries: [], revisions: [], analyses: [], decisions: [], history: [], deliveries: [], ledger: [],
      };
      if (path === "stories/merge-options") {
        const q = url.searchParams.get("q");
        return { from: original, matches: q === "#1" ? [original] : q === "#3" ? [{ ...target, merged: true }] : q === "#4" ? [] : [target] };
      }
      if (path === "costs") return {
        days: 1, localServices: [], prices: [], rows: [], platform: [], runway: [], daily: [], topSubjects: [], monthly: [],
        budget: { forecast: {}, monthlyCNY: null, monthlyUSD: null }, hardCap, outputs: { selectedArticles: 0, reports: 0, pipelineCost: {} },
      };
    }));
    const browser = await chromium.launch({ channel: "chromium" });
    const page = await browser.newPage(phone ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: 1366, height: 900 } });
    page.setDefaultTimeout(5000);
    const open = (path: string) => visit(page, web.origin + "/admin/" + path);
    const dialog = page.getByRole("dialog");
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const reason = page.getByPlaceholder("为什么做这个改动");
    const config = page.locator("textarea").first();
    try {
      await t.test("04 saves feedback together and compares competing notes", async () => {
        await open("feedback");
        const note = page.getByPlaceholder("处理备注（仅内部可见）");
        await note.fill("要保存的备注");
        await page.getByLabel("处理状态").selectOption("triaged");
        await page.getByLabel("类型", { exact: true }).selectOption("bug");
        await expect(note).toHaveValue("要保存的备注");
        assert.equal(writes.length, 0);
        Object.assign(feedback, { note: "另一人的备注", updated_at: later });
        await button("保存").click();
        await expect(page.getByText("另一人的备注")).toBeVisible();
        await expect(button("保存")).toBeDisabled();
        await button("保留我的").click();
        await button("保存").click();
        await expect(page.getByText("反馈处理已保存")).toBeVisible();
        assert.deepEqual(writes.at(-1), { path: "feedback/1", version: later, status: "triaged", kind: "bug", note: "要保存的备注" });
      });

      await t.test("04 a competing status change cannot filter out an unsaved note", async () => {
        Object.assign(feedback, { status: "new", kind: "bug", note: "", updated_at: at });
        await open("feedback?status=new");
        const note = page.getByPlaceholder("处理备注（仅内部可见）");
        await note.fill("筛选中的草稿");
        Object.assign(feedback, { status: "triaged", note: "已记录处理进度", updated_at: later });
        await button("保存").click();
        await expect(page.getByText("已记录处理进度")).toBeVisible();
        await expect(note).toHaveValue("筛选中的草稿");
        await expect(page.getByLabel("处理状态")).toHaveValue("triaged");
        await button("保留我的").click();
        await button("保存").click();
        await expect(note).toHaveCount(0);
        assert.deepEqual(writes.at(-1), { path: "feedback/1", version: later, kind: "bug", note: "筛选中的草稿" });
      });

      await t.test("16 failed submission keeps its reason after collapsing", async () => {
        await open("feedback");
        await button("删除资料").click();
        await reason.fill("应保留这段原因");
        await button("删除").click();
        await expect(button("取消")).toHaveCount(0);
        await button("收起").click();
        failed.resolve();
        await button("返回编辑").click();
        await expect(reason).toHaveValue("应保留这段原因");
        await button("取消").click();
        assert.equal(writes.filter(w => w.path === "feedback/1/erase").length, 1);
      });

      await t.test("04 and 14 preserve each collector draft and show only supported actions", async () => {
        await open("sources/new");
        const type = page.locator("label").filter({ hasText: "类型" }).locator("select");
        const rss = '{"feedUrl":"https://example.org/feed"}';
        await config.fill(rss);
        for (const kind of ["web_list", "json_list", "x_search", "mp_account", "external", "rss"]) {
          await type.selectOption(kind);
          await expect(button("预览抓取")).toHaveCount(["external", "mp_account"].includes(kind) ? 0 : 1);
        }
        await expect(config).toHaveValue(rss);
        await open("sources/external");
        await expect(button("立即采集")).toHaveCount(0);
        await expect(button("预览当前配置")).toHaveCount(0);
        await expect(page.getByText("上报状态")).toBeVisible();
        await expect(page.getByText("上报样例").first()).toBeVisible();
        await open("sources/mp_account");
        await expect(button("检查公众号更新")).toBeVisible();
        await expect(button("预览当前配置")).toHaveCount(0);
        await open("sources/x_search");
        await expect(page.getByText(/可能产生费用/)).toBeVisible();
        const draft = '{"query":"from:changed"}';
        await config.fill(draft);
        await button("预览当前配置").click();
        await expect(page.getByText("当前预览条目")).toBeVisible();
        assert.deepEqual(writes.at(-1)?.config, { query: "from:changed" });
        await config.fill('{"query":"from:next"}');
        await expect(page.getByText("当前预览条目")).toHaveCount(0);
        await button("预览当前配置").click();
        await config.fill(draft);
        preview.resolve();
        await expect(button("预览当前配置")).toBeEnabled();
        await expect(page.getByText("当前预览条目")).toHaveCount(0);
        await button("暂停").click();
        await reason.fill("临时暂停");
        await dialog.getByRole("button", { name: "暂停" }).click();
        await expect(button("恢复")).toBeVisible();
        await expect(config).toHaveValue(draft);
        assert.deepEqual(writes.at(-1)?.previous, { enabled: true });
        source.config = { query: "from:another" };
        await button("保存").click();
        await page.getByRole("dialog", { name: "保存信源设置" }).getByPlaceholder("为什么做这个改动").fill("修改查询");
        await dialog.getByRole("button", { name: "确认" }).click();
        await expect(page.getByRole("alert")).toContainText("from:another");
        await expect(config).toHaveValue(draft);
        await button("采用新值").click();
        await expect(config).toHaveValue(/from:another/);
      });

      await t.test("an editor can compare numbers and reach the correction page without submitting changes", async () => {
        const before = writes.length;
        await open("content");
        await expect(page.getByText("价格类型不一致", { exact: false })).toBeVisible();
        await expect(page.getByText("指导价19.98万元", { exact: true })).toBeVisible();
        await expect(page.getByText("预售价19.98万元", { exact: true })).toBeVisible();
        const missing = page.getByText("文字材料不足 · 1 篇需查看原文或配图");
        await expect(page.getByText("交付2万辆")).toBeHidden();
        await missing.click();
        await expect(page.getByText("交付2万辆")).toBeVisible();
        await missing.click();
        await page.getByRole("listitem").filter({ hasText: "指导价19.98万元" }).filter({
          has: page.getByRole("link", { name: "一条报道 测试信源" }),
        }).getByRole("link", { name: "打开详情核对" }).click();
        await expect(button("人工修正")).toBeVisible();
        await expect(page.getByText("预售价19.98万元", { exact: true })).toBeVisible();
        assert.equal(writes.length, before);
      });

      await t.test("daily review records only a decision and loads another issue on request", async () => {
        await open("content");
        await page.getByRole("link", { name: "日报补漏" }).click();
        await expect(page.getByRole("link", { name: /扩大范围/ })).toHaveAttribute("href", "/admin/content/test");
        const mark = page.getByRole("button", { name: "记录结论" });
        await expect(mark).toBeDisabled();
        await page.getByLabel("复盘结论 · 车辆召回").selectOption("重复报道");
        await mark.click();
        await expect(page.getByText("0 件待核实 · 共 1 件")).toBeVisible();
        assert.deepEqual(writes.at(-1), { path: "daily-gaps", date: "2026-12-15", story: "s1", version: 0, label: "重复报道" });
        await page.getByLabel("日报日期").selectOption("2026-12-14");
        await page.getByRole("button", { name: "查看该期" }).click();
        await expect(page.getByText("这期没有符合条件的事件。")).toBeVisible();
      });

      await t.test("15 validates a merge by number, link and title before confirming", async () => {
        await open("content/test");
        await button("把这个事件并入…").click();
        const search = page.getByPlaceholder("粘贴事件链接、#编号或搜索标题");
        await reason.fill("同一事件");
        for (const [query, message] of [["#1", "不能并入"], ["#3", "已经合并"], ["#4", "找不到目标"]] as const) {
          await search.fill(query);
          await expect(dialog.getByRole("alert")).toContainText(message);
          await expect(button("确认合并")).toBeDisabled();
        }
        for (const query of ["#2", "https://example.org/story/target"]) {
          await search.fill(query);
          await expect(dialog.getByRole("link", { name: /原事件.*5 篇报道/ })).toBeVisible();
          await expect(dialog.getByRole("link", { name: /目标事件.*7 篇报道/ })).toBeVisible();
        }
        await search.fill("目标");
        await dialog.getByRole("button", { name: /目标事件/ }).click();
        await expect(dialog.getByText(/原链接将跳转/)).toBeVisible();
        await button("确认合并").click();
        await expect(dialog).toHaveCount(0);
        assert.deepEqual(writes.at(-1), { path: "stories/merge", from: 1, into: 2, reason: "同一事件" });
      });

      await t.test("16 one paid submission survives Escape and leaves a receipt", async () => {
        await open("content/test");
        await button("重新评估").click();
        const submit = dialog.getByRole("button", { name: "重新评估" });
        await submit.dblclick();
        await expect(button("收起")).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(button("查看")).toBeVisible();
        sent.resolve();
        await expect(button("知道了")).toBeVisible();
        assert.equal(writes.filter(w => w.path === "content/test/rerun").length, 1);
        await button("知道了").click();
      });

      await t.test("17 guides to rate or price and recalculates without changing the cap", async () => {
        await open("costs");
        await button("填写汇率").click();
        await expect(page.getByPlaceholder("每美元折合人民币")).toBeFocused();
        await button("补单价").click();
        await expect(dialog.getByLabel("服务", { exact: true })).toHaveValue("y");
        await expect(dialog.getByLabel("模型", { exact: true })).toHaveValue("model-y");
        await dialog.getByLabel(/输入/).fill("1");
        await dialog.getByLabel(/输出/).fill("2");
        await button("保存单价").click();
        await expect(button("补单价")).toHaveCount(0);
        await button("按当前上限重算").click();
        await expect(page.getByText(/本次重算未计入 1 次 → 0 次.*剩余额度 ¥88.00 → ¥85.00/)).toBeVisible();
        assert.deepEqual(writes.at(-1), { path: "costs/hard-cap", monthlyCNY: 100, usdCny: null, recalculate: true });
      });
    } finally {
      failed.resolve();
      preview.resolve();
      sent.resolve();
      await browser.close();
      await web.stop();
    }
  });
}
