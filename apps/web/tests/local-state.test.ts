import assert from "node:assert/strict";
import { after, test } from "node:test";
import { chromium, expect } from "@playwright/test";
import { NAV } from "@aihot/site";
import { MODULES } from "@aihot/site/modules";
import { fakeApi, feedItem, FIXTURE_AT, itemDetail, startWebServer, visit } from "./web-server.ts";
import { runInNewContext } from "node:vm";
import { beijingDate, beijingTime } from "@aihot/contracts/time";
import { timeAgo } from "../app/lib/format.ts";

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
after(() => {
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else Reflect.deleteProperty(globalThis, "window");
});

let instance = 0;
async function reader(starred: unknown[] = []) {
  const values = new Map([["aihot-starred-items", JSON.stringify(starred)]]);
  const session = new Map<string, string>();
  let denied = false;
  const makeStore = (map: Map<string, string>) => ({
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { if (denied) throw new Error("full"); map.set(key, value); },
    removeItem: (key: string) => { if (denied) throw new Error("full"); map.delete(key); },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: Object.assign(new EventTarget(), { localStorage: makeStore(values), sessionStorage: makeStore(session) }),
  });
  // Reopening the page starts with an empty snapshot cache.
  const state: typeof import("../app/lib/local-state.ts") = await import(`../app/lib/local-state.ts?test=${instance++}`);
  return { state, values, setDenied: (v: boolean) => { denied = v; } };
}

const displayDate = (value: string) => `${beijingDate(value)} ${beijingTime(value)}`;

test("import keeps bookmarks with invalid dates and persists displayable replacements", async () => {
  const invalid = ["broken", "", "999999-01-01", "+275760-09-13T00:00:00.000Z", null, 42, {}];
  const { state, values } = await reader();
  const before = Date.now();
  const report = state.importBundle(JSON.stringify({ version: 1, starred: invalid.map((date, i) => ({
    id: `import-${i}`, title: `Bookmark ${i}`, savedAt: date, publishedAt: date,
  })) }));
  assert.equal(report.starredAdded, invalid.length);
  const saved = JSON.parse(values.get(state.KEYS.starred)!);
  assert.equal(saved.length, invalid.length);
  for (const item of saved) {
    assert.equal(item.publishedAt, null);
    assert.ok(Date.parse(item.savedAt) >= before && Date.parse(item.savedAt) <= Date.now());
    assert.doesNotThrow(() => displayDate(item.savedAt));
  }
});

test("stored bookmarks with damaged dates remain readable, exportable and removable", async () => {
  const { state } = await reader([{ id: "stored", title: "Keep me", savedAt: "broken", publishedAt: "broken" }]);
  const starred = state.getStarred();
  assert.equal(starred.length, 1);
  assert.equal(starred[0]!.title, "Keep me");
  assert.equal(starred[0]!.publishedAt, null);
  assert.doesNotThrow(() => displayDate(starred[0]!.savedAt));
  assert.strictEqual(state.getStarred(), starred, "React snapshots must stay stable between changes");
  assert.deepEqual(state.exportBundle().starred, starred);
  state.removeStar("stored");
  assert.deepEqual(state.getStarred(), []);
});

test("valid dates are preserved and an import cannot replace an existing bookmark", async () => {
  const existing = { id: "valid", title: "Original", savedAt: "2026-09-29T08:30:00+08:00", publishedAt: "2026-09-28T23:00:00Z" };
  const { state } = await reader([existing]);
  const report = state.importBundle(JSON.stringify({ version: 1, starred: [{ ...existing, title: "Replacement", savedAt: "broken" }] }));
  assert.equal(report.starredAdded, 0);
  const [saved] = state.getStarred();
  assert.equal(saved!.title, existing.title);
  assert.equal(saved!.savedAt, existing.savedAt);
  assert.equal(saved!.publishedAt, existing.publishedAt);
});

// Failure cases before changing storage: another tab's writes must survive a cached-tab edit;
// unreadable bookmarks must not be overwritten and failed writes must not report success.
test("a cached tab merges newer saved bookmarks and read marks before writing", async () => {
  const { state, values } = await reader([{ id: "old", title: "Old" }]);
  state.getStarred();
  state.getReadIds();
  values.set(state.KEYS.starred, JSON.stringify([{ id: "other-tab", title: "Other tab" }, { id: "old", title: "Old" }]));
  values.set(state.KEYS.read, JSON.stringify(["other-tab"]));
  state.toggleStar({ id: "new", title: "New", summary: null, sourceName: "", publishedAt: null, score: null, aiSelected: false });
  state.markRead("new");
  assert.deepEqual(state.getStarred().map((s) => s.id), ["new", "other-tab", "old"]);
  assert.deepEqual(state.getReadIds(), ["new", "other-tab"]);
});

test("full bookmarks never evict an older entry and undo preserves order, dates and new additions", async () => {
  const original = Array.from({ length: 500 }, (_, i) => ({
    id: "item-" + i, title: "Story " + i, savedAt: new Date(1_700_000_000_000 - i * 1000).toISOString(),
  }));
  const { state, setDenied } = await reader(original);
  const full = state.getStarred();
  const next = { ...full[0]!, id: "next" };
  assert.equal(state.toggleStar(next), "full");
  assert.deepEqual(state.getStarred(), full);
  setDenied(true);
  assert.equal(state.removeStar("item-10"), null);
  setDenied(false);
  const removed = state.removeStar("item-10")!;
  assert.equal(state.getStarred().length, 499);
  assert.equal(state.toggleStar(next), "added");
  assert.equal(state.restoreStar(removed), "full");
  assert.equal(state.getStarred()[0]!.id, "next");
  state.removeStar("next");
  setDenied(true);
  assert.equal(state.restoreStar(removed), false);
  setDenied(false);
  assert.equal(state.restoreStar(removed), true);
  assert.deepEqual(state.getStarred(), full);
});

test("failed bookmark writes and damaged existing data do not report a successful toggle", async () => {
  const { state, values, setDenied } = await reader();
  const item = { id: "new", title: "New", summary: null, sourceName: "", publishedAt: null, score: null, aiSelected: false };
  values.set(state.KEYS.starred, "damaged original data");
  assert.equal(state.toggleStar(item), "failed");
  assert.equal(values.get(state.KEYS.starred), "damaged original data");
  values.delete(state.KEYS.starred);
  setDenied(true);
  assert.equal(state.toggleStar(item), "failed");
  assert.deepEqual(state.getStarred(), []);
  setDenied(false);
  assert.equal(state.toggleStar(item), "added");
  setDenied(true);
  assert.equal(state.toggleStar(item), "failed");
  assert.equal(state.getStarred()[0]?.id, item.id);
  setDenied(false);
  assert.equal(state.toggleStar(item), "removed");
});

test("relative time displays only completed minutes, hours and days", () => {
  const at = "2026-12-27T00:00:00.000Z";
  const ago = (seconds: number) => timeAgo(at, Date.parse(at) + seconds * 1000);
  assert.equal(ago(59.9), "刚刚");
  assert.equal(ago(119), "1 分钟前");
  assert.equal(ago(90 * 60), "1 小时前");
  assert.equal(ago(36 * 3600), "1 天前");
  assert.equal(ago(30 * 86400 - 1), "29 天前");
  assert.equal(ago(30 * 86400), null);
});

test("following distinguishes the brand limit, successful changes and denied saves", async () => {
  const { values, setDenied } = await reader();
  const { toggleFollow, FOLLOW_LIMIT } = await import("../../../modules/following/web/store.ts");
  const key = "autohot-following-topics";
  setDenied(true);
  assert.equal(await toggleFollow("byd"), "failed");
  assert.equal(values.has(key), false);
  setDenied(false);
  assert.equal(await toggleFollow("byd"), "followed");
  assert.deepEqual(JSON.parse(values.get(key)!), ["byd"]);
  const full = ["byd", ...Array.from({ length: FOLLOW_LIMIT - 1 }, (_, i) => `brand-${i}`)];
  values.set(key, JSON.stringify(full));
  assert.equal(await toggleFollow("geely", new Set([...full, "geely"])), "full");
  setDenied(true);
  assert.equal(await toggleFollow("byd"), "failed");
  assert.deepEqual(JSON.parse(values.get(key)!), full);
  setDenied(false);
  assert.equal(await toggleFollow("byd"), "unfollowed");
  assert.deepEqual(JSON.parse(values.get(key)!), full.slice(1));
});

test("a failed read cannot turn an edit or import into a replacement of existing data", async () => {
  const { state, values } = await reader([{ id: "old", title: "Old" }]);
  values.set(state.KEYS.read, JSON.stringify(["read-before"]));
  const before = new Map(values);
  window.localStorage.getItem = () => { throw new Error("unavailable"); };
  const item = { id: "new", title: "New", summary: null, sourceName: "", publishedAt: null, score: null, aiSelected: false };
  assert.equal(state.toggleStar(item), "failed");
  state.removeStar("old");
  state.markRead("new");
  assert.throws(() => state.importBundle(JSON.stringify({ version: 1, starred: [item] })));
  assert.deepEqual(values, before);
});

test("unreadable read marks survive opening an article and merging a backup", async () => {
  const { state, values } = await reader();
  values.set(state.KEYS.read, "corrupted");
  state.markRead("new");
  assert.equal(values.get(state.KEYS.read), "corrupted");
  const report = state.importBundle(JSON.stringify({ version: 1, starred: [{ id: "new", title: "New" }], read: ["old"] }));
  assert.equal(report.starredAdded, 1);
  assert.equal(report.readFailed, true);
  assert.equal(report.readAdded, 0);
  assert.equal(values.get(state.KEYS.read), "corrupted");
});

test("new read marks stay usable in this tab until valid stored marks return", async () => {
  const { state, values } = await reader();
  const stop = state.watchStarred(() => {});
  try {
    values.set(state.KEYS.read, "corrupted");
    for (const id of ["a", "b", "a"]) state.markRead(id);
    const snapshot = state.getReadIds();
    assert.deepEqual(snapshot, ["a", "b"]);
    assert.strictEqual(state.getReadIds(), snapshot);
    assert.equal(values.get(state.KEYS.read), "corrupted");

    values.set(state.KEYS.read, JSON.stringify(["other-tab"]));
    window.dispatchEvent(Object.assign(new Event("storage"), { key: state.KEYS.read }));
    assert.deepEqual(state.getReadIds(), ["other-tab"]);
    values.set(state.KEYS.read, "broken again");
    state.markRead("c");
    assert.deepEqual(state.getReadIds(), ["c"]);
    values.set(state.KEYS.read, JSON.stringify(["recovered"]));
    state.markRead("d");
    assert.deepEqual(JSON.parse(values.get(state.KEYS.read)!), ["d", "recovered"]);
  } finally { stop(); }
});

test("imports without new valid read marks neither write nor report failed read marks", async () => {
  const { state, values } = await reader();
  values.set(state.KEYS.read, "corrupted");
  const report = state.importBundle(JSON.stringify({ version: 1, theme: "light", read: [null, ""] }));
  assert.equal(report.readFailed, false);
  assert.equal(report.readSkipped, 2);
  assert.equal(values.get(state.KEYS.read), "corrupted");

  values.set(state.KEYS.read, '[ "seen" ]');
  const duplicate = state.importBundle(JSON.stringify({ version: 1, read: ["seen"] }));
  assert.equal(duplicate.readAdded, 0);
  assert.equal(duplicate.readFailed, false);
  assert.equal(values.get(state.KEYS.read), '[ "seen" ]');
});

test("a settings import leaves old bookmarks untouched and adding a bookmark preserves unrecognized entries", async () => {
  const existing = { id: "old", title: "Keep" };
  const partial = { id: "missing-title", summary: "Still recoverable" };
  const { state, values } = await reader([existing, partial]);
  const before = values.get(state.KEYS.starred);
  for (const starred of [[], [existing], [null]]) {
    state.importBundle(JSON.stringify({ version: 1, theme: "dark", starred }));
    assert.equal(values.get(state.KEYS.starred), before);
  }
  const report = state.importBundle(JSON.stringify({ version: 1, starred: [{ id: "new", title: "New" }] }));
  assert.equal(report.starredAdded, 1);
  assert.deepEqual(state.exportBundle().starred.map(s => s.id).sort(), ["new", "old"]);
  assert.deepEqual(JSON.parse(values.get(state.KEYS.starred)!).find((s: { id: string }) => s.id === partial.id), partial);
  state.removeStar("old");
  state.toggleStar({ id: "next", title: "Next", summary: null, sourceName: "", publishedAt: null, score: null, aiSelected: false });
  assert.deepEqual(JSON.parse(values.get(state.KEYS.starred)!).find((s: { id: string }) => s.id === partial.id), partial);

  values.set(state.KEYS.starred, "corrupted");
  assert.throws(() => state.importBundle(JSON.stringify({ version: 1, starred: [existing] })));
  assert.equal(values.get(state.KEYS.starred), "corrupted");
});

// Readers' browsers already keep their stars, read marks and settings under these names; a renamed key
// is an empty one for every existing reader. New keys may be added.
test("the storage keys readers already have data under keep their names", async () => {
  const { state } = await reader();
  const kept = {
    starred: "aihot-starred-items", read: "aihot-read-items", unreadOnly: "aihot-unread-only", theme: "aihot-theme", font: "aihot-font",
    changelogSeen: "aihot-changelog-seen-version", feedbackDraft: "aihot-feedback-draft-v1", recentSearches: "aihot-recent-searches",
  } as const;
  for (const [role, key] of Object.entries(kept)) {
    assert.equal(state.KEYS[role as keyof typeof kept], key, `readers' ${role} data is stored under ${key}; renaming the key loses it`);
  }
});

test("appearance startup applies a saved browser font before rendering and safely handles invalid storage", async () => {
  const { state } = await reader();
  for (const font of ["browser", "bad", null, "denied"]) {
    const attributes: Record<string, string> = {};
    runInNewContext(state.APPEARANCE_BOOT_SCRIPT, {
      localStorage: { getItem: (key: string) => { if (font === "denied") throw new Error("blocked"); return key === state.KEYS.font ? font : "dark"; } },
      window: { matchMedia: () => ({ matches: false }) },
      document: { documentElement: { setAttribute: (key: string, value: string) => { attributes[key] = value; } }, querySelectorAll: () => [] },
    });
    assert.equal(attributes["data-font"], font === "browser" ? "browser" : "system");
    assert.equal(attributes["data-theme"], font === "denied" ? "light" : "dark");
  }
});

test("font choices survive version-1 backups and denied writes without touching existing reader data", async () => {
  const { state, setDenied } = await reader();
  state.setFontPreference("browser");
  assert.equal(state.getFontPreference(), "browser");
  const backup = state.exportBundle();
  assert.equal(backup.version, 1);
  assert.equal(backup.font, "browser");
  state.setFontPreference(null);
  state.importBundle(JSON.stringify({ version: 1, starred: [], read: [], theme: "auto" }));
  assert.equal(state.getFontPreference(), null, "old backups remain valid");
  state.importBundle(JSON.stringify(backup));
  assert.equal(state.getFontPreference(), "browser");
  state.importBundle(JSON.stringify({ ...backup, font: "system" }));
  assert.equal(state.getFontPreference(), "browser", "merging does not overwrite the reader's choice");
  state.setFontPreference(null);
  setDenied(true);
  state.setFontPreference("browser");
  assert.equal(state.getFontPreference(), "browser", "a choice still works in this tab when persistence is blocked");
  state.setFontPreference(null);
  assert.equal(state.getFontPreference(), null);
  setDenied(false);
  assert.equal(state.importBundle(JSON.stringify(backup)).fontApplied, true);
  assert.equal(state.getFontPreference(), "browser");
});

test("theme changes and restoring the system setting remain effective in a tab when writes fail", async () => {
  const { state, setDenied, values } = await reader();
  state.setThemePreference("light");
  setDenied(true);
  state.setThemePreference("dark");
  assert.equal(state.getThemePreference(), "dark");
  assert.equal(state.exportBundle().theme, "dark");
  state.setThemePreference(null);
  assert.equal(state.getThemePreference(), null);
  assert.equal(values.get(state.KEYS.theme), "light");
  setDenied(false);
  const report = state.importBundle(JSON.stringify({ version: 1, theme: "dark" }));
  assert.equal(report.themeApplied, true);
  assert.equal(state.getThemePreference(), "dark");
});

test("event visits keep only the prior reading time and clear independently of bookmarks", async () => {
  const { state, values, setDenied } = await reader();
  assert.deepEqual(state.visitStory("event-a", 100), { previous: null, saved: true });
  assert.equal(state.visitStory("event-b", 200).previous, null);
  assert.equal(state.visitStory("event-a", 300).previous, 100);
  assert.equal(state.visitStory("event-a", 350, 250).previous, 300, "an older cached page cannot rewind progress");
  assert.equal(state.visitStory("event-b", 360, 280).previous, 200);
  assert.equal(state.visitStory("event-b", 370, 310).previous, 280, "unseen developments remain new even after a cache hit");
  setDenied(true);
  assert.deepEqual(state.visitStory("event-a", 400), { previous: 300, saved: false });
  assert.equal(state.clearStoryVisits(), false);
  setDenied(false);
  assert.equal(state.clearStoryVisits(), true);
  assert.ok(values.has(state.KEYS.starred));
  assert.equal(state.visitStory("event-a", 500).previous, null);
  values.set(state.KEYS.storyVisits, '[null, [1], ["event-a", "bad"]]');
  assert.equal(state.visitStory("event-a", 600).previous, null);
});

for (const phone of [false, true]) test(`local reader actions on ${phone ? "phone" : "desktop"}`, async t => {
  const options = { isMobile: phone, hasTouch: phone, viewport: phone ? { width: 390, height: 844 } : { width: 1366, height: 880 } };
  const company = { slug: "xiaomi", name: "小米汽车", group: "company", groupName: "品牌与公司", recent: 1, total: 1, poolTotal: 1, definition: "品牌动态" };
  const model = { ...company, slug: "xiaomi-su7", name: "小米 SU7", group: "model", groupName: "车型" };
  const others = Array.from({ length: 40 }, (_, i) => ({ ...company, slug: `brand-${i}`, name: `品牌${i}` }));
  const report = (n: number) => ({ id: "fixture-" + n, title: "测试报道 " + n });
  const ranges: number[] = [];
  const server = await startWebServer(fakeApi((url) => {
    if (url.pathname === "/api/site/topics") return {
      groups: [{ key: "company", name: "品牌与公司" }, { key: "model", name: "车型" }], topics: [...others, company, model],
    };
    if (url.pathname.startsWith("/api/site/topics/")) {
      const isModel = url.pathname.endsWith("/" + model.slug);
      return { topic: isModel ? model : company, brandTopic: isModel ? company : null, items: [], page: 1, pageCount: 1, pageSize: 40, modules: {} };
    }
    if (url.pathname === "/api/site/following/feed") {
      const pages = Number(url.searchParams.get("pages"));
      ranges.push(pages);
      return { items: Array.from({ length: 10 * pages }, (_, i) => feedItem(report(i + 1))), hasMore: pages < 3, served: 1 };
    }
    if (url.pathname === "/api/site/items/fixture-27") return itemDetail(report(27));
    if (url.pathname === "/api/site/items/availability") return { old0: { status: "unavailable" } };
  }));
  t.after(() => server.stop());
  const browser = await chromium.launch({ channel: "chromium" });
  t.after(() => browser.close());
  const withFollowing = MODULES.some(m => m.name === "following");

  await t.test("full and unwritable storage leave bookmarks unchanged, even an unavailable snapshot can be restored", async () => {
    const page = await browser.newPage(options);
    page.setDefaultTimeout(6000);
    const stars = Array.from({ length: 500 }, (_, i) => ({ id: "old" + i, title: "旧收藏 " + i, savedAt: FIXTURE_AT }));
    await visit(page, server.origin + "/tools");
    await page.evaluate(list => localStorage.setItem("aihot-starred-items", JSON.stringify(list)), stars);
    await visit(page, server.origin + "/items/fixture-27");
    const star = (phone ? page.getByRole("navigation", { name: "阅读工具" }) : page).getByRole("button", { name: "收藏", exact: true }).first();
    await star.click();
    await expect(star).toHaveAttribute("aria-pressed", "false");
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("aihot-starred-items")!)), stars);
    await page.getByRole("link", { name: "整理收藏" }).click();
    await expect(page.getByText(/这条内容已经下架/)).toBeVisible();
    await page.getByRole("button", { name: "取消收藏" }).first().click();
    await expect(page.getByText("旧收藏 0", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "撤销", exact: true }).click();
    await expect(page.getByText(/这条内容已经下架/)).toBeVisible();
    const restored = await page.evaluate(() => JSON.parse(localStorage.getItem("aihot-starred-items")!));
    assert.deepEqual(restored.map(({ id, title, savedAt }: typeof stars[number]) => ({ id, title, savedAt })), stars);

    await page.evaluate(() => localStorage.removeItem("aihot-starred-items"));
    await page.addInitScript(() => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (["aihot-starred-items", "autohot-following-topics"].includes(key)) throw new DOMException("QuotaExceededError");
        write.call(this, key, value);
      };
    });
    await visit(page, server.origin + "/items/fixture-27");
    await star.click();
    await expect(page.getByText(/收藏未更改/)).toBeVisible();
    await expect(star).toHaveAttribute("aria-pressed", "false");
    if (withFollowing) {
      await visit(page, server.origin + "/topics/xiaomi");
      await page.getByRole("button", { name: "关注小米汽车" }).click();
      await expect(page.getByText(/关注未更改/)).toBeVisible();
      await expect(page.getByRole("button", { name: "关注小米汽车" })).toHaveAttribute("aria-pressed", "false");
      await visit(page, server.origin + "/following");
      await page.getByRole("button", { name: "关注品牌0", exact: true }).click();
      await expect(page.getByText(/关注未更改/)).toBeVisible();
      await expect(page.getByText("0/20", { exact: true })).toBeVisible();
    }
    await page.close();
  });

  if (!withFollowing) return;
  await t.test("topic filters return with the directory and following restores the last range and article", async () => {
    const page = await browser.newPage(options);
    page.setDefaultTimeout(6000);
    await visit(page, server.origin + "/topics");
    const inactive = Array.from({ length: 20 }, (_, i) => "gone-" + i);
    await page.evaluate(list => localStorage.setItem("autohot-following-topics", JSON.stringify(list)), inactive);
    const group = page.getByRole("button", { name: "品牌与公司" });
    const query = page.getByLabel("查找主题");
    await group.click();
    await query.fill("小米");
    await page.locator('a[href="/topics/xiaomi"]').click();
    await page.getByRole("button", { name: "关注小米汽车" }).click();
    await page.getByRole("button", { name: "取消关注小米汽车" }).click();
    await expect(page.getByRole("button", { name: "关注小米汽车" })).toHaveAttribute("aria-pressed", "false");
    if (phone) await page.getByRole("button", { name: "品牌与车型", exact: true }).click();
    else if (NAV.hidden.includes("/topics")) await page.goBack();
    else await page.getByRole("link", { name: /返回品牌与车型/ }).click();
    await expect(query).toHaveValue("小米");
    await expect(group).toHaveAttribute("aria-pressed", "true");
    await query.fill("品牌");
    const farCard = page.locator('a[href="/topics/brand-39"]');
    await farCard.click();
    await page.waitForURL("**/topics/brand-39");
    await page.goBack();
    await expect(farCard).toBeInViewport();

    await visit(page, server.origin + "/topics");
    await expect(query).toHaveValue("");
    await expect(page.getByRole("button", { name: "全部", exact: true })).toHaveAttribute("aria-pressed", "true");
    await visit(page, server.origin + "/following");
    await expect(page.getByText("0/20", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "关注品牌0", exact: true }).click();
    await expect(page.getByText("1/20", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "取消关注品牌0", exact: true }).click();
    await expect(page.getByText("0/20", { exact: true })).toBeVisible();
    await visit(page, server.origin + "/topics/xiaomi-su7");
    await page.getByText(/关注所属品牌 · 小米汽车/).click();
    await expect(page.getByRole("button", { name: "取消关注所属品牌 · 小米汽车" })).toHaveAttribute("aria-pressed", "true");
    await visit(page, server.origin + "/following");
    await expect(page.getByText("1/20", { exact: true })).toBeVisible();
    await page.getByText("暂不可用 · 20").click();
    await page.getByRole("button", { name: "移除gone-0", exact: true }).click();
    await page.getByText("暂不可用 · 19").click();
    await page.getByRole("button", { name: "加载更多" }).click();
    await page.getByRole("button", { name: "加载更多" }).click();
    const last = page.locator('a[href="/items/fixture-27"]').first();
    await last.click();
    await page.waitForURL("**/items/fixture-27");
    await expect(page.getByRole("heading", { name: report(27).title })).toBeVisible();
    await page.goBack();
    await expect(last).toBeInViewport();
    assert.equal(ranges.at(-1), 3);
    await page.getByRole("button", { name: "取消关注小米汽车" }).click();
    await page.getByLabel("搜索品牌").fill("小米");
    await page.getByRole("button", { name: "关注小米汽车" }).click();
    await expect(page.locator('a[href="/items/fixture-1"]').first()).toBeVisible();
    assert.equal(ranges.at(-1), 1, "editing the same set of brands is not a history return");

    const nineteen = [...others.slice(0, 19).map(t => t.slug), "gone"];
    await page.evaluate(list => localStorage.setItem("autohot-following-topics", JSON.stringify(list)), nineteen);
    await visit(page, server.origin + "/following");
    await expect(page.getByText("19/20", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "关注小米汽车" }).click();
    await expect(page.getByText("20/20", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "关注品牌19", exact: true }).click();
    await expect(page.getByText(/已关注 20 个品牌/)).toBeVisible();
    await page.route("**/api/site/topics", route => route.fulfill({ status: 503 }));
    await visit(page, server.origin + "/following");
    await expect(page.getByRole("button", { name: "重新加载" })).toBeVisible();
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("autohot-following-topics")!)), [...nineteen, "xiaomi"]);
    await page.unroute("**/api/site/topics");
    await page.getByRole("button", { name: "重新加载" }).click();
    await expect(page.getByText("20/20", { exact: true })).toBeVisible();
    await page.close();
  });

  await t.test("a bookmark-free backup restores read marks, fonts and followed brands in a fresh browser", async () => {
    const page = await browser.newPage(options);
    page.setDefaultTimeout(6000);
    await visit(page, server.origin + "/items/fixture-27");
    await expect.poll(() => page.evaluate(() => localStorage.getItem("aihot-read-items"))).toContain("fixture-27");
    await visit(page, server.origin + "/tools");
    await page.getByLabel("字体", { exact: true }).selectOption("browser");
    await page.getByRole(phone ? "main" : "complementary").getByRole("link", { name: "本机数据与备份" }).click();
    const download = page.getByRole("button", { name: "导出", exact: true });
    await expect(download).toBeVisible();
    if (!phone) {
      const current = page.getByRole("navigation", { name: "主导航" }).locator('[aria-current="page"]');
      await expect(current).toHaveText("本机数据与备份");
      await page.reload();
      await expect(current).toHaveText("本机数据与备份");
      await page.getByRole("link", { name: "收藏", exact: true }).click();
      await expect(current).toHaveText("收藏");
    }
    await visit(page, server.origin + "/topics/xiaomi");
    await page.getByRole("button", { name: "关注小米汽车" }).click();
    await visit(page, server.origin + "/starred");
    const [file] = await Promise.all([page.waitForEvent("download"), download.click()]);
    const other = await browser.newPage(options);
    await visit(other, server.origin + "/starred");
    await expect(other.getByRole("button", { name: "导出", exact: true })).toHaveCount(0);
    await other.getByLabel("选择本机备份文件").setInputFiles(await file.path());
    await expect(other.getByText(/新增品牌关注 1 条/)).toBeVisible();
    assert.deepEqual(await other.evaluate(() => [
      localStorage.getItem("aihot-starred-items"), localStorage.getItem("aihot-read-items"),
      localStorage.getItem("aihot-font"), localStorage.getItem("autohot-following-topics"),
    ]), [null, '["fixture-27"]', "browser", '["xiaomi"]']);
    await page.close();
    await other.close();
  });
});

test("full storage keeps successful reads in this tab and persists them when space returns", async () => {
  const { state, values } = await reader();
  values.set(state.KEYS.read, JSON.stringify(["prior"]));
  const write = window.localStorage.setItem;
  window.localStorage.setItem = () => { throw new Error("quota"); };
  state.markRead("first");
  state.markRead("second");
  assert.deepEqual(state.getReadIds(), ["second", "first", "prior"]);
  assert.equal(values.get(state.KEYS.read), '["prior"]');
  window.localStorage.setItem = write;
  state.markRead("third");
  assert.deepEqual(JSON.parse(values.get(state.KEYS.read)!), ["third", "second", "first", "prior"]);
});
