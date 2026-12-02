// Selected news timeline: ordinary reports fold by fact; standalone and independent-source articles
// keep their own cards. Each ordinary fact is dated by its representative's timeline time.
import type { GroupInfo, TimelineCard, TimelineFilters, TimelineResponse } from "@aihot/contracts/site";
import { beijingDate, beijingMidnight } from "@aihot/contracts/time";
import { DEPLOYMENT } from "@aihot/site";
import { sql } from "../db.ts";
import { cachedByKey } from "../lib/cache.ts";
import { holdSeatRepresentative, REPRESENTATIVE_COLUMNS, type RepresentativeRow } from "./representative.ts";
import { seatCandidates } from "./rules.ts";
import { decodeCursor, encodeCursor, InvalidCursorError, queryBinding } from "../lib/cursor.ts";
import {
  FEED_ITEM_COLUMNS, ITEM_FROM, categoryCondition, channelCondition, tagCondition, toFeedItemSummary,
  type ItemRow,
} from "./items.ts";
import { compositeCondition, evidenceCondition, foldableSelectionCondition, listedCondition, ownFactEvidenceCondition, selectedCondition } from "./scope.ts";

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

async function queryGroupedAnchors(q: TimelineQuery, now: Date) {
  type GroupMember = RepresentativeRow & { gk: string; sort_at: Date; channel: string; source_id: string; story_press?: boolean };
  const members = await sql<GroupMember[]>`
    SELECT p.article_id AS id, p.sort_at, p.timeline_at, p.body_mode, p.score, p.channel, p.source_id,
      CASE WHEN p.fact_id IS NOT NULL AND ${ownFactEvidenceCondition()} AND ${foldableSelectionCondition()}
        THEN 'f' || p.fact_id::text ELSE 'a' || p.article_id END AS gk,
      ${REPRESENTATIVE_COLUMNS},
      CASE WHEN p.fact_id IS NOT NULL THEN EXISTS (SELECT 1 FROM publications p2 LEFT JOIN facts f2 ON f2.id = p2.fact_id
        WHERE p2.channel <> 'weibo' AND p2.visibility = 'public' AND p2.eligible AND p2.timeline_at < p.timeline_at
          AND (p2.fact_id = p.fact_id OR (f.story_id IS NOT NULL AND f2.story_id = f.story_id))) ELSE false END AS story_press
    FROM publications p JOIN sources s ON s.id = p.source_id LEFT JOIN facts f ON f.id = p.fact_id
    -- A composite (multi-topic) analysis has no fact of its own; its lead topic's own card is
    -- on the same screen, so the retelling card would sit right next to it. It still shows on
    -- fact pages (mention), the browse stream and feeds; only its own home-timeline card folds.
    WHERE ${selectedCondition(now)} AND NOT ${compositeCondition()} ${filterSql(q)}`;
  const groups = new Map<string, GroupMember[]>();
  for (const member of members) groups.set(member.gk, [...(groups.get(member.gk) ?? []), member]);
  const rows = [...groups].flatMap(([gk, groupRows]) => {
    if (!gk.startsWith("f")) return [{ gk, anchor: groupRows[0]!.sort_at.getTime() }];
    // Fold first (rules.ts seatCandidates: Weibo yields to the press), then the three-track holder.
    const eligible = seatCandidates(groupRows.map((r) => ({ ...r, storyPress: Boolean(r.story_press) })));
    const holder = eligible.length ? holdSeatRepresentative(eligible) : null;
    if (!holder) return [];
    return [{ gk, anchor: holder.sort_at.getTime() }];
  }).sort((a, b) => b.anchor - a.anchor || (a.gk < b.gk ? 1 : a.gk > b.gk ? -1 : 0));
  return capDailyCards(rows);
}

/**
 * 每个北京日最多 DEPLOYMENT.timelineDailyCap 张卡（rows 已按 anchor 降序，保留每天最靠前的）：
 * 门槛之下的报道大量过线时，同一天的卡远超读者读完的量，其余报道仍公开，折在各自事件页里。
 * 精选页的天数计数与游标分页都读裁剪后的序列。
 */
function capDailyCards(rows: { gk: string; anchor: number }[]): { gk: string; anchor: number }[] {
  const cap = DEPLOYMENT.timelineDailyCap;
  if (!cap || rows.length <= cap) return rows;
  const seen = new Map<string, number>();
  return rows.filter((r) => {
    const day = beijingDate(new Date(r.anchor));
    const n = seen.get(day) ?? 0;
    if (n >= cap) return false;
    seen.set(day, n + 1);
    return true;
  });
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
  type Member = RepresentativeRow & Pick<ItemRow, "id"> & { fact_id: number; channel: string; source_id: string; story_press?: boolean };
  const [members, pool] = await Promise.all([
    factIds.length
      ? sql<Member[]>`
        SELECT p.fact_id, p.article_id AS id, p.body_mode, p.score, p.timeline_at, p.channel, p.source_id, ${REPRESENTATIVE_COLUMNS},
          EXISTS (SELECT 1 FROM publications p2 LEFT JOIN facts f2 ON f2.id = p2.fact_id
            WHERE p2.channel <> 'weibo' AND p2.visibility = 'public' AND p2.eligible AND p2.timeline_at < p.timeline_at
              AND (p2.fact_id = p.fact_id OR (f.story_id IS NOT NULL AND f2.story_id = f.story_id))) AS story_press
        FROM publications p JOIN sources s ON s.id = p.source_id LEFT JOIN facts f ON f.id = p.fact_id
        WHERE p.fact_id IN ${sql(factIds)}
          AND ${selectedCondition(now)} AND ${ownFactEvidenceCondition()} AND ${foldableSelectionCondition()} ${filterSql(q)}`
      : Promise.resolve([] as Member[]),
    groupPool(q, now, factIds),
  ]);
  const factInfo = new Map(
    factIds.length ? (await sql<{ id: number; public_id: string }[]>`SELECT id, public_id FROM facts WHERE id IN ${sql(factIds)}`).map((f) => [f.id, f]) : [],
  );

  const planned: Array<{ key: string; anchorAt: string; id: string; group: GroupInfo | null }> = [];
  for (const g of page) {
    if (g.gk.startsWith("a")) {
      planned.push({ key: g.gk, anchorAt: g.anchor_at.toISOString(), id: g.gk.slice(1), group: null });
      continue;
    }
    const factId = Number(g.gk.slice(1));
    const candidates = members.filter((m) => m.fact_id === factId);
    if (!candidates.length) continue;
    const eligible = seatCandidates(candidates.map((m) => ({ ...m, storyPress: Boolean(m.story_press) })));
    const rep = eligible.length ? holdSeatRepresentative(eligible) : null;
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
