// Topics: stable slugs for companies, models, directions and content forms, defined by the industry
// pack (industry/topics.json) and read from there when the process starts. Which reports a topic takes
// is one SQL predicate, `topicMatch`: a direction or a form takes its tags; a company takes the reports
// it is a subject of, but not those that only mention it — among several subject companies, its name must
// appear in the Chinese or the original title. Lists and counts use 全部动态. Only optional module highlights
// need the richer, selected reports and their facts.
import type { CategoryKey } from "@aihot/contracts/taxonomy";
import type {
  Brand, FeedItemSummary, TopicGroup, TopicGroupKey, TopicLink, TopicPage, TopicReports, TopicSummary, TopicsResponse,
} from "@aihot/contracts/site";
import { readFileSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "../config.ts";
import { sql } from "../db.ts";
import { ENTITIES, entityNames } from "../editorial/vocabulary.ts";
import { cached } from "../lib/cache.ts";
import { sha256, stableJson } from "../lib/ids.ts";
import { serverModules } from "../modules.ts";
import { browseItems, FEED_ITEM_COLUMNS, ITEM_FROM, type ItemRow } from "./items.ts";
import { POLICY } from "@aihot/site";
import { occurrenceChanges, type OccurrenceReport } from "@aihot/industry/topic-occurrences";
import { browsedCondition, browseScoreCondition, compositeCondition, evidenceCondition, listedCondition, ownFactEvidenceCondition, seatedCondition, selectedCondition, storyReportCondition } from "./scope.ts";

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
  // A sole subject already qualifies its company. Avoid compiling hundreds of alternating brand
  // patterns in the directory. Models always require the displayed title, never a whole social post.
  return sql`p.tags && ${tags} AND (${pattern} IS NULL
    OR (NOT ${model} AND (SELECT count(*) FROM unnest(p.tags) AS e(tag) WHERE e.tag LIKE 'entity:%') = 1)
    OR p.title ~* ${pattern}
    OR (NOT ${model} AND ${POLICY.xPostIsFullText ? sql`p.channel <> 'x' AND` : sql``} coalesce(p.original_title, '') ~* ${pattern}))`;
}

/**
 * The topics report `p` belongs to, in topic order: its tags meet the topic's and, for a company, the
 * title names it or it is the report's only subject company.
 */
function topicRows(topics: Topic[]) {
  const rows = topics.map((t) => ({ slug: t.slug, tags: t.tags, pattern: t.pattern, model: !!t.modelOf, position: position(t.slug) }));
  return sql`jsonb_to_recordset(${sql.json(rows)}::jsonb) AS t(slug text, tags text[], pattern text, model boolean, position int)`;
}

function directoryMatch() {
  return topicMatch(sql`t.tags`, sql`t.pattern`, sql`t.model`);
}

export function topicMembership(topics: Topic[] = TOPICS) {
  return sql`ARRAY(
    SELECT t.slug FROM ${topicRows(topics)}
    WHERE ${directoryMatch()}
    ORDER BY t.position)`;
}

/** Report `p` is in topic `t`; the tag overlap comes first, for the tags index. */
export function inTopic(t: Topic) {
  const pattern: ReturnType<typeof sql> = t.pattern === null ? sql`NULL::text` : sql`${t.pattern}::text`;
  return topicMatch(sql`${t.tags}::text[]`, pattern, t.modelOf ? sql`true` : sql`false`);
}

// ---------------------------------------------------------------------------------------------------
// Optional module highlights keep their selected-only contract. Without such a module we never
// need to join the facts, analyses or stories for a whole index.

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

interface HighlightIndex {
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

async function readHighlights(now: Date): Promise<HighlightIndex> {
  const members = (await readSeats(now)).filter((seat) => seat.topics.length > 0);
  const bySlug = new Map(TOPICS.map((t) => [t.slug, [] as TopicMember[]]));
  for (const seat of members) for (const slug of seat.topics) bySlug.get(slug)?.push(seat);
  const parts = serverModules().flatMap((m) => (m.topics?.page?.index ? [{ name: m.name, index: m.topics.page.index }] : []));
  return { bySlug, modules: new Map(await Promise.all(parts.map(async (p) => [p.name, await p.index(members, now)] as const))) };
}

const highlightCache = cached(() => readHighlights(new Date()), { freshMs: 60_000, maxStaleMs: 60_000 });

function highlights(now?: Date) {
  if (!serverModules().some((m) => m.topics?.page)) return null;
  return now ? readHighlights(now) : highlightCache.get();
}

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

/** Thin topics keep their page but stay out of the sitemap and search engines. */
const isIndexable = (total: number, recent: number) => total >= 50 || (total >= 20 && recent > 0);
const recentSince = (now: Date) => new Date(now.getTime() - RECENT_DAYS * DAY);
const pageCountOf = (total: number) => Math.max(1, Math.ceil(total / TOPIC_PAGE_SIZE));

interface TopicStats {
  slug: string;
  total: number;
  recent: number;
  cards?: number;
  /** When its newest report appeared, in every mode; dates the page in the sitemap. */
  latest?: Date | null;
  candidates?: string[];
  revision?: string;
}

// A story (even a sameEvent link) may span several developments. Keep the current fact
// as the default and never reinterpret an editorial placement, a mention or a roundup.
const factEvidence = sql`p.fact_id IS NOT NULL AND ${ownFactEvidenceCondition()}`;
const adjustable = sql`NOT EXISTS (SELECT 1 FROM grouping_overrides o WHERE o.article_id = p.article_id)
  AND CASE WHEN p.fact_id IS NULL THEN NOT ${compositeCondition()}
    AND NOT EXISTS (SELECT 1 FROM fact_articles fa WHERE fa.article_id = p.article_id)
    ELSE EXISTS (SELECT 1 FROM fact_articles fa JOIN facts f ON f.id = fa.fact_id
      WHERE fa.article_id = p.article_id AND fa.fact_id = p.fact_id AND ${evidenceCondition()} AND NOT fa.manual AND NOT f.manual)
  END`;

/** Multiple models are eligible only for an explicit directed comparison (e.g. trade-in origin). */
async function readChanges(now: Date) {
  const models = TOPICS.filter(t => t.modelOf);
  if (!models.length) return [];
  const rows = await sql<Omit<OccurrenceReport, "brand" | "modelName">[]>`
    WITH directory AS (SELECT t.*, unnest(t.tags) AS tag FROM ${topicRows(models)}),
    matches AS MATERIALIZED (
      SELECT p.article_id, min(t.slug) AS model, count(DISTINCT t.slug) > 1 AS multiple
      FROM publications p CROSS JOIN LATERAL unnest(p.tags) AS e(tag)
      JOIN directory t ON t.tag = e.tag
      WHERE p.tags && ${[...new Set(models.flatMap(t => t.tags))]}::text[]
        AND ${browsedCondition(now)} AND ${directoryMatch()}
      GROUP BY p.article_id HAVING count(DISTINCT t.slug) = 1 OR
        (count(DISTINCT t.slug) = 2 AND bool_or(p.title LIKE '%置换%'))
    )
    SELECT p.article_id AS id, p.revision, p.fact_id AS fact, p.title, p.timeline_at AS at, m.model, m.multiple,
      CASE WHEN p.title ~ '续航|动力信息|申报|工信部|购置税|交付|月供|门店|厂家|客服' THEN left(p.summary, 180) END AS summary
    FROM matches m JOIN publications p ON p.article_id = m.article_id
    WHERE ${adjustable} ORDER BY p.timeline_at, p.article_id`;
  return occurrenceChanges(rows.map(r => {
    const model = findTopic(r.model)!;
    return { ...r, brand: findTopic(model.modelOf!)!.name, modelName: model.name };
  }));
}

// Share the sparse list of exceptions, never a decision about what is still public.
const changesCache = cached(() => readChanges(new Date()), { freshMs: 45_000, maxStaleMs: 60_000 });
// A visitor opening the directory often follows a link to a model. Share the
// subsequent page's existing adjustment read without blocking the directory.
export async function warmTopicPages() {
  await changesCache.get();
}

const currentChanges = (now?: Date) => now ? readChanges(now) : changesCache.get();
function changes(rows: ReturnType<typeof occurrenceChanges>) {
  return sql`changes AS MATERIALIZED (
    SELECT d.id, d.target FROM jsonb_to_recordset(${sql.json(rows)}::jsonb)
      AS d(id text, revision bigint, fact bigint, target text)
    JOIN publications p ON p.article_id = d.id AND p.revision = d.revision AND p.fact_id IS NOT DISTINCT FROM d.fact
    WHERE ${adjustable}
  )`;
}
const changeJoin = sql`LEFT JOIN changes ch ON ch.id = p.article_id`;
const cardKey = sql`coalesce(ch.target, CASE WHEN ${factEvidence} THEN 'f:' || p.fact_id::text ELSE 'a:' || p.article_id END)`;

/**
 * Match by tag before checking titles. One article may hit several tags of the same topic.
 * Keep only counts and three headline candidates per topic in memory, regardless of archive size.
 * Discovery with its own clock skips the cache and only computes fingerprints for notifications.
 */
async function readDirectory(now: Date, mode: "headlines" | "counts" | "revisions") {
  // The directory and home links count reports, not pages. No card grouping,
  // model occurrence matching or evidence probes are needed for those reads.
  const headlines = mode === "headlines";
  const rows = await sql<TopicStats[]>`
    WITH ${headlines ? sql`` : sql`${changes(await currentChanges(now))},`}
    directory AS (SELECT t.*, unnest(t.tags) AS tag FROM ${topicRows(TOPICS)}),
    matches AS (
      SELECT DISTINCT t.slug, p.article_id, p.timeline_at ${headlines ? sql`` : sql`, ${cardKey} AS card_key`}
        ${mode === "revisions" ? sql`, p.revision, p.selected, p.seat` : sql``}
      FROM publications p ${headlines ? sql`` : changeJoin} CROSS JOIN LATERAL unnest(p.tags) AS e(tag)
      JOIN directory t ON t.tag = e.tag
      WHERE ${browsedCondition(now)} AND ${directoryMatch()}
    )
    SELECT slug, count(*)::int AS total, ${headlines ? sql`` : sql`count(DISTINCT card_key)::int AS cards,`}
      count(*) FILTER (WHERE timeline_at > ${recentSince(now)})::int AS recent, max(timeline_at) AS latest
      ${mode === "headlines" ? sql`, (array_agg(article_id ORDER BY timeline_at DESC, article_id DESC))[1:3] AS candidates` : sql``}
      ${mode === "revisions" ? sql`, md5(string_agg(concat_ws(':', article_id, revision, selected, seat, card_key), ','
        ORDER BY timeline_at DESC, article_id DESC)) AS revision` : sql``}
    FROM matches GROUP BY slug`;
  return new Map(rows.map((r) => [r.slug, r]));
}

const directoryCache = cached(() => readDirectory(new Date(), "headlines"), { freshMs: 45_000, maxStaleMs: 60_000 });

/** Same inventory as the sitemap, without its page counts. Historical reads never populate the live cache. */
export async function indexableTopicLinks(now?: Date) {
  const stats = await (now ? readDirectory(now, "headlines") : directoryCache.get());
  return TOPICS.flatMap(({ slug, name }) => {
    const row = stats.get(slug);
    return row && isIndexable(row.total, row.recent) ? [{ slug, name }] : [];
  });
}

type Headline = { title: string; at: Date };

/** Recheck visibility, title and membership before naming any report from the cached directory. */
async function currentHeadlines(stats: Map<string, TopicStats>) {
  const ids = [...new Set([...stats.values()].flatMap((t) => t.candidates ?? []))];
  const result = new Map<string, Headline>();
  if (!ids.length) return result;
  const rows = await sql<(Headline & { slug: string })[]>`
    WITH directory AS (SELECT t.*, unnest(t.tags) AS tag FROM ${topicRows(TOPICS)})
    SELECT DISTINCT ON (t.slug) t.slug, p.title, p.timeline_at AS at
    FROM publications p CROSS JOIN LATERAL unnest(p.tags) AS e(tag)
    JOIN directory t ON t.tag = e.tag
    WHERE p.article_id = ANY(${ids}::text[]) AND ${browsedCondition(new Date())} AND ${directoryMatch()}
    ORDER BY t.slug, p.timeline_at DESC, p.article_id DESC`;
  for (const r of rows) result.set(r.slug, r);
  return result;
}

function summarize(t: Topic, stats: Pick<TopicStats, "total" | "recent"> | undefined, brands: Map<string, Brand>, latest?: Headline): TopicSummary {
  const { total = 0, recent = 0 } = stats ?? {};
  return {
    ...topicLink(t),
    group: t.group,
    definition: t.definition,
    brand: brands.get(t.slug) ?? null,
    total,
    recent,
    indexable: isIndexable(total, recent),
    latest: latest ? { title: latest.title, at: latest.at.toISOString() } : null,
  };
}

export async function listTopicSummaries(): Promise<TopicsResponse> {
  const [stats, brands] = await Promise.all([directoryCache.get(), companyBrands()]);
  const live = await currentHeadlines(stats);
  return { groups: TOPIC_GROUPS, topics: TOPICS.map((t) => summarize(t, stats.get(t.slug), brands, live.get(t.slug))) };
}

export interface TopicCount {
  slug: string;
  pages: number;
  indexable: boolean;
  /** Content identity includes removed reports and module contributions, not just the latest arrival. */
  revision?: string;
  /** When its newest report appeared: the page's own date for the sitemap. */
  latest?: Date;
}

/** For discovery: every topic's pages and their current content identity. */
export async function topicPageCounts(now?: Date, revisions = false): Promise<TopicCount[]> {
  const at = now ?? new Date();
  const [stats, index, brands] = await Promise.all([
    readDirectory(at, revisions ? "revisions" : "counts"),
    revisions ? highlights(at) : null,
    revisions ? companyBrands() : null,
  ]);
  return TOPICS.map((t) => {
    const { total = 0, recent = 0, cards = 0, revision, latest } = stats.get(t.slug) ?? {};
    const count: TopicCount = { slug: t.slug, pages: pageCountOf(cards), indexable: isIndexable(total, recent), ...(latest ? { latest } : {}) };
    if (revisions) {
      const seats = index?.bySlug.get(t.slug) ?? [];
      const current = new Map(seats.map((s) => [s.id, s]));
      const parts = serverModules().flatMap((m) => {
        const part = m.topics?.page?.read({ topic: t, page: 1, members: seats, index: index?.modules.get(m.name), now: at });
        return part ? [[m.name, part.part(current)]] : [];
      });
      count.revision = sha256(stableJson([t, revision, recent, parts, brands?.get(t.slug) ?? null]));
    }
    return count;
  });
}

/** All topic lists break ties the same way, including at a page boundary. */
const newest = sql`ORDER BY p.timeline_at DESC, p.article_id DESC`;

/** RSS and following need only the first few reports, without counting the archive. */
export function topicReports(now: Date, match: ReturnType<typeof inTopic>, limit: number) {
  return sql`SELECT p.article_id, p.timeline_at FROM publications p
    WHERE ${browsedCondition(now)} AND ${match} ${newest} LIMIT ${limit}`;
}

/** Brand links only name models that currently have a browsable report. */
async function brandModels(topic: Topic, now: Date) {
  const models = TOPICS.filter((t) => t.modelOf === topic.slug);
  if (!models.length) return [];
  const rows = await sql<{ slug: string }[]>`
    SELECT t.slug FROM ${topicRows(models)}
    WHERE EXISTS (SELECT 1 FROM publications p WHERE ${browsedCondition(now)} AND ${directoryMatch()})
    ORDER BY t.position`;
  return topicLinks(rows.map((r) => r.slug));
}

// Following merges a bounded batch from each brand, then groups within that batch.
type TopicItemRow = ItemRow & { card_key: string };

/** Only link to another visible item in this response. */
async function topicItems(rows: TopicItemRow[], now: Date) {
  const items = await browseItems(rows, now);
  const leads = new Map<string, string>();
  for (const [i, row] of rows.entries()) {
    const lead = leads.get(row.card_key);
    if (lead) items[i]!.sameFactAs = lead;
    else leads.set(row.card_key, row.id);
  }
  return items;
}

/**
 * Count and page the same snapshot. Choose one lead per fact before the page boundary.
 * Only the page's leads need article, translation and media joins.
 */
async function readPage(topic: Topic, page: number, now: Date, adjustments: ReturnType<typeof occurrenceChanges>) {
  type Row = Omit<ItemRow, "id"> & {
    id: string | null; total: number; recent: number; pool_total: number; cards: number;
    reports: number; has_selected: boolean;
    latest_title: string | null; latest_at: Date | null;
  };
  const result = await sql<Row[]>`
    WITH ${changes(adjustments)}, pool AS MATERIALIZED (
      SELECT p.article_id, p.timeline_at, ${browseScoreCondition()} AS browsable,
        ${cardKey} AS card_key, (p.selected AND p.seat) AS chosen
      FROM publications p ${changeJoin} WHERE ${listedCondition(now)} AND ${inTopic(topic)}
    ), leads AS MATERIALIZED (
      SELECT DISTINCT ON (card_key) article_id, timeline_at, count(*) OVER fact::int AS reports,
        count(*) FILTER (WHERE chosen) OVER fact > chosen::int AS has_selected
      FROM pool WHERE browsable
      WINDOW fact AS (PARTITION BY card_key)
      ORDER BY card_key, timeline_at DESC, article_id DESC
    ), stats AS (
      SELECT (SELECT count(*)::int FROM leads) AS cards,
        count(*)::int AS pool_total, count(*) FILTER (WHERE browsable)::int AS total,
        count(*) FILTER (WHERE browsable AND timeline_at > ${recentSince(now)})::int AS recent
      FROM pool
    ), page AS MATERIALIZED (
      SELECT * FROM leads p ${newest}
      LIMIT ${TOPIC_PAGE_SIZE} OFFSET ${(page - 1) * TOPIC_PAGE_SIZE}
    )
    SELECT stats.*, latest.title AS latest_title, latest.timeline_at AS latest_at, cards.*
    FROM stats
    LEFT JOIN publications latest ON latest.article_id = (SELECT p.article_id FROM leads p ${newest} LIMIT 1)
    LEFT JOIN LATERAL (
      SELECT ${FEED_ITEM_COLUMNS}, page.reports, page.has_selected ${ITEM_FROM} JOIN page ON page.article_id = p.article_id
    ) cards ON true
    ORDER BY cards.timeline_at DESC, cards.id DESC`;
  const stats = result[0]!;
  const latest = stats.latest_at ? { title: stats.latest_title!, at: stats.latest_at } : undefined;
  const rows = result.filter((r): r is Row & { id: string } => r.id !== null);
  return { stats, latest, rows };
}

async function pageParts(topic: Topic, page: number, now?: Date) {
  const index = await highlights(now);
  if (!index) return {};
  const at = now ?? new Date();
  const members = index.bySlug.get(topic.slug)!;
  const parts = serverModules().flatMap((m) => {
    const part = m.topics?.page?.read({ topic, page, members, index: index.modules.get(m.name), now: at });
    return part ? [{ name: m.name, ...part }] : [];
  });
  const ids = parts.flatMap((part) => part.recheck);
  const live = new Map((ids.length ? await readSeats(at, ids, [topic]) : []).map((s) => [s.id, s]));
  return Object.fromEntries(parts.map((part) => [part.name, part.part(live)]));
}

export async function loadTopicPage(slug: string, page: number, now?: Date): Promise<TopicPage | null> {
  const topic = findTopic(slug);
  if (!topic || !Number.isSafeInteger(page * TOPIC_PAGE_SIZE) || !Number.isInteger(page) || page < 1) return null;
  const at = now ?? new Date();
  const { stats, latest, rows } = await readPage(topic, page, at, await currentChanges(now));
  const pageCount = pageCountOf(stats.cards);
  if (page > pageCount) return null;
  const [items, brands, modules, models] = await Promise.all([
    browseItems(rows, at), companyBrands(), pageParts(topic, page, now), brandModels(topic, at),
  ]);
  const groupName = TOPIC_GROUPS.find((g) => g.key === topic.group)?.name ?? "";
  return {
    topic: { ...summarize(topic, stats, brands, latest), groupName, poolTotal: stats.pool_total },
    ...(topic.modelOf ? { brandTopic: topicLinks([topic.modelOf])[0] } : {}),
    ...(models.length ? { models } : {}),
    modules,
    items,
    cardCount: stats.cards,
    additionalReports: Object.fromEntries(rows.filter(r => r.reports > 1).map(r =>
      [r.id, { count: r.reports - 1, hasSelected: r.has_selected }])),
    page,
    pageCount,
    pageSize: TOPIC_PAGE_SIZE,
  };
}

/** Expand one topic card. Recheck the lead, cursor and results against the same live scope.
 * Resolve the cursor in SQL so timestamp precision and tie-breaking match the page exactly. */
export async function loadTopicReports(slug: string, lead: string, after = lead, now?: Date): Promise<TopicReports | null> {
  const topic = findTopic(slug);
  if (!topic) return null;
  const at = now ?? new Date();
  const member = sql`${browsedCondition(at)} AND ${inTopic(topic)}`;
  const rows = await sql<ItemRow[]>`
    WITH ${changes(await currentChanges(now))}, anchors AS MATERIALIZED (
      SELECT p.article_id, ${cardKey} AS card_key, p.timeline_at FROM publications p ${changeJoin}
      WHERE p.article_id IN (${lead}, ${after}) AND ${member}
    ), boundary AS (
      SELECT c.* FROM anchors l JOIN anchors c ON c.card_key = l.card_key
      WHERE l.article_id = ${lead} AND c.article_id = ${after}
        AND (c.timeline_at, c.article_id) <= (l.timeline_at, l.article_id)
    ), candidates AS (
      SELECT p.article_id FROM boundary b JOIN publications p
        ON p.fact_id = CASE WHEN b.card_key LIKE 'f:%' THEN substring(b.card_key FROM 3)::bigint END
      UNION SELECT ch.id FROM changes ch JOIN boundary b ON ch.target = b.card_key
    ), batch AS MATERIALIZED (
      SELECT p.article_id FROM boundary c CROSS JOIN candidates x
      JOIN publications p ON p.article_id = x.article_id ${changeJoin}
      WHERE ${cardKey} = c.card_key
        AND (p.timeline_at, p.article_id) < (c.timeline_at, c.article_id) AND ${member}
      ${newest} LIMIT ${TOPIC_PAGE_SIZE + 1}
    )
    SELECT ${FEED_ITEM_COLUMNS} ${ITEM_FROM} JOIN batch ON batch.article_id = p.article_id ${newest}`;
  if (!rows.length) return null;
  const items = await browseItems(rows.slice(0, TOPIC_PAGE_SIZE), at);
  return { items, nextCursor: rows.length > TOPIC_PAGE_SIZE ? items.at(-1)!.id : null };
}

/** Read one extra id per topic to detect more pages, deduplicate before fetching card data. */
export async function loadFollowingItems(slugs: string[], pages: number, now?: Date): Promise<{
  items: FeedItemSummary[]; hasMore: boolean;
}> {
  const topics = TOPICS.filter((t) => slugs.includes(t.slug));
  if (!topics.length) return { items: [], hasMore: false };
  const limit = pages * TOPIC_PAGE_SIZE;
  const at = now ?? new Date();
  const rows = await sql<(TopicItemRow & { has_more: boolean })[]>`
    WITH ${changes(await currentChanges(now))}, candidates AS MATERIALIZED (
      SELECT w.article_id, row_number() OVER (PARTITION BY t.slug ORDER BY w.timeline_at DESC, w.article_id DESC) AS pos
      FROM ${topicRows(topics)} CROSS JOIN LATERAL (${topicReports(at, directoryMatch(), limit + 1)}) w
    )
    SELECT ${FEED_ITEM_COLUMNS}, ${cardKey} AS card_key, EXISTS (SELECT 1 FROM candidates WHERE pos > ${limit}) AS has_more
    ${ITEM_FROM} ${changeJoin} WHERE p.article_id IN (SELECT article_id FROM candidates WHERE pos <= ${limit})
    ${newest}`;
  return { items: await topicItems(rows, at), hasMore: rows[0]?.has_more ?? false };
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
    JOIN directory t ON t.tag = e.tag WHERE ${directoryMatch()}
    GROUP BY t.slug, t.position ORDER BY count(DISTINCT p.article_id) DESC, t.position LIMIT ${STORY_TOPICS}`;
  return topicLinks(rows.map(r => r.slug));
}
