// Selected news timeline: ordinary reports fold by fact; standalone and independent-source articles
// keep their own cards. Each ordinary fact is dated by its representative's timeline time.
import type { GroupInfo, TimelineCard, TimelineFilters, TimelineResponse } from "@aihot/contracts/site";
import { beijingDate, beijingMidnight } from "@aihot/contracts/time";
import { FOREIGN_SOURCE_TAG } from "@aihot/industry/home";
import { DEPLOYMENT } from "@aihot/site";
import { sql } from "../db.ts";
import { cached, cachedByKey } from "../lib/cache.ts";
import { REPRESENTATIVE_COLUMNS, type RepresentativeRow } from "./representative.ts";
import { cardHolder } from "./seats.ts";
import { decodeCursor, encodeCursor, InvalidCursorError, queryBinding } from "../lib/cursor.ts";
import {
  FEED_ITEM_COLUMNS, ITEM_FROM, categoryCondition, channelCondition, tagCondition, toFeedItemSummary,
  type ItemRow,
} from "./items.ts";
import { compositeCondition, evidenceCondition, homeEligibleCondition, listedCondition, ownFactEvidenceCondition, selectedCondition, storyReportCondition } from "./scope.ts";

export interface TimelineQuery extends TimelineFilters {
  cursor?: string | null;
  limit?: number;
  now?: Date;
}

interface GroupRow {
  gk: string;
  anchor_at: Date;
}

function filterSql(q: TimelineQuery) {
  return sql`${channelCondition(q.channel)} ${categoryCondition(q.category)} ${tagCondition(q.tag)}`;
}

function binding(q: TimelineQuery): string {
  return queryBinding({ c: q.channel, k: q.category, t: q.tag });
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
 * The selected set grouped into cards (fact or standalone item) with their representative times, newest
 * first. Every timeline page and its day counts read this list; it is kept for five seconds per
 * filter scope (a newly selected report appears at most that much later).
 */
const groupedAnchors = cachedByKey(binding, (q: TimelineQuery) => queryGroupedAnchors(q, new Date()), { freshMs: 5000, maxStaleMs: 5000, maxKeys: 50 });

/**
 * 入选的外文源报道所在的事实里，另有不带「外文」标签的源报道过的。这些事实上的外文稿照样上首页
 * （scope.ts homeEligibleCondition）：先处理的外文稿持了卡、后来的中文稿折叠在它下面时，卡不跟着消失。
 * 和卡片序列一样留五秒；给了时钟的读取（测试、回放）现查。
 */
async function loadHomeCoveredFacts(now: Date) {
  return (await sql<{ fact_id: number }[]>`
    SELECT DISTINCT p.fact_id FROM publications p JOIN sources s ON s.id = p.source_id
    WHERE p.fact_id IN (SELECT p2.fact_id FROM publications p2 JOIN sources s2 ON s2.id = p2.source_id
      WHERE p2.selected AND p2.fact_id IS NOT NULL AND (s2.tags && ARRAY[${FOREIGN_SOURCE_TAG}]::text[]))
      AND NOT (s.tags && ARRAY[${FOREIGN_SOURCE_TAG}]::text[]) AND ${storyReportCondition(now)}`).map((row) => row.fact_id);
}
const homeCoveredFacts = cached((now: Date) => loadHomeCoveredFacts(now), { freshMs: 5000, maxStaleMs: 5000 });
const coveredFactsAt = (q: TimelineQuery, now: Date) => (q.now ? loadHomeCoveredFacts(now) : homeCoveredFacts.get(now));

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

/**
 * Every report of the selected set with the key of the card it belongs to: its fact's card while it is
 * still evidence of that fact, otherwise a card of its own.
 */
async function selectedMembers(q: TimelineQuery, now: Date, coveredFactIds: readonly number[]) {
  // Every selected report is read here on each cold request, so nothing may cost a scan per row: a
  // per-row EXISTS over publications (a story-level press check nobody read) once took 12 seconds.
  return sql<GroupMember[]>`
    SELECT p.article_id AS id, p.sort_at, p.timeline_at, p.body_mode, p.score, p.channel, p.source_id, f.story_id,
      CASE WHEN p.fact_id IS NOT NULL AND ${ownFactEvidenceCondition()}
        THEN 'f' || p.fact_id::text ELSE 'a' || p.article_id END AS gk,
      ${REPRESENTATIVE_COLUMNS}
    FROM publications p JOIN sources s ON s.id = p.source_id LEFT JOIN facts f ON f.id = p.fact_id
    -- A composite (multi-topic) analysis has no fact of its own; its lead topic's own card is
    -- on the same screen, so the retelling card would sit right next to it. It still shows on
    -- fact pages (mention), the browse stream and feeds; only its own home-timeline card folds.
    -- 外文源的报道照常公开、进事件页与全部动态，上首页要讲国内或同一事实有中文源报道过
    -- （scope.ts homeEligibleCondition）；只在海外卖的车、海外本地市场的新闻沉到次级展示（站长 2026-12-05）。
    WHERE ${selectedCondition(now)} AND NOT ${compositeCondition()}
      AND ${homeEligibleCondition(coveredFactIds)} ${filterSql(q)}`;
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
 * The press-reported-earlier mark per member (rules.ts seatCandidates), from one aggregate over the
 * stories involved: each story's earliest public non-Weibo reading, no per-row EXISTS (a story-level
 * press check over every row once took 12 seconds of cold home requests).
 */
async function attachStoryPress<T extends { story_id: number | null; timeline_at: Date; channel: string }>(members: readonly T[]): Promise<(T & { storyPress: boolean })[]> {
  const storyIds = [...new Set(members.map((m) => m.story_id).filter((id): id is number => id !== null))];
  const firstMedia = new Map<number, number>();
  if (storyIds.length) {
    const rows = await sql<{ story_id: number; first_at: Date }[]>`
      SELECT f.story_id, min(p.timeline_at) AS first_at
      FROM publications p JOIN facts f ON f.id = p.fact_id
      WHERE f.story_id IN ${sql(storyIds)} AND p.channel <> 'weibo' AND p.visibility = 'public' AND p.eligible
      GROUP BY f.story_id`;
    for (const r of rows) firstMedia.set(r.story_id, r.first_at.getTime());
  }
  return members.map((m) => ({
    ...m,
    storyPress: m.story_id !== null && (firstMedia.get(m.story_id) ?? Infinity) < m.timeline_at.getTime(),
  }));
}

/**
 * The selected set with its cards before the daily cap — the one computation the home page (capped, then
 * paged) and the daily check (counted per day) share. Skipping the press mark once left the daily check
 * counting a folded Weibo post as a card the home page never shows.
 */
async function selectedCards(q: TimelineQuery, now: Date, coveredFactIds: readonly number[]) {
  const members = await selectedMembers(q, now, coveredFactIds);
  return { members, beforeCap: groupCards(await attachStoryPress(members)) };
}

async function queryGroupedAnchors(q: TimelineQuery, now: Date) {
  return capDailyCards((await selectedCards(q, now, await coveredFactsAt(q, now))).beforeCap);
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

export async function loadTimeline(q: TimelineQuery): Promise<Omit<TimelineResponse, "hot">> {
  const now = q.now ?? new Date();
  const limit = Math.min(Math.max(q.limit ?? 20, 1), 40);
  const bind = binding(q);
  let after: { a: number; g: string } | null = null;
  if (q.cursor) {
    const c = decodeCursor<{ a: number; g: string; b: string }>("tl2", q.cursor);
    if (c.b !== bind || typeof c.a !== "number" || typeof c.g !== "string") throw new InvalidCursorError("cursor does not match this query");
    after = { a: c.a, g: c.g };
  }

  // A given clock (tests, replays) reads afresh.
  const grouped = q.now ? await queryGroupedAnchors(q, now) : await groupedAnchors(q);
  const start = after ? grouped.findIndex((g) => g.anchor < after!.a || (g.anchor === after!.a && g.gk < after!.g)) : 0;
  const groups: GroupRow[] = (start < 0 ? [] : grouped.slice(start, start + limit + 1)).map((g) => ({ gk: g.gk, anchor_at: new Date(g.anchor) }));

  const page = groups.slice(0, limit);
  const hasMore = groups.length > limit;

  const factIds = page.filter((g) => g.gk.startsWith("f")).map((g) => Number(g.gk.slice(1)));

  // Read only ranking fields for the whole group; bodies, media and translations are hydrated for this page's representatives.
  type Member = RepresentativeRow & Pick<ItemRow, "id"> & { fact_id: number; channel: string; source_id: string; story_id: number | null };
  const [members, pool] = await Promise.all([
    factIds.length
      ? sql<Member[]>`
        SELECT p.fact_id, p.article_id AS id, p.body_mode, p.score, p.timeline_at, p.channel, p.source_id, f.story_id, ${REPRESENTATIVE_COLUMNS}
        FROM publications p JOIN sources s ON s.id = p.source_id LEFT JOIN facts f ON f.id = p.fact_id
        WHERE p.fact_id IN ${sql(factIds)}
          AND ${selectedCondition(now)} AND ${ownFactEvidenceCondition()}
          AND ${homeEligibleCondition(await coveredFactsAt(q, now))} ${filterSql(q)}`
      : Promise.resolve([] as Member[]),
    groupPool(q, now, factIds),
  ]);
  const factInfo = new Map(
    factIds.length ? (await sql<{ id: number; public_id: string }[]>`SELECT id, public_id FROM facts WHERE id IN ${sql(factIds)}`).map((f) => [f.id, f]) : [],
  );
  const withPress = await attachStoryPress(members);

  const planned: Array<{ key: string; anchorAt: string; id: string; group: GroupInfo | null }> = [];
  for (const g of page) {
    if (g.gk.startsWith("a")) {
      planned.push({ key: g.gk, anchorAt: g.anchor_at.toISOString(), id: g.gk.slice(1), group: null });
      continue;
    }
    const factId = Number(g.gk.slice(1));
    const candidates = members.filter((m) => m.fact_id === factId);
    if (!candidates.length) continue;
    const rep = cardHolder(candidates.map((m) => ({ ...m, storyPress: withPress.find((w) => w.id === m.id)?.storyPress ?? false })));
    if (!rep) continue;
    const reports = pool.filter((r) => r.fact_id === factId);
    const repSource = reports.find((r) => r.article_id === rep.id)?.source_id;
    const group: GroupInfo = {
      factId: factInfo.get(factId)?.public_id ?? String(factId),
      additionalSourceCount: new Set(reports.filter((r) => r.source_id !== repSource).map((r) => r.source_id)).size,
      reportCount: new Set(reports.map((r) => r.article_id)).size,
      memberIds: [...new Set(candidates.map((m) => m.id))],
    };
    const showGroup = group.reportCount > 1;
    planned.push({ key: g.gk, anchorAt: g.anchor_at.toISOString(), id: rep.id, group: showGroup ? group : null });
  }

  // Recheck scope when hydrating: a withdrawal may commit after the narrow representative read.
  const rows = new Map(planned.length ? (await sql<ItemRow[]>`
    SELECT ${FEED_ITEM_COLUMNS} ${ITEM_FROM} WHERE p.article_id IN ${sql(planned.map((p) => p.id))}
      AND ${selectedCondition(now)} ${filterSql(q)}`).map((row) => [row.id, row]) : []);
  const cards: TimelineCard[] = planned.flatMap(({ id, key, anchorAt, group }) => {
    const row = rows.get(id);
    if (!row) return [];
    return [{ key, anchorAt, item: toFeedItemSummary(row), group }];
  });

  // Day header counts for the days on this page, over the full grouped set.
  const days = new Set(page.map((g) => beijingDate(g.anchor_at)));
  const dayCounts = countTimelineDays(grouped, days);

  const last = page[page.length - 1];
  const nextCursor = hasMore && last ? encodeCursor("tl2", { a: last.anchor_at.getTime(), g: last.gk, b: bind }) : null;
  return { filters: { channel: q.channel, category: q.category, tag: q.tag }, cards, nextCursor, dayCounts };
}
