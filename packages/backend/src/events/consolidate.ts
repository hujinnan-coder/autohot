// Story consolidation (group.ts calls it after a decision). Stories a report is firmly tied to may be
// one story that grew two roots: their roots are compared directly and merge only when both models
// see one story. Stories that stay apart though reports keep tying them list each other as related
// events (linkRelatedStories, hourly).
import { deferUnknown } from "./sweepReceipt.ts";
import { modelRoute } from "../editorial/models.ts";
import { beijingDate, beijingTime } from "@aihot/contracts/time";
import { sql } from "../db.ts";
import { chatJson } from "../providers/llm.ts";
import { completeReceipt } from "../providers/receipts.ts";
import { groupingEvidenceCondition } from "../publication/scope.ts";
import { mergeStoryInto, MergeBudgetExceeded } from "./merge.ts";
import { RECALL_DAYS, recallFacts, rootFactOf } from "./recall.ts";
import { firmTie, latestJudgements, RELATED_MIN_REPORTS } from "./related.ts";
import {
  PAIR_SYSTEM, PairSchema, RELATE_PROMPT_VERSION, STORY_REVIEW_MIN_CONFIDENCE, firmlyTied, pairUser, reportText,
  type Relation, type ReportView,
} from "./relate.ts";

interface StoryReport {
  storyId: number;
  report: ReportView;
}

interface StoryRoot extends StoryReport {
  at: Date;
  /** The story started as a multi-topic digest: never merged. */
  roundup: boolean;
}

/** A model-managed story's root; editor-confirmed identities are excluded before paid comparison. */
async function storyRoot(storyId: number): Promise<StoryRoot | null> {
  const [row] = await sql<{
    subject: string | null; action: string | null; object: string | null; occurred_at: Date | null;
    title: string; summary: string | null; source: string; first_party: boolean; at: Date | null; publicationTime: string | null; started_at: Date; roundup: boolean;
  }[]>`
    SELECT f.subject, f.action, f.object, f.occurred_at, p.title, p.summary, s.name AS source, (s.tier = 'T1') AS first_party,
           p.published_at AS at, a.publication_time AS "publicationTime",
           (SELECT min(coalesce(q.published_at, q.discovered_at)) FROM fact_articles z JOIN publications q ON q.article_id = z.article_id
            WHERE z.fact_id = f.id AND z.role IN ('primary', 'report') AND ${groupingEvidenceCondition(sql`z.article_id`)}) AS started_at,
           EXISTS (SELECT 1 FROM grouping_decisions d WHERE d.article_id = fa.article_id AND d.verdict = 'roundup') AS roundup
    FROM facts f
    JOIN stories st ON st.id = f.story_id AND st.origin <> 'manual'
    JOIN fact_articles fa ON fa.fact_id = f.id AND fa.role IN ('primary', 'report') AND ${groupingEvidenceCondition(sql`fa.article_id`)}
    JOIN publications p ON p.article_id = fa.article_id
    JOIN articles a ON a.id = p.article_id
    JOIN sources s ON s.id = p.source_id
    WHERE f.id = ${rootFactOf(storyId)}
    ORDER BY (fa.role = 'primary') DESC, p.timeline_at ASC
    LIMIT 1`;
  if (!row) return null;
  return {
    storyId, at: row.started_at, roundup: row.roundup,
    report: {
      title: row.title, source: row.source, firstParty: row.first_party, at: row.at, publicationTime: row.publicationTime, summary: row.summary,
      frame: { subject: row.subject, action: row.action, object: row.object, occurredAt: row.occurred_at ? beijingDate(row.occurred_at) : null },
    },
  };
}

async function judgeStories(capability: "group" | "groupReview", a: StoryReport, b: StoryReport): Promise<{ relation: Relation; confidence: number; difference: string; receiptId: number }> {
  const res = await chatJson({
    ...await modelRoute(capability), purpose: capability === "group" ? "group_story" : "group_story_review", subject: `story:${a.storyId}:${b.storyId}`,
    promptVersion: RELATE_PROMPT_VERSION, system: PAIR_SYSTEM, user: pairUser(a.report, b.report), schema: PairSchema, temperature: 0, maxTokens: 400,
  });
  return { relation: res.data.relation, confidence: res.data.confidence, difference: res.data.difference, receiptId: res.receiptId };
}

export async function liveStory(id: number): Promise<number | null> {
  const [story] = await sql<{ id: number }[]>`
    WITH RECURSIVE chain AS (
      SELECT id, merged_into FROM stories WHERE id = ${id}
      UNION ALL
      SELECT s.id, s.merged_into FROM stories s JOIN chain c ON s.id = c.merged_into
    )
    SELECT id FROM chain WHERE merged_into IS NULL`;
  return story ? Number(story.id) : null;
}

export interface Consolidation {
  from: number;
  into: number;
  /** Both models saw one story and the two merged. */
  merge: boolean;
  first: Relation;
  second: Relation | null;
  fromTitle: string;
  intoTitle: string;
  difference: string;
}

/**
 * Stories a report is firmly tied to may be one story that grew two roots. Their roots are compared
 * directly, the earliest against each of the others, and a story merges into the earliest only when
 * the judge and then the review model both see one occurrence or a direct development: a report tied
 * to two different events (a comparison, a roundup) cannot fuse them on its own.
 */
/** Representative report of one fact: prefer a report carrying a concrete summary, then primary, then earliest. */
async function factReportView(factId: number): Promise<(StoryReport & { factId: number }) | null> {
  const [row] = await sql<{
    fact_id: number; story_id: number; subject: string | null; action: string | null; object: string | null; occurred_at: Date | null;
    title: string; summary: string | null; source: string; first_party: boolean; at: Date | null; publicationTime: string | null;
  }[]>`
    SELECT DISTINCT ON (fa.fact_id) f.id AS fact_id, f.story_id, f.subject, f.action, f.object, f.occurred_at,
           p.title, p.summary, s.name AS source, (s.tier = 'T1') AS first_party, p.published_at AS at, a.publication_time AS "publicationTime"
    FROM fact_articles fa
    JOIN facts f ON f.id = fa.fact_id AND f.id = ${factId}
    JOIN stories st ON st.id = f.story_id AND st.origin <> 'manual' AND st.merged_into IS NULL
    JOIN publications p ON p.article_id = fa.article_id
    JOIN articles a ON a.id = p.article_id
    JOIN sources s ON s.id = p.source_id
    WHERE fa.role IN ('primary', 'report') AND ${groupingEvidenceCondition(sql`fa.article_id`)}
    ORDER BY fa.fact_id, (char_length(coalesce(p.summary, '')) >= 80) DESC, (fa.role = 'primary') DESC, p.timeline_at ASC
    LIMIT 1`;
  if (!row) return null;
  return {
    factId: Number(row.fact_id),
    storyId: Number(row.story_id),
    report: {
      title: row.title, source: row.source, firstParty: row.first_party, at: row.at, publicationTime: row.publicationTime, summary: row.summary,
      frame: { subject: row.subject, action: row.action, object: row.object, occurredAt: row.occurred_at ? beijingDate(row.occurred_at) : null },
    },
  };
}

/** What the story is about now for bridge merging: its newest fact holding a public card, else storyLatest.
 *  Unlike storyLatest's bare newest fact, an unselected stray development does not displace the line's news. */
async function storyCurrent(storyId: number): Promise<StoryReport | null> {
  const [row] = await sql<{ fact_id: number }[]>`
    SELECT p.fact_id FROM publications p JOIN facts f ON f.id = p.fact_id
    WHERE f.story_id = ${storyId} AND p.selected AND p.visibility = 'public' AND p.seat AND p.fact_id IS NOT NULL
    ORDER BY p.timeline_at DESC, p.article_id LIMIT 1`;
  if (row) {
    const view = await factReportView(Number(row.fact_id));
    if (view && view.storyId === storyId) return { storyId, report: view.report };
  }
  return storyLatest(storyId);
}

async function runPairMerge(from: StoryReport, into: StoryReport, budgetMs: number, reasonPrefix: string):
  Promise<{ merge: boolean; approved: boolean; first: Relation; second: Relation | null; difference: string }> {
  const fromId = from.storyId, intoId = into.storyId;
  const first = await judgeStories("group", into, from);
  await completeReceipt(sql, first.receiptId);
  if (!firmlyTied(first.relation, first.confidence)) {
    return { merge: false, approved: false, first: first.relation, second: null, difference: first.difference };
  }
  // The review model reads the pair the other way round.
  const second = await judgeStories("groupReview", from, into);
  await completeReceipt(sql, second.receiptId);
  const approved = firmlyTied(second.relation, second.confidence, STORY_REVIEW_MIN_CONFIDENCE);
  if (!approved) return { merge: false, approved: false, first: first.relation, second: second.relation, difference: first.difference || second.difference };
  try {
    const done = await mergeStoryInto(fromId, intoId,
      `${reasonPrefix}（${first.relation}，复核 ${second.relation}）：${from.report.title}｜${into.report.title}`, "grouping", { budgetMs });
    if (done) return { merge: true, approved: true, first: first.relation, second: second.relation, difference: first.difference || second.difference };
    await enqueueStoryMerge(fromId, intoId, `${reasonPrefix}（两次判定批准）`, "mergeStoryInto 返回空（状态竞态）");
    return { merge: false, approved: true, first: first.relation, second: second.relation, difference: first.difference || second.difference };
  } catch (error) {
    if (!isTransientMergeError(error)) throw error;
    await enqueueStoryMerge(fromId, intoId, `${reasonPrefix}（两次判定批准）`, String(error).slice(0, 200));
    return { merge: false, approved: true, first: first.relation, second: second.relation, difference: "合并超出预算或锁等待超时已整体回滚，转入重试队列" };
  }
}

export async function consolidate(storyIds: number[], opts: { bridgeFactIds?: number[] } = {}): Promise<Consolidation[]> {
  const live = new Set<number>();
  for (const id of storyIds) {
    const s = await liveStory(id);
    if (s !== null) live.add(s);
  }
  if (live.size < 2) return [];
  const roots = (await Promise.all([...live].map(storyRoot))).filter((r): r is StoryRoot => !!r && !r.roundup);
  if (roots.length < 2) return [];
  roots.sort((x, y) => x.at.getTime() - y.at.getTime() || x.storyId - y.storyId);
  const [anchor, ...others] = roots as [StoryRoot, ...StoryRoot[]];
  const out: Consolidation[] = [];
  for (const other of others) {
    const base = { from: other.storyId, into: anchor.storyId, fromTitle: other.report.title, intoTitle: anchor.report.title };
    const rootRun = await runPairMerge(other, anchor, KEY_MERGE_BUDGET_MS, "同一事件");
    if (rootRun.merge) {
      out.push({ ...base, merge: true, first: rootRun.first, second: rootRun.second, difference: rootRun.difference });
      continue;
    }
    // A story's root may be an earlier teaser or sighting while the report bridged a later fact (a
    // patent publication, a filing). Compare the bridging facts themselves once roots declined;
    // merge stories (their facts stay separate) only when both models tie the bridge views too.
    let fallbackMerged: Consolidation | null = null;
    if (opts.bridgeFactIds?.length) {
      const bridgeViews = (await Promise.all(opts.bridgeFactIds.map(factReportView))).filter((v): v is NonNullable<typeof v> => !!v && live.has(v.storyId));
      const fromBridge = bridgeViews.find((v) => v.storyId === other.storyId) ?? null;
      const intoBridge = bridgeViews.find((v) => v.storyId === anchor.storyId) ?? null;
      const fromCur = fromBridge ? { storyId: fromBridge.storyId, report: fromBridge.report } : await storyCurrent(other.storyId);
      const intoCur = intoBridge ? { storyId: intoBridge.storyId, report: intoBridge.report } : await storyCurrent(anchor.storyId);
      if (fromCur && intoCur && !(fromCur.report.title === other.report.title && intoCur.report.title === anchor.report.title)) {
        const fb = await runPairMerge(fromCur, intoCur, KEY_MERGE_BUDGET_MS, "同一事件桥接事实");
        if (fb.merge) fallbackMerged = { ...base, merge: true, first: fb.first, second: fb.second, difference: fb.difference };
      }
    }
    if (fallbackMerged) out.push(fallbackMerged);
    else out.push({ ...base, merge: false, first: rootRun.first, second: rootRun.second, difference: rootRun.difference });
  }
  return out;
}

/**
 * A multi-topic digest is a report of the story's root fact (digests now only mention facts, so this
 * marks older stories; one that mentions the root does not count): the story is neither merged nor
 * linked.
 */
const startedByRoundup = (story: ReturnType<typeof sql>) => sql`EXISTS (
  SELECT 1 FROM fact_articles r JOIN grouping_decisions d ON d.article_id = r.article_id AND d.verdict = 'roundup'
  WHERE r.fact_id = ${rootFactOf(story)} AND r.role <> 'mention' AND ${groupingEvidenceCondition(sql`r.article_id`)})`;

/**
 * Stories that stay apart although reports tie them (a reaction, a development of a later fact, a
 * comparison) list each other as related events: at least two reports whose latest judgement
 * (related.ts, the same one public reads check) falls in the recall window, each firmly tied to a fact
 * of the other story, none of them a roundup, neither story started by one. A single tie is too often a stray answer about one candidate among many. Links are only
 * added; public reads check saved bridge evidence after explicit changes, independently of the
 * recall window. A merged story drops out where links are read.
 */
export async function linkRelatedStories(): Promise<{ added: number }> {
  const [row] = await sql<{ added: number }[]>`
    WITH latest AS (${latestJudgements(sql`d.created_at > now() - make_interval(days => ${RECALL_DAYS})`)}),
    ties AS (
      SELECT DISTINCT l.article_id, own.story_id AS a, other.story_id AS b
      FROM latest l
      JOIN fact_articles fa ON fa.article_id = l.article_id AND fa.role IN ('primary', 'report') AND ${groupingEvidenceCondition(sql`fa.article_id`)}
      JOIN facts own ON own.id = fa.fact_id
      CROSS JOIN LATERAL jsonb_array_elements(l.candidates) c
      JOIN facts other ON other.id = (c->>'id')::bigint
      WHERE ${firmTie(sql`l`, sql`c`)} AND other.story_id <> own.story_id),
    pairs AS (
      SELECT least(a, b) AS x, greatest(a, b) AS y FROM ties GROUP BY 1, 2 HAVING count(DISTINCT article_id) >= ${RELATED_MIN_REPORTS}),
    linked AS (
      SELECT p.x, p.y FROM pairs p
      JOIN stories sx ON sx.id = p.x AND sx.merged_into IS NULL
      JOIN stories sy ON sy.id = p.y AND sy.merged_into IS NULL
      WHERE NOT ${startedByRoundup(sql`p.x`)} AND NOT ${startedByRoundup(sql`p.y`)}),
    added AS (
      INSERT INTO story_links (story_id, other_id, relation)
      SELECT x, y, 'related' FROM linked UNION ALL SELECT y, x, 'related' FROM linked
      ON CONFLICT (story_id, other_id) DO NOTHING RETURNING 1)
    SELECT count(*)::int AS added FROM added`;
  return { added: row?.added ?? 0 };
}

/** The fact a story culminates in now: its newest eligible fact by the members' latest publication. */
const latestFactOf = (story: ReturnType<typeof sql> | number) => sql`(
  SELECT y.id FROM facts y
  JOIN fact_articles z ON z.fact_id = y.id AND z.role IN ('primary', 'report') AND ${groupingEvidenceCondition(sql`z.article_id`)}
  JOIN publications q ON q.article_id = z.article_id
  WHERE y.story_id = ${story}
  GROUP BY y.id
  ORDER BY max(coalesce(q.published_at, q.discovered_at)) DESC, y.id DESC
  LIMIT 1)`;

/** What the story is now, not what it started as: the latest major fact's representative report.
 *  A launch burst splits stories whose roots differ (a teaser, guess-the-price posts) while both
 *  lines end in the same happening — the sweep below compares these views, not the roots. */
async function storyLatest(storyId: number): Promise<StoryReport | null> {
  const [row] = await sql<{
    subject: string | null; action: string | null; object: string | null; occurred_at: Date | null;
    title: string; summary: string | null; source: string; first_party: boolean; at: Date | null; publicationTime: string | null;
  }[]>`
    SELECT f.subject, f.action, f.object, f.occurred_at, p.title, p.summary, s.name AS source, (s.tier = 'T1') AS first_party,
           p.published_at AS at, a.publication_time AS "publicationTime"
    FROM facts f
    JOIN stories st ON st.id = f.story_id AND st.origin <> 'manual'
    JOIN fact_articles fa ON fa.fact_id = f.id AND fa.role IN ('primary', 'report') AND ${groupingEvidenceCondition(sql`fa.article_id`)}
    JOIN publications p ON p.article_id = fa.article_id
    JOIN articles a ON a.id = p.article_id
    JOIN sources s ON s.id = p.source_id
    WHERE f.id = ${latestFactOf(storyId)}
    ORDER BY p.timeline_at DESC, p.article_id
    LIMIT 1`;
  if (!row) return null;
  return {
    storyId,
    report: {
      title: row.title, source: row.source, firstParty: row.first_party, at: row.at, publicationTime: row.publicationTime, summary: row.summary,
      frame: { subject: row.subject, action: row.action, object: row.object, occurredAt: row.occurred_at ? beijingDate(row.occurred_at) : null },
    },
  };
}

/**
 * How many same-product pairs one sweep looks at. Receipts make looking at an unchanged pair free again,
 * so this bounds one run's reads and is not meant to select. It was 10 with the oldest line first
 * 12-22→25: 87 of 97 qualifying pairs (beside a 521-report line, six lines one burst opened) were
 * never once compared while the same ten were re-read every hour, and nothing merged in 84 runs.
 * A set larger than this keeps the lines opened last and drops the oldest.
 */
const KEY_PAIR_LIMIT = 200;
const KEY_WINDOW_DAYS = 7;
// 12-22 赛豆案：爆发的报道摊在被劈开的多条线上（三线精选 3/1/0），双线各 ≥3 的门槛凑不齐——改成
// 合计 ≥3；碎线由报道数门槛挡住（至少一线 ≥10 篇报道才值得买判定）。
const KEY_MIN_SELECTED = 3;
const KEY_MIN_REPORTS = 10;
/**
 * Merges one inline sweep makes. `mergeStoryInto` now republishes only the dissolving line's reports
 * (not both lines), and every approved merge is also queued in story_merge_queue so a cap or a lock
 * timeout defers a pair to retry rather than dropping it. 3 per hour drains a backlog without letting
 * one sweep hold rows continuously.
 */
/**
 * Merges one inline sweep makes. `mergeStoryInto` now republishes only the dissolving line's reports
 * (not both lines), and every approved merge is also queued in story_merge_queue so a cap or a lock
 * timeout defers a pair to retry rather than dropping it. 3 per hour drains a backlog without letting
 * one sweep hold rows continuously.
 */
const KEY_MERGE_LIMIT = 3;
/**
 * Dissolving-line articles above which inline merging waits (per-merge `budgetMs` bounds the actual
 * run). Measured on `from` alone, because that is the set republished after a merge: absorbing a
 * 2-report split into a 1,200-report main line republishes 2 reports, not 1,202 (12-26's 24-minute
 * incident was 3 reports merging into 1,185 when both lines were republished).
 */
const KEY_MERGE_REPORTS = 250;
/** Overnight (01:00-06:00 Beijing) two genuinely large approved lines may merge with a wider cap/budget. */
const KEY_OVERNIGHT_FROM_REPORTS = 1500;
const KEY_OVERNIGHT_MERGE_BUDGET_MS = 600_000;
/** Whole-hourly-sweep wall-clock budget; past it, merges defer to the next hour. */
const KEY_SWEEP_BUDGET_MS = 12 * 60_000;
/**
 * What a merge may run past that before it rolls back whole (merge.ts, `budgetMs`): the ceiling when
 * the system is slower than it was when KEY_MERGE_REPORTS was measured.
 */
const KEY_MERGE_BUDGET_MS = 240_000;

const isTransientMergeError = (error: unknown) =>
  error instanceof MergeBudgetExceeded || ["57014", "55P03", "40P01"].includes(String((error as { code?: string } | null)?.code ?? ""));

async function enqueueStoryMerge(fromId: number, intoId: number, reason: string, lastError: string | null = null): Promise<void> {
  await sql`
    INSERT INTO story_merge_queue (from_story, into_story, reason, last_error, updated_at)
    VALUES (${fromId}, ${intoId}, ${reason}, ${lastError}, now())
    ON CONFLICT (from_story, into_story) DO UPDATE
    SET reason = EXCLUDED.reason, last_error = EXCLUDED.last_error, updated_at = now()`;
}

async function overnightWindow(): Promise<boolean> {
  const [row] = await sql<{ instant: Date }[]>`SELECT now() AS instant`;
  const time = beijingTime(row.instant);
  return "01:00" <= time && time < "06:00";
}

export interface KeyConsolidation {
  productKey: string;
  from: number;
  into: number;
  /** Merged on this run. False when a pass declined, when grouping may not change the pair, or when deferred. */
  merge: boolean;
  /** Both passes saw one occurrence and the merge waits for a later run: queued or deferred by cap/budget. */
  deferred: boolean;
  /** Both passes saw one occurrence, but the dissolving line exceeds this window's inline size cap. */
  oversize: boolean;
  /** It was tried and rolled back whole: the merge ran past its budget or lock timeout. */
  overran: boolean;
  first: Relation;
  second: Relation | null;
  firstConfidence: number;
  secondConfidence: number | null;
}

/**
 * The product-key sweep (stories.key-consolidate, hourly): two live stories of one product can share
 * enough selected reports between them to suspect a split (12-20: one launch ran as two hot-list
 * entries for a day). Roots would say "different" (teaser vs guess-the-price), so both models compare
 * the stories' latest major facts, and the bar is stricter than consolidate(): only SAME_OCCURRENCE on
 * both passes merges — a product key alone is weak evidence, and teaser→launch or launch→milestone are
 * separate roots that grouping normally attaches as facts of one story, so SAME_STORY stays apart.
 * Merges into the line opened first, the one readers already follow.
 */
export async function consolidateProductKeys(opts: { overnight?: boolean } = {}, pass = { lostAnswer: false }): Promise<{ pairs: number; merged: number; skipped: number; blockedReceipts: number[]; results: KeyConsolidation[] }> {
  const rows = await sql<{ product_key: string; a: number; b: number; from_articles: number }[]>`
    SELECT product_key, a, b, b_articles AS from_articles FROM (
      SELECT a.product_key, a.id AS a, b.id AS b,
        (SELECT count(DISTINCT fa.article_id) FROM fact_articles fa JOIN facts f ON f.id = fa.fact_id WHERE f.story_id = b.id) AS b_articles
      FROM stories a JOIN stories b ON a.id < b.id
        AND (a.product_key = b.product_key
          -- 同一款车的 key 会随报道写法漂移（12-22 赛豆：12-05 的线提了「赛豆AIVA ME7」，爆发期的新线提
          -- 「AIVA ME7」），互为包含也算一对；模型判读兜住真不同车型的对（蔚来ET5 vs 蔚来ET5T）。两边都要
          -- 够长才放宽：短 key（问界M7 的「M7」）包含在别的写法里太泛，只认精确相等。
          OR (char_length(a.product_key) >= 4 AND char_length(b.product_key) >= 4
            AND (position(b.product_key in a.product_key) > 0 OR position(a.product_key in b.product_key) > 0)))
      WHERE a.merged_into IS NULL AND b.merged_into IS NULL AND a.product_key IS NOT NULL AND b.product_key IS NOT NULL
        AND a.origin <> 'manual' AND b.origin <> 'manual'
        AND a.latest_at > now() - make_interval(days => ${KEY_WINDOW_DAYS})
        AND b.latest_at > now() - make_interval(days => ${KEY_WINDOW_DAYS})
        AND (SELECT count(*) FROM publications p WHERE p.story_id = a.id AND p.selected)
          + (SELECT count(*) FROM publications p WHERE p.story_id = b.id AND p.selected) >= ${KEY_MIN_SELECTED}
        AND ((SELECT count(*) FROM fact_articles fa JOIN facts f ON f.id = fa.fact_id WHERE f.story_id = a.id) >= ${KEY_MIN_REPORTS}
          OR (SELECT count(*) FROM fact_articles fa JOIN facts f ON f.id = fa.fact_id WHERE f.story_id = b.id) >= ${KEY_MIN_REPORTS})
        AND NOT ${startedByRoundup(sql`a.id`)} AND NOT ${startedByRoundup(sql`b.id`)}) pair
    -- The line opened last goes first. A burst opens a line within the hour, and that is when both
    -- lines' latest facts still tell the same happening; days on, the split itself has made them read
    -- as two stages (12-22 赛豆: the old line's latest fact stayed at the unveiling while the pre-sale
    -- reports all landed on the new ones). By line id, not by first_report_at: an older report joining
    -- a line moves that back (group.ts), so a line opened yesterday can carry last week's date.
    ORDER BY b DESC, a DESC LIMIT ${KEY_PAIR_LIMIT}`;
  const blockedReceipts: number[] = [];
  const skipUnknown = deferUnknown(blockedReceipts, pass);
  const results: KeyConsolidation[] = [];
  const overnight = opts.overnight ?? await overnightWindow();
  const fromCap = overnight ? KEY_OVERNIGHT_FROM_REPORTS : KEY_MERGE_REPORTS;
  const budgetMs = overnight ? KEY_OVERNIGHT_MERGE_BUDGET_MS : KEY_MERGE_BUDGET_MS;
  const startedAt = Date.now();
  let merged = 0;
  let skipped = 0;
  // Set when a merge ran past its budget: the system is slower than the ceiling assumed, so the pairs
  // after it wait for a later run rather than each taking the same minutes.
  let halted = false;
  for (const row of rows) {
    if (Date.now() - startedAt > KEY_SWEEP_BUDGET_MS) halted = true;
    // a.id < b.id: a is the line opened first, and b merges into it. By line id here as well — a line's
    // first_report_at moves back when an older report joins it, which would turn the way round.
    const a = await storyLatest(row.a);
    const b = await storyLatest(row.b);
    if (!a || !b) {
      skipped += 1;
      continue;
    }
    const first = await judgeStories("group", a, b).catch(skipUnknown);
    if (first === null) { skipped += 1; continue; }
    await completeReceipt(sql, first.receiptId);
    const same = (x: { relation: Relation; confidence: number }) => x.relation === "SAME_OCCURRENCE" && x.confidence >= STORY_REVIEW_MIN_CONFIDENCE;
    if (!same(first)) {
      results.push({ productKey: row.product_key, from: row.b, into: row.a, merge: false, deferred: false, oversize: false, overran: false, first: first.relation, second: null, firstConfidence: first.confidence, secondConfidence: null });
      continue;
    }
    // The review model reads the pair the other way round.
    const second = await judgeStories("groupReview", b, a).catch(skipUnknown);
    if (second === null) { skipped += 1; continue; }
    await completeReceipt(sql, second.receiptId);
    if (!same(second)) {
      results.push({ productKey: row.product_key, from: row.b, into: row.a, merge: false, deferred: false, oversize: false, overran: false, first: first.relation, second: second.relation, firstConfidence: first.confidence, secondConfidence: second.confidence });
      continue;
    }
    // Still judged: both passes are then cached, and the run that merges it buys nothing.
    const oversize = row.from_articles > fromCap;
    const deferred = !oversize && (merged >= KEY_MERGE_LIMIT || halted);
    let done = false;
    let overran = false;
    if (!oversize && !deferred) {
      try {
        done = !!await mergeStoryInto(row.b, row.a,
          `同一车型同一发生事件（同车型整合，两次判定 SAME_OCCURRENCE）：${b.report.title}｜${a.report.title}`, "grouping", { budgetMs });
      } catch (error) {
        if (!isTransientMergeError(error)) throw error;
        overran = true;
        halted = true;
      }
    }
    if (done) {
      merged += 1;
      await sql`DELETE FROM story_merge_queue WHERE from_story = ${row.b} AND into_story = ${row.a}`;
    } else {
      // Every double-approved pair gets a persistent retry ticket — oversize/overran no longer sit in
      // an hourly loop with no way forward.
      await enqueueStoryMerge(row.b, row.a, `同车型两次 SAME_OCCURRENCE 批准：${b.report.title}｜${a.report.title}`,
        oversize ? `from 线 ${row.from_articles} 篇超当前窗口上限 ${fromCap}` : overran ? "预算或锁等待超时回滚" : deferred ? "本轮合并额度或总时限已到" : "目标或来源状态已变化");
    }
    results.push({ productKey: row.product_key, from: row.b, into: row.a, merge: done, deferred, oversize, overran, first: first.relation, second: second.relation, firstConfidence: first.confidence, secondConfidence: second.confidence });
  }
  return { pairs: rows.length, merged, skipped, blockedReceipts, results };
}

/**
 * Retries double-approved story merges that could not finish inline (queued in story_merge_queue, or
 * queued by an operator sweep). Costs no model calls. Pairs whose stories merged, vanished or became
 * editor-confirmed drop out of the queue.
 */
export async function healApprovedMerges(opts: { limit?: number } = {}): Promise<{ tried: number; merged: number; remaining: number; items: Array<{ from: number; into: number; merge: boolean }> }> {
  const limit = opts.limit ?? 6;
  const overnight = await overnightWindow();
  const budgetMs = overnight ? KEY_OVERNIGHT_MERGE_BUDGET_MS : KEY_MERGE_BUDGET_MS;
  const rows = await sql<{ from_story: number; into_story: number; reason: string }[]>`
    SELECT from_story, into_story, reason FROM story_merge_queue ORDER BY updated_at ASC, from_story ASC LIMIT ${limit}`;
  const items: Array<{ from: number; into: number; merge: boolean }> = [];
  let merged = 0;
  for (const row of rows) {
    const fromId = Number(row.from_story), intoId = Number(row.into_story);
    const [state] = await sql<{ from_live: boolean; into_live: boolean; from_manual: boolean; into_manual: boolean }[]>`
      SELECT sf.merged_into IS NULL AS from_live, si.merged_into IS NULL AS into_live,
             sf.origin = 'manual' AS from_manual, si.origin = 'manual' AS into_manual
      FROM stories sf, stories si WHERE sf.id = ${fromId} AND si.id = ${intoId}`;
    if (!state || !state.from_live || !state.into_live || state.from_manual || state.into_manual) {
      await sql`DELETE FROM story_merge_queue WHERE from_story = ${fromId} AND into_story = ${intoId}`;
      continue;
    }
    let done = false;
    let lastError: string | null = null;
    try {
      done = !!await mergeStoryInto(fromId, intoId, `重试已批准合并：${row.reason}`, "grouping", { budgetMs });
      if (!done) lastError = "mergeStoryInto 返回空";
    } catch (error) {
      if (!isTransientMergeError(error)) throw error;
      lastError = String(error).slice(0, 240);
    }
    if (done) {
      await sql`DELETE FROM story_merge_queue WHERE from_story = ${fromId} AND into_story = ${intoId}`;
      merged += 1;
    } else if (lastError === "mergeStoryInto 返回空") {
      const [still] = await sql<{ live: boolean }[]>`SELECT merged_into IS NULL AS live FROM stories WHERE id = ${fromId}`;
      if (!still?.live) await sql`DELETE FROM story_merge_queue WHERE from_story = ${fromId} AND into_story = ${intoId}`;
      else await sql`UPDATE story_merge_queue SET attempts = attempts + 1, last_error = ${lastError}, updated_at = now() WHERE from_story = ${fromId} AND into_story = ${intoId}`;
    } else {
      await sql`UPDATE story_merge_queue SET attempts = attempts + 1, last_error = ${lastError}, updated_at = now() WHERE from_story = ${fromId} AND into_story = ${intoId}`;
    }
    items.push({ from: fromId, into: intoId, merge: done });
  }
  const [left] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM story_merge_queue`;
  return { tried: items.length, merged, remaining: Number(left?.n ?? 0), items };
}

/** Live, non-manual, non-roundup story condition (SQL column prefix alias). */
function eligibleStorySql(a: ReturnType<typeof sql>) {
  return sql`${a}.merged_into IS NULL AND ${a}.origin <> 'manual' AND ${a}.latest_at > now() - make_interval(days => ${KEY_WINDOW_DAYS}) AND NOT ${startedByRoundup(sql`${a}.id`)}`;
}

export interface BridgeConsolidation {
  kind: "bridge" | "recall";
  from: number;
  into: number;
  merge: boolean;
  first: Relation;
  second: Relation | null;
}

/**
 * Cross-product / null-product_key split sweep, run in stories.key-consolidate after the product-key sweep:
 * - bridge pairs: two stories that at least two recent reports each firmly tied them to (related.ts firmTie),
 *   regardless of whether product_key is null or spelled differently (尊界SUV vs null on the WIPO patent). The
 *   two bridging facts themselves are compared and merge only when both pair models say SAME_OCCURRENCE or
 *   SAME_STORY — facts stay separate, the two story timelines unite.
 * - recall pairs: a product_key-less story with a public card is embedded against recent facts; near
 *   neighbours are compared with the strict product-key bar (SAME_OCCURRENCE on both passes).
 * Pairs already queued for retry skip fresh judging. Merge caps bound inline work per hour.
 */
export async function reconcileSplitStories(opts: { bridgePairs?: number; recallPairs?: number; mergeLimit?: number } = {}, pass = { lostAnswer: false }): Promise<{ examined: number; merged: number; blockedReceipts: number[]; results: BridgeConsolidation[] }> {
  const bridgeLimit = opts.bridgePairs ?? 80;
  const recallPairLimit = opts.recallPairs ?? 30;
  const recallSeedLimit = Math.max(8, Math.min(recallPairLimit, 40));
  const mergeLimit = opts.mergeLimit ?? 8;
  const overnight = await overnightWindow();
  const budgetMs = overnight ? KEY_OVERNIGHT_MERGE_BUDGET_MS : KEY_MERGE_BUDGET_MS;
  const startedAt = Date.now();

  const queued = await sql<{ from_story: number; into_story: number }[]>`SELECT from_story, into_story FROM story_merge_queue`;
  const queuedKeys = new Set(queued.map((q) => `${Math.min(q.from_story, q.into_story)}:${Math.max(q.from_story, q.into_story)}`));
  const seen = new Set<string>();
  const blockedReceipts: number[] = [];
  const skipUnknown = deferUnknown(blockedReceipts, pass);
  const results: BridgeConsolidation[] = [];
  let merged = 0;
  let examined = 0;

  const consider = async (fromId: number, intoId: number, fromRep: ReportView | null, intoRep: ReportView | null, kind: "bridge" | "recall", prefix: string) => {
    if (fromId === intoId || !fromRep || !intoRep || seen.has(`${fromId}:${intoId}`)) return;
    if (queuedKeys.has(`${Math.min(fromId, intoId)}:${Math.max(fromId, intoId)}`)) return;
    seen.add(`${fromId}:${intoId}`);
    examined += 1;
    const fromView: StoryReport = { storyId: fromId, report: fromRep };
    const intoView: StoryReport = { storyId: intoId, report: intoRep };
    if (kind === "bridge") {
      const res = await runPairMerge(fromView, intoView, budgetMs, prefix).catch(skipUnknown);
      if (res === null) return;
      if (res.merge) merged += 1;
      results.push({ kind, from: fromId, into: intoId, merge: res.merge, first: res.first, second: res.second });
      return;
    }
    const same = (x: { relation: Relation; confidence: number }) => x.relation === "SAME_OCCURRENCE" && x.confidence >= STORY_REVIEW_MIN_CONFIDENCE;
    const first = await judgeStories("group", intoView, fromView).catch(skipUnknown);
    if (first === null) return;
    await completeReceipt(sql, first.receiptId);
    if (!same(first)) {
      results.push({ kind, from: fromId, into: intoId, merge: false, first: first.relation, second: null });
      return;
    }
    const second = await judgeStories("groupReview", fromView, intoView).catch(skipUnknown);
    if (second === null) return;
    await completeReceipt(sql, second.receiptId);
    if (!same(second)) {
      results.push({ kind, from: fromId, into: intoId, merge: false, first: first.relation, second: second.relation });
      return;
    }
    let done = false;
    try {
      done = !!await mergeStoryInto(fromId, intoId, `${prefix}（两次 SAME_OCCURRENCE）：${fromRep.title}｜${intoRep.title}`, "grouping", { budgetMs });
    } catch (error) {
      if (!isTransientMergeError(error)) throw error;
    }
    if (done) merged += 1;
    else await enqueueStoryMerge(fromId, intoId, `${prefix}批准待重试`, "首次合并未完成");
    results.push({ kind, from: fromId, into: intoId, merge: done, first: first.relation, second: second.relation });
  };

  // 1. Cross-story bridge pairs (>=2 distinct recent reports firmly tied to facts of the other story).
  const bridgeRows = await sql<{ a: number; b: number; fa_id: number; fb_id: number }[]>`
    WITH latest AS (${latestJudgements(sql`d.created_at > now() - make_interval(days => ${KEY_WINDOW_DAYS})`)}),
    ties AS (
      SELECT DISTINCT l.article_id, own.story_id AS sa, other.story_id AS sb, fa.fact_id AS fa_id, other.id AS fb_id
      FROM latest l
      JOIN fact_articles fa ON fa.article_id = l.article_id AND fa.role IN ('primary', 'report') AND ${groupingEvidenceCondition(sql`fa.article_id`)}
      JOIN facts own ON own.id = fa.fact_id
      CROSS JOIN LATERAL jsonb_array_elements(l.candidates) c
      JOIN facts other ON other.id = (c->>'id')::bigint
      WHERE ${firmTie(sql`l`, sql`c`)} AND other.story_id <> own.story_id
    ), pairs AS (
      SELECT least(sa, sb) AS a, greatest(sa, sb) AS b,
             (array_agg(CASE WHEN sa < sb THEN fa_id ELSE fb_id END ORDER BY article_id))[1] AS fa_id,
             (array_agg(CASE WHEN sa < sb THEN fb_id ELSE fa_id END ORDER BY article_id))[1] AS fb_id
      FROM ties GROUP BY 1, 2 HAVING count(DISTINCT article_id) >= ${RELATED_MIN_REPORTS}
    )
    SELECT p.a, p.b, p.fa_id, p.fb_id FROM pairs p
    JOIN stories a ON a.id = p.a WHERE ${eligibleStorySql(sql`a`)}
      AND EXISTS (SELECT 1 FROM stories b WHERE b.id = p.b AND ${eligibleStorySql(sql`b`)})
    ORDER BY p.b DESC, p.a DESC LIMIT ${bridgeLimit}`;
  for (const row of bridgeRows) {
    if (merged >= mergeLimit || Date.now() - startedAt > KEY_SWEEP_BUDGET_MS) break;
    const aId = Number(row.a), bId = Number(row.b);
    const [fa, fb] = await Promise.all([factReportView(Number(row.fa_id)), factReportView(Number(row.fb_id))]);
    const fromView = [fa, fb].find((v) => v && v.storyId === bId) ?? null;
    const intoView = [fa, fb].find((v) => v && v.storyId === aId) ?? null;
    await consider(bId, aId, fromView?.report ?? null, intoView?.report ?? null, "bridge", "跨故事桥接两次判定同一事件");
  }

  // 2. Null-product_key active stories with a public card: embedding neighbours of their current report.
  if (merged < mergeLimit) {
    const unkeyed = await sql<{ id: number; article_id: string | null }[]>`
      SELECT s.id,
             (SELECT fa.article_id FROM fact_articles fa JOIN facts f ON f.id = fa.fact_id JOIN publications p ON p.article_id = fa.article_id
              WHERE f.story_id = s.id AND fa.role IN ('primary', 'report') AND ${groupingEvidenceCondition(sql`fa.article_id`)}
              ORDER BY p.timeline_at DESC, p.article_id LIMIT 1) AS article_id
      FROM stories s
      WHERE ${eligibleStorySql(sql`s`)} AND s.product_key IS NULL
        AND EXISTS (SELECT 1 FROM publications p WHERE p.story_id = s.id AND p.selected AND p.visibility = 'public')
      ORDER BY s.latest_at DESC, s.id DESC LIMIT ${recallSeedLimit}`;
    const candidateMap = new Map<string, { from: number; into: number }>();
    for (const row of unkeyed) {
      if (candidateMap.size >= recallPairLimit) break;
      if (!row.article_id) continue;
      const id = Number(row.id);
      const cur = await storyCurrent(id);
      if (!cur) continue;
      const recalled = await recallFacts(String(row.article_id), reportText(cur.report.title, cur.report.summary), 0.72, 12).catch(skipUnknown);
      // A new seed could reorder the same missing texts into another billable batch.
      // Stop collecting seeds, but still compare pairs already collected.
      if (recalled === null) break;
      const factIds = [...new Set(recalled.map((r) => Number(r.factId)))];
      if (!factIds.length) continue;
      const owners = await sql<{ story_id: number }[]>`
        SELECT DISTINCT st.id AS story_id FROM facts f JOIN stories st ON st.id = f.story_id
        WHERE f.id = ANY(${factIds}) AND ${eligibleStorySql(sql`st`)} AND st.id <> ${id}`;
      for (const own of owners) {
        const other = Number(own.story_id);
        const pairFrom = Math.max(id, other), pairInto = Math.min(id, other);
        const key = `${pairFrom}:${pairInto}`;
        if (seen.has(key) || candidateMap.has(key)) continue;
        candidateMap.set(key, { from: pairFrom, into: pairInto });
        if (candidateMap.size >= recallPairLimit) break;
      }
    }
    for (const pair of candidateMap.values()) {
      if (merged >= mergeLimit || Date.now() - startedAt > KEY_SWEEP_BUDGET_MS) break;
      const [aCur, bCur] = await Promise.all([storyCurrent(pair.from), storyCurrent(pair.into)]);
      await consider(pair.from, pair.into, bCur?.report ?? null, aCur?.report ?? null, "recall", "无车型键分裂相近事件整合");
    }
  }

  return { examined, merged, blockedReceipts, results };
}

/** The hourly stories.key-consolidate job: retry already-approved merges, run the product-key sweep,
 *  then reconcile cross-product bridge and null-product_key splits. */
export async function runStoryConsolidation() {
  const healed = await healApprovedMerges();
  const pass = { lostAnswer: false };
  const sweep = await consolidateProductKeys({}, pass);
  const bridges = await reconcileSplitStories({}, pass);
  return { healed, sweep, bridges };
}
