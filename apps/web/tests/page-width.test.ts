// Failures: an unbroken URL in a report's lead widened the phone layout and pushed the fifth tab off
// screen; an open "另外 N 家也报道了" took its longest title's width and scrolled a narrow desktop window
// sideways (2026-10-16). Pages must fit the window at phone (393), narrow-phone (320) and wide-phone
// widths (466, an iPhone Duo's cover screen; 626, its inner screen upright, which reads the phone shell),
// unfolded foldables (669 upright; 711 for an Android foldable, 744 a Mate XT 2 unfolded and an iPad
// mini, 780 a Mate X8 and 790 a Xiaomi 18 Fold's inner screens, 805 a Mate X7 and 861 a Pura X Max held
// sideways, which read the desktop pages beside the rail) and full-sidebar (941; 1116, a wide window)
// widths.
// Narrow desktops read in one column (2026-10-30): what a side column holds there (an article's reason,
// topics, original and outline; the switch between reports) must stay within reach.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, webkit, expect, type Browser, type Page } from "@playwright/test";
import type { ReportDetail, ReportKind } from "@aihot/contracts/site";
import { FIXTURE_AT as at, fakeApi, feedItem, firefoxOrSkip, itemDetail, startWebServer, visit, type WebServer } from "./web-server.ts";

const longText = "查看完整说明 https://example.org/announcements/" + "a".repeat(100) + "。";
const longTitle = "一条很长的标题".repeat(30);
const keys = { daily: "2026-10-15", weekly: "2026-W42", monthly: "2026-10" };
const groupCard = { key: "g1", anchorAt: at, item: feedItem({ id: "rep-1", title: "代表文章", cover: { url: "https://example.org/cover.jpg" } }), group: { factId: "f1", additionalSourceCount: 1, reportCount: 2, memberIds: ["rep-1"] } };
const outline = Array.from({ length: 4 }, (_, i) => ({ id: `part-${i}`, level: 2, text: `第${i + 1}部分` }));
const article = itemDetail({
  id: "fit", title: "宽度检查文章", topics: [{ slug: "fixture-topic", name: "固定主题" }], outline,
  body: { zh: outline.map((o) => `<h2 id="${o.id}">${o.text}</h2><p>${"固定正文。".repeat(40)}</p>`).join(""), original: null, zhKind: "original", complete: true },
});

const api = fakeApi((url) => {
  const path = url.pathname;
  if (path === "/api/site/items/fit") return article;
  if (path === "/api/site/topics") return { groups: [], topics: [] };
  if (path === "/api/site/hot") return { computedAt: at, windowHours: 24, entries: [] };
  if (path === "/api/site/timeline") return { filters: { channel: "all", category: null, tag: null }, cards: [groupCard], nextCursor: null, hot: null, dayCounts: { "2026-10-04": 1 } };
  if (path === "/api/site/groups/f1/reports") {
    return { factId: "f1", reports: [
      { id: "rep-1", title: "代表文章", source: { name: "Fixture" }, timelineAt: at, originalUrl: "https://example.org/1" },
      { id: "other-2", title: longTitle, source: { name: "Fixture" }, timelineAt: at, originalUrl: "https://example.org/2" },
    ] };
  }
  if (path === "/api/site/pool") return { filters: { channel: "all", category: null, tag: null, q: null, tab: "time" }, items: [feedItem({ id: "all-1", title: "全部动态里的一篇" })], page: 1, pageCount: 1, total: 1, todayCount: 0, freshness: at };
  const match = /^\/api\/site\/reports\/(daily|weekly|monthly)\/(.+)$/.exec(path);
  if (match) {
    const kind = match[1] as ReportKind;
    const report: ReportDetail = {
      kind, key: keys[kind], issueNumber: 1, title: "报告宽度", generatedAt: "2026-10-15T00:00:00Z",
      lead: { title: "今日头条", leadParagraph: longText }, leadItemId: "fixture", overview: longText,
      highlights: [], sections: [{ label: "动态", summary: null, items: [{ itemId: "fixture", title: "今日头条", summary: longText, sourceName: "Fixture", sourceUrl: "https://example.org/article", sourceIconUrl: null, firstParty: true, publishedAt: null, available: true }] }],
      flashes: [], cover: null, metrics: {}, readingMinutes: 1, prev: null, next: null, mentions: [],
    };
    const index = [{ key: report.key, issueNumber: 1 }];
    // The entry (/daily) sends the reader on, so the issue's own address and its navigation are asked for too.
    if (match[2] === "latest-page") return { index, report };
    if (match[2] === report.key) return report;
    if (match[2]?.startsWith("navigation/")) return { items: index };
  }
  if (path === "/api/site/changelog") return {
    latestVersion: "2026-10-04T09:00",
    releases: [
      { date: "2026-10-04", time: "09:00", kind: "更新", title: "十月更新", body: ["- 一条更新"] },
      { date: "2026-10-04", time: "08:00", kind: "优化", title: "十月优化", body: ["一条优化。"] },
      { date: "2026-06-01", time: "10:00", kind: "更新", title: "六月更新", body: ["一条更新。"] },
      { date: "2026-01-15", time: "10:00", kind: "公告", title: "一月公告", body: ["一条公告。"] },
    ],
  };
});
let web: WebServer;
let chrome: Browser;
let safari: Browser;
before(async () => {
  web = await startWebServer(api);
  chrome = await chromium.launch({ channel: "chromium" });
  safari = await webkit.launch();
});
after(async () => { await chrome?.close(); await safari?.close(); await web?.stop(); });

/** The page names itself with one heading on every screen: a phone hears it (it takes no room), a desktop sets it above the content. */
async function oneHeading(page: Page, name: string) {
  const heading = page.getByRole("heading", { level: 1 });
  await expect(heading).toHaveCount(1);
  await expect(heading).toHaveText(name);
  await expect(heading).toBeVisible();
}

/** Each page with what widened it: a report's long lead, and the home list with its reading group open. */
const PAGES: Array<{ path: string; ready: (page: Page, width: number) => Promise<void> }> = [
  ...["daily", "weekly", "monthly"].map((kind) => ({
    path: `/${kind}`,
    ready: async (page: Page) => {
      await expect(page.getByRole("heading", { name: "今日头条", exact: true })).toBeVisible();
      await expect(page.getByRole("link", { name: "周报", exact: true }).filter({ visible: true })).toBeVisible();
    },
  })),
  {
    path: "/all",
    ready: async (page: Page) => { await oneHeading(page, "全部"); },
  },
  {
    path: "/items/fit",
    ready: async (page: Page) => {
      await expect(page.getByText("固定推荐理由", { exact: true }).filter({ visible: true })).toBeVisible();
      await expect(page.getByRole("link", { name: "固定主题" }).filter({ visible: true })).toBeVisible();
      await expect(page.getByRole("link", { name: /原文/ }).filter({ visible: true }).first()).toBeVisible();
      await page.getByRole("button", { name: "目录", exact: true }).filter({ visible: true }).click();
      await expect(page.getByRole("dialog", { name: "目录" }).getByRole("link", { name: "第4部分" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog", { name: "目录" })).toBeHidden();
    },
  },
  {
    path: "/changelog",
    ready: async (page: Page, width: number) => {
      await expect(page.getByRole("heading", { name: "更新日志", exact: true }).filter({ visible: true })).toBeVisible();
      // The side column's two indexes come along as one row below its width.
      if (width >= 1176) return;
      await page.getByRole("combobox", { name: "跳到月份" }).selectOption("2026-01-15");
      await expect(page.locator("#d-2026-01-15")).toBeInViewport();
      await page.getByRole("group", { name: "按类型看" }).filter({ visible: true }).getByRole("button", { name: /优化/ }).click();
      await expect(page.getByRole("heading", { name: "十月优化", exact: true })).toBeVisible();
      await expect(page.getByRole("heading", { name: "六月更新", exact: true })).toHaveCount(0);
    },
  },
  {
    path: "/",
    ready: async (page: Page, width: number) => {
      await oneHeading(page, "精选");
      // Desktop opens the group in place; phones open it in a sheet.
      // Desktop opens the group in place; phones open it in a sheet.
      if (width < 700) return expect(page.getByRole("link", { name: "代表文章", exact: true })).toBeVisible();
      await page.getByRole("button", { name: "另外 1 家也报道了" }).filter({ visible: true }).click();
      await expect(page.getByRole("link", { name: longTitle })).toBeVisible();
    },
  },
];

/**
 * What reaches past the screen's right edge: the page's own scrolling width (overflowing text), and boxes
 * drawn past it outside the ones that scroll or clip their content sideways.
 */
function pastEdge(width: number): string[] {
  const clipped = (el: Element) => {
    for (let box = el.parentElement; box; box = box.parentElement) if (getComputedStyle(box).overflowX !== "visible") return true;
    return false;
  };
  const page = document.documentElement.scrollWidth;
  return [
    ...(page > width + 1 ? [`the page scrolls to ${page}px`] : []),
    ...[...document.body.querySelectorAll("*")].flatMap((el) => {
      const box = el.getBoundingClientRect();
      return box.width > 0 && box.right > width + 1 && !clipped(el) ? [`${el.tagName.toLowerCase()} "${el.textContent!.slice(0, 20)}" ends at ${Math.round(box.right)}px`] : [];
    }),
  ];
}

const WIDTHS = [320, 393, 466, 626, 669, 711, 744, 780, 790, 805, 861, 941, 1116];
const FITS = `pages stay within the screen at ${WIDTHS.slice(0, -1).join(", ")} and ${WIDTHS.at(-1)} pixels`;
/** Every page at every width on `browser`; `emulatesPhones`: whether a narrow window gets a phone's browser or only its width. */
async function fits(browser: Browser, emulatesPhones: boolean) {
  for (const width of WIDTHS) {
    const context = await browser.newContext({ viewport: { width, height: 873 }, ...(emulatesPhones ? { isMobile: width < 941 } : {}), reducedMotion: "reduce" });
    try {
      const page = await context.newPage();
      for (const { path, ready } of PAGES) {
        await visit(page, web.origin + path);
        await ready(page, width);
        assert.deepEqual(await page.evaluate(pastEdge, width), [], `${path} at ${width}px`);
      }
    } finally { await context.close(); }
  }
}
for (const engine of ["Chromium", "WebKit"] as const) test(`${engine}: ${FITS}`, async () => fits(engine === "Chromium" ? chrome : safari, true));
// Firefox has no mobile emulation in Playwright: there a phone is only a narrow window.
test(`Firefox: ${FITS}`, async (t) => {
  const fox = await firefoxOrSkip(t);
  // Where Firefox did not open, the test has been skipped.
  if (!fox) return;
  try { await fits(fox, false); } finally { await fox.close(); }
});

test("a responsive ranking has one main heading, even on an empty filtered board", async () => {
  const page = await chrome.newPage();
  try {
    for (const width of [393, 1116]) {
      await page.setViewportSize({ width, height: 873 });
      for (const path of ["/hot", "/hot?tab=rising", "/tools"]) {
        await visit(page, web.origin + path);
        await expect(page.locator("h1")).toHaveCount(1);
        await expect(page.getByRole("heading", { level: 1 })).toHaveAccessibleName(
          path === "/tools" ? /更多/ : path === "/hot" ? /热点榜/ : /快速上升/,
        );
        if (path.includes("?")) await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
      }
    }
  } finally { await page.close(); }
});
