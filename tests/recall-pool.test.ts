// Recall must keep the same evidence through a query-plan change: discovery defines the window,
// live stories and membership roles define eligibility, and the latest analysis (revision, then id)
// excludes composites even before publication catches up. Shared reports retain every fact.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { headlineMatch, judgedCandidates, recallFacts } from "@aihot/backend/events/recall";
import { lexicalSimilarityTo } from "@aihot/backend/events/relate";

const T = `recall-${tag()}`;
const title = `${T}新车上市全新版本详细说明`;
after(closeDb);

test("a member headline can suggest a comparison without conflating revisions or complaints", () => {
  const match = headlineMatch("特斯拉得州 Robotaxi 车队新增 416 辆 Cybercab，单日增幅 17.0%")!;
  assert.ok(match("特斯拉Robotaxi车队新增416辆Cybercab"));
  assert.equal(match("特斯拉Robotaxi车队新增417辆Cybercab"), 0);
  assert.equal(headlineMatch("一汽奥迪A4L原车倍耐力轮胎开裂明显"), undefined);
  assert.equal(headlineMatch("特斯拉FSD V15.1.4开始推送")!("特斯拉FSD V15.1.6开始推送"), 0);
  assert.equal(headlineMatch("极星确定2026年第三季度及前九个月部分业绩发布日期")!("极星公布2026年第三季度及前九个月部分业绩"), 0);
});

test("lexical recall scores distinct pairs against the smaller set, independently for each report", () => {
  const similarity = lexicalSimilarityTo("新车 新车 新车 上市");
  assert.equal(similarity("新 车交付"), 1 / 3);
  assert.equal(similarity("新车新车预售价格"), 1 / 2);
  assert.equal(similarity("车"), 0);
  assert.equal(similarity("新车上市"), 1);
});

// This file runs without an embedding service: recall scores shared character pairs, on its own scale.
test("without an embedding service every recalled fact is judged, whatever the cosine floor", () => {
  const slight = { factId: 1, storyId: 1, factTitle: title, score: 0.3 }, close = { ...slight, factId: 2, score: 0.9 };
  assert.deepEqual(judgedCandidates([slight, close], 0.63), [slight, close]);
});

test("recall preserves window, live-story, membership and latest-analysis evidence", async () => {
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode)
    VALUES (${T}, 'Recall fixture', 'rss', 'T1', 'editorial')`;
  const [live] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title, first_report_at, latest_at)
    VALUES (${randomUUID()}, ${title}, now(), now()) RETURNING id`;
  const [merged] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title, first_report_at, latest_at, merged_into)
    VALUES (${randomUUID()}, ${title}, now(), now(), ${live!.id}) RETURNING id`;
  const expected: number[] = [];
  for (const [index, scenario] of ["single", "missing-analysis", "unknown-scope", "composite", "latest-single", "latest-composite", "higher-revision", "newer-composite", "old-discovery", "boundary", "recent-discovery", "mention", "merged", "shared"].entries()) {
    const id = `${T}-${scenario}`;
    await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at, published_at)
      VALUES (${id}, ${T}, ${id}, ${`https://example.org/${id}`}, ${title},
        now() - CASE WHEN ${scenario} = 'old-discovery' THEN interval '15 days'
          WHEN ${scenario} = 'boundary' THEN interval '14 days' + interval '1 minute'
          WHEN ${scenario} = 'recent-discovery' THEN interval '14 days' - interval '1 minute' ELSE interval '1 day' END,
        now(), now() - interval '1 year')`;
    const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title)
      VALUES (${`${T}-fact-${index}`}, ${scenario === "merged" ? merged!.id : live!.id}, ${title}) RETURNING id`;
    await sql`INSERT INTO fact_articles (fact_id, article_id, role)
      VALUES (${fact!.id}, ${id}, ${scenario === "mention" ? "mention" : index % 2 ? "primary" : "report"})`;
    if (scenario !== "missing-analysis") {
      await sql`INSERT INTO analyses (article_id, input_revision, origin, title_zh, output)
        VALUES (${id}, ${scenario === "higher-revision" ? 2 : 1}, 'rule', ${title},
          ${sql.json(scenario === "unknown-scope" ? {} : { scope: ["composite", "latest-single"].includes(scenario) ? "composite" : "single" })})`;
      if (["latest-single", "latest-composite", "higher-revision", "newer-composite"].includes(scenario)) {
        await sql`INSERT INTO analyses (article_id, input_revision, origin, title_zh, output)
          VALUES (${id}, ${scenario === "newer-composite" ? 2 : 1}, 'rule', ${title}, ${sql.json({ scope: scenario === "latest-single" ? "single" : "composite" })})`;
        await sql`INSERT INTO publications (article_id, analysis_id, title, source_id, channel, url, discovered_at, timeline_at, sort_at)
          SELECT a.id, (SELECT min(id) FROM analyses WHERE article_id = a.id), a.title, a.source_id, 'news', a.url,
            a.discovered_at, a.timeline_at, a.timeline_at FROM articles a WHERE a.id = ${id}`;
      }
    }
    if (!["composite", "latest-composite", "newer-composite", "old-discovery", "boundary", "mention", "merged"].includes(scenario)) expected.push(fact!.id);
    if (scenario === "shared") {
      const [second] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title)
        VALUES (${`${T}-shared-fact`}, ${live!.id}, ${title}) RETURNING id`;
      await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${second!.id}, ${id}, 'primary')`;
      expected.push(second!.id);
    }
  }
  const recalled = await recallFacts(`${T}-query`, title, 0, 1000);
  assert.deepEqual(recalled.map(r => r.factId).sort((a, b) => a - b), expected.sort((a, b) => a - b));
  assert.ok(recalled.every(r => r.score === 1 && r.storyId === live!.id && r.factTitle === title));
});
