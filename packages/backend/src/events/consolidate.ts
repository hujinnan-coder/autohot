// Story consolidation (group.ts calls it after a decision). Stories a report is firmly tied to may be
// one story that grew two roots: their roots are compared directly and merge only when both models
// see one story. Stories that stay apart though reports keep tying them list each other as related
// events (linkRelatedStories, hourly).
import { modelRoute } from "../editorial/models.ts";
import { beijingDate } from "@aihot/contracts/time";
import { sql } from "../db.ts";
import { chatJson } from "../providers/llm.ts";
import { completeReceipt } from "../providers/receipts.ts";
import { groupingEvidenceCondition } from "../publication/scope.ts";
import { mergeStoryInto, MergeBudgetExceeded } from "./merge.ts";
import { RECALL_DAYS, rootFactOf } from "./recall.ts";
import { firmTie, latestJudgements, RELATED_MIN_REPORTS } from "./related.ts";
import {
  PAIR_SYSTEM, PairSchema, RELATE_PROMPT_VERSION, STORY_REVIEW_MIN_CONFIDENCE, firmlyTied, pairUser,
  type Relation, type ReportView,
} from "./relate.ts";

interface StoryRoot {
  storyId: number;
  at: Date;
  /** The story started as a multi-topic digest: never merged. */
  roundup: boolean;
  report: ReportView;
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

async function judgeStories(capability: "group" | "groupReview", a: StoryRoot, b: StoryRoot): Promise<{ relation: Relation; confidence: number; difference: string; receiptId: number }> {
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
export async function consolidate(storyIds: number[]): Promise<Consolidation[]> {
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
    const first = await judgeStories("group", anchor, other);
    await completeReceipt(sql, first.receiptId);
    if (!firmlyTied(first.relation, first.confidence)) {
      out.push({ ...base, merge: false, first: first.relation, second: null, difference: first.difference });
      continue;
    }
    // The review model reads the pair the other way round.
    const second = await judgeStories("groupReview", other, anchor);
    await completeReceipt(sql, second.receiptId);
    const merge = firmlyTied(second.relation, second.confidence, STORY_REVIEW_MIN_CONFIDENCE)
      && !!await mergeStoryInto(other.storyId, anchor.storyId, `同一事件（${first.relation}，复核 ${second.relation}）：${other.report.title}｜${anchor.report.title}`, "grouping");
    out.push({ ...base, merge, first: first.relation, second: second.relation, difference: first.difference || second.difference });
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
async function storyLatest(storyId: number): Promise<StoryRoot | null> {
  const [row] = await sql<{
    subject: string | null; action: string | null; object: string | null; occurred_at: Date | null;
    title: string; summary: string | null; source: string; first_party: boolean; at: Date; publicationTime: string | null; started_at: Date; roundup: boolean;
  }[]>`
    SELECT f.subject, f.action, f.object, f.occurred_at, p.title, p.summary, s.name AS source, (s.tier = 'T1') AS first_party,
           p.published_at AS at, a.publication_time AS "publicationTime",
           (SELECT max(coalesce(q.published_at, q.discovered_at)) FROM fact_articles z JOIN publications q ON q.article_id = z.article_id
            WHERE z.fact_id = f.id AND z.role IN ('primary', 'report') AND ${groupingEvidenceCondition(sql`z.article_id`)}) AS started_at,
           EXISTS (SELECT 1 FROM grouping_decisions d WHERE d.article_id = fa.article_id AND d.verdict = 'roundup') AS roundup
    FROM facts f
    JOIN stories st ON st.id = f.story_id AND st.origin <> 'manual'
    JOIN fact_articles fa ON fa.fact_id = f.id AND fa.role IN ('primary', 'report') AND ${groupingEvidenceCondition(sql`fa.article_id`)}
    JOIN publications p ON p.article_id = fa.article_id
    JOIN articles a ON a.id = p.article_id
    JOIN sources s ON s.id = p.source_id
    WHERE f.id = ${latestFactOf(storyId)}
    ORDER BY p.timeline_at DESC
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
 * Merges one sweep makes. A merge republishes every report of the surviving line in one transaction and
 * holds the ledger selected publishing waits on meanwhile (12-20: 84 reports ran ten minutes under load;
 * 12-22: about a minute for 270), and the lines here run past a thousand reports. The first sweep to
 * see a set of pairs it never compared must not make five of them in a row.
 */
const KEY_MERGE_LIMIT = 1;
/**
 * Reports a merge may have to republish, both lines together. Each republished report settles seats over
 * every report of its fact and reads its story, so a merge's work grows with the square of this: 90
 * took 15 s on 12-26 and about a minute for 270 on 12-22, while 1,188 ran 24 minutes until it was
 * cancelled, with source scheduling and the Weibo scans waiting on its row locks all the while. At 250
 * the slowest merge measured is under two minutes; a bigger pair is judged and left for an operator,
 * who merges it in a quiet hour.
 */
const KEY_MERGE_REPORTS = 250;
/**
 * What a merge may run past that before it rolls back whole (merge.ts, `budgetMs`): the ceiling when
 * the system is slower than it was when KEY_MERGE_REPORTS was measured.
 */
const KEY_MERGE_BUDGET_MS = 240_000;

export interface KeyConsolidation {
  productKey: string;
  from: number;
  into: number;
  /** Merged on this run. False when a pass declined, when grouping may not change the pair, or when deferred. */
  merge: boolean;
  /** Both passes saw one occurrence and the merge waits for a later run: this one had merged its fill. */
  deferred: boolean;
  /** Both passes saw one occurrence and the sweep does not merge it: republishing both lines would hold the ledger for minutes. An operator merges such a pair. */
  oversize: boolean;
  /** It was tried and rolled back whole: the merge ran past its budget. */
  overran: boolean;
  first: Relation;
  second: Relation | null;
  firstConfidence: number;
  secondConfidence: number | null;
}

/**
 * The product-key sweep (stories.key-consolidate, hourly): live stories of one product that both still
 * gather selected reports are usually one event a burst split (12-20: one launch ran as two hot-list
 * entries for a day). Roots would say "different" (teaser vs guess-the-price), so both models compare
 * the stories' latest major facts, and the bar is stricter than consolidate(): only SAME_OCCURRENCE on
 * both passes merges — a product key alone is weak evidence, and teaser→launch or launch→milestone are
 * separate roots that grouping normally attaches as facts of one story, so SAME_STORY stays apart.
 * Merges into the line opened first, the one readers already follow.
 */
export async function consolidateProductKeys(): Promise<{ pairs: number; merged: number; skipped: number; results: KeyConsolidation[] }> {
  const rows = await sql<{ product_key: string; a: number; b: number; reports: number }[]>`
    SELECT product_key, a, b, a_reports + b_reports AS reports FROM (
      SELECT a.product_key, a.id AS a, b.id AS b,
        (SELECT count(*) FROM fact_articles fa JOIN facts f ON f.id = fa.fact_id WHERE f.story_id = a.id) AS a_reports,
        (SELECT count(*) FROM fact_articles fa JOIN facts f ON f.id = fa.fact_id WHERE f.story_id = b.id) AS b_reports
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
  const results: KeyConsolidation[] = [];
  let merged = 0;
  let skipped = 0;
  // Set when a merge ran past its budget: the system is slower than the ceiling assumed, so the pairs
  // after it wait for a later run rather than each taking the same minutes.
  let halted = false;
  for (const row of rows) {
    // a.id < b.id: a is the line opened first, and b merges into it. By line id here as well — a line's
    // first_report_at moves back when an older report joins it, which would turn the way round.
    const a = await storyLatest(row.a);
    const b = await storyLatest(row.b);
    if (!a || !b) {
      skipped += 1;
      continue;
    }
    const first = await judgeStories("group", a, b);
    await completeReceipt(sql, first.receiptId);
    const same = (x: { relation: Relation; confidence: number }) => x.relation === "SAME_OCCURRENCE" && x.confidence >= STORY_REVIEW_MIN_CONFIDENCE;
    if (!same(first)) {
      results.push({ productKey: row.product_key, from: row.b, into: row.a, merge: false, deferred: false, oversize: false, overran: false, first: first.relation, second: null, firstConfidence: first.confidence, secondConfidence: null });
      continue;
    }
    // The review model reads the pair the other way round.
    const second = await judgeStories("groupReview", b, a);
    await completeReceipt(sql, second.receiptId);
    if (!same(second)) {
      results.push({ productKey: row.product_key, from: row.b, into: row.a, merge: false, deferred: false, oversize: false, overran: false, first: first.relation, second: second.relation, firstConfidence: first.confidence, secondConfidence: second.confidence });
      continue;
    }
    // Still judged: both passes are then cached, and the run that merges it buys nothing.
    const oversize = row.reports > KEY_MERGE_REPORTS;
    const deferred = !oversize && (merged >= KEY_MERGE_LIMIT || halted);
    let done = false;
    let overran = false;
    if (!oversize && !deferred) {
      try {
        done = !!await mergeStoryInto(row.b, row.a,
          `同一车型同一发生事件（同车型整合，两次判定 SAME_OCCURRENCE）：${b.report.title}｜${a.report.title}`, "grouping", { budgetMs: KEY_MERGE_BUDGET_MS });
      } catch (error) {
        if (!(error instanceof MergeBudgetExceeded)) throw error;
        overran = true;
        halted = true;
      }
    }
    if (done) merged += 1;
    results.push({ productKey: row.product_key, from: row.b, into: row.a, merge: done, deferred, oversize: oversize || overran, overran, first: first.relation, second: second.relation, firstConfidence: first.confidence, secondConfidence: second.confidence });
  }
  return { pairs: rows.length, merged, skipped, results };
}
