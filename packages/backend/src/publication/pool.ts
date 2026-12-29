// Public pool (/all) with numeric pages, and search in its two orderings.
import type { PoolResponse, TimelineFilters } from "@aihot/contracts/site";
import { MODEL_SEARCH_TRIMS } from "@aihot/industry/search";
import { POLICY } from "@aihot/site";
import { beijingDate, beijingMidnight } from "@aihot/contracts/time";
import { one, sql, withCustomPlans, type Db } from "../db.ts";
import { ENTITIES } from "../editorial/vocabulary.ts";
import { cachedByKey, sharedSearch } from "../lib/cache.ts";
import {
  browseItems, categoryCondition, channelCondition, FEED_ITEM_COLUMNS, ITEM_FROM, tagCondition,
  type ItemRow,
} from "./items.ts";
import { browsedCondition, listedCondition } from "./scope.ts";
import { TOPICS, type Topic } from "./topics.ts";

export const POOL_PAGE_SIZE = 40;
export const POOL_MAX_PAGES = 50;

export class SearchBusyError extends Error {
  readonly retryAfter: number;
  constructor(retryAfter: number) {
    super("search capacity exhausted");
    this.retryAfter = retryAfter;
  }
}

// Search capacity guard: bounded concurrency with a short queue. Overflow answers 503 + Retry-After
// instead of letting machine traffic drag list browsing down. Operators may tune cold-query limits;
// defaults stay conservative so cached hot searches absorb bursts before this guard is needed.
function envLimit(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= min ? value : fallback;
}
const MAX_CONCURRENT_SEARCHES = envLimit("SEARCH_MAX_CONCURRENT", 4, 1);
const MAX_QUEUED_SEARCHES = envLimit("SEARCH_MAX_QUEUED", 8, 0);
let running = 0;
const waiters: Array<() => void> = [];

export async function withSearchCapacity<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  if (running >= MAX_CONCURRENT_SEARCHES) {
    if (waiters.length >= MAX_QUEUED_SEARCHES) throw new SearchBusyError(5);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = waiters.indexOf(go);
        if (i >= 0) waiters.splice(i, 1);
        reject(new SearchBusyError(5));
      }, 3000);
      const go = () => {
        clearTimeout(timer);
        resolve();
      };
      waiters.push(go);
    });
  }
  running += 1;
  try {
    return await withCustomPlans(fn);
  } finally {
    running -= 1;
    waiters.shift()?.();
  }
}

const TERM_LIMIT = 6;
function splitTerms(q: string): string[] {
  return q
    .toLowerCase()
    // "多模态RAG" means 多模态 and rag: split where Han meets a Latin word. Digits alone stay attached,
    // so "10月" is still one term rather than 10 and 月.
    .replace(/(\p{Script=Han})(?=[a-z])/gu, "$1 ")
    .replace(/([a-z][a-z0-9]*)(?=\p{Script=Han})/gu, "$1 ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

/** Search terms: whitespace separated, lower-cased, LIKE metacharacters escaped. */
export function searchTerms(q: string): string[] {
  // Tokenize the same spelling for matching and ranking, including digit-first codes
  // (极氪7X) and multi-word names (ModelY). Keep the original text in the reader's filters.
  const spelling = models.get(modelKey(q))?.spelling ?? q;
  return splitTerms(spelling).slice(0, TERM_LIMIT).map((t) => t.replace(/[\\%_]/g, (m) => `\\${m}`));
}

// A model can also be listed as a company alias. Resolve it first, including the compact
// spelling; an ambiguous short code (M8) alone must never pick the first brand in the directory.
const modelKey = (s: string) => s.toLowerCase().replace(/[\s.-]+/g, "");
const models = new Map<string, { topic: Topic; spelling: string } | null>();
const modelCodes = new Map<string, string>();
const bounded = (code: string) => `(?<![a-z0-9])${code}(?![a-z0-9])`;
function registerModel(name: string, topic: Topic) {
  const key = modelKey(name);
  if (!models.has(key)) models.set(key, { topic, spelling: name });
  else if (models.get(key)?.topic !== topic) models.set(key, null);
}

for (const topic of TOPICS) {
  if (!topic.modelOf) continue;
  // A base model includes its verified trim, but a trim query stays specific. These
  // search spellings do not change membership in the public topic directory.
  const base = topic.aliases.find(name => MODEL_SEARCH_TRIMS.has(name));
  const trims = base ? MODEL_SEARCH_TRIMS.get(base) : undefined;
  // Decimal zoom factors like 3.7X are not the model 7X.
  const family = trims ? { ...topic, pattern: bounded(`${base}(?:${trims.join("|")})?`) }
    : topic.aliases.some(name => /^\d+[a-z]+$/i.test(name)) ? { ...topic, pattern: "(?<![0-9][.])" + topic.pattern } : topic;
  for (const trim of trims ?? []) {
    const version = { ...topic, pattern: bounded(`${base}[[:space:]]*${trim}`) };
    for (const name of topic.aliases) registerModel(name + " " + trim, version);
  }
  for (const name of topic.aliases) {
    registerModel(name, family);
    const code = /(?:^|\s)([a-z0-9]+)$/i.exec(name)?.[1];
    if (code && /[0-9]/.test(code) && /[a-z]/i.test(code)) {
      modelCodes.set(code.toLowerCase(), code === base ? family.pattern! : bounded(code));
    }
  }
}

const normalizeAlias = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();

function queryTopic(q: string) {
  const key = modelKey(q);
  if (models.has(key)) return models.get(key)?.topic;
  const want = normalizeAlias(q);
  return TOPICS.find(t => t.entityId && (ENTITIES[t.entityId]?.displayTag === want || t.aliases.some(a => normalizeAlias(a) === want)));
}

// Keep the indexed substring test for model codes, then check the same boundaries as topic
// membership. In particular "问界 M7 对比银河 M8" never supplies a match for "问界 M8".
function textMatcher(terms: string[]) {
  const model = models.get(modelKey(terms.join("")))?.topic;
  return (column: ReturnType<typeof sql>, t: string, publicBody = false) => {
    const like = sql`${column} LIKE ${"%" + t + "%"}`;
    const pattern = model && t === terms.at(-1) ? model.pattern : null;
    const code = modelCodes.get(t);
    if (code) return sql`(${like} AND ${column} ~* ${pattern ?? code})`;
    if (pattern) return sql`${column} ~* ${pattern}`;
    // Other plain Latin or digit terms must start a word in API body hits: "rag" is not inside "storage".
    return publicBody && /^[a-z0-9]+$/.test(t) ? sql`(${like} AND ${column} ~ ${"(^|[^a-z0-9])" + t})` : like;
  };
}

// A source can lose permission before its search rows are rebuilt. Recheck hits against
// displayable metadata while an old original title or indexed body is still present.
function readableHits(terms: string[], body: boolean) {
  const strict = POLICY.xPostIsFullText;
  if (!body && !strict) return sql``;
  const staleTitle = strict ? sql`(p.channel = 'x' AND p.original_title IS NOT NULL)` : sql`FALSE`;
  const staleBody = body ? sql`(p.body_mode = 'full' AND NOT EXISTS
    (SELECT 1 FROM sources permitted WHERE permitted.id = p.source_id AND permitted.site_fulltext))` : sql`FALSE`;
  const direct: ReturnType<typeof sql> = strict ? sql`CASE WHEN ${staleTitle} THEN lower(concat_ws(' ', p.title, p.summary, array_to_string(p.tags, ' '))) ELSE p.search_text END` : sql`p.search_text`;
  const matches = textMatcher(terms);
  const allowed = terms.reduce((acc, t) => sql`${acc} AND ${matches(direct, t)}`, sql`TRUE`);
  return sql` AND (NOT (${staleTitle} OR ${staleBody}) OR (${allowed}))`;
}

/** Default search: subject, title or summary match (search_text), newest first. */
export function directMatchCondition(terms: string[], column: ReturnType<typeof sql> = sql`p.search_text`) {
  if (terms.length === 0) return sql``;
  const matches = textMatcher(terms);
  return terms.reduce((acc, t) => sql`${acc} AND ${matches(column, t)}`, readableHits(terms, false));
}

/** A model can be named without its brand in a tagged title. A brand tag alone never supplies the model. */
function topicHit(topic: Topic) {
  const tagged = sql`p.tags @> ${topic.tags}::text[]`;
  return topic.modelOf ? sql`(${tagged} AND p.title ~* ${topic.pattern})` : tagged;
}

/** The public APIs' q (v1 and MCP) includes a permitted body, in time order. */
export function publicMatchCondition(terms: string[]) {
  if (terms.length === 0) return sql``;
  const matches = textMatcher(terms);
  // Keep the body lookup correlated to the time-ordered candidates. Without OFFSET 0, PostgreSQL
  // may hash every matching body in pool_search before serving even the first 40 recent items.
  const text = terms.reduce((acc, t) => sql`${acc} AND (${matches(sql`p.search_text`, t)} OR EXISTS (
    SELECT 1 FROM pool_search ps WHERE ps.article_id = p.article_id AND ${matches(sql`ps.body`, t, true)} OFFSET 0))`,
    readableHits(terms, true));
  const model = models.get(modelKey(terms.join("")))?.topic;
  return model ? sql`AND (${topicHit(model)} OR (TRUE ${text}))` : text;
}

const fields = TOPICS.filter(t => t.group === "field");
export const POOL_FIELDS = fields.map(({ slug, name }) => ({ slug, name }));

// A direction may cover several tags (e.g. batteries also includes solid-state batteries).
// Overlap is an OR within the picker, AND with the independent category, channel and tag.
function poolFilters(f: PoolQuery) {
  const selected = f.fields;
  const tags = selected?.length ? fields.filter(t => selected.includes(t.slug)).flatMap(t => t.tags) : null;
  return sql`${channelCondition(f.channel)} ${categoryCondition(f.category)} ${tagCondition(f.tag)}
    ${tags ? sql`AND p.tags && ${tags}::text[]` : sql``}`;
}

/** The listed items under the filters, up to the pages the pool offers. */
async function listedCount(f: PoolQuery, now: Date): Promise<number> {
  return Number(one(await sql<{ n: number }[]>`
    SELECT count(*) AS n FROM (SELECT 1 FROM publications p WHERE ${browsedCondition(now)}
      ${poolFilters(f)} LIMIT ${POOL_MAX_PAGES * POOL_PAGE_SIZE}) t`).n);
}

/** Without a search the total only sets the page count: it is reused for 30 seconds per filter. */
const poolTotal = cachedByKey((f: PoolQuery) => JSON.stringify([f.channel, f.category, f.tag, f.fields]), (f) => listedCount(f, new Date()), { freshMs: 30_000, maxStaleMs: 30_000, maxKeys: 200 });

export interface PoolQuery extends TimelineFilters {
  fields?: string[];
  q?: string | null;
  tab?: "time" | "relevance";
  page?: number;
  now?: Date;
}

// Identical searches share their read before taking search capacity.
const searchPool = sharedSearch(
  (q: PoolQuery) => JSON.stringify([q.channel, q.category, q.tag, q.fields, q.q, q.tab, q.page]),
  queryPool, (q) => !!q.q?.trim(),
);

// Completed non-empty searches are reused briefly for equivalent queries (same terms and entity tag,
// tab and page). A hit takes no search-capacity slot; before reuse the cached rows' public visibility
// is rechecked on primary key, so withdrawals and source isolation apply immediately even when done
// by bare SQL that leaves updated_at unchanged. Empty pages are not kept: a query that errors on its
// search table must never be masked by a cached empty answer. A caller's explicit clock bypasses it.
const SEARCH_RESULT_TTL_MS = 20_000;
const SEARCH_RESULT_MAX_KEYS = 300;
type PoolResults = Omit<PoolResponse, "filters">;
const searchResults = new Map<string, { at: number; version: string; response: PoolResults }>();

function searchResultKey(query: PoolQuery): string | null {
  const q = query.q?.trim();
  if (!q || query.now) return null;
  const page = Math.min(Math.max(query.page ?? 1, 1), POOL_MAX_PAGES);
  const tab = query.tab === "relevance" ? "relevance" : "time";
  return JSON.stringify([query.channel, query.category, query.tag, query.fields, searchTerms(q), queryTopic(q)?.slug, tab, page]);
}

export async function loadPool(query: PoolQuery): Promise<PoolResponse> {
  // Equivalent queries share articles, never the text echoed in the page or saved to history.
  const q = query.q?.trim() || null;
  const terms = q ? splitTerms(q) : [];
  const filters: PoolResponse["filters"] = {
    channel: query.channel, category: query.category, tag: query.tag, q,
    ...(query.fields?.length ? { fields: query.fields } : {}),
    tab: q && query.tab === "relevance" ? "relevance" : "time",
    ...(terms.length > TERM_LIMIT ? { searchedTerms: terms.slice(0, TERM_LIMIT) } : {}),
  };
  return { filters, ...(query.fields ? { fieldOptions: POOL_FIELDS } : {}), ...await poolResults(query) };
}

async function poolResults(query: PoolQuery): Promise<PoolResults> {
  const key = searchResultKey(query);
  if (!key) return searchPool(query, query.now);
  // New publications and seat changes can supersede a page even if every old row is still listed.
  // Read the indexed watermarks before searching so a concurrent update invalidates the next hit.
  const { version } = one(await sql<{ version: string }[]>`
    SELECT concat_ws(':', (SELECT max(updated_at) FROM publications WHERE eligible),
                          (SELECT max(seq) FROM selected_ledger)) AS version`);
  const hit = searchResults.get(key);
  if (hit?.version === version && Date.now() - hit.at < SEARCH_RESULT_TTL_MS) {
    const ids = hit.response.items.flatMap((item) => item.sameEvent ? [item.id, item.sameEvent.id] : [item.id]);
    const listed = new Set((await sql<{ article_id: string }[]>`
      SELECT p.article_id FROM publications p WHERE p.article_id = ANY(${ids}::text[]) AND ${listedCondition(new Date())}`)
      .map((row) => row.article_id));
    if (ids.every((id) => listed.has(id))) {
      // Most recently used key stays last for FIFO eviction.
      searchResults.delete(key);
      searchResults.set(key, hit);
      return hit.response;
    }
  }
  searchResults.delete(key);
  const response = await searchPool(query, query.now);
  if (response.items.length > 0) {
    if (searchResults.size >= SEARCH_RESULT_MAX_KEYS) searchResults.delete(searchResults.keys().next().value!);
    searchResults.set(key, { at: Date.now(), version, response });
  }
  return response;
}

async function queryPool(query: PoolQuery, now: Date): Promise<PoolResults> {
  const page = Math.min(Math.max(query.page ?? 1, 1), POOL_MAX_PAGES);
  const q = query.q?.trim() || null;
  const tab = q && query.tab === "relevance" ? "relevance" : "time";
  const terms = q ? searchTerms(q) : [];
  const topic = q ? queryTopic(q) : null;
  const subject = topic ? topicHit(topic) : null;
  const filters = poolFilters(query);
  const offset = (page - 1) * POOL_PAGE_SIZE;
  const cap = POOL_MAX_PAGES * POOL_PAGE_SIZE;

  // Searches go through pool_search (eligible items only): trigram indexes for longer terms, a small
  // table to scan for one- and two-character ones.
  const matchOrSubject = (text: ReturnType<typeof directMatchCondition>) => (subject ? sql`AND (${subject} OR (TRUE ${text}))` : text);
  const like = textMatcher(terms);
  const run = async (db: Db) => {
    if (!q) {
      // Page ids from the timeline index first, then the joins for those rows only.
      const rows = await db<ItemRow[]>`
        WITH page AS (
          SELECT p.article_id FROM publications p WHERE ${browsedCondition(now)} ${filters}
          ORDER BY p.timeline_at DESC, p.article_id DESC LIMIT ${POOL_PAGE_SIZE} OFFSET ${offset})
        SELECT ${FEED_ITEM_COLUMNS} ${ITEM_FROM} WHERE p.article_id IN (SELECT article_id FROM page)
        ORDER BY p.timeline_at DESC, p.article_id DESC`;
      // A fixed clock (tests, replays) never shares cached totals.
      return { rows, total: query.now ? await listedCount(query, now) : await poolTotal(query) };
    }
    if (tab === "relevance") {
      // Rank narrow rows first: no article bodies or translations enter the sort/count. The public
      // total stops at 2,000, even though ranking must consider every matching item.
      // For an unfiltered trigram search, match each indexed field separately. OR across fields
      // can make PostgreSQL scan every toasted body instead. Keep other searches inline so short
      // terms, additional terms and selective publication filters retain their existing plans.
      const splitFields = terms.length === 1 && /[\p{L}\p{N}]{3}/u.test(terms[0]!)
        && (!query.channel || query.channel === "all") && !query.category && !query.tag && !query.fields?.length;
      const partScore = terms.reduce(
        (acc, t) => sql`${acc} + (CASE WHEN ${like(sql`ps.direct`, t)} THEN 3 ELSE 0 END) + (CASE WHEN ${like(sql`ps.body`, t)} THEN 1 ELSE 0 END)`,
        sql`0`,
      );
      const titleScore = terms.reduce((acc, t) => sql`${acc} + (CASE WHEN ${like(sql`lower(p.title)`, t)} THEN 6 ELSE 0 END)`, sql`0`);
      const anyMatch = terms.reduce((acc, t) => sql`${acc} AND (${like(sql`ps.direct`, t)} OR ${like(sql`ps.body`, t)})`, sql`TRUE`);
      const matches = splitFields ? sql`
        SELECT coalesce(d.article_id, b.article_id) AS article_id,
          (CASE WHEN d.article_id IS NOT NULL THEN 3 ELSE 0 END) + (CASE WHEN b.article_id IS NOT NULL THEN 1 ELSE 0 END) AS part
        FROM (SELECT article_id FROM pool_search WHERE ${like(sql`direct`, terms[0]!)}) d
        FULL JOIN (SELECT article_id FROM pool_search WHERE ${like(sql`body`, terms[0]!)}) b ON b.article_id = d.article_id`
        : sql`SELECT ps.article_id, (${partScore}) AS part FROM pool_search ps WHERE ${anyMatch}`;
      type RankedRow = Omit<ItemRow, "id"> & { id: string | null; rel: number; total: number };
      // Equal relevance: a seated selected item first, then the higher quality score, then the newest.
      const tie = sql`(CASE WHEN p.selected AND p.seat THEN 1000 ELSE 0 END) + coalesce(p.score, 0)`;
      // A query naming a company or model also takes the articles about it, ranked first.
      const scored = subject ? sql`
          SELECT p.article_id, p.timeline_at, max(matches.part) + (${titleScore}) + (CASE WHEN ${subject} THEN 10 ELSE 0 END) AS rel, ${tie} AS tie
          FROM (SELECT article_id, part FROM matches UNION ALL SELECT article_id, 0 FROM publications p WHERE ${subject}) matches
          JOIN publications p ON p.article_id = matches.article_id
          WHERE ${listedCondition(now)} ${filters}
            AND (matches.part = 0 OR (TRUE ${readableHits(terms, true)}))
          GROUP BY p.article_id, p.timeline_at, p.title, p.tags, p.selected, p.seat, p.score` : sql`
          SELECT p.article_id, p.timeline_at, matches.part + (${titleScore}) AS rel, ${tie} AS tie
          FROM matches JOIN publications p ON p.article_id = matches.article_id JOIN sources s ON s.id = p.source_id
          WHERE ${listedCondition(now)} ${filters} ${readableHits(terms, true)}`;
      const result = await db<RankedRow[]>`
        WITH matches AS ${splitFields ? sql`MATERIALIZED` : sql`NOT MATERIALIZED`} (${matches}), scored AS MATERIALIZED (${scored}
        ), page AS MATERIALIZED (
          SELECT article_id, rel, tie FROM scored ORDER BY rel DESC, tie DESC, timeline_at DESC, article_id DESC
          LIMIT ${POOL_PAGE_SIZE} OFFSET ${offset}
        ), total AS (SELECT count(*) AS n FROM (SELECT 1 FROM scored LIMIT ${cap}) capped)
        SELECT hydrated.*, total.n AS total FROM total LEFT JOIN LATERAL (
          SELECT ${FEED_ITEM_COLUMNS}, page.rel, page.tie ${ITEM_FROM} JOIN page ON page.article_id = p.article_id
        ) hydrated ON true ORDER BY hydrated.rel DESC, hydrated.tie DESC, hydrated.timeline_at DESC, hydrated.id DESC`;
      const rows = result.filter((r): r is ItemRow & { rel: number; total: number } => r.id !== null);
      return { rows, total: Number(result[0]!.total) };
    }
    // Default search: newest first straight from the timeline index; the total from the pool's
    // search rows, where one- and two-character terms scan a small table instead of every item.
    const rows = await db<ItemRow[]>`
      WITH page AS (
        SELECT p.article_id FROM publications p WHERE ${listedCondition(now)} ${filters} ${matchOrSubject(directMatchCondition(terms))}
        ORDER BY p.timeline_at DESC, p.article_id DESC LIMIT ${POOL_PAGE_SIZE} OFFSET ${offset})
      SELECT ${FEED_ITEM_COLUMNS} ${ITEM_FROM} WHERE p.article_id IN (SELECT article_id FROM page)
      ORDER BY p.timeline_at DESC, p.article_id DESC`;
    const direct = directMatchCondition(terms, sql`ps.direct`);
    const { n } = one(await db<{ n: number }[]>`
      SELECT count(*) AS n FROM (SELECT 1 FROM publications p ${subject ? sql`LEFT JOIN` : sql`JOIN`} pool_search ps ON p.article_id = ps.article_id
        WHERE ${listedCondition(now)} ${filters} ${matchOrSubject(direct)} LIMIT ${cap}) t`);
    return { rows, total: Number(n) };
  };

  const { rows, total } = q ? await withSearchCapacity(run) : await run(sql);
  const today = beijingDate(now);
  const meta = one(await sql<{ today_count: number; updated_at: Date | null }[]>`
    SELECT (SELECT count(*) FROM publications p
      WHERE ${browsedCondition(now)} AND p.timeline_at >= ${beijingMidnight(today)} ${filters}) AS today_count,
      (SELECT max(p.updated_at) FROM publications p WHERE p.eligible) AS updated_at`);

  return {
    items: await browseItems(rows, now),
    page,
    pageCount: Math.min(POOL_MAX_PAGES, Math.max(1, Math.ceil(total / POOL_PAGE_SIZE))),
    total,
    todayCount: Number(meta.today_count),
    freshness: (meta.updated_at ?? now).toISOString(),
  };
}
