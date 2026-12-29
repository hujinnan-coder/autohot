// Public scope at read time. Every query that decides whether a report is public now,
// listed, selected, or evidence of its fact uses these predicates over `publications p` (and, for
// evidence, `fact_articles fa`); no other module spells visibility, the release time or the composite
// rule in SQL, and grouping takes the composite rule from here too. What a publication holds is
// derived once, at publish time, by publish.ts and rules.ts.
import { FOREIGN_SOURCE_TAG, HOME_ENTITY_TAGS, HOME_TERMS_PATTERN } from "@aihot/industry/home";
import { COMPLAINT_SOURCE_TAG, SELECTION } from "@aihot/industry/selection";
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

// Source mode changes precede the asynchronous publication rebuild. Only editorial sources
// have readable item pages. A heat signal can still affect ranking without becoming a citation.
export function visibleSourceCondition() {
  return sql`p.source_id IN (SELECT id FROM sources WHERE participation_mode = 'editorial')`;
}

/** Listed on public surfaces at `now`: public, pool eligible, and released by then. */
export function listedCondition(now: Date) {
  return sql`p.visibility = 'public' AND p.eligible AND ${releasedCondition(now)} AND ${visibleSourceCondition()}`;
}

/**
 * Browsing 全部动态 (including topics, following, v1 / MCP / Agent and RSS): listed and scoring at least
 * the industry's browse floor; searches reach every listed item. An unscored item (the model declined to score it) stays, as it does in the pool.
 */
export function browsedCondition(now: Date) {
  return sql`${listedCondition(now)} AND ${browseScoreCondition()}`;
}

/** For counts that distinguish browse from search within the same already-listed rows. */
export function browseScoreCondition() {
  // 投诉源（sources.tags 带「投诉」）单独用更高的浏览门槛，避免海量个案投诉卡在 22 分刷屏；
  // 用子查询而不是 join，保持这个片段在列表查询和 SELECT 列表里都能直接用。
  return sql`(p.score IS NULL OR CASE WHEN p.source_id IN (
    SELECT id FROM sources WHERE ${COMPLAINT_SOURCE_TAG} = ANY(tags)
  ) THEN p.score >= ${SELECTION.complaintBrowseFloor} ELSE p.score >= ${SELECTION.browseFloor} END)`;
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

/** Selected set as the website shows it (home timeline and reading groups): every selected report. */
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

/**
 * The same rule over the latest analysis of report `article`, for grouping (recall, story roots,
 * consolidation) and for publish.ts when it picks a publication's fact. They decide from the newest
 * analysis, which `p.analysis_id` only points to once the publication is rebuilt from it, and recall
 * also meets reports without a publication. Missing scope is unknown, never composite.
 *
 * The newest analysis says composite exactly when a composite analysis of the report has none newer
 * (by input revision, then id). Asked that way round, the answer comes from the indexes alone:
 * analyses_composite_id_idx lists the composite analyses and analyses_newest_scope_idx (0238) tells
 * whether a newer one exists. Fetching the newest analysis to read its scope de-compressed the JSON of
 * every report screened, the largest part of recall's cost.
 */
export function latestCompositeCondition(article: ReturnType<typeof sql>) {
  return sql`EXISTS (SELECT 1 FROM analyses composite_analysis
    WHERE composite_analysis.article_id = ${article} AND composite_analysis.output->>'scope' = 'composite'
      AND NOT EXISTS (SELECT 1 FROM analyses newer_analysis
                      WHERE newer_analysis.article_id = composite_analysis.article_id
                        AND (newer_analysis.input_revision, newer_analysis.id) > (composite_analysis.input_revision, composite_analysis.id)))`;
}

/**
 * Evidence for a later identity decision: not a composite and not explicitly withdrawn.
 * A summary-only report or one awaiting publication keeps its existing eligibility.
 * Historical memberships and judgements are retained independently of this predicate.
 */
export function groupingEvidenceCondition(article: ReturnType<typeof sql>) {
  return sql`NOT ${latestCompositeCondition(article)} AND NOT EXISTS (
    SELECT 1 FROM publications grouping_publication
    WHERE grouping_publication.article_id = ${article} AND grouping_publication.visibility = 'withdrawn')`;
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
