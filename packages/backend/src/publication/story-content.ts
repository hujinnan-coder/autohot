// Only the requested timeline page and evidence used by a development need public copy.
// Keep the size of the page independent of the story and recheck public scope at the last read.
import type { StoryFactView, StoryReportView, StoryTimelineView } from "@aihot/contracts/site";
import { sql } from "../db.ts";
import { compositeCondition, storyReportCondition } from "./scope.ts";
import { holdSeatRepresentative, representativePriority, type RepresentativeIdentity } from "./representative.ts";
import { publicSourceName } from "./rules.ts";

const TIMELINE_PAGE_SIZE = 100;
export const DEFAULT_TIMELINE: StoryTimelineView = { order: "desc", filter: "all", page: 1 };
type ReadMode = StoryTimelineView | "export" | "v1" | "poster" | "og";

interface Overview {
  public_id: string;
  title: string;
  reports: number;
  selected: number;
  sources: number;
  first_at: Date;
  first_undated: boolean;
  latest_id: string;
  excerpt_id: string | null;
  page_ids: string[];
  official: string[];
}

interface Candidate extends RepresentativeIdentity {
  article_id: string;
  source_id: string;
  fact_id: number;
  timeline_at: Date;
  body_mode: "summary" | "full";
  score: number | null;
  public_id: string;
  title: string;
  first_id: string;
  first_at: Date;
  first_seen: Date;
  latest_seen: Date;
  first_official: string | null;
  reports: number;
  chain: string[] | null;
}

export interface StoryRow {
  id: string;
  title: string;
  summary: string | null;
  url: string;
  source_name: string;
  first_party: boolean;
  selected: boolean;
  at: Date;
  dated: boolean;
  restates: boolean;
  fuller: boolean;
  corrections: Array<{ at: string; note: string }> | null;
}

export function reportView(r: StoryRow): StoryReportView {
  return {
    id: r.id, title: r.title, summary: r.summary, source: { name: publicSourceName(r.source_name), firstParty: r.first_party },
    publishedAt: r.at.toISOString(), selected: r.selected,
    ...(r.dated ? {} : { undated: true }),
    ...(r.restates ? { evidence: "restatement" as const } : r.fuller ? { evidence: "supplement" as const } : {}),
    ...(r.corrections?.length ? { corrections: r.corrections.map(({ at, note }) => ({ at, note })) } : {}),
  };
}

// One article may mention several facts and can also be a primary report. Choose membership
// before filtering, counting or paging; a composite is always only a mention.
function members(storyId: number, now: Date) {
  return sql`SELECT DISTINCT ON (p.article_id)
      p.article_id AS id, p.source_id, p.selected, p.seat, f.id AS fact_id, p.timeline_at, p.author_followers,
      coalesce(p.published_at, p.discovered_at) AS at, greatest(p.visible_after, p.discovered_at) AS seen,
      (p.published_at IS NULL) AS undated, (s.tier = 'T1') AS official, fa.fuller_source, fa.restates_others,
      (fa.role <> 'mention' AND NOT ${compositeCondition()}) AS evidence
    FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
    JOIN sources s ON s.id = p.source_id
    WHERE f.story_id = ${storyId} AND ${storyReportCondition(now)}
    ORDER BY p.article_id, (fa.role = 'primary') DESC, (fa.role <> 'mention') DESC, f.id`;
}

async function overview(storyId: number, now: Date, view: ReadMode) {
  const timeline = typeof view === "object" || view === "export";
  const { order, filter, page: requested } = typeof view === "object" ? view : DEFAULT_TIMELINE;
  const orderBy = order === "asc" ? sql`at ASC, id DESC` : sql`at DESC, id ASC`;
  const pageSize = view === "export" ? null : view === "v1" ? 50 : timeline ? TIMELINE_PAGE_SIZE : 0;
  const selected = filter === "selected";
  const offset = Math.max(0, Math.trunc(requested) - 1 || 0) * (pageSize ?? 0);
  const [s] = await sql<Overview[]>`
    WITH m AS MATERIALIZED (${members(storyId, now)}), counts AS (
      SELECT count(*)::int AS reports, count(*) FILTER (WHERE selected)::int AS selected, count(DISTINCT source_id)::int AS sources,
        min(at) FILTER (WHERE evidence) AS first_at,
        ${view === "v1" ? sql`(SELECT undated FROM m WHERE evidence ORDER BY at, id LIMIT 1)` : sql`false`} AS first_undated
      FROM m
    )
    SELECT st.public_id::text, st.title, c.*, (SELECT id FROM m WHERE evidence ORDER BY at DESC, id LIMIT 1) AS latest_id,
      ${view === "v1" || view === "og" ? sql`NULL` : sql`(SELECT m.id FROM m JOIN publications p ON p.article_id = m.id
        WHERE m.evidence AND btrim(p.summary) <> '' ORDER BY at DESC, m.id LIMIT 1)`} AS excerpt_id,
      ${timeline ? sql`ARRAY(SELECT id FROM m WHERE evidence AND official ORDER BY at DESC, id LIMIT 12)` : sql`ARRAY[]::text[]`} AS official,
      ARRAY(SELECT id FROM m WHERE ${!selected} OR selected ORDER BY ${orderBy}
        LIMIT ${pageSize} OFFSET least(${Math.min(offset, 2147483647)}::int,
          greatest(0, ((${selected ? sql`c.selected` : sql`c.reports`} - 1) / ${TIMELINE_PAGE_SIZE}::int) * ${TIMELINE_PAGE_SIZE}::int))) AS page_ids
    FROM counts c JOIN stories st ON st.id = ${storyId} WHERE c.first_at IS NOT NULL AND st.merged_into IS NULL`;
  if (!s) return null;
  const total = selected ? s.selected : s.reports;
  const pageCount = Math.max(1, Math.ceil(total / (pageSize || s.reports)));
  return { s, timelinePage: { order, filter, total, pageCount, page: Math.min(Math.max(1, Math.trunc(requested) || 1), pageCount) } };
}

// Seats are settled at publication time. For unseated or historical facts, the same representative
// comparator still decides. Within an identical source and set of findings only its earliest, latest
// or most-followed member can win, so do not bring back every report's text to choose between them.
async function developments(storyId: number, now: Date, poster: boolean) {
  const rows = await sql<Candidate[]>`
    WITH m AS MATERIALIZED (SELECT * FROM (${members(storyId, now)}) reports WHERE evidence),
    progress AS (
      SELECT fact_id, count(*)::int AS reports, min(at) AS first_at, min(seen) AS first_seen,
        max(seen) FILTER (WHERE official OR (fuller_source AND NOT restates_others)) AS latest_seen,
        ${poster ? sql`NULL` : sql`(array_agg(id ORDER BY at, id) FILTER (WHERE official))[1]`} AS first_official,
        (array_agg(id ORDER BY at, id))[1] AS first_id, bool_or(selected) AS selected, bool_or(selected AND seat) AS seated,
        ${poster ? sql`NULL` : sql`array_agg(id ORDER BY at, id) FILTER (WHERE fuller_source AND NOT restates_others)`} AS chain
      FROM m GROUP BY fact_id
    ), targets AS (
      ${poster ? sql`(SELECT * FROM progress ORDER BY reports DESC, first_at DESC, fact_id LIMIT 8)
        UNION (SELECT * FROM progress ORDER BY first_at, fact_id DESC LIMIT 1)` : sql`SELECT * FROM progress`}
    ), candidates AS (
      SELECT DISTINCT m.fact_id, m.source_id, m.fuller_source, m.restates_others,
        unnest(ARRAY[(array_agg(m.id ORDER BY m.timeline_at, m.id))[1],
          (array_agg(m.id ORDER BY m.timeline_at DESC, m.id))[1],
          (array_agg(m.id ORDER BY m.author_followers DESC NULLS LAST, m.timeline_at, m.id))[1]]) AS article_id
      FROM m JOIN targets t ON t.fact_id = m.fact_id
      WHERE m.selected = t.selected AND (NOT t.seated OR m.seat)
      GROUP BY m.fact_id, m.source_id, m.fuller_source, m.restates_others
    )
    SELECT c.article_id, c.source_id, c.fuller_source, c.restates_others, s.name AS source_name,
      s.tier AS source_tier, s.config->>'publisherRole' AS publisher_role, s.owner_entity_id, f.subject AS fact_subject,
      f.public_id, f.title, p.timeline_at, p.author_followers, p.body_mode, p.score,
      t.fact_id, t.first_id, t.first_official, t.first_at, t.first_seen, coalesce(t.latest_seen, t.first_seen) AS latest_seen, t.reports,
      -- A long chain belongs to the fact. Send it only once, regardless of the number of candidates.
      ${poster ? sql`NULL` : sql`CASE WHEN row_number() OVER (PARTITION BY t.fact_id) = 1 THEN t.chain END`} AS chain
    FROM candidates c JOIN targets t ON c.fact_id = t.fact_id JOIN facts f ON f.id = t.fact_id
    JOIN sources s ON s.id = c.source_id JOIN publications p ON p.article_id = c.article_id
    ORDER BY t.first_at DESC, t.fact_id`;
  const groups = new Map<number, Candidate[]>();
  for (const row of rows) {
    const group = groups.get(row.fact_id);
    if (group) group.push(row);
    else groups.set(row.fact_id, [row]);
  }
  return [...groups.values()].map(group => ({
    ...holdSeatRepresentative(group)!,
    chain: group.find(row => row.chain)?.chain ?? null,
  }));
}

export async function storyContent(storyId: number, now: Date, view: ReadMode) {
  const image = view === "poster" || view === "og";
  const [index, facts] = await Promise.all([
    overview(storyId, now, view),
    view === "v1" || view === "og" ? [] : developments(storyId, now, image),
  ]);
  if (!index) return null;
  const { s, timelinePage } = index;
  const ids = new Set([s.latest_id, ...s.official, ...s.page_ids]);
  // The earliest report can predate its fact's representative by days.
  const firstId = view === "poster" ? facts.at(-1)?.first_id : undefined;
  if (firstId) ids.add(firstId);
  if (s.excerpt_id) ids.add(s.excerpt_id);
  for (const f of facts) {
    ids.add(f.article_id);
    if (!image) {
      ids.add(f.first_id);
      if (f.first_official) ids.add(f.first_official);
      for (const id of f.chain ?? []) ids.add(id);
    }
  }
  const rows = await sql<StoryRow[]>`
    SELECT p.article_id AS id, p.title, p.summary, p.selected, (s.tier = 'T1') AS first_party, s.name AS source_name,
      coalesce(p.published_at, p.discovered_at) AS at, (p.published_at IS NOT NULL) AS dated,
      ${view === "v1" ? sql`p.url` : view === "export"
        ? sql`CASE WHEN NOT p.suppress_original AND p.article_id = ANY(${s.page_ids.slice(0, 60)}::text[]) THEN p.url END`
        : sql`NULL`} AS url,
      ${image || view === "v1" ? sql`false AS restates, false AS fuller, NULL AS corrections` : sql`
        fa.restates_others AS restates, fa.fuller_source AS fuller,
        (SELECT o.fields->'publicCorrections' FROM editorial_overrides o WHERE o.article_id = p.article_id AND NOT p.suppress_original) AS corrections`}
    FROM publications p JOIN sources s ON s.id = p.source_id
    LEFT JOIN fact_articles fa ON fa.article_id = p.article_id AND fa.fact_id = p.fact_id
      AND fa.role <> 'mention' AND NOT ${compositeCondition()}
      AND EXISTS (SELECT 1 FROM facts own WHERE own.id = fa.fact_id AND own.story_id = ${storyId})
    WHERE p.article_id = ANY(${[...ids]}::text[]) AND ${storyReportCondition(now)}
      AND EXISTS (SELECT 1 FROM fact_articles linked JOIN facts f ON f.id = linked.fact_id
        WHERE linked.article_id = p.article_id AND f.story_id = ${storyId})`;
  const byId = new Map(rows.map(r => [r.id, r]));
  const latestReport = byId.get(s.latest_id);
  if (!latestReport) return null;
  const list = (keys: string[]) => keys.flatMap(id => byId.get(id) ?? []);
  const progress = facts.flatMap(f => {
    const rep = byId.get(f.article_id);
    if (!rep) return [];
    const rank = representativePriority(f);
    const track: StoryFactView["track"] = rank === 0 ? "party" : rank === 1 ? "fullest" : rank === 2 ? "authority"
      : f.article_id === f.first_id && rep.dated ? "first" : "representative";
    const chain = list([...new Set([f.first_id, ...(f.first_official ? [f.first_official] : []), ...(f.chain ?? [])])]
      .filter(id => id !== rep.id)).sort((a, b) => +a.at - +b.at || a.id.localeCompare(b.id));
    return [{ factId: f.public_id, title: f.title, firstReportAt: f.first_at.toISOString(), firstReportId: f.first_id,
      firstSeenAt: f.first_seen.toISOString(), latestSeenAt: f.latest_seen.toISOString(),
      reportCount: f.reports, representative: rep, track, chain }];
  });
  const first = progress.at(-1)?.representative;
  const origin = first?.summary?.trim() ? first : s.excerpt_id ? byId.get(s.excerpt_id) : null;
  return { s, latestReport, firstReport: firstId ? byId.get(firstId) : undefined,
    timelinePage, origin, progress, reports: list(s.page_ids), official: list(s.official) };
}
