// 精选健康日检（站长 2026-12-03），只读，由 scripts/selection-health.ts 打印：昨日归组延迟、无持卡行的事实、
// 信源判定、每日卡数、被判转述的持卡稿、当事人帖评分分布。「昨日」「今日」是北京日的半开区间，「近 24 小时」
// 是滚动窗口，都按调用方给的 now 算，不读数据库的 current_date（生产库是 UTC，日界会差 8 小时）。
// 每日卡数走首页时间线的同一次读取（publication/timeline.ts），归组、代表稿和配额规则不在这里再写一遍。
import { addDays, beijingDate, beijingMidnight } from "@aihot/contracts/time";
import { DEPLOYMENT } from "@aihot/site";
import { one, sql } from "../db.ts";
import { loadDailyCards, type DayCards } from "../publication/timeline.ts";
import { selectedCondition } from "../publication/scope.ts";
import { SEAT_COLUMNS, seatsOf, type SeatRow } from "../publication/seats.ts";

const DAY_MS = 86_400_000;
/** A party post's score: at or over PASS_SCORE it clears every tier's line; NEAR_MISS_FLOOR to PASS_SCORE is the band to review. */
const PASS_SCORE = 42;
const NEAR_MISS_FLOOR = 30;

/** [start, end) of a Beijing calendar day. */
function beijingDayRange(day: string): { start: Date; end: Date } {
  return { start: beijingMidnight(day), end: beijingMidnight(addDays(day, 1)) };
}

export interface GroupingDelay {
  /** Grouping decisions of the day that joined an article to an existing fact (same-fact, same-url, same-card). */
  judged: number;
  /** Each decision in one bucket, by published → judged (discovered time when the source states none):
   * under 30 minutes (a decision before the stated publication time included), [30 min, 2 h), [2 h, 6 h), 6 h and over. */
  within30m: number;
  m30to2h: number;
  h2to6h: number;
  over6h: number;
  /** The longest delay in seconds, null when nothing was judged. */
  worstSeconds: number | null;
}

/** Grouping delay of the Beijing day `day`. */
export async function groupingDelay(day: string): Promise<GroupingDelay> {
  const { start, end } = beijingDayRange(day);
  const delay = sql`(d.created_at - coalesce(a.published_at, a.discovered_at))`;
  const row = one(await sql<{ judged: number; within_30m: number; m30_2h: number; h2_6: number; over_6h: number; worst_seconds: number | null }[]>`
    SELECT count(*) AS judged,
      count(*) FILTER (WHERE ${delay} < interval '30 minutes') AS within_30m,
      count(*) FILTER (WHERE ${delay} >= interval '30 minutes' AND ${delay} < interval '2 hours') AS m30_2h,
      count(*) FILTER (WHERE ${delay} >= interval '2 hours' AND ${delay} < interval '6 hours') AS h2_6,
      count(*) FILTER (WHERE ${delay} >= interval '6 hours') AS over_6h,
      max(extract(epoch FROM ${delay})::float8) AS worst_seconds
    FROM grouping_decisions d JOIN articles a ON a.id = d.article_id
    WHERE d.created_at >= ${start} AND d.created_at < ${end} AND d.verdict IN ${sql(["same-fact", "same-url", "same-card"])}`);
  return {
    judged: row.judged, within30m: row.within_30m, m30to2h: row.m30_2h, h2to6h: row.h2_6, over6h: row.over_6h, worstSeconds: row.worst_seconds,
  };
}

/**
 * Facts with a selected public report that by the current rule (publication/seats.ts seatsOf, the one
 * publish.ts settles by) holds a seat, but none of their reports does: the materialised card holder the
 * feeds read has gone missing. A fact whose only selected reports are Weibo posts yielding to the press
 * holds no seat by rule and is not counted — nothing re-settles it. scripts/reseat-all.ts reads the same
 * rule, so what this reports is part of its dry run, and `--apply` does settle the seats again.
 */
export async function factsWithoutHolder(now: Date): Promise<number> {
  const rows = await sql<(SeatRow & { fact_id: number })[]>`
    WITH seatless AS (
      SELECT p.fact_id FROM publications p
      WHERE ${selectedCondition(now)} AND p.fact_id IS NOT NULL
      GROUP BY p.fact_id HAVING count(*) FILTER (WHERE p.seat) = 0)
    SELECT p.fact_id, ${SEAT_COLUMNS}
    FROM publications p JOIN sources s ON s.id = p.source_id JOIN facts f ON f.id = p.fact_id
    WHERE p.fact_id IN (SELECT fact_id FROM seatless)`;
  const byFact = new Map<number, SeatRow[]>();
  for (const { fact_id, ...row } of rows) byFact.set(fact_id, [...(byFact.get(fact_id) ?? []), row]);
  let lost = 0;
  for (const reports of byFact.values()) {
    if ([...seatsOf(reports)].some(([report, seat]) => report.holds && seat)) lost += 1;
  }
  return lost;
}

export interface SourceJudgements {
  /** fact_articles rows of the window. */
  joined: number;
  restates: number;
  fuller: number;
}

/** Source judgements written in the 24 hours before `now` (the window is half-open, so a replay from `--now` sees only what existed then). */
export async function sourceJudgements(now: Date): Promise<SourceJudgements> {
  return one(await sql<SourceJudgements[]>`
    SELECT count(*) AS joined, count(*) FILTER (WHERE restates_others) AS restates, count(*) FILTER (WHERE fuller_source) AS fuller
    FROM fact_articles WHERE created_at >= ${new Date(+now - DAY_MS)} AND created_at < ${now}`);
}

export interface RestatingHolders {
  /** Cards of facts created in the last 30 days. */
  cards: number;
  restatingHolders: number;
  /** Restating holders that are neither the party involved nor the fact's only selected report, and took the card from an earlier selected report. */
  overEarlierSelected: number;
}

/** Holders judged to pass on other parties' sources (fact_articles.restates_others), over the last 30 days. */
export async function restatingHolders(now: Date): Promise<RestatingHolders> {
  const row = one(await sql<{ cards: number; restating_holders: number; over_earlier_selected: number }[]>`
    WITH holders AS (
      SELECT fa.fact_id, p.timeline_at AS holder_at, fa.restates_others, s.tier, s.tags
      FROM publications p JOIN fact_articles fa ON fa.article_id = p.article_id JOIN sources s ON s.id = p.source_id
      JOIN facts f ON f.id = fa.fact_id
      WHERE ${selectedCondition(now)} AND p.seat AND f.created_at > ${new Date(+now - 30 * DAY_MS)} AND f.created_at < ${now}
    )
    SELECT count(*) AS cards,
      count(*) FILTER (WHERE restates_others) AS restating_holders,
      count(*) FILTER (WHERE restates_others AND NOT (tier = 'T1' OR tags && ARRAY['高管','官方号'])
        AND EXISTS (SELECT 1 FROM fact_articles earlier_fa JOIN publications p ON p.article_id = earlier_fa.article_id
          WHERE earlier_fa.fact_id = holders.fact_id AND earlier_fa.role <> 'mention'
            AND p.timeline_at < holders.holder_at AND ${selectedCondition(now)})) AS over_earlier_selected
    FROM holders`);
  return { cards: row.cards, restatingHolders: row.restating_holders, overEarlierSelected: row.over_earlier_selected };
}

export interface PartyScores {
  /** Posts of party accounts (高管/官方号微博, the weibo- and the weibopage- channel alike) discovered that day. */
  discovered: number;
  scored: number;
  passed: number;
  /** NEAR_MISS_FLOOR ≤ score < PASS_SCORE. */
  nearMiss: number;
  below30: number;
  /** The near misses, highest score first, 15 at most. */
  nearMissList: Array<{ source: string; score: number; title: string }>;
}

/** Score distribution of the party accounts' posts discovered on the Beijing day `day`. */
export async function partyScores(day: string): Promise<PartyScores> {
  const { start, end } = beijingDayRange(day);
  const party = sql`SELECT id FROM sources WHERE id LIKE 'weibo-%' AND tags && ARRAY['高管','官方号']
    UNION SELECT 'weibopage-' || substr(id, 7) FROM sources WHERE id LIKE 'weibo-%' AND tags && ARRAY['高管','官方号']`;
  const latestScore = sql`(SELECT x.score FROM analyses x WHERE x.article_id = a.id ORDER BY x.input_revision DESC, x.id DESC LIMIT 1)`;
  const ofDay = sql`a.source_id IN (${party}) AND a.discovered_at >= ${start} AND a.discovered_at < ${end}`;
  const counts = one(await sql<{ discovered: number; scored: number; passed: number; near_miss: number; below30: number }[]>`
    SELECT count(*) AS discovered, count(an.score) AS scored,
      count(*) FILTER (WHERE an.score >= ${PASS_SCORE}) AS passed,
      count(*) FILTER (WHERE an.score >= ${NEAR_MISS_FLOOR} AND an.score < ${PASS_SCORE}) AS near_miss,
      count(*) FILTER (WHERE an.score < ${NEAR_MISS_FLOOR}) AS below30
    FROM articles a JOIN LATERAL (SELECT ${latestScore} AS score) an ON true
    WHERE ${ofDay}`);
  const nearMissList = (await sql<Array<{ source: string; score: number; title: string }>>`
    SELECT s.name AS source, an.score, left(coalesce(a.title, ''), 40) AS title
    FROM articles a JOIN LATERAL (SELECT ${latestScore} AS score) an ON true JOIN sources s ON s.id = a.source_id
    WHERE ${ofDay} AND an.score >= ${NEAR_MISS_FLOOR} AND an.score < ${PASS_SCORE}
    ORDER BY an.score DESC LIMIT 15`).map(({ source, score, title }) => ({ source, score, title }));
  const { near_miss, ...totals } = counts;
  return { ...totals, nearMiss: near_miss, nearMissList };
}

export interface SelectionHealth {
  /** The instant every window is computed from. */
  now: Date;
  /** The Beijing day before `now`. */
  yesterday: string;
  today: string;
  /** DEPLOYMENT.timelineDailyCap, what the daily card counts were capped with; null when the home page caps nothing. */
  cap: number | null;
  groupingDelay: GroupingDelay;
  factsWithoutHolder: number;
  sourceJudgements: SourceJudgements;
  /** Yesterday, then today. */
  dailyCards: DayCards[];
  restatingHolders: RestatingHolders;
  partyScores: PartyScores;
}

/** The daily check as of `now`. Reads only; no model is called. */
export async function selectionHealth(now = new Date()): Promise<SelectionHealth> {
  const today = beijingDate(now);
  const yesterday = addDays(today, -1);
  const [delay, withoutHolder, judgements, dailyCards, restating, party] = await Promise.all([
    groupingDelay(yesterday),
    factsWithoutHolder(now),
    sourceJudgements(now),
    loadDailyCards(now, [yesterday, today]),
    restatingHolders(now),
    partyScores(yesterday),
  ]);
  return {
    now, yesterday, today, cap: DEPLOYMENT.timelineDailyCap,
    groupingDelay: delay, factsWithoutHolder: withoutHolder, sourceJudgements: judgements, dailyCards,
    restatingHolders: restating, partyScores: party,
  };
}
