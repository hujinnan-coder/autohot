// Failure cases: a composite taking a card of its own or folding into a fact; a mention folding into a fact; stale fact membership still folding;
// a future/withdrawn/unselected report affecting the representative time; filters choosing a representative outside their
// own set; a later report moving a fact; equal-time standalone cards changing cursor order; a report of a source tagged
// 外文 taking a home card without being about China or reported by an untagged source, or one about China kept off.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { itemFeed } from "@aihot/backend/publication/feeds";
import { loadTimeline } from "@aihot/backend/publication/timeline";
import { v1Items } from "@aihot/backend/publication/v1";

after(closeDb);

test("timeline grouping preserves evidence scope and filter-local anchors", async () => {
  const prefix = `timeline-scope-${tag()}`;
  const at = new Date("2026-01-01T00:00:00Z");
  const now = new Date(+at + 100_000);
  await sql`INSERT INTO sources (id, name, kind, tier) VALUES (${prefix}, ${prefix}, 'rss', 'T1')`;
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, title) VALUES (${prefix}, ${prefix}) RETURNING id`;
  const add = async (suffix: string, seconds: number, options: { role?: string; scope?: string; channel?: string; visibility?: string; selected?: boolean; future?: boolean; missing?: boolean; standalone?: boolean } = {}) => {
    const id = `${prefix}-${suffix}`;
    const time = new Date(+at + seconds * 1000);
    await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at)
      VALUES (${id}, ${prefix}, ${id}, ${`https://example.org/${id}`}, ${id}, ${time}, ${time})`;
    const [analysis] = await sql<{ id: number }[]>`INSERT INTO analyses (article_id, input_revision, origin, output)
      VALUES (${id}, 1, 'rule', ${sql.json(options.scope ? { scope: options.scope } : {})}) RETURNING id`;
    await sql`INSERT INTO publications (article_id, source_id, analysis_id, title, url, discovered_at, timeline_at, sort_at, visible_after,
      selected, eligible, visibility, channel, tags, fact_id)
      VALUES (${id}, ${prefix}, ${analysis!.id}, ${id}, ${`https://example.org/${id}`}, ${time}, ${time}, ${time}, ${options.future ? new Date(+now + 1) : time},
        ${options.selected ?? true}, true, ${options.visibility ?? "public"}, ${options.channel ?? "news"}, ${[prefix]}, ${options.standalone ? null : fact!.id})`;
    if (!options.missing && !options.standalone) await sql`INSERT INTO fact_articles (fact_id, article_id, role)
      VALUES (${fact!.id}, ${id}, ${options.role ?? "report"})`;
    return id;
  };
  await add("old-report", 0);
  await add("x-report", 10, { channel: "x" });
  // A composite has no card: its lead topic's own card is on the same screen.
  await add("composite", 20, { scope: "composite" });
  const standalone = [
    await add("mention", 30, { role: "mention" }),
    await add("removed", 40, { missing: true }),
    await add("standalone-a", 50, { standalone: true }),
    await add("standalone-z", 50, { standalone: true }),
  ];
  await add("future", -50, { future: true });
  await add("withdrawn", -40, { visibility: "withdrawn" });
  await add("unselected", -30, { selected: false });
  const filters = { channel: "all" as const, category: null, tag: prefix, now };
  const full = await loadTimeline(filters);
  assert.deepEqual(full.cards.map(card => card.key), [...standalone.reverse().map(id => `a${id}`), `f${fact!.id}`]);
  assert.equal(full.cards.some(card => card.key === `a${prefix}-composite`), false, "a composite is no card of its own, nor a member of the fact");
  assert.equal(full.cards.at(-1)!.anchorAt, at.toISOString());
  assert.deepEqual(new Set(full.cards.at(-1)!.group!.memberIds), new Set([`${prefix}-old-report`, `${prefix}-x-report`]));
  const filtered = await loadTimeline({ ...filters, channel: "x" });
  assert.deepEqual(filtered.cards.map(card => [card.key, card.anchorAt]), [[`f${fact!.id}`, new Date(+at + 10_000).toISOString()]]);
  const news = await loadTimeline({ ...filters, channel: "news" });
  assert.deepEqual(news.cards.find(card => card.key === `f${fact!.id}`)!.group!.memberIds, [`${prefix}-old-report`]);
  const paged = [];
  let cursor: string | null = null;
  do {
    const page = await loadTimeline({ ...filters, cursor, limit: 2 });
    paged.push(...page.cards);
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(JSON.stringify(paged), JSON.stringify(full.cards));
});

test("the home timeline keeps a foreign source's reports about China and those of a fact an untagged source reported", async () => {
  const prefix = `timeline-home-${tag()}`;
  const at = new Date("2026-01-02T00:00:00Z");
  const now = new Date(+at + 100_000);
  const zh = `${prefix}-zh`;
  const foreign = `${prefix}-foreign`;
  await sql`INSERT INTO sources (id, name, kind, tier) VALUES (${zh}, ${zh}, 'rss', 'T1')`;
  await sql`INSERT INTO sources (id, name, kind, tier, tags) VALUES (${foreign}, ${foreign}, 'rss', 'T2', ${["外文"]})`;
  const fact = async (name: string) => (await sql<{ id: number }[]>`INSERT INTO facts (public_id, title) VALUES (${`${prefix}-${name}`}, ${prefix}) RETURNING id`)[0]!.id;
  const coveredFact = await fact("covered");
  const uncoveredFact = await fact("uncovered");
  const add = async (suffix: string, sourceId: string, seconds: number, options: { fact?: number; title?: string; summary?: string | null; entity?: string; selected?: boolean; scope?: string } = {}) => {
    const id = `${prefix}-${suffix}`;
    const time = new Date(+at + seconds * 1000);
    await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at)
      VALUES (${id}, ${sourceId}, ${id}, ${`https://example.org/${id}`}, ${id}, ${time}, ${time})`;
    const [analysis] = await sql<{ id: number }[]>`INSERT INTO analyses (article_id, input_revision, origin, output)
      VALUES (${id}, 1, 'rule', ${sql.json({ scope: options.scope ?? "single" })}) RETURNING id`;
    await sql`INSERT INTO publications (article_id, source_id, analysis_id, title, summary, url, discovered_at, timeline_at, sort_at, visible_after,
      selected, eligible, visibility, channel, tags, fact_id, category)
      VALUES (${id}, ${sourceId}, ${analysis!.id}, ${options.title ?? id}, ${options.summary ?? null}, ${`https://example.org/${id}`}, ${time}, ${time}, ${time}, ${time},
        ${options.selected ?? true}, true, 'public', 'news', ${[prefix, ...(options.entity ? [`entity:${options.entity}`] : [])]}, ${options.fact ?? null}, 'market')`;
    if (options.fact) await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${options.fact}, ${id}, 'report')`;
    return id;
  };
  const aboutChina = await add("about-china", foreign, 10, { title: "特斯拉 FSD 即将进入中国" });
  const inSummary = await add("in-summary", foreign, 15, { title: "Tesla expands its driver-assist rollout", summary: "特斯拉在华推送辅助驾驶功能，一次性收费 6.4 万元" });
  const bySubject = await add("by-subject", foreign, 20, { title: "第 10000 辆车交付", entity: "xpeng" });
  const abroad = await add("abroad", foreign, 30, { title: "特斯拉 Cybercab 在迈阿密开放乘坐" });
  const holder = await add("holder", foreign, 40, { fact: coveredFact, title: "特斯拉董事长否认合并协议已达成" });
  // The Chinese report is folded under the foreign one that holds the card; the card still stands.
  await add("zh-report", zh, 5, { fact: coveredFact, title: "特斯拉董事长称合并尚未达成协议", selected: false });
  await add("uncovered", foreign, 50, { fact: uncoveredFact, title: "福特将关闭科隆工厂" });
  await add("everyday-words", foreign, 60, { title: "理想情况下激光雷达与远程升级解放了深蓝色仰望星空地平线" });
  const composite = await add("composite", zh, 70, { scope: "composite" });

  const expected = [`f${coveredFact}`, `a${bySubject}`, `a${inSummary}`, `a${aboutChina}`];
  const filters = { channel: "all", category: "market", tag: prefix } as const;
  const given = await loadTimeline({ ...filters, now });
  assert.deepEqual(given.cards.map((card) => card.key), expected);
  assert.deepEqual(given.cards[0]!.group!.memberIds, [holder]);
  // The home page's own clock reads through the five-second caches and shows the same cards.
  assert.deepEqual((await loadTimeline(filters)).cards.map((card) => card.key), expected);

  const query = { mode: "selected", window: "24h", by: "timeline", category: "market", q: null, limit: 100, cursor: null } as const;
  const ids = given.cards.map((c) => c.item.id);
  assert.deepEqual((await v1Items(query, now)).items.map((i) => i.id), ids);
  const rss = await itemFeed("selected", "market", { now });
  assert.deepEqual([...rss.matchAll(/<guid isPermaLink="false">([^<]+)<\/guid>/g)].map((m) => m[1]), ids);
  const all = (await v1Items({ ...query, mode: "all" }, now)).items.map((i) => i.id);
  const allRss = await itemFeed("all", null, { now });
  for (const id of [abroad, composite]) {
    assert.ok(all.includes(id));
    assert.ok(allRss.includes(`<guid isPermaLink="false">${id}</guid>`));
  }
});

// Failure cases: a page that is not full because the cards lie further back than its first days; a fact whose
// card is held by a report older than the days its newer report lies in; a day with more cards than the daily
// cap that lies just outside the first days (the cap must see the whole day once the window reaches it); a
// page size larger than what the first days hold.
test("the timeline reads whole days back from a page and pages them as the whole selected set does", async () => {
  const prefix = `timeline-window-${tag()}`;
  const now = new Date("2026-03-20T04:00:00Z");
  const at = (day: number, minutes: number) => new Date(Date.parse(`2026-03-${String(day).padStart(2, "0")}T00:00:00+08:00`) + minutes * 60_000);
  await sql`INSERT INTO sources (id, name, kind, tier) VALUES (${prefix}, ${prefix}, 'rss', 'T2')`;
  const add = async (suffix: string, time: Date, score: number, fact: number | null = null, category = "industry") => {
    const id = `${prefix}-${suffix}`;
    await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at)
      VALUES (${id}, ${prefix}, ${id}, ${`https://example.org/${id}`}, ${id}, ${time}, ${time})`;
    const [analysis] = await sql<{ id: number }[]>`INSERT INTO analyses (article_id, input_revision, origin, output)
      VALUES (${id}, 1, 'rule', ${sql.json({ scope: "single" })}) RETURNING id`;
    await sql`INSERT INTO publications (article_id, source_id, analysis_id, title, url, discovered_at, timeline_at, sort_at, visible_after,
      selected, eligible, visibility, channel, tags, score, fact_id, category)
      VALUES (${id}, ${prefix}, ${analysis!.id}, ${id}, ${`https://example.org/${id}`}, ${time}, ${time}, ${time}, ${time},
        true, true, 'public', 'news', ${[prefix]}, ${score}, ${fact}, ${category})`;
    if (fact !== null) await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact}, ${id}, 'report')`;
    return id;
  };
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, title) VALUES (${prefix}, ${prefix}) RETURNING id`;
  const newest = await add("today-1", at(20, 9 * 60), 50);
  const second = await add("today-2", at(20, 8 * 60), 50);
  // 45 cards on one day: the daily cap (40) keeps the 40 with the higher scores.
  const capped: Array<{ id: string; kept: boolean }> = [];
  for (let i = 0; i < 45; i++) capped.push({ id: await add(`cap-${i}`, at(15, 600 + i), i), kept: i >= 5 });
  const holder = await add("holder", at(10, 10 * 60), 50, fact!.id);
  await add("later-report", at(20, 7 * 60), 90, fact!.id);
  // Looking up members outside the current page must not resurrect an older, withdrawn holder.
  const withdrawn = await add("withdrawn-holder", at(1, 12 * 60), 99, fact!.id);
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${withdrawn}`;
  const oldest = await add("oldest", at(2, 12 * 60), 50);

  const expected = [newest, second, ...capped.filter((c) => c.kept).map((c) => c.id).reverse(), holder, oldest];
  const filters = { channel: "all" as const, category: null, tag: prefix, now };
  for (const [limit, perPage] of [[20, [20, 20, 4]], [40, [40, 4]], [7, [7, 7, 7, 7, 7, 7, 2]]] as const) {
    const pages = [];
    let cursor: string | null = null;
    do {
      const page = await loadTimeline({ ...filters, cursor, limit });
      pages.push(page);
      cursor = page.nextCursor;
    } while (cursor);
    assert.deepEqual(pages.map((page) => page.cards.length), perPage, `limit ${limit}: a page that is not full says so only at the last card`);
    assert.deepEqual(pages.flatMap((page) => page.cards.map((card) => card.item.id)), expected, `limit ${limit}`);
    assert.equal(new Set(pages.flatMap((page) => page.cards.map((card) => card.key))).size, expected.length, `limit ${limit}: no card twice`);
    assert.deepEqual(pages.flatMap((page) => page.cards.map((card) => card.key)).filter((key) => key.startsWith("f")), [`f${fact!.id}`]);
    assert.equal(pages.some((page) => page.cards.some((card) => capped.slice(0, 5).some((c) => card.item.id === c.id))), false, `limit ${limit}: the day's lowest scores stay cut`);
  }
  const whole = await loadTimeline({ ...filters, limit: 40 });
  assert.equal(whole.nextCursor !== null, true, "there is more after forty cards");
  const factCard = (await loadTimeline({ ...filters, limit: 40, cursor: whole.nextCursor })).cards.find((card) => card.key === `f${fact!.id}`)!;
  assert.equal(factCard.item.id, holder, "the card is dated and held by the fact's first report, though its later report lies in newer days");
  assert.deepEqual(factCard.anchorAt, at(10, 10 * 60).toISOString());
  assert.deepEqual(new Set(factCard.group!.memberIds), new Set([holder, `${prefix}-later-report`]));
  const first = await loadTimeline({ ...filters, limit: 20 });
  assert.deepEqual(first.dayCounts, { "2026-03-20": 2, "2026-03-15": 40 }, "a day's count is every card the cap kept for it (eighteen of them on this page), not the ones on this page");

  // This high-scoring card takes a slot on the full timeline but must not take it in the industry feed.
  const otherCategory = await add("other-category", at(15, 700), 99, null, "tech");
  const inWindow = expected.slice(0, -2);
  const query = { mode: "selected", window: "7d", by: "timeline", category: "industry", q: null, limit: 40, cursor: null } as const;
  const apiFirst = await v1Items(query, now);
  assert.ok(apiFirst.page.nextCursor);
  const apiNext = await v1Items({ ...query, cursor: apiFirst.page.nextCursor }, now);
  assert.equal(apiNext.page.hasMore, false);
  assert.deepEqual([...apiFirst.items, ...apiNext.items].map((i) => i.id), inWindow);
  const rss = await itemFeed("selected", "industry", { now });
  assert.deepEqual([...rss.matchAll(/<guid isPermaLink="false">([^<]+)<\/guid>/g)].map((m) => m[1]), inWindow);
  const unfiltered = await v1Items({ ...query, category: null, limit: 100 }, now);
  assert.deepEqual(unfiltered.items.map((i) => i.id), [newest, second, otherCategory, ...inWindow.slice(2, -1)]);
});

// Failure case: the database going away under a cold read. The read fails as one rejected promise, which
// is what the api's standby answer for the home page is built on, and nothing is left failing on its own.
test("a database that fails under a home read fails that read and nothing else", async () => {
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", listener);
  try {
    await sql`ALTER TABLE publications RENAME TO publications_away`;
    await assert.rejects(loadTimeline({ channel: "all", category: null, tag: null, now: new Date() }), /publications/);
  } finally {
    await sql`ALTER TABLE publications_away RENAME TO publications`;
    // A rejection nobody handles surfaces once this turn ends.
    await new Promise<void>((resolve) => setImmediate(resolve));
    process.off("unhandledRejection", listener);
  }
  assert.deepEqual(unhandled, []);
});
