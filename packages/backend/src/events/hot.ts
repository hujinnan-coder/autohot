// Hot ranking: attention over the last 24 hours from independent participants.
// Each participant counts once per window (repeat collection does not add heat), decays with a
// 24-hour half-life, and the source time (not collection time) places evidence in the window.
// Heat is for news of the window only: a post counts while the fact it reports took off within the
// window, so a day-old launch restated by late reports is no longer hot.
import { BEIJING_TIMEZONE } from "@aihot/contracts/time";
import { COMMUNITY_FEEDS } from "@aihot/site";
import { FOREIGN_SOURCE_TAG } from "@aihot/industry/home";
import { sql, type Db } from "../db.ts";
import { dedupByProduct } from "../publication/product.ts";
import { holdSeatRepresentative, REPRESENTATIVE_COLUMNS, type RepresentativeIdentity } from "../publication/representative.ts";
import { compositeCondition, evidenceCondition, homeRelevantCondition, listedCondition, releasedCondition } from "../publication/scope.ts";

/** One entry of a stored ranking; the public read layer (publication/hot.ts) re-checks it before showing it. */
export interface HotEntry {
  rank: number;
  storyId: number;
  storyPublicId: string;
  title: string;
  heat: number;
  /** "unknown": the earlier participants' sources were behind on collection, so there is no comparison. */
  trend: "up" | "down" | "flat" | "new" | "unknown";
  trendPct: number | null;
  badges: Array<"surge" | "new" | "rising">;
  participantCount: number;
  sourceCount: number;
  signalCount: number;
  reportCount: number;
  sourceNames: string[];
  latestAt: string;
  firstReportAt: string;
  representativeItemId: string | null;
  representativeUrl: string | null;
  representativeSource: string | null;
  /** 精选组 first by tier, then 氛围组; tier is absent on rankings stored by older versions. */
  participants: Array<{ name: string; kind: "editorial" | "signal"; tier?: string }>;
}

/** Participants in the 精选组 order: T1 before T1.5 before T2, then everything else. */
const TIER_ORDER = ["T1", "T1_5", "T2"];
export function tierRank(tier: string | undefined): number {
  const i = TIER_ORDER.indexOf(tier ?? "");
  return i < 0 ? TIER_ORDER.length : i;
}

/** Ranks beyond the ten used by the digest scheduler and existing feeds. No public text is saved here. */
type BoardEvidence = Pick<HotEntry, "rank" | "storyId" | "heat" | "trend" | "trendPct" | "badges" | "participantCount" | "sourceCount">;

export interface HotRanking {
  id: number;
  computedAt: string;
  ruleVersion: string;
  entries: HotEntry[];
  coverage: (Record<string, unknown> & { board?: BoardEvidence[] }) | null;
}

/** Administrative invalidation needs the saved references, including ones already hidden publicly. */
export async function storedHotRanking(db: Db = sql): Promise<HotRanking | null> {
  const [row] = await db<{ id: number; computed_at: Date; rule_version: string; entries: HotEntry[]; evidence: HotRanking["coverage"] }[]>`
    SELECT id, computed_at, rule_version, entries, evidence FROM hot_rankings WHERE published ORDER BY computed_at DESC LIMIT 1`;
  if (!row) return null;
  return { id: row.id, computedAt: row.computed_at.toISOString(), ruleVersion: row.rule_version, entries: row.entries, coverage: row.evidence };
}

export const HOT_RULE_VERSION = "heat-v5-24h-tookoff-halflife24h-selected-product-dedup";
/**
 * How far back heat reaches, twice over (grouping looks back further for discussion posts: group.ts
 * SIGNAL_LOOKBACK_HOURS): a post counts only while it was posted within this many hours, and only
 * while the news it reports took off within them (newsCtes). A report or post restating news that
 * took off earlier adds nothing, however many accounts repeat it late; news that took off at the time
 * and was missed then is gone with the window, while news nobody picked up at first is news when it
 * is picked up.
 */
export const HEAT_WINDOW_HOURS = 24;
const HALF_LIFE_HOURS = 24;
const MIN_PARTICIPANTS = 2;

interface HeatRow {
  story_id: number;
  public_id: string;
  title: string;
  product_key: string | null;
  major_node: boolean | null;
  first_report_at: Date | null;
  latest_at: Date | null;
  participants: number;
  heat: number;
  heat_prev: number;
  /** The same two over the participants whose sources were caught up (the comparable group). */
  heat_obs: number;
  heat_prev_obs: number;
  /** Participants with a source whose collection was behind: their newest evidence may be missing. */
  behind_participants: number;
  /** Participants left out of the comparison (behind, or a source added after the earlier window began). */
  uncomparable: number;
  recent6h: number;
  editorial_participants: number;
  signal_participants: number;
}

interface SourceClock {
  id: string;
  lastOk: number | null;
  graceMs: number;
}

/** Scheduled sources and their last successful fetch (screenshot-reported and pushed sources cannot visibly fall behind). */
export async function sourceClocks(sourceIds?: string[]): Promise<SourceClock[]> {
  if (sourceIds?.length === 0) return [];
  const rows = await sql<{ id: string; last_ok_at: Date | null; interval_minutes: number }[]>`
    SELECT id, last_ok_at, interval_minutes FROM sources WHERE enabled AND kind IN ('rss', 'web_list', 'json_list', 'x_search')
      ${sourceIds ? sql`AND id = ANY(${sourceIds}::text[])` : sql``}`;
  return rows.map((r) => ({ id: r.id, lastOk: r.last_ok_at?.getTime() ?? null, graceMs: Math.max(r.interval_minutes * 3, 90) * 60_000 }));
}

/**
 * Sources whose evidence up to `at` may be incomplete. Looking at the present (`grace`), a source is
 * behind after three intervals (at least 90 minutes) without a successful fetch; for an hour already
 * past, it has caught up once any fetch succeeded after that hour (evidence carries the source's time).
 */
export function behindSources(clocks: SourceClock[], at: number, grace: boolean): string[] {
  return clocks.filter((c) => c.lastOk === null || c.lastOk < at - (grace ? c.graceMs : 0)).map((c) => c.id);
}

/** Who is behind a post, under the aliases `s` (its source) and `a` (its article) that signalJoins binds. */
const participantKey = () => sql`CASE
      WHEN s.id = ANY(${COMMUNITY_FEEDS.dev}::text[]) THEN coalesce('dev:account:' || lower(substring(a.url from '^https://dev\.to/([A-Za-z0-9_-]{1,64})/[^/?#]+/?$')), 'unresolved:' || s.id)
      WHEN s.id = ANY(${COMMUNITY_FEEDS.hn}::text[]) THEN coalesce('hn:account:' || substring(a.author from '^[A-Za-z0-9_-]{1,64}$'), 'unresolved:' || s.id)
      WHEN s.signal_group_id IS NOT NULL THEN 'group:' || s.signal_group_id
      WHEN s.owner_entity_id IS NOT NULL THEN 'owner:' || s.owner_entity_id
      ELSE 'source:' || s.id
    END`;

/** story_signals (`ss`) joined to what signalConditions reads: its article, its source and its publication. */
const signalJoins = () => sql`JOIN articles a ON a.id = ss.article_id JOIN sources s ON s.id = a.source_id
    LEFT JOIN publications p ON p.article_id = ss.article_id`;

/**
 * Which rows of story_signals are heat evidence, under the aliases ss, a, s and p that signalJoins
 * binds: a report withdrawn since no longer counts, a source counts in its current role (editorial or
 * signal) and an isolated one not at all.
 */
const signalConditions = () => sql`s.participation_mode <> 'isolated' AND coalesce(p.visibility, 'public') <> 'withdrawn'
    AND NOT EXISTS (SELECT 1 FROM grouping_overrides go WHERE go.article_id = ss.article_id AND go.mode = 'standalone')
    AND (s.participation_mode <> 'editorial' OR EXISTS (SELECT 1 FROM fact_articles fa JOIN facts f ON f.id = fa.fact_id
      WHERE fa.article_id = ss.article_id AND f.story_id = ss.story_id AND ${evidenceCondition()}))`;

/**
 * The heat evidence as it stands now, for every reader of story_signals: a participant is the
 * independent actor behind a post: a DEV or Hacker News author for the community feeds the pack names
 * (posts by many independent people), an operator's media matrix (signal group), a company's own
 * channels (owner), else the source itself. Admin changes to roles, groups and owners therefore reach
 * the heat at once, without rewriting stored signals.
 */
export const currentSignals = () => sql`(
  SELECT ss.story_id, ss.article_id, s.id AS source_id, ss.observed_at, s.created_at AS source_since,
    CASE WHEN s.participation_mode = 'editorial' THEN 'editorial' ELSE 'signal' END AS kind,
    ${participantKey()} AS participant_key
  FROM story_signals ss ${signalJoins()} WHERE ${signalConditions()}
)`;

/**
 * When report `p` was published, as the news rules read it. A page that gives only a date is stamped
 * with that day's midnight (Beijing), which is nobody's publication hour: it is read as when it was
 * collected that day, or as midday when it was collected later. Another report keeps its time, and one
 * without a time goes by when it arrived.
 */
export const newsTime = () => sql`CASE WHEN p.published_at = date_trunc('day', p.published_at AT TIME ZONE ${BEIJING_TIMEZONE}) AT TIME ZONE ${BEIJING_TIMEZONE}
      THEN CASE WHEN p.discovered_at < p.published_at + interval '1 day' THEN p.discovered_at ELSE p.published_at + interval '12 hours' END
      ELSE coalesce(p.published_at, p.discovered_at) END`;

/**
 * Queries of a WITH list about each fact of `facts` (a query of fact_id): its reports public at `at`
 * (`fact_reports`, dated by newsTime), when it was first reported (`first_reported`), every account
 * heard on it with its first report (`news_voices`), and from those when it took off (`news`; join it
 * as `n` for first_at and news_at). News takes off when a second independent account reports within
 * the heat window of an earlier one's report, an editorial account among the two: news_at is that
 * moment, the earlier of the reports that complete such a pair. A fact only one account ever
 * reported, or one a lone account restated more than a window later, never took off (news_at is
 * null). `joined` finds those moments in one pass: over each fact's voices in time order, a voice
 * completes a pair when the window behind it counts more voices than its own account has there (the
 * same over the editorial ones).
 */
export const newsCtes = (facts: ReturnType<typeof sql>, at: Date) => sql`fact_reports AS MATERIALIZED (
    SELECT f.id AS fact_id, f.story_id, member.article_id, ${newsTime()} AS at
    FROM (${facts}) want JOIN facts f ON f.id = want.fact_id
    JOIN fact_articles member ON member.fact_id = f.id AND member.role <> 'mention'
    JOIN publications p ON p.article_id = member.article_id
    -- Heat counts reports in their current role, including former editorial voices now used only as signals.
    -- Reader-facing links below still require an editorial source.
    WHERE NOT ${compositeCondition()} AND p.visibility = 'public' AND p.eligible AND ${releasedCondition(at)}
      AND p.source_id NOT IN (SELECT id FROM sources WHERE participation_mode = 'isolated')
  ), first_reported AS MATERIALIZED (
    SELECT fact_id, min(at) AS first_at FROM fact_reports GROUP BY fact_id
  ), news_voices AS MATERIALIZED (
    SELECT fact_id, participant_key, bool_or(editorial) AS editorial, min(at) AS at FROM (
      SELECT r.fact_id, r.at, s.participation_mode = 'editorial' AS editorial, ${participantKey()} AS participant_key
      FROM fact_reports r JOIN story_signals ss ON ss.story_id = r.story_id AND ss.article_id = r.article_id
      ${signalJoins()}
      WHERE ${signalConditions()}
    ) heard GROUP BY fact_id, participant_key
  ), joined AS MATERIALIZED (
    SELECT fact_id, min(at) AS news_at FROM (
      SELECT fact_id, at, editorial,
             count(*) OVER fact_window > count(*) OVER own_window AS another_account,
             count(*) FILTER (WHERE editorial) OVER fact_window > count(*) FILTER (WHERE editorial) OVER own_window AS another_editorial
      FROM news_voices
      WINDOW fact_window AS (PARTITION BY fact_id ORDER BY at RANGE BETWEEN make_interval(hours => ${HEAT_WINDOW_HOURS}) PRECEDING AND CURRENT ROW),
             own_window AS (PARTITION BY fact_id, participant_key ORDER BY at RANGE BETWEEN make_interval(hours => ${HEAT_WINDOW_HOURS}) PRECEDING AND CURRENT ROW)
    ) near WHERE (editorial AND another_account) OR another_editorial
    GROUP BY fact_id
  ), news AS MATERIALIZED (
    SELECT r.fact_id, r.first_at, j.news_at FROM first_reported r LEFT JOIN joined j ON j.fact_id = r.fact_id
  )`;

/**
 * The posts of (from, at] (those of `storyIds` when given), each with the news it reports:
 * `post_news_at` is when the fact it reports took off (of its newest such fact when it reports
 * several); a post attached to no fact follows the newest fact that took off among those reported for
 * its event over the same span (`story_news_at`). Readers compare it with a time of their own: a post
 * is heat at `t` only while the news took off within the heat window before `t`.
 */
export const newsDatedSignals = (from: Date, at: Date, storyIds?: number[]) => sql`(
  WITH posts AS MATERIALIZED (
    SELECT * FROM ${currentSignals()} cs
    WHERE cs.observed_at > ${from} AND cs.observed_at <= ${at}
      ${storyIds ? sql`AND cs.story_id = ANY(${storyIds}::bigint[])` : sql``}
  ), reported AS MATERIALIZED (
    SELECT ps.story_id, ps.article_id, fa.fact_id FROM posts ps
    JOIN fact_articles fa ON fa.article_id = ps.article_id AND fa.role <> 'mention'
    GROUP BY ps.story_id, ps.article_id, fa.fact_id
  ), ${newsCtes(sql`SELECT DISTINCT fact_id FROM reported`, at)}, begun AS (
    SELECT ps.story_id, ps.article_id, max(n.news_at) AS news_at
    FROM posts ps JOIN reported r ON r.story_id = ps.story_id AND r.article_id = ps.article_id
    JOIN news n ON n.fact_id = r.fact_id
    GROUP BY ps.story_id, ps.article_id
  ), newest AS (
    SELECT story_id, max(news_at) AS news_at FROM begun GROUP BY story_id
  )
  SELECT ps.*, b.news_at AS post_news_at, n.news_at AS story_news_at
  FROM posts ps LEFT JOIN begun b ON b.story_id = ps.story_id AND b.article_id = ps.article_id
  LEFT JOIN newest n ON n.story_id = ps.story_id
)`;

/**
 * Whether a post of newsDatedSignals is heat at `at`: the news it reports took off within the window
 * ending there. News that never took off is not heat.
 */
const tookOffWithin = (at: Date) => sql`coalesce(post_news_at, story_news_at) > ${at}::timestamptz - make_interval(hours => ${HEAT_WINDOW_HOURS})
      AND coalesce(post_news_at, story_news_at) <= ${at}::timestamptz`;

/** The posts of (from, at] that are heat at `at`: posted within the window ending there, and news that took off in it. */
export const freshSignals = (from: Date, at: Date, storyIds?: number[]) => sql`(
  SELECT * FROM ${newsDatedSignals(from, at, storyIds)} nd WHERE ${tookOffWithin(at)}
)`;

/**
 * Heat of every story at `at` (defaults to now) from the current evidence; `behind` marks sources not
 * fully observed. A post counts while it is heat (newsDatedSignals): posted within the window and
 * reporting news that took off within it. The change compares with six hours before over that time's own
 * window, and only over participants observed throughout both: none of their sources behind, and every
 * source already collecting when the earlier window began (a source added since widens what is seen; it
 * adds to the heat, not to its growth).
 */
export async function heatRows(at: Date, behind: string[] = [], storyIds?: number[]): Promise<HeatRow[]> {
  const prev = new Date(at.getTime() - 6 * 3600 * 1000);
  const nowFrom = sql`${at}::timestamptz - make_interval(hours => ${HEAT_WINDOW_HOURS})`;
  const prevFrom = sql`${prev}::timestamptz - make_interval(hours => ${HEAT_WINDOW_HOURS})`;
  const decayNow = sql`power(0.5, extract(epoch FROM (${at}::timestamptz - last_at)) / 3600.0 / ${HALF_LIFE_HOURS})`;
  const decayPrev = sql`power(0.5, extract(epoch FROM (${prev}::timestamptz - last_prev)) / 3600.0 / ${HALF_LIFE_HOURS})`;
  const comparable = sql`(NOT behind AND NOT late)`;
  return sql<HeatRow[]>`
    WITH obs AS (
      SELECT story_id, participant_key,
             max(observed_at) FILTER (WHERE observed_at > ${nowFrom} AND ${tookOffWithin(at)}) AS last_at,
             min(observed_at) FILTER (WHERE observed_at > ${nowFrom} AND ${tookOffWithin(at)}) AS first_at,
             coalesce(bool_or(kind = 'editorial') FILTER (WHERE observed_at > ${nowFrom} AND ${tookOffWithin(at)}), false) AS editorial,
             max(observed_at) FILTER (WHERE observed_at <= ${prev} AND ${tookOffWithin(prev)}) AS last_prev,
             bool_or(source_id = ANY(${behind}::text[])) AS behind,
             bool_or(source_since > ${prevFrom}) AS late
      FROM ${newsDatedSignals(new Date(prev.getTime() - HEAT_WINDOW_HOURS * 3600_000), at, storyIds)} nd
      GROUP BY story_id, participant_key
    ), agg AS (
      SELECT story_id,
        count(*) FILTER (WHERE last_at IS NOT NULL) AS participants,
        coalesce(sum(${decayNow}) FILTER (WHERE last_at IS NOT NULL), 0) AS heat,
        coalesce(sum(${decayPrev}) FILTER (WHERE last_prev IS NOT NULL), 0) AS heat_prev,
        coalesce(sum(${decayNow}) FILTER (WHERE last_at IS NOT NULL AND ${comparable}), 0) AS heat_obs,
        coalesce(sum(${decayPrev}) FILTER (WHERE last_prev IS NOT NULL AND ${comparable}), 0) AS heat_prev_obs,
        count(*) FILTER (WHERE last_at IS NOT NULL AND behind) AS behind_participants,
        count(*) FILTER (WHERE (last_at IS NOT NULL OR last_prev IS NOT NULL) AND NOT ${comparable}) AS uncomparable,
        count(*) FILTER (WHERE first_at > ${prev}) AS recent6h,
        count(*) FILTER (WHERE last_at IS NOT NULL AND editorial) AS editorial_participants,
        count(*) FILTER (WHERE last_at IS NOT NULL AND NOT editorial) AS signal_participants
      FROM obs GROUP BY story_id
      HAVING count(*) FILTER (WHERE last_at IS NOT NULL) > 0
    )
    SELECT a.story_id, st.public_id::text AS public_id, st.title, st.first_report_at, st.latest_at, st.product_key, st.major_node,
           a.participants, a.heat, a.heat_prev, a.heat_obs, a.heat_prev_obs, a.behind_participants, a.uncomparable, a.recent6h, a.editorial_participants, a.signal_participants
    FROM agg a JOIN stories st ON st.id = a.story_id
    WHERE st.merged_into IS NULL`;
}

export function heatIndex(heat: number): number {
  return Math.round(heat * 100) / 10; // one decimal on the 10× scale shown to readers
}

const BOARD_LIMIT = 50;

// Fetch a batch at once even when many candidates fail the foreign-source rule. An article can
// contribute to multiple stories, so the membership tie-breaker runs separately for each story.
async function rankingReports(ids: number[], at: Date) {
  const reports = await sql<Array<RepresentativeIdentity & { story_id: number; article_id: string; url: string; source_id: string; source_name: string; selected: boolean; seat: boolean; score: number | null; at: Date; timeline_at: Date; body_mode: "full" | "summary"; fact_id: number; home_relevant: boolean }>>`
    SELECT DISTINCT ON (f.story_id, p.article_id) f.story_id, p.article_id, p.url, s.id AS source_id, p.selected, p.seat, p.score, p.timeline_at, p.body_mode,
           f.id AS fact_id, ${REPRESENTATIVE_COLUMNS}, coalesce(p.published_at, p.discovered_at) AS at, ${homeRelevantCondition()} AS home_relevant
    FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
    JOIN sources s ON s.id = p.source_id
    WHERE f.story_id = ANY(${ids}::bigint[]) AND ${evidenceCondition()} AND ${listedCondition(at)}
    ORDER BY f.story_id, p.article_id, (fa.role = 'primary') DESC, f.id`;
  return Map.groupBy(reports, (r) => r.story_id);
}

export async function computeHotRanking(at = new Date()): Promise<{ id: number; entries: number }> {
  // 外文源（tags 含“外文”）的报道沉到次级展示，与首页同一口径（scope.ts homeEligibleCondition）：不在中国销售
  // 且无进入中国计划的车型与技术，热点读者用不上（站长 2026-12-04）；讲国内的外文报道（如 FSD 入华）
  // 照常上榜（站长 2026-12-05）。
  const foreignSourceIds = new Set((await sql<{ id: string }[]>`
    SELECT id FROM sources WHERE tags && ARRAY[${FOREIGN_SOURCE_TAG}]::text[]`).map((row) => row.id));
  const behind = behindSources(await sourceClocks(), at.getTime(), true);
  const rows = (await heatRows(at, behind)).filter((r) => Number(r.participants) >= MIN_PARTICIPANTS && Number(r.editorial_participants) >= 1);
  rows.sort((a, b) => Number(b.heat) - Number(a.heat) || (b.latest_at?.getTime() ?? 0) - (a.latest_at?.getTime() ?? 0));

  // 先确认有可公开的精选报道，避免不能上榜的事件挤掉同车型的合格候选。
  const eligible = new Set((rows.length === 0 ? [] : await sql<{ story_id: number }[]>`
    SELECT DISTINCT f.story_id
    FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
    JOIN sources s ON s.id = p.source_id
    WHERE f.story_id = ANY(${rows.map((r) => r.story_id)}::bigint[]) AND p.selected AND ${evidenceCondition()} AND ${listedCondition(at)}`
  ).map((r) => r.story_id));
  const ranked = dedupByProduct(rows.filter((r) => eligible.has(r.story_id))
    .map((r) => ({ row: r, productKey: r.product_key, majorNode: r.major_node })));
  const entries: HotEntry[] = [];
  const board: BoardEvidence[] = [];
  let grouped: Awaited<ReturnType<typeof rankingReports>> | undefined;
  for (const [i, { row: r }] of ranked.entries()) {
    if (entries.length + board.length >= BOARD_LIMIT) break;
    if (!grouped || i % BOARD_LIMIT === 0) grouped = await rankingReports(ranked.slice(i, i + BOARD_LIMIT).map(({ row }) => row.story_id), at);
    const reports = grouped.get(r.story_id) ?? [];
    if (reports.length === 0) continue;
    // A story makes the board only when at least one of its reports is selected: heat from mere
    // overseas echo-chambers (many sources restating one another, none selected) does not qualify.
    if (!reports.some((report) => report.selected)) continue;
    // 事件的报道全是外文源、且没有一篇讲国内的不上榜；有中文源跟进或外文报道讲了国内，照常上榜。
    if (reports.every((report) => foreignSourceIds.has(report.source_id) && !report.home_relevant)) continue;
    const heat = heatIndex(Number(r.heat));
    // The change against six hours before compares only participants whose sources were observed
    // throughout; with none of the earlier ones observed there is no comparison.
    const prevAll = heatIndex(Number(r.heat_prev));
    const [cur, prev] = Number(r.uncomparable) > 0 ? [heatIndex(Number(r.heat_obs)), heatIndex(Number(r.heat_prev_obs))] : [heat, prevAll];
    const pct = prev > 0 ? (cur - prev) / prev : null;
    const firstAt = r.first_report_at ?? reports[0]!.at;
    const isNew = at.getTime() - firstAt.getTime() < 6 * 3600 * 1000;
    const surge = Number(r.recent6h) >= 3 && Number(r.recent6h) / Number(r.participants) >= 0.5;
    const badges: HotEntry["badges"] = [];
    if (surge) badges.push("surge");
    if (isNew) badges.push("new");
    if (!surge && pct !== null && pct > 0.15) badges.push("rising");
    const stats: BoardEvidence = {
      rank: entries.length + board.length + 1,
      storyId: r.story_id,
      heat,
      trend: prevAll <= 0 ? "new" : pct === null ? "unknown" : pct > 0.1 ? "up" : pct < -0.1 ? "down" : "flat",
      trendPct: pct === null ? null : Math.round(pct * 1000) / 10,
      badges,
      participantCount: Number(r.participants),
      sourceCount: Number(r.editorial_participants),
    };
    if (entries.length === 10) {
      board.push(stats);
      continue;
    }
    // The event is shown under its own title, linked to the fact most sources report: the launch,
    // not the leak or teaser that came first. Between equally reported facts the earlier one stands,
    // so a single high-scoring follow-up cannot take the link.
    type Report = (typeof reports)[number];
    const byFact = new Map<number, Report[]>();
    for (const report of reports) {
      const group = byFact.get(report.fact_id);
      if (group) group.push(report);
      else byFact.set(report.fact_id, [report]);
    }
    const sourceCount = (list: Report[]) => new Set(list.map((report) => report.source_id)).size;
    const firstSeen = (list: Report[]) => Math.min(...list.map((report) => report.timeline_at.getTime()));
    const members = [...byFact.values()].sort((a, b) => sourceCount(b) - sourceCount(a) || firstSeen(a) - firstSeen(b) || a[0]!.fact_id - b[0]!.fact_id)[0]!;
    const selected = members.filter((report) => report.selected);
    const seated = selected.filter(report => report.seat);
    const rep = holdSeatRepresentative(seated.length ? seated : selected.length ? selected : members) ?? members[0]!;
    // Who counts for the heat above (freshSignals), latest first.
    const participants = await sql<{ name: string; kind: "editorial" | "signal"; tier: string; at: Date }[]>`
      SELECT DISTINCT ON (cs.participant_key) s.name, cs.kind, s.tier, cs.observed_at AS at
      FROM ${freshSignals(new Date(at.getTime() - HEAT_WINDOW_HOURS * 3600_000), at, [Number(r.story_id)])} cs
      JOIN sources s ON s.id = cs.source_id
      ORDER BY cs.participant_key, (cs.kind = 'editorial') DESC, cs.observed_at DESC`;
    // The reporting sources of the window, latest first (signal participants are counted separately).
    const reporting = participants.filter((p) => p.kind === "editorial").sort((x, y) => y.at.getTime() - x.at.getTime());
    const sourceNames = [...new Set(reporting.map((x) => x.name))].slice(0, 8);
    entries.push({
      ...stats,
      storyPublicId: r.public_id,
      title: r.title,
      signalCount: Number(r.signal_participants),
      reportCount: reports.length,
      sourceNames,
      latestAt: (r.latest_at ?? at).toISOString(),
      firstReportAt: firstAt.toISOString(),
      representativeItemId: rep.article_id,
      representativeUrl: rep.url,
      representativeSource: rep.source_name,
      // Faces go to the 精选组 by tier, the most recently active first within a tier (ordered before the cap).
      participants: participants
        .sort((x, y) => Number(y.kind === "editorial") - Number(x.kind === "editorial") || tierRank(x.tier) - tierRank(y.tier) || y.at.getTime() - x.at.getTime())
        .slice(0, 40).map(({ name, kind, tier }) => ({ name, kind, tier })),
    });
  }
  const [row] = await sql<{ id: number }[]>`
    INSERT INTO hot_rankings (computed_at, rule_version, entries, evidence, published)
    VALUES (${at}, ${HOT_RULE_VERSION}, ${sql.json(entries as never)},
            ${sql.json({ windowHours: HEAT_WINDOW_HOURS, halfLifeHours: HALF_LIFE_HOURS, minParticipants: MIN_PARTICIPANTS, candidates: rows.length, board } as never)}, true)
    RETURNING id`;
  // Keep a bounded history of rankings.
  await sql`DELETE FROM hot_rankings WHERE computed_at < now() - interval '30 days'`;
  return { id: row!.id, entries: entries.length };
}

/**
 * One bounded batch per hour, shared by live snapshots and historical repair. All derived fields
 * are replaced together, including the cohort when a source's participation changes.
 */
async function saveHeat(rows: HeatRow[], hour: Date): Promise<number> {
  for (let i = 0; i < rows.length; i += 1000) {
    const values = rows.slice(i, i + 1000).map((r) => ({
      story_id: r.story_id, hour, heat: heatIndex(Number(r.heat)), participants: Number(r.participants),
      cohort: Number(r.editorial_participants), complete: Number(r.behind_participants) === 0,
    }));
    await sql`INSERT INTO story_heat_hourly ${sql(values)}
      ON CONFLICT (story_id, hour) DO UPDATE SET heat = EXCLUDED.heat, participants = EXCLUDED.participants,
        cohort = EXCLUDED.cohort, complete = EXCLUDED.complete`;
  }
  return rows.length;
}

/**
 * Hourly heat snapshot for active stories (event page trend). An hour taken while a participant's
 * source was behind is marked incomplete (the charts leave it out) and recomputed once the sources
 * have fetched past it: values are deterministic from the signals, which carry the source's time.
 */
export async function snapshotHeat(at = new Date()): Promise<{ stories: number; repaired: number }> {
  const hour = new Date(Math.floor(at.getTime() / 3600000) * 3600000);
  const clocks = await sourceClocks();
  const rows = await heatRows(hour, behindSources(clocks, hour.getTime(), true));
  await saveHeat(rows, hour);
  let repaired = 0;
  const stale = await sql<{ hour: Date; stories: number[] }[]>`
    SELECT hour, array_agg(story_id) AS stories FROM story_heat_hourly
    WHERE NOT complete AND hour < ${hour} AND hour > ${new Date(hour.getTime() - HEAT_WINDOW_HOURS * 3600000)}
      AND story_id IN (SELECT id FROM stories WHERE merged_into IS NULL)
    GROUP BY hour ORDER BY hour`;
  for (const s of stale) {
    const rows = await heatRows(s.hour, behindSources(clocks, s.hour.getTime(), false), s.stories.map(Number));
    repaired += await saveHeat(rows.filter((r) => Number(r.behind_participants) === 0), s.hour);
  }
  return { stories: rows.length, repaired };
}

/**
 * A story's heat hour by hour for its page chart: the hours observed in full over the
 * last `days`, each computed from the current evidence of one group of participants, those whose
 * sources were all collecting before the first plotted hour's window began, so the line compares like
 * with like across the whole plot, and counting at each hour what was heat then (newsDatedSignals).
 * No such participant: no line.
 */
export async function heatSeries(storyId: number, now = new Date(), days = 7): Promise<Array<{ hour: Date; heat: number; participants: number }>> {
  const hours = (await sql<{ hour: Date }[]>`
    SELECT hour FROM story_heat_hourly WHERE story_id = ${storyId} AND complete AND hour > ${new Date(now.getTime() - days * 86400_000)} AND hour <= ${now}
    ORDER BY hour`).map((h) => h.hour.getTime());
  if (!hours.length) return [];
  const since = hours[0]! - HEAT_WINDOW_HOURS * 3600_000;
  const rows = await sql<{ participant_key: string; observed_at: Date; source_since: Date; news_at: Date | null }[]>`
    SELECT participant_key, observed_at, source_since, coalesce(post_news_at, story_news_at) AS news_at
    FROM ${newsDatedSignals(new Date(since), now, [storyId])} nd`;
  const late = new Set(rows.filter((r) => r.source_since.getTime() > since).map((r) => r.participant_key));
  const times = new Map<string, Array<{ posted: number; news: number }>>();
  for (const r of rows) {
    // News that never took off is never heat (tookOffWithin).
    if (late.has(r.participant_key) || !r.news_at) continue;
    times.set(r.participant_key, [...(times.get(r.participant_key) ?? []), { posted: r.observed_at.getTime(), news: r.news_at.getTime() }]);
  }
  const series = hours.map((hour) => {
    let heat = 0;
    let participants = 0;
    for (const list of times.values()) {
      let last = -Infinity;
      for (const p of list) if (p.posted <= hour && p.news <= hour && p.posted > hour - HEAT_WINDOW_HOURS * 3600_000 && p.news > hour - HEAT_WINDOW_HOURS * 3600_000 && p.posted > last) last = p.posted;
      if (last === -Infinity) continue;
      heat += 0.5 ** ((hour - last) / 3600_000 / HALF_LIFE_HOURS);
      participants += 1;
    }
    return { hour: new Date(hour), heat: heatIndex(heat), participants };
  });
  return series.some((p) => p.heat > 0) ? series : [];
}
