// Failure mode: WeChat's in-app browser cannot save downloads, so the article offers "复制 Markdown" there
// instead; it copied with the async clipboard, which that browser does not have, and always failed.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { chromium, expect, webkit } from "@playwright/test";
import { fakeApi, FIXTURE_AT, itemDetail, startWebServer, visit, type WebServer } from "./web-server.ts";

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
    if (pathname === "/api/site/hot") return { computedAt: FIXTURE_AT, windowHours: 48, entries: [
      { rank: 1, story, heat: 42, trend: "flat", badges: [], participants: [], participantCount: 2, sourceNames: [], sourceCount: 2, spark: [] },
    ] };
    if (pathname === "/api/site/stories/launch") return {
      ...story, status: "active", reportCount: 2, selectedReportCount: 1, sourceCount: 2, latestAt: FIXTURE_AT,
      excerpt: { text: "首批交付开始。", sourceName: "本地报纸" },
      whyHot: { rank: 1, participants48h: 2 }, developments: [], officialReports: [], heat: [], timeline: [],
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
      res.setHeader("Content-Type", "image/svg+xml");
      return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1920"/>');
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
      await expect(dialog.getByRole("link", { name: "保存图片" })).toHaveAttribute("href", `/og/posters/${poster}.png`);
      await dialog.getByRole("button", { name: "关闭" }).click();
      await expect(dialog).toHaveCount(0);
      await expect(share).toBeFocused();
      await page.setViewportSize({ width: 375, height: 812 });
      await expect(page.locator("header").getByRole("button", { name: "分享", exact: true })).toHaveText("分享", { useInnerText: true });
    }
    await page.getByRole("navigation", { name: "最近的日报" }).getByRole("link").last().click();
    await page.waitForURL("**/daily/2026-10-03");
    await share.click();
    const sheet = page.getByRole("dialog", { name: "分享", exact: true });
    await expect(sheet.getByRole("link", { name: "导出 Markdown" })).toHaveAttribute("href", "/api/site/reports/daily/2026-10-03/markdown");
    await sheet.getByRole("button", { name: "生成分享海报" }).click();
    const view = page.getByRole("button", { name: "全屏查看海报" });
    await view.click();
    const image = page.getByRole("dialog", { name: "图片", exact: true });
    await expect(image.getByRole("img")).toHaveAttribute("src", "/og/posters/daily/2026-10-03.png");
    await page.keyboard.press("Escape");
    await expect(image).toHaveCount(0);
    await expect(view).toBeFocused();
    await expect(page.getByRole("link", { name: "保存图片" })).toHaveAttribute("href", "/og/posters/daily/2026-10-03.png");
  } finally {
    await browser.close();
    await web?.stop();
  }
});

test("copied briefs use the displayed ranking or issue, skipping duplicates and withdrawn reports", async () => {
  const daily = ["2026-10-04", "2026-10-03"].map((key, i) => ({ key, issueNumber: 2 - i, title: key }));
  const api = fakeApi(({ pathname }, res) => {
    if (pathname.startsWith("/og/posters/daily/")) {
      res.setHeader("Content-Type", "image/svg+xml");
      return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1920"/>');
    }
    if (pathname === "/api/site/hot") return {
      computedAt: FIXTURE_AT, windowHours: 48,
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
    const highlight = cite("highlight", "新车上市");
    const gone = cite("gone", "已撤稿件", false);
    return {
      kind, key, issueNumber: 1, generatedAt: FIXTURE_AT, leadItemId: "lead", lead: { title: `${key} 头条`, leadParagraph: "" },
      highlights: [lead, gone, highlight], sections: [{ label: "要闻", items: [lead, gone, highlight, cite("third", "新工厂投产")] }],
      flashes: [], metrics: {}, readingMinutes: 1, mentions: [],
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
    await page.setViewportSize({ width: 375, height: 812 });
    for (const path of ["/daily/2026-10-03", "/weekly/2026-W40", "/monthly/2026-10"]) {
      if (path.startsWith("/daily")) {
        await visit(page, web.origin + "/daily/2026-10-04");
        await page.getByRole("navigation", { name: "最近的日报" }).getByRole("link").last().click();
        await page.waitForURL("**" + path);
        await page.getByRole("button", { name: "早报长图" }).click();
        const poster = page.getByRole("dialog", { name: "分享海报" });
        await expect(poster.getByRole("img")).toHaveAttribute("src", "/og/posters/daily/2026-10-03.png");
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
      computedAt: FIXTURE_AT, windowHours: 48,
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
