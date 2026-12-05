// Failure cases: a composite taking a card of its own or folding into a fact; a mention folding into a fact; stale fact membership still folding;
// a future/withdrawn/unselected report affecting the representative time; filters choosing a representative outside their
// own set; a later report moving a fact; equal-time standalone cards changing cursor order; a report of a source tagged
// 外文 taking a home card without being about China or reported by an untagged source, or one about China kept off.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { loadTimeline } from "@aihot/backend/publication/timeline";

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
  const add = async (suffix: string, sourceId: string, seconds: number, options: { fact?: number; title?: string; summary?: string | null; entity?: string; selected?: boolean } = {}) => {
    const id = `${prefix}-${suffix}`;
    const time = new Date(+at + seconds * 1000);
    await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at)
      VALUES (${id}, ${sourceId}, ${id}, ${`https://example.org/${id}`}, ${id}, ${time}, ${time})`;
    const [analysis] = await sql<{ id: number }[]>`INSERT INTO analyses (article_id, input_revision, origin, output)
      VALUES (${id}, 1, 'rule', ${sql.json({ scope: "single" })}) RETURNING id`;
    await sql`INSERT INTO publications (article_id, source_id, analysis_id, title, summary, url, discovered_at, timeline_at, sort_at, visible_after,
      selected, eligible, visibility, channel, tags, fact_id)
      VALUES (${id}, ${sourceId}, ${analysis!.id}, ${options.title ?? id}, ${options.summary ?? null}, ${`https://example.org/${id}`}, ${time}, ${time}, ${time}, ${time},
        ${options.selected ?? true}, true, 'public', 'news', ${[prefix, ...(options.entity ? [`entity:${options.entity}`] : [])]}, ${options.fact ?? null})`;
    if (options.fact) await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${options.fact}, ${id}, 'report')`;
    return id;
  };
  const aboutChina = await add("about-china", foreign, 10, { title: "特斯拉 FSD 即将进入中国" });
  const inSummary = await add("in-summary", foreign, 15, { title: "Tesla expands its driver-assist rollout", summary: "特斯拉在华推送辅助驾驶功能，一次性收费 6.4 万元" });
  const bySubject = await add("by-subject", foreign, 20, { title: "第 10000 辆车交付", entity: "xpeng" });
  await add("abroad", foreign, 30, { title: "特斯拉 Cybercab 在迈阿密开放乘坐" });
  const holder = await add("holder", foreign, 40, { fact: coveredFact, title: "特斯拉董事长否认合并协议已达成" });
  // The Chinese report is folded under the foreign one that holds the card; the card still stands.
  await add("zh-report", zh, 5, { fact: coveredFact, title: "特斯拉董事长称合并尚未达成协议", selected: false });
  await add("uncovered", foreign, 50, { fact: uncoveredFact, title: "福特将关闭科隆工厂" });
  await add("everyday-words", foreign, 60, { title: "理想情况下激光雷达与远程升级解放了深蓝色仰望星空地平线" });

  const expected = [`f${coveredFact}`, `a${bySubject}`, `a${inSummary}`, `a${aboutChina}`];
  const filters = { channel: "all" as const, category: null, tag: prefix };
  const given = await loadTimeline({ ...filters, now });
  assert.deepEqual(given.cards.map((card) => card.key), expected);
  assert.deepEqual(given.cards[0]!.group!.memberIds, [holder]);
  // The home page's own clock reads through the five-second caches and shows the same cards.
  assert.deepEqual((await loadTimeline(filters)).cards.map((card) => card.key), expected);
});
