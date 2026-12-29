// Run after `npm run build -w @aihot/web`. Real production server/router, synthetic HTTP API only.
// Failure cases: the masthead numbering the newest of 405 issues 400 (the navigation index's length); an
// issue older than the index losing its number; the calendar marking that issue as not published; the
// daily archive counting 400 issues beside a masthead that numbers 405; the entry of a kind answering with
// the newest issue under a second address, or the way from it to the issue kept in a cache past the night
// the next one comes out.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, expect } from "@playwright/test";
import type { ReportDetail, ReportKind, ReportNavigationEntry } from "@aihot/contracts/site";
import { isoWeekLabel } from "@aihot/contracts/time";
import { chipLabel, issueNumber, neighbourLabel, periodGrid } from "../app/features/report/format.ts";
import { fakeApi, itemDetail, startWebServer, visit, type WebServer } from "./web-server.ts";

const kinds: ReportKind[] = ["daily", "weekly", "monthly"];
const keys = Object.fromEntries(kinds.map((kind) => [kind, Array.from({ length: 405 }, (_, i) => {
  if (kind === "monthly") return new Date(Date.UTC(2020, i, 1)).toISOString().slice(0, 7);
  const day = new Date(Date.UTC(2020, 0, 6 + i * (kind === "weekly" ? 7 : 1))).toISOString().slice(0, 10);
  return kind === "weekly" ? isoWeekLabel(day) : day;
})])) as Record<ReportKind, string[]>;
/** The navigation as the api sends it: the newest 400 issues, each with its number in the whole series. */
const index = (kind: ReportKind): ReportNavigationEntry[] => keys[kind].map((key, i) => ({ key, issueNumber: i + 1, title: `第${i + 1}期` })).reverse().slice(0, 400);
/** Whether the api has an issue to answer with: a test of the site before its first one puts them away. */
let published = true;
function report(kind: ReportKind, key: string): ReportDetail {
  return {
    kind, key, issueNumber: keys[kind].indexOf(key) + 1, title: "测试刊物", generatedAt: "2020-01-02T00:00:00Z",
    lead: null, leadItemId: null, overview: null, highlights: [], sections: [], flashes: [], cover: null, metrics: {}, readingMinutes: 1, prev: null, next: null, mentions: [],
  };
}
let web: WebServer;
const api = fakeApi((url) => {
  const path = url.pathname;
  if (path === "/api/site/reports/daily") return { kind: "daily", items: index("daily").map((entry) => ({ ...entry, count: 1 })) };
  const match = /^\/api\/site\/reports\/(daily|weekly|monthly)\/(.+)$/.exec(path);
  if (match) {
    const kind = match[1] as ReportKind;
    const key = match[2]!;
    if (key === "latest-page") return { index: published ? index(kind) : [], report: published ? report(kind, keys[kind].at(-1)!) : null };
    if (key.startsWith("navigation/")) return { items: index(kind) };
    if (keys[kind].includes(key)) return report(kind, key);
  }
});

before(async () => { web = await startWebServer(api); });
after(() => web.stop());

/** The masthead's visible text (the archive's has the same frame). */
function masthead(html: string): string {
  const header = /<header class="pt-5 lg:pt-0[^"]*">([\s\S]*?)<\/header>/.exec(html);
  assert.ok(header, "the report masthead is rendered");
  return header[1]!.replace(/<[^>]+>/g, "");
}

for (const kind of kinds) {
  test(`the ${kind} masthead numbers the newest of 405 issues 405, not the navigation's 400`, async () => {
    const response = await fetch(`${web.origin}/${kind}`);
    assert.equal(response.status, 200, web.logs());
    const visible = masthead(await response.text());
    assert.match(visible, /第\s*405\s*期/);
    assert.doesNotMatch(visible, /第\s*400\s*期/);
  });

  test(`the oldest ${kind} issue, outside the navigation, keeps its number`, async () => {
    const first = keys[kind][0]!;
    assert.ok(!index(kind).some((entry) => entry.key === first));
    const response = await fetch(`${web.origin}/${kind}/${first}`);
    assert.equal(response.status, 200, web.logs());
    assert.match(masthead(await response.text()), /第\s*1\s*期/);
  });

  test(`the ${kind} calendar labels this issue with its own number and makes up none for others`, () => {
    const first = keys[kind][0]!;
    const { cells } = periodGrid(kind, first, index(kind), 1);
    const current = cells.find((cell) => cell.key === first)!;
    assert.equal(current.state, "current");
    assert.match(current.label, /第 1 期/);
    const unlisted = cells.find((cell) => cell.key === keys[kind][1])!;
    assert.doesNotMatch(unlisted.label, /第 \d+ 期/, "an issue the navigation does not list gets no number");
    assert.equal(issueNumber(index(kind), keys[kind].at(-1)!), 405);
    const stale = periodGrid(kind, first, [{ key: first, issueNumber: 9 }], 10);
    assert.match(stale.cells.find((cell) => cell.key === first)!.label, /第 10 期/, "the report's own number wins over an older navigation");
  });
}

test("the weekly calendar keeps valid issues when the final Sunday falls beyond year 9999", () => {
  const { cells } = periodGrid("weekly", "9999-W01", [
    { key: "9999-W52", issueNumber: 52 }, { key: "9999-W51", issueNumber: 51 },
  ], 1);
  assert.equal(cells.find(c => c.key === "9999-W01")?.state, "current");
  assert.equal(cells.find(c => c.key === "9999-W51")?.state, "issue");
  assert.ok(!cells.some(c => c.key === "9999-W52"));
  const ordinary = periodGrid("weekly", "2026-W53", [], 53);
  assert.match(ordinary.cells.find(c => c.state === "current")!.label, /12\.28—01\.03/);
});

test("the daily calendar uses the actual weekday and leap year for zero-padded years", () => {
  for (const [key, weekday] of [["0099-02-01", "日"], ["0000-02-29", "二"]] as const) {
    const { heads, cells, columns } = periodGrid("daily", key, [], 1);
    const current = cells.findIndex(c => c.key === key && c.state === "current");
    assert.ok(current >= 0, key);
    assert.equal(heads![current % columns], weekday, key);
  }
});

test("the daily archive counts every issue, as the masthead numbers them", async () => {
  const response = await fetch(`${web.origin}/daily/archive`);
  assert.equal(response.status, 200, web.logs());
  assert.match(masthead(await response.text()), /共\s*405\s*期/);
});

test("the newest issue is reached at its own address, and the way there is left out of every cache", async () => {
  for (const kind of kinds) {
    const own = `/${kind}/${keys[kind].at(-1)}`;
    const way = await fetch(`${web.origin}/${kind}`, { redirect: "manual" });
    assert.equal(way.status, 301, kind);
    assert.equal(way.headers.get("location"), own);
    // A cached answer would keep naming today's issue after tomorrow's is out.
    assert.match(way.headers.get("cache-control") ?? "", /no-store/, kind);
    for (const source of ["glama", "github", "mcptry", "pages"]) {
      const link = await fetch(`${web.origin}/${kind}?utm_source=${source}&token=private`, { redirect: "manual" });
      assert.equal(link.headers.get("location"), `${own}?utm_source=${source}`);
      assert.match(link.headers.get("cache-control") ?? "", /no-store/);
    }
    for (const invalid of ["glama&utm_source=pages", "other", "github%26token%3Dprivate"]) {
      const link = await fetch(`${web.origin}/${kind}?utm_source=${invalid}`, { redirect: "manual" });
      assert.equal(link.headers.get("location"), own);
    }
    const page = await fetch(`${web.origin}/${kind}?utm_source=glama`);
    assert.ok(page.redirected, `${kind}: the reader is sent on`);
    assert.equal(new URL(page.url).pathname, own);
    const tag = /<link[^>]*rel="canonical"[^>]*>/.exec(await page.text())?.[0];
    assert.match(tag ?? "", new RegExp(`href="${web.origin}${own}"`), `${kind}: the issue is its own canonical`);
  }
});

test("before the first issue, a kind's entry answers with its empty page", async () => {
  published = false;
  try {
    for (const kind of kinds) {
      const response = await fetch(`${web.origin}/${kind}`, { redirect: "manual" });
      assert.equal(response.status, 200, `${kind}: ${web.logs()}`);
      const html = await response.text();
      assert.match(html, /还没有发布/, kind);
      assert.match(/<link[^>]*rel="canonical"[^>]*>/.exec(html)?.[0] ?? "", new RegExp(`href="${web.origin}/${kind}"`));
    }
  } finally {
    published = true;
  }
});

test("phone readers can open older weekly and monthly issues in batches", async () => {
  const browser = await chromium.launch({ channel: "chromium" });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    for (const kind of ["weekly", "monthly"] as const) {
      await visit(page, `${web.origin}/${kind}`);
      const more = page.getByRole("button", { name: "再看 12 期" });
      const next = index(kind)[13]!;
      const nextLink = page.getByRole("link", { name: new RegExp(`${next.key}.*${next.title}`) });
      await expect(nextLink).toHaveCount(0);
      await expect(more).toHaveAttribute("aria-expanded", "false");
      await more.click();
      await expect(more).toHaveAttribute("aria-expanded", "true");
      await expect(nextLink).toBeVisible();
      await nextLink.click();
      await expect(page).toHaveURL(`${web.origin}/${kind}/${next.key}`);
      await expect(more).toHaveAttribute("aria-expanded", "false");
    }
    await visit(page, `${web.origin}/daily`);
    await expect(page.getByRole("button", { name: "再看 12 期" })).toHaveCount(0);
  } finally {
    await browser.close();
  }
});

test("a daily opens its other coverage in place and links the other source's report", async () => {
  const key = keys.daily.at(-1)!;
  const issue = report("daily", key);
  const cite = { itemId: "lead", title: "日报头条", summary: "报道摘要", sourceName: "头条来源", sourceUrl: "https://example.org/lead", sourceIconUrl: null, available: true, publishedAt: issue.generatedAt, firstParty: false, storyId: "covered", otherSources: 1 };
  let reads = 0;
  const api = fakeApi(({ pathname }) => {
    if (pathname === `/api/site/reports/daily/${key}`) return { ...issue, leadItemId: cite.itemId, sections: [{ label: "要闻", summary: null, items: [cite] }] };
    if (pathname === `/api/site/reports/daily/navigation/${key}`) return { items: index("daily") };
    if (pathname === "/api/site/items/other") return itemDetail({ id: "other", title: "另一篇报道" });
    if (pathname === "/api/site/stories/covered") {
      reads++;
      return { timeline: [{ id: "lead", title: cite.title, source: { name: cite.sourceName } }, { id: "other", title: "另一篇报道", source: { name: "另一家媒体" } }] };
    }
  });
  const browser = await chromium.launch({ channel: "chromium" });
  let server: WebServer | undefined;
  try {
    server = await startWebServer(api);
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const path = `${server.origin}/daily/${key}`;
    await visit(page, path);
    const coverage = page.getByRole("button", { name: "另外 1 家也报道了" });
    assert.equal(reads, 0);
    await coverage.click();
    const other = page.getByRole("link", { name: "另一篇报道" });
    await expect(other).toBeVisible();
    await expect(page.getByText("另一家媒体", { exact: true })).toBeVisible();
    await expect(page).toHaveURL(path);
    await coverage.click();
    await expect(other).toHaveCount(0);
    await coverage.click();
    await other.click();
    await expect(page).toHaveURL(`${server.origin}/items/other`);
    assert.equal(reads, 1);
  } finally {
    await browser.close();
    await server?.stop();
  }
});

// On 2 January 2027 the chip for the 31 December issue read "12月31日" and the 1 January issue's "前一日"
// link "前一日 · 12月31日": both read as 2027's (KKKKhazix/AIHOT#274).
test("a day of another Beijing year carries its year in the phone chip and the prev/next links", () => {
  const days = [{ key: "2026-12-31", issueNumber: 400, title: "第400期" }, { key: "2027-01-01", issueNumber: 401, title: "第401期" }];
  assert.equal(chipLabel("daily", "2027-01-02", days, "2027-01-02"), "今天");
  assert.equal(chipLabel("daily", "2027-01-01", days, "2027-01-02"), "1月1日");
  assert.equal(chipLabel("daily", "2026-12-31", days, "2027-01-02"), "2026年12月31日");
  const endOfYear = Date.parse("2026-12-31T23:30:00+08:00");
  assert.equal(neighbourLabel("daily", "2026-12-30", "prev", endOfYear), "前一日 · 12月30日");
  assert.equal(neighbourLabel("daily", "2027-01-01", "prev", endOfYear), "前一日 · 2027年1月1日");
  const newYear = Date.parse("2027-01-01T08:00:00+08:00");
  assert.equal(neighbourLabel("daily", "2026-12-31", "prev", newYear), "前一日 · 2026年12月31日");
  assert.equal(neighbourLabel("daily", "2027-01-02", "next", newYear), "后一日 · 1月2日");
});
