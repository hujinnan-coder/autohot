import assert from "node:assert/strict";
import { after, test } from "node:test";
import { runInNewContext } from "node:vm";
import { beijingDate, beijingTime } from "@aihot/contracts/time";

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

test("failed bookmark writes and damaged existing data do not report a successful toggle", async () => {
  const { state, values } = await reader();
  const item = { id: "new", title: "New", summary: null, sourceName: "", publishedAt: null, score: null, aiSelected: false };
  values.set(state.KEYS.starred, "damaged original data");
  assert.equal(state.toggleStar(item), false);
  assert.equal(values.get(state.KEYS.starred), "damaged original data");
  values.set(state.KEYS.starred, "[]");
  window.localStorage.setItem = () => { throw new Error("quota"); };
  assert.equal(state.toggleStar(item), false);
});

test("a failed read cannot turn an edit or import into a replacement of existing data", async () => {
  const { state, values } = await reader([{ id: "old", title: "Old" }]);
  values.set(state.KEYS.read, JSON.stringify(["read-before"]));
  const before = new Map(values);
  window.localStorage.getItem = () => { throw new Error("unavailable"); };
  const item = { id: "new", title: "New", summary: null, sourceName: "", publishedAt: null, score: null, aiSelected: false };
  assert.equal(state.toggleStar(item), false);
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
