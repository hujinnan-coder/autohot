// Sitemap from the same public metadata as pages: /sitemap.xml is an index of one file per section, so
// Search Console reports indexing section by section, plus a news section of the last 48 hours. Process
// and HTTP caches share one five-minute deadline; a saved copy may bridge a restart only for the remainder
// of that original lifetime.
import { mkdir, open, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { STORY_INDEX_MIN_REPORTS } from "@aihot/contracts/site";
import { ABOUT, POLICY } from "@aihot/site";
import { config, REPO_ROOT } from "../config.ts";
import { sha256, stableJson } from "../lib/ids.ts";
import { loadChangelog } from "../site/meta.ts";
import { latestHotRanking } from "./hot.ts";
import { eventPageCondition, ITEM_FROM, thinPageCondition } from "./items.ts";
import { sql } from "../db.ts";
import { shared } from "../lib/cache.ts";
import { escapeXml } from "../lib/text.ts";
import { siteUrl } from "./links.ts";
import { evidenceCondition, listedCondition, selectedCondition, storyReportCondition } from "./scope.ts";
import { storyTexts } from "./story-text.ts";
import { topicPageCounts } from "./topics.ts";
import { serverModules, type SitemapEntry } from "../modules.ts";

const MAX_URLS = 45_000;
const TTL_MS = 5 * 60 * 1000;
const CACHE_FILE = path.join(config.dataDir, "sitemap-last.json");
const INDEX = "sitemap.xml";
/** The news section's window: what appeared or changed this long ago or since. */
const NEWS_WINDOW_MS = 48 * 60 * 60 * 1000;
const NEWS = "news.xml";

/** The index under `sitemap.xml`, each section under `<section>.xml`. */
interface SitemapDocument { files: Record<string, string>; expiresAt: number }

let lastGood: SitemapDocument | null = null;

/** `newsAt`: the page's own date, which puts it in the news section while recent (and dates it there only). */
type Entry = SitemapEntry & { section?: string; newsAt?: Date | null };

/**
 * One inventory for XML discovery and change notifications. A sitemap bounds what it advertises;
 * notifications read the complete inventory, so leaving the sitemap is never a withdrawal.
 * Collection pages have content identities, not invented modification dates: a removed member can
 * change a page without leaving a reliable timestamp on its surviving members. What a collection
 * does date itself by is its newest member, as its page says (站长 2026-12-27: Baidu reads these dates).
 */
export async function loadDiscoveryEntries(at = new Date(), limits?: { urls: number }): Promise<Entry[]> {
  const entries: Entry[] = [];
  const [activity] = limits ? [] : await sql<{ selected: string | null; listed: string | null }[]>`
    SELECT md5(string_agg(p.article_id || ':' || p.revision::text, ',' ORDER BY p.timeline_at DESC, p.article_id)
             FILTER (WHERE ${selectedCondition(at)})) AS selected,
           md5(string_agg(p.article_id || ':' || p.revision::text, ',' ORDER BY p.timeline_at DESC, p.article_id)
             FILTER (WHERE ${listedCondition(at)})) AS listed
    FROM publications p WHERE ${listedCondition(at)}`;
  const reports = await sql<{ kind: string; key: string; changed: Date; revision: string }[]>`
    SELECT r.kind, r.key,
      greatest(r.updated_at, r.generated_at) AS changed,
      md5(concat_ws('|', r.revision::text, r.updated_at::text, citations.revision)) AS revision
    FROM reports r LEFT JOIN LATERAL (
      SELECT md5(string_agg(p.article_id || ':' || p.revision::text || ':' || (${listedCondition(at)})::text,
          ',' ORDER BY p.article_id)) AS revision
      FROM publications p WHERE p.article_id IN (
        SELECT value #>> '{}' FROM jsonb_path_query(r.content, '$.**.itemId') AS cited(value))
    ) citations ON true ORDER BY r.kind, r.key DESC`;
  const reportRevision = (kind: string) => sha256(stableJson(reports.filter((r) => r.kind === kind)));
  const topics = await topicPageCounts(at, !limits);
  entries.push(
    { loc: "/", revision: activity?.selected ?? "", changefreq: "hourly", priority: 1 },
    { loc: "/all", revision: activity?.listed ?? "", changefreq: "hourly", priority: 0.9 },
    // /daily, /weekly and /monthly send readers on to the newest issue, listed below at its own address.
    { loc: "/hot", revision: limits ? undefined : sha256(stableJson((await latestHotRanking())?.entries ?? [])), changefreq: "hourly", priority: 0.9 },
    { loc: "/daily/archive", revision: limits ? undefined : reportRevision("daily"), changefreq: "daily", priority: 0.7 },
    // The directory's identity leaves each topic's date out: a new report already changes it, and the date
    // alone would have every site tell IndexNow the directory changed once it first read dates.
    { loc: "/topics", revision: limits ? undefined : sha256(stableJson(topics.map(({ latest, ...t }) => t))), changefreq: "daily", priority: 0.7 },
    // /agent 只给管理员（站长 2026-12-12），sitemap 不再列出它。
    { loc: "/about", revision: limits ? undefined : sha256(stableJson(ABOUT)), changefreq: "monthly", priority: 0.5 },
    { loc: "/terms", revision: limits ? undefined : sha256(stableJson([POLICY.terms, await readFile(path.join(REPO_ROOT, "site/pages/terms.md"), "utf8")])), changefreq: "monthly", priority: 0.4 },
    { loc: "/privacy", revision: limits ? undefined : sha256(stableJson([POLICY.privacy, await readFile(path.join(REPO_ROOT, "site/pages/privacy.md"), "utf8")])), changefreq: "monthly", priority: 0.4 },
    { loc: "/changelog", revision: limits ? undefined : sha256(stableJson(loadChangelog())), changefreq: "weekly", priority: 0.5 },
  );
  // A report's own date is its publication or correction. Baidu reads a sitemap entry's date to tell a
  // new page from an old one, so it is given even when cited articles could change the page later.
  for (const r of reports) entries.push({ loc: `/${r.kind}/${r.key}`, lastmod: r.changed, newsAt: r.changed, revision: r.revision, changefreq: "monthly", priority: 0.6 });
  for (const t of topics) {
    if (!t.indexable) continue;
    // A topic's date is its newest report's, the one the page itself gives as its modification date.
    entries.push({ loc: `/topics/${t.slug}`, lastmod: t.latest ?? null, revision: t.revision, changefreq: "daily", priority: 0.6 });
    // A topic's archive pages are reached from the topic page, the one that stands for the topic in
    // search: the sitemap leaves them out, notifications still say when they change.
    if (!limits) for (let p = 2; p <= t.pages; p++) entries.push({ loc: `/topics/${t.slug}/page/${p}`, revision: t.revision });
  }
  // A story needs listed evidence of its own, and STORY_INDEX_MIN_REPORTS reports: with fewer its page is
  // noindex everywhere, so neither the sitemap nor notifications list it. Its identity follows current
  // readable reports as well as the digest, so a correction or regrouping is visible even when latest_at
  // does not advance.
  type Story = { id: number; public_id: string; revision?: string; latest?: Date | null; digest_updated_at?: Date | null };
  const stories = limits ? await sql<Story[]>`
    SELECT st.id, st.public_id::text, st.digest_updated_at,
      max(coalesce(p.published_at, p.discovered_at)) FILTER (WHERE ${evidenceCondition()} AND ${listedCondition(at)}) AS latest
    FROM stories st JOIN facts f ON f.story_id = st.id JOIN fact_articles fa ON fa.fact_id = f.id
    JOIN publications p ON p.article_id = fa.article_id LEFT JOIN sources s ON s.id = p.source_id
    WHERE st.merged_into IS NULL
    GROUP BY st.id
    HAVING count(DISTINCT p.article_id) FILTER (WHERE ${storyReportCondition(at)}) >= ${STORY_INDEX_MIN_REPORTS}
    ORDER BY st.latest_at DESC NULLS LAST, st.id DESC`
    : await sql<Story[]>`
    SELECT st.id, st.public_id::text, md5(concat_ws('|', st.title, st.summary, st.digest, st.digest_updated_at::text,
      st.version::text, members.revision)) AS revision
    FROM stories st JOIN LATERAL (
      SELECT md5(string_agg(concat_ws(':', p.article_id, p.revision::text, fa.role, f.updated_at::text, s.name),
        ',' ORDER BY p.article_id, f.id)) AS revision, count(DISTINCT p.article_id) AS reports
      FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
      JOIN sources s ON s.id = p.source_id
      WHERE f.story_id = st.id AND ${storyReportCondition(at)}
    ) members ON true
    WHERE st.merged_into IS NULL AND EXISTS (
      SELECT 1 FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
      WHERE f.story_id = st.id AND ${evidenceCondition()} AND ${listedCondition(at)})
      AND members.reports >= ${STORY_INDEX_MIN_REPORTS}
    ORDER BY st.latest_at DESC NULLS LAST, st.id DESC`;
  // Only a newer digest can change the date of the latest public report. Verify its evidence
  // exactly as the event page does. A null latest date means no listed evidence at all.
  const texts = limits ? await storyTexts(stories
    .filter((s) => s.latest && s.digest_updated_at && s.digest_updated_at > s.latest)
    .map((s) => s.id), at) : null;
  for (const s of stories) {
    if (limits && !s.latest) continue;
    const text = texts?.get(s.id);
    const latest = text ? text.latest?.at : s.latest;
    const lastmod = text?.digestUpdatedAt && (!latest || text.digestUpdatedAt > latest) ? text.digestUpdatedAt : latest ?? null;
    entries.push({ loc: `/story/${s.public_id}`, lastmod, newsAt: lastmod, revision: s.revision, changefreq: "daily", priority: 0.5 });
  }
  for (const m of serverModules()) if (m.sitemap?.entries) entries.push(...(await m.sitemap.entries()).map((e) => ({ ...e, section: m.name })));
  // Material/translation timestamps can also record a retry or a state repair. Hash the content;
  // without a dedicated public modification clock, omitting lastmod is more accurate than guessing.
  // A selection's release is the one date of its own, and it dates the page only in the news section.
  // Thin pages, and articles whose event page stands for them, ask every engine not to index them, so they
  // are in neither the sitemap nor notifications: a page no engine indexes is not worth an engine's fetch or
  // Baidu's few pushes a day (站长 2026-12-26; until then only Google was asked, and the other engines were
  // still told about them). Check thinness first so summary-only pages never pay for the event's report count.
  const items = await sql<{ id: string; revision?: string; released: Date | null }[]>`
    SELECT p.article_id AS id,
      ${limits ? sql`` : sql`md5(concat_ws('|', p.revision::text, a.content_hash, a.cover::text, tr.title, tr.body_html, tr.body_text, tr.complete::text, qt.text_zh,
        s.name, s.icon_url, st.public_id::text, st.title)) AS revision,`}
      CASE WHEN p.selected THEN p.visible_after END AS released
    ${ITEM_FROM}
    WHERE ${storyReportCondition(at)} AND p.indexable
      AND CASE WHEN ${thinPageCondition()} THEN false ELSE NOT ${eventPageCondition(at)} END
    ORDER BY p.timeline_at DESC, p.article_id DESC ${limits ? sql`LIMIT ${Math.max(0, limits.urls - entries.length)}` : sql``}`;
  for (const it of items) entries.push({ loc: `/items/${it.id}`, newsAt: it.released, revision: it.revision, changefreq: "monthly", priority: 0.5 });
  return limits ? entries.slice(0, limits.urls) : entries;
}

function sectionOf(e: Entry): string {
  if (e.section) return e.section;
  if (e.loc.startsWith("/story/")) return "stories";
  if (e.loc.startsWith("/items/")) return "items";
  if (/^\/topics(\/|$)/.test(e.loc)) return "topics";
  if (/^\/(daily|weekly|monthly)(\/|$)/.test(e.loc)) return "reports";
  return "pages";
}

function urlset(entries: Entry[]): string {
  const body = entries
    .map((e) => {
      const parts = [`<loc>${escapeXml(siteUrl(e.loc))}</loc>`];
      if (e.lastmod) parts.push(`<lastmod>${e.lastmod.toISOString()}</lastmod>`);
      if (e.changefreq) parts.push(`<changefreq>${e.changefreq}</changefreq>`);
      if (e.priority !== undefined) parts.push(`<priority>${e.priority}</priority>`);
      return `<url>\n${parts.join("\n")}\n</url>`;
    })
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`;
}

export async function buildSitemap(at: Date): Promise<Record<string, string>> {
  const entries = await loadDiscoveryEntries(at, { urls: MAX_URLS });
  // What is new, newest first, from the pages the other sections list: events by their latest report or
  // digest, selections by their release, reports by their publication or correction. A report's own date
  // only says that it is new. The file stays in the index when nothing is new.
  const since = at.getTime() - NEWS_WINDOW_MS;
  const news = entries.flatMap((e) => (e.newsAt && e.newsAt.getTime() >= since ? [{ ...e, lastmod: e.newsAt }] : []))
    .sort((a, b) => b.lastmod.getTime() - a.lastmod.getTime());
  const files: Record<string, string> = { [NEWS]: urlset(news) };
  for (const [section, list] of Map.groupBy(entries, sectionOf)) files[`${section}.xml`] = urlset(list);
  files[INDEX] = sitemapIndex(files);
  // Persist in the builder thread too, keeping the large JSON serialization off the API event loop.
  await saveSnapshot(files, at);
  return files;
}

function sitemapIndex(files: Record<string, string>): string {
  const body = Object.keys(files).filter((file) => file !== INDEX).map((file) => `<sitemap>\n<loc>${escapeXml(siteUrl(`/sitemaps/${file}`))}</loc>\n</sitemap>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</sitemapindex>\n`;
}

async function saveSnapshot(files: Record<string, string>, at: Date) {
  const tmp = `${CACHE_FILE}.${process.pid}.tmp`;
  try {
    await mkdir(path.dirname(CACHE_FILE), { recursive: true });
    await writeFile(tmp, JSON.stringify(files));
    // Stamp the build start before publishing. A restart never extends the original deadline.
    await utimes(tmp, at, at);
    await rename(tmp, CACHE_FILE);
  } catch {
    // A read-only volume must not make a freshly built sitemap unavailable.
    await rm(tmp, { force: true }).catch(() => {});
  }
}

async function readSnapshot(): Promise<SitemapDocument | null> {
  const file = await open(CACHE_FILE, "r").catch(() => null);
  if (!file) return null;
  try {
    // Use one file handle so a concurrent rename cannot mix a date with a different snapshot.
    const { mtimeMs } = await file.stat();
    const expiresAt = Math.floor(mtimeMs) + TTL_MS;
    if (mtimeMs > Date.now() || expiresAt <= Date.now()) return null;
    const files = JSON.parse(await file.readFile("utf8")) as Record<string, string>;
    if (!files[NEWS] || !files["pages.xml"] || !Object.values(files).every((xml) => typeof xml === "string")) return null;
    // Reconstruct just the small index to reject incompatible sections or another site's URLs.
    if (files[INDEX] !== sitemapIndex(files) || expiresAt <= Date.now()) return null;
    return { files, expiresAt };
  } catch {
    return null;
  } finally {
    await file.close();
  }
}

const rebuilding = shared<typeof buildSitemap, SitemapDocument>(() => "sitemap", async (build) => {
  if (!lastGood || lastGood.expiresAt <= Date.now()) {
    const saved = await readSnapshot();
    if (saved) return (lastGood = saved);
  }
  const at = Date.now();
  const files = await build(new Date(at));
  const expiresAt = at + TTL_MS;
  if (expiresAt <= Date.now()) throw new Error("Sitemap expired during rebuild");
  return (lastGood = { files, expiresAt });
});

/** Only the background refresher asks for time in hand. Readers can keep using the current
 * document during a rebuild, but must join that same rebuild once its original deadline passes. */
export function loadSitemap(build: typeof buildSitemap, refreshAheadMs = 0): Promise<SitemapDocument> {
  if (lastGood && lastGood.expiresAt > Date.now() + refreshAheadMs) return Promise.resolve(lastGood);
  return rebuilding(build);
}
