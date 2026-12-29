import assert from "node:assert/strict";
import { IncomingMessage, Server, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { test } from "node:test";
import { chromium, expect, webkit } from "@playwright/test";
import { ABOUT } from "@aihot/site";
import { fakeApi, FIXTURE_AT, itemDetail, startWebServer, visit } from "./web-server.ts";

const INTERNAL = "test-only-reader-internal-token-123456";
const ACTIVE = "theme=dark; reader_session=active-fixture";
const PENDING = "reader_session=pending-fixture";
const STALE = "reader_session=expired-fixture";
const PREVIEW = { title: "分享标题", summary: "分享摘要", source: "分享信源", published_at: FIXTURE_AT };
const PRIVATE = "正文机密标记";
const PRIVATE_HEADERS = "private, no-store";

function fixture(wall: boolean) {
  const calls: Array<{ path: string; cookie: string | null; token: string | null }> = [];
  function answer(url: URL, headers: Headers): Response {
    const path = url.pathname;
    const cookie = headers.get("cookie");
    const token = headers.get("x-reader-internal");
    calls.push({ path, cookie, token });
    if (path === "/api/admin/me") return cookie === "aihot_admin=fixture" ? Response.json({ name: "测试管理员" }) : Response.json({}, { status: 401 });
    if (path === "/api/reader/session") return Response.json({
      loggedIn: cookie === ACTIVE || cookie === PENDING,
      status: cookie === ACTIVE ? "active" : cookie === PENDING ? "pending" : null,
      terms_version: "fixture-terms", privacy_version: "fixture-privacy",
    });
    if (path === "/api/reader/landing-samples") {
      return token === INTERNAL ? Response.json({ samples: [
        { ...PREVIEW, title: "样例一", source: "不显示的样例信源", body: PRIVATE },
        { ...PREVIEW, title: "样例二" },
        { ...PREVIEW, title: "不显示的第三条样例" },
      ] }) : Response.json({}, { status: 404 });
    }
    if (path === "/api/reader/preview/story/merged") return Response.json({ mergedInto: "b" }, { status: 308 });
    if (path === "/api/reader/preview/a" || path === "/api/reader/preview/story/b") {
      return Response.json({ ...PREVIEW, body: PRIVATE, score: "评分机密标记" });
    }
    if (path === "/api/reader/me") return Response.json({
      id: "reader", status: cookie === PENDING ? "pending" : "active", name: "读者", company: "公司",
      job_title: "职位", wechat: "联系人", email: "reader@example.org", tracking_consent: false,
    });
    if (path === "/api/reader/me/invites") return Response.json({ quota: 0, invites: [] });
    if (path === "/api/site/meta") return Response.json({ changelogVersion: "reader-fixture" });
    if (path === "/api/site/timeline") {
      if (wall && token !== INTERNAL) return Response.json({}, { status: 401 });
      return Response.json({ filters: { channel: "all", category: null, tag: null }, cards: [], nextCursor: null, dayCounts: [], hot: null }, {
        headers: { "Cache-Control": "public, s-maxage=30", "X-Accel-Expires": `@${Math.floor(Date.now() / 1000) + 25}` },
      });
    }
    if (path === "/api/site/items/a") return Response.json(itemDetail({
      id: "a", title: "完整条目", body: { zh: `<p>${PRIVATE}</p>`, original: null, zhKind: "translation", complete: true },
    }));
    if (path === "/api/site/stories/b") return Response.json({
      publicId: "b", title: "完整事件", status: "settled", reportCount: 0, selectedReportCount: 0, sourceCount: 0,
      firstReportAt: FIXTURE_AT, latestAt: FIXTURE_AT, digest: null, digestUpdatedAt: null, summary: null, excerpt: null, latest: null, latestReport: null,
      whyHot: { participants48h: 0, newParticipants6h: 0, recentReports24h: 0, observationComplete: true, rank: null },
      timeline: [], timelinePage: { order: "asc", filter: "selected", page: 1, pageCount: 1, total: 0 },
      developments: [], officialReports: [], heat: [], related: [], topics: [], mentions: [],
    });
    if (path === "/api/site/echo") return Response.json({ cookie, token });
    if (path === "/robots.txt") return new Response("User-agent: *\nDisallow: /\n");
    if (path === "/sitemap.xml") return new Response(null, { status: 401 });
    return Response.json({}, { status: 404 });
  }
  const api = fakeApi(async (url, res, req) => {
    const response = answer(url, new Headers(req.headers as Record<string, string>));
    res.statusCode = response.status;
    response.headers.forEach((value, name) => res.setHeader(name, value));
    res.end(await response.text());
  });
  return { answer, api, calls };
}

function privatePage(response: Response) {
  assert.equal(response.headers.get("Cache-Control"), PRIVATE_HEADERS);
  assert.equal(response.headers.get("X-Accel-Expires"), "0");
}

async function checkPreview(response: Response, path: string) {
  assert.equal(response.status, 200);
  privatePage(response);
  assert.equal(response.headers.get("X-Robots-Tag"), "noindex, nofollow");
  const html = await response.text();
  for (const value of [PREVIEW.title, PREVIEW.summary, PREVIEW.source, "凭邀请码入座", "申请入座", "登录后继续阅读", `/login?return=${encodeURIComponent(path)}`]) {
    assert.ok(html.includes(value), value);
  }
  assert.doesNotMatch(html, new RegExp(`${PRIVATE}|评分机密标记|完整条目|主导航`));
  assert.ok(!html.includes(INTERNAL));
}

type ReadPage = (path: string, cookie?: string) => Promise<Response>;
async function checkOpenWall(read: ReadPage, calls: ReturnType<typeof fixture>["calls"]) {
  const content = await read("/all?category=new-car");
  assert.equal(content.status, 302);
  assert.equal(content.headers.get("Location"), "/login?return=%2Fall%3Fcategory%3Dnew-car");
  privatePage(content);
  const alias = await read("/all/");
  assert.equal(alias.status, 302);
  assert.equal(alias.headers.get("Location"), "/login?return=%2Fall%2F");
  const tools = await read("/tools");
  assert.equal(tools.headers.get("Location"), "/login?return=%2Ftools");
  privatePage(tools);
  const data = await read("/_.data?_routes=root");
  assert.match(await data.text(), /\/login\?return=%2F/);
  privatePage(data);
  assert.equal(calls.filter(call => call.path.startsWith("/api/site/")).length, 0);

  for (const path of ["/join", "/apply", "/register?code=AB-CDEF-GHJK", "/login", "/terms", "/privacy"]) {
    const result = await read(path);
    assert.equal(result.status, 200, path);
    privatePage(result);
    const html = await result.text();
    if (path === "/join") {
      assert.ok(html.includes(ABOUT.steps.publish));
      assert.doesNotMatch(html, /早晚两报|晚报/);
      assert.match(html, /样例一.*样例二/);
      assert.doesNotMatch(html, /不显示的样例信源|不显示的第三条样例|正文机密标记/);
    }
    if (path.startsWith("/register")) assert.match(html, /AB-CDEF-GHJK/);
    // The application points to the formal pages, each with its version, before anything is sent: above the first button.
    if (path.startsWith("/apply")) {
      const notice = html.indexOf('href="/privacy"');
      assert.ok(notice !== -1 && html.indexOf('href="/terms"') > notice, "both formal pages are linked");
      assert.match(html.slice(notice, html.indexOf("发送验证码")), /fixture-privacy[\s\S]*fixture-terms/);
      assert.ok(html.indexOf("发送验证码") > notice, "the notice comes before the first submit");
    }
    if (path.startsWith("/join") || path.startsWith("/apply") || path.startsWith("/register") || path === "/login") {
      assert.equal(result.headers.get("X-Robots-Tag"), "noindex, nofollow");
    }
    assert.ok(!html.includes(INTERNAL));
  }
  await checkPreview(await read("/items/a?from=share"), "/items/a?from=share");
  await checkPreview(await read("/story/b?order=asc&filter=selected"), "/story/b?order=asc&filter=selected");
  const merged = await read("/story/merged?utm_source=pages&token=private");
  assert.equal(merged.status, 308);
  assert.equal(merged.headers.get("Location"), "/story/b?utm_source=pages");
  privatePage(merged);
  assert.equal(calls.filter(call => call.path === "/api/site/items/a").length, 0);

  const beforeActive = calls.filter(call => call.path === "/api/reader/session").length;
  const signedIn = await read("/items/a", ACTIVE);
  assert.equal(signedIn.status, 200);
  privatePage(signedIn);
  const signedInHtml = await signedIn.text();
  assert.match(signedInHtml, /正文机密标记/);
  assert.ok(!signedInHtml.includes(INTERNAL));
  const hubHtml = await (await read("/more", ACTIVE)).text();
  assert.match(hubHtml, /href="\/account"[^>]*>.*?账户/);
  assert.match(hubHtml, /href="\/more"[^>]*>.*?我的/);
  const activeSessionCalls = calls.filter(call => call.path === "/api/reader/session").slice(beforeActive);
  assert.deepEqual(activeSessionCalls, Array.from({ length: 2 }, () => ({ path: "/api/reader/session", cookie: ACTIVE, token: INTERNAL })),
    "the account hub independently checks the active session");
  for (const cookie of [undefined, ACTIVE, PENDING, STALE]) {
    const guide = await read("/agent?tab=mcp", cookie);
    assert.equal(guide.status, 302);
    assert.equal(guide.headers.get("location"), "/api/auth/login?return=%2Fagent%3Ftab%3Dmcp");
  }
  for (const path of ["/agent", "/more"]) {
    const admin = await read(path, "aihot_admin=fixture");
    assert.equal(admin.status, 200, path);
    privatePage(admin);
    if (path === "/agent") {
      const html = await admin.text();
      assert.match(html, /需要有效的登录会话/);
      assert.doesNotMatch(html, /匿名只读|匿名 GET/);
    }
  }
  const about = await (await read("/about", ACTIVE)).text();
  assert.match(about, /RSS、API、MCP 也需要登录/);
  assert.doesNotMatch(about, /在支持 Streamable HTTP 的客户端添加以下地址，无需密钥/);
  assert.equal((await read("/more", PENDING)).headers.get("location"), "/account/pending");
  assert.match((await read("/more", STALE)).headers.get("location")!, /^\/login\?return=%2Fmore&expired=1$/);
  assert.equal(calls.find(call => call.path === "/api/site/items/a")?.token, INTERNAL);

  const pending = await read("/items/a", PENDING);
  assert.equal(pending.status, 302);
  assert.equal(pending.headers.get("Location"), "/account/pending");
  assert.match(await (await read("/account/pending", PENDING)).text(), /名片已收下，等待确认/);
  const account = await read("/account", PENDING);
  assert.equal(account.status, 200);
  privatePage(account);
  const html = await account.text();
  assert.doesNotMatch(html, /子邀请码|主导航|即将开放|早晚两报|早晚报/);

  const previousStale = calls.filter(call => call.path === "/api/reader/session" && call.cookie === STALE).length;
  assert.equal(previousStale, 1, "the previous hub visit checked the expired cookie");
  for (let i = 0; i < 2; i++) {
    const expired = await read("/all", STALE);
    assert.equal(expired.headers.get("Location"), "/login?return=%2Fall&expired=1");
  }
  assert.equal(calls.filter(call => call.path === "/api/reader/session" && call.cookie === STALE).length, previousStale + 2);
  assert.match(await (await read("/login?return=%2Fall&expired=1", STALE)).text(), /你有一阵没来了，为了账号安全，请重新登录。/);
}

// Run the production request handler using synthetic Node HTTP requests and a fake upstream.
// These mocks are confined to this node:test process and restored after the case.
test("reader wall SSR with an in-process API fixture", async t => {
  const { answer, calls } = fixture(true);
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => answer(new URL(url), new Headers(init?.headers)));
  let server: Server | undefined;
  t.mock.method(Server.prototype, "listen", function (this: Server) { server = this; return this; });
  const original = { wall: process.env.READER_WALL_ENABLED, token: process.env.READER_INTERNAL_TOKEN };
  process.env.READER_WALL_ENABLED = "true";
  process.env.READER_INTERNAL_TOKEN = INTERNAL;
  t.after(() => {
    if (original.wall === undefined) delete process.env.READER_WALL_ENABLED;
    else process.env.READER_WALL_ENABLED = original.wall;
    if (original.token === undefined) delete process.env.READER_INTERNAL_TOKEN;
    else process.env.READER_INTERNAL_TOKEN = original.token;
  });
  const events = ["unhandledRejection", "SIGINT", "SIGTERM"] as const;
  const listeners = events.map(event => process.listeners(event));
  t.after(() => events.forEach((event, i) => {
    for (const listener of process.listeners(event)) if (!listeners[i]!.includes(listener)) process.off(event, listener);
  }));
  await import("../server.ts");
  assert.ok(server);
  await checkOpenWall((path, cookie) => new Promise<Response>(resolve => {
    const req = new IncomingMessage(new Socket());
    req.url = path;
    req.method = "GET";
    req.httpVersionMajor = 1;
    req.httpVersionMinor = 1;
    req.headers = { host: "web.fixture", cookie };
    const res = new ServerResponse(req);
    const chunks: Uint8Array[] = [];
    res.write = (chunk: Uint8Array) => { chunks.push(chunk); return true; };
    res.end = ((body?: string) => {
      const headers = new Headers(res.getHeaders() as Record<string, string>);
      resolve(new Response(body ?? Buffer.concat(chunks).toString("utf8"), { status: res.statusCode, headers }));
      res.emit("finish");
      return res;
    }) as typeof res.end;
    server!.emit("request", req, res);
  }), calls);
});

// Uses the normal web harness, with a fresh child process and a private ephemeral API listener for each mode.
test("reader wall production HTTP and closed-wall cache behavior", async t => {
  const opened = fixture(true);
  const web = await startWebServer(opened.api, { READER_WALL_ENABLED: "true", READER_INTERNAL_TOKEN: INTERNAL });
  t.after(() => web.stop());
  await checkOpenWall((path, cookie) => fetch(web.origin + path, { headers: cookie ? { cookie } : {}, redirect: "manual" }), opened.calls);
  const forwarded = await fetch(web.origin + "/api/site/echo", { headers: { cookie: ACTIVE, "x-reader-internal": "browser-header" } });
  assert.deepEqual(await forwarded.json(), { cookie: ACTIVE, token: null });
  assert.match(await (await fetch(web.origin + "/robots.txt")).text(), /Disallow: \//);
  assert.equal((await fetch(web.origin + "/sitemap.xml")).status, 401);

  const closed = fixture(false);
  const publicWeb = await startWebServer(closed.api, { READER_WALL_ENABLED: "false", READER_INTERNAL_TOKEN: INTERNAL });
  t.after(() => publicWeb.stop());
  const homepage = await fetch(publicWeb.origin + "/", { headers: { cookie: ACTIVE } });
  assert.equal(homepage.status, 200);
  assert.match(homepage.headers.get("Cache-Control") ?? "", /^public, max-age=\d+, s-maxage=\d+, must-revalidate$/);
  assert.match(homepage.headers.get("X-Accel-Expires") ?? "", /^@\d+$/);
  assert.doesNotMatch(await homepage.text(), /href="\/account"/);
  const article = await fetch(publicWeb.origin + "/items/a");
  assert.match(await article.text(), /正文机密标记/);
  assert.ok(closed.calls.every(call => call.token === null && call.path !== "/api/reader/session"));
  const join = await (await fetch(publicWeb.origin + "/join")).text();
  assert.ok(join.includes(ABOUT.steps.publish));
  assert.doesNotMatch(join, /凭邀请码入座|早晚两报/);
  assert.match(await (await fetch(publicWeb.origin + "/about")).text(), /也可以用 RSS、API、MCP 订阅/);
  assert.match(await (await fetch(publicWeb.origin + "/agent", { headers: { cookie: "aihot_admin=fixture" } })).text(), /匿名只读/);
});

test("shared pages return to their query after login, and a recheck preserves only the same mailbox's profile", async t => {
  const web = await startWebServer(fixture(true).api, { READER_WALL_ENABLED: "true", READER_INTERNAL_TOKEN: INTERNAL });
  t.after(() => web.stop());
  const browser = await chromium.launch({ channel: "chromium" });
  t.after(() => browser.close());
  for (const width of [390, 1366]) {
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    const open = (path: string) => visit(page, web.origin + path);
    const field = (name: string) => page.locator(`[name="${name}"]`);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    async function verify(action = "验证邮箱", email = "reader@example.org") {
      await field("email").fill(email);
      await button("发送验证码").click();
      await field("code").fill("123456");
      await button(action).click();
    }
    await page.route("**/api/reader/otp/send", route => route.fulfill({ status: 204 }));
    await page.route("**/api/reader/otp/verify", route => route.fulfill({ json: { ticket: "t".repeat(43) } }));
    await page.route("**/api/reader/invite/check?*", route => route.fulfill({ json: { valid: true, bound_email: false } }));
    let pending = false;
    await page.route("**/api/reader/login", async route => {
      const cookies = (pending ? PENDING : ACTIVE).split("; ").map(part => {
        const [name, value] = part.split("=");
        return { url: web.origin, name: name!, value: value! };
      });
      await page.context().addCookies(cookies);
      await route.fulfill({ json: { status: pending ? "pending" : "active" } });
    });
    for (const path of ["/items/a?from=share", "/story/b?order=asc&filter=selected", "/items/a?from=review"]) {
      pending = path.endsWith("review");
      await open(path);
      await page.getByRole("link", { name: "登录后继续阅读" }).click();
      await verify("登录");
      await page.waitForURL(web.origin + (pending ? "/account/pending" : path));
      await expect(page.locator("h1")).toContainText(pending ? "名片已收下，等待确认" : path.startsWith("/story") ? "完整事件" : "完整条目");
      await page.context().clearCookies();
    }

    for (const apply of [true, false]) {
      await open(apply ? "/apply" : "/register?code=AB-CDEF-GHJK");
      if (!apply) await button("继续").click();
      await verify();
      for (const name of ["name", "company", "job_title", "wechat", "referrer", ...(apply ? ["reason"] : [])]) {
        await field(name).fill("读者" + name);
      }
      if (!apply) for (const name of ["terms", "privacy", "tracking"]) await field(name).check();
      const endpoint = apply ? "**/api/reader/applications" : "**/api/reader/register";
      const submit = button(apply ? "提交名片" : "入座");
      await page.route(endpoint, route => route.fulfill({ status: 400, json: { code: "invalid_ticket" } }), { times: 1 });
      await submit.click();
      await expect(page.getByText(/邮箱验证已过期/)).toBeVisible();
      await verify("验证邮箱", "READER@example.org");
      await expect(submit).toBeVisible();
      await expect(field("name")).toHaveValue("读者name");
      if (apply) await expect(field("reason")).toHaveValue("读者reason");
      else {
        await expect(field("tracking")).toBeChecked();
        await page.route(endpoint, route => route.fulfill({ status: 409, json: { code: "consent_version_changed" } }));
        await page.route("**/api/reader/session", route => route.fulfill({ json: { terms_version: "terms-2", privacy_version: "privacy-2" } }));
        await submit.click();
        await expect(page.locator("fieldset")).toContainText("terms-2");
        await expect(field("terms")).not.toBeChecked();
        await expect(field("privacy")).not.toBeChecked();
        await expect(field("name")).toHaveValue("读者name");
      }
      await button("重新验证邮箱").click();
      await verify("验证邮箱", "other@example.org");
      await expect(submit).toBeVisible();
      await expect(field("name")).toHaveValue("");
      if (apply) await expect(field("reason")).toHaveValue("");
    }
    await page.close();
  }
});

test("invitation confirmation can be canceled and retries isolate failed delivery from failed issuance", async t => {
  const endpoint = "/api/admin/reader-applications";
  const rows = ["甲", "乙", "丙"].map((name, index) => ({
    id: `60000000-0000-4000-8000-00000000000${index}`, name, email: `reader${index}@example.org`,
    company: "公司", job_title: "职位", wechat: "微信", reason: "申请", created_at: FIXTURE_AT, status: "pending",
  }));
  const [first, second, third] = rows.map(row => row.id);
  const approved = { ...rows[0], status: "approved", approved_invite_id: "70000000-0000-4000-8000-000000000001" };
  const invitation = (application_id: string, email_sent: boolean) => ({
    application_id, code: application_id.slice(-4), expires_at: FIXTURE_AT, invitation_url: "https://example.org/register",
    invitation_text: "邀请", email_sent, email_retryable: !email_sent,
  });
  let mailEnabled = true;
  const writes: { path: string; body: unknown }[] = [];
  const api = fakeApi(async (url, _res, req) => {
    const path = url.pathname;
    if (req.method === "POST" && path.startsWith(endpoint)) {
      let body = "";
      for await (const chunk of req) body += chunk;
      writes.push({ path, body: JSON.parse(body) });
      if (path.endsWith("/batch-approve")) return { results: [
        invitation(first!, true), invitation(second!, false), { application_id: third, error: "reader_unavailable" },
      ] };
      if (path.endsWith("/retry-mail")) return invitation(second!, true);
      if (path.endsWith("/reissue")) return invitation(first!, false);
    }
    if (path === "/api/admin/page-access") return { name: "站长" };
    if (path === "/api/admin/me") return { csrf: "fixture-csrf" };
    if (path === "/api/admin/reader-lookups") return { readers: [], reissuable_application_ids: [first] };
    if (path === endpoint) return { applications: mailEnabled ? rows : [approved], mail_enabled: mailEnabled };
    if (path === endpoint + "/" + first) return { application: approved, coworkers: [] };
  });
  const web = await startWebServer(api);
  t.after(() => web.stop());
  const browser = await chromium.launch({ channel: "chromium" });
  t.after(() => browser.close());
  for (const width of [390, 1366]) {
    writes.length = 0;
    mailEnabled = true;
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    const dialog = page.getByRole("dialog");
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const cancel = async () => {
      await dialog.getByRole("button", { name: "取消" }).click();
      await expect(dialog).not.toBeVisible();
    };
    await visit(page, web.origin + "/admin/reader-applications");
    for (const row of rows) await page.getByRole("checkbox", { name: `选择 ${row.name}` }).check();
    await button("批量通过（3）").click();
    await expect(dialog).toContainText("发送邀请邮件");
    for (const row of rows) await expect(dialog).toContainText(row.email);
    await cancel();
    assert.equal(writes.length, 0);
    await button("批量通过（3）").click();
    await button("确认签发并发信").click();
    await expect(page.getByText("邀请邮件已送出")).toHaveCount(1);
    await expect(page.getByText(/邮件投递失败/)).toHaveCount(1);
    await button("重试发信").click();
    await expect(page.getByText("邀请邮件已送出")).toHaveCount(2);
    await expect(button("重试发信")).toHaveCount(0);
    await button("批量通过（1）").click();
    await expect(dialog).toContainText(rows[2]!.email);
    await expect(dialog).not.toContainText(rows[0]!.email);
    await cancel();
    assert.deepEqual(writes, [
      { path: endpoint + "/batch-approve", body: { ids: [first, second, third] } },
      { path: endpoint + "/" + second + "/retry-mail", body: { code: second!.slice(-4) } },
    ]);
    mailEnabled = false;
    await visit(page, web.origin + "/admin/reader-applications?status=approved&detail=" + first);
    await button("重新签发邀请码").click();
    await expect(dialog).toContainText(approved.approved_invite_id);
    await expect(dialog).toContainText("邮件服务未开启");
    await cancel();
    assert.equal(writes.length, 2);
    await button("重新签发邀请码").click();
    await button("确认签发").click();
    await expect(page.getByText(/未开启邮件/)).toBeVisible();
    assert.deepEqual(writes[2], { path: endpoint + "/" + first + "/reissue", body: { approved_invite_id: approved.approved_invite_id } });
    await page.close();
  }
});

// A phone (393 wide) is offered the formal pages before it leaves an address or a card, registers with the
// optional tracking off, and finds the way out of the modules' back office, which has no sidebar there.
// Chromium and WebKit both: what is checked is the keyboard path, not how a tap target looks.
test("on a phone the formal pages come first, tracking stays optional, and the module back office can be left", async t => {
  const writes: Array<{ path: string; body: unknown }> = [];
  // The fixture keeps no session of its own: the sign-out is what closes the back office.
  let adminGone = false;
  const api = fakeApi(async (url, res, req) => {
    const path = url.pathname;
    if (req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const text = Buffer.concat(chunks).toString("utf8");
      writes.push({ path, body: text ? JSON.parse(text) : null });
      if (path === "/api/auth/logout") { adminGone = true; res.statusCode = 303; res.setHeader("Location", "/"); return res.end(); }
      if (path === "/api/reader/otp/send") {
        res.statusCode = 204;
        res.setHeader("X-OTP-Cooldown", "60");
        return res.end();
      }
      if (path === "/api/reader/otp/verify") return { ticket: "t".repeat(43), expiresAt: FIXTURE_AT };
      if (path === "/api/reader/register") { res.statusCode = 201; return { status: "active", child_invites: [] }; }
      return undefined;
    }
    if (adminGone && (path === "/api/admin/page-access" || path === "/api/admin/me")) { res.statusCode = 401; return res.end(JSON.stringify({ code: "unauthorized" })); }
    if (path === "/api/reader/session") return { loggedIn: false, status: null, nickname: null, needsProfile: false, terms_version: "fixture-terms", privacy_version: "fixture-privacy" };
    if (path === "/api/reader/invite/check") return { valid: true, bound_email: false };
    if (path === "/api/admin/page-access") return { name: "站长" };
    // The api's sign-in entrance: a signed-out visitor goes on to the back office's password page.
    if (path === "/api/auth/login" && req.method === "GET") { res.statusCode = 302; res.setHeader("Location", `/admin/login?${url.searchParams.toString()}`); return res.end(); }
    if (path === "/api/admin/me") return { csrf: "fixture-csrf" };
    if (path.startsWith("/api/admin/reader-applications")) return { applications: [] };
    return undefined;
  });
  const web = await startWebServer(api, { READER_WALL_ENABLED: "true", READER_INTERNAL_TOKEN: INTERNAL });
  t.after(() => web.stop());
  for (const engine of [chromium, webkit]) {
    adminGone = false;
    const browser = await engine.launch(engine === chromium ? { channel: "chromium" } : {});
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 393, height: 852 } });
    await page.clock.install();
    const verify = async (waitForResend = false) => {
      await page.locator('input[name="email"]').fill("reader@example.org");
      await page.getByRole("button", { name: "发送验证码" }).click();
      await expect(page.getByRole("button", { name: /重新发送（\d+ 秒）/ })).toBeDisabled();
      if (waitForResend) {
        await page.clock.fastForward(60_000);
        await expect(page.getByRole("button", { name: "重新发送", exact: true })).toBeEnabled();
      }
      await page.locator('input[name="code"]').fill("123456");
      await page.getByRole("button", { name: "验证邮箱" }).click();
    };

    // The application: the address step and the card step each offer both formal pages, with their versions, above their button.
    await page.goto(`${web.origin}/apply`);
    const offered = async (button: string) => {
      const formal = page.locator('form a[href="/privacy"], form a[href="/terms"]');
      await expect(formal).toHaveCount(2);
      assert.match(await page.locator("form").innerText(), /fixture-privacy[\s\S]*fixture-terms/);
      const bottoms = await formal.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().bottom));
      const submit = (await page.getByRole("button", { name: button }).boundingBox())!;
      assert.ok(bottoms.every((bottom) => bottom <= submit.y), `${button} sits below the notice`);
    };
    await offered("发送验证码");
    // The entry opens the formal page itself, beside the form; nothing typed is lost.
    const [privacy] = await Promise.all([page.context().waitForEvent("page"), page.locator('form a[href="/privacy"]').click()]);
    await privacy.waitForLoadState("domcontentloaded");
    assert.equal(new URL(privacy.url()).pathname, "/privacy");
    await privacy.close();
    await verify(true);
    await expect(page.getByRole("button", { name: "提交名片" })).toBeVisible();
    await offered("提交名片");

    // The registration names the version it records; tracking is off unless chosen, and off it registers.
    await page.goto(`${web.origin}/register?code=AB-CDEF-GHJK`);
    await page.getByRole("button", { name: "继续" }).click();
    await verify();
    await expect(page.getByRole("button", { name: "入座" })).toBeVisible();
    assert.match(await page.locator("fieldset").innerText(), /《使用规则》（fixture-terms 版）[\s\S]*《隐私说明》（fixture-privacy 版）/);
    assert.equal(await page.locator('input[name="tracking"]').isChecked(), false);
    for (const [name, value] of [["name", "读者"], ["company", "公司"], ["job_title", "职位"], ["wechat", "联系人"]]) {
      await page.locator(`input[name="${name}"]`).fill(value!);
    }
    await page.locator('input[name="terms"]').check();
    await page.locator('input[name="privacy"]').check();
    const beforeRegistration = writes.length;
    await page.getByRole("button", { name: "入座" }).click();
    const registration = () => writes.slice(beforeRegistration).find((write) => write.path === "/api/reader/register")?.body as Record<string, unknown> | undefined;
    await expect.poll(registration).toBeTruthy();
    assert.deepEqual([registration()!.terms_version, registration()!.privacy_version, registration()!.tracking_consent], ["fixture-terms", "fixture-privacy", false]);
    // The page then goes on to where the visitor was headed (the wall asks this signed-out fixture to sign in): that
    // navigation must land before the next one is asked for, or in WebKit it lands on top of it.
    await page.waitForURL((url) => new URL(url).pathname !== "/register", { waitUntil: "load" });

    // The modules' back office on a phone: the account button at the end of the bar is the way out, by keyboard too.
    await page.goto(`${web.origin}/admin/reader-applications`);
    await expect(page.getByRole("heading", { name: "申请审批" })).toBeVisible();
    const account = page.getByRole("button", { name: "账号" });
    await expect(account).toBeVisible();

    // A desktop window reads the sidebar instead: the name and the same way out sit in its footer.
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.locator("aside").getByRole("button", { name: "退出登录" })).toBeVisible();
    await expect(account).toBeHidden();
    await page.setViewportSize({ width: 393, height: 852 });

    await account.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menuitem", { name: "退出登录" })).toBeFocused();
    const beforeSignOut = writes.length;
    await page.keyboard.press("Enter");
    // The plain form posts and the browser leaves the back office (the wall then asks the anonymous visitor to sign in).
    await page.waitForURL((url) => new URL(url).pathname !== "/admin/reader-applications", { waitUntil: "load" });
    assert.deepEqual(writes.slice(beforeSignOut).map((write) => [write.path, write.body]), [["/api/auth/logout", null]]);
    // The page asked for is closed now: its address asks for the password again, and says where it will return.
    await page.goto(`${web.origin}/admin/reader-applications`);
    await expect(page.locator("#password")).toBeVisible();
    assert.equal(new URL(page.url()).searchParams.get("return"), "/admin/reader-applications");
    await browser.close();
  }
});
