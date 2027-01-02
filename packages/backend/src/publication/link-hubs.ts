// Indexable story/topic link hubs for internal discovery (web link sections, llms.txt and llms-full.txt).
// Every returned story satisfies the exact indexability predicate used by the sitemap and the story page's
// own `noindex` rule (listed evidence and >= STORY_INDEX_MIN_REPORTS reports), so hubs never link to pages
// that ask crawlers not to index them. Results are kept briefly in memory so crawler bursts stay cheap.
import { STORY_INDEX_MIN_REPORTS, type TopicHubStory } from "@aihot/contracts/site";
import { storySummaryEvidence } from "./story-text.ts";
import { sql } from "../db.ts";
import { browsedCondition, browseScoreCondition, evidenceCondition, listedCondition, storyReportCondition, storyReportThresholdCondition } from "./scope.ts";
import { findTopic, inTopic, indexableTopicLinks } from "./topics.ts";

export interface HubStory {
  publicId: string;
  title: string;
  latestAt: string | null;
}

export interface HubTopic {
  slug: string;
  name: string;
}

interface Snapshot<T> { value: T; expiresAt: number }
const inFlight = new Map<string, Promise<Snapshot<unknown>>>();
const cache = new Map<string, Snapshot<unknown>>();

function memo<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<Snapshot<T>> {
  const hit = cache.get(key) as Snapshot<T> | undefined;
  const valid = hit && hit.expiresAt > Date.now() ? hit : undefined;
  if (valid && valid.expiresAt - Date.now() > 30_000) return Promise.resolve(valid);
  const running = inFlight.get(key);
  if (running) return valid ? Promise.resolve(valid) : running as Promise<Snapshot<T>>;
  // A late API read, a conditional response and the SSR page all inherit this same deadline.
  const expiresAt = Date.now() + ttlMs;
  const task = load().then((value) => {
    if (cache.size >= 4_000) {
      const first = cache.keys().next().value;
      if (first !== undefined) cache.delete(first);
    }
    const snapshot = { value, expiresAt };
    cache.set(key, snapshot);
    return snapshot;
  }).finally(() => { inFlight.delete(key); });
  inFlight.set(key, task);
  // Refresh popular links during their final 30 seconds. Never extend the old deadline.
  if (valid) {
    void task.catch(() => {});
    return Promise.resolve(valid);
  }
  return task;
}

/**
 * Indexable stories among the bounded candidates in `cand(id, overlap)`: the same evidence and report-count
 * conditions as the sitemap's story section, so every listed page answers `robots: max-image-preview:large`.
 */
function eligibleStories(at: Date, evidenceFilter = sql``, publicDate = false) {
  return sql`
    SELECT st.id, st.public_id::text AS public_id, st.title, c.overlap,
      ${publicDate ? sql`max(coalesce(p.published_at, p.discovered_at)) FILTER (WHERE ${evidenceCondition()} AND ${listedCondition(at)})` : sql`st.latest_at`} AS latest_at
    FROM cand c
    JOIN stories st ON st.id = c.id
    JOIN facts f ON f.story_id = st.id
    JOIN fact_articles fa ON fa.fact_id = f.id
    JOIN publications p ON p.article_id = fa.article_id
    JOIN sources s ON s.id = p.source_id
    WHERE st.merged_into IS NULL
    GROUP BY st.id, c.overlap
    HAVING count(DISTINCT p.article_id) FILTER (WHERE ${storyReportCondition(at)}) >= ${STORY_INDEX_MIN_REPORTS}
       AND count(p.article_id) FILTER (WHERE ${evidenceCondition()} AND ${listedCondition(at)} ${evidenceFilter}) > 0
  `;
}

const rowToHub = (r: { public_id: string; title: string; latest_at: Date | null }): HubStory => ({
  publicId: r.public_id,
  title: r.title,
  latestAt: r.latest_at ? new Date(r.latest_at).toISOString() : null,
});

/** Other indexable stories that share this story's tags, newest active first. Cached ten minutes per story. */
export function storyNeighbors(storyId: number, limit = 10, now = new Date()): Promise<Snapshot<HubStory[]>> {
  const n = Math.max(1, Math.min(30, Math.trunc(limit)));
  return memo(`story-neighbors:${storyId}:${n}`, 10 * 60_000, async () => {
    // Rank the same 250 candidates first. The bounded subquery and correlated
    // evidence probe let PostgreSQL stop as soon as n qualifying stories are found.
    const rows = await sql<{ public_id: string; title: string; latest_at: Date | null }[]>`
      WITH my_tags AS (
        SELECT u.tag FROM (
          SELECT unnest(p.tags) AS tag
          FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id
          JOIN publications p ON p.article_id = fa.article_id
          WHERE f.story_id = ${storyId} AND ${evidenceCondition()} AND ${listedCondition(now)}
        ) u GROUP BY u.tag ORDER BY count(*) DESC, u.tag LIMIT 12
      ),
      cand AS (
        SELECT p.story_id AS id, count(*)::int AS overlap
        FROM my_tags mt
        JOIN publications p ON p.tags && ARRAY[mt.tag]::text[]
        WHERE p.story_id IS NOT NULL AND p.story_id <> ${storyId} AND ${listedCondition(now)}
        GROUP BY p.story_id
        ORDER BY overlap DESC, p.story_id DESC
        LIMIT 250
      )
      SELECT st.public_id::text AS public_id, st.title, st.latest_at
      FROM (
        SELECT s.id, s.public_id, s.title, s.latest_at, c.overlap
        FROM cand c JOIN stories s ON s.id = c.id WHERE s.merged_into IS NULL
        ORDER BY c.overlap DESC, s.latest_at DESC NULLS LAST, s.id DESC
        LIMIT 250
      ) st
      WHERE ${storyReportThresholdCondition(now, STORY_INDEX_MIN_REPORTS)}
        AND EXISTS (
          SELECT 1 FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id
          JOIN publications p ON p.article_id = fa.article_id
          WHERE f.story_id = st.id AND ${evidenceCondition()} AND ${listedCondition(now)}
          OFFSET 0
        )
      ORDER BY st.overlap DESC, st.latest_at DESC NULLS LAST, st.id DESC LIMIT ${n}`;
    return rows.map(rowToHub);
  });
}

function recentStories(limit: number, now: Date) {
  return sql`WITH cand AS (
    SELECT st.id, 1::int AS overlap FROM stories st
    WHERE st.merged_into IS NULL
    ORDER BY st.latest_at DESC NULLS LAST, st.id DESC LIMIT 250
  )
  SELECT id, public_id, title, latest_at FROM (${eligibleStories(now, sql``, true)}) e
  ORDER BY latest_at DESC NULLS LAST, id DESC LIMIT ${limit}`;
}

/** Recheck eligibility, public dates and summaries in one snapshot, without nesting two caches. */
export async function recentStorySummaries(now: Date) {
  const rows = await sql<{ public_id: string; title: string; latest_at: Date; summary: string | null; article_id: string | null }[]>`
    SELECT e.public_id, e.title, e.latest_at, proof.summary, proof.article_id
    FROM (${recentStories(24, now)}) e JOIN stories st ON st.id = e.id
    LEFT JOIN LATERAL (${storySummaryEvidence(now)} ORDER BY p.article_id LIMIT 1) proof ON true
    ORDER BY e.latest_at DESC NULLS LAST, e.id DESC`;
  return rows.map((r) => ({ ...rowToHub(r), summary: r.summary, summaryItemId: r.article_id }));
}

/** Recent indexable stories (the same set the sitemap lists), newest activity first. */
export function recentIndexableStories(limit = 16, now = new Date()): Promise<Snapshot<HubStory[]>> {
  const n = Math.max(1, Math.min(50, Math.trunc(limit)));
  return memo(`recent-stories:${n}`, 5 * 60_000, async () => {
    const rows = await sql<{ public_id: string; title: string; latest_at: Date | null }[]>`
      ${recentStories(n, now)}`;
    return rows.map(rowToHub);
  });
}

/** Indexable stories matching a topic's tag directory, so every topic hub links straight to story pages. */
export function topicStories(slug: string, limit = 16, now = new Date()): Promise<Snapshot<TopicHubStory[]>> {
  const topic = findTopic(slug);
  if (!topic || topic.tags.length === 0) return Promise.resolve({ value: [], expiresAt: Date.now() + 120_000 });
  const n = Math.max(1, Math.min(40, Math.trunc(limit)));
  return memo(`topic-stories:${topic.slug}:${n}`, 5 * 60_000, async () => {
    const brand = topic.modelOf ? findTopic(topic.modelOf) : null;
    // A brand tag anywhere in a story cannot establish a model match. Require the same public
    // piece of evidence to meet the topic page's membership rule, including the displayed title.
    const evidence = brand ? sql`AND ${browseScoreCondition()} AND ${storyReportCondition(now)} AND CASE
      WHEN st.title ~* ${topic.pattern} THEN ${inTopic(topic)} ELSE ${inTopic(brand)} END` : sql`AND ${browseScoreCondition()} AND ${inTopic(topic)}`;
    const candidates = brand ? sql`bool_or(p.title ~* ${topic.pattern}) DESC, overlap DESC, p.story_id DESC` : sql`overlap DESC`;
    const rank = sql`overlap DESC, latest_at DESC NULLS LAST, id DESC`;
    // Keep the same total link budget. Interleave the two rankings so neither displaces the
    // other, and let either one use spare slots when there are few matches.
    const order = brand ? sql`row_number() OVER (PARTITION BY model_match ORDER BY ${rank}), model_match DESC` : rank;
    const rows = await sql<{ public_id: string; title: string; latest_at: Date | null; model_match: boolean }[]>`
      WITH cand AS (
        SELECT p.story_id AS id, count(*)::int AS overlap
        FROM publications p
        WHERE p.story_id IS NOT NULL AND ${browsedCondition(now)} AND ${inTopic(brand ?? topic)}
        GROUP BY p.story_id
        ORDER BY ${candidates}
        LIMIT 250
      ), eligible AS (
        SELECT *, ${brand ? sql`title ~* ${topic.pattern}` : sql`false`} AS model_match FROM (${eligibleStories(now, evidence, !!brand)}) e
      )
      SELECT public_id, title, latest_at, model_match FROM eligible
      ORDER BY ${order} LIMIT ${n}`;
    return rows.map((r) => brand ? { ...rowToHub(r), modelMatch: r.model_match } : rowToHub(r));
  });
}

/** Currently indexable topics from the site's directory (most active directory order first). */
export async function topIndexableTopics(limit = 18, now?: Date): Promise<Snapshot<HubTopic[]>> {
  const n = Math.max(1, Math.min(40, Math.trunc(limit)));
  if (now) return { value: (await indexableTopicLinks(now)).slice(0, n), expiresAt: Date.now() };
  // The shared directory can already be one minute old. Keep the original five-minute bound.
  const all = await memo("top-topics", 4 * 60_000, () => indexableTopicLinks());
  return { value: all.value.slice(0, n), expiresAt: all.expiresAt };
}

/** Newest published issue key of a report kind, or null before the first issue. */
export async function readLatestReportKey(kind: "daily" | "weekly" | "monthly"): Promise<string | null> {
  const [row] = await sql<{ key: string }[]>`SELECT key FROM reports WHERE kind = ${kind} ORDER BY key DESC LIMIT 1`;
  return row?.key ?? null;
}
