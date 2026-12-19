// Share images only need public title/summary metadata. Keep the same page visibility rule without
// loading bodies, translations, related stories or signed media that never appear on these cards.
import { CATEGORY_LABELS, type CategoryKey } from '@aihot/contracts/taxonomy';
import type { ReaderPreview } from '@aihot/contracts/reader';
import type { ReportDetail } from '@aihot/contracts/site';
import { beijingDate } from '@aihot/contracts/time';
import { EDITION_WHEN, ITEM_COPY, withSubject } from '@aihot/site';
import type { OgCard } from '../media/og.ts';
import type { PosterHeadline } from '../media/poster.ts';
import { sql } from '../db.ts';
import { dailyUrl } from './links.ts';
import { hasItemPage, publicSourceName } from './rules.ts';
import { seatedCondition } from './scope.ts';

/** Read the issue as published. Its highlights also appear in the sections, sometimes under a different title. */
export function dailyPoster(report: ReportDetail) {
  const entries = report.sections.flatMap((s) => s.items);
  const lead = report.leadItemId ? entries.find((c) => c.available && c.itemId === report.leadItemId) : null;
  const title = report.lead?.title ?? lead?.title ?? report.title;
  const headlineKey = (s: string) => s.replace(/\s+/gu, '').replace(/[。.]$/u, '').toLowerCase();
  const seenTitles = new Set([headlineKey(title)]);
  const seenStories = new Set<string>();
  const seenItems = new Set<string>();
  if (lead) {
    seenTitles.add(headlineKey(lead.title));
    if (lead.storyId) seenStories.add(lead.storyId);
    if (lead.itemId) seenItems.add(lead.itemId);
  }
  const headlines: PosterHeadline[] = [];
  for (const c of [...report.highlights, ...entries, ...report.flashes]) {
    if (!c.available || (c.storyId && seenStories.has(c.storyId)) || (c.itemId && seenItems.has(c.itemId))) continue;
    const key = headlineKey(c.title);
    if (!key || seenTitles.has(key)) continue;
    seenTitles.add(key);
    if (c.itemId) seenItems.add(c.itemId);
    if (c.storyId) seenStories.add(c.storyId);
    headlines.push({ title: c.title, summary: c.summary && headlineKey(c.summary) !== key ? c.summary : null });
    if (headlines.length === 4) break;
  }
  return {
    url: dailyUrl(report.key),
    kicker: withSubject('日报'),
    issueNumber: report.issueNumber,
    date: report.key,
    title,
    summary: report.lead?.leadParagraph || lead?.summary || null,
    headlines,
    hint: `${EDITION_WHEN.daily} 更新`,
  };
}

/** Recent home selections, with one card per selection slot. */
export async function loadLandingSamples(now = new Date()): Promise<ReaderPreview[]> {
  const rows = await sql<{ title: string; summary: string | null; source_name: string; timeline_at: Date }[]>`
    SELECT p.title, p.summary, s.name AS source_name, p.timeline_at
    FROM publications p JOIN sources s ON s.id = p.source_id
    WHERE ${seatedCondition(now)}
    ORDER BY p.sort_at DESC, p.article_id DESC LIMIT 2`;
  return rows.map(row => ({ title: row.title, summary: row.summary, source: publicSourceName(row.source_name), published_at: row.timeline_at.toISOString() }));
}

export async function loadItemShare(id: string) {
  const [row] = await sql<{
    id: string; title: string; summary: string | null; category: CategoryKey | null; selected: boolean;
    has_body: boolean; score: number | null; reason: string | null; timeline_at: Date; source_name: string; source_mode: string; visibility: string;
  }[]>`SELECT p.article_id AS id, p.title, p.summary, p.category, p.selected, p.score, p.timeline_at,
      CASE WHEN ${seatedCondition(new Date())} THEN p.reason END AS reason,
      s.name AS source_name, s.participation_mode AS source_mode, p.visibility,
      (p.body_mode = 'full' AND s.site_fulltext AND p.channel <> 'x' AND EXISTS (
        SELECT 1 FROM articles a WHERE a.id = p.article_id AND a.body_html IS NOT NULL AND a.body_html <> ''
      )) AS has_body
    FROM publications p JOIN sources s ON s.id = p.source_id WHERE p.article_id = ${id}`;
  if (!row || !hasItemPage({ visibility: row.visibility, sourceMode: row.source_mode })) return null;
  const summaryOnly = row.visibility === 'summary-only';
  // A translation may be partial, stale or absent. Only promise what this public page can show.
  const hint = !summaryOnly && row.has_body ? "查看正文与原文链接" : row.summary ? "查看摘要与原文链接" : "查看报道来源";
  return { id: row.id, hint, title: row.title, summary: row.summary, reason: row.reason, category: summaryOnly ? null : row.category, selected: !summaryOnly && row.selected,
    score: summaryOnly || row.score === null ? null : Math.round(Number(row.score)), timelineAt: row.timeline_at.toISOString(),
    source: { name: publicSourceName(row.source_name) } };
}

/** The article card used by both HTTP responses and preparation before publishing a link. */
export async function loadItemOgCard(id: string): Promise<OgCard | null> {
  const item = await loadItemShare(id);
  if (!item) return null;
  return {
    kicker: item.category ? CATEGORY_LABELS[item.category] : withSubject('动态'),
    title: item.title,
    subtitle: item.summary,
    meta: `含 AI 生成内容 · ${item.source.name} · ${beijingDate(item.timelineAt)}`,
    badge: item.selected && item.score !== null && ITEM_COPY.showScore ? { value: String(Math.round(item.score)), label: '精选评分' } : null,
  };
}
