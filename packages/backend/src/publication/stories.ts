// Stories (events) and the hot ranking through the public read layer. The website sees heat values;
// v1 and MCP only see ranks and counts.
import type { HeatPoint, HotResponse, StoryDetail, StoryFactView, StoryReportView, StoryTimelineView } from "@aihot/contracts/site";
import type { ReaderPreview } from "@aihot/contracts/reader";
import { SITE } from "@aihot/site";
import { sql } from "../db.ts";
import { shared } from "../lib/cache.ts";
import { proxiedImage, proxiedImageSet } from "../media/imgproxy.ts";
import { behindSources, currentSignals, heatSeries, sourceClocks, type HotRanking } from "../events/hot.ts";
import { relatedEvidence, RELATED_MIN_REPORTS } from "../events/related.ts";
import { holdSeatRepresentative, representativePriority, REPRESENTATIVE_COLUMNS, type RepresentativeIdentity } from "./representative.ts";
import { compositeCondition, evidenceCondition, listedCondition, storyReportCondition } from "./scope.ts";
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

interface ReportRow extends RepresentativeIdentity {
  role: string;
  body_mode: "full" | "summary";
  score: number | null;
  timeline_at: Date;
  id: string;
  title: string;
  summary: string | null;
  url: string;
  selected: boolean;
  at: Date;
  source_id: string;
  source_name: string;
  first_party: boolean;
  fact_id: number;
}

/**
 * Every report linked to the story's facts that has a public page (rules.hasItemPage: editorial source,
 * summarised or not), mentions included (an article's other events). New grouping only links
 * pool-eligible articles; imported hot stories also carry reports the pool leaves out. hot_signal
 * material only adds heat and is not listed.
 */
async function storyReports(storyId: number, now: Date): Promise<ReportRow[]> {
  return sql<ReportRow[]>`
    SELECT DISTINCT ON (p.article_id) p.article_id, p.article_id AS id, p.title, p.summary, p.url, p.selected,
      coalesce(p.published_at, p.discovered_at) AS at, s.id AS source_id, s.name AS source_name,
      (s.tier = 'T1') AS first_party, f.id AS fact_id,
      CASE WHEN ${compositeCondition()} THEN 'mention' ELSE fa.role END AS role, p.body_mode, p.score, p.timeline_at, ${REPRESENTATIVE_COLUMNS}
    FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
    JOIN sources s ON s.id = p.source_id
    WHERE f.story_id = ${storyId} AND ${storyReportCondition(now)}
    ORDER BY p.article_id, (fa.role = 'primary') DESC, (fa.role <> 'mention') DESC, f.id`;
}

function reportView(r: ReportRow): StoryReportView {
  return {
    id: r.id,
    title: r.title,
    summary: r.summary,
    source: { name: publicSourceName(r.source_name), firstParty: r.first_party },
    publishedAt: r.at.toISOString(),
    selected: r.selected,
  };
}

/** The story's reports newest first, its developments, and its latest and first non-mention reports. */
async function storyContent(storyId: number, now: Date, otherReadFinished?: Promise<void>) {
  const [s] = await sql<{ public_id: string; title: string }[]>`SELECT public_id::text, title FROM stories WHERE id = ${storyId}`;
  if (!s) return null;
  await otherReadFinished;
  const reportsRead = storyReports(storyId, now);
  const factsRead = sql<{ id: number; public_id: string; title: string }[]>`
    SELECT id, public_id, title FROM facts WHERE story_id = ${storyId}`;
  // An empty report list returns before the facts are needed.
  void factsRead.catch(() => {});
  const reports = await reportsRead;
  if (reports.length === 0) return null;
  reports.sort((a, b) => b.at.getTime() - a.at.getTime() || a.id.localeCompare(b.id));

  const primaryReports = reports.filter((r) => r.role !== "mention");
  const byFact = new Map<number, ReportRow[]>();
  for (const r of primaryReports) byFact.set(r.fact_id, [...(byFact.get(r.fact_id) ?? []), r]);
  const facts = await factsRead;
  const developments = facts
    .filter((f) => byFact.has(f.id))
    .map((f) => {
      const members = byFact.get(f.id)!;
      const selected = members.filter((r) => r.selected);
      const rep = holdSeatRepresentative(selected.length ? selected : members) ?? members[0]!;
      const first = members.reduce((m, r) => (r.at < m ? r.at : m), members[0]!.at);
      // How the account grew to the current report: the earlier reports of the news that added something
      // readers did not have before — the first report, and each one with sources of its own — oldest first.
      // A report that only passed on the earlier ones is a step nowhere and is left to the full list.
      const ordered = [...members].sort((a, b) => a.at.getTime() - b.at.getTime());
      const trackOf = (r: ReportRow): StoryFactView["track"] =>
        representativePriority(r) === 0 ? "party" : representativePriority(r) === 1 ? "fullest" : representativePriority(r) === 2 ? "authority" : "first";
      const chain = ordered.filter((r, i) => r.id !== rep.id && (i === 0 || (r.fuller_source && !r.restates_others)));
      return { factId: f.public_id, title: f.title, firstReportAt: first.toISOString(), reportCount: members.length, representative: rep,
        track: trackOf(rep), chain };
    })
    .sort((a, b) => Date.parse(b.firstReportAt) - Date.parse(a.firstReportAt));

  const latestReport = primaryReports[0];
  if (!latestReport) return null;
  const firstReportAt = primaryReports[primaryReports.length - 1]!.at;
  return { s, reports, primaryReports, developments, latestReport, firstReportAt };
}

/** The story title and the latest report available on its public timeline. */
export async function loadStoryShare(storyId: number, now = new Date()): Promise<ReaderPreview | null> {
  const content = await storyContent(storyId, now);
  if (!content) return null;
  const { s, latestReport } = content;
  return { title: s.title, summary: latestReport.summary, source: publicSourceName(latestReport.source_name), published_at: latestReport.at.toISOString() };
}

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

const TIMELINE_PAGE_SIZE = 100;
const DEFAULT_TIMELINE: StoryTimelineView = { order: "desc", filter: "all", page: 1 };

export async function loadStoryDetail(
  storyId: number,
  now = new Date(),
  view: StoryTimelineView | "export" = DEFAULT_TIMELINE,
): Promise<StoryDetail | null> {
  const whyRead = sql<{ p48: number; p6: number; r24: number }[]>`
    WITH cs AS (SELECT * FROM ${currentSignals()} c WHERE story_id = ${storyId} AND observed_at <= ${now})
    SELECT count(DISTINCT participant_key) FILTER (WHERE observed_at > ${now}::timestamptz - interval '48 hours') AS p48,
           count(DISTINCT participant_key) FILTER (WHERE observed_at > ${now}::timestamptz - interval '6 hours'
             AND participant_key NOT IN (SELECT participant_key FROM cs x WHERE x.observed_at <= ${now}::timestamptz - interval '6 hours')) AS p6,
           count(*) FILTER (WHERE kind = 'editorial' AND observed_at > ${now}::timestamptz - interval '24 hours') AS r24
    FROM cs`;
  // Complete when none of the sources behind the last 48 hours' participants is behind on collection.
  const partialRead = sourceClocks().then((clocks) => {
    const behind = behindSources(clocks, now.getTime(), true);
    return behind.length
      ? sql<{ n: number }[]>`SELECT count(*)::int AS n FROM ${currentSignals()} cs WHERE story_id = ${storyId} AND source_id = ANY(${behind}::text[])
                                  AND observed_at > ${now}::timestamptz - interval '48 hours' AND observed_at <= ${now}`
      : [{ n: 0 }];
  });
  const reads = [
    whyRead,
    latestHotRanking(),
    // Only hours observed in full are drawn (the chart leaves a gap otherwise), over one comparable group.
    heatSeries(storyId, now),
    partialRead,
    relatedStories(storyId, now),
    topicsOfStory(storyId, now),
    storyTexts([storyId], now),
  ] as const;
  const otherReads = Promise.all(reads);
  // A story without public content can return before these reads settle.
  void otherReads.catch(() => {});
  // The story row starts alongside seven reads. Its two follow-ups need one of those reads to finish.
  const otherReadFinished = Promise.race(reads).then(() => {}, () => {});
  const content = await storyContent(storyId, now, otherReadFinished);
  if (!content) return null;
  const { s, reports, primaryReports, developments, latestReport, firstReportAt } = content;
  const [[why], ranking, heat, [partial], related, topics, texts] = await otherReads;
  const entry = ranking?.entries.find((e) => e.storyId === storyId) ?? null;
  const text = texts.get(storyId)!;
  // Historical stories without listed evidence retain their latest readable report.
  const latest = text.latest ?? latestReport;
  const latestAt = latest.at;
  // Without a digest or a summary of its own, the story opens with its first development's representative report.
  const first = developments[developments.length - 1]?.representative;
  const origin = first?.summary?.trim() ? first : primaryReports.find(r => r.summary?.trim());
  const excerpt = !text.digest && !text.summary && origin?.summary ? { text: origin.summary, sourceName: publicSourceName(origin.source_name) } : null;
  const selectedReports = reports.filter((r) => r.selected);
  const { order, filter, page: requestedPage } = view === "export" ? DEFAULT_TIMELINE : view;
  const matchingReports = filter === "selected" ? selectedReports : reports;
  const total = matchingReports.length;
  // A download includes the complete public timeline, already read above.
  const pageSize = view === "export" ? reports.length : TIMELINE_PAGE_SIZE;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(1, Math.trunc(requestedPage) || 1), pageCount);
  const start = (page - 1) * pageSize;
  const orderedReports = order === "asc" ? matchingReports.toReversed() : matchingReports;
  return {
    publicId: s.public_id,
    title: s.title,
    status: storyStatusFor(latestAt, now.getTime()),
    reportCount: reports.length,
    selectedReportCount: selectedReports.length,
    sourceCount: new Set(reports.map((r) => r.source_id)).size,
    firstReportAt: firstReportAt.toISOString(),
    latestAt: latestAt.toISOString(),
    digest: text.digest,
    digestUpdatedAt: text.digestUpdatedAt?.toISOString() ?? null,
    summary: text.summary,
    excerpt,
    latest: latest.title,
    latestReport: { id: latest.id },
    whyHot: {
      participants48h: Number(why?.p48 ?? 0),
      newParticipants6h: Number(why?.p6 ?? 0),
      recentReports24h: Number(why?.r24 ?? 0),
      observationComplete: !partial?.n,
      rank: entry?.rank ?? null,
    },
    developments: developments.map((d) => ({ factId: d.factId, title: d.title, firstReportAt: d.firstReportAt, reportCount: d.reportCount,
      track: d.track, representative: reportView(d.representative), chain: d.chain.map(reportView) })),
    officialReports: reports.filter((r) => r.role !== "mention" && r.first_party).slice(0, 12).map(reportView),
    timeline: orderedReports.slice(start, start + pageSize).map(reportView),
    timelinePage: { order, filter, page, pageCount, total },
    heat: heat.map((h): HeatPoint => ({ hour: h.hour.toISOString(), heat: Number(h.heat), participants: h.participants })),
    related: related.map((r) => ({ publicId: r.public_id, title: r.title, relation: r.relation })),
    topics,
    mentions: await mentionsIn([text.digest ?? text.summary ?? excerpt?.text]),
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
          OR (m->>'width')::numeric / (m->>'height')::numeric BETWEEN 0.6 AND 2.8)
      LIMIT 1
    ) img
    WHERE p.story_id = ANY(${ids}::bigint[]) AND ${listedCondition(at)} AND NOT p.suppress_original
    ORDER BY p.story_id, (p.article_id::text = ANY(${reps}::text[])) DESC, p.first_party DESC, p.selected DESC, coalesce(p.score, 0) DESC, p.article_id`;
  const covers = new Map(rows.map((c) => [Number(c.story_id), { url: c.m.url, width: typeof c.m.width === "number" ? c.m.width : null, height: typeof c.m.height === "number" ? c.m.height : null }]));
  return covers;
}

export async function loadHot(view: "top" | "board" = "top"): Promise<HotResponse> {
  const ranking = await latestHotRanking();
  if (!ranking) return { computedAt: null, windowHours: 48, entries: [] };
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
    windowHours: 48,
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
  const content = await storyContent(storyId, now);
  if (!content) return null;
  const { s, reports, latestReport, firstReportAt } = content;
  // The latest development and digest follow the same evidence as the website.
  const text = (await storyTexts([storyId], now)).get(storyId)!;
  const latest = text.latest ?? latestReport;
  const latestAt = latest.at;
  const neighbors = (await relatedStories(storyId, now)).map((r) => {
    const links = { aihot: storyUrl(r.public_id), api: v1StoryApiUrl(r.public_id) };
    return { publicId: r.public_id, title: r.title, relation: r.relation, links };
  });
  return {
    schemaVersion: 1 as const,
    story: {
      publicId: s.public_id,
      title: s.title,
      status: storyStatusFor(latestAt, now.getTime()) === "settled" ? ("settled" as const) : ("active" as const),
      sourceCount: new Set(reports.map((r) => r.source_id)).size,
      reportCount: reports.length,
      firstReportAt: firstReportAt.toISOString(),
      latestAt: latestAt.toISOString(),
      latest: latest.title,
      digest: text.digest,
      digestUpdatedAt: text.digestUpdatedAt?.toISOString() ?? null,
      links: { aihot: storyUrl(s.public_id) },
      reports: reports.slice(0, 50).map((r) => ({
        id: r.id,
        title: r.title,
        summary: r.summary,
        source: { name: r.source_name, firstParty: r.first_party },
        publishedAt: r.at.toISOString(),
        links: { aihot: itemUrl(r.id), original: r.url },
      })),
      storyline: neighbors.filter((n) => n.relation === "storyline"),
      related: neighbors.filter((n) => n.relation === "related"),
    },
  };
}
