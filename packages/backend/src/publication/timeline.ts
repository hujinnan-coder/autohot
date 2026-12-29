// Selected news timeline: ordinary reports fold by fact; standalone and independent-source articles
// keep their own cards. Each ordinary fact is dated by its representative's timeline time.
import type { GroupInfo, TimelineCard, TimelineFilters, TimelineResponse } from "@aihot/contracts/site";
import type { PublicApiCategoryKey } from "@aihot/contracts/taxonomy";
import { beijingDate, beijingMidnight } from "@aihot/contracts/time";
import { FOREIGN_SOURCE_TAG } from "@aihot/industry/home";
import { DEPLOYMENT } from "@aihot/site";
import { sql, timelineAccessSql } from "../db.ts";
import { config } from "../config.ts";
import { cachedByKey } from "../lib/cache.ts";
import { REPRESENTATIVE_COLUMNS, type RepresentativeRow } from "./representative.ts";
import { cardHolder } from "./seats.ts";
import { decodeCursor, encodeCursor, InvalidCursorError, queryBinding } from "../lib/cursor.ts";
import {
  FEED_ITEM_COLUMNS, ITEM_FROM, categoryCondition, channelCondition, publicCategoryCondition, tagCondition, toFeedItemSummary,
  type ItemRow,
} from "./items.ts";
import { visibleSourceCondition, compositeCondition, evidenceCondition, homeEligibleCondition, listedCondition, ownFactEvidenceCondition, selectedCondition, storyReportCondition } from "./scope.ts";

export interface TimelineQuery extends TimelineFilters {
  publicCategory?: PublicApiCategoryKey | null;
  cursor?: string | null;
  limit?: number;
  now?: Date;
  /** An outlet that only wants cards down to this time (epoch ms) has the window stop reaching back there. */
  reach?: number;
}

function filterSql(q: TimelineQuery) {
  const category = q.publicCategory ? publicCategoryCondition(q.publicCategory) : categoryCondition(q.category);
  return sql`${channelCondition(q.channel)} ${category} ${tagCondition(q.tag)}`;
}

function binding(q: TimelineQuery): string {
  return queryBinding({ c: q.channel, k: q.category, t: q.tag, ...(q.publicCategory && { p: q.publicCategory }) });
}

/**
 * Public pool reports linked to the given facts, under the same
 * filters (non-selected included): the sets "另外 N 家也报道了" expands and the group counts come from.
 */
async function groupPool(q: TimelineQuery, now: Date, factIds: number[]) {
  if (!factIds.length) return [];
  return sql<{ fact_id: number; article_id: string; source_id: string }[]>`
    SELECT DISTINCT f.id AS fact_id, p.article_id, p.source_id
    FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
    WHERE f.id IN ${sql(factIds)}
      AND ${evidenceCondition()} AND ${listedCondition(now)} ${filterSql(q)}`;
}

/**
 * 入选的外文源报道所在的事实里，另有不带「外文」标签的源报道过的。这些事实上的外文稿照样上首页
 * （scope.ts homeEligibleCondition）：先处理的外文稿持了卡、后来的中文稿折叠在它下面时，卡不跟着消失。
 * 整份名单是每日巡检用的（loadDailyCards）；时间线只读它窗口里那部分（coveredFactsWithin）。
 */
async function loadHomeCoveredFacts(now: Date) {
  return (await sql<{ fact_id: number }[]>`
    SELECT DISTINCT p.fact_id FROM publications p JOIN sources s ON s.id = p.source_id
    WHERE p.fact_id IN (SELECT p2.fact_id FROM publications p2 JOIN sources s2 ON s2.id = p2.source_id
      WHERE p2.selected AND p2.fact_id IS NOT NULL AND (s2.tags && ARRAY[${FOREIGN_SOURCE_TAG}]::text[]))
      AND NOT (s.tags && ARRAY[${FOREIGN_SOURCE_TAG}]::text[]) AND ${storyReportCondition(now)}`).map((row) => row.fact_id);
}

/**
 * The same list for the facts that have a selected report dated in [since, until): the facts whose reports a
 * page of the timeline reads (windowMembers). Whether a fact is covered does not depend on dates, so the
 * facts are found by the date and each is then read by key.
 */
async function coveredFactsWithin(now: Date, since: Date, until: Date | null) {
  return (await sql<{ fact_id: number }[]>`
    SELECT b.fact_id
    FROM (SELECT DISTINCT p.fact_id FROM publications p
      WHERE p.visibility = 'public' AND ${visibleSourceCondition()} AND p.selected AND p.sort_at >= ${since} ${until ? sql`AND p.sort_at < ${until}` : sql``}
        AND p.fact_id IS NOT NULL) b
    CROSS JOIN LATERAL (
      SELECT 1 FROM publications p JOIN sources s ON s.id = p.source_id
      WHERE p.fact_id = b.fact_id AND p.selected AND (s.tags && ARRAY[${FOREIGN_SOURCE_TAG}]::text[])
      LIMIT 1
    ) tagged
    CROSS JOIN LATERAL (
      SELECT 1 FROM publications p JOIN sources s ON s.id = p.source_id
      WHERE p.fact_id = b.fact_id AND NOT (s.tags && ARRAY[${FOREIGN_SOURCE_TAG}]::text[]) AND ${storyReportCondition(now)}
      LIMIT 1
    ) report`).map((row) => row.fact_id);
}

/** A card of the selected timeline: its key, anchor time and the score the daily cap keeps it by. */
export interface AnchorRow {
  gk: string;
  anchor: number;
  /**
   * The highest score among the card's selected reports (a standalone report's own). The holder is picked by
   * the three tracks, not by score, and can be the lowest-scored of them: on a full day a card is kept by the
   * importance any of its reports was given. Null when a report has no score (an editor's pick): such a card
   * is never cut.
   */
  score: number | null;
}

type GroupMember = RepresentativeRow & { gk: string; sort_at: Date; channel: string; source_id: string; story_id: number | null };

/** The selected set as the timeline groups it (selectedMembers): every filter, the composite rule and home eligibility. */
function memberCondition(q: TimelineQuery, now: Date, coveredFactIds: readonly number[]) {
  // Nothing here may cost a scan per row: a per-row EXISTS over publications (a story-level press check nobody read) once took 12 seconds.
  // A composite (multi-topic) analysis has no fact of its own; its lead topic's own card is
  // on the same screen, so the retelling card would sit right next to it. It still shows on
  // fact pages (mention) and the browse stream; its own selected card folds.
  // 外文源的报道照常公开、进事件页与全部动态，上首页要讲国内或同一事实有中文源报道过
  // （scope.ts homeEligibleCondition）；只在海外卖的车、海外本地市场的新闻沉到次级展示（站长 2026-12-05）。
  return sql`${selectedCondition(now)} AND NOT ${compositeCondition()} AND ${homeEligibleCondition(coveredFactIds)} ${filterSql(q)}`;
}

/** What the timeline groups a selected report by (selectedMembers' columns); `p` publications, `s` sources, `f` the report's fact. */
function memberColumns() {
  return sql`p.article_id, p.article_id AS id, p.sort_at, p.timeline_at, p.body_mode, p.score, p.channel, p.source_id, f.story_id,
    CASE WHEN p.fact_id IS NOT NULL AND ${ownFactEvidenceCondition()}
      THEN 'f' || p.fact_id::text ELSE 'a' || p.article_id END AS gk,
    ${REPRESENTATIVE_COLUMNS}`;
}

/**
 * Every selected report of the selected set with the key of the card it belongs to: its fact's card while it is
 * still evidence of that fact, otherwise a card of its own.
 */
async function selectedMembers(q: TimelineQuery, now: Date, coveredFactIds: readonly number[]) {
  return sql<GroupMember[]>`
    SELECT ${memberColumns()}
    FROM publications p JOIN sources s ON s.id = p.source_id LEFT JOIN facts f ON f.id = p.fact_id
    WHERE ${memberCondition(q, now, coveredFactIds)}`;
}

/** One row per card before the daily cap, newest first: a fact is dated by the report holding its card, a standalone report by itself.
 *  Members carry storyPress (the press reported the story earlier than this row): a Weibo row it folds; a row that scooped the press stays. */
export function groupCards(members: readonly (GroupMember & { storyPress?: boolean })[]): AnchorRow[] {
  const groups = new Map<string, (GroupMember & { storyPress?: boolean })[]>();
  for (const member of members) groups.set(member.gk, [...(groups.get(member.gk) ?? []), member]);
  return [...groups].flatMap(([gk, groupRows]) => {
    const score = groupRows.some((r) => r.score === null) ? null : Math.max(...groupRows.map((r) => r.score!));
    if (!gk.startsWith("f")) return [{ gk, anchor: groupRows[0]!.sort_at.getTime(), score }];
    // The same holder the seats are settled by (publication/seats.ts): a fact whose reports all fold has no card.
    const holder = cardHolder(groupRows);
    if (!holder) return [];
    return [{ gk, anchor: holder.sort_at.getTime(), score }];
  }).sort((a, b) => b.anchor - a.anchor || (a.gk < b.gk ? 1 : a.gk > b.gk ? -1 : 0));
}

/**
 * Each story the relation `asked` names (a column story_id): its earliest public, eligible non-Weibo reading,
 * as one aggregate with no per-row EXISTS (a story-level press check over every row once took 12 seconds of
 * cold home requests).
 *
 * Each story's readings are read through its facts, by key. Left to choose for itself, the planner at
 * production size reads every publication that has a fact instead (26,000 index entries for a site of
 * 3,000 selected reports), whatever how few stories are asked for; the lateral join keeps it to those.
 * A page's representatives come with their reading (loadTimeline); the window's rows are read without it,
 * and their stories are asked for afterwards (attachStoryPress): over the many rows a window can hold,
 * reading it in the same statement cost more than the reading it saved.
 */
function storyFirstPress() {
  return sql`SELECT asked.story_id, min(p.timeline_at) AS first_at
    FROM asked CROSS JOIN LATERAL (
      SELECT p.timeline_at FROM facts f JOIN publications p ON p.fact_id = f.id
      WHERE f.story_id = asked.story_id AND p.channel <> 'weibo' AND p.visibility = 'public' AND ${visibleSourceCondition()} AND p.eligible
      OFFSET 0
    ) p
    GROUP BY asked.story_id`;
}

/** The press-reported-earlier mark of a report (rules.ts seatCandidates): its story was read by the press before it. Null `firstAt`: the story has no reading. */
function storyPress<T extends { story_id: number | null; timeline_at: Date }>(row: T, firstAt: Date | null) {
  return row.story_id !== null && firstAt !== null && firstAt.getTime() < row.timeline_at.getTime();
}

/** The press-reported-earlier mark per member, read afterwards for rows that came without it. */
async function attachStoryPress<T extends { story_id: number | null; timeline_at: Date; channel: string }>(members: readonly T[]): Promise<(T & { storyPress: boolean })[]> {
  const storyIds = [...new Set(members.map((m) => m.story_id).filter((id): id is number => id !== null))];
  const firstMedia = new Map<number, Date>();
  if (storyIds.length) {
    const rows = await sql<{ story_id: number; first_at: Date }[]>`
      WITH asked AS MATERIALIZED (SELECT unnest(${sql.array(storyIds)}::bigint[]) AS story_id)
      ${storyFirstPress()}`;
    for (const r of rows) firstMedia.set(r.story_id, r.first_at);
  }
  return members.map((m) => ({ ...m, storyPress: storyPress(m, m.story_id === null ? null : firstMedia.get(m.story_id) ?? null) }));
}

/**
 * The selected set with its cards before the daily cap: the daily check counts them per day. The home
 * page makes its cards by the same rule over a window of days (queryWindow). Skipping the press mark once
 * left the daily check counting a folded Weibo post as a card the home page never shows.
 */
async function selectedCards(q: TimelineQuery, now: Date, coveredFactIds: readonly number[]) {
  const members = await selectedMembers(q, now, coveredFactIds);
  return { members, beforeCap: groupCards(await attachStoryPress(members)) };
}

/** Cards of one Beijing day, for the daily check (scripts/selection-health.ts). */
export interface DayCards {
  day: string;
  /** Reports of the selected set dated this day by their own time. */
  reports: number;
  /** Cards anchored this day before the daily cap. */
  beforeCap: number;
  /** Cards the home page shows for this day. */
  shown: number;
  /** beforeCap − shown: the cards the daily cap put aside. */
  cut: number;
}

/**
 * Card counts of the given Beijing days, from the same read, the same cards before the cap and the same cap
 * as the home page without filters. A report folded into a fact's card is a report of its own day and makes
 * no card; the card belongs to the day of the report holding it.
 */
export async function loadDailyCards(now: Date, days: readonly string[]): Promise<DayCards[]> {
  const { members, beforeCap } = await selectedCards({ channel: "all", category: null, tag: null }, now, await loadHomeCoveredFacts(now));
  const shown = capDailyCards(beforeCap);
  const on = <T extends { anchor: number }>(rows: readonly T[], day: string) => rows.filter((r) => beijingDate(r.anchor) === day).length;
  return days.map((day) => {
    const cards = on(beforeCap, day);
    const kept = on(shown, day);
    return { day, reports: members.filter((m) => beijingDate(m.sort_at) === day).length, beforeCap: cards, shown: kept, cut: cards - kept };
  });
}

/**
 * 每个北京日最多 DEPLOYMENT.timelineDailyCap 张卡：超出的日子留分高的，同分留新的（站长 2026-12-05：高分替低分；
 * 此前留最新的，满额的日子到半夜只剩当天最后几小时）。页面仍按时间倒序。门槛之下的报道大量过线时，
 * 同一天的卡远超读者读完的量，其余报道仍公开，折在各自事件页里。
 * 精选页的天数计数与游标分页都读裁剪后的序列。
 */
function capDailyCards(rows: AnchorRow[]): AnchorRow[] {
  const cap = DEPLOYMENT.timelineDailyCap;
  if (!cap || rows.length <= cap) return rows;
  const byDay = new Map<string, AnchorRow[]>();
  for (const r of rows) {
    const day = beijingDate(new Date(r.anchor));
    byDay.set(day, [...(byDay.get(day) ?? []), r]);
  }
  // 没有分数的报道是编辑放进来的，排在所有有分的前面，不裁。
  const rank = (r: AnchorRow) => r.score ?? Infinity;
  const cut = new Set<string>();
  for (const dayRows of byDay.values()) {
    if (dayRows.length <= cap) continue;
    dayRows.sort((a, b) => rank(b) - rank(a) || b.anchor - a.anchor || (a.gk < b.gk ? 1 : a.gk > b.gk ? -1 : 0));
    for (const r of dayRows.slice(cap)) cut.add(r.gk);
  }
  return rows.filter((r) => !cut.has(r.gk));
}

/** Counts requested Beijing days over anchors already sorted newest first. */
export function countTimelineDays(grouped: readonly { anchor: number }[], days: ReadonlySet<string>): Record<string, number> {
  const firstBelow = (bound: number) => {
    let lo = 0, hi = grouped.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (grouped[mid]!.anchor >= bound) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const counts: Record<string, number> = {};
  for (const day of days) {
    const start = beijingMidnight(day).getTime();
    const count = firstBelow(start) - firstBelow(start + 86_400_000);
    if (count) counts[day] = count;
  }
  return counts;
}

/**
 * The selected reports a page's cards can be made of, with the key of the card each belongs to (as
 * selectedMembers gives them): those dated from `since` to before `until`, and every selected report of the
 * facts those belong to, so that a fact's card is decided by all of its reports as it is over the whole set.
 * A card is dated by the report holding it, and the holder is one of the fact's reports, so every card
 * anchored in [since, until) is among them whatever else belongs to its fact.
 *
 * The shape keeps the plan to the window. The reports of the window are found through the selected reports'
 * sort index and nothing wider, and each of them is then read by key; the other reports of their facts come
 * from the fact's memberships, by key too. The lateral subqueries are fences: left to itself the planner
 * joins the same keys against every selected report, which it expects to be a handful where there are
 * thousands (it estimates the release-time index from all reports, most of which are not selected).
 * In the second arm the membership must be outside the lateral lookup: joining it inside once read
 * all 3,617 selected reports for each of 66 facts. Skip reports already read in the band.
 */
async function windowMembers(q: TimelineQuery, now: Date, coveredFactIds: readonly number[], since: Date, until: Date | null) {
  const byKey = sql`FROM publications p JOIN sources s ON s.id = p.source_id LEFT JOIN facts f ON f.id = p.fact_id`;
  const rows = await sql<(GroupMember & { id: string; via: bigint | null })[]>`
    WITH band AS MATERIALIZED (
      SELECT article_id FROM publications
      WHERE visibility = 'public' AND selected AND sort_at >= ${since} ${until ? sql`AND sort_at < ${until}` : sql``}
    ),
    in_band AS MATERIALIZED (
      SELECT m.*, NULL::bigint AS via FROM band b CROSS JOIN LATERAL (
        SELECT ${memberColumns()} ${byKey}
        WHERE p.article_id = b.article_id AND ${memberCondition(q, now, coveredFactIds)}
        OFFSET 0
      ) m
    ),
    touched AS MATERIALIZED (
      SELECT DISTINCT substring(gk from 2)::bigint AS fact_id FROM in_band WHERE gk LIKE 'f%'
    )
    SELECT * FROM in_band
    UNION ALL
    SELECT m.*, t.fact_id AS via FROM touched t JOIN fact_articles fa ON fa.fact_id = t.fact_id
    CROSS JOIN LATERAL (
      SELECT ${memberColumns()} ${byKey}
      WHERE p.article_id = fa.article_id AND ${evidenceCondition()} AND ${memberCondition(q, now, coveredFactIds)}
      OFFSET 0
    ) m
    WHERE NOT EXISTS (SELECT 1 FROM band WHERE band.article_id = fa.article_id)`;
  const unique = new Map<string, GroupMember>();
  for (const { via, ...row } of rows) {
    // A report of another fact that an article of this fact carries as well: that fact's reports were not
    // read for it, so its card is not this read's to make. (Its own fact's card it still is.)
    if (via !== null && row.gk.startsWith("f") && row.gk !== `f${via}`) continue;
    if (!unique.has(row.id)) unique.set(row.id, row);
  }
  return [...unique.values()];
}

/** The oldest selected public report under the page's cheap filters: no card of this timeline is older. */
function oldestSelected(q: TimelineQuery) {
  return sql<{ oldest: Date | null }[]>`
    SELECT min(p.sort_at) AS oldest FROM publications p WHERE p.visibility = 'public' AND ${visibleSourceCondition()} AND p.selected ${filterSql(q)}`;
}

/** A cursor: the page before ended with the card anchored at `a` (ms), key `g`; the next page starts after it. */
interface Bound { a: number; g: string }

/**
 * The cards one page is cut from, newest first, and the facts its reports may need the home rule for.
 */
interface TimelineWindow {
  /** The cards after the page's cursor (every card of the window for a first page), newest first. */
  cards: AnchorRow[];
  /** Every card the window holds, the cursor's own day and earlier days whole: what a day's count is made of. */
  allCards: AnchorRow[];
  /** The facts dated in the window that a source without the 外文 tag reported (homeEligibleCondition). */
  covered: number[];
}

const DAY = 86_400_000;
// Beijing midnight of 0001-01-01 falls in UTC year zero, which PostgreSQL cannot read.
const FIRST_ANCHOR = Date.parse("0001-01-01T00:00:00Z");
const LAST_ANCHOR = beijingMidnight("9999-12-31").getTime() + DAY - 1;
/** How far back a first page looks before it has reason to look further. */
const FIRST_WINDOW_DAYS = 3;

/**
 * The cards of one page. Only the days the page can lie in are read, not the whole selected set, so the read
 * costs what those days hold and not what the site has ever selected. The window is whole Beijing days
 * (the daily cap keeps a day's cards by every card of that day, and a day's count is every card it kept):
 * the last three for a first page, which has no end (a report dated ahead of today shows, as it always did);
 * for a later page the day of its cursor to that day's end, whether the cursor left it or not. A page that
 * is not full makes the window reach back twice as far, until the page is full or the window covers the
 * oldest report there is.
 */
async function queryWindow(q: TimelineQuery, now: Date, limit: number, bound: Bound | null): Promise<TimelineWindow> {
  const before = (cards: AnchorRow[]) => (bound ? cards.filter((c) => c.anchor < bound.a || (c.anchor === bound.a && c.gk < bound.g)) : cards);
  const last = beijingMidnight(beijingDate(new Date(bound ? bound.a : now.getTime()))).getTime();
  // The window is `days` whole Beijing days ending with the cursor's day (a first page: today, and no end), and doubles.
  let days = bound ? 1 : FIRST_WINDOW_DAYS;
  let oldest: number | undefined;
  for (;;) {
    const since = Math.max(FIRST_ANCHOR, last - (days - 1) * DAY);
    const from = new Date(since);
    const until = bound ? new Date(last + DAY) : null;
    // Read together, so both go out in one round trip: a query goes out when it is awaited.
    const [covered, edge] = await Promise.all([
      coveredFactsWithin(now, from, until),
      oldest === undefined ? oldestSelected(q) : null,
    ]);
    if (edge) oldest = edge[0]!.oldest ? edge[0]!.oldest.getTime() : Infinity;
    const members = await windowMembers(q, now, covered, from, until);
    // A fact read for its newer reports may hold its card at an older report: that card is not this window's.
    const allCards = capDailyCards(groupCards(await attachStoryPress(members)).filter((c) => c.anchor >= since));
    const cards = before(allCards);
    if (cards.length > limit || since <= (oldest ?? -Infinity) || since === FIRST_ANCHOR || (q.reach !== undefined && since <= q.reach)) return { cards, allCards, covered };
    days *= 2;
  }
}

interface WindowKey { q: TimelineQuery; limit: number; bound: string }
/**
 * Each page's cards, kept for five seconds per filter, page size and cursor (a newly selected report appears
 * at most that much later). The cards of a page are then read again for its representatives.
 */
const timelineWindows = cachedByKey(
  (k: WindowKey) => `${binding(k.q)}|${k.limit}|${k.bound}|${k.q.reach ?? ""}`,
  (k: WindowKey) => {
    const cut = k.bound.indexOf("|");
    return queryWindow(k.q, new Date(), k.limit, cut < 0 ? null : { a: Number(k.bound.slice(0, cut)), g: k.bound.slice(cut + 1) });
  },
  { freshMs: 5000, maxStaleMs: 5000, maxKeys: 200 },
);

export async function loadTimeline(q: TimelineQuery): Promise<Omit<TimelineResponse, "hot">> {
  const now = q.now ?? new Date();
  const limit = Math.min(Math.max(q.limit ?? 20, 1), 40);
  const bind = binding(q);
  let after: Bound | null = null;
  if (q.cursor) {
    const c = decodeCursor<{ a: number; g: string; b: string }>("tl2", q.cursor);
    if (c.b !== bind || !Number.isSafeInteger(c.a) || c.a < FIRST_ANCHOR || c.a > LAST_ANCHOR
      || typeof c.g !== "string") throw new InvalidCursorError("cursor does not match this query");
    after = { a: c.a, g: c.g };
  }

  // A given clock (tests, replays) reads afresh.
  const window = q.now
    ? await queryWindow(q, now, limit, after)
    : await timelineWindows({ q, limit, bound: after ? `${after.a}|${after.g}` : "" });
  const page = window.cards.slice(0, limit);
  const hasMore = window.cards.length > limit;

  const factIds = page.filter((g) => g.gk.startsWith("f")).map((g) => Number(g.gk.slice(1)));

  // Read only ranking fields for the whole group; bodies, media and translations are hydrated for this page's representatives.
  type Member = RepresentativeRow & Pick<ItemRow, "id"> & { fact_id: number; channel: string; source_id: string; story_id: number | null; storyPress: boolean };
  type Representative = Omit<Member, "storyPress"> & { press_first_at: Date | null };
  // The three reads wait on nothing of each other, so they go out together. The representatives' statement reads each
  // story's earliest reading by the press itself (storyFirstPress): a read on its own for it was one of the three
  // statements a page waited on one after another whenever its window is still cached (the same filter, page size and
  // cursor read within five seconds).
  const [representatives, pool, factRows] = await Promise.all([
    factIds.length
      ? sql<Representative[]>`
        WITH representatives AS MATERIALIZED (
          SELECT p.fact_id, p.article_id AS id, p.article_id, p.body_mode, p.score, p.timeline_at, p.channel, p.source_id, f.story_id, ${REPRESENTATIVE_COLUMNS}
          FROM publications p JOIN sources s ON s.id = p.source_id LEFT JOIN facts f ON f.id = p.fact_id
          WHERE p.fact_id IN ${sql(factIds)}
            AND ${selectedCondition(now)} AND ${ownFactEvidenceCondition()}
            AND ${homeEligibleCondition(window.covered)} ${filterSql(q)}
        ),
        asked AS MATERIALIZED (SELECT DISTINCT story_id FROM representatives WHERE story_id IS NOT NULL),
        press AS MATERIALIZED (${storyFirstPress()})
        SELECT r.*, pr.first_at AS press_first_at FROM representatives r LEFT JOIN press pr ON pr.story_id = r.story_id`
      : Promise.resolve([] as Representative[]),
    groupPool(q, now, factIds),
    factIds.length ? sql<{ id: number; public_id: string }[]>`SELECT id, public_id FROM facts WHERE id IN ${sql(factIds)}` : Promise.resolve([] as { id: number; public_id: string }[]),
  ]);
  const factInfo = new Map(factRows.map((f) => [f.id, f]));
  const members: Member[] = representatives.map(({ press_first_at, ...m }) => ({ ...m, storyPress: storyPress(m, press_first_at) }));

  const byFact = Map.groupBy(members, (m) => m.fact_id);
  const reportsByFact = Map.groupBy(pool, (r) => r.fact_id);
  const planned: Array<{ key: string; anchorAt: string; id: string; group: GroupInfo | null }> = [];
  for (const g of page) {
    if (g.gk.startsWith("a")) {
      planned.push({ key: g.gk, anchorAt: new Date(g.anchor).toISOString(), id: g.gk.slice(1), group: null });
      continue;
    }
    const factId = Number(g.gk.slice(1));
    // Who holds a card must not depend on the order the rows came back in. At equal times the seat rule keeps it by
    // article_id in its party, authority and following tracks (holdSeatRepresentative), as the settling does: the rows
    // come with article_id besides id for that. Its fullest-report track orders by time alone and keeps the first of the
    // tied rows, so they are put by id first.
    const candidates = (byFact.get(factId) ?? []).sort((a, b) => a.id.localeCompare(b.id));
    if (!candidates.length) continue;
    const rep = cardHolder(candidates);
    if (!rep) continue;
    const reports = reportsByFact.get(factId) ?? [];
    const repSource = reports.find((r) => r.article_id === rep.id)?.source_id;
    const group: GroupInfo = {
      factId: factInfo.get(factId)?.public_id ?? String(factId),
      additionalSourceCount: new Set(reports.filter((r) => r.source_id !== repSource).map((r) => r.source_id)).size,
      reportCount: new Set(reports.map((r) => r.article_id)).size,
      memberIds: [...new Set(candidates.map((m) => m.id))],
    };
    const showGroup = group.reportCount > 1;
    planned.push({ key: g.gk, anchorAt: new Date(g.anchor).toISOString(), id: rep.id, group: showGroup ? group : null });
  }

  // Recheck scope when hydrating: a withdrawal may commit after the narrow representative read.
  const rows = new Map(planned.length ? (await sql<ItemRow[]>`
    SELECT ${FEED_ITEM_COLUMNS} ${ITEM_FROM} WHERE p.article_id IN ${sql(planned.map((p) => p.id))}
      AND ${selectedCondition(now)} ${filterSql(q)}`).map((row) => [row.id, row]) : []);
  const cards: TimelineCard[] = planned.flatMap(({ id, key, anchorAt, group }) => {
    const row = rows.get(id);
    if (!row) return [];
    return [{
      key, anchorAt, item: toFeedItemSummary(row), group,
      ...(key.startsWith("f") && row.story_public_id ? { storyPublicId: row.story_public_id } : {}),
    }];
  });

  // Day header counts for the days on this page, over every card of those days.
  const days = new Set(page.map((g) => beijingDate(new Date(g.anchor))));
  const dayCounts = countTimelineDays(window.allCards, days);

  const last = page[page.length - 1];
  const nextCursor = hasMore && last ? encodeCursor("tl2", { a: last.anchor, g: last.gk, b: bind }) : null;
  // A local empty install can show a labelled example without publishing any sample articles.
  const localPreview = !cards.length && !q.cursor && q.channel === "all" && !q.category && !q.tag &&
    !config.modelCallsEnabled && process.env.COLLECT_ENABLED !== "true" &&
    /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(config.siteUrl) &&
    !(await sql`SELECT 1 FROM articles LIMIT 1`).length;
  return { filters: { channel: q.channel, category: q.category, tag: q.tag }, cards, nextCursor, dayCounts, ...(localPreview && { localPreview: true as const }) };
}

export const ITEM_FEED_LIMIT = 50;

interface OutletWindow {
  category: PublicApiCategoryKey | null;
  window: "24h" | "7d" | null;
  now: Date;
}

/** A published-time cutoff still includes older timeline anchors on rows whose two clocks differ. */
async function timelineCutoff(since: Date, { category, now }: OutletWindow): Promise<number> {
  const [row] = await sql<{ oldest: Date | null }[]>`
    SELECT min(p.sort_at) AS oldest FROM publications p
    WHERE ${selectedCondition(now)} ${publicCategoryCondition(category)}
      AND p.sort_at < ${since} AND coalesce(p.published_at, p.discovered_at) >= ${since}`;
  return row?.oldest?.getTime() ?? since.getTime();
}

/** Collect whole timeline pages. The outlets apply their own date, ordering and limits when reading these ids. */
async function readOutletCards(q: OutletWindow): Promise<string[]> {
  const { category, window, now } = q;
  let cutoff = window ? await timelineCutoff(new Date(+now - (window === "24h" ? DAY : 7 * DAY)), q) : null;
  const cards = new Map<string, string>();
  let cursor: string | null = null;
  do {
    // A windowed outlet stops the first page at its cutoff: a category with few cards in the window is not filled
    // up from the whole history.
    const page = await loadTimeline({ channel: "all", category: null, publicCategory: category, tag: null, now, limit: 40, cursor, ...(cutoff !== null && { reach: cutoff }) });
    // A concurrent edit can move a card across a page boundary during this walk.
    for (const card of page.cards) if (!cards.has(card.key)) cards.set(card.key, card.item.id);
    cursor = page.nextCursor;
    if (!cursor) break;
    // The main feed has no time window. Its 50th newest original time is a safe cutoff once we
    // have 50 cards, including any unseen cards tied at that time or dated earlier on the timeline.
    if (cutoff === null && cards.size >= ITEM_FEED_LIMIT) {
      const [edge] = await sql<{ published: Date }[]>`
        SELECT coalesce(p.published_at, p.discovered_at) AS published FROM publications p
        WHERE p.article_id IN ${sql([...cards.values()])} AND ${selectedCondition(now)}
        ORDER BY published DESC OFFSET ${ITEM_FEED_LIMIT - 1} LIMIT 1`;
      if (edge) cutoff = await timelineCutoff(edge.published, q);
    }
    if (cutoff !== null && decodeCursor<{ a: number }>("tl2", cursor).a < cutoff) break;
  } while (cursor);
  return [...new Set(cards.values())];
}

type CachedOutletWindow = OutletWindow & { version: string };
const outletCards = cachedByKey(
  (q: CachedOutletWindow) => JSON.stringify([q.category, q.window, q.version]),
  async (q: CachedOutletWindow) => ({ at: q.now.getTime(), ids: await readOutletCards(q) }),
  { freshMs: 60_000, maxStaleMs: 60_000, maxKeys: 200 },
);

export async function timelineArticleIds(q: OutletWindow, useCache: boolean): Promise<string[]> {
  if (!useCache) return readOutletCards(q);
  const result = await outletCards({ ...q, version: await timelineAccessVersion() });
  // The cached scan covers a rolling window only for clocks at or after the one that started it.
  return result.at <= q.now.getTime() ? result.ids : readOutletCards(q);
}

/** Validate a standby answer without waiting on the publications read it covers.
 * Source restrictions take effect even before a rebuild writes a ledger entry. */
export async function timelineAccessVersion(): Promise<string> {
  const [row] = await timelineAccessSql<{ version: string }[]>`
    SELECT (SELECT coalesce(max(seq), 0) FROM selected_ledger)::text || ':' ||
      md5(coalesce(string_agg(concat_ws(':', id, participation_mode, site_fulltext, syndicate_fulltext), ',' ORDER BY id), '')) AS version
    FROM sources WHERE participation_mode = 'isolated' OR site_fulltext OR syndicate_fulltext`;
  return row!.version;
}
