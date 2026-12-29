import "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { matchCandidate, replayGroupingCost } from "../scripts/replay-grouping-cost.ts";

before(async () => {
  await sql`INSERT INTO sources (id, name, kind, tier) VALUES ('group-replay', '回放测试', 'rss', 'T2')`;
});
after(closeDb);

const strong = { id: 31, evidence: "same", score: 0.72, relation: "UNRELATED" };
const similar = { id: 32, score: 1, confidence: 1, relation: "SAME_OCCURRENCE" };

test("只用送审时的唯一结构化证据，不按相似度、模型答案和事后加入标志直判", () => {
  assert.deepEqual(matchCandidate([similar]), { reason: "noStrongEvidence" });
  assert.deepEqual(matchCandidate([{ ...strong, evidence: "same", headline: { joined: false } }, similar]), { factId: 31 });
  assert.equal(matchCandidate([{ id: 1, evidence: "same" }, { id: 2, evidence: "same" }]).reason, "multipleStrong");
  assert.equal(matchCandidate([{ id: 1, evidence: "same" }, { id: 2, evidence: "different" }]).reason, "conflict");
  assert.equal(matchCandidate([similar, similar]).reason, "invalidSnapshot");
  assert.equal(matchCandidate(null).reason, "noCandidates");
});

type Options = {
  candidates?: object[]; target?: number; verdict?: string; role?: string; body?: string;
  selected?: boolean; candidate?: boolean; scope?: string; revision?: number; backfill?: boolean;
};

function window(day: number) {
  return { until: new Date(Date.UTC(2026, 0, day + 1)), days: 1 };
}

async function fixture(day: number, id: string, opts: Options = {}) {
  const at = new Date(Date.UTC(2026, 0, day));
  const body = opts.body ?? "本文转载自某汽车报，保密测试正文，交付 1 万辆";
  const output = { scope: opts.scope ?? "single", authorRole: opts.role ?? "relayer" };
  await sql`INSERT INTO articles (id, source_id, identity_key, url, title, body_text, discovered_at, timeline_at, grouping_status, revision, backfill)
    VALUES (${id}, 'group-replay', ${id}, 'https://example.invalid/', '回放测试机密标题', ${body}, ${at}, ${at}, 'complete', ${opts.revision ?? 1}, ${opts.backfill ?? false})`;
  const [analysis] = await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, selected, output, created_at)
    VALUES (${id}, 1, 'model', 'pass', false, ${sql.json(output)}, ${at}) RETURNING id`;
  await sql`INSERT INTO publications (article_id, analysis_id, eligible, selected, selection_candidate, title, source_id, channel, url, discovered_at, timeline_at, sort_at)
    VALUES (${id}, ${analysis.id}, true, ${opts.selected ?? false}, ${opts.candidate ?? false}, '测试稿', 'group-replay', 'news',
      'https://example.invalid/', ${at}, ${at}, ${at})`;
  await sql`INSERT INTO grouping_decisions (article_id, fact_id, verdict, candidates, created_at)
    VALUES (${id}, ${opts.target ?? 31}, ${opts.verdict ?? "same-fact"}, ${sql.json((opts.candidates ?? [strong, similar]) as never)}, ${new Date(+at + 3600000)})`;
}

test("错归另一候选既误并也漏掉原目标，回退给模型的同事实单列，已被改写的目标不当标签", async () => {
  await fixture(1, "agree");
  await fixture(1, "wrong", { target: 32 });
  await fixture(1, "new", { verdict: "new-fact-in-story", target: 33 });
  await fixture(1, "defer", { candidates: [similar], target: 32 });
  await fixture(1, "conflict", { candidates: [strong, { ...similar, evidence: "different" }] });
  await fixture(1, "rewritten", { target: 34 });
  await fixture(1, "rewrittenInBatch", { candidates: [{ ...strong, headline: { joined: false } }, similar] });
  const result = await replayGroupingCost(window(1));
  assert.equal(result.direct, 3);
  assert.equal(result.excluded.unreliableTarget, 2);
  assert.deepEqual(result.comparison, {
    historicalMerges: 4, agreed: 1, falseMerges: 2, wrongTarget: 1, missedMerges: 3, uncoveredMerges: 2,
  });
  assert.equal(result.primaryReceiptAmounts.direct.unattributed, 3);
  assert.equal(result.primaryReceiptAmounts.direct.settledCny, null);
  assert.doesNotMatch(JSON.stringify(result), /保密测试正文|回放测试机密标题|example.invalid/);
});

test("精选候选、原创、仅有版权声明、人工操作和版本变化不直判；窗口半开，限制采样量", async () => {
  await fixture(2, "relay", { body: "据某财经报报道，月销达到 1 万辆。" });
  await fixture(2, "selected", { selected: true });
  await fixture(2, "candidate", { candidate: true });
  await fixture(2, "observer", { role: "observer" });
  await fixture(2, "disclaimer", { body: "未经许可禁止转载" });
  await fixture(2, "original", { body: "据某媒体报道，新车型正在测试。本报记者独家采访获悉……" });
  await fixture(2, "manual");
  await sql`INSERT INTO grouping_overrides (article_id) VALUES ('manual')`;
  await fixture(2, "revision", { revision: 2 });
  await fixture(2, "composite", { scope: "composite" });
  await fixture(2, "again");
  await sql`INSERT INTO grouping_decisions (article_id, fact_id, verdict) VALUES ('again', 31, 'kept')`;
  await fixture(2, "backfill", { backfill: true });
  await fixture(3, "later");
  const result = await replayGroupingCost(window(2));
  assert.equal(result.scanned, 10);
  assert.equal(result.direct, 1);
  assert.equal(result.strongRelayers, 3);
  assert.equal(result.deferred.noReprintCredit, 2);
  assert.equal(result.deferred.notRelayer, 1);
  assert.equal(result.excluded.selectedOrCandidate, 2);
  assert.equal(result.excluded.manual, 1);
  assert.equal(result.excluded.uncertainInput, 2);
  assert.equal(result.excluded.regroupedOrPending, 1);
  const limited = await replayGroupingCost({ ...window(2), limit: 3 });
  assert.equal(limited.scanned, 3);
  assert.equal(limited.diagnostics.rawArticles.same, 3);
  assert.equal(limited.truncated, true);
  await assert.rejects(replayGroupingCost({ limit: 20001 }));
  await assert.rejects(replayGroupingCost({ days: 0 }));
});

test("直判为零也能分清原始证据、排除原因、冲突与缺失的作者角色", async () => {
  await fixture(5, "twoSelected", { selected: true, candidates: [strong, { ...strong, id: 32 }] });
  await fixture(5, "moved", { target: 33 });
  await fixture(5, "duplicateSnapshot", { candidates: [strong, strong] });
  await fixture(5, "both", { candidates: [strong, { ...similar, evidence: "different" }] });
  await fixture(5, "missingRole");
  await sql`UPDATE analyses SET output = output - 'authorRole' WHERE article_id = 'missingRole'`;
  await fixture(5, "observerOnly", { role: "observer", candidates: [similar], target: 32 });
  const result = await replayGroupingCost(window(5));
  assert.deepEqual(result.diagnostics, {
    rawCandidates: { same: 7, different: 1 },
    rawArticles: { same: 5, different: 1, both: 1 },
    excludedSameArticles: { selectedOrCandidate: 1, unreliableTarget: 1, invalidSnapshot: 1 },
    eligibleArticles: { same: 2, different: 1, both: 1, relayer: 1, missingRole: 1 },
  });
  assert.equal(result.eligible, 3);
  assert.equal(result.uniqueStrong, 1);
  assert.equal(result.direct, 0);
  assert.equal(result.primaryReceiptAmounts.eligible.decisions, 3);
  assert.equal(result.primaryReceiptAmounts.direct.settledCny, null);
});

test("只按同一稿件的 group_article 成功实调计价，逐次去重，保留未定价与实报/估价两种口径", async () => {
  for (const id of ["priced", "review", "unknown", "shared"]) await fixture(4, id);
  const [receipt] = await sql`INSERT INTO receipts (logical_key, service, purpose, subject, status, cost, response)
    VALUES ('main', 'test', 'group_article', 'article:priced', 'completed', 999, '{"private":"不应输出"}') RETURNING id`;
  await sql`UPDATE grouping_decisions SET receipt_id = ${receipt.id} WHERE article_id IN ('priced', 'shared')`;
  await sql`INSERT INTO receipt_attempts (receipt_id, attempt, service, origin, status, subject, cost, cost_basis, currency,
      reserved_cny, settled_cny, started_at, finished_at)
    SELECT ${receipt.id}, n, 'test', origin, status, subject, cost, basis, currency, 99, amount,
      '2026-01-04 00:01Z'::timestamptz, '2026-01-04 00:02Z'::timestamptz + CASE WHEN n = 6 THEN interval '2 hours' ELSE interval '0' END
    FROM (VALUES
      (1,'live','received',NULL,0.02,'actual','CNY',0.02),
      (2,'live','received','article:priced',0.01,'estimated','USD',0.071),
      (3,'live','received','',8,'actual','CNY',8),
      (4,'replay','received',NULL,8,'actual','CNY',8),
      (5,'live','unknown',NULL,8,'actual','CNY',NULL),
      (6,'live','received',NULL,8,'actual','CNY',8),
      (7,'live','received',NULL,NULL,NULL,NULL,NULL)
    ) t(n,origin,status,subject,cost,basis,currency,amount)`;
  const [review] = await sql`INSERT INTO receipts (logical_key, service, purpose, subject, status)
    VALUES ('review', 'test', 'group_review', 'article:review', 'completed') RETURNING id`;
  await sql`INSERT INTO receipt_attempts (receipt_id, attempt, service, status, settled_cny, started_at, finished_at)
    VALUES (${review.id}, 1, 'test', 'received', 7, '2026-01-04 00:01Z', '2026-01-04 00:02Z')`;
  await sql`UPDATE grouping_decisions SET receipt_id = ${review.id} WHERE article_id = 'review'`;
  const result = await replayGroupingCost(window(4));
  assert.deepEqual(result.primaryReceiptAmounts.direct, {
    decisions: 4, attributed: 1, unattributed: 3, unpricedAttempts: 1, settledAttempts: 2, settledCny: 0.091,
    byBasisAndCurrency: { actual_CNY: 0.02, estimated_USD: 0.01 },
  });
  assert.doesNotMatch(JSON.stringify(result), /不应输出/);
  assert.deepEqual(await replayGroupingCost(window(4)), result);
});

test("回放跨批次保留同一微秒的每篇稿，只在实际超出上限时标明截断", async () => {
  const until = new Date("2026-03-15T00:00:00Z");
  await sql`INSERT INTO articles(id,source_id,identity_key,url,title,discovered_at,timeline_at)
    SELECT 'cursor-'||i,'group-replay','cursor-'||i,'https://example.org/g/'||i,'cursor',
    '2026-03-14 01:00:00.123456+00','2026-03-14 01:00:00.123456+00' FROM generate_series(1,1002) i`;
  const result = await replayGroupingCost({ days: 1, limit: 1002, until });
  assert.equal(result.scanned, 1002);
  assert.equal(result.excluded.noDecision, 1002);
  assert.equal(result.truncated, false);
  assert.equal((await replayGroupingCost({ days: 1, limit: 1001, until })).truncated, true);
});
