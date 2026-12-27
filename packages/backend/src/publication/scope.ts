// Public scope at read time. Every query that decides whether a report is public now,
// listed, selected, or evidence of its fact uses these predicates over `publications p` (and, for
// evidence, `fact_articles fa`); no other module spells visibility, the release time or the composite
// rule in SQL, and grouping takes the composite rule from here too. What a publication holds is
// derived once, at publish time, by publish.ts and rules.ts.
import { FOREIGN_SOURCE_TAG, HOME_ENTITY_TAGS, HOME_TERMS_PATTERN } from "@aihot/industry/home";
import { SELECTION } from "@aihot/industry/selection";
import { sql } from "../db.ts";

/**
 * Only confirmed news enters p.selected (publish.ts). The release timestamp also supports
 * historical imports and ensures every outlet uses the same actual publication time.
 */
export function releasedCondition(now: Date) {
  return sql`(NOT p.selected OR p.visible_after <= ${now})`;
}

/** Automatic recovery may pick up unpublished work, but must respect an editor's withdrawal. */
export function editorAllowsRecovery(article: ReturnType<typeof sql>) {
  return sql`NOT EXISTS (SELECT 1 FROM editorial_overrides o WHERE o.article_id = ${article} AND o.visibility = 'withdrawn')`;
}

// Rebuilding publications is asynchronous. Hide an isolated source immediately,
// including from queries without a sources join. Both source ids are non-null.
export function visibleSourceCondition() {
  return sql`p.source_id NOT IN (SELECT id FROM sources WHERE participation_mode = 'isolated')`;
}

/** Listed on public surfaces at `now`: public, pool eligible, and released by then. */
export function listedCondition(now: Date) {
  return sql`p.visibility = 'public' AND p.eligible AND ${releasedCondition(now)} AND ${visibleSourceCondition()}`;
}

/**
 * Browsing 全部动态 on every exit (web list, v1 / MCP / Agent, the all RSS): listed and scoring at least
 * the industry's browse floor; searches reach every listed item. An unscored item (the model declined to score it) stays, as it does in the pool.
 */
export function browsedCondition(now: Date) {
  return sql`${listedCondition(now)} AND (p.score IS NULL OR p.score >= ${SELECTION.browseFloor})`;
}

/** Story reports include older editorial material outside the pool, but never withdrawn or not yet released content. */
export function storyReportCondition(now: Date) {
  return sql`p.visibility = 'public' AND s.participation_mode = 'editorial' AND ${releasedCondition(now)}`;
}

/** Does story `st` have enough distinct public reports? One report can belong to several facts.
 * At the two-report threshold, stop as soon as a different article is found, even for large events. */
export function storyReportThresholdCondition(now: Date, minimum: number) {
  const reports = sql`FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id
    JOIN publications p ON p.article_id = fa.article_id JOIN sources s ON s.id = p.source_id
    WHERE f.story_id = st.id AND ${storyReportCondition(now)}`;
  if (minimum !== 2) return sql`(SELECT count(DISTINCT p.article_id) ${reports}) >= ${minimum}`;
  return sql`(SELECT 1 ${reports}
    AND p.article_id <> (SELECT p.article_id ${reports} LIMIT 1) LIMIT 1) IS NOT NULL`;
}

/** 这条报道讲的是国内：主体里有国内的车企或机构，或中文标题、摘要与英文原标题里出现相关词（名单见 industry/home.ts）。 */
export function homeRelevantCondition() {
  return sql`(p.tags && ${[...HOME_ENTITY_TAGS]}::text[]
    OR lower(p.title || ' ' || coalesce(p.summary, '') || ' ' || coalesce(p.original_title, '')) ~ ${HOME_TERMS_PATTERN})`;
}

/**
 * 这条报道（与它的 `sources s` 一起读）可以上首页时间线与热点榜。带「外文」标签的源只在报道讲国内、或同一事实
 * 另有不带标签的源报道过（`coveredFactIds`，由 timeline.ts 查出）时才上，其余沉到次级展示；别的源不受影响。
 * 不是外文源的报道不讲国内也照常上首页，所以这里只判外文源，不用它筛精选。
 */
export function homeEligibleCondition(coveredFactIds: readonly number[]) {
  return sql`CASE WHEN s.tags && ARRAY[${FOREIGN_SOURCE_TAG}]::text[]
    THEN ${homeRelevantCondition()} OR p.fact_id = ANY(${[...coveredFactIds]}::bigint[]) ELSE true END`;
}

/** Selected set as the website shows it (home timeline, reading groups, topics): every selected report. */
export function selectedCondition(now: Date) {
  return sql`p.visibility = 'public' AND p.selected AND p.visible_after <= ${now} AND ${visibleSourceCondition()}`;
}

/**
 * The selected set for the sync ledger: the representative of ordinary
 * reports of each fact, plus any independently displayed selected articles (publish.ts settleSeats).
 */
export function seatedCondition(now: Date) {
  return sql`p.visibility = 'public' AND p.selected AND p.seat AND p.visible_after <= ${now} AND ${visibleSourceCondition()}`;
}

/** The report was published from a composite (multi-topic) analysis: it only mentions facts. */
export function compositeCondition() {
  return sql`EXISTS (SELECT 1 FROM analyses evidence_an WHERE evidence_an.id = p.analysis_id AND evidence_an.output->>'scope' = 'composite')`;
}

/** Which analysis of a report counts, and what its scope must say: spelled here for both forms below. */
/** The newest first, by input revision then id; `a` names the analyses table in the query. */
const newestFirst = (a: string) => sql`${sql(a)}.input_revision DESC, ${sql(a)}.id DESC`;
const isComposite = (scope: ReturnType<typeof sql>) => sql`${scope} = 'composite'`;
const withdrawnReport = (article: ReturnType<typeof sql>) => sql`EXISTS (
  SELECT 1 FROM publications grouping_publication
  WHERE grouping_publication.article_id = ${article} AND grouping_publication.visibility = 'withdrawn')`;

/**
 * The same rule over the latest analysis of report `article`, for grouping (recall, story roots,
 * consolidation) and for publish.ts when it picks a publication's fact. They decide from the newest
 * analysis, which `p.analysis_id` only points to once the publication is rebuilt from it, and recall
 * also meets reports without a publication. Missing scope is unknown, never composite.
 */
export function latestCompositeCondition(article: ReturnType<typeof sql>) {
  return sql`(SELECT ${isComposite(sql`scope_analysis.output->>'scope'`)} FROM analyses scope_analysis
    WHERE scope_analysis.article_id = ${article}
    ORDER BY ${newestFirst("scope_analysis")} LIMIT 1) IS TRUE`;
}

/**
 * Evidence for a later identity decision: not a composite and not explicitly withdrawn.
 * A summary-only report or one awaiting publication keeps its existing eligibility.
 * Historical memberships and judgements are retained independently of this predicate.
 */
export function groupingEvidenceCondition(article: ReturnType<typeof sql>) {
  return sql`NOT ${latestCompositeCondition(article)} AND NOT ${withdrawnReport(article)}`;
}

/**
 * The same choice over the newest analysis of each report of `reports` (a query of article ids), one row
 * per report with its scope, for a query that screens a whole set at once: keep it as the query's CTE
 * `latest` and screen with groupingEvidenceConditionOf. The per-report form costs one lookup per report,
 * which for recall's window of 28,000 reports was the database's most expensive statement (2.3 s a call).
 */
export function latestScopes(reports: ReturnType<typeof sql>) {
  return sql`SELECT DISTINCT ON (x.article_id) x.article_id, x.output->>'scope' AS scope
    FROM analyses x JOIN (${reports}) reports ON reports.article_id = x.article_id
    ORDER BY x.article_id, ${newestFirst("x")}`;
}

/** groupingEvidenceCondition for every report of a set, its newest analyses held by the CTE `latest`. */
export function groupingEvidenceConditionOf(article: ReturnType<typeof sql>) {
  return sql`NOT EXISTS (SELECT 1 FROM latest WHERE latest.article_id = ${article} AND ${isComposite(sql`latest.scope`)})
    AND NOT ${withdrawnReport(article)}`;
}

/** `fa` links report `p` to a fact as evidence: a primary or report membership, never a composite. */
export function evidenceCondition() {
  return sql`fa.role <> 'mention' AND NOT ${compositeCondition()}`;
}

/**
 * Report `p` is still evidence of its own fact (`publications.fact_id`, written at publish time): a
 * membership removed or turned into a mention since then no longer counts.
 */
export function ownFactEvidenceCondition() {
  return sql`EXISTS (SELECT 1 FROM fact_articles fa WHERE fa.fact_id = p.fact_id AND fa.article_id = p.article_id AND ${evidenceCondition()})`;
}
