// What the site tells readers about an event (the hot list and the event page), by the rule the digest is
// written by (events/digest.ts): its listed evidence. A digest stands while its saved evidence remains
// public and unchanged; the latest development is the newest listed evidence.
import { sql } from "../db.ts";
import { evidenceCondition, listedCondition, storyReportCondition } from "./scope.ts";
import { digestInputsHash, digestReports } from "./story-evidence.ts";

export interface StoryText {
  digest: string | null;
  digestUpdatedAt: Date | null;
  /** The saved digest's version while it stands. */
  digestVersion: number | null;
  /** How many reports the digest was written from; 0 while no digest stands. */
  digestReports: number;
  /** A saved event summary still supported verbatim by a current public report. */
  summary: string | null;
  /** The title and summary come from the same public report. */
  latest: { id: string; title: string; summary: string | null; at: Date } | null;
}

/** The event page and machine-readable collections use the same evidence at read time (stories st). */
export function storySummaryEvidence(now: Date) {
  return sql`SELECT p.article_id, p.summary
    FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
    JOIN sources s ON s.id = p.source_id
    WHERE f.story_id = st.id AND p.summary = st.summary AND ${evidenceCondition()} AND p.eligible AND ${storyReportCondition(now)}`;
}

export async function storyTexts(storyIds: number[], now = new Date(), view: "story" | "item" = "story"): Promise<Map<number, StoryText>> {
  if (storyIds.length === 0) return new Map();
  // 文章页不带整条报道时间线和每篇更正。仅追加更正说明时，摘要和综述指纹可能都没变。
  const canQuote = view === "item" ? sql`AND NOT p.suppress_original
    AND p.source_id IN (SELECT id FROM sources WHERE participation_mode = 'editorial')
    AND NOT EXISTS (SELECT 1 FROM editorial_overrides o
      WHERE o.article_id = p.article_id AND o.fields->'publicCorrections'->0 IS NOT NULL)` : sql``;
  const rows = await sql<{ id: number; digest: string | null; digest_updated_at: Date | null; article_ids: string[] | null; inputs_hash: string | null; version: number | null; current: boolean; summary: string | null; latest_id: string | null; latest_title: string; latest_summary: string | null; latest_at: Date }[]>`
    SELECT st.id, st.digest, st.digest_updated_at, saved.article_ids, saved.inputs_hash, saved.version,
      CASE WHEN EXISTS (${storySummaryEvidence(now)}) THEN st.summary END AS summary,
      coalesce(st.digest = saved.digest, false) AND NOT EXISTS (
        SELECT 1 FROM unnest(saved.article_ids) AS input(article_id)
        WHERE NOT EXISTS (SELECT 1 FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
          WHERE f.story_id = st.id AND p.article_id = input.article_id AND ${evidenceCondition()} AND ${listedCondition(now)} ${canQuote})
      ) AS current,
      latest.id AS latest_id, latest.title AS latest_title, latest.summary AS latest_summary, latest.at AS latest_at
    FROM stories st LEFT JOIN LATERAL (
      SELECT article_ids, inputs_hash, digest, version FROM story_digests WHERE story_id = st.id ORDER BY version DESC LIMIT 1
    ) saved ON true LEFT JOIN LATERAL (
      SELECT p.article_id AS id, p.title, p.summary, coalesce(p.published_at, p.discovered_at) AS at
      FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
      WHERE f.story_id = st.id AND ${evidenceCondition()} AND ${listedCondition(now)}
      ORDER BY coalesce(p.published_at, p.discovered_at) DESC, p.article_id LIMIT 1
    ) latest ON true
    WHERE st.id = ANY(${storyIds}::bigint[])`;
  // A long event can have thousands of later reports. Only the original digest inputs need
  // to be reread and fingerprinted to decide whether its text may still be shown.
  const current = rows.filter(r => r.current && r.digest && r.inputs_hash);
  const reports = await digestReports(sql, current.map(r => Number(r.id)), now, current.flatMap(r => r.article_ids ?? []));
  const byStory = Map.groupBy(reports, (report) => Number(report.story_id));
  return new Map(rows.map((r) => {
    // New reports may extend an event without changing the evidence behind its saved digest.
    const saved = new Set(r.article_ids ?? []);
    const current = r.current && saved.size > 0 && !!r.inputs_hash
      && digestInputsHash((byStory.get(Number(r.id)) ?? []).filter((p) => saved.has(p.id))) === r.inputs_hash;
    return [Number(r.id), {
      digest: current ? r.digest : null,
      digestUpdatedAt: current ? r.digest_updated_at : null,
      digestVersion: current ? r.version : null,
      digestReports: current ? saved.size : 0,
      summary: r.summary,
      latest: r.latest_id ? { id: r.latest_id, title: r.latest_title, summary: r.latest_summary, at: r.latest_at } : null,
    }];
  }));
}

/**
 * Only what a sitemap's story lastmod needs: the digest_updated_at of digests that still stand under
 * storyTexts' exact rule. Skips the summary-verbatim EXISTS, the latest-report LATERAL and digest texts,
 * and checks the caller's filtered ids in bounded batches.
 */
export async function standingDigestDates(storyIds: number[], now = new Date()): Promise<Map<number, Date | null>> {
  const out = new Map<number, Date | null>();
  for (let start = 0; start < storyIds.length; start += 500) {
    const chunk = storyIds.slice(start, start + 500);
    if (chunk.length === 0) continue;
    const rows = await sql<{ id: number; digest_updated_at: Date | null; article_ids: string[] | null; inputs_hash: string | null; current: boolean }[]>`
      SELECT st.id, st.digest_updated_at, saved.article_ids, saved.inputs_hash,
        coalesce(st.digest = saved.digest, false) AND NOT EXISTS (
          SELECT 1 FROM unnest(saved.article_ids) AS input(article_id)
          WHERE NOT EXISTS (SELECT 1 FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
            WHERE f.story_id = st.id AND p.article_id = input.article_id AND ${evidenceCondition()} AND ${listedCondition(now)})
        ) AS current
      FROM stories st LEFT JOIN LATERAL (
        SELECT article_ids, inputs_hash, digest FROM story_digests WHERE story_id = st.id ORDER BY version DESC LIMIT 1
      ) saved ON true
      WHERE st.id = ANY(${chunk}::bigint[]) AND st.digest_updated_at IS NOT NULL`;
    const current = rows.filter(r => r.current && r.inputs_hash && (r.article_ids?.length ?? 0) > 0);
    const reports = await digestReports(sql, current.map(r => Number(r.id)), now, current.flatMap(r => r.article_ids ?? []));
    const byStory = Map.groupBy(reports, (report) => Number(report.story_id));
    for (const r of rows) {
      const saved = new Set(r.article_ids ?? []);
      const standing = r.current && saved.size > 0 && !!r.inputs_hash
        && digestInputsHash((byStory.get(Number(r.id)) ?? []).filter((p) => saved.has(p.id))) === r.inputs_hash;
      out.set(Number(r.id), standing ? r.digest_updated_at : null);
    }
  }
  return out;
}
