// The labeling queue and the owner's labels. The queue is every article the score model judged (its latest
// analysis, past the prefilter), the ones closest to their threshold first: the hard cases calibration needs.
// The model's score stays out of the queue so it does not lead the label; a labeled item shows it beside.
import { z } from "zod";
import { sql } from "@aihot/backend/db";
import { loadAnalyzeInput } from "@aihot/backend/editorial/input";
import { CATEGORY_TAGS } from "@aihot/industry/taxonomy";
import { BANDS, DECISIONS, VALUES, type Band, type Decision, type LabelingItem, type LabelingPage, type Value } from "../types.ts";

const PAGE = 20;

interface Row {
  article_id: string;
  score: string | null;
  scores: number[] | null;
  selected: boolean | null;
  threshold: number | null;
  category: string | null;
  title_zh: string | null;
  summary_zh: string | null;
  title: string;
  url: string;
  excerpt: string | null;
  published_at: Date | null;
  source_name: string;
  tier: string;
  decision: Decision | null;
  value: Value | null;
  note: string | null;
  labeled_at: Date | null;
}

/** Unlabeled items need a judgement of the current revision. For new labels, show the analysis
 * that the owner judged. A legacy label lacks that reference, so never attach a current verdict to it. */
function scored() {
  return sql<Row[]>`
    SELECT ar.id AS article_id, l.score, l.output->'scores' AS scores, l.selected,
           (l.output->>'threshold')::int AS threshold, coalesce(m.category, l.category) AS category, l.title_zh, l.summary_zh,
           coalesce(m.material->>'title', ar.title) AS title, coalesce(m.material->>'url', ar.url) AS url,
           CASE WHEN m.article_id IS NULL THEN ar.excerpt ELSE left(coalesce(m.material->>'excerpt',m.material->>'bodyOriginal'),300) END AS excerpt,
           CASE WHEN m.article_id IS NULL THEN ar.published_at ELSE (m.material->>'publishedAt')::timestamptz END AS published_at,
           coalesce(m.material->>'sourceName', s.name) AS source_name, coalesce(m.source_facts->>'sourceTier',s.tier) AS tier,
           m.decision, m.value, m.note, m.labeled_at
      FROM articles ar
      JOIN sources s ON s.id = ar.source_id
      LEFT JOIN labeling_marks m ON m.article_id = ar.id
      LEFT JOIN LATERAL (
        SELECT score, output, selected, category, title_zh, summary_zh, relevance
        FROM analyses WHERE article_id = ar.id AND
          CASE WHEN m.article_id IS NULL THEN input_revision = ar.revision ELSE id = (m.material->>'analysisId')::bigint END
        ORDER BY id DESC LIMIT 1
      ) l ON true
     WHERE coalesce(ar.published_at, ar.discovered_at) BETWEEN now() - interval '48 hours' AND now()
       AND (m.article_id IS NOT NULL OR (l.relevance <> 'block' AND l.score IS NOT NULL))`;
}

const bandOf = (score: number): Band => (score >= BANDS.high[0] ? "high" : score >= BANDS.mid[0] ? "mid" : "low");

function item(r: Row): LabelingItem {
  const labeled = r.decision !== null;
  return {
    articleId: r.article_id,
    title: r.title_zh || r.title,
    originalTitle: r.title_zh && r.title_zh !== r.title ? r.title : null,
    summary: r.summary_zh || r.excerpt?.slice(0, 300) || null,
    url: r.url,
    sourceName: r.source_name,
    tier: r.tier,
    category: r.category,
    publishedAt: r.published_at?.toISOString() ?? null,
    score: labeled && r.score !== null ? Number(r.score) : null,
    threshold: labeled ? r.threshold : null,
    selected: labeled ? r.selected : null,
    mark: labeled ? { decision: r.decision!, value: r.value, note: r.note, labeledAt: r.labeled_at!.toISOString() } : null,
  };
}

function matchesReview(r: Row, review?: string): boolean {
  if (review === "conflict") return r.selected !== null && (
    (r.threshold !== null && (Number(r.score) >= r.threshold) !== r.selected)
    || (r.decision === "select" || r.decision === "reject") && (r.decision === "select") !== r.selected
  );
  if (review === "miss") return r.selected === false && (r.decision === "select" ||
    r.threshold !== null && Array.isArray(r.scores) && r.scores.some(score => score >= r.threshold!));
  if (review === "border") return r.threshold !== null && (Number(r.score) === r.threshold ||
    Array.isArray(r.scores) && r.scores.some(score => score < r.threshold!) && r.scores.some(score => score >= r.threshold!));
  return true;
}

export async function labelingPage(query: { view?: string; band?: string; source?: string; page?: string; review?: string }, csrf: string): Promise<LabelingPage> {
  const view = query.view === "done" ? "done" : "todo";
  const band = query.band && Object.hasOwn(BANDS, query.band) ? (query.band as Band) : null;
  const requestedPage = Math.max(1, Number(query.page) || 1);
  const rows = (await scored()).filter(r => matchesReview(r, query.review));
  const todo = rows.filter((r) => r.decision === null);
  const done = rows.filter((r) => r.decision !== null);
  const bands = { high: 0, mid: 0, low: 0 };
  const queue = view === "todo" ? todo : done;
  const sourceCounts = Object.create(null) as Record<string, number>;
  for (const r of queue) {
    if (r.score !== null) bands[bandOf(Number(r.score))]++;
    sourceCounts[r.source_name] = (sourceCounts[r.source_name] ?? 0) + 1;
  }
  const sources = Object.keys(sourceCounts).sort((a, b) => sourceCounts[b] - sourceCounts[a] || a.localeCompare(b));
  const list = queue.filter((r) => (!band || r.score !== null && bandOf(Number(r.score)) === band) && (!query.source || r.source_name === query.source));
  if (view === "todo") list.sort((a, b) => distance(a) - distance(b) || a.article_id.localeCompare(b.article_id));
  else list.sort((a, b) => b.labeled_at!.getTime() - a.labeled_at!.getTime());
  const counts = {
    todo: todo.length,
    done: done.length,
    select: done.filter((r) => r.decision === "select").length,
    reject: done.filter((r) => r.decision === "reject").length,
    either: done.filter((r) => r.decision === "either").length,
    bands,
  };
  const page = query.source ? Math.min(requestedPage, Math.max(1, Math.ceil(list.length / PAGE))) : requestedPage;
  const slice = list.slice((page - 1) * PAGE, page * PAGE);
  return { csrf, view, band, counts, sources, sourceCounts, items: slice.map(item), page, hasMore: list.length > page * PAGE };
}

/** Distance of the score from its source's threshold at the time; sources without one go last. */
function distance(r: Row): number {
  return r.threshold === null ? 1000 : Math.abs(Number(r.score) - r.threshold);
}

const MarkInput = z.object({
  decision: z.enum(DECISIONS),
  value: z.enum(VALUES).nullable().optional(),
  note: z.string().trim().max(500).nullable().optional(),
});

/** A relabel changes only the judgement. A historical snapshot must never inherit today's tags or text. */
export async function markArticle(articleId: string, input: unknown, actor: string): Promise<boolean> {
  const mark = MarkInput.parse(input);
  return sql.begin("isolation level repeatable read", async tx => {
    const existing = await tx`UPDATE labeling_marks SET decision=${mark.decision}, value=${mark.value ?? null},
      note=${mark.note || null}, labeled_by=${actor}, labeled_at=now() WHERE article_id=${articleId}`;
    if (existing.count) return true;
    const [row] = await tx<{ analysis_id: string; language: string | null; category: string | null; item_type: string | null; tags: string[] }[]>`
      SELECT latest.id::text AS analysis_id, ar.language, latest.category, latest.output->>'itemType' AS item_type, latest.tags
      FROM articles ar JOIN LATERAL (
        SELECT id, category, output, tags, relevance, score FROM analyses
        WHERE article_id = ar.id AND input_revision = ar.revision ORDER BY id DESC LIMIT 1
      ) latest ON true
      WHERE ar.id = ${articleId} AND latest.relevance <> 'block' AND latest.score IS NOT NULL`;
    if (!row) return false;
    const a = await loadAnalyzeInput(articleId, tx);
    if (!a) return false;
    // Preserve the prefilter's media counts and quotation, never signed media addresses or raw provider data.
    const post = a.xPost;
    const material = {
      analysisId: row.analysis_id, revision: a.revision, title: a.title, originalTitle: null, url: a.url, author: a.author,
      publishedAt: a.publishedAt?.toISOString() ?? null, publicationTime: a.publicationTime,
      sourceName: a.source.name, bodyZh: null, bodyOriginal: a.bodyText, bodyStatus: a.bodyStatus, excerpt: a.excerpt,
      mediaKinds: (post?.media ?? a.media).map((m: { kind?: string }) => m.kind ?? ""),
      xPost: post ? {
        text: post.text ?? "", handle: post.handle ?? "", authorName: post.authorName ?? "",
        quoted: post.quoted?.text ? { text: post.quoted.text, handle: post.quoted.handle ?? "" } : null,
      } : null,
      contentType: row.item_type, eventType: row.tags.find(tag => CATEGORY_TAGS.some(t => t === tag)) ?? null,
    };
    const sourceFacts = {
      sourceKind: a.source.kind, sourceTier: a.source.tier, firstParty: a.source.firstParty, language: row.language,
      tags: a.source.tags, selectionClass: a.source.selectionClass, fetchesBody: a.source.fetchesBody,
    };
    await tx`
      INSERT INTO labeling_marks (article_id, decision, value, note, category, material, source_facts, labeled_by)
      VALUES (${articleId}, ${mark.decision}, ${mark.value ?? null}, ${mark.note || null}, ${row.category}, ${tx.json(material)}, ${tx.json(sourceFacts)}, ${actor})`;
    return true;
  });
}

export async function unmarkArticle(articleId: string): Promise<boolean> {
  const rows = await sql`DELETE FROM labeling_marks WHERE article_id = ${articleId} RETURNING article_id`;
  return rows.length > 0;
}

/** Every label as a line of the eval's gold set; one in five goes to the holdout, by article id. */
export async function goldLines(): Promise<string[]> {
  const rows = await sql<{ article_id: string; decision: string; value: string | null; category: string | null; material: { eventType?: string; contentType?: string }; source_facts: unknown }[]>`
    SELECT article_id, decision, value, category, material - 'analysisId' AS material, source_facts FROM labeling_marks ORDER BY labeled_at, article_id`;
  return rows.map((r) => JSON.stringify({
    caseId: r.article_id,
    material: r.material,
    sourceFacts: r.source_facts,
    samplingContext: { benchmarkSplit: holdout(r.article_id) ? "holdout" : "development", samplingStratum: r.category ?? "unknown",
      eventType: r.material.eventType, contentType: r.material.contentType },
    // `value` (决策价值 / 话题价值) is for the morning and evening editions; the selection eval reads only the decision.
    gold: { decision: r.decision, ...(r.value ? { value: r.value } : {}) },
  }));
}

function holdout(id: string): boolean {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % 5 === 0;
}
