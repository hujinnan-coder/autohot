// Failure mode: WeChat's in-app browser cannot save downloads, so the article offers "复制 Markdown" there
// instead; it copied with the async clipboard, which that browser does not have, and always failed.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { articleFigures } from "@aihot/industry/article-figures";
import { PAGE_TRIAL, SHARE_TRIAL } from "@aihot/site";
import { chromium, expect, webkit } from "@playwright/test";
import { fakeApi, FIXTURE_AT, itemDetail, startWebServer, visit, type WebServer } from "./web-server.ts";
import { addsContext, backgroundFor } from "../app/features/item/article-context.ts";

const markdown = "# 复制检查\n\n固定正文";

test("article actions support keyboard navigation and return focus on Escape", async () => {
  const api = fakeApi((url, res) => {
    if (url.pathname === "/api/site/items/keyboard-menu") return itemDetail({ id: "keyboard-menu", title: "键盘菜单检查" });
    if (url.pathname === "/items/keyboard-menu/markdown") {
      res.setHeader("Content-Type", "text/markdown; charset=utf-8");
      return res.end(markdown);
    }
  });
  const browser = await chromium.launch({ channel: "chromium" });
  let web: WebServer | undefined;
  try {
    web = await startWebServer(api);
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    await visit(page, web.origin + "/items/keyboard-menu");
    const trigger = page.getByRole("button", { name: "分享", exact: true }).filter({ visible: true });
    await expect(trigger).toHaveText("分享", { useInnerText: true });
    const first = page.getByRole("menuitem", { name: "分享链接", exact: true });
    const second = page.getByRole("menuitem", { name: "生成分享海报", exact: true });
    const last = page.getByRole("menuitem", { name: "导出 Markdown", exact: true });
    await trigger.press("Enter");
    await expect(first).toBeFocused();
    await first.press("ArrowDown");
    await expect(second).toBeFocused();
    await second.press("End");
    await expect(last).toBeFocused();
    await last.press("ArrowDown");
    await expect(first).toBeFocused();
    await first.press("ArrowUp");
    await expect(last).toBeFocused();
    await last.press("Home");
    await expect(first).toBeFocused();
    await first.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await trigger.press("ArrowUp");
    await expect(last).toBeFocused();
    await last.press("Shift+Tab");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await trigger.press("Space");
    await expect(first).toBeFocused();
    await first.press("Tab");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(trigger).not.toBeFocused();
    await trigger.click();
    await expect(first).toBeFocused();
    await page.getByRole("heading", { name: "键盘菜单检查", exact: true }).click();
    await expect(page.getByRole("menu")).toHaveCount(0);
    await trigger.press("ArrowDown");
    await expect(first).toBeFocused();
    await first.press("ArrowUp");
    await expect(last).toBeFocused();
    const download = page.waitForEvent("download");
    await last.press("Enter");
    assert.equal(await readFile((await (await download).path())!, "utf8"), markdown);
    await expect(trigger).toBeFocused();
    await trigger.press("Enter");
    await first.press("ArrowDown");
    await second.press("Enter");
    const poster = page.getByRole("dialog", { name: "分享海报", exact: true });
    await expect(poster).toBeVisible();
    await poster.getByRole("button", { name: "关闭", exact: true }).click();
    await expect(poster).toHaveCount(0);
    await expect(trigger).toBeFocused();
  } finally {
    await browser.close();
    await web?.stop();
  }
});

test("on a phone the article header and reading toolbar offer the same share actions", async () => {
  const api = fakeApi(({ pathname }) => {
    if (pathname === "/api/site/items/phone-share") return itemDetail({ id: "phone-share", title: "手机分享检查" });
  });
  const browser = await chromium.launch({ channel: "chromium" });
  let web: WebServer | undefined;
  try {
    web = await startWebServer(api);
    const page = await browser.newPage({ viewport: { width: 375, height: 812 }, hasTouch: true });
    await visit(page, web.origin + "/items/phone-share");
    const onward = page.getByRole("navigation", { name: "继续阅读" });
    await expect(onward.getByRole("link", { name: /热点榜/ })).toHaveAttribute("href", "/hot");
    await expect(onward.getByRole("link", { name: "最新日报" })).toHaveAttribute("href", "/daily");
    const sheet = page.getByRole("dialog", { name: "分享", exact: true });
    for (const bar of [page.locator("header"), page.getByRole("navigation", { name: "阅读工具" })]) {
      const trigger = bar.getByRole("button", { name: "分享", exact: true });
      await expect(trigger).toHaveText("分享", { useInnerText: true });
      await trigger.tap();
      await expect(sheet.getByRole("listitem")).toHaveText(["分享链接", "生成分享海报", "复制摘要", "复制链接", "导出 Markdown"]);
      await expect(sheet.getByRole("link", { name: "导出 Markdown" })).toHaveAttribute("href", "/items/phone-share/markdown");
      await page.keyboard.press("Escape");
      await expect(sheet).toHaveCount(0);
    }
    // Reopening during dismissal must restore the dialog's keyboard handling. With motion
    // reduced, closing should release the actual layer as soon as focus returns.
    const trigger = page.getByRole("navigation", { name: "阅读工具" }).getByRole("button", { name: "分享", exact: true });
    await trigger.press("Enter");
    await expect(sheet).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(sheet).toBeFocused();
    const layer = await sheet.elementHandle();
    assert.ok(layer);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    assert.equal(await layer.evaluate((element) => element.isConnected), false);
  } finally {
    await browser.close();
    await web?.stop();
  }
});

// A post reads under its author on screen, so readers of headings had none. Text shown in the original's
// language did not say which one it is, so it was read with Chinese pronunciation.
test("a post has a heading, and text in the original's language says which one it is", async () => {
  const translation = { zh: "<p>帖子的中文译文。</p>", original: "<p>The text in English.</p>", zhKind: "translation", complete: true } as const;
  const post = itemDetail({
    id: "x-post", title: "帖子的中文标题", channel: "x", originalLanguage: "en", body: translation,
    x: { authorName: "Fixture Author", handle: "fixture", avatarUrl: null, quoted: null, media: [], article: false },
  });
  const essay = itemDetail({ id: "english-essay", title: "英文文章的中文标题", originalTitle: "An English headline", originalLanguage: "en", body: translation });
  const api = fakeApi((url) => {
    if (url.pathname === "/api/site/items/x-post") return post;
    if (url.pathname === "/api/site/items/x-post/original") return { ...post, bodyLanguage: "original" };
    if (url.pathname === "/api/site/items/english-essay") return essay;
    if (url.pathname === "/api/site/items/english-essay/original") return { ...essay, bodyLanguage: "original" };
  });
  const browser = await chromium.launch({ channel: "chromium" });
  let web: WebServer | undefined;
  try {
    web = await startWebServer(api);
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    const body = page.locator("article .prose").first();
    await visit(page, web.origin + "/items/x-post");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("帖子的中文标题");
    await expect(body).not.toHaveAttribute("lang", /.+/);
    await visit(page, web.origin + "/items/x-post/original");
    await expect(body).toHaveAttribute("lang", "en");
    await visit(page, web.origin + "/items/english-essay");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("英文文章的中文标题");
    await expect(page.locator("article p[lang='en']")).toHaveText("An English headline");
    await expect(body).not.toHaveAttribute("lang", /.+/);
    await visit(page, web.origin + "/items/english-essay/original");
    await expect(body).toHaveAttribute("lang", "en");
  } finally {
    await browser.close();
    await web?.stop();
  }
});

// Safari does not focus a button when it is pressed, so pressing the open menu's trigger takes focus to nothing.
test("in Safari, pressing the trigger of an open menu closes it", async () => {
  const api = fakeApi((url) => {
    if (url.pathname === "/api/site/items/safari-menu") return itemDetail({ id: "safari-menu", title: "菜单检查" });
  });
  const browser = await webkit.launch();
  let web: WebServer | undefined;
  try {
    web = await startWebServer(api);
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    await visit(page, web.origin + "/items/safari-menu");
    const trigger = page.getByRole("button", { name: "分享", exact: true }).filter({ visible: true });
    await trigger.click();
    await expect(page.getByRole("menuitem", { name: "分享链接", exact: true })).toBeFocused();
    await trigger.click();
    await expect(page.getByRole("menu")).toHaveCount(0);
  } finally {
    await browser.close();
    await web?.stop();
  }
});

test("in WeChat, 复制 Markdown copies the article without the async clipboard", async () => {
  const api = fakeApi((url, res) => {
    if (url.pathname === "/api/site/items/wechat-copy") return itemDetail({ id: "wechat-copy", title: "复制检查" });
    if (url.pathname === "/api/site/items/wechat-post") return itemDetail({
      id: "wechat-post", title: "一则消息", channel: "x", summary: "据作者转述，尚未确认。",
      x: { authorName: "记者", handle: "reporter", avatarUrl: null, quoted: null, media: [], article: false },
    });
    if (url.pathname === "/items/wechat-copy/markdown") {
      res.setHeader("Content-Type", "text/markdown; charset=utf-8");
      return res.end(markdown);
    }
  });
  const browser = await chromium.launch({ channel: "chromium" });
  let web: WebServer | undefined;
  try {
    web = await startWebServer(api);
    const context = await browser.newContext({
      viewport: { width: 1366, height: 900 },
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50",
    });
    // As in WeChat: no async clipboard; a selection copy works, and what it copied is kept for the test.
    await context.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, "clipboard", { get: () => undefined });
      document.execCommand = (command: string) => {
        if (command !== "copy") return false;
        (window as { copied?: string }).copied = (document.activeElement as HTMLTextAreaElement | null)?.value;
        return true;
      };
    });
    const page = await context.newPage();
    await visit(page, web.origin + "/items/wechat-copy");
    await page.getByRole("button", { name: "分享", exact: true }).filter({ visible: true }).click();
    await page.getByRole("menuitem", { name: "复制摘要" }).click();
    await expect(page.getByRole("status")).toHaveText("摘要和链接已复制");
    const copied = await page.evaluate(() => (window as { copied?: string }).copied);
    assert.match(copied!, /^复制检查\nAI 导读：固定摘要\n来源：Fixture · .+\nhttps?:\/\/[^/]+\/items\/wechat-copy$/);
    await page.getByRole("button", { name: "分享", exact: true }).filter({ visible: true }).click();
    await page.getByRole("menuitem", { name: "复制 Markdown" }).click();
    await expect(page.getByRole("status")).toHaveText("Markdown 已复制");
    assert.equal(await page.evaluate(() => (window as { copied?: string }).copied), markdown);
    await visit(page, web.origin + "/items/wechat-post");
    await page.getByRole("button", { name: "分享", exact: true }).filter({ visible: true }).click();
    await page.getByRole("menuitem", { name: "复制摘要" }).click();
    const post = await page.evaluate(() => (window as { copied?: string }).copied);
    assert.match(post!, /据作者转述，尚未确认。\n来源：记者 \(@reporter\) · X · .+\nhttps?:\/\/[^/]+\/items\/wechat-post$/);
  } finally {
    await browser.close();
    await web?.stop();
  }
});

// A link shared from a filtered event or an older daily must still open the same event or issue.
// The poster and download must follow that choice, including after client-side issue navigation.
test("the board, event and dated daily share their own URLs, posters and Markdown", async () => {
  const issues = ["2026-10-04", "2026-10-03"].map((key, i) => ({ key, issueNumber: 2 - i, title: key }));
  const story = { publicId: "launch", title: "新车发布" };
  const api = fakeApi(({ pathname }, res) => {
    if (pathname === "/api/site/hot") return { computedAt: FIXTURE_AT, windowHours: 24, entries: [
      { rank: 1, story, heat: 42, trend: "flat", badges: [], participants: [], participantCount: 2, sourceNames: [], sourceCount: 2, spark: [] },
    ] };
    if (pathname === "/api/site/stories/launch") return {
      ...story, status: "active", reportCount: 2, selectedReportCount: 1, sourceCount: 2, latestAt: FIXTURE_AT,
      excerpt: { text: "首批交付开始。", sourceName: "本地报纸" },
      whyHot: { rank: 1, participants24h: 2 }, developments: [], officialReports: [], heat: [], timeline: [],
      timelinePage: { page: 1, pageCount: 1, total: 1 }, related: [], topics: [], mentions: [],
    };
    if (pathname.startsWith("/api/site/reports/daily/navigation/")) return { items: issues };
    const issue = issues.find(({ key }) => pathname === `/api/site/reports/daily/${key}`);
    if (issue) return {
      ...issue, kind: "daily", generatedAt: FIXTURE_AT, lead: { title: issue.key, leadParagraph: "本期导读" },
      highlights: [], sections: [], flashes: [], metrics: {}, readingMinutes: 1, mentions: [],
    };
    if (pathname.endsWith("/markdown")) {
      res.setHeader("Content-Type", "text/markdown; charset=utf-8");
      return res.end(`# ${pathname}`);
    }
    if (pathname.startsWith("/og/posters/")) {
      res.setHeader("Content-Type", "image/png");
      return res.end(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"));
    }
  });
  const browser = await chromium.launch({ channel: "chromium" });
  let web: WebServer | undefined;
  try {
    web = await startWebServer(api);
    const desktop = { width: 1366, height: 900 };
    const page = await browser.newPage({ viewport: desktop });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", { value: { writeText: (text: string) => { (window as { copied?: string }).copied = text; } } });
    });
    const share = page.getByRole("button", { name: "分享", exact: true });
    for (const [path, poster, markdown] of [
      ["/hot", "hot", "hot"],
      ["/story/launch", "stories/launch", "stories/launch"],
      ["/daily/2026-10-04", "daily/2026-10-04", "reports/daily/2026-10-04"],
    ] as const) {
      await page.setViewportSize(desktop);
      await visit(page, web.origin + path + (path.startsWith("/story") ? "?filter=selected&order=asc" : ""));
      await expect(share).toHaveText("分享", { useInnerText: true });
      await share.click();
      await page.getByRole("menuitem", { name: "复制链接" }).click();
      await expect(page.getByRole("status")).toHaveText("链接已复制");
      assert.equal(await page.evaluate(() => (window as { copied?: string }).copied), web.origin + path);
      if (path.startsWith("/story")) {
        await share.click();
        await page.getByRole("menuitem", { name: "复制摘要" }).click();
        const text = await page.evaluate(() => (window as { copied?: string }).copied);
        assert.match(text!, /报道摘要：首批交付开始。\n摘自 本地报纸 · .+ · 2 个报道来源/);
        assert.ok(text!.endsWith(web.origin + path));
      }
      await share.click();
      const download = page.waitForEvent("download");
      await page.getByRole("menuitem", { name: "导出 Markdown" }).click();
      assert.equal(await readFile((await (await download).path())!, "utf8"), `# /api/site/${markdown}/markdown`);
      await share.click();
      await page.getByRole("menuitem", { name: "生成分享海报" }).click();
      const dialog = page.getByRole("dialog", { name: "分享海报" });
      const preview = dialog.getByRole("img");
      await expect(preview).toHaveAttribute("src", /^blob:/);
      const url = (await preview.getAttribute("src"))!;
      await expect(dialog.getByRole("link", { name: "保存图片" })).toHaveAttribute("href", url);
      assert.equal(await page.evaluate(path => performance.getEntriesByName(location.origin + path).length, `/og/posters/${poster}.png`), 1);
      await dialog.getByRole("button", { name: "关闭" }).click();
      await expect(dialog).toHaveCount(0);
      await expect.poll(() => page.evaluate(url => fetch(url).then(() => false, () => true), url)).toBe(true);
      await expect(share).toBeFocused();
      await page.setViewportSize({ width: 375, height: 812 });
      await expect(page.locator("header").getByRole("button", { name: "分享", exact: true })).toHaveText("分享", { useInnerText: true });
    }
    await page.getByRole("navigation", { name: "最近的日报" }).getByRole("link").last().click();
    await page.waitForURL("**/daily/2026-10-03");
    await share.click();
    const sheet = page.getByRole("dialog", { name: "分享", exact: true });
    await expect(sheet.getByRole("link", { name: "导出 Markdown" })).toHaveAttribute("href", "/api/site/reports/daily/2026-10-03/markdown");
    await page.route("**/og/posters/daily/2026-10-03.png", route => route.abort(), { times: 1 });
    await page.evaluate(() => {
      let attempt = 0;
      Object.defineProperties(navigator, {
        canShare: { value: (data: ShareData) => data.files?.[0]?.type === "image/png" },
        share: { value: async () => { throw new DOMException("test", ++attempt === 1 ? "NotAllowedError" : "AbortError"); } },
      });
    });
    await sheet.getByRole("button", { name: "生成分享海报" }).click();
    const panel = page.getByRole("dialog", { name: "分享海报" });
    await expect(panel.getByRole("alert")).toContainText("海报生成失败");
    await panel.getByRole("button", { name: "重试" }).click();
    const send = panel.getByRole("button", { name: "分享", exact: true });
    await send.click();
    await expect(panel.getByRole("status")).toContainText("没有分享权限");
    await send.click();
    await expect(panel.getByRole("status")).toContainText("长按保存或分享");
    const view = page.getByRole("button", { name: "全屏查看海报" });
    await expect(view.getByRole("img")).toHaveAttribute("src", /^blob:/);
    const imageUrl = (await view.getByRole("img").getAttribute("src"))!;
    await view.click();
    const image = page.getByRole("dialog", { name: "图片", exact: true });
    await expect(image.getByRole("img")).toHaveAttribute("src", imageUrl);
    await page.keyboard.press("Escape");
    await expect(image).toHaveCount(0);
    await expect(view).toBeFocused();
    await expect(page.getByRole("link", { name: "保存图片" })).toHaveAttribute("href", imageUrl);
  } finally {
    await browser.close();
    await web?.stop();
  }
});

test("copied briefs use the displayed ranking or issue, skipping duplicates and withdrawn reports", async () => {
  const daily = ["2026-10-04", "2026-10-03"].map((key, i) => ({ key, issueNumber: 2 - i, title: key }));
  const api = fakeApi(({ pathname }, res) => {
    if (pathname.startsWith("/og/posters/daily/")) {
      res.setHeader("Content-Type", "image/png");
      return res.end(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"));
    }
    if (pathname === "/api/site/hot") return {
      computedAt: FIXTURE_AT, windowHours: 24,
      entries: ["首个热点", " 首个热点 ", "快充合作", "整车出口", "第四条"].map((title, i) => ({
        rank: i + 1, story: { title, publicId: `event-${i}` }, heat: 50 - i, trend: "flat", badges: [],
        participants: [], participantCount: 2, sourceNames: [], sourceCount: 2, spark: [],
      })),
    };
    const match = /^\/api\/site\/reports\/(daily|weekly|monthly)\/(navigation\/)?([^/]+)$/.exec(pathname);
    if (!match) return;
    const [, kind, navigation, key] = match;
    if (navigation) return { items: kind === "daily" ? daily : [{ key, issueNumber: 1, title: key }] };
    const cite = (itemId: string, title: string, available = true) => ({ itemId, title, available, sourceName: "测试", sourceUrl: "https://example.org/" });
    const lead = cite("lead", "头条原题");
    const highlight = { ...cite("highlight", "新车上市"), summary: "小米汽车公布全新车型。" };
    const gone = cite("gone", "已撤稿件", false);
    return {
      kind, key, issueNumber: 1, generatedAt: FIXTURE_AT, leadItemId: "lead", lead: { title: `${key} 头条`, leadParagraph: "" },
      highlights: [lead, gone, highlight], sections: [{ label: "要闻", items: [lead, gone, highlight, cite("third", "新工厂投产")] }],
      flashes: [], metrics: {}, readingMinutes: 1, mentions: [{ href: "/topics/xiaomi", names: ["小米汽车"] }],
    };
  });
  const browser = await chromium.launch({ channel: "chromium" });
  let web: WebServer | undefined;
  try {
    web = await startWebServer(api);
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", { value: { writeText: (text: string) => { (window as { copied?: string }).copied = text; } } });
    });
    const share = page.getByRole("button", { name: "分享", exact: true });
    const copied = () => page.evaluate(() => (window as { copied?: string }).copied ?? "");
    await visit(page, web.origin + "/hot?from=timeline");
    await share.click();
    await page.getByRole("menuitem", { name: "复制要点" }).click();
    const [heading, ...lines] = (await copied()).split("\n");
    assert.match(heading, /10月4日 16:00/);
    assert.deepEqual(lines, ["• 首个热点", "• 快充合作", "• 整车出口", web.origin + "/hot"]);
    await share.click();
    await page.getByRole("menuitem", { name: "分享链接" }).click();
    await expect(page.getByRole("status").filter({ hasText: "标题和链接已复制" })).toBeVisible();
    assert.deepEqual((await copied()).split("\n").slice(1), [web.origin + "/hot"]);
    await share.click();
    await page.getByRole("menuitem", { name: "复制链接", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: /^链接已复制$/ })).toBeVisible();
    assert.equal(await copied(), web.origin + "/hot");
    await page.setViewportSize({ width: 375, height: 812 });
    for (const path of ["/daily/2026-10-03", "/weekly/2026-W40", "/monthly/2026-10"]) {
      if (path.startsWith("/daily")) {
        await page.evaluate(() => localStorage.setItem("autohot-following-topics", JSON.stringify(["xiaomi"])));
        await visit(page, web.origin + "/daily/2026-10-04");
        await page.getByText("我的关注 · 本期提及 1 条").click();
        await expect(page.locator('details a[href="#r-highlight"]')).toHaveText("新车上市");
        await expect(page.locator('details a[href="#r-gone"]')).toHaveCount(0);
        await page.getByRole("navigation", { name: "最近的日报" }).getByRole("link").last().click();
        await page.waitForURL("**" + path);
        await page.getByRole("button", { name: "早报长图" }).click();
        const poster = page.getByRole("dialog", { name: "分享海报" });
        await expect(poster.getByRole("img")).toHaveAttribute("src", /^blob:/);
        assert.equal(await page.evaluate(() => performance.getEntriesByName(location.origin + "/og/posters/daily/2026-10-03.png").length), 1);
        await poster.getByRole("button", { name: "关闭", exact: true }).click();
        await expect(poster).toHaveCount(0);
      } else {
        await visit(page, web.origin + path);
      }
      await share.click();
      const sheet = page.getByRole("dialog", { name: "分享", exact: true });
      if (!path.startsWith("/daily")) await expect(sheet.getByRole("listitem")).toHaveText(["分享链接", "复制要点", "复制链接"]);
      await sheet.getByRole("button", { name: "复制要点" }).click();
      assert.deepEqual((await copied()).split("\n").slice(1), [`• ${path.split("/")[2]} 头条`, "• 新车上市", "• 新工厂投产", web.origin + path]);
    }
  } finally {
    await browser.close();
    await web?.stop();
  }
});

test("event trials show the same sources across views, with separate page and sharing groups", async (t) => {
  const first = "2026-10-04T02:00:00Z";
  const last = "2026-10-05T06:30:00Z";
  const developments = [last, first].map((at, i) => ({
    factId: "f" + i, firstReportId: "i" + i, firstReportAt: at, firstSeenAt: at, latestSeenAt: at,
    title: ["第二次发布", "首次发布"][i], reportCount: 1, chain: [], track: "first",
    representative: { id: "i" + i, source: { name: ["后续报道方", "最初报道方"][i], firstParty: false },
      title: ["交付日期仍待核实", "公布首批车型"][i], publishedAt: at, undated: i === 1 },
  }));
  const api = fakeApi(({ pathname }) => {
    const id = pathname.split("/").pop()!;
    if (pathname.startsWith("/api/site/stories/")) return {
      publicId: id, title: "车型交付", status: "settled", reportCount: 2, selectedReportCount: 1, sourceCount: 2,
      firstReportAt: first, latestAt: last, latest: "交付日期仍待核实", latestReport: { id: "i0" }, summary: "已公布车型。",
      developments, whyHot: { rank: null, participants24h: 0 }, heat: [], related: [], topics: [{ name: "测试主题", slug: "demo" }],
      mentions: [], officialReports: [], timeline: [], timelinePage: { order: "desc", filter: "all", page: 1, pageCount: 1, total: 2 },
    };
  });
  const web = await startWebServer(api);
  t.after(() => web.stop());
  const browser = await chromium.launch({ channel: "chromium" });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 375, height: 812 }, userAgent: "Mozilla/5.0 MicroMessenger/8" });
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { value: { writeText: (text: string) => {
    (window as { copied?: string }).copied = text;
  } } }));
  for (const id of [PAGE_TRIAL[0]!, SHARE_TRIAL[0]!, "untreated"]) {
    const url = web.origin + "/story/" + id;
    await visit(page, url + "?filter=selected&order=asc");
    const sourcePanel = page.getByRole("region", { name: "进展与出处" });
    assert.equal(await page.locator("link[rel=canonical]").getAttribute("href"), url);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (id === PAGE_TRIAL[0]) {
      await expect(sourcePanel).toContainText("最早收录");
      await expect(sourcePanel.getByRole("link").first()).toHaveAttribute("href", "/items/i1");
      await expect(sourcePanel.getByRole("link").last()).toHaveAttribute("href", "/items/i0");
      await expect(page.getByText(/打开主题页可查看后续精选/)).toBeVisible();
    } else await expect(sourcePanel).toHaveCount(0);
    await page.getByRole("button", { name: "分享", exact: true }).filter({ visible: true }).first().click();
    const sheet = page.getByRole("dialog", { name: "分享", exact: true });
    await expect(sheet.getByText("复制摘要")).toBeVisible();
    await expect(sheet.getByText("复制 Markdown")).toBeVisible();
    if (id === SHARE_TRIAL[0]) {
      await sheet.getByText("复制进展").click();
      const text = await page.evaluate(() => (window as { copied?: string }).copied);
      assert.match(text!, /10:00 收录 · 最初报道方[\s\S]*14:30 · 后续报道方\n交付日期仍待核实/);
      assert.ok(text!.endsWith(url));
    } else await expect(sheet.getByText("复制进展")).toHaveCount(0);
  }
});

test("the mobile hot board switches between the same snapshot's heat, comparable rises and first reports", async () => {
  const event = (rank: number, title: string) => ({
    rank, story: { title, publicId: `board-${rank}` }, heat: 50 - rank, trend: "up", trendPct: 20, badges: [],
    participantCount: 5, sourceCount: 3,
  });
  let reads = 0;
  const api = fakeApi(({ pathname, searchParams }) => {
    if (pathname !== "/api/site/hot" || searchParams.get("view") !== "board") return;
    reads++;
    return {
      computedAt: FIXTURE_AT, windowHours: 24,
      entries: [{ ...event(1, "总榜首位"), participants: [], sourceNames: [], spark: [] }],
      more: [
        { ...event(11, "新车首发"), trend: "new", trendPct: null, badges: ["new"] },
        { ...event(12, "讨论增长最快"), trendPct: 128 },
        { ...event(13, "只有新上榜记录"), trend: "new", trendPct: null },
        { ...event(14, "缺乏可比记录"), trend: "unknown", trendPct: null },
      ],
    };
  });
  const browser = await chromium.launch({ channel: "chromium" });
  let web: WebServer | undefined;
  try {
    web = await startWebServer(api);
    const page = await browser.newPage({ viewport: { width: 320, height: 750 } });
    await visit(page, web.origin + "/hot");
    const tabs = page.getByRole("navigation", { name: "热点筛选" });
    const stories = page.locator('a[href^="/story/board-"]');
    await expect(stories).toHaveCount(5);
    await tabs.getByRole("link", { name: /快速上升/ }).click();
    await expect(stories).toHaveText(["讨论增长最快", "总榜首位"]);
    await tabs.getByRole("link", { name: /新事件/ }).click();
    await expect(stories).toHaveText(["新车首发"]);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await tabs.getByRole("link", { name: /热度榜/ }).click();
    await expect(stories).toHaveCount(5);
    assert.equal(reads, 1);
  } finally {
    await browser.close();
    await web?.stop();
  }
});

for (const engine of ["chromium", "webkit"] as const) test(`story paging and local reading changes in ${engine}`, async () => {
  const report = (i: number) => ({
    id: `report-${i}`, title: `测试报道第 ${i} 篇`, summary: "两家车企宣布合作。", source: { name: "本地资料", firstParty: false },
    publishedAt: FIXTURE_AT, selected: true,
  });
  let latest = FIXTURE_AT;
  const api = fakeApi(url => {
    if (url.pathname !== "/api/site/stories/reading") return;
    const page = Number(url.searchParams.get("page") ?? 1);
    return {
      publicId: "reading", title: "汽车行业测试事件", status: "settled", reportCount: 32, selectedReportCount: 32,
      sourceCount: 1, firstReportAt: FIXTURE_AT, latestAt: latest, latest: "车企宣布合作", latestReport: { id: "report-1" },
      whyHot: { rank: null, participants24h: 0 }, heat: [], related: [], topics: [], mentions: [], officialReports: [],
      developments: [{ factId: "one", title: "合作进展", firstReportAt: FIXTURE_AT, firstSeenAt: FIXTURE_AT,
        latestSeenAt: latest, firstReportId: "report-1", track: "first", reportCount: 32, representative: report(1), chain: [] }],
      timeline: Array.from({ length: 16 }, (_, i) => report((page - 1) * 16 + i + 1)),
      timelinePage: { order: url.searchParams.get("order") ?? "desc", filter: "all", page, pageCount: 2, total: 32 },
    };
  });
  const browser = engine === "chromium" ? await chromium.launch({ channel: "chromium" }) : await webkit.launch();
  let web: WebServer | undefined;
  try {
    web = await startWebServer(api);
    const page = await browser.newPage({ viewport: { width: engine === "webkit" ? 375 : 1366, height: 812 } });
    const link = web.origin + "/story/reading";
    await visit(page, link);
    const next = page.getByRole("link", { name: "下一页", exact: true });
    await next.focus();
    await next.press("Enter");
    await expect(page.getByRole("heading", { name: "报道时间线" })).toBeFocused();
    await expect(page.getByRole("link", { name: "测试报道第 17 篇" })).toBeInViewport();
    await page.goBack();
    await expect(next).toBeInViewport();
    latest = new Date().toISOString();
    await visit(page, link + "?order=asc");
    await expect(page.getByText("新增进展", { exact: true })).toBeVisible();
    await page.getByText("关于上次阅读提示").click();
    await page.getByRole("button", { name: "清除事件阅读记录" }).click();
    await expect(page.getByText("已清除本浏览器的事件阅读记录")).toBeVisible();
    await expect(page.getByText("新增进展", { exact: true })).toHaveCount(0);
  } finally {
    await browser.close();
    await web?.stop();
  }
});

test("article calculations preserve the metric, lower bounds and the reported units", () => {
  const quarterly = "长城汽车2026Q3总销33.6万辆，其中海外18.5万辆。营收577.7亿元，同比降5.7%，综合毛利率17.3%。";
  const figures = articleFigures(quarterly, quarterly);
  assert.equal(figures.length, 1);
  assert.match(figures[0]!, /海外销量.*55\.1%.*18\.5万辆.*33\.6万辆/);
  assert.match(articleFigures("上市40天销量超6371台。")[0]!, /日均销量超过\s*159台.*6371台.*40天/);
  assert.match(articleFigures("上市20天订单量为3010单。")[0]!, /日均订单量约\s*150\.5单/);
  const trade = "巴西2026年上半年进口中国汽车金额达53.5亿美元（按1美元≈6.7017元折算，约合人民币358.5亿元），占其自中国进口总额约15%，首次成为全球最大中国汽车进口国；去年同期为21亿美元（约合人民币140.7亿元）、排名第六。";
  const [change, stock] = articleFigures(trade, "巴西库存汽车52.2万辆，其中进口车36万辆。");
  assert.match(change!, /进口.*去年同期.*2\.55\s*倍.*53\.5亿美元.*21亿美元/);
  assert.match(stock!, /库存.*进口车.*69(?:\.0)?%.*36万辆.*52\.2万辆/);
});

test("article calculations skip forecasts and cannot mix units, periods, metrics or reports", () => {
  for (const text of [
    "厂家预计上市40天销量超6371台。", "全年目标销量20万辆，其中海外6万辆。",
    "总销量8万辆，其中海外500辆。", "总销量5万辆，其中出口量8万辆。",
    "上半年进口额8亿美元；去年同期为4亿欧元。", "上半年进口额8亿美元；去年全年为4亿美元。",
    "进口额8亿美元，出口额3亿美元；去年同期为4亿美元。",
    "上半年进口额8亿美元，全年进口额10亿美元；去年同期为4亿美元。",
  ]) assert.deepEqual(articleFigures(text), [], text);
  assert.deepEqual(articleFigures("本月总销量12万辆，", "其中海外销量3万辆。"), []);
});

test("a single report drops only a repeated lead, preserving whole new claims and their qualifications", () => {
  const background = (summary: string, text: string, reportCount = 1) => backgroundFor(itemDetail({
    id: "brief", title: "测试事件", body: null, summary, reason: null, story: { publicId: "test", title: "测试事件" },
    storyDigest: { text, reportCount, updatedAt: FIXTURE_AT },
  }))?.text;
  const sales = "甲公司2025Q2总销8万辆，其中海外3万辆。营收42亿元，同比降8%。";
  const earnings = "甲公司发布2025年第二季度财报，当季总销量8万辆，其中海外销量3万辆，营收42亿元，同比下降8%。";
  assert.equal(background(sales, earnings), undefined);
  assert.equal(background(sales, earnings + "\n\n海外市场占比超过三成。"), "海外市场占比超过三成。");
  assert.equal(background(sales, earnings, 2), earnings);
  const deadline = "公开征求意见，反馈截止日期为5月8日。可在线提交。";
  assert.equal(background(deadline, "公开征求意见，反馈截止5月8日，可在线提交。\n\n草案尚未生效。"), "草案尚未生效。");
  const terms = "甲公司预计明年完成交易，但需监管部门批准。";
  assert.equal(background("新股东预计持股35%，甲公司预计明年完成交易。", "新股东预计持股35%。" + terms), terms);
  const attributed = "行业协会称，进口额占当地市场两成。\n\n库存仍有4万辆。";
  assert.equal(background("该国2025年进口金额达8亿美元（约合人民币56亿元），排名第三。", "该国在2025年进口8亿美元，排名第三。" + attributed), attributed);
  const statement = "厂商表示会继续供货。其称供货范围仅限国内市场。";
  assert.equal(background("厂商表示会继续供货。", statement), statement);
  for (const extra of ["媒体称销量同比增5%。", "销量预计同比增5%。", "限四驱版销量同比增5%。", "销量同比增5个百分点。", "销量同比增5.1%。"]) {
    assert.equal(background("销量同比增5%。", extra), extra);
  }
  for (const value of ["-5%", "+5%", "15%", "0.5%", "5%以下"]) assert.ok(addsContext("5%", value));
});

test("brief articles separate the report from dated context, reference tools and distinct sources", async () => {
  const issuer = { name: "车企公告", url: "https://example.org/offer", publishedAt: FIXTURE_AT };
  const press = { name: "当地车报", url: "https://example.org/press", publishedAt: "2026-10-04T17:00:00Z" };
  const offers = itemDetail({
    id: "offers", title: "新车上市后公布购车权益", summary: "上市40天销量超6371台。",
    body: null, hasTranslation: false, reason: null,
    detailFacts: ["上市40天销量超6371台。", "首批交付仅面向两驱版本。"],
    purchaseTerms: [
      { text: "订金 500 元抵 2000 元，截止日期为 2026 年 10 月 20 日", sources: [issuer, press] },
      { text: "2 年免息额度 5 万元，与 3000 元置换补贴不可同享", sources: [issuer] },
      { text: "3 年免息额度 4 万元，与置换补贴不可同享", sources: [press] },
    ],
  });
  const article = itemDetail({
    id: "standards", title: "汽车门锁新国标分阶段执行", summary: "新国标将在明年实施。", reason: "已获批车型另有过渡期。",
    body: null, hasTranslation: false, story: { publicId: "standard", title: "标准进展" },
    storyDigest: { text: "新国标将在明年实施。\n\n新申请车型从一月起执行。\n\n已获批车型保留六个月过渡期。", reportCount: 3, updatedAt: FIXTURE_AT },
    group: { factId: "current", reportCount: 1, additionalSourceCount: 0 },
    storyReportCount: 2,
    storyReports: [
      { id: "authority", title: "标准发布", sourceName: "标准发布方", firstParty: true, selected: true,
        summary: "附录列出了测试方法。", originalUrl: "https://example.org/standard", publishedAt: FIXTURE_AT, timelineAt: FIXTURE_AT },
      { id: "media", title: "执行通知", sourceName: "行业媒体", firstParty: false, selected: false,
        summary: "新国标将在明年实施。", originalUrl: "https://m.weibo.cn/u/123", publishedAt: null, timelineAt: FIXTURE_AT },
    ],
  });
  const api = fakeApi(({ pathname }) => {
    if (pathname === "/api/site/items/offers") return offers;
    if (pathname === "/api/site/items/revised") return { ...offers, id: "revised", corrections: [{ at: FIXTURE_AT, note: "首批交付范围有误" }] };
    if (pathname === "/api/site/items/suppressed") return { ...offers, id: "suppressed", originalSuppressed: true };
    if (pathname === "/api/site/items/standards") return article;
    if (pathname === "/api/site/stories/standard/followups") return {
      items: ["current", "authority", "previous"].map(id => ({
        factId: id, representative: { id, title: "阶段 " + id, source: { name: "公示" }, timelineAt: FIXTURE_AT, publishedAt: FIXTURE_AT },
      })), more: false,
    };
    if (pathname === "/api/site/items/limited") return {
      ...article, id: "limited", readingMode: "summary-only", story: null, reason: null, storyReports: [], storyDigest: undefined,
    };
    if (pathname === "/api/site/items/overseas") return itemDetail({
      id: "overseas", title: "英国召回部分车型", summary: "生产批次另见公告。", reason: null, body: null, hasTranslation: false,
      story: article.story, storyDigest: { text: "生产批次另见公告", reportCount: 1, updatedAt: FIXTURE_AT },
    });
    if (pathname === "/api/site/items/us-recall") return itemDetail({
      id: "us-recall", title: "车企将在美国召回部分车辆", summary: "据市场监管总局消息，本次召回不涉及中国市场。",
      reason: null, body: null, hasTranslation: false,
    });
  });
  const browser = await chromium.launch({ channel: "chromium" });
  let web: WebServer | undefined;
  try {
    web = await startWebServer(api);
    for (const width of [375, 1366]) {
      const page = await browser.newPage({ viewport: { width, height: 844 }, hasTouch: width < 500 });
      await visit(page, web.origin + "/items/standards");
      const main = page.locator("article");
      await expect(main.getByText(article.reason!)).toBeVisible();
      await expect(main.getByText("AI 综述 · 依据 3 篇报道")).toBeVisible();
      await expect(main.getByText("2026-10-04 16:00 更新")).toBeVisible();
      await expect(main.getByText(/六个月过渡期/)).toBeVisible();
      await expect(main.getByRole("link", { name: "国家标准检索" })).toHaveAttribute("href", /^https:\/\/std\.samr\.gov\.cn\//);
      await expect(main.getByText("一手来源")).toBeVisible();
      await expect(main.getByText(/附录列出了测试方法/)).toBeVisible();
      await expect(main.getByText(article.summary!)).toHaveCount(1);
      await expect(main.locator('a[href="/items/authority"]')).toHaveCount(1);
      await expect(main.locator('a[href="/items/current"]')).toHaveCount(0);
      await expect(main.locator('a[href="/items/previous"]')).toBeVisible();
      await expect(main.locator('a[href="https://example.org/standard"]')).toHaveText("原文");
      await expect(main.getByText("2026-10-04 16:00 收录")).toBeVisible();
      await expect(main.getByRole("link", { name: "博主主页" })).toHaveAttribute("href", "https://m.weibo.cn/u/123");
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await visit(page, web.origin + "/items/limited");
      await expect(main.getByText("本站只提供摘要与原文链接。")).toBeVisible();
      await expect(main.getByText(/从业参考|事件背景|报道与进展/)).toHaveCount(0);
      await visit(page, web.origin + "/items/overseas");
      await expect(main.getByRole("heading", { name: /召回范围/ })).toBeVisible();
      await expect(main.getByText(/事件背景|中国召回范围查询|美国 NHTSA/)).toHaveCount(0);
      await visit(page, web.origin + "/items/us-recall");
      await expect(main.getByRole("link", { name: /美国 NHTSA/ })).toHaveAttribute("href", "https://www.nhtsa.gov/recalls");
      await expect(main.getByText("中国召回范围查询")).toHaveCount(0);
      await visit(page, web.origin + "/items/offers");
      await expect(main.getByRole("heading", { name: /本文补充.*AI/ })).toBeVisible();
      await expect(main.getByText("首批交付仅面向两驱版本。")).toBeVisible();
      await expect(main.getByText(offers.summary!, { exact: true })).toHaveCount(1);
      await expect(main.getByRole("heading", { name: "按报道数据测算" })).toBeVisible();
      await expect(main.getByText(/日均销量超过\s*159台/)).toBeVisible();
      await expect(main.getByRole("heading", { name: "购车权益条件" })).toBeVisible();
      await expect(main.getByText(/免息方案有差异/)).toBeVisible();
      for (const term of offers.purchaseTerms!) {
        const row = main.getByRole("listitem").filter({ hasText: term.text });
        await expect(row.getByRole("link")).toHaveCount(term.sources.length);
        for (const source of term.sources) {
          const day = source === issuer ? "2026-10-04" : "2026-10-05";
          await expect(row.getByRole("link", { name: source.name + " · " + day })).toHaveAttribute("href", source.url);
        }
      }
      for (const id of ["revised", "suppressed"]) {
        await visit(page, web.origin + "/items/" + id);
        await expect(main.getByText(offers.summary!, { exact: true })).toBeVisible();
        await expect(main.getByText(/本文补充|两驱版本|购车权益条件|免息额度|按报道数据测算|日均销量/)).toHaveCount(0);
        await expect(main.locator('a[href="https://example.org/offer"]')).toHaveCount(0);
      }
      await page.close();
    }
  } finally {
    await browser.close();
    await web?.stop();
  }
});

test("both share menus keep corrections, report counts and the board being read", async () => {
  const api = fakeApi(({ pathname }) => {
    if (pathname === "/api/site/items/corrected") return itemDetail({
      id: "corrected", title: "发布日调整", summary: "原定 12 月 10 日", corrections: [{ at: FIXTURE_AT, note: "应为 12 月 20 日" }],
      story: { publicId: "event", title: "发布会" }, storyReportCount: 9,
      storyReports: Array.from({ length: 8 }, (_, i) => ({
        id: "other-" + i, title: "报道 " + i, sourceName: i % 2 ? "Fixture" : "另一家", timelineAt: FIXTURE_AT, selected: true,
        firstParty: false, originalUrl: "https://example.org/" + i, publishedAt: FIXTURE_AT, summary: null,
      })),
    });
    if (pathname === "/api/site/hot") return {
      computedAt: FIXTURE_AT, windowHours: 48,
      entries: ["总榜甲", "总榜乙", "总榜丙", "涨幅第一", "新上榜事件"].map((title, i) => ({
        rank: i + 1, story: { publicId: "s" + i, title }, heat: 90 - i, trend: i === 3 ? "up" : "flat", trendPct: i === 3 ? 60 : 0,
        badges: i === 4 ? ["new"] : [], participantCount: 0, sourceCount: 2, sourceNames: [], participants: [], spark: [], summary: null, latest: null, cover: null,
      })),
    };
  });
  const browser = await chromium.launch({ channel: "chromium" });
  let web: WebServer | undefined;
  try {
    web = await startWebServer(api);
    for (const width of [390, 1366]) {
      const page = await browser.newPage({ viewport: { width, height: 844 }, hasTouch: width < 500 });
      await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
        value: { writeText(text: string) { document.body.dataset.copied = text; } },
      }));
      const copy = async (label: string) => {
        await page.getByRole("button", { name: "分享", exact: true }).first().click();
        if (label === "复制要点") await expect(page.getByText("生成总榜海报", { exact: true }).filter({ visible: true })).toBeVisible();
        await page.getByText(label, { exact: true }).filter({ visible: true }).click();
        return await page.locator("body").getAttribute("data-copied") ?? "";
      };
      await visit(page, web.origin + "/items/corrected");
      await expect(page.getByText("同事件另有 9 篇报道（展示 8 篇）")).toBeVisible();
      const brief = await copy("复制摘要");
      assert.match(brief, /事实更正 · 2026-10-04 16:00 · 应为 12 月 20 日[\s\S]+12 月 10 日[\s\S]+来源：Fixture[\s\S]+\/items\/corrected$/);
      for (const [tab, first] of [["rising", "涨幅第一"], ["new", "新上榜事件"]]) {
        await visit(page, web.origin + "/hot?tab=" + tab);
        await expect(page.locator('meta[property="og:url"]')).toHaveAttribute("content", new RegExp("/hot\\?tab=" + tab + "$"));
        const text = await copy("复制要点");
        assert.ok(text.includes(first) && !text.includes("总榜甲") && text.endsWith("/hot?tab=" + tab), text);
        const link = new URL(text.split("\n").at(-1)!);
        await visit(page, web.origin + link.pathname + link.search);
        await expect(page.getByText(first, { exact: true }).first()).toBeVisible();
        assert.ok((await copy("复制链接")).endsWith("/hot?tab=" + tab));
      }
      await page.close();
    }
  } finally {
    await browser.close();
    await web?.stop();
  }
});
