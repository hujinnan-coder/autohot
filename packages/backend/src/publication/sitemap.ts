// Sitemap from the same public metadata as pages: /sitemap.xml is an index of one file per section, so
// Search Console reports indexing section by section, plus a news section of the last 48 hours. Process
// and HTTP caches share one five-minute deadline; a saved copy may bridge a restart only for the remainder
// of that original lifetime.
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { STORY_INDEX_MIN_REPORTS } from "@aihot/contracts/site";
import { ABOUT, ORIGINAL_NEWS, POLICY, SITE } from "@aihot/site";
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
import { standingDigestDates } from "./story-text.ts";
import { topicPageCounts } from "./topics.ts";
import { serverModules } from "../modules.ts";
import {
  TTL_MS, INDEX, MARKDOWN, GOOGLE_NEWS, FIRST_PUBLICATION_MARK, sitemapIndex,
  markdownUrlset as renderMarkdown, googleNewsUrlset as renderNews, type Entry,
} from "./sitemap-xml.ts";

export { markdownAlternatePath as markdownPath } from "@aihot/contracts/http-policy";
const site = { origin: config.siteUrl, name: SITE.name, locale: SITE.locale };
export const markdownUrlset = (entries: Iterable<Entry>) => renderMarkdown(entries, site.origin);
export const googleNewsUrlset = (entries: Iterable<Entry>, at: Date) => renderNews(entries, at, site);

const MAX_URLS = 45_000;
const CACHE_FILE = path.join(config.dataDir, "sitemap-last.json");
/** The index under `sitemap.xml`, each section under `<section>.xml`. */
interface SitemapDocument { files: Record<string, string>; expiresAt: number }

let lastGood: SitemapDocument | null = null;

// The fixed pages advertised by discovery. Reports and topics have their own XML sections.
const FIXED_PAGES = [
  { loc: "/", changefreq: "hourly", priority: 1 },
  { loc: "/all", changefreq: "hourly", priority: 0.9 },
  { loc: "/hot", changefreq: "hourly", priority: 0.9 },
  { loc: "/daily/archive", changefreq: "daily", priority: 0.7 },
  { loc: "/topics", changefreq: "daily", priority: 0.7 },
  { loc: "/about", changefreq: "monthly", priority: 0.5 },
  { loc: "/terms", changefreq: "monthly", priority: 0.4 },
  { loc: "/privacy", changefreq: "monthly", priority: 0.4 },
  { loc: "/changelog", changefreq: "weekly", priority: 0.5 },
] as const;

/**
 * One inventory for XML discovery and change notifications. A sitemap bounds what it advertises;
 * notifications read the complete inventory, so leaving the sitemap is never a withdrawal.
 * Collection pages have content identities, not invented modification dates: a removed member can
 * change a page without leaving a reliable timestamp on its surviving members.
 */
export async function loadDiscoveryEntries(at = new Date(), limits?: { urls: number }): Promise<Entry[]> {
  const entries: Entry[] = [];
  const [activity] = limits ? [] : await sql<{ selected: string | null; listed: string | null }[]>`
    SELECT md5(string_agg(p.article_id || ':' || p.revision::text, ',' ORDER BY p.timeline_at DESC, p.article_id)
             FILTER (WHERE ${selectedCondition(at)})) AS selected,
           md5(string_agg(p.article_id || ':' || p.revision::text, ',' ORDER BY p.timeline_at DESC, p.article_id)
             FILTER (WHERE ${listedCondition(at)})) AS listed
    FROM publications p WHERE ${listedCondition(at)}`;
  const reports = await sql<{ kind: string; key: string; t: Date | null; changed: Date; revision: string }[]>`
    SELECT r.kind, r.key,
      CASE WHEN citations.revision IS NULL THEN greatest(r.updated_at, r.generated_at) END AS t,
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
  const revisions: Record<typeof FIXED_PAGES[number]["loc"], string> | undefined = limits ? undefined : {
    "/": activity?.selected ?? "",
    "/all": activity?.listed ?? "",
    "/hot": sha256(stableJson((await latestHotRanking())?.entries ?? [])),
    "/daily/archive": reportRevision("daily"),
    // The directory's identity leaves each topic's date out: a new report already changes it, and the date
    // alone would have every site tell IndexNow the directory changed once it first read dates.
    "/topics": sha256(stableJson(topics.map(({ latest, ...t }) => t))),
    "/about": sha256(stableJson(ABOUT)),
    "/terms": sha256(stableJson([POLICY.terms, await readFile(path.join(REPO_ROOT, "site/pages/terms.md"), "utf8")])),
    "/privacy": sha256(stableJson([POLICY.privacy, await readFile(path.join(REPO_ROOT, "site/pages/privacy.md"), "utf8")])),
    "/changelog": sha256(stableJson(loadChangelog())),
  };
  for (const page of FIXED_PAGES) entries.push({ ...page, revision: revisions?.[page.loc] });
  // A report's own date is its publication or correction. Baidu reads a sitemap entry's date to tell a
  // new page from an old one, so it is given even when cited articles could change the page later.
  for (const r of reports) entries.push({ loc: `/${r.kind}/${r.key}`, lastmod: r.changed, newsAt: r.changed, revision: r.revision, changefreq: "monthly", priority: 0.6 });
  for (const t of topics) {
    if (!t.indexable) continue;
    entries.push({ loc: `/topics/${t.slug}`, lastmod: t.latest ?? null, revision: t.revision, changefreq: "daily", priority: 0.6 });
    // A topic's archive pages are reached from the topic page, the one that stands for the topic in
    // search: the sitemap leaves them out, notifications still say when they change.
    if (!limits) for (let p = 2; p <= t.pages; p++) entries.push({ loc: `/topics/${t.slug}/page/${p}`, revision: t.revision });
  }
  // A story needs listed evidence of its own, and STORY_INDEX_MIN_REPORTS reports: with fewer its page is
  // noindex everywhere, so neither the sitemap nor notifications list it. Its identity follows current
  // readable reports as well as the digest, so a correction or regrouping is visible even when latest_at
  // does not advance.
  type Story = { id: number; public_id: string; title?: string; revision?: string; latest?: Date | null; digest_updated_at?: Date | null };
  const stories = limits ? await sql<Story[]>`
    SELECT st.id, st.public_id::text, st.title, st.digest_updated_at,
      max(coalesce(p.published_at, p.discovered_at)) FILTER (WHERE ${evidenceCondition()} AND ${listedCondition(at)}) AS latest
    FROM stories st JOIN facts f ON f.story_id = st.id JOIN fact_articles fa ON fa.fact_id = f.id
    JOIN publications p ON p.article_id = fa.article_id LEFT JOIN sources s ON s.id = p.source_id
    WHERE st.merged_into IS NULL
    GROUP BY st.id
    HAVING count(DISTINCT p.article_id) FILTER (WHERE ${storyReportCondition(at)}) >= ${STORY_INDEX_MIN_REPORTS}
    ORDER BY st.latest_at DESC NULLS LAST, st.id DESC`
    : await sql<Story[]>`
    SELECT st.id, st.public_id::text, st.title, md5(concat_ws('|', st.title, st.summary, st.digest, st.digest_updated_at::text,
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
  // With limits, s.latest is already that same latest public report date, so only standing digests
  // need loading (not the full latest-report and summary payloads of storyTexts).
  const digestDates = limits ? await standingDigestDates(stories
    .filter((s) => s.latest && s.digest_updated_at && s.digest_updated_at > s.latest)
    .map((s) => s.id), at) : null;
  for (const s of stories) {
    if (limits && !s.latest) continue;
    const latest = s.latest;
    const digestAt = digestDates?.get(s.id);
    const lastmod = digestAt && (!latest || digestAt > latest) ? digestAt : latest ?? null;
    entries.push({ loc: `/story/${s.public_id}`, title: s.title, lastmod, newsAt: lastmod, revision: s.revision, changefreq: "daily", priority: 0.5 });
  }
  for (const m of serverModules()) if (m.sitemap?.entries) entries.push(...(await m.sitemap.entries()).map((e) => ({ ...e, section: m.name })));
  // Material/translation timestamps can also record a retry or a state repair. Hash the content;
  // without a dedicated public modification clock, omitting lastmod is more accurate than guessing.
  // A selection's release is the one date of its own, and it dates the page only in the news section.
  // Thin pages, and articles whose event page stands for them, ask every engine not to index them, so they
  // are in neither the sitemap nor notifications: a page no engine indexes is not worth an engine's fetch or
  // Baidu's few pushes a day (站长 2026-12-26; until then only Google was asked, and the other engines were
  // still told about them). Check thinness first so summary-only pages never pay for the event's report count.
  // Only an attested original with the same source, visible publication date and licensed full
  // text can supply news metadata. No extra query or publication data for the ordinary inventory.
  const checkOriginals = limits && ORIGINAL_NEWS.size > 0;
  const items = await sql<{ id: string; revision?: string; released: Date | null; source_id?: string; published_at?: Date | null; headline?: string | null }[]>`
    SELECT p.article_id AS id,
      ${checkOriginals ? sql`p.source_id, p.published_at,
        CASE WHEN p.channel = 'news' AND p.body_mode = 'full' AND s.site_fulltext AND NOT p.suppress_original
          AND btrim(a.body_html) <> '' AND btrim(a.body_text) <> '' THEN p.title END AS headline,` : sql``}
      ${limits ? sql`` : sql`md5(concat_ws('|', p.revision::text, a.content_hash, a.cover::text, tr.title, tr.body_html, tr.body_text, tr.complete::text, qt.text_zh,
        s.name, s.icon_url, st.public_id::text, st.title)) AS revision,`}
      CASE WHEN p.selected THEN p.visible_after END AS released
    ${ITEM_FROM}
    WHERE ${storyReportCondition(at)} AND p.indexable
      AND CASE WHEN ${thinPageCondition()} THEN false ELSE NOT ${eventPageCondition(at)} END
    ORDER BY p.timeline_at DESC, p.article_id DESC ${limits ? sql`LIMIT ${Math.max(0, limits.urls - entries.length)}` : sql``}`;
  for (const it of items) {
    const entry: Entry = { loc: `/items/${it.id}`, newsAt: it.released, revision: it.revision, changefreq: "monthly", priority: 0.5 };
    const proof = checkOriginals && ORIGINAL_NEWS.get(it.id);
    if (proof && it.headline && it.source_id === proof.sourceId && it.published_at?.toISOString() === proof.firstPublishedAt) {
      entry.title = it.headline;
      entry.originalNewsPublishedAt = it.published_at;
    }
    entries.push(entry);
  }
  return limits ? entries.slice(0, limits.urls) : entries;
}

// Keep discovery and module hooks on the existing pool. Only XML and JSON encoding
// run off the event loop; readers share this work and the original five-minute deadline.
async function buildSnapshot(at: Date) {
  const entries = await loadDiscoveryEntries(at, { urls: MAX_URLS });
  const { files, data } = await new Promise<{ files: Record<string, string>; data: Uint8Array }>((resolve, reject) => {
    const worker = new Worker(new URL("./sitemap-worker.ts", import.meta.url), { workerData: { entries, at, site } });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", code => reject(new Error(`Sitemap worker exited without a result (${code})`)));
  });
  return {
    snapshot: { files, expiresAt: at.getTime() + TTL_MS },
    data: Buffer.from(data.buffer, data.byteOffset, data.byteLength),
  };
}

export async function buildSitemap(at: Date): Promise<Record<string, string>> {
  return (await buildSnapshot(at)).snapshot.files;
}

const rebuilding = shared<number, SitemapDocument>(() => "sitemap", loadOrRebuildSitemap);

/** While the background refresh is running, readers keep their current deadline and
 * join the same refresh once it passes. */
export function loadSitemap(refreshAheadMs = 0): Promise<SitemapDocument> {
  if (lastGood && lastGood.expiresAt > Date.now() + refreshAheadMs) return Promise.resolve(lastGood);
  return rebuilding(refreshAheadMs);
}

/** Pre-generates the shared-volume snapshot ahead of its expiry (called by the worker's seo.sitemap timer). */
export const refreshSitemapNow = shared((_: void) => "sitemap", async () => {
  // Only readers can fall back: this job succeeds only when it has published a new snapshot.
  const start = performance.now();
  const { snapshot, data } = await buildSnapshot(new Date());
  await writeSnapshot(snapshot, data);
  lastGood = snapshot;
  // Both job_runs.detail and pg-boss output persist the return value. Keep the XML on disk.
  const entries: Record<string, number> = {};
  for (const [file, xml] of Object.entries(snapshot.files)) {
    // One loc per URL or child sitemap, with text escaped by the renderer.
    let n = 0;
    for (let i = xml.indexOf("<loc>"); i >= 0; i = xml.indexOf("<loc>", i + 5)) n++;
    entries[file] = n;
  }
  return {
    fileCount: Object.keys(entries).length, entries, snapshotBytes: data.length, sha256: sha256(data),
    expiresAt: snapshot.expiresAt, rebuilt: true, saved: true, elapsedMs: Math.round(performance.now() - start),
  };
});

async function writeSnapshot({ expiresAt }: SitemapDocument, data: Uint8Array) {
  if (expiresAt <= Date.now()) throw new Error("Sitemap expired during rebuild");
  // The API and worker share this volume but can have the same PID in different containers.
  const tmp = `${CACHE_FILE}.${randomUUID()}.tmp`;
  const at = new Date(expiresAt - TTL_MS);
  try {
    await mkdir(path.dirname(CACHE_FILE), { recursive: true });
    await writeFile(tmp, data);
    // Stamp the original deadline before the atomic rename: a reader never sees a wall-clock mtime.
    await utimes(tmp, at, at);
    if (expiresAt <= Date.now()) throw new Error("Sitemap expired while saving");
    await rename(tmp, CACHE_FILE);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

async function readDiskSnapshot(): Promise<SitemapDocument | null> {
  // A concurrent atomic rename must not pair one snapshot's XML with another's mtime.
  const file = await open(CACHE_FILE, "r").catch(() => null);
  if (!file) return null;
  try {
    const info = await file.stat();
    const now = Date.now();
    if (info.mtimeMs > now || info.mtimeMs + TTL_MS <= now) return null;
    const expiresAt = Math.floor(info.mtimeMs) + TTL_MS;
    const files = JSON.parse(await file.readFile("utf8")) as Record<string, string>;
    if (!files || typeof files[INDEX] !== "string" || !Object.values(files).every(xml => typeof xml === "string")) return null;
    // Verify the site's exact section inventory before applying any compatibility
    // repairs. Early workers could also leave an empty index alongside their pages.
    const currentFormat = files[GOOGLE_NEWS]?.includes(FIRST_PUBLICATION_MARK);
    if (currentFormat && (!files["pages.xml"] || !files["news.xml"] || !files[MARKDOWN])) return null;
    if ((currentFormat || files[INDEX].includes("<sitemap>")) && files[INDEX] !== sitemapIndex(files, site.origin)) return null;
    // A rolling update can leave retired pages in the worker's snapshot. Use the same
    // inventory as a fresh build, keeping the original deadline and other sections intact.
    const pages = files["pages.xml"];
    if (pages) {
      const current = new Set(FIXED_PAGES.map(page => escapeXml(siteUrl(page.loc))));
      const prefix = escapeXml(siteUrl("/"));
      files["pages.xml"] = pages.replace(/<url>.*?<\/url>/gs, entry => {
        const loc = /<loc>([^<]+)<\/loc>/.exec(entry)?.[1];
        return loc?.startsWith(prefix) && !current.has(loc) ? "" : entry;
      });
    }
    if (!files[MARKDOWN]) files[MARKDOWN] = (await buildSitemap(new Date()))[MARKDOWN]!;
    // A legacy collection's last update never establishes an article's first publication.
    if (!currentFormat) files[GOOGLE_NEWS] = googleNewsUrlset([], new Date());
    files[INDEX] = sitemapIndex(files, site.origin);
    return expiresAt > Date.now() ? { files, expiresAt } : null;
  } catch {
    return null;
  } finally {
    await file.close();
  }
}

async function loadOrRebuildSitemap(refreshAheadMs: number): Promise<SitemapDocument> {
  // Prefer the worker's newer shared-volume snapshot. Only rebuild from SQL if
  // the worker has not published one with enough time remaining.
  const saved = await readDiskSnapshot();
  if (saved && (!lastGood || saved.expiresAt > lastGood.expiresAt)) lastGood = saved;
  if (lastGood && lastGood.expiresAt > Date.now() + refreshAheadMs) return lastGood;
  try {
    const { snapshot, data } = await buildSnapshot(new Date());
    // A reader can serve a fresh in-memory build even if the shared volume is unavailable.
    await writeSnapshot(snapshot, data).catch(() => {});
    if (snapshot.expiresAt <= Date.now()) throw new Error("Sitemap expired during rebuild");
    return (lastGood = snapshot);
  } catch (error) {
    if (lastGood && lastGood.expiresAt > Date.now()) return lastGood;
    const retry = await readDiskSnapshot();
    if (retry) return (lastGood = retry);
    throw error;
  }
}
