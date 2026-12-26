// Publication rules. Each rule is defined once here and used by every exit.
import { SELECTION } from "@aihot/industry/selection";
import { serverModules, type ServerModule } from '../modules.ts';
import { subjectMismatch } from '../editorial/vocabulary.ts';

// Build the membership index once per installed module list, including when tests switch lists.
const independentByModules = new WeakMap<readonly ServerModule[], Set<string>>();

function independentSourceIds() {
  const modules = serverModules();
  let ids = independentByModules.get(modules);
  if (!ids) {
    ids = new Set(modules.flatMap((m) => m.independentSelectedSources ?? []));
    independentByModules.set(modules, ids);
  }
  return ids;
}

/** Presentation exceptions never alter scoring, selection eligibility or fact membership. */
export function independentSelectedSources(): string[] {
  return [...independentSourceIds()];
}

export function isIndependentSelectedSource(sourceId: string): boolean {
  return independentSourceIds().has(sourceId);
}

/** The independent source a source echoes: the same author, whose post on the same news gives way to the article. */
export function independentOfEcho(sourceId: string): string | null {
  for (const m of serverModules()) if (m.independentSelectedEchoes?.[sourceId]) return m.independentSelectedEchoes[sourceId]!;
  return null;
}

export function echoesOfIndependent(sourceId: string): string[] {
  return serverModules().flatMap((m) => Object.entries(m.independentSelectedEchoes ?? {}).filter(([, of]) => of === sourceId).map(([echo]) => echo));
}

export interface SourceFacts {
  id: string;
  name: string;
  kind: string;
  tier: string;
  participation_mode: string;
  site_fulltext: boolean;
  syndicate_fulltext: boolean;
}

export function channelOf(sourceId: string, sourceKind: string, hasXPost: boolean): "x" | "weibo" | "news" {
  if (sourceId.startsWith("weibo-") || sourceId.startsWith("weibopage-")) return "weibo";
  return sourceKind === "x_search" || hasXPost ? "x" : "news";
}

/** A Weibo account can post several updates on one fact; its latest report gets the account's seat. */
export function latestWeiboBySource<T extends { source_id: string; article_id: string; timeline_at: Date; score: number | null }>(reports: T[]): Map<string, T> {
  const latest = new Map<string, T>();
  for (const report of reports) {
    const current = latest.get(report.source_id);
    const priority = current && (report.timeline_at.getTime() - current.timeline_at.getTime()
      || (report.score ?? -Infinity) - (current.score ?? -Infinity)
      || current.article_id.localeCompare(report.article_id));
    if (priority === undefined || priority > 0) latest.set(report.source_id, report);
  }
  return latest;
}

/** One happening, one card, and the press owns the story: Weibo is the first-to-report channel and
 * traditional media the deep, complete one (站长 2026-12-01). Same-fact press folds Weibo at any time;
 * across the story, a Weibo post folds only when the press reported EARLIER than the post (storyPress
 * is per row) — a post that scooped the press keeps its seat, and a later media development takes its
 * own fact's card. Independent sources are untouched — except a cross-subject one (12-05 余岳峰案：
 * 神龙高管转述特斯拉 FSD，subjectMismatch 判负后与普通转述帖一样折叠，不豁免)。
 * 权威名单里的微博不独立成卡，只保留参与同一张卡竞争的资格；转述与信息更全仍由代表排序裁决。 */

export function seatCandidates<T extends { channel: string; source_id: string; storyPress?: boolean; fact_subject?: string | null; source_name?: string | null }>(rows: T[]): T[] {
  const sameFactPress = rows.some((row) => row.channel !== "weibo");
  return rows.filter((row) => row.channel !== "weibo"
    || (isIndependentSelectedSource(row.source_id) && !subjectMismatch(row))
    || (SELECTION.authoritySources as readonly string[]).includes(row.source_id)
    || (!sameFactPress && !row.storyPress));
}

/** Public pool (/all): editorial sources, AI relevant, with usable copy or an original post. */
export function isPoolEligible(input: {
  participationMode: string;
  relevance: string | null;
  title: string | null;
  summary: string | null;
  originalPost?: boolean;
}): boolean {
  return input.participationMode === "editorial" && input.relevance === "pass" && !!input.title && (!!input.summary || input.originalPost === true);
}

/**
 * Item detail page (and its Markdown export): every unwithdrawn item from an editorial source has one,
 * with or without a Chinese summary (noindex unless indexable). hot_signal material is heat evidence
 * only and has none. A paused source keeps its pages.
 * publish.ts projects blocked relevance as withdrawn by default. This rule reads the projected visibility.
 */
export function hasItemPage(p: { visibility: string; sourceMode: string }): boolean {
  return p.visibility !== "withdrawn" && p.sourceMode === "editorial";
}

/** Selected: pool eligible, judged selected, and the source tier may enter the selection. */
export function isSelectable(eligible: boolean, judgedSelected: boolean | null, tier: string): boolean {
  return eligible && judgedSelected === true && tier !== "EXCLUDE_MP";
}

/**
 * Site full text: the source licence allows showing it and we have confirmed body text.
 * WeChat and paywalled content never get it just because it was fetchable (source flag false).
 */
export function bodyModeOf(source: SourceFacts, bodyStatus: string, hasBody: boolean): "full" | "summary" {
  return source.site_fulltext && bodyStatus === "ok" && hasBody ? "full" : "summary";
}

/** Full-RSS redistribution whitelist: only sources that explicitly allow it. */
export function mayRedistribute(source: SourceFacts, bodyMode: "full" | "summary"): boolean {
  return source.syndicate_fulltext && bodyMode === "full";
}

/**
 * Detail pages are noindex by default. Selected items are indexed automatically; an editor
 * can mark any other public page for indexing, or exclude a page, which then stays out.
 */
export function isIndexable(p: { visibility: string; sourceMode: string; hasSummary: boolean; selected: boolean; seoIndexedAt: Date | null; seoExcludedAt: Date | null }): boolean {
  return p.visibility === "public" && hasItemPage(p) && p.hasSummary && p.seoExcludedAt === null && (p.selected || p.seoIndexedAt !== null);
}

/** Display tags exclude internal entity markers. */
export function displayTags(tags: string[]): string[] {
  return tags.filter((t) => !t.startsWith("entity:"));
}

/**
 * The source name readers see. Admin names carry notes for editors in full-width brackets: the channel,
 * what a feed keeps, a person's role or why the account is followed (「OpenAI：官网动态（RSS · 排除企业/客户案例）」,
 * 「某媒体（热点 RSS）」, 「X：Clément Delangue（Hugging Face CEO） (@ClementDelangue)」). Readers get the name
 * without them, and an X account its display name (its handle when the name is only a note). Every
 * exit people read uses this, and search matches it; JSON fields keep the stored name, which programs
 * may match.
 */
export function publicSourceName(name: string): string {
  let bare = name;
  while (/（[^（）]*）/.test(bare)) bare = bare.replace(/（[^（）]*）/g, " ");
  const x = /^X[:：]\s*(.*?)\s*(?:\(@[^)]*\))?\s*$/.exec(bare);
  return (x ? x[1]! : bare).replace(/\s+/g, " ").trim() || /@\w+/.exec(name)?.[0] || name.trim();
}
