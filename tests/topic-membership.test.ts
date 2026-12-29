// Failure cases: a single-topic count disagrees with the membership list; a null company pattern
// still depends on titles; a title match bypasses required tags; one subject differs from several;
// an original-title or case-insensitive match is lost; a company name matches inside another word;
// the browse floor affects searches or lets a low-scoring report reach a topic.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { SELECTION } from "@aihot/industry/selection";
import { findTopic, loadTopicPage, topicMembership } from "@aihot/backend/publication/topics";

after(closeDb);

test("topic lists and pool counts share the exact membership predicate", async () => {
  const prefix = `membership-${tag()}`;
  const at = new Date("2026-01-01T00:00:00Z");
  const now = new Date(+at + 1000);
  const cases = [
    { title: "", original: null, tags: ["智能驾驶"], topics: ["smart-driving"] },
    { title: "Tesla FSD", original: null, tags: [], topics: [] },
    { title: "", original: null, tags: ["entity:tesla"], topics: ["tesla"] },
    { title: "Unrelated", original: null, tags: ["entity:tesla", "entity:nio"], topics: [] },
    { title: "Unrelated", original: "TESLA launches a car", tags: ["entity:tesla", "entity:nio"], topics: ["tesla"] },
    { title: "Smartphone", original: null, tags: ["entity:smart", "entity:nio"], topics: [] },
    { title: "特斯拉 modelY 发布", original: null, tags: ["entity:tesla"], topics: ["tesla", "tesla-model-y"] },
    { title: "特斯拉 Model YL 发布", original: null, tags: ["entity:tesla"], topics: ["tesla"] },
    { title: "对比 Model Y", original: null, tags: ["entity:nio"], topics: [] },
    { title: "问界新M7到店", original: "M8", tags: ["entity:aito"], topics: ["aito", "aito-m7"], selected: false },
    { title: "问界 M70", original: null, tags: ["entity:aito"], topics: ["aito"] },
    { title: "问界 M7 与银河M8对比", original: null, tags: ["entity:geely", "entity:aito"], topics: ["aito", "aito-m7", "geely-m8"], selected: false },
    { title: "问界 M8 上市", original: null, tags: ["entity:aito"], topics: ["aito", "aito-m8"], visibility: "withdrawn" },
    { title: "问界 M7 新版", original: null, tags: ["entity:aito"], topics: ["aito", "aito-m7"], selected: false },
    { title: "发布smart的新车", original: null, tags: ["entity:smart", "entity:nio"], topics: ["smart"] },
    { title: "Unselected", original: null, tags: ["智能驾驶", "entity:tesla"], topics: ["smart-driving", "tesla"], selected: false },
    { title: "At floor", original: null, tags: ["智能驾驶"], topics: ["smart-driving"], selected: false, score: SELECTION.browseFloor },
    { title: "Below floor", original: null, tags: ["智能驾驶"], topics: ["smart-driving"], selected: false, score: SELECTION.browseFloor - 1 },
    { title: "Ineligible", original: null, tags: ["智能驾驶"], topics: ["smart-driving"], eligible: false },
    { title: "Withdrawn", original: null, tags: ["智能驾驶", "entity:tesla"], topics: ["smart-driving", "tesla"], visibility: "withdrawn" },
    { title: "Future", original: null, tags: ["智能驾驶", "entity:tesla"], topics: ["smart-driving", "tesla"], future: true },
  ];
  await sql`INSERT INTO sources (id, name, kind, tier) VALUES (${prefix}, ${prefix}, 'rss', 'T1')`;
  for (const [i, row] of cases.entries()) {
    const id = `${prefix}-${i}`;
    await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at)
      VALUES (${id}, ${prefix}, ${id}, ${`https://example.org/${id}`}, ${row.title}, ${at}, ${at})`;
    await sql`INSERT INTO publications (article_id, source_id, title, original_title, url, discovered_at, timeline_at,
      sort_at, visible_after, selected, eligible, visibility, channel, tags, score)
      VALUES (${id}, ${prefix}, ${row.title}, ${row.original}, ${`https://example.org/${id}`}, ${at}, ${at},
        ${at}, ${row.future ? new Date(+now + 1) : at}, ${row.selected ?? true}, ${row.eligible ?? true}, ${row.visibility ?? "public"}, 'news', ${row.tags}, ${row.score ?? null})`;
  }
  const topics = ["tesla", "smart", "smart-driving", "tesla-model-y", "aito", "aito-m7", "aito-m8", "geely-m8"].map(slug => findTopic(slug)!);
  const membership = new Map((await sql<{ id: string; topics: string[] }[]>`
    SELECT p.article_id AS id, ${topicMembership(topics)} AS topics FROM publications p WHERE p.source_id = ${prefix}`)
    .map(row => [row.id, row.topics]));
  for (const [i, row] of cases.entries()) assert.deepEqual(new Set(membership.get(`${prefix}-${i}`)), new Set(row.topics));
  for (const topic of topics) {
    const page = await loadTopicPage(topic.slug, 1, now);
    assert.ok(page);
    if (topic.slug === "aito") assert.deepEqual(page.models?.map((m) => m.slug), ["aito-m7"]);
    if (topic.slug === "aito-m7") assert.equal(page.brandTopic?.slug, "aito");
    const visible = cases.map((row, i) => ({ ...row, id: `${prefix}-${i}` }))
      .filter(row => row.topics.includes(topic.slug) && !row.visibility && !row.future && row.eligible !== false);
    assert.equal(page.topic.poolTotal, visible.length, `${topic.slug} pool`);
    const browsed = visible.filter(row => row.score == null || row.score >= SELECTION.browseFloor);
    assert.equal(page.topic.total, browsed.length);
    assert.equal(page.topic.recent, browsed.length);
    assert.deepEqual(page.items.map(row => row.id).sort(), browsed.map(row => row.id).sort(), `${topic.slug} browsable`);
  }
});
