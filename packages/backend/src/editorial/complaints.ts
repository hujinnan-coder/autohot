import { complaintGroupKey, complaintSignalKey, complaintText } from "@aihot/industry/collection";
import { sql } from "../db.ts";
import type { AnalyzeInputArticle } from "./input.ts";

const sourceId = "web-12365auto-tousu";
const ticket = (url: string) => /^https:\/\/www\.12365auto\.com\/zlts\/\d{8}\/(\d+)\.shtml$/.exec(url)?.[1];

interface ComplaintPlan {
  key: string;
  mode: "single" | "duplicate" | "cluster" | "signal";
  count: number;
  members: { id: string; revision: number }[];
}

// A complaint number is a filing, not a distinct owner or a confirmed defect.
// Only the scores see the concentration signal. The writer and fact extractor
// must be able to substantiate every claim from this article alone.
export function complaintContext(plan: ComplaintPlan): string | undefined {
  if (plan.count < 3 || plan.mode === "duplicate") return;
  return `【仅供评分的站内统计】近7天本站收录同平台、同车型同类故障投诉共${plan.count}单（含本条，按投诉编号去重）。仅评估线索集中程度，不能据此认定独立车主数、故障率或已证实的缺陷。`;
}

export async function prepareComplaint(a: AnalyzeInputArticle, automatic: boolean): Promise<ComplaintPlan | undefined> {
  if (a.source.id !== sourceId || a.source.kind !== "web_list" || !a.bodyText || a.bodyStatus !== "ok") return;
  a.bodyText = complaintText(a.bodyText);
  const number = ticket(a.url);
  if (!automatic || !number || !a.discoveredAt || !a.publishedAt || a.discoveredAt < a.publishedAt
      || a.discoveredAt.getTime() - a.publishedAt.getTime() > 7 * 86_400_000) return;
  const discoveredAt = a.discoveredAt;
  const input = { sourceId, title: a.title, bodyText: a.bodyText, excerpt: a.excerpt };
  const routine = complaintGroupKey(input);
  const key = routine ?? complaintSignalKey(input);
  if (!key) return;

  // Freeze this revision's evidence before the first paid step. A delayed retry
  // must use the same scoring input even if another page has since been extracted.
  return sql.begin(async tx => {
    const [current] = await tx<{ saved: ComplaintPlan | null; passed: boolean }[]>`
      SELECT raw->'complaintPlan' AS saved,
        EXISTS (SELECT 1 FROM analyses WHERE article_id = a.id AND relevance = 'pass') AS passed
      FROM articles a
      WHERE a.id = ${a.id} AND a.revision = ${a.revision} AND NOT a.backfill AND a.processing_attempt_tag IS NULL
        AND (a.raw IS NULL OR jsonb_typeof(a.raw) = 'object')
        AND NOT EXISTS (SELECT 1 FROM editorial_overrides WHERE article_id = a.id)
      FOR UPDATE`;
    if (!current) return;
    const saved = current.saved;
    if (saved?.key === key && saved.members?.[0]?.id === a.id && saved.members[0].revision === a.revision
        && saved.count === saved.members.length && !(current.passed && saved.mode === "duplicate")) return saved;
    // Re-extraction can queue an unchanged article without an explicit attempt tag.
    // Never replace its existing approval with a rule that hides it.
    if (current.passed) return;

    const prior = await tx<{
      id: string; revision: number; url: string; title: string; excerpt: string | null; body_text: string;
      assessed: boolean; selected: boolean;
    }[]>`
      SELECT p.id, p.revision, p.url, p.title, p.excerpt, p.body_text, n.selected,
        n.origin = 'model' AND n.relevance = 'pass' AND n.score IS NOT NULL AND NOT n.selected
          AND NOT (n.output ?| array['review','withdrawn','suppressOriginal','scoreRefused','understandRefused']) AS assessed
      FROM articles p
      LEFT JOIN LATERAL (SELECT origin, relevance, selected, score, output FROM analyses
        WHERE article_id = p.id AND input_revision = p.revision ORDER BY id DESC LIMIT 1) n ON true
      WHERE p.source_id = ${sourceId} AND NOT p.backfill AND p.body_status = 'ok' AND p.body_text IS NOT NULL
        AND p.discovered_at >= ${discoveredAt}::timestamptz - interval '7 days'
        AND (p.discovered_at, p.id) < (${discoveredAt}, ${a.id})
        AND p.published_at BETWEEN ${discoveredAt}::timestamptz - interval '7 days' AND ${discoveredAt}
        AND left(p.title, 1) = left(${a.title}, 1) AND p.processing_attempt_tag IS NULL
        AND NOT EXISTS (SELECT 1 FROM editorial_overrides WHERE article_id = p.id)
      ORDER BY p.discovered_at, p.id`;
    const seen = new Set([number]);
    const members = [{ id: a.id, revision: a.revision }];
    let assessed = false, selected = false;
    const classify = routine ? complaintGroupKey : complaintSignalKey;
    for (const p of prior) {
      const other = ticket(p.url);
      if (!other || seen.has(other) || classify({ sourceId, title: p.title, excerpt: p.excerpt, bodyText: p.body_text }) !== key) continue;
      seen.add(other);
      members.push({ id: p.id, revision: p.revision });
      assessed ||= p.assessed;
      selected ||= p.selected;
    }
    const count = members.length;
    // Reassess at 3, 6, 12, ... and always when no representative has been scored.
    const milestone = count >= 3 && Number.isInteger(Math.log2(count / 3));
    const mode = !routine ? "signal" : milestone ? "cluster" : assessed && !selected ? "duplicate" : "single";
    const plan: ComplaintPlan = { key, mode, count, members };
    await tx`UPDATE articles SET raw = coalesce(raw, '{}'::jsonb) || ${tx.json({ complaintPlan: plan } as never)} WHERE id = ${a.id}`;
    return plan;
  });
}
