// Stories (events) and the hot ranking through the public read layer. The website sees heat values;
// v1 and MCP only see ranks and counts.
import type { HeatPoint, HotResponse, StoryDetail, StoryTimelineView } from "@aihot/contracts/site";
import { beijingDate, beijingTime } from "@aihot/contracts/time";
import type { ReaderPreview } from "@aihot/contracts/reader";
import { POLICY, SITE } from "@aihot/site";
import { one, sql } from "../db.ts";
import { shared } from "../lib/cache.ts";
import { proxiedImage, proxiedImageSet } from "../media/imgproxy.ts";
import { behindSources, currentSignals, freshSignals, heatSeries, HEAT_WINDOW_HOURS, sourceClocks, type HotRanking } from "../events/hot.ts";
import { relatedEvidence, RELATED_MIN_REPORTS } from "../events/related.ts";
import { DEFAULT_TIMELINE, reportView, storyContent } from "./story-content.ts";
import { evidenceCondition, listedCondition, storyReportCondition } from "./scope.ts";
import { publicSourceName } from "./rules.ts";
import { boardRows, latestHotRanking, rankingExtras } from "./hot.ts";
import { storyTexts } from "./story-text.ts";
import { topicsOfStory } from "./topics.ts";
import { mentionsIn } from "./mentions.ts";
import { itemUrl, storyUrl, v1StoryApiUrl } from "./links.ts";

export type StoryLookup = { kind: "found"; storyId: number; publicId: string } | { kind: "merged"; target: string } | { kind: "not_found" };

function storyStatusFor(latestAt: Date | null, now: number): "active" | "watching" | "settled" {
  if (!latestAt) return "settled";
  const age = now - latestAt.getTime();
  if (age < 24 * 3600 * 1000) return "active";
  if (age < 72 * 3600 * 1000) return "watching";
  return "settled";
}

export async function resolveStory(publicId: string): Promise<StoryLookup> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(publicId)) return { kind: "not_found" };
  const [s] = await sql<{ id: number; merged_into: number | null }[]>`SELECT id, merged_into FROM stories WHERE public_id = ${publicId}`;
  let targetId: number | null = s ? (s.merged_into ?? null) : null;
  if (!s) {
    const [alias] = await sql<{ story_id: number }[]>`SELECT story_id FROM story_aliases WHERE public_id = ${publicId}`;
    if (!alias) return { kind: "not_found" };
    targetId = alias.story_id;
  }
  if (targetId) {
    const [target] = await sql<{ public_id: string }[]>`
      WITH RECURSIVE chain AS (
        SELECT id, public_id, merged_into FROM stories WHERE id = ${targetId}
        UNION ALL
        SELECT s.id, s.public_id, s.merged_into FROM stories s JOIN chain c ON s.id = c.merged_into
      )
      SELECT public_id::text FROM chain WHERE merged_into IS NULL`;
    return target ? { kind: "merged", target: target.public_id } : { kind: "not_found" };
  }
  return { kind: "found", storyId: s!.id, publicId };
}

/** The simple reader preview has no timeline, representative selection, or charts. */
export async function loadStoryShare(storyId: number, now = new Date()): Promise<ReaderPreview | null> {
  const [row] = await sql<{ title: string; summary: string | null; source: string; at: Date }[]>`
    SELECT st.title, p.summary, s.name AS source, coalesce(p.published_at, p.discovered_at) AS at
    FROM stories st JOIN facts f ON f.story_id = st.id JOIN fact_articles fa ON fa.fact_id = f.id
    JOIN publications p ON p.article_id = fa.article_id JOIN sources s ON s.id = p.source_id
    WHERE st.id = ${storyId} AND st.merged_into IS NULL AND ${evidenceCondition()} AND ${storyReportCondition(now)}
    ORDER BY at DESC, p.article_id LIMIT 1`;
  return row ? { title: row.title, summary: row.summary, source: publicSourceName(row.source), published_at: row.at.toISOString() } : null;
}

/** Sample public reporting, not the time an event took place. Never combine
 * the time of a fact's first report with a later representative's byline. */
function posterTimeline({ firstReport: first, latestReport: last, progress }: NonNullable<Awaited<ReturnType<typeof storyContent>>>) {
  if (!first || first.id === last.id) return [];
  const key = (s: string) => s.toLowerCase().replace(/\s+/gu, "").replace(/[，、。！？,!?]+$/u, "");
  const start = key(first.title), end = key(last.title);
  const middle = progress
    .filter(({ representative: r }) => r.at > first.at && r.at < last.at && ![start, end].includes(key(r.title)))
    .sort((a, b) => b.reportCount - a.reportCount)[0]?.representative;
  const points = [first];
  if (middle) points.push(middle);
  if (end !== start) points.push(last);
  if (points.length < 2) return [];
  return points.map(r => {
    const time = beijingTime(r.at);
    return {
      date: beijingDate(r.at), time: !r.dated ? "收录" : time === "00:00" ? "—" : time,
      title: r.title, source: publicSourceName(r.source_name),
    };
  });
}

/** Concurrent image requests share one read. Later requests revalidate against the public projection. */
export const loadStoryForImage = shared(({ storyId, poster }: { storyId: number; poster: boolean }) => `${storyId}:${poster}`,
  async ({ storyId, poster }) => {
    const now = new Date();
    const [content, texts, ranking] = await Promise.all([
      storyContent(storyId, now, poster ? "poster" : "og"), storyTexts([storyId], now), poster ? null : latestHotRanking(),
    ]);
    if (!content) return null;
    const { s, origin, latestReport } = content;
    const text = texts.get(storyId)!;
    const latest = text.latest ?? latestReport;
    return {
      publicId: s.public_id, title: s.title, sourceCount: s.sources, reportCount: s.reports,
      rank: ranking?.entries.find(e => e.storyId === storyId)?.rank ?? null,
      latest: latest.title, latestAt: latest.at.toISOString(),
      summary: text.digest ?? text.summary ?? origin?.summary ?? (latest.title === s.title ? null : latest.title),
      timeline: poster ? posterTimeline(content) : [],
    };
  });

async function relatedStories(storyId: number, now: Date) {
  return sql<{ public_id: string; title: string; relation: "storyline" | "related" }[]>`
    SELECT st.public_id::text, st.title, l.relation FROM story_links l JOIN stories st ON st.id = l.other_id
    LEFT JOIN LATERAL (
      SELECT count(*) FILTER (WHERE valid) AS reports, bool_and(valid) AS unchanged
      FROM ${relatedEvidence(sql`l.story_id`, sql`l.other_id`, now)} evidence
    ) support ON l.relation = 'related'
    WHERE l.story_id = ${storyId} AND st.merged_into IS NULL
      AND (l.relation <> 'related' OR support.unchanged IS NOT FALSE OR support.reports >= ${RELATED_MIN_REPORTS})
      AND EXISTS (
      SELECT 1 FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
      JOIN sources s ON s.id = p.source_id
      WHERE f.story_id = st.id AND ${evidenceCondition()} AND ${storyReportCondition(now)}
    ) ORDER BY st.latest_at DESC NULLS LAST, st.id DESC LIMIT 8`;
}

type DocumentView = StoryTimelineView | "export";

async function storyDocument(storyId: number, now: Date, view: DocumentView) {
  const [content, texts, related] = await Promise.all([
    storyContent(storyId, now, view), storyTexts([storyId], now), relatedStories(storyId, now),
  ]);
  if (!content) return null;
  const { s, reports, origin, progress, official, latestReport, timelinePage } = content;
  const text = texts.get(storyId)!;
  // Historical stories without listed evidence retain their latest readable report.
  const latest = text.latest ?? latestReport;
  const latestAt = latest.at;
  const excerpt = !text.digest && !text.summary && origin?.summary ? { text: origin.summary, sourceName: publicSourceName(origin.source_name) } : null;
  return {
    publicId: s.public_id,
    title: s.title,
    status: storyStatusFor(latestAt, now.getTime()),
    reportCount: s.reports,
    selectedReportCount: s.selected,
    sourceCount: s.sources,
    firstReportAt: s.first_at.toISOString(),
    latestAt: latestAt.toISOString(),
    digest: text.digest,
    digestUpdatedAt: text.digestUpdatedAt?.toISOString() ?? null,
    summary: text.summary,
    excerpt,
    latest: latest.title,
    latestReport: { id: latest.id },
    developments: progress.map(d => ({ ...d, representative: reportView(d.representative), chain: d.chain.map(reportView) })),
    officialReports: official.map(reportView),
    timeline: reports.map(r => view === "export" && r.url ? { ...reportView(r), originalUrl: r.url } : reportView(r)),
    timelinePage,
    related: related.map((r) => ({ publicId: r.public_id, title: r.title, relation: r.relation })),
  };
}

/** Downloads need the complete public timeline, but no charts, source lag, ranking or topic directory. */
export const loadStoryExport = (storyId: number, now = new Date()) => storyDocument(storyId, now, "export");

// Coalesce only overlapping requests for the exact same page. No result is retained after it settles.
const sharedDetail = shared(({ storyId, view }: { storyId: number; view: StoryTimelineView }) =>
  `${storyId}:${view.order}:${view.filter}:${view.page}`, ({ storyId, view }) => queryStoryDetail(storyId, new Date(), view));

export function loadStoryDetail(storyId: number, now?: Date, view: StoryTimelineView = DEFAULT_TIMELINE) {
  return now ? queryStoryDetail(storyId, now, view) : sharedDetail({ storyId, view });
}

async function queryStoryDetail(storyId: number, now: Date, view: StoryTimelineView): Promise<StoryDetail | null> {
  const windowFrom = new Date(now.getTime() - HEAT_WINDOW_HOURS * 3600_000);
  // Who counts for the heat of the window is who the ranking counts (freshSignals); the reports of
  // the window are every report posted in it, restatements included.
  const whyRead = sql<{ p24: number; p6: number; r24: number; sources: string[] }[]>`
    WITH fresh AS MATERIALIZED (SELECT * FROM ${freshSignals(windowFrom, now, [storyId])} f)
    SELECT ARRAY(SELECT DISTINCT source_id FROM fresh) AS sources,
           (SELECT count(DISTINCT participant_key) FROM fresh) AS p24,
           (SELECT count(DISTINCT participant_key) FROM fresh f
             WHERE f.observed_at > ${now}::timestamptz - interval '6 hours'
               AND NOT EXISTS (SELECT 1 FROM ${currentSignals()} x WHERE x.story_id = ${storyId} AND x.participant_key = f.participant_key
                               AND x.observed_at <= ${now}::timestamptz - interval '6 hours')) AS p6,
           (SELECT count(*) FROM ${currentSignals()} c WHERE c.story_id = ${storyId} AND c.observed_at > ${windowFrom} AND c.observed_at <= ${now}
             AND c.kind = 'editorial') AS r24`.then(async (rows) => {
    // Check collection lag only for sources counted above. Most archived stories have none.
    const { sources, p24, p6, r24 } = one(rows);
    const clocks = await sourceClocks(sources);
    return {
      participants24h: Number(p24),
      newParticipants6h: Number(p6),
      recentReports24h: Number(r24),
      observationComplete: behindSources(clocks, now.getTime(), true).length === 0,
    };
  });
  const [document, why, ranking, heat, topics] = await Promise.all([
    storyDocument(storyId, now, view), whyRead, latestHotRanking(), heatSeries(storyId, now),
    topicsOfStory(storyId, now),
  ]);
  if (!document) return null;
  const entry = ranking?.entries.find(e => e.storyId === storyId);
  return {
    ...document,
    whyHot: { ...why, rank: entry?.rank ?? null },
    heat: heat.map((h): HeatPoint => ({ hour: h.hour.toISOString(), heat: Number(h.heat), participants: h.participants })),
    topics,
    mentions: await mentionsIn([document.digest ?? document.summary ?? document.excerpt?.text]),
  };
}

const SPARK_HOURS = 24;

/** Hourly heat of the ranked stories over the day before the ranking, one slot per hour. */
async function sparklines(storyIds: number[], at: Date): Promise<Map<number, Array<number | null>>> {
  const end = Math.floor(at.getTime() / 3600000) * 3600000;
  const start = end - SPARK_HOURS * 3600000;
  const rows = storyIds.length
    ? await sql<{ story_id: number; hour: Date; heat: string }[]>`
        SELECT story_id, hour, heat FROM story_heat_hourly
        WHERE story_id = ANY(${storyIds}::bigint[]) AND complete AND hour >= ${new Date(start)} AND hour <= ${new Date(end)}`
    : [];
  const out = new Map<number, Array<number | null>>(storyIds.map((id) => [id, Array.from({ length: SPARK_HOURS + 1 }, () => null)]));
  for (const r of rows) {
    const slot = Math.round((r.hour.getTime() - start) / 3600000);
    const line = out.get(Number(r.story_id));
    if (line && slot >= 0 && slot <= SPARK_HOURS) line[slot] = Number(r.heat);
  }
  return out;
}

// Shared by concurrent readers of a ranking, but read again each time: a cover's visibility follows
// publication changes.
const hotCovers = shared((ranking: HotRanking) => String(ranking.id), queryHotCovers);

/** A picture per story from its public reports, the representative first, wide enough for a card. */
async function queryHotCovers({ entries }: HotRanking) {
  const at = new Date();
  const ids = entries.map((e) => e.storyId);
  const reps = entries.map((e) => e.representativeItemId).filter((id): id is string => !!id);
  const rows = await sql<{ story_id: number; m: { url: string; width?: number; height?: number } }[]>`
    SELECT DISTINCT ON (p.story_id) p.story_id, img.m
    FROM publications p JOIN articles a ON a.id = p.article_id
    CROSS JOIN LATERAL (
      SELECT m FROM jsonb_array_elements(coalesce(a.media, '[]'::jsonb)) m
      WHERE m->>'kind' = 'image' AND coalesce((m->>'width')::numeric, 800) >= 480
        -- 已知极端比例（竖长截图、超宽拼接图）裁进卡片会变形，不选。
        AND (m->>'width' IS NULL OR m->>'height' IS NULL
          OR (m->>'width')::numeric / nullif((m->>'height')::numeric, 0) BETWEEN 0.6 AND 2.8)
      LIMIT 1
    ) img
    WHERE p.story_id = ANY(${ids}::bigint[]) AND ${listedCondition(at)} AND NOT p.suppress_original
      ${POLICY.xPostIsFullText ? sql`AND (p.channel <> 'x' OR (p.body_mode = 'full'
        AND EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND s.site_fulltext)))` : sql``}
    ORDER BY p.story_id, (p.article_id::text = ANY(${reps}::text[])) DESC, p.first_party DESC, p.selected DESC, coalesce(p.score, 0) DESC, p.article_id`;
  const covers = new Map(rows.map((c) => [Number(c.story_id), { url: c.m.url, width: typeof c.m.width === "number" ? c.m.width : null, height: typeof c.m.height === "number" ? c.m.height : null }]));
  return covers;
}

export async function loadHot(view: "top" | "board" = "top"): Promise<HotResponse> {
  const ranking = await latestHotRanking();
  if (!ranking) return { computedAt: null, windowHours: HEAT_WINDOW_HOURS, entries: [] };
  const at = new Date(ranking.computedAt);
  const [sparks, covers, extras, more] = await Promise.all([
    sparklines(
      ranking.entries.map((e) => e.storyId),
      at,
    ),
    hotCovers(ranking),
    rankingExtras(ranking),
    view === "board" ? boardRows(ranking) : undefined,
  ]);
  return {
    computedAt: ranking.computedAt,
    windowHours: HEAT_WINDOW_HOURS,
    ...(more ? { more } : {}),
    entries: ranking.entries.map((e) => {
      const picture = covers.get(e.storyId);
      const coverUrl = picture ? proxiedImage(picture.url, "full") : null;
      const text = extras.text(e);
      // The card clips its text to a few lines; complete public words belong to the event page.
      const summary = text.summary ? Array.from(text.summary) : null;
      return {
        rank: e.rank,
        story: { publicId: e.storyPublicId, title: e.title },
        heat: e.heat,
        trend: e.trend,
        trendPct: e.trendPct,
        badges: e.badges,
        participantCount: e.participantCount,
        sourceCount: e.sourceCount,
        sourceNames: [...new Set(e.sourceNames.map(publicSourceName))],
        participants: extras.participants(e),
        spark: sparks.get(e.storyId) ?? [],
        summary: summary && summary.length > 480 ? summary.slice(0, 480).join('') + '…' : text.summary,
        latest: text.latest,
        cover: picture && coverUrl ? { url: coverUrl, srcSet: proxiedImageSet(picture.url, "hero") ?? undefined, width: picture.width, height: picture.height } : null,
      };
    }),
  };
}

// v1 shapes (ranks and counts only; no heat values)

export async function v1HotTopics() {
  const ranking = await latestHotRanking();
  const items = (ranking?.entries ?? []).map((e) => {
    const links = {
      aihot: e.representativeItemId ? itemUrl(e.representativeItemId) : storyUrl(e.storyPublicId),
      original: e.representativeUrl ?? storyUrl(e.storyPublicId),
      story: storyUrl(e.storyPublicId),
    };
    return {
      rank: e.rank,
      id: e.representativeItemId ?? e.storyPublicId,
      title: e.title,
      source: { name: e.representativeSource ?? e.sourceNames[0] ?? SITE.name },
      links,
      sourceCount: e.sourceCount,
      signalCount: e.signalCount,
      participantCount: e.participantCount,
      sourceNames: e.sourceNames,
      latestAt: new Date(e.latestAt).toISOString(),
    };
  });
  return { schemaVersion: 1 as const, count: items.length, items };
}

export async function v1Story(storyId: number) {
  const now = new Date();
  const [content, texts, related] = await Promise.all([
    storyContent(storyId, now, "v1"), storyTexts([storyId], now), relatedStories(storyId, now),
  ]);
  if (!content) return null;
  const { s, reports, latestReport } = content;
  // The latest development and digest follow the same evidence as the website.
  const text = texts.get(storyId)!;
  const latest = text.latest ?? latestReport;
  const latestAt = latest.at;
  const neighbors = related.map((r) => {
    const links = { aihot: storyUrl(r.public_id), api: v1StoryApiUrl(r.public_id) };
    return { publicId: r.public_id, title: r.title, relation: r.relation, links };
  });
  return {
    schemaVersion: 1 as const,
    story: {
      publicId: s.public_id,
      title: s.title,
      status: storyStatusFor(latestAt, now.getTime()) === "settled" ? ("settled" as const) : ("active" as const),
      sourceCount: s.sources,
      reportCount: s.reports,
      firstReportAt: s.first_at.toISOString(),
      ...(s.first_undated ? { firstReportUndated: true } : {}),
      latestAt: latestAt.toISOString(),
      latest: latest.title,
      digest: text.digest,
      digestUpdatedAt: text.digestUpdatedAt?.toISOString() ?? null,
      links: { aihot: storyUrl(s.public_id) },
      reports: reports.map((r) => ({
        id: r.id,
        title: r.title,
        summary: r.summary,
        source: { name: r.source_name, firstParty: r.first_party },
        publishedAt: r.at.toISOString(),
        ...(r.dated ? {} : { undated: true }),
        links: { aihot: itemUrl(r.id), original: r.url },
      })),
      storyline: neighbors.filter((n) => n.relation === "storyline"),
      related: neighbors.filter((n) => n.relation === "related"),
    },
  };
}
