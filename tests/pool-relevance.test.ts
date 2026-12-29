// Relevance rewrites must keep every term mandatory across direct/body fields, retain the
// title and whole-company boosts, deduplicate company/text matches, and preserve filters,
// release scope, literal LIKE characters, tie ordering and empty-page totals.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { loadPool, publicMatchCondition, searchTerms } from "@aihot/backend/publication/pool";
import { v1Items } from "@aihot/backend/publication/v1";

const T = `relevance-${tag()}`;
const now = new Date("2026-01-01T12:00:00Z");
const id = (suffix: string) => `${T}-${suffix}`;
const query = (q: string) => ({ channel: "all" as const, category: null, tag: null, tab: "relevance" as const, q, now });
after(closeDb);
before(async () => {
  await sql`INSERT INTO sources (id, name, kind, tier) VALUES (${T}, ${T}, 'rss', 'T1')`;
});

async function add(suffix: string, direct: string, body: string, options: {
  title?: string; age?: number; channel?: "news" | "x"; category?: "new-car" | "company"; tags?: string[];
  visibility?: string; eligible?: boolean; future?: boolean; noSearchRow?: boolean;
} = {}) {
  const at = new Date(+now - (options.age ?? 60) * 1000);
  await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at)
    VALUES (${id(suffix)}, ${T}, ${id(suffix)}, ${`https://example.org/${id(suffix)}`}, ${options.title ?? "neutral"}, ${at}, ${at})`;
  await sql`INSERT INTO publications (article_id, title, source_id, channel, category, tags, url, discovered_at, timeline_at, sort_at,
    selected, eligible, visibility, visible_after, search_text)
    VALUES (${id(suffix)}, ${options.title ?? "neutral"}, ${T}, ${options.channel ?? "news"}, ${options.category ?? "new-car"}, ${options.tags ?? []},
      ${`https://example.org/${id(suffix)}`}, ${at}, ${at}, ${at}, ${options.future ?? false}, ${options.eligible ?? true},
      ${options.visibility ?? "public"}, ${options.future ? new Date(+now + 60_000) : at}, ${direct})`;
  if (!options.noSearchRow) await sql`INSERT INTO pool_search (article_id, direct, body) VALUES (${id(suffix)}, ${direct}, ${body})`;
}

test("short and multi-term relevance keep cross-field AND and deterministic score ties", async () => {
  await add("title", "zx qy", "zx qy", { title: "ZX QY", age: 100 });
  await add("cross-a", "zx", "qy", { age: 50 });
  await add("cross-z", "zx", "qy", { age: 50 });
  await add("body", "", "zx qy", { age: 1 });
  await add("partial", "zx", "zx", { age: 10 });
  await add("withdrawn", "zx qy", "zx qy", { visibility: "withdrawn" });
  await add("future", "zx qy", "zx qy", { future: true });
  await add("ineligible", "zx qy", "zx qy", { eligible: false });
  const multi = await loadPool(query("zx qy"));
  assert.deepEqual(multi.items.map(item => item.id), ["title", "cross-z", "cross-a", "body"].map(id));
  assert.equal(multi.total, 4);
  const single = await loadPool(query("zx"));
  assert.deepEqual(single.items.map(item => item.id), ["title", "partial", "cross-z", "cross-a", "body"].map(id));
  const beyond = await loadPool({ ...query("zx qy"), page: 2 });
  assert.deepEqual([beyond.items, beyond.total, beyond.pageCount], [[], 4, 1]);
});

test("company relevance retains tag-only candidates, boosts and unique totals", async () => {
  await add("company-both", "tesla", "tesla", { title: "Tesla", tags: ["entity:tesla"], age: 100 });
  await add("company-tag", "", "", { tags: ["entity:tesla"], noSearchRow: true, age: 1 });
  await add("company-text", "tesla qy", "tesla", { title: "Tesla", age: 60 });
  await add("company-low", "tesla", "", { age: 1 });
  await add("company-withdrawn", "tesla", "tesla", { tags: ["entity:tesla"], visibility: "withdrawn" });
  const company = await loadPool(query("Tesla"));
  assert.deepEqual(company.items.map(item => item.id), ["company-both", "company-tag", "company-text", "company-low"].map(id));
  assert.equal(company.total, 4, "the text-and-tag candidate counts once");
  const multi = await loadPool(query("tesla qy"));
  assert.deepEqual(multi.items.map(item => item.id), [id("company-text")], "only the whole company alias expands the candidates");
});

test("a model wins over its brand alias, with the same spelling, comparison and release boundaries in both orders", async () => {
  const tags = ["entity:xiaomi"];
  await add("brand", "小米汽车工厂", "", { title: "小米汽车工厂", tags, age: 1 });
  await add("other", "小米yu7交付", "", { title: "小米YU7交付", tags, age: 2 });
  await add("compare", "小米su7与yu7对比", "", { title: "小米SU7与YU7对比", tags, age: 3 });
  await add("short", "su7交付", "", { title: "SU7交付", tags, age: 4 });
  await add("body-only", "小米测试", "小米 su7 实测", { title: "小米测试", tags, age: 5 });
  await add("longer", "小米su70", "", { title: "小米SU70", tags, age: 6 });
  await add("pending", "小米su7", "", { title: "小米SU7", tags, future: true });
  await add("removed", "小米su7", "", { title: "小米SU7", tags, visibility: "withdrawn" });
  for (const tab of ["time", "relevance"] as const) {
    const wanted = ["compare", "short", ...(tab === "relevance" ? ["body-only"] : [])].map(id);
    for (const q of ["小米 SU7", "小米su7", "小米　Su7", "SU7"]) {
      const result = await loadPool({ ...query(q), tab });
      assert.deepEqual(result.items.map(i => i.id), wanted, tab + " " + q);
      assert.equal(result.total, wanted.length);
    }
    const yu = await loadPool({ ...query("小米 YU7"), tab });
    assert.deepEqual(yu.items.map(i => i.id), ["other", "compare"].map(id));
    for (const q of ["小米", "小米汽车", "Xiaomi"]) {
      const brand = await loadPool({ ...query(q), tab });
      assert.equal(brand.total, 6);
      assert.ok(brand.items.some(i => i.id === id("short")));
    }
    assert.equal((await loadPool({ ...query("小米 SU7"), tab, category: "company" })).total, 0);
  }
  const api = await v1Items({ q: "小米 SU7", mode: "all", window: "24h", by: "timeline", category: null, limit: 10, cursor: null }, now);
  assert.deepEqual(api.items.map(i => i.id), ["compare", "short", "body-only"].map(id));
  // Old full-text index pending refresh after the source withdrew its permission.
  await sql`UPDATE publications SET body_mode = 'full' WHERE article_id = ${id("body-only")}`;
  assert.deepEqual((await loadPool(query("小米 SU7"))).items.map(i => i.id), ["compare", "short"].map(id));
});

test("a shared model code keeps its brand in comparisons, and a bare code can find either brand", async () => {
  const tags = ["entity:aito", "entity:geely"];
  await add("mixed", "问界m7与银河m8对比", "", { title: "问界M7与银河M8对比", tags });
  await add("m8", "问界新m8", "", { title: "问界新 M8", tags: ["entity:aito"] });
  await add("m70", "问界m70", "", { title: "问界M70", tags: ["entity:aito"] });
  await add("m80", "银河m80", "", { title: "银河M80", tags: ["entity:geely"] });
  for (const tab of ["time", "relevance"] as const) {
    for (const [q, expected] of Object.entries({
      "问界 M8": ["m8"], "问界M7": ["mixed"], "M7": ["mixed"], "银河 M8": ["mixed"], "吉利银河M8": ["mixed"], "M8": ["mixed", "m8"],
    })) {
      const result = await loadPool({ ...query(q), tab });
      assert.deepEqual(result.items.map(i => i.id).sort(), expected.map(id).sort(), tab + " " + q);
      assert.equal(result.total, expected.length);
    }
  }
  const api = await v1Items({ q: "问界 M8", mode: "all", window: "24h", by: "published", category: null, limit: 10, cursor: null }, now);
  assert.deepEqual(api.items.map(i => i.id), [id("m8")]);
});

test("search finds a verified trim with or without a space and keeps unrelated letter and digit endings out", async () => {
  for (const [base, trim, wrong] of [["YU7", "GT", "Ultra"], ["SU7", "Ultra", "GT"], ["SU7", "Pro", "GT"]]) {
    const marker = id("trim-" + base + "-" + trim);
    const titles = [`小米${base}${trim}实测`, `${base}${trim}交付`, `${base} ${trim}首发`, `${base}上市`,
      `${base}0`, `${base}X`, `${base}L`, `${base}T`, `${base}${trim}X`, `${base}${wrong}`, `A${base}${trim}`];
    for (const [i, title] of titles.entries()) {
      await add(`trim-${base}-${trim}-${i}`, title.toLowerCase(), "", { title, tags: [marker, "entity:xiaomi"] });
    }
    for (const q of [base, `小米 ${base}`, `${base}${trim}`, `小米 ${base} ${trim}`]) {
      const wanted = titles.slice(0, q.endsWith(trim) ? 3 : 4).sort();
      for (const tab of ["time", "relevance"] as const) {
        const result = await loadPool({ ...query(q), tag: marker, tab });
        assert.deepEqual(result.items.map(i => i.title).sort(), wanted, tab + " " + q);
        assert.equal(result.total, wanted.length);
      }
      const api = await v1Items({ q, mode: "all", window: "24h", by: "timeline", category: null, limit: 40, cursor: null }, now);
      assert.deepEqual(api.items.filter(i => i.id.startsWith(marker)).map(i => i.title).sort(), wanted, q);
    }
  }
});

test("compact model queries keep the brand, ranking and decimal boundary", async () => {
  const marker = id("compact");
  for (const [suffix, title] of [
    ["zoom", "相机支持3.7X变焦"], ["bare", "单独报道7X"], ["car", "极氪7X发布"],
    ["spaced", "特斯拉Model Y发布"], ["compact", "特斯拉ModelY交付"],
  ]) await add("compact-" + suffix, title.toLowerCase(), "", { title, tags: [marker] });
  for (const tab of ["time", "relevance"] as const) {
    const find = async (q: string) => (await loadPool({ ...query(q), tag: marker, tab })).items.map(i => i.title);
    assert.deepEqual(await find("极氪7X"), ["极氪7X发布"]);
    assert.deepEqual(await find("极氪 7X"), ["极氪7X发布"]);
    assert.deepEqual((await find("7X")).sort(), ["极氪7X发布", "单独报道7X"].sort());
    const tesla = await find("特斯拉 Model Y");
    assert.equal(tesla.length, 2);
    assert.deepEqual(await find("特斯拉ModelY"), tesla);
  }
});

test("relevance retains combined filters and literal LIKE characters", async () => {
  await add("filtered", "uv", "uv", { channel: "x", category: "company", tags: [T] });
  await add("wrong-channel", "uv", "uv", { category: "company", tags: [T] });
  await add("wrong-category", "uv", "uv", { channel: "x", tags: [T] });
  await add("wrong-tag", "uv", "uv", { channel: "x", category: "company" });
  const filtered = await loadPool({ ...query("uv"), channel: "x", category: "company", tag: T });
  assert.deepEqual(filtered.items.map(item => item.id), [id("filtered")]);
  await add("literal", "qx%_\\z", "");
  await add("wildcard-lookalike", "qx-anything-z", "");
  assert.deepEqual((await loadPool(query("qx%_\\z"))).items.map(item => item.id), [id("literal")]);
});

test("search terms split where Han meets a Latin word, not before digits", () => {
  assert.deepEqual(searchTerms("多模态RAG"), ["多模态", "rag"]);
  assert.deepEqual(searchTerms("claude code更新 gpt-5 deepseek v4"), ["claude", "code", "更新", "gpt-5", "deepseek", "v4"]);
  assert.deepEqual(searchTerms("v4版本"), ["v4", "版本"]);
  assert.deepEqual(searchTerms("10月"), ["10月"]);
});

test("public search needs a plain Latin term to start a word in the body", async () => {
  await add("kv-word", "", "a kv pipeline");
  await add("kv-han", "", "多模态kv系统");
  await add("kv-inside", "", "an mkv file");
  await add("kv-direct", "mkv", "");
  const found = async (q: string) => (await sql<{ article_id: string }[]>`
    SELECT p.article_id FROM publications p WHERE p.source_id = ${T} ${publicMatchCondition(searchTerms(q))}`)
    .map(r => r.article_id).sort();
  assert.deepEqual(await found("kv"), ["kv-direct", "kv-han", "kv-word"].map(id).sort());
});

test("equal relevance ranks a seated selected item, then the higher score, then the newest", async () => {
  await add("tie-new", "wq", "", { age: 1 });
  await add("tie-score", "wq", "", { age: 30 });
  await add("tie-selected", "wq", "", { age: 50 });
  await add("tie-unseated", "wq", "", { age: 40 });
  await sql`UPDATE publications SET score = 80 WHERE article_id = ${id("tie-score")}`;
  await sql`UPDATE publications SET selected = true, score = 10 WHERE article_id = ${id("tie-selected")}`;
  await sql`UPDATE publications SET selected = true, seat = false, score = 5 WHERE article_id = ${id("tie-unseated")}`;
  const result = await loadPool(query("wq"));
  assert.deepEqual(result.items.map(item => item.id), ["tie-selected", "tie-score", "tie-unseated", "tie-new"].map(id));
  assert.equal(result.total, 4);
});

// The custom-plan transaction carries a statement timeout: a pathological term is cancelled instead of
// holding its row locks open (2026-12-20 morning a term scanned for fourteen minutes and stalled every
// grouping write behind it). The pool connection itself must be untouched outside the transaction.
test("the search transaction cancels statements past 15 s and leaves the pool connection's timeout alone", async () => {
  const { withCustomPlans } = await import("@aihot/backend/db");
  const inside = await withCustomPlans(async (tx) => {
    const [row] = await tx`SHOW statement_timeout`;
    return row.statement_timeout;
  });
  assert.equal(inside, "15s");
  const [outside] = await sql`SHOW statement_timeout`;
  assert.equal(outside.statement_timeout, "0");
});

// The custom-plan transaction carries a statement timeout: a pathological term is cancelled instead of
// holding its row locks open (2026-12-20 morning a term scanned for fourteen minutes and stalled every
// grouping write behind it). The pool connection itself must be untouched outside the transaction.
test("the search transaction cancels statements past 15 s and leaves the pool connection's timeout alone", async () => {
  const { withCustomPlans } = await import("@aihot/backend/db");
  const inside = await withCustomPlans(async (tx) => {
    const [row] = await tx`SHOW statement_timeout`;
    return row.statement_timeout;
  });
  assert.equal(inside, "15s");
  const [outside] = await sql`SHOW statement_timeout`;
  assert.equal(outside.statement_timeout, "0");
});
