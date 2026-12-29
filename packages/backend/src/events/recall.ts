// Candidate recall for grouping (group.ts): the reports of the last RECALL_DAYS days that belong to a
// live fact, compared with the report being decided by the same title-and-summary embedding on both
// sides (without an embedding key, by their shared character bigrams), plus the same URL and the X
// post it replies to or quotes. A membership counts as evidence only when its report is not a
// composite or explicitly withdrawn (groupingEvidenceCondition). Selected reports are reading context
// for READING_DAYS: a reader who saw a launch in 精选 still knows it when its maker introduces it again.
// A discussion post is also compared with the posts already attached to a fact that still count for
// its heat (recallFactsByPosts): posts about one happening paraphrase each other more closely than
// they paraphrase its reports.
import { sql } from "../db.ts";
import { beijingDate } from "@aihot/contracts/time";
import { sha256 } from "../lib/ids.ts";
import { embeddingsAvailable, ensureEmbeddings } from "../providers/embeddings.ts";
import { GROUP_BODY_CHARS, lexicalSimilarityTo, reportText, signalText, type CandidateView, type ReportView, type ReadingContext } from "./relate.ts";
import { groupingEvidenceCondition, ownFactEvidenceCondition, seatedCondition, selectedCondition } from "../publication/scope.ts";
import { holdSeatRepresentative, REPRESENTATIVE_COLUMNS, type RepresentativeIdentity, type RepresentativeRow } from "../publication/representative.ts";

/** Reports discovered this recently are candidates (keyed on discovery, so an old page found today still meets its peers). */
export const RECALL_DAYS = 14;
/** Selected reports stay reader coverage this long (an official re-introduction can come weeks after a launch). */
export const READING_DAYS = 60;

export interface PoolRow {
  article_id: string;
  fact_id: number;
  story_id: number;
  fact_title: string;
  revision?: number;
}

export interface Recalled {
  headline?: CandidateView["headline"];
  factId: number;
  storyId: number;
  factTitle: string;
  score: number;
}

/**
 * The fact that starts a story for a later identity decision: the earliest eligible report,
 * excluding composites and withdrawals. Fact ids do not follow time after a merge or an import;
 * a fact without eligible reports starts nothing.
 */
export const rootFactOf = (story: ReturnType<typeof sql> | number) => sql`(
  SELECT y.id FROM facts y
  JOIN fact_articles z ON z.fact_id = y.id AND z.role IN ('primary', 'report') AND ${groupingEvidenceCondition(sql`z.article_id`)}
  JOIN publications q ON q.article_id = z.article_id
  WHERE y.story_id = ${story}
  ORDER BY coalesce(q.published_at, q.discovered_at), y.id
  LIMIT 1)`;

/** Reports of the recall window that belong to a live fact. */
async function recallPool(): Promise<PoolRow[]> {
  // Correlate the analysis lookup with articles so its discovery window is applied first.
  return sql<PoolRow[]>`
    SELECT fa.article_id, fa.fact_id, f.story_id, f.title AS fact_title, coalesce(p.revision, 0) AS revision
    FROM fact_articles fa
    JOIN facts f ON f.id = fa.fact_id
    JOIN stories st ON st.id = f.story_id AND st.merged_into IS NULL
    JOIN articles a ON a.id = fa.article_id
    LEFT JOIN publications p ON p.article_id = a.id
    WHERE fa.role IN ('primary', 'report') AND ${groupingEvidenceCondition(sql`a.id`)} AND a.discovered_at > now() - make_interval(days => ${RECALL_DAYS})`;
}

/**
 * Discussion posts attached to a live fact (the one their attaching decision named) whose source time
 * is within the last `hours`, from sources that are discussion evidence now. A post an editor placed
 * is a report of the fact they chose (recallPool), never evidence of the one the model picked.
 */
async function attachedPostsPool(hours: number): Promise<PoolRow[]> {
  return sql<PoolRow[]>`
    SELECT ss.article_id, f.id AS fact_id, f.story_id, f.title AS fact_title, a.revision
    FROM story_signals ss
    JOIN articles a ON a.id = ss.article_id
    JOIN sources s ON s.id = a.source_id AND s.participation_mode = 'hot_signal'
    JOIN LATERAL (SELECT d.fact_id FROM grouping_decisions d
                  WHERE d.article_id = ss.article_id AND d.verdict IN ('signal', 'signal-native') ORDER BY d.id DESC LIMIT 1) d ON true
    JOIN facts f ON f.id = d.fact_id AND f.story_id = ss.story_id
    JOIN stories st ON st.id = f.story_id AND st.merged_into IS NULL
    WHERE ss.observed_at > now() - make_interval(hours => ${hours}) AND ${groupingEvidenceCondition(sql`ss.article_id`)}
      AND NOT EXISTS (SELECT 1 FROM fact_articles m WHERE m.article_id = ss.article_id AND m.manual)`;
}

type ReadingRow = ReportView & { article_id: string; revision: number; fact_id: number | null };

/**
 * Already displayed reports supply reading context, never identity evidence: those without a fact,
 * and, past the recall window, those whose fact is not an identity candidate (shown there already).
 */
async function selectedReadingPool(candidateFacts: number[]): Promise<ReadingRow[]> {
  return sql<ReadingRow[]>`
    SELECT p.article_id, p.revision, p.fact_id, p.title, p.summary, s.name AS source, (s.tier = 'T1') AS "firstParty",
      p.published_at AS at, a.publication_time AS "publicationTime", an.output->>'scope' AS scope
    FROM publications p JOIN articles a ON a.id = p.article_id JOIN sources s ON s.id = p.source_id LEFT JOIN analyses an ON an.id = p.analysis_id
    WHERE ${selectedCondition(new Date())} AND p.discovered_at > now() - make_interval(days => ${READING_DAYS})
      AND (p.fact_id IS NULL OR (p.discovered_at <= now() - make_interval(days => ${RECALL_DAYS}) AND NOT p.fact_id = ANY(${candidateFacts}::bigint[])))`;
}

type VectorRevision = number | `post:${number}`;
type VectorItem = { id: string; text: string; revision?: VectorRevision };

/** A fallback analysis can change without a publication revision. Mark its text for a hash check. */
async function reportTexts(ids: string[]): Promise<Map<string, VectorItem>> {
  if (ids.length === 0) return new Map();
  const rows = await sql<{ id: string; title: string; summary: string; revision: number }[]>`
    SELECT a.id, coalesce(p.title, an.title_zh, a.title) AS title, coalesce(p.summary, an.summary_zh, '') AS summary,
           CASE WHEN p.summary IS NULL THEN 0 ELSE p.revision END AS revision
    FROM articles a
    LEFT JOIN publications p ON p.article_id = a.id
    LEFT JOIN LATERAL (SELECT title_zh, summary_zh FROM analyses x WHERE x.article_id = a.id ORDER BY input_revision DESC, id DESC LIMIT 1) an ON true
    WHERE a.id = ANY(${ids})`;
  return new Map(rows.map((r) => [r.id, { id: r.id, text: reportText(r.title, r.summary), revision: r.revision }]));
}

/** The texts of discussion posts (signalText). */
async function postTexts(ids: string[]): Promise<Map<string, VectorItem>> {
  if (ids.length === 0) return new Map();
  const rows = await sql<{ id: string; title: string; body_text: string | null; revision: number }[]>`
    SELECT id, title, left(body_text, 300) AS body_text, revision FROM articles WHERE id = ANY(${ids})`;
  return new Map(rows.map((r) => [r.id, { id: r.id, text: signalText(r), revision: `post:${r.revision}` }]));
}

// Keep the database's real[] precision so fresh and stored vectors give the same cosine.
const VECTOR_CACHE_LIMIT = 30_000;
const vectorCache = new Map<string, { hash: string; vector: Float32Array; revision?: VectorRevision }>();

export async function vectorsFor(items: VectorItem[]): Promise<Map<string, Float32Array>> {
  const out = new Map<string, Float32Array>();
  const missing: Array<VectorItem & { hash: string }> = [];
  for (const it of items) {
    const hash = sha256(it.text);
    const cached = vectorCache.get(it.id);
    if (cached && cached.hash === hash) {
      if (it.revision !== undefined) cached.revision = it.revision;
      out.set(it.id, cached.vector);
    } else missing.push({ ...it, hash });
  }
  if (missing.length) {
    const got = await ensureEmbeddings(missing.map((m) => ({ id: m.id, text: m.text })));
    // The report and reading pools together can exceed the budget on every query. Keep batch
    // hits in out and evict only one oldest entry per new id, without reordering hits on a scan.
    const oldest = vectorCache.keys();
    for (const m of missing) {
      const v = got.get(m.id);
      if (!v) continue;
      const vector = Float32Array.from(v);
      if (vectorCache.size >= VECTOR_CACHE_LIMIT && !vectorCache.has(m.id)) vectorCache.delete(oldest.next().value!);
      vectorCache.set(m.id, { hash: m.hash, vector, revision: m.revision });
      out.set(m.id, vector);
    }
  }
  return out;
}

export function cosine32(a: Float32Array, b: Float32Array): number {
  // Vectors of different sizes (EMBEDDING_DIMS changed, or left to the provider) are not comparable.
  if (a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** The lexical fallback's bar: shared bigrams are not on the cosine scale, so it has its own. */
const LEXICAL_MIN = 0.25;

/** Both identity candidates and reading context use the same stored vectors (or the lexical fallback). */
async function similarReports(queryId: string, queryText: string, pool: Array<{ article_id: string; revision?: number }>, minScore: number,
  texts: (ids: string[]) => Promise<Map<string, VectorItem>> = reportTexts): Promise<Map<string, number>> {
  const scores = new Map<string, number>();
  if (!pool.length) return scores;

  // One report can support several facts. Score it once, then let each fact use that score.
  // Post texts use article revisions, report texts use publication revisions. Equal numbers
  // across those two sources do not identify the same text.
  const revisions = new Map<string, VectorRevision | undefined>();
  for (const row of pool) revisions.set(row.article_id, texts === postTexts && row.revision ? `post:${row.revision}` : row.revision);
  const ids = [...revisions.keys()];
  if (!embeddingsAvailable()) {
    const similarity = lexicalSimilarityTo(queryText);
    for (const [id, { text }] of await texts(ids)) {
      const s = similarity(text);
      if (s >= LEXICAL_MIN) scores.set(id, s);
    }
    return scores;
  }

  // Keep this batch's hits even if loading misses evicts them. Revision zero requires a hash check.
  const hits = new Array<Float32Array | undefined>(ids.length);
  const uncached = ids.filter((id, i) => {
    const hit = vectorCache.get(id);
    if (!hit?.revision || hit.revision !== revisions.get(id)) return true;
    hits[i] = hit.vector;
    return false;
  });
  const uncachedTexts = await texts(uncached);
  const inputs: VectorItem[] = [{ id: queryId, text: queryText }];
  for (const id of uncached) {
    const item = uncachedTexts.get(id);
    if (item?.text) inputs.push(item);
  }
  const fresh = await vectorsFor(inputs);
  const mine = fresh.get(queryId);
  if (!mine) return scores;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i]!;
    const v = hits[i] ?? fresh.get(id);
    if (!v) continue;
    const s = cosine32(mine, v);
    if (s >= minScore) scores.set(id, s);
  }
  return scores;
}

// A title can reserve one comparison, never decide a merge or raise a cosine.
export function headlineMatch(title: string) {
  const clean = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+|,(?=\d{3}(?:\D|$))/g, "").replace(/[^\p{L}\p{N}.]/gu, "");
  const excluded = /投诉|故障|维权|抽奖|开奖|车主反映|异响|生锈|开裂|召回批次|盘点|汇总/;
  const a = clean(title);
  if (a.length < 12 || a.length > 160 || excluded.test(a)) return;
  const stage = (s: string) => /预告|定档|将于|拟于|即将|公布日期|发布日期|倒计时/.test(s) ? "预告"
    : /延期|改期|取消|撤回|澄清|否认|辟谣|后续|新一批/.test(s) ? "变更"
    : /首批交付|首批.*提车/.test(s) ? "首交" : /开启预售|预售价/.test(s) ? "预售" : "";
  const phase = stage(a);
  if (phase === "变更") return;
  const numbers = (s: string): string[] => s.match(/\d+(?:\.\d+)*/g) ?? [];
  const nums = numbers(a);
  const pairs = (s: string) => new Set(Array.from({ length: s.length - 1 }, (_, i) => s.slice(i, i + 2)));
  const left = pairs(a);
  return (other: string) => {
    const b = clean(other);
    if (b.length < 12 || b.length > 160 || excluded.test(b) || stage(b) !== phase) return 0;
    const rhs = numbers(b);
    if (nums.length && rhs.length && !nums.every(x => rhs.includes(x)) && !rhs.every(x => nums.includes(x))) return 0;
    const right = pairs(b);
    let shared = 0;
    for (const pair of right) if (left.has(pair)) shared++;
    const similarity = 2 * shared / (left.size + right.size);
    return similarity >= 0.76 ? similarity : 0;
  };
}

/** The best report of each fact counts; boosted facts (quoted/replied-to posts) are always included. */
export async function recallFacts(queryId: string, queryText: string, minScore: number, top: number, boost: PoolRow[] = [],
  focus?: { title: string; floor: number }): Promise<Recalled[]> {
  const pool = (await recallPool()).filter((r) => r.article_id !== queryId);
  const scores = await similarReports(queryId, queryText, pool, minScore);
  const ranked = bestPerFact([...boost.map((r) => toRecalled(r, 1)), ...scoredRows(pool, scores)]);
  if (!focus) return ranked.slice(0, top);
  return focusCandidates(ranked, scores, top, boost, focus.title, embeddingsAvailable() ? focus.floor : LEXICAL_MIN);
}

/** Only inspect a bounded set of scored reports. Keep the original identity and vector score. */
export async function focusCandidates(ranked: Recalled[], scores: Map<string, number>, top: number, boost: PoolRow[],
  title: string, floor: number): Promise<Recalled[]> {
  const result = ranked.slice(0, top);
  const match = headlineMatch(title);
  if (!match || !scores.size || !top) return result;
  const ids = [...scores].filter(([, s]) => s >= floor).sort((a, b) => b[1] - a[1]).slice(0, 48).map(([id]) => id);
  if (!ids.length) return result;
  const rows = await sql<{ fact_id: number; article_id: string; title: string; lead: string | null }[]>`
    SELECT fa.fact_id, p.article_id, p.title, left(p.summary, 80) AS lead FROM publications p JOIN fact_articles fa ON fa.article_id=p.article_id
    WHERE p.article_id=ANY(${ids}) AND fa.role IN ('primary','report') AND ${groupingEvidenceCondition(sql`p.article_id`)}`;
  const rank = new Map(ranked.map((r,i) => [r.factId, i]));
  const hit = rows.map(r => ({ ...r, overlap: match(r.title), index: rank.get(r.fact_id) ?? Infinity }))
    .filter(r => r.overlap && r.index < ranked.length)
    .sort((a, b) => b.overlap - a.overlap || a.index - b.index || a.article_id.localeCompare(b.article_id))[0];
  if (hit) {
    const candidate = ranked[hit.index]!;
    const slot = hit.index < top ? hit.index : result.findLastIndex(r => !boost.some(b => b.fact_id === r.factId));
    if (slot >= 0) result[slot] = { ...candidate, headline: { title: hit.title, lead: hit.lead, rank: hit.index + 1, promoted: hit.index >= top } };
  }
  return result;
}

/**
 * The recalled facts a report is judged against. `minCosine` floors cosine only: without an embedding
 * service recall scores shared bigrams on its own scale, and every fact it recalled is judged. The facts
 * in `always` are judged whatever their similarity.
 */
export function judgedCandidates<T extends Recalled>(views: T[], minCosine: number, always: number[] = []): T[] {
  if (!embeddingsAvailable()) return views;
  return views.filter((r) => r.score >= minCosine || always.includes(r.factId));
}

/**
 * The `limit` most similar of the candidates, and the facts in `always` whatever their similarity. For a
 * report outside the selection, which only counts toward an event, hardly any match lies beyond the first few.
 */
export function leadingCandidates<T extends Recalled>(views: T[], limit: number, always: number[] = []): T[] {
  if (views.length <= limit) return views;
  const leading = new Set(views.toSorted((a, b) => b.score - a.score).slice(0, limit).map((r) => r.factId));
  for (const factId of always) leading.add(factId);
  return views.filter((r) => leading.has(r.factId));
}

/** The facts the discussion posts attached within the last `hours` point to; the closest post of each fact counts. */
export async function recallFactsByPosts(queryId: string, queryText: string, minScore: number, hours: number): Promise<Recalled[]> {
  const pool = (await attachedPostsPool(hours)).filter((r) => r.article_id !== queryId);
  return bestPerFact(scoredRows(pool, await similarReports(queryId, queryText, pool, minScore, postTexts)));
}

/** Each fact once, at its best score, most similar first. */
export function bestPerFact(items: Recalled[], top = Infinity): Recalled[] {
  const best = new Map<number, Recalled>();
  for (const it of items) {
    const prev = best.get(it.factId);
    if (!prev || it.score > prev.score) best.set(it.factId, it);
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, top);
}

function toRecalled(r: PoolRow, score: number): Recalled {
  return { factId: r.fact_id, storyId: r.story_id, factTitle: r.fact_title, score };
}

function scoredRows(pool: PoolRow[], scores: Map<string, number>): Recalled[] {
  return pool.flatMap((r) => (scores.has(r.article_id) ? [toRecalled(r, scores.get(r.article_id)!)] : []));
}

/** A small separate context lets a single report compare with earlier selected coverage, one report per fact. */
export async function recallSelectedBackground(queryId: string, queryText: string, minScore: number, candidateFacts: number[] = [], top = 3): Promise<ReadingContext[]> {
  const pool = (await selectedReadingPool(candidateFacts)).filter(r => r.article_id !== queryId);
  const scores = await similarReports(queryId, queryText, pool, minScore);
  const picked: ReadingRow[] = [];
  const facts = new Set<number>();
  for (const r of pool.filter(r => scores.has(r.article_id)).sort((a, b) => scores.get(b.article_id)! - scores.get(a.article_id)!)) {
    if (picked.length === Math.min(top, 3)) break;
    const fact = r.fact_id === null ? null : Number(r.fact_id);
    if (fact !== null && facts.has(fact)) continue;
    if (fact !== null) facts.add(fact);
    picked.push(r);
  }
  if (!picked.length) return [];
  // Read only the saved text of the few matching reports; never fetch or extract for this comparison.
  const bodies = new Map((await sql<{ id: string; text: string | null }[]>`
    SELECT id, left(body_text, ${GROUP_BODY_CHARS}) AS text FROM articles WHERE id = ANY(${picked.map(r => r.article_id)})`
  ).map(r => [r.id, r.text]));
  return picked.map(({ article_id, revision, fact_id, ...report }) => ({ report, sourceText: bodies.get(article_id) ?? null }));
}

/**
 * What the judge sees of a candidate fact: its representative report (first-party first, else the
 * earliest), its size, and whether it started its story (rootFactOf).
 */
export async function candidateViews(recalled: Recalled[]): Promise<CandidateView[]> {
  if (recalled.length === 0) return [];
  const ids = recalled.map((r) => r.factId);
  type SelectedRow = RepresentativeRow & RepresentativeIdentity & {
    fact_id: number; title: string; summary: string | null; source: string; source_id: string; first_party: boolean; at: Date | null; publicationTime: string | null;
  };
  const [rows, selectedRows] = await Promise.all([sql<{
    fact_id: number; story_id: number; fact_title: string; subject: string | null; action: string | null; object: string | null; occurred_at: Date | null;
    title: string; summary: string | null; source: string; first_party: boolean; at: Date | null; publicationTime: string | null; members: number; root_fact_id: number;
    context_title: string | null; context_summary: string | null; context_source: string | null; context_first_party: boolean | null; context_at: Date | null; context_publication_time: string | null;
  }[]>`
    WITH representatives AS MATERIALIZED (
    SELECT DISTINCT ON (fa.fact_id) fa.fact_id, f.story_id, f.title AS fact_title, f.subject, f.action, f.object, f.occurred_at, p.article_id AS rep_article_id,
           p.title, p.summary, s.name AS source, (s.tier = 'T1') AS first_party, p.published_at AS at, a.publication_time AS "publicationTime"
    FROM fact_articles fa
    JOIN facts f ON f.id = fa.fact_id
    JOIN publications p ON p.article_id = fa.article_id
    JOIN articles a ON a.id = p.article_id
    JOIN sources s ON s.id = p.source_id
    WHERE fa.fact_id = ANY(${ids}) AND fa.role IN ('primary', 'report') AND ${groupingEvidenceCondition(sql`fa.article_id`)}
    ORDER BY fa.fact_id, (fa.role = 'primary') DESC, p.timeline_at ASC
    ), roots AS MATERIALIZED (
      SELECT stories.story_id, ${rootFactOf(sql`stories.story_id`)} AS root_fact_id
      FROM (SELECT DISTINCT story_id FROM representatives) stories
    )
    SELECT r.*, roots.root_fact_id,
           (SELECT count(*) FROM fact_articles x WHERE x.fact_id = r.fact_id AND x.role IN ('primary', 'report') AND ${groupingEvidenceCondition(sql`x.article_id`)}) AS members,
           cx.title AS context_title, cx.summary AS context_summary, cx.source AS context_source, cx.first_party AS context_first_party,
           cx.at AS context_at, cx."publicationTime" AS context_publication_time
    FROM representatives r LEFT JOIN roots USING (story_id)
    LEFT JOIN LATERAL (
      -- A fact often starts as a one-line Weibo leak and gains a press/official write-up with the
      -- patent number or filing details later. Keep the earliest primary as identity representative,
      -- and hand the judge a fuller sibling report too so identity is not judged on one vague line.
      SELECT p.title, p.summary, s.name AS source, (s.tier = 'T1') AS first_party, p.published_at AS at, a.publication_time AS "publicationTime"
      FROM fact_articles fa
      JOIN publications p ON p.article_id = fa.article_id
      JOIN articles a ON a.id = p.article_id
      JOIN sources s ON s.id = p.source_id
      WHERE fa.fact_id = r.fact_id AND p.article_id <> r.rep_article_id AND fa.role IN ('primary', 'report')
        AND ${groupingEvidenceCondition(sql`fa.article_id`)} AND coalesce(p.summary, '') <> ''
      ORDER BY (char_length(p.summary) >= 80) DESC, (s.tier = 'T1') DESC, (fa.role = 'primary') DESC, char_length(p.summary) DESC, p.timeline_at ASC
      LIMIT 1
    ) cx ON true`,
    sql<SelectedRow[]>`
      SELECT p.fact_id, p.article_id, p.title, p.summary, p.body_mode, p.score, p.timeline_at,
        s.name AS source, s.id AS source_id, (s.tier = 'T1') AS first_party, p.published_at AS at, a.publication_time AS "publicationTime",
        ${REPRESENTATIVE_COLUMNS}
      FROM publications p JOIN articles a ON a.id = p.article_id JOIN sources s ON s.id = p.source_id JOIN facts f ON f.id = p.fact_id
      WHERE p.fact_id = ANY(${ids}) AND ${seatedCondition(new Date())} AND ${ownFactEvidenceCondition()}`,
  ]);
  const byFact = new Map(rows.map((r) => [Number(r.fact_id), r]));
  return recalled.flatMap((r) => {
    const row = byFact.get(r.factId);
    if (!row) return [];
    // Identity uses the eligible reports above. For reading value show exactly the representative
    // already visible in 精选; a merely scored or still-pending report is not prior reader coverage.
    const selectedMembers = selectedRows.filter((p) => Number(p.fact_id) === r.factId);
    const selected = selectedMembers.length ? holdSeatRepresentative(selectedMembers) : null;
    return [{
      factId: r.factId,
      headline: r.headline,
      storyId: Number(row.story_id),
      factTitle: row.fact_title,
      members: Number(row.members),
      storyRoot: Number(row.root_fact_id) === r.factId,
      score: r.score,
      selected: selected !== null,
      selectedReport: selected ? { title: selected.title, summary: selected.summary, source: selected.source, firstParty: selected.first_party, at: selected.at, publicationTime: selected.publicationTime } : null,
      report: {
        title: row.title, source: row.source, firstParty: row.first_party, at: row.at, publicationTime: row.publicationTime, summary: row.summary,
        frame: { subject: row.subject, action: row.action, object: row.object, occurredAt: row.occurred_at ? beijingDate(row.occurred_at) : null },
      },
      contextReport: row.context_title ? {
        title: row.context_title, summary: row.context_summary, source: row.context_source ?? "", firstParty: row.context_first_party ?? false,
        at: row.context_at, publicationTime: row.context_publication_time,
      } : null,
    }];
  });
}

/** How far from a report a card still tells a reader the same news. A late report is compared around its own date. */
export const CARD_DAYS = 7;

export type CardRow = ReportView & { article_id: string; revision: number; source_id: string; fact_id: number | null; story_id: number | null; score: number };

/** The cards around `at`, closest first: every card a reader sees, with or without a fact (cards.ts). */
const CARD_COLUMNS = sql`p.article_id, p.revision, p.source_id, p.fact_id, f.story_id, p.title, p.summary, s.name AS source, (s.tier = 'T1') AS "firstParty",
      p.published_at AS at, a.publication_time AS "publicationTime"
    FROM publications p JOIN articles a ON a.id = p.article_id JOIN sources s ON s.id = p.source_id LEFT JOIN facts f ON f.id = p.fact_id`;

const cardOf = (c: Omit<CardRow, "score">, score: number): CardRow =>
  ({ ...c, fact_id: c.fact_id === null ? null : Number(c.fact_id), story_id: c.story_id === null ? null : Number(c.story_id), score });

/** The cards of the given sources inside one fact: grouping already found them the same news. */
export async function factCards(queryId: string, factId: number, only: string[]): Promise<CardRow[]> {
  const rows = await sql<Omit<CardRow, "score">[]>`
    SELECT ${CARD_COLUMNS} WHERE ${seatedCondition(new Date())} AND p.article_id <> ${queryId} AND p.fact_id = ${factId} AND p.source_id = ANY(${only})`;
  return rows.map((c) => cardOf(c, 1));
}

export async function recallCards(queryId: string, queryText: string, at: Date, ownFact: number | null, sources: { only?: string[] }, minScore: number, top: number): Promise<CardRow[]> {
  const pool = await sql<Omit<CardRow, "score">[]>`
    SELECT ${CARD_COLUMNS}
    WHERE ${seatedCondition(new Date())} AND p.article_id <> ${queryId}
      AND p.timeline_at BETWEEN ${new Date(at.getTime() - CARD_DAYS * 86_400_000)} AND ${new Date(at.getTime() + CARD_DAYS * 86_400_000)}
      AND (${ownFact}::bigint IS NULL OR p.fact_id IS DISTINCT FROM ${ownFact}::bigint)
      ${sources.only ? sql`AND p.source_id = ANY(${sources.only})` : sql``}`;
  const scores = await similarReports(queryId, queryText, pool, minScore);
  return pool.filter((c) => scores.has(c.article_id)).map((c) => cardOf(c, scores.get(c.article_id)!))
    .sort((x, y) => y.score - x.score).slice(0, top);
}

/** How many of its own line's cards a report is compared with (cards.ts), newest first. */
export const LINE_CARD_TOP = 6;
/** The same party's earlier statement is looked for this far back: one interview, one card. */
export const STANCE_CARD_HOURS = 72;

/** The line a report belongs to: its story, and the stories of its product (a launch split over two stories of one car). */
export interface CardLine {
  storyId: number | null;
  productKey: string | null;
}

/**
 * The cards of a report's own line in the reader's window, newest first, whatever their similarity:
 * what someone following this event has already seen. A product's price, technology or configuration is
 * the same card whoever talks about it, and its stages are told apart by the judge, not by wording.
 */
export async function lineCards(queryId: string, line: CardLine, ownFact: number | null, at: Date): Promise<CardRow[]> {
  if (line.storyId === null && line.productKey === null) return [];
  const rows = await sql<Omit<CardRow, "score">[]>`
    SELECT ${CARD_COLUMNS}
    WHERE ${seatedCondition(new Date())} AND p.article_id <> ${queryId}
      AND p.timeline_at BETWEEN ${new Date(at.getTime() - CARD_DAYS * 86_400_000)} AND ${new Date(at.getTime() + CARD_DAYS * 86_400_000)}
      AND (${line.storyId}::bigint IS NULL OR f.story_id = ${line.storyId}::bigint
        OR (${line.productKey}::text IS NOT NULL AND f.story_id IN (SELECT st.id FROM stories st WHERE st.product_key = ${line.productKey}::text AND st.merged_into IS NULL)))
      AND (${ownFact}::bigint IS NULL OR p.fact_id IS DISTINCT FROM ${ownFact}::bigint)
    ORDER BY p.timeline_at DESC, p.article_id LIMIT ${LINE_CARD_TOP}`;
  return rows.map((c) => cardOf(c, 1));
}

/**
 * The cards a statement may join: those most like it among the cards of the days before it, wherever
 * they hang. The topics of one person's statements differ; what they share is the speaker, so this bar is
 * far below the same-news recall (cards.ts), most like first.
 */
export async function stanceCards(queryId: string, queryText: string, at: Date, ownFact: number | null, minScore: number, top: number): Promise<CardRow[]> {
  const pool = await sql<Omit<CardRow, "score">[]>`
    SELECT ${CARD_COLUMNS}
    WHERE ${seatedCondition(new Date())} AND p.article_id <> ${queryId}
      AND p.timeline_at BETWEEN ${new Date(at.getTime() - STANCE_CARD_HOURS * 3_600_000)} AND now()
      AND (${ownFact}::bigint IS NULL OR p.fact_id IS DISTINCT FROM ${ownFact}::bigint)`;
  const scores = await similarReports(queryId, queryText, pool, minScore);
  return pool.filter((c) => scores.has(c.article_id)).map((c) => cardOf(c, scores.get(c.article_id)!))
    .sort((x, y) => y.score - x.score).slice(0, top);
}

export type SweptCard = CardRow & { product_key: string | null; fact_began: Date };

/**
 * Every card with a fact in a live story whose report is from the last `days` days, with its story's
 * product: what the card sweep (cardSweep.ts) reads. Ordered by when each fact began, its first report:
 * the report facing a card changes as reports arrive (a 28-report conclusion faced by a later report
 * read as younger than a one-report roundup of it, 12-21), the fact's place in time does not.
 */
export async function recentCards(days: number): Promise<SweptCard[]> {
  const rows = await sql<(Omit<CardRow, "score"> & { product_key: string | null; fact_began: Date })[]>`
    SELECT st.product_key, f.created_at AS fact_began, ${CARD_COLUMNS} JOIN stories st ON st.id = f.story_id
    WHERE ${seatedCondition(new Date())} AND p.fact_id IS NOT NULL AND st.merged_into IS NULL AND p.timeline_at > now() - make_interval(days => ${days})
    ORDER BY f.created_at DESC, p.article_id`;
  return rows.map((c) => ({ ...cardOf(c, 1), product_key: c.product_key, fact_began: c.fact_began }));
}

/** The live fact another report of the same page, or the X post this one replies to or quotes, belongs to. */
export async function relatedPosts(a: { id: string; url: string; x_post: { replyTo?: string | null; quoted?: { url?: string } | null } | null }): Promise<{ sameUrl: PoolRow | null; referenced: PoolRow[] }> {
  const [sameUrl] = await sql<PoolRow[]>`
    SELECT fa.article_id, fa.fact_id, f.story_id, f.title AS fact_title
    FROM articles b JOIN fact_articles fa ON fa.article_id = b.id AND fa.role IN ('primary', 'report')
    JOIN facts f ON f.id = fa.fact_id JOIN stories st ON st.id = f.story_id AND st.merged_into IS NULL
    WHERE b.url = ${a.url} AND b.id <> ${a.id} AND ${groupingEvidenceCondition(sql`fa.article_id`)} ORDER BY fa.created_at LIMIT 1`;
  const ids = [a.x_post?.replyTo ?? null, a.x_post?.quoted?.url ? (/\/status\/(\d+)/.exec(a.x_post.quoted.url)?.[1] ?? null) : null].filter((x): x is string => !!x);
  const referenced = ids.length
    ? await sql<PoolRow[]>`
        SELECT fa.article_id, fa.fact_id, f.story_id, f.title AS fact_title
        FROM articles b JOIN fact_articles fa ON fa.article_id = b.id AND fa.role IN ('primary', 'report')
        JOIN facts f ON f.id = fa.fact_id JOIN stories st ON st.id = f.story_id AND st.merged_into IS NULL
        WHERE b.identity_key = ANY(${ids.map((id) => `x:${id}`)}) AND b.id <> ${a.id} AND ${groupingEvidenceCondition(sql`fa.article_id`)}`
    : [];
  return { sameUrl: sameUrl ?? null, referenced };
}
