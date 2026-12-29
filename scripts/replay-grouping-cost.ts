// node scripts/replay-grouping-cost.ts --days 7 --limit 5000 [--until 2026-12-29T00:00:00+08:00]
// 仅回放当时送审的候选与归组前已有的信号，不重跑模型、不改归属、不推算月度节省。
import { parseArgs } from "node:util";
import { closeDb, sql } from "@aihot/backend/db";

type Candidate = { id: number; evidence?: "same" | "different"; headline?: { joined?: boolean } };
type Attempt = { settled: number | null; cost: number | null; currency: string | null; basis: string | null };
type Sample = {
  article_id: string; decision_id: number | null; verdict: string | null; fact_id: number | null;
  candidates: Candidate[] | null; receipt_id: number | null; attempts: Attempt[] | null;
  excluded: string | null; relayer: boolean | null; credited: boolean;
};

// evidence 来自归组前的 compareOccurrence。模型的 relation、confidence、事后 joined 和
// restates_others 都不能用来猜它自己会怎么选。没有结构证据时，即使向量完全相同也不直判。
export function matchCandidate(candidates: Candidate[] | null) {
  if (!Array.isArray(candidates) || !candidates.length) return { reason: "noCandidates" } as const;
  const ids = new Set<number>();
  for (const c of candidates) {
    if (!Number.isSafeInteger(c?.id) || c.id < 1 || ids.has(c.id)
      || (c.evidence !== undefined && c.evidence !== "same" && c.evidence !== "different")) return { reason: "invalidSnapshot" } as const;
    ids.add(c.id);
  }
  if (candidates.some(c => c.evidence === "different")) return { reason: "conflict" } as const;
  const matches = candidates.filter(c => c.evidence === "same");
  if (!matches.length) return { reason: "noStrongEvidence" } as const;
  if (matches.length !== 1) return { reason: "multipleStrong" } as const;
  return { factId: matches[0].id } as const;
}

// fact.merge 会改写最后一次决定的 fact_id。目标已不在原候选中、与留存的 joined 快照矛盾
// 或新建目标反而在原候选中，都无法可靠对照。这里不能用当前代表稿去补当时的证据。
function comparable(row: Sample) {
  if (!row.fact_id || !Array.isArray(row.candidates)) return false;
  const merged = row.verdict === "same-fact";
  if (row.candidates.some(c => c?.id === row.fact_id) !== merged) return false;
  return row.candidates.every(c => !c?.headline || c.headline.joined === (merged && c.id === row.fact_id));
}

function costs(rows: Sample[]) {
  let settled = 0, settledAttempts = 0, unpricedAttempts = 0, attributed = 0;
  const amounts = new Map<string, number>();
  for (const row of rows) {
    let priced = false;
    for (const a of row.attempts ?? []) {
      const native = a.cost !== null && a.currency && /^[A-Z]{3}$/.test(a.currency) && (a.basis === "actual" || a.basis === "estimated");
      if (a.settled !== null) {
        settled += Math.round(a.settled * 1e6);
        settledAttempts++;
      }
      if (native) {
        const key = `${a.basis}_${a.currency}`;
        amounts.set(key, (amounts.get(key) ?? 0) + Math.round(a.cost! * 1e6));
      }
      if (a.settled === null && !native) unpricedAttempts++;
      else priced = true;
    }
    if (priced) attributed++;
  }
  return {
    decisions: rows.length, attributed, unattributed: rows.length - attributed, unpricedAttempts,
    settledAttempts, settledCny: settledAttempts ? settled / 1e6 : null,
    byBasisAndCurrency: Object.fromEntries(Array.from(amounts, ([key, value]) => [key, value / 1e6])),
  };
}

function evaluate(rows: Sample[]) {
  const excluded: Record<string, number> = {}, deferred: Record<string, number> = {};
  const rawCandidates = { same: 0, different: 0 }, rawArticles = { same: 0, different: 0, both: 0 };
  const excludedSameArticles: Record<string, number> = {};
  const eligibleArticles = { same: 0, different: 0, both: 0, relayer: 0, missingRole: 0 };
  const eligible: Sample[] = [], direct: Sample[] = [], agreed: Sample[] = [], disputed: Sample[] = [];
  let uniqueStrong = 0, strongRelayers = 0, historicalMerges = 0, uncoveredMerges = 0, wrongTarget = 0;
  const examples = { disputed: [] as object[], uncoveredMerges: [] as object[], agreed: [] as object[] };
  for (const row of rows) {
    // 一稿可以同时有同事实和冲突证据，或有多个同事实候选。诊断与直判分开计数。
    let same = 0, different = 0;
    for (const candidate of Array.isArray(row.candidates) ? row.candidates : []) {
      if (candidate?.evidence === "same") same++;
      if (candidate?.evidence === "different") different++;
    }
    rawCandidates.same += same;
    rawCandidates.different += different;
    if (same) rawArticles.same++;
    if (different) rawArticles.different++;
    if (same && different) rawArticles.both++;
    const match = matchCandidate(row.candidates);
    const exclusion = row.excluded ?? (match.reason === "invalidSnapshot" ? match.reason : !comparable(row) ? "unreliableTarget" : null);
    if (exclusion) {
      excluded[exclusion] = (excluded[exclusion] ?? 0) + 1;
      if (same) excludedSameArticles[exclusion] = (excludedSameArticles[exclusion] ?? 0) + 1;
      continue;
    }
    eligible.push(row);
    if (same) eligibleArticles.same++;
    if (different) eligibleArticles.different++;
    if (same && different) eligibleArticles.both++;
    if (row.relayer) eligibleArticles.relayer++;
    if (row.relayer === null) eligibleArticles.missingRole++;
    const merged = row.verdict === "same-fact";
    if (merged) historicalMerges++;
    if (match.factId) {
      uniqueStrong++;
      if (row.relayer) strongRelayers++;
    }
    const reason = match.reason ?? (!row.relayer ? "notRelayer" : !row.credited ? "noReprintCredit" : null);
    const proposal = reason ? null : match.factId;
    const example = { articleId: row.article_id, decisionId: row.decision_id, receiptId: row.receipt_id,
      historicalVerdict: row.verdict, historicalFactId: row.fact_id, proposedFactId: proposal, reason };
    if (reason) {
      deferred[reason] = (deferred[reason] ?? 0) + 1;
      if (merged) {
        uncoveredMerges++;
        if (examples.uncoveredMerges.length < 5) examples.uncoveredMerges.push(example);
      }
      continue;
    }
    direct.push(row);
    const ok = merged && proposal === row.fact_id;
    if (merged && !ok) wrongTarget++;
    (ok ? agreed : disputed).push(row);
    const samples = ok ? examples.agreed : examples.disputed;
    if (samples.length < 5) samples.push(example);
  }
  return {
    excluded, eligible: eligible.length, uniqueStrong, strongRelayers, deferred, direct: direct.length,
    diagnostics: { rawCandidates, rawArticles, excludedSameArticles, eligibleArticles },
    comparison: {
      historicalMerges, agreed: agreed.length, falseMerges: disputed.length, wrongTarget,
      missedMerges: uncoveredMerges + wrongTarget, uncoveredMerges,
    },
    primaryReceiptAmounts: { eligible: costs(eligible), direct: costs(direct), agreed: costs(agreed), disputed: costs(disputed) },
    examples,
    notes: [
      "按发现时间倒序取非回填稿，仅比较同版、无人工介入、单次归组、非精选且非精选候选的单一新闻。唯一与冲突仅限当时存下的送审候选。",
      "诊断中 rawCandidates 按候选计，其余按稿计。both 同时计入 same 与 different，角色缺失的稿件不能据此认作原创。",
      "转载要求预分析 relayer 及开头的转载或引述报道标志。这是保守代理条件，不能证明全文无增量。",
      "对照历史决定，非人工真值。误并含错目标，漏并含错目标和未覆盖的历史合并。未覆盖仍交原流程，并非实际漏并。",
      "仅统计可定位的 group_article 主回执成功实调。人民币结算与原币实报或估价为并列口径，不相加。缺金额非零元，回执金额不等于可节省金额。",
    ],
  };
}

export async function replayGroupingCost({ days = 7, limit = 5000, until = new Date() } = {}) {
  if (!Number.isInteger(days) || days < 1 || days > 31 || !Number.isInteger(limit) || limit < 1 || limit > 20000 || !Number.isFinite(+until)) {
    throw new Error("需要 --days 1–31、--limit 1–20000 和有效的 --until 时间");
  }
  const since = new Date(+until - days * 86400000);
  const rows = await sql.begin("isolation level repeatable read read only", async tx => {
    await tx`SET LOCAL statement_timeout = '15s'`;
    await tx`SET LOCAL lock_timeout = '2s'`;
    // 先走 articles_discovered_idx 限量，再按稿查决定、按主回执查流水。不能扫没有时间索引的归组历史。
    // 只让数据库判定署名，不取回正文、标题、模型请求和回复。仅对有强证据的转述稿读取开头。
    // 按发现时间和编号翻页，保留 PostgreSQL 时间精度。只核算通过初筛的主回执，
    // 大库中逐条读取已排除样本的回执曾超过单次查询时限。
    const sample: (Sample & { discovered: string })[] = [];
    while (sample.length <= limit) {
      const last = sample.at(-1);
      const count = Math.min(1000, limit + 1 - sample.length);
      const batch = await tx<(Sample & { discovered: string })[]>`
        WITH recent AS MATERIALIZED (
          SELECT id, source_id, discovered_at, grouping_status, revision FROM articles
          WHERE discovered_at >= ${since} AND discovered_at < ${until} AND NOT backfill
            ${last ? tx`AND (discovered_at,id) < (${last.discovered}::text::timestamptz,${last.article_id})` : tx``}
          ORDER BY discovered_at DESC, id DESC LIMIT ${count}
        ), evaluated AS MATERIALIZED (
          SELECT a.id AS article_id, a.discovered_at, d.created_at AS decided_at,
            d.id AS decision_id, d.verdict, d.fact_id, d.receipt_id,
            CASE WHEN jsonb_typeof(d.candidates) = 'array' THEN (
              SELECT coalesce(jsonb_agg(jsonb_build_object('id', c->'id')
                || CASE WHEN c ? 'evidence' THEN jsonb_build_object('evidence', c->'evidence') ELSE '{}'::jsonb END
                || CASE WHEN c ? 'headline' AND jsonb_typeof(c->'headline') = 'object'
                    THEN jsonb_build_object('headline', jsonb_build_object('joined', c->'headline'->'joined')) ELSE '{}'::jsonb END), '[]'::jsonb)
              FROM jsonb_array_elements(d.candidates) c
            ) END AS candidates,
            CASE
              WHEN d.id IS NULL THEN 'noDecision'
              WHEN d.verdict NOT IN ('same-fact','new-fact-in-story','new-story') THEN 'otherDecision'
              WHEN a.grouping_status <> 'complete' OR EXISTS (
                SELECT 1 FROM grouping_decisions g WHERE g.article_id = a.id AND g.id > d.id
              ) THEN 'regroupedOrPending'
              WHEN p.selected OR p.selection_candidate OR an.selected THEN 'selectedOrCandidate'
              WHEN p.article_id IS NULL OR NOT p.eligible OR p.visibility <> 'public' OR p.first_party OR p.channel <> 'news'
                OR s.tier = 'T1' OR s.participation_mode <> 'editorial' OR p.suppress_original THEN 'outsideNews'
              WHEN an.article_id IS DISTINCT FROM a.id OR an.input_revision <> a.revision OR an.created_at > d.created_at
                OR an.selected IS NULL OR (an.output->>'scope') IS DISTINCT FROM 'single' THEN 'uncertainInput'
              WHEN EXISTS (SELECT 1 FROM editorial_overrides o WHERE o.article_id = a.id)
                OR EXISTS (SELECT 1 FROM grouping_overrides o WHERE o.article_id = a.id)
                OR (SELECT f.manual FROM fact_articles f WHERE f.article_id = a.id AND f.manual LIMIT 1) THEN 'manual'
            END AS excluded,
            nullif(an.output->>'authorRole', '') = 'relayer' AS relayer,
            CASE WHEN an.output->>'authorRole' = 'relayer' AND d.candidates @> '[{"evidence":"same"}]'::jsonb THEN (
              SELECT left(coalesce(nullif(m.body_text,''),m.excerpt,''), 240) ~
                '^[[:space:]　]*(【转载】|((本文|本篇)?(转载自|转自|转载来源[：:]))|据[^，。；！？[:space:]]{2,24}报道[，,：:])'
              AND (m.title || left(coalesce(nullif(m.body_text,''),m.excerpt,''), 240)) !~
                '独家|实测|试驾|原创|本报记者|本报采访|本站采访|我们获悉|我们采访'
              FROM articles m WHERE m.id = a.id
            ) ELSE false END AS credited
          FROM recent a JOIN sources s ON s.id = a.source_id
          LEFT JOIN LATERAL (
            SELECT id, fact_id, verdict, candidates, receipt_id, created_at
            FROM grouping_decisions WHERE article_id = a.id AND created_at < ${until} ORDER BY id LIMIT 1
          ) d ON true
          LEFT JOIN LATERAL (
            SELECT article_id, analysis_id, selected, selection_candidate, eligible, visibility, first_party, channel, suppress_original
            FROM publications WHERE article_id = a.id LIMIT 1
          ) p ON true
          LEFT JOIN LATERAL (
            SELECT article_id, input_revision, created_at, selected, output FROM analyses WHERE id = p.analysis_id LIMIT 1
          ) an ON true
        )
        SELECT e.*, e.discovered_at::text AS discovered, CASE WHEN excluded IS NULL AND receipt_id IS NOT NULL THEN (
          SELECT jsonb_agg(jsonb_build_object('settled', t.settled_cny, 'cost', t.cost,
            'currency', t.currency, 'basis', t.cost_basis))
          FROM receipt_attempts t JOIN receipts r ON r.id = t.receipt_id
          WHERE t.receipt_id = e.receipt_id AND r.purpose = 'group_article'
            AND t.origin = 'live' AND t.status = 'received' AND coalesce(t.subject, r.subject) = 'article:' || e.article_id
            AND t.started_at >= e.discovered_at AND t.finished_at <= e.decided_at
        ) END AS attempts
        FROM evaluated e ORDER BY e.discovered_at DESC, e.article_id DESC`;
      sample.push(...batch);
      if (batch.length < count) break;
    }
    return sample;
  });
  const sample = rows.slice(0, limit);
  return { since, until, limit, truncated: rows.length > limit, scanned: sample.length, ...evaluate(sample) };
}

if (import.meta.main) {
  try {
    const { values: args } = parseArgs({ options: { days: { type: "string" }, limit: { type: "string" }, until: { type: "string" } } });
    if (args.until !== undefined && !/(?:Z|[+-]\d\d:\d\d)$/.test(args.until)) throw new Error("--until 请提供带时区的 ISO 时间");
    const result = await replayGroupingCost({ days: Number(args.days ?? 7), limit: Number(args.limit ?? 5000),
      until: args.until === undefined ? undefined : new Date(args.until) });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await closeDb();
  }
}
