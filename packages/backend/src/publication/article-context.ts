import type { SiteItemDetail } from "@aihot/contracts/site";
import { purchaseTerms } from "@aihot/industry/purchase-terms";
import { sql } from "../db.ts";
import { detailFactsHash } from "../editorial/detail-facts.ts";
import { publicSourceName } from "./rules.ts";
import { listedCondition, ownFactEvidenceCondition } from "./scope.ts";

type Term = NonNullable<SiteItemDetail["purchaseTerms"]>[number];

interface DetailInput {
  source_title: string;
  body_text: string | null;
  url: string;
  published_at: Date | null;
  publication_time: string | null;
  fact_lines: unknown;
  fact_hash: string | null;
}

export function currentDetailFacts(row: DetailInput) {
  const facts = row.fact_lines;
  if (!row.body_text || !row.fact_hash || !Array.isArray(facts) || !facts.length || facts.length > 3 ||
      !facts.every(line => typeof line === "string" && line.length >= 8 && line.length <= 56)) return;
  const hash = detailFactsHash({
    title: row.source_title, bodyText: row.body_text, url: row.url,
    publishedAt: row.published_at, publicationTime: row.publication_time,
  }, facts);
  if (hash === row.fact_hash) return facts as string[];
}

// 只读当次发布所依据的同一修订。人工改写后，不从旧分析恢复被删的限定或数字。
export const matchesPublishedCopy = sql`
  an.article_id = p.article_id AND an.input_revision = a.revision
  AND a.source_id = p.source_id AND a.published_at IS NOT DISTINCT FROM p.published_at AND a.url = p.url
  AND an.title_zh = p.title AND an.summary_zh = p.summary AND (p.reason IS NULL OR an.reason_zh = p.reason)
  AND a.body_status = 'ok' AND p.channel = 'news' AND NOT p.suppress_original
  AND NOT EXISTS (SELECT 1 FROM editorial_overrides o WHERE o.article_id = p.article_id
    AND (o.fields ?| ARRAY['title','summary','reason','suppressOriginal'] OR o.fields->'publicCorrections'->0 IS NOT NULL))`;

/** 权益直接来自同一事实的可用报道，不依赖综述选了哪些稿、是否改写或省略。 */
export async function reportedTerms(factId: number, now: Date) {
  const rows = await sql<{ name: string; url: string; published_at: Date; quotes: string[] }[]>`
    SELECT s.name, p.url, p.published_at, ARRAY(
      SELECT c->>'quote' FROM jsonb_array_elements(CASE WHEN jsonb_typeof(an.output->'fact'->'conditions') = 'array'
        THEN an.output->'fact'->'conditions' ELSE '[]'::jsonb END) c
      WHERE length(c->>'quote') BETWEEN 8 AND 400 AND c->>'quote' ~ '订金|定金|免息|0息|零息'
        AND strpos(regexp_replace(a.body_text, '[[:space:]]+', ' ', 'g'), c->>'quote') > 0
    ) AS quotes
    FROM publications p JOIN articles a ON a.id = p.article_id JOIN analyses an ON an.id = p.analysis_id
    JOIN sources s ON s.id = p.source_id
    WHERE p.fact_id = ${factId} AND p.published_at IS NOT NULL AND ${listedCondition(now)}
      AND ${ownFactEvidenceCondition()} AND ${matchesPublishedCopy}
    ORDER BY (s.tier = 'T1') DESC, p.published_at DESC, p.article_id`;
  const deposits = new Map<string, Term>(), choices = new Map<string, Term>();
  for (const r of rows) {
    if (!r.quotes.length || !/^https?:\/\//i.test(r.url)) continue;
    const terms = purchaseTerms(r.quotes);
    const source = { name: publicSourceName(r.name), url: r.url, publishedAt: r.published_at.toISOString() };
    for (const [group, labels] of [[deposits, terms.deposits], [choices, terms.choices]] as const) {
      for (const text of labels) {
        const entry = group.get(text) ?? { text, sources: [] };
        if (entry.sources.length < 3 && !entry.sources.some(s => s.name === source.name)) entry.sources.push(source);
        group.set(text, entry);
      }
    }
  }
  return [...deposits.values(), ...choices.values()];
}
