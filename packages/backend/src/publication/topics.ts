// Topics: stable slugs for companies, models, directions and content forms, defined by the industry
// pack (industry/topics.json) and read from there when the process starts. Which reports a topic takes
// is one SQL predicate, `membership`: a direction or a form takes its tags; a company takes the reports
// it is a subject of, but not those that only mention it — among several subject companies, its name must
// appear in the Chinese or the original title. Lists and counts read the selected set one report per
// fact, as v1 and RSS do.
import type { CategoryKey } from "@aihot/contracts/taxonomy";
import type {
  Brand, FeedItemSummary, TopicGroup, TopicGroupKey, TopicLink, TopicPage, TopicSummary, TopicsResponse,
} from "@aihot/contracts/site";
import { readFileSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "../config.ts";
import { sql } from "../db.ts";
import { ENTITIES, entityNames } from "../editorial/vocabulary.ts";
import { cached, type Cached } from "../lib/cache.ts";
import { sha256, stableJson } from "../lib/ids.ts";
import { serverModules } from "../modules.ts";
import { FEED_ITEM_COLUMNS, ITEM_FROM, toFeedItemSummary, type ItemRow } from "./items.ts";
import { POLICY } from "@aihot/site";
import { evidenceCondition, listedCondition, ownFactEvidenceCondition, seatedCondition, selectedCondition, storyReportCondition } from "./scope.ts";

export interface Topic {
  slug: string;
  name: string;
  group: TopicGroupKey;
  definition: string;
  /** Companies: the subject id (industry/taxonomy.ts ENTITIES). */
  entityId: string | null;
  /** A model uses the parent company's subject tag but requires its own name in the headline. */
  modelOf?: string;
  /** Tags that put a report in the topic: a company's subject tag, a direction's or a form's tags. */
  tags: string[];
  /** Company or model names in the title (a PostgreSQL regular expression). */
  pattern: string | null;
  /** What a whole search query may call the company or model. */
  aliases: string[];
}

interface TopicFile {
  groups: TopicGroup[];
  topics: Array<{
    slug: string; name: string; group: TopicGroupKey; entityId?: string; aliases?: string[]; tags?: string[]; definition: string;
    modelOf?: string; modelNames?: string[];
  }>;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const nameParts = (name: string) => name.split("/").map((s) => s.trim()).filter(Boolean);

/** Any name of the company: the topic's name and its parts, the subject's names. Latin names match as whole words. */
function titlePattern(name: string, entityId: string): string {
  const e = ENTITIES[entityId];
  const names = new Set([name, ...nameParts(name), ...(e ? entityNames(e) : [])]);
  return `(?<![A-Za-z])(${[...names].map(escape).join("|")})(?![A-Za-z])`;
}

const file = JSON.parse(readFileSync(path.join(REPO_ROOT, "industry/topics.json"), "utf8")) as TopicFile;

export const TOPIC_GROUPS: TopicGroup[] = file.groups;

export const TOPICS: Topic[] = file.topics.map((t) => {
  if (t.group === "model") {
    const parent = file.topics.find((p) => p.group === "company" && p.slug === t.modelOf);
    if (!parent?.entityId || !t.modelNames?.length || t.modelNames.some((name) => !name.trim())) {
      throw new Error(`Invalid model topic: ${t.slug}`);
    }
    // Model Y / ModelY are equivalent. Distinguish i3 from iX3 and M7 from M70.
    const names = t.modelNames.map((name) => name.trim().split(/\s+/).map(escape).join("[[:space:]]*"));
    return {
      slug: t.slug, name: t.name, group: t.group, definition: t.definition, modelOf: parent.slug,
      tags: [`entity:${parent.entityId}`], pattern: `(?<![A-Za-z0-9])(${names.join("|")})(?![A-Za-z0-9])`,
      entityId: null, aliases: [t.name, t.slug, ...t.modelNames],
    };
  }
  return {
    slug: t.slug,
    name: t.name,
    group: t.group,
    definition: t.definition,
    entityId: t.entityId ?? null,
    tags: t.entityId ? [`entity:${t.entityId}`] : (t.tags ?? []),
    pattern: t.entityId ? titlePattern(t.name, t.entityId) : null,
    aliases: t.entityId ? [t.slug, t.name, ...nameParts(t.name), ...(t.aliases ?? [])] : [],
  };
});

const BY_SLUG = new Map(TOPICS.map((t, position) => [t.slug, { topic: t, position }]));

export function findTopic(slug: string): Topic | null {
  return BY_SLUG.get(slug)?.topic ?? null;
}

const position = (slug: string) => BY_SLUG.get(slug)?.position ?? Number.MAX_SAFE_INTEGER;

const BRAND_TOPICS = TOPICS.filter((t) => t.group === "company" && t.entityId);
const MEMBER_BRANDS = new Map(TOPICS.filter((t) => t.group === "company" && !t.entityId).map((group) => [
  group.slug,
  BRAND_TOPICS.filter((brand) => group.tags.includes(`entity:${brand.entityId}`)).map(({ slug, name }) => ({ slug, name })),
]));

function topicLink({ slug, name }: Topic): TopicLink {
  const memberBrands = MEMBER_BRANDS.get(slug);
  return { slug, name, ...(memberBrands?.length ? { memberBrands } : {}) };
}

export function topicLinks(slugs: string[]): TopicLink[] {
  return slugs.map((s) => findTopic(s)).filter((t): t is Topic => !!t).map(topicLink);
}

/** The tags readers see that are a topic's own: a direction's or a form's, and the tag cards show for a company (never its subject tag). */
const TAG_TOPIC = new Map(TOPICS.flatMap((t) => {
  if (t.modelOf) return [];
  const shown = t.entityId ? [ENTITIES[t.entityId]?.displayTag ?? null] : t.tags;
  return shown.flatMap((tag) => (tag ? [[tag, t.slug] as const] : []));
}));

/** Of `tags`, each that is a topic's own, with that topic's slug: the topic's page covers what the tag names. */
export function tagTopics(tags: string[]): Record<string, string> {
  return Object.fromEntries(tags.flatMap((tag) => {
    const slug = TAG_TOPIC.get(tag);
    return slug ? [[tag, slug]] : [];
  }));
}

/** Stable browse links in the same order as the topic directory, without its counts or modules. */
export function topicBrowseLinks() {
  return TOPICS.map(({ slug, name, group }) => ({ slug, name, group }));
}

/** One membership rule for topic discovery and a single topic's page and count. */
function topicMatch(tags: ReturnType<typeof sql>, pattern: ReturnType<typeof sql>, model: ReturnType<typeof sql>) {
  // A social post's original title can contain the entire post, including unrelated models.
  return sql`p.tags && ${tags} AND (${pattern} IS NULL OR p.title ~* ${pattern} OR (NOT ${model} AND (
    (${POLICY.xPostIsFullText ? sql`p.channel <> 'x' AND` : sql``} coalesce(p.original_title, '') ~* ${pattern})
    OR (SELECT count(*) FROM unnest(p.tags) AS e(tag) WHERE e.tag LIKE 'entity:%') = 1)))`;
}

/**
 * The topics report `p` belongs to, in topic order: its tags meet the topic's and, for a company, the
 * title names it or it is the report's only subject company.
 */
function topicRows(topics: Topic[]) {
  const rows = topics.map((t) => ({ slug: t.slug, tags: t.tags, pattern: t.pattern, model: !!t.modelOf, position: position(t.slug) }));
  return sql`jsonb_to_recordset(${sql.json(rows)}::jsonb) AS t(slug text, tags text[], pattern text, model boolean, position int)`;
}

export function topicMembership(topics: Topic[] = TOPICS) {
  return sql`ARRAY(
    SELECT t.slug FROM ${topicRows(topics)}
    WHERE ${topicMatch(sql`t.tags`, sql`t.pattern`, sql`t.model`)}
    ORDER BY t.position)`;
}

/** Report `p` is in topic `t`; the tag overlap comes first, for the tags index. */
export function inTopic(t: Topic) {
  const pattern: ReturnType<typeof sql> = t.pattern === null ? sql`NULL::text` : sql`${t.pattern}::text`;
  return topicMatch(sql`${t.tags}::text[]`, pattern, t.modelOf ? sql`true` : sql`false`);
}

// ---------------------------------------------------------------------------------------------------
// The selected set by topic, read in one pass and kept a minute (counts may lag by that much; the
// rows of a page are checked again when read).

/** A selected report in the topic index: the facts about it that the topic pages and their modules' parts read. */
export interface TopicMember {
  id: string;
  /** Public projection changes, including corrections that leave the timeline unchanged. */
  revision: number;
  at: Date;
  /** When the selected report became visible. */
  released: Date;
  title: string;
  /** The topics it belongs to, in topic order. */
  topics: string[];
  originalTitle: string | null;
  category: CategoryKey | null;
  tags: string[];
  score: number | null;
  publishedAt: Date | null;
  /** Its source is a first-party one. */
  firstParty: boolean;
  /** The fact it reports, and that fact's subject, action and date when known. */
  factId: number | null;
  factSubject: string | null;
  factAction: string | null;
  factOccurredAt: Date | null;
  /** Earliest currently public selected evidence of the same fact, including replaced representatives. */
  factPublishedAt: Date | null;
  /** Whether its analysis found one event or several ("composite"). */
  scope: string | null;
  /** Its public story's id, when it belongs to one. */
  story: string | null;
}

interface SeatRow {
  id: string;
  revision: number;
  at: Date;
  released: Date;
  title: string;
  original_title: string | null;
  published_at: Date | null;
  fact_published_at: Date | null;
  tags: string[];
  score: number | null;
  first_party: boolean;
  category: CategoryKey | null;
  fact_id: number | null;
  fact_subject: string | null;
  fact_action: string | null;
  fact_occurred_at: Date | null;
  scope: string | null;
  story: string | null;
  topics: string[];
}

interface TopicIndex {
  at: Date;
  /** Each topic's reports, newest first. */
  bySlug: Map<string, TopicMember[]>;
  /** What each module's part of the topic pages computed with the index, by the module's name. */
  modules: Map<string, unknown>;
}

/** The full index or a bounded set of its candidates, with their current content and membership. */
async function readSeats(now: Date, ids?: string[], topics: Topic[] = TOPICS): Promise<TopicMember[]> {
  const rows = await sql<SeatRow[]>`
    WITH seats AS (
      SELECT p.article_id AS id, p.revision, p.timeline_at AS at, p.visible_after AS released, p.title, p.score, (s.tier = 'T1') AS first_party,
        p.category, ${POLICY.xPostIsFullText ? sql`CASE WHEN p.channel <> 'x' THEN p.original_title END` : sql`p.original_title`} AS original_title, p.published_at, p.tags, p.fact_id,
        f.subject AS fact_subject, f.action AS fact_action, f.occurred_at AS fact_occurred_at, a.output->>'scope' AS scope,
        st.public_id::text AS story, ${topicMembership(topics)} AS topics
      FROM publications p JOIN sources s ON s.id = p.source_id
      LEFT JOIN facts f ON f.id = p.fact_id
      LEFT JOIN analyses a ON a.id = p.analysis_id
      LEFT JOIN stories st ON st.id = p.story_id AND st.merged_into IS NULL
      WHERE ${seatedCondition(now)}
        ${ids ? sql`AND p.article_id = ANY(${[...new Set(ids)]}::text[])` : sql``}
    ), dates AS (
      SELECT p.fact_id, min(coalesce(p.published_at, p.timeline_at)) AS fact_published_at
      FROM publications p WHERE p.fact_id IN (SELECT fact_id FROM seats WHERE fact_id IS NOT NULL)
        AND ${selectedCondition(now)} AND ${ownFactEvidenceCondition()}
      GROUP BY p.fact_id
    )
    SELECT seats.*, dates.fact_published_at FROM seats LEFT JOIN dates ON dates.fact_id = seats.fact_id
    ORDER BY seats.at DESC, seats.id DESC`;
  return rows.map((r) => ({
    id: r.id, revision: r.revision, at: r.at, released: r.released, title: r.title, topics: r.topics,
    score: r.score, firstParty: r.first_party, category: r.category, factId: r.fact_id, story: r.story,
    originalTitle: r.original_title, publishedAt: r.published_at, factPublishedAt: r.fact_published_at, tags: r.tags,
    factSubject: r.fact_subject, factAction: r.fact_action, factOccurredAt: r.fact_occurred_at, scope: r.scope,
  }));
}

async function readIndex(now: Date): Promise<TopicIndex> {
  const members = (await readSeats(now)).filter((seat) => seat.topics.length > 0);
  const bySlug = new Map(TOPICS.map((t) => [t.slug, [] as TopicMember[]]));
  for (const seat of members) for (const slug of seat.topics) bySlug.get(slug)?.push(seat);
  const parts = serverModules().flatMap((m) => (m.topics?.page?.index ? [{ name: m.name, index: m.topics.page.index }] : []));
  return { at: now, bySlug, modules: new Map(await Promise.all(parts.map(async (p) => [p.name, await p.index(members, now)] as const))) };
}

const indexCache = cached(() => readIndex(new Date()), { freshMs: 60_000, maxStaleMs: 60_000 });

/** A given `now` reads afresh (tests, a clock other than this minute's). */
const topicIndex = (now?: Date) => (now ? readIndex(now) : indexCache.get());

const DAY = 86400_000;
const RECENT_DAYS = 30;
export const TOPIC_PAGE_SIZE = 20;

/** A company's initial, drawn as its mark. */
const monogram = (t: Topic): Brand => ({ src: null, monogram: t.name.replace(/[^\p{L}\p{N}]/gu, "").slice(0, 1).toUpperCase(), raster: false });

/** Every company's mark, by its topic's slug. */
async function companyBrands(): Promise<Map<string, Brand>> {
  const companies = TOPICS.filter((t) => t.group === "company");
  const brands = new Map<string, Brand>(companies.map((t) => [t.slug, monogram(t)]));
  // The modules' marks over the monograms.
  for (const m of serverModules()) {
    if (!m.topics?.marks) continue;
    for (const [slug, mark] of Object.entries(await m.topics.marks())) if (brands.has(slug)) brands.set(slug, mark);
  }
  return brands;
}

const recentCount = (seats: TopicMember[], now: Date) => seats.filter((s) => s.at.getTime() > now.getTime() - RECENT_DAYS * DAY).length;

/** Thin topics keep their page but stay out of the sitemap and search engines. */
const isIndexable = (total: number, recent: number) => total >= 50 || (total >= 20 && recent > 0);

/** Reports to look at for a topic's newest one, in case the newest was withdrawn since the index was read. */
const LATEST_CANDIDATES = 3;

/**
 * Recheck only the reports a page may name: withdrawals and corrections, including the title and
 * membership, take effect even while counts are cached.
 */
async function currentSeats(ids: string[], now: Date, topics: Topic[] = TOPICS): Promise<Map<string, TopicMember>> {
  if (ids.length === 0) return new Map();
  return new Map((await readSeats(now, ids, topics)).map((s) => [s.id, s]));
}

function summarize(t: Topic, seats: TopicMember[], now: Date, brands: Map<string, Brand>, live: Map<string, TopicMember>): TopicSummary {
  const recent = recentCount(seats, now);
  const latest = seats.slice(0, LATEST_CANDIDATES).map((s) => live.get(s.id)).find((s) => s?.topics.includes(t.slug));
  return {
    ...topicLink(t),
    group: t.group,
    definition: t.definition,
    brand: brands.get(t.slug) ?? null,
    total: seats.length,
    recent,
    indexable: isIndexable(seats.length, recent),
    latest: latest ? { title: latest.title, at: latest.at.toISOString() } : null,
  };
}

export async function listTopicSummaries(): Promise<TopicsResponse> {
  const [index, brands] = await Promise.all([topicIndex(), companyBrands()]);
  const live = await currentSeats(TOPICS.flatMap((t) => index.bySlug.get(t.slug)!.slice(0, LATEST_CANDIDATES).map((s) => s.id)), new Date());
  return { groups: TOPIC_GROUPS, topics: TOPICS.map((t) => summarize(t, index.bySlug.get(t.slug)!, index.at, brands, live)) };
}

export interface TopicCount {
  slug: string;
  pages: number;
  indexable: boolean;
  /** Content identity includes removed reports and module contributions, not just the latest arrival. */
  revision?: string;
  /** The topic's newest report, the date the page gives search engines for itself. */
  latest?: Date;
}

/** For discovery: every topic's pages and their current content identity. */
export async function topicPageCounts(now?: Date, revisions = false): Promise<TopicCount[]> {
  // A fresh directory for discovery needs only counts. Match by tag first, just as topicsOfStory
  // does, and count each article once even when more than one of its tags matches the topic.
  if (now && !revisions) {
    const since = new Date(now.getTime() - RECENT_DAYS * DAY);
    const rows = await sql<{ slug: string; total: number; recent: number; latest: Date | null }[]>`
      WITH directory AS (SELECT t.*, unnest(t.tags) AS tag FROM ${topicRows(TOPICS)})
      SELECT t.slug, count(DISTINCT p.article_id)::int AS total,
        count(DISTINCT p.article_id) FILTER (WHERE date_trunc('milliseconds', p.timeline_at) > ${since})::int AS recent,
        max(p.timeline_at) AS latest
      FROM publications p JOIN sources s ON s.id = p.source_id
      CROSS JOIN LATERAL unnest(p.tags) AS e(tag) JOIN directory t ON t.tag = e.tag
      WHERE ${seatedCondition(now)} AND ${topicMatch(sql`t.tags`, sql`t.pattern`, sql`t.model`)}
      GROUP BY t.slug`;
    const counts = new Map(rows.map((r) => [r.slug, r]));
    return TOPICS.map(({ slug }) => {
      const { total = 0, recent = 0, latest = null } = counts.get(slug) ?? {};
      return { slug, pages: Math.max(1, Math.ceil(total / TOPIC_PAGE_SIZE)), indexable: isIndexable(total, recent), ...(latest ? { latest } : {}) };
    });
  }
  const index = await topicIndex(now);
  const brands = revisions ? await companyBrands() : null;
  return TOPICS.map((t) => {
    const seats = index.bySlug.get(t.slug)!;
    let revision: string | undefined;
    if (revisions) {
      const current = new Map(seats.map((s) => [s.id, s]));
      const parts = serverModules().flatMap((m) => {
        const part = m.topics?.page?.read({ topic: t, page: 1, members: seats, index: index.modules.get(m.name), now: index.at });
        return part ? [[m.name, part.part(current)]] : [];
      });
      revision = sha256(stableJson([t, seats, parts, brands?.get(t.slug) ?? null]));
    }
    return {
      slug: t.slug,
      pages: Math.max(1, Math.ceil(seats.length / TOPIC_PAGE_SIZE)),
      indexable: isIndexable(seats.length, recentCount(seats, index.at)),
      ...(seats[0] ? { latest: seats[0].at } : {}),
      ...(revision ? { revision } : {}),
    };
  });
}

const poolCounts = new Map<string, Cached<number>>();

/** Every listed report of the topic, selected or not (收录). */
function poolTotal(t: Topic, now?: Date): Promise<number> {
  const read = async (at: Date) => (await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM publications p WHERE ${listedCondition(at)} AND ${inTopic(t)}`)[0]?.n ?? 0;
  if (now) return read(now);
  let count = poolCounts.get(t.slug);
  if (!count) poolCounts.set(t.slug, (count = cached(() => read(new Date()), { freshMs: 60_000, maxStaleMs: 60_000 })));
  return count.get();
}

export async function loadTopicPage(slug: string, page: number, now?: Date): Promise<TopicPage | null> {
  const topic = findTopic(slug);
  if (!topic || !Number.isInteger(page) || page < 1) return null;
  const index = await topicIndex(now);
  const seats = index.bySlug.get(slug)!;
  const pageCount = Math.max(1, Math.ceil(seats.length / TOPIC_PAGE_SIZE));
  if (page > pageCount) return null;
  const ids = seats.slice((page - 1) * TOPIC_PAGE_SIZE, page * TOPIC_PAGE_SIZE).map((s) => s.id);
  const at = now ?? new Date();
  // Reports read again before the page names them: the newest few, for the topic's latest one, and the
  // ones the modules' parts may name.
  const recheck = seats.slice(0, LATEST_CANDIDATES).map((s) => s.id);
  const parts = serverModules().flatMap((m) => {
    const part = m.topics?.page?.read({ topic, page, members: seats, index: index.modules.get(m.name), now: at });
    return part ? [{ name: m.name, ...part }] : [];
  });
  for (const part of parts) recheck.push(...part.recheck);
  const [rows, pool, brands, live] = await Promise.all([
    ids.length
      ? sql<ItemRow[]>`SELECT ${FEED_ITEM_COLUMNS} ${ITEM_FROM} WHERE p.article_id = ANY(${ids}::text[]) AND ${seatedCondition(at)} AND ${inTopic(topic)}
          ORDER BY p.timeline_at DESC, p.article_id DESC`
      : [],
    poolTotal(topic, now),
    companyBrands(),
    currentSeats(recheck, at, [topic]),
  ]);
  const groupName = TOPIC_GROUPS.find((g) => g.key === topic.group)?.name ?? "";
  const models = TOPICS.filter((t) => t.modelOf === topic.slug && index.bySlug.get(t.slug)?.length);
  return {
    topic: { ...summarize(topic, seats, index.at, brands, live), groupName, poolTotal: pool },
    ...(topic.modelOf ? { brandTopic: topicLinks([topic.modelOf])[0] } : {}),
    ...(models.length ? { models: topicLinks(models.map((t) => t.slug)) } : {}),
    modules: Object.fromEntries(parts.map((part) => [part.name, part.part(live)])),
    items: rows.map(toFeedItemSummary),
    page,
    pageCount,
    pageSize: TOPIC_PAGE_SIZE,
  };
}

/**
 * Read the first pages of several topics without loadTopicPage's counts, brands or module parts.
 * Membership can lag by the index's 60-second TTL. The shared item projection and seatedCondition
 * still read live content and filter withdrawals, just as on topic pages.
 */
export async function loadFollowingItems(
  slugs: string[], pages: number, now?: Date,
): Promise<{ idsBySlug: Map<string, string[]>; items: FeedItemSummary[]; hasMore: boolean }> {
  const idsBySlug = new Map<string, string[]>();
  if (slugs.length === 0) return { idsBySlug, items: [], hasMore: false };
  const index = await topicIndex(now);
  const at = now ?? new Date();
  const limit = pages * TOPIC_PAGE_SIZE;
  const all = new Set<string>();
  let hasMore = false;
  for (const slug of slugs) {
    const seats = index.bySlug.get(slug) ?? [];
    const ids = seats.slice(0, limit).map((s) => s.id);
    idsBySlug.set(slug, ids);
    for (const id of ids) all.add(id);
    if (seats.length > limit) hasMore = true;
  }
  const rows = all.size
    ? await sql<ItemRow[]>`SELECT ${FEED_ITEM_COLUMNS} ${ITEM_FROM}
        WHERE p.article_id = ANY(${[...all]}::text[]) AND ${seatedCondition(at)}
        ORDER BY p.timeline_at DESC, p.article_id DESC`
    : [];
  return { idsBySlug, items: rows.map(toFeedItemSummary), hasMore };
}

const STORY_TOPICS = 6;

/** The topics of a story's reports, most reports first. */
export async function topicsOfStory(storyId: number, now = new Date()): Promise<TopicLink[]> {
  // Expand the directory once and return just the six counts' winners. A report linked to
  // several facts still contributes at most once to a topic.
  const rows = await sql<{ slug: string }[]>`
    WITH reports AS MATERIALIZED (
      SELECT DISTINCT ON (p.article_id) p.article_id, p.tags, p.title, p.channel, p.original_title
      FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
      JOIN sources s ON s.id = p.source_id
      WHERE f.story_id = ${storyId} AND ${evidenceCondition()} AND ${storyReportCondition(now)}
      ORDER BY p.article_id
    ), directory AS (
      SELECT t.*, unnest(t.tags) AS tag FROM ${topicRows(TOPICS)}
    )
    SELECT t.slug FROM reports p CROSS JOIN LATERAL unnest(p.tags) AS e(tag)
    JOIN directory t ON t.tag = e.tag WHERE ${topicMatch(sql`t.tags`, sql`t.pattern`, sql`t.model`)}
    GROUP BY t.slug, t.position ORDER BY count(DISTINCT p.article_id) DESC, t.position LIMIT ${STORY_TOPICS}`;
  return topicLinks(rows.map(r => r.slug));
}
