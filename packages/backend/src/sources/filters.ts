// Source-list admission rules shared by collection and the administrator's preview.
import { isNewsRoundup } from "@aihot/industry/roundups";
import { keepXPost } from "@aihot/industry/collection";
import { FUTURE_TOLERANCE_MS } from "../content/materials.ts";
import type { Candidate, SourceRow } from "./types.ts";
import { allowed } from "./web-list.ts";

/**
 * What a source keeps from its listing: links inside its URL prefix rules (matched as listed), then
 * moved by its URL rewrite, without its denied categories and noise. Publication admission happens
 * after article-page enrichment, because a listing need not carry the article's publication date.
 */
export function admitListing<C extends Candidate>(candidates: C[], source: SourceRow): C[] {
  const keywords: string[] | undefined = source.config.titleIncludes?.map((word: string) => word.toLowerCase());
  return candidates.filter(c => !keywords || keywords.some(word => c.title.toLowerCase().includes(word)))
    .filter(c => source.kind !== "x_search" || keepXPost(source.id, c.bodyText || c.title))
    .filter((c) => allowed(c.url, source)).map((c) => rewriteUrl(c, source)).filter((c) => !noiseFiltered(c, source));
}

/** The config keys noiseFiltered reads; mp.ts passes its narrow source row (MpSource). */
export interface NoiseFilterSource {
  config: { ingestNoiseFilter?: { dropMarkers?: string[]; dropMarkersTitleOnly?: string[]; dropColumnLabels?: string[]; keepIfMatches?: string[] }; denyCategories?: string[]; allowCategories?: string[] };
}

export function noiseFiltered(c: Candidate, source: NoiseFilterSource): boolean {
  if (isNewsRoundup(c.title)) return true;
  const f = source.config.ingestNoiseFilter;
  const cats: string[] = c.categories ?? [];
  if (source.config.denyCategories?.some((d: string) => cats.includes(d))) return true;
  if (source.config.allowCategories?.length && !source.config.allowCategories.some((a: string) => cats.includes(a))) return true;
  if (!f) return false;
  // Case-insensitive: the exemption "agent" keeps "Agent" (words in the lists are lower case).
  const has = (text: string, words: string[] | undefined) => (words ?? []).some((k) => text.includes(k.toLowerCase()));
  const title = c.title.toLowerCase();
  const hay = `${title}\n${(c.excerpt ?? "").toLowerCase()}`;
  if (has(hay, f.keepIfMatches)) return false;
  if (f.dropColumnLabels?.length) {
    // 固定栏目名只认独立的首尾字段。单词出现在报道里或合成词的连字符后不算。
    const fields = title.split(/[:：|｜—–]|\s+-\s+/);
    if (f.dropColumnLabels.some(label => [fields[0].trim(), fields.at(-1)!.trim()].includes(label.trim().toLowerCase()))) return true;
  }
  return has(title, f.dropMarkersTitleOnly) || has(hay, f.dropMarkers);
}

function rewriteUrl<C extends Candidate>(c: C, source: SourceRow): C {
  const rw = source.config.itemUrlPrefixRewrite;
  if (rw?.from && rw?.to && c.url.startsWith(rw.from)) return { ...c, url: rw.to + c.url.slice(rw.from.length) };
  return c;
}

/** A fixed publication boundary excludes history and dates that cannot prove an item is in range. */
export function filterPublicationWindow<C extends Candidate>(candidates: C[], publishedAfter: string | undefined, now = Date.now()): C[] {
  if (!publishedAfter) return candidates;
  const after = Date.parse(publishedAfter);
  const latest = now + FUTURE_TOLERANCE_MS;
  return candidates.filter(c => !!c.publishedAt && c.publishedAt.getTime() > after && c.publishedAt.getTime() <= latest);
}
