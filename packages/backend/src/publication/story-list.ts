// Event pages as lists: the story archive, every event by the day it was first reported, and a topic's
// events. Both list the events the sitemap does, a story with STORY_INDEX_MIN_REPORTS public reports as its
// page counts them. Until 2026-12-27 an event page was reached from the home page only through /all's fifty
// pages, the selected set and the few links between events: under a third of them were (站长 2026-12-27).
import { beijingDate, isValidDate } from "@aihot/contracts/time";
import {
  STORY_INDEX_MIN_REPORTS,
  type StoryArchiveDay, type StoryArchiveIndex, type StoryListEntry, type TopicEventsPage,
} from "@aihot/contracts/site";
import { TOPIC_EVENTS } from "@aihot/site";
import { sql } from "../db.ts";
import { cached, cachedByKey } from "../lib/cache.ts";
import { storyReportCondition, storyReportThresholdCondition } from "./scope.ts";
import { findTopic, inTopic } from "./topics.ts";

export const ARCHIVE_PAGE_SIZE = 200;
export const TOPIC_EVENTS_PAGE_SIZE = 100;
/** How much of an event's digest a list shows; a longer one ends in an ellipsis. */
const DIGEST_CHARS = 120;

interface Row { public_id: string; title: string; first_report_at: Date | null; reports: number; digest: string | null }

const entry = (r: Row): StoryListEntry | null =>
  r.first_report_at ? { publicId: r.public_id, title: r.title, firstReportAt: r.first_report_at.toISOString(), reportCount: r.reports, digest: r.digest } : null;

const dayOf = (e: StoryListEntry) => beijingDate(e.firstReportAt);

/** The whole inventory, newest first: one read a minute serves every archive page. */
async function readEvents(at: Date): Promise<StoryListEntry[]> {
  const rows = await sql<Row[]>`
    SELECT st.public_id::text AS public_id, st.title, st.first_report_at,
      count(DISTINCT p.article_id) FILTER (WHERE ${storyReportCondition(at)})::int AS reports,
      CASE WHEN st.digest IS NULL OR st.digest = '' THEN NULL WHEN length(st.digest) > ${DIGEST_CHARS} THEN left(st.digest, ${DIGEST_CHARS - 1}) || '…' ELSE st.digest END AS digest
    FROM stories st JOIN facts f ON f.story_id = st.id JOIN fact_articles fa ON fa.fact_id = f.id
    JOIN publications p ON p.article_id = fa.article_id JOIN sources s ON s.id = p.source_id
    WHERE st.merged_into IS NULL
    GROUP BY st.id
    HAVING count(DISTINCT p.article_id) FILTER (WHERE ${storyReportCondition(at)}) >= ${STORY_INDEX_MIN_REPORTS}
    ORDER BY st.first_report_at DESC NULLS LAST, st.id DESC`;
  return rows.map(entry).filter((e): e is StoryListEntry => e !== null);
}

const eventsCache = cached(() => readEvents(new Date()), { freshMs: 60_000, maxStaleMs: 60_000 });
const events = (now?: Date) => (now ? readEvents(now) : eventsCache.get());

export async function loadStoryArchive(now?: Date): Promise<StoryArchiveIndex> {
  const days = new Map<string, number>();
  let total = 0;
  for (const e of await events(now)) {
    const date = dayOf(e);
    days.set(date, (days.get(date) ?? 0) + 1);
    total += 1;
  }
  // The events come newest first and Map keeps insertion order.
  return { total, days: [...days].map(([date, count]) => ({ date, count, pages: Math.max(1, Math.ceil(count / ARCHIVE_PAGE_SIZE)) })) };
}

export async function loadStoryArchiveDay(date: string, page: number, now?: Date): Promise<StoryArchiveDay | null> {
  if (!isValidDate(date) || !Number.isInteger(page) || page < 1) return null;
  const items = (await events(now)).filter((e) => dayOf(e) === date);
  const pages = Math.max(1, Math.ceil(items.length / ARCHIVE_PAGE_SIZE));
  if (items.length === 0 || page > pages) return null;
  return { date, page, pages, pageSize: ARCHIVE_PAGE_SIZE, total: items.length, items: items.slice((page - 1) * ARCHIVE_PAGE_SIZE, page * ARCHIVE_PAGE_SIZE) };
}

/** Whether the topic's page links to its events: the pilot topics of the site (company and model topics). */
export function topicHasEvents(slug: string): boolean {
  return TOPIC_EVENTS.companies.includes(slug) || TOPIC_EVENTS.models.includes(slug);
}

/** The events of a topic: those with a report in it, as the topic page takes reports. */
async function readTopicEvents(slug: string, at: Date): Promise<StoryListEntry[]> {
  const topic = findTopic(slug);
  if (!topic || !topicHasEvents(slug)) return [];
  const rows = await sql<Row[]>`
    WITH st AS (
      SELECT s0.id, s0.public_id::text AS public_id, s0.title, s0.first_report_at,
        CASE WHEN s0.digest IS NULL OR s0.digest = '' THEN NULL WHEN length(s0.digest) > ${DIGEST_CHARS} THEN left(s0.digest, ${DIGEST_CHARS - 1}) || '…' ELSE s0.digest END AS digest
      FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id
      JOIN publications p ON p.article_id = fa.article_id JOIN sources s ON s.id = p.source_id
      JOIN stories s0 ON s0.id = f.story_id AND s0.merged_into IS NULL
      WHERE ${storyReportCondition(at)} AND ${inTopic(topic)}
      GROUP BY s0.id)
    SELECT st.public_id, st.title, st.first_report_at, st.digest,
      (SELECT count(DISTINCT p.article_id)::int FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id
        JOIN publications p ON p.article_id = fa.article_id JOIN sources s ON s.id = p.source_id
        WHERE f.story_id = st.id AND ${storyReportCondition(at)}) AS reports
    FROM st
    WHERE ${storyReportThresholdCondition(at, STORY_INDEX_MIN_REPORTS)}
    ORDER BY st.first_report_at DESC NULLS LAST, st.id DESC`;
  return rows.map(entry).filter((e): e is StoryListEntry => e !== null);
}

const topicEventsCache = cachedByKey((slug: string) => `topic-events:${slug}`, (slug: string) => readTopicEvents(slug, new Date()), { freshMs: 5 * 60_000, maxStaleMs: 60_000, maxKeys: 64 });
const topicEvents = (slug: string, now?: Date) => (now ? readTopicEvents(slug, now) : topicEventsCache(slug));

/** How many event pages a topic's page offers, for its link to them; null where it has none. */
export async function topicEventsCount(slug: string, now?: Date): Promise<number | null> {
  if (!topicHasEvents(slug)) return null;
  return (await topicEvents(slug, now)).length;
}

export async function loadTopicEvents(slug: string, page: number, now?: Date): Promise<TopicEventsPage | null> {
  const topic = findTopic(slug);
  if (!topic || !Number.isInteger(page) || page < 1) return null;
  const items = await topicEvents(slug, now);
  if (items.length === 0) return null;
  const pages = Math.ceil(items.length / TOPIC_EVENTS_PAGE_SIZE);
  if (page > pages) return null;
  return {
    topic: { slug: topic.slug, name: topic.name }, page, pages, pageSize: TOPIC_EVENTS_PAGE_SIZE, total: items.length,
    items: items.slice((page - 1) * TOPIC_EVENTS_PAGE_SIZE, page * TOPIC_EVENTS_PAGE_SIZE),
  };
}
