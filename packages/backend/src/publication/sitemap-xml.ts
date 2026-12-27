// The renderer only needs public contracts and the supplied metadata. No pool or server modules.
import { markdownAlternatePath } from "@aihot/contracts/http-policy";
import { ARTICLE_ID_PATTERN } from "@aihot/contracts/taxonomy";
import type { SitemapEntry } from "../modules.ts";
import { escapeXml } from "../lib/text.ts";

export interface SitemapSite { origin: string; name: string; locale: string }
export type Entry = SitemapEntry & {
  section?: string;
  /** Recent activity in news.xml, including corrections and later developments. */
  newsAt?: Date | null;
  /** Only for an original news article with a verified first publication on this site. */
  originalNewsPublishedAt?: Date;
};

export const TTL_MS = 5 * 60 * 1000;
export const INDEX = "sitemap.xml";
/** The news section's window: what appeared or changed this long ago or since. */
const NEWS_WINDOW_MS = 48 * 60 * 60 * 1000;
const NEWS = "news.xml";
/** Markdown mirrors for AI search; linked from llms.txt, not from the HTML sitemap index. */
export const MARKDOWN = "markdown.xml";
/** Google News article feed, advertised in the index and robots.txt. */
export const GOOGLE_NEWS = "google-news.xml";

// Older workers wrote the same filename using a collection's last update as its publication date.
export const FIRST_PUBLICATION_MARK = "<!-- original-news-first-publication -->";

function sectionOf(e: Entry): string {
  if (e.section) return e.section;
  if (e.loc.startsWith("/story/")) return "stories";
  if (e.loc.startsWith("/items/")) return "items";
  if (/^\/topics(\/|$)/.test(e.loc)) return "topics";
  if (/^\/(daily|weekly|monthly)(\/|$)/.test(e.loc)) return "reports";
  return "pages";
}

/** Only mirrored pages, with their content date; no changefreq or priority for alternate representations. */
export function markdownUrlset(entries: Iterable<Entry>, origin: string): string {
  const seen = new Set<string>();
  const body = [...entries].flatMap((e) => {
    const loc = markdownAlternatePath(e.loc);
    if (!loc || seen.has(loc)) return [];
    seen.add(loc);
    const parts = [`<loc>${escapeXml(origin + loc)}</loc>`];
    if (e.lastmod) parts.push(`<lastmod>${e.lastmod.toISOString()}</lastmod>`);
    return [`<url>\n${parts.join("\n")}\n</url>`];
  }).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`;
}

/**
 * Event pages are collections, issues round up existing coverage and a source's publication or a
 * selection's release does not establish when this site first published an original article. None
 * of those dates qualifies. Keep serving a valid empty catalog until that evidence exists.
 */
export function googleNewsUrlset(entries: Iterable<Entry>, at: Date, site: SitemapSite): string {
  // One snapshot and all its HTTP responses share a deadline. An entry must still qualify when the
  // last cached copy expires, even if the next scheduled refresh fails.
  const since = at.getTime() + TTL_MS - NEWS_WINDOW_MS;
  const rows = [...entries]
    .filter((e) => e.section === undefined && e.loc.startsWith("/items/") && ARTICLE_ID_PATTERN.test(e.loc.slice("/items/".length))
      && e.title?.trim() && e.originalNewsPublishedAt instanceof Date
      && e.originalNewsPublishedAt.getTime() >= since && e.originalNewsPublishedAt <= at)
    .sort((a, b) => b.originalNewsPublishedAt!.getTime() - a.originalNewsPublishedAt!.getTime())
    .slice(0, 1000);
  const publication = `<news:publication><news:name>${escapeXml(site.name)}</news:name><news:language>${escapeXml(site.locale.split("-")[0])}</news:language></news:publication>`;
  const body = rows.map((e) => `<url>\n<loc>${escapeXml(site.origin + e.loc)}</loc>\n<news:news>\n${publication}\n<news:publication_date>${e.originalNewsPublishedAt!.toISOString()}</news:publication_date>\n<news:title>${escapeXml(e.title!)}</news:title>\n</news:news>\n</url>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">\n${FIRST_PUBLICATION_MARK}\n${body}\n</urlset>\n`;
}

export function urlEntry(e: Entry, origin: string): string {
  const parts = [`<loc>${escapeXml(origin + e.loc)}</loc>`];
  if (e.lastmod) parts.push(`<lastmod>${e.lastmod.toISOString()}</lastmod>`);
  if (e.changefreq) parts.push(`<changefreq>${e.changefreq}</changefreq>`);
  if (e.priority !== undefined) parts.push(`<priority>${e.priority}</priority>`);
  return `<url>\n${parts.join("\n")}\n</url>`;
}

function urlset(entries: Entry[], origin: string): string {
  const body = entries.map(e => urlEntry(e, origin)).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`;
}

export function sitemapIndex(files: Record<string, string>, origin: string): string {
  const body = Object.keys(files).filter((file) => file !== MARKDOWN && file !== INDEX)
    .map((file) => `<sitemap>\n<loc>${escapeXml(origin + `/sitemaps/${file}`)}</loc>\n</sitemap>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</sitemapindex>\n`;
}

export function renderSitemap(entries: Entry[], at: Date, site: SitemapSite) {
  // What is new, newest first, from the pages the other sections list: events by their latest report or
  // digest, selections by their release, reports by their publication or correction. A report that cites
  // articles is undated in its own section (a cited article can change it unannounced); here its own date
  // only says that it is new. The file stays in the index when nothing is new.
  const since = at.getTime() - NEWS_WINDOW_MS;
  const news = entries.flatMap((e) => (e.newsAt && e.newsAt.getTime() >= since ? [{ ...e, lastmod: e.newsAt }] : []))
    .sort((a, b) => b.lastmod.getTime() - a.lastmod.getTime());
  const files: Record<string, string> = { [NEWS]: urlset(news, site.origin) };
  // A separate Markdown catalog lets AI search fetchers discover every clean /md/ mirror from llms.txt
  // without taking crawl budget away from the HTML pages in the main sitemap index.
  files[MARKDOWN] = markdownUrlset(entries, site.origin);
  for (const [section, list] of Map.groupBy(entries, sectionOf)) files[`${section}.xml`] = urlset(list, site.origin);
  files[GOOGLE_NEWS] = googleNewsUrlset(entries, at, site);
  files[INDEX] = sitemapIndex(files, site.origin);
  return files;
}
