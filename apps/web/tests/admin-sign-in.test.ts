// Failure modes, fixed before changing the sign-in page, the admin's account menu or its sign-out form:
// - a wrong password signs nobody in, and the page says so without opening the admin;
// - on a phone, where the sidebar with the account is hidden, there is no way out, or the way out cannot be
//   reached and used from a keyboard;
// - signing out leaves the session in place, so the admin's pages stay open;
// - a tap on the "我的" tab, which answers the admin only, ends on the site's 404 instead of the sign-in page,
//   or signing in from it does not return to the page.
import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { chromium, webkit, type Browser } from "@playwright/test";
import { ADMIN } from "@aihot/site";
import { fakeApi, firefoxOrSkip, startWebServer, visit, type WebServer } from "./web-server.ts";

const PASSWORD = "fixture-password";
const COOKIE = "aihot_admin=fixture";
const HOME = "/admin/audit";
const OUT = "退出登录";

/** The admin's API as far as signing in and out goes: the session is the cookie, and nothing else is kept. */
const api = () => fakeApi(async (url, res, req) => {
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

test('a tap on "我的" takes a visitor to the sign-in page, and signing in returns to it', { skip: !ADMIN && "this site has no admin pages" }, async () => {
  const browser = await chromium.launch();
  const web = await startWebServer(api());
  servers.push(web);
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
    const page = await context.newPage();
    await page.goto(`${web.origin}/`, { waitUntil: "networkidle" });
    await page.getByRole("navigation", { name: "底部导航" }).getByRole("link", { name: "我的" }).tap();
    await page.waitForURL(/\/admin\/login\?return=%2Fmore$/, { waitUntil: "networkidle" });
    await signIn(page, PASSWORD, /\/more$/);
    // The page's own row: the hidden sidebar's entry of the same name does not count.
    await page.locator("main").getByRole("link", { name: "收藏" }).waitFor({ state: "visible" });
    assert.equal(new URL(page.url()).pathname, "/more");
  } finally {
    await browser.close();
  }
});
