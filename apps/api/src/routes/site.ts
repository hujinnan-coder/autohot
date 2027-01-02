// First-party site API (/api/site/*). Not public, not versioned, never called /api/v2.
// Reads through the same public read layer as v1; no cookies are read or set.
import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "@aihot/backend/config";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isCategoryKey, isChannelKey, type CategoryKey, type ChannelKey } from "@aihot/contracts/taxonomy";
import { isValidDate } from "@aihot/contracts/time";
import { firstScreenPictures, type TimelineResponse } from "@aihot/contracts/site";
import type { ReportIndexResponse, ReportLatestPage, ReportNavigationResponse, SearchSuggestions, SiteContact } from "@aihot/contracts/site";
import { InvalidCursorError } from "@aihot/backend/lib/cursor";
import { cachedCover } from "@aihot/backend/media/images";
import { standby } from "@aihot/backend/lib/cache";
import { keepCspReport } from "@aihot/backend/operations/csp";
import { exportMarkdown, loadItemDetail } from "@aihot/backend/publication/detail";
import { dailyMarkdown, hotMarkdown, storyMarkdown } from "@aihot/backend/publication/markdown";
import { itemUrl } from "@aihot/backend/publication/links";
import { loadPool, POOL_FIELDS, POOL_MAX_PAGES, SearchBusyError } from "@aihot/backend/publication/pool";
import { loadTimeline, timelineAccessVersion } from "@aihot/backend/publication/timeline";
import { loadStoryFollowups } from "@aihot/backend/publication/followups";
import { loadGroupReports } from "@aihot/backend/publication/groups";
import { hotSearchLinks, loadHotStrip } from "@aihot/backend/publication/hot";
import { loadChangelog, siteMeta } from "@aihot/backend/site/meta";
import { loadContact, loadMakerAvatar } from "@aihot/backend/site/contact";
import { loadSiteStats } from "@aihot/backend/site/stats";
import { recentIndexableStories, storyNeighbors, topIndexableTopics, topicStories } from "@aihot/backend/publication/link-hubs";
import { itemAvailability } from "@aihot/backend/publication/availability";
import { listTopicSummaries, warmTopicPages, loadTopicPage, loadTopicReports, topicBrowseLinks } from "@aihot/backend/publication/topics";
import { loadStoryArchive, loadStoryArchiveDay, loadTopicEvents, topicEventsCount } from "@aihot/backend/publication/story-list";
import { registerFeedback } from "./feedback.ts";
import { limited } from "./ingest.ts";
import { loadHot, loadStoryDetail, loadStoryExport, resolveStory } from "@aihot/backend/publication/stories";
import { listReports, loadReport, reportNavigation, loadReportNavigation, loadReportMonth, type ReportKind } from "@aihot/backend/publication/reports";
import { clientIp, discoveryCache, looseQuery, QueryError, sendJsonWithEtag, sendProblem } from "../http/respond.ts";

type Handler = (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

class BadRequest extends Error {}

// The kinds of browser a Content-Security-Policy report is worth telling apart: a crawler's, then one embedded in an
// app (before the engine it shares with other apps' and with desktop browsers'), then by engine. Coarse on purpose, and
// read off names every such browser puts in its user agent: a report says what kind of visitor saw a violation, not who.
const REPORT_BROWSERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/bot|spider|crawl|slurp|scan|headless|preview/i, "bot"],
  [/MicroMessenger/, "wechat"],
  [/Lark|Feishu/i, "feishu"],
  [/DingTalk/i, "dingtalk"],
  [/QQBrowser|MQQBrowser/i, "qq"],
  [/baiduboxapp|BIDUBrowser/i, "baidu"],
  [/UCBrowser/i, "uc"],
  [/Quark/i, "quark"],
  [/Weibo/i, "weibo"],
  [/Edg\//, "edge"],
  [/Firefox\/|FxiOS\//, "firefox"],
  [/Chrome\/|CriOS\//, "chrome"],
  [/Safari\//, "safari"],
];
const REPORT_SYSTEMS: ReadonlyArray<readonly [RegExp, string]> = [
  [/iPhone|iPad|iPod/, "ios"], [/Android/, "android"], [/Mac OS X/, "macos"], [/Windows/, "windows"], [/Linux/, "linux"],
];
function reportBrowser(userAgent = ""): string { return REPORT_BROWSERS.find(([pattern]) => pattern.test(userAgent))?.[1] ?? "other"; }
function reportSystem(userAgent = ""): string { return REPORT_SYSTEMS.find(([pattern]) => pattern.test(userAgent))?.[1] ?? "other"; }

export function siteHandler(fn: Handler): Handler {
  return async (req, reply) => {
    try {
      return await fn(req, reply);
    } catch (error) {
      if (error instanceof BadRequest || error instanceof QueryError) return sendProblem(req, reply, { status: 400, code: "invalid_request", detail: error.message });
      if (error instanceof InvalidCursorError) return sendProblem(req, reply, { status: 400, code: "invalid_cursor", detail: error.message });
      if (error instanceof SearchBusyError) {
        req.log = req.log.child({ reason: "search_capacity_exhausted" });
        return sendProblem(req, reply, { status: 503, code: "temporarily_unavailable", detail: "search busy", retryAfter: error.retryAfter });
      }
      req.log.error({ err: error, path: req.url.split("?")[0] }, "site api error");
      return sendProblem(req, reply, { status: 503, code: "temporarily_unavailable", detail: "temporarily unavailable", retryAfter: 10 });
    }
  };
}

export interface FilterParams {
  channel: ChannelKey;
  category: CategoryKey | null;
  tag: string | null;
}

export function parseFilters(q: Record<string, string>): FilterParams {
  const channel = q.channel ?? "all";
  if (!isChannelKey(channel)) throw new BadRequest("invalid channel");
  const category = q.category ?? null;
  if (category !== null && !isCategoryKey(category)) throw new BadRequest("invalid category");
  const tag = q.tag?.trim() ? q.tag.trim().slice(0, 60) : null;
  return { channel, category: category as CategoryKey | null, tag };
}

function sendMarkdown(reply: FastifyReply, md: { filename: string; url: string; body: string } | null, maxAge: number) {
  if (!md) return reply.code(404).header("Cache-Control", "public, max-age=60").type("text/plain; charset=utf-8").send("Not found");
  return reply
    .header("Content-Type", "text/markdown; charset=utf-8")
    .header("Content-Disposition", `attachment; filename="${md.filename}"`)
    .header("Cache-Control", `public, max-age=${maxAge}, s-maxage=${maxAge}`)
    .header("X-Robots-Tag", "noindex")
    .header("Link", `<${md.url}>; rel="canonical"`)
    .send(md.body);
}

export function registerSite(app: FastifyInstance, warmHome = false) {
  // The default document can reuse a short part of its existing CDN lifetime. Always
  // recheck access, and keep the original deadline so a hit never extends that lifetime.
  let documentPage: Awaited<ReturnType<typeof readHome>> | undefined;
  let refreshRequested = false;
  async function readHome(limit: number) {
    const start = performance.now();
    const version = await timelineAccessVersion();
    const checked = performance.now();
    let hotMs = 0, timelineMs = 0;
    const [data, hot] = await Promise.all([
      loadTimeline({ channel: "all", category: null, tag: null, cursor: null, limit }).then((timeline) => {
        timelineMs = Math.round(performance.now() - checked);
        return timeline;
      }),
      loadHotStrip().then((strip) => {
        hotMs = Math.round(performance.now() - checked);
        return strip;
      }),
    ]);
    const ms = Math.round(performance.now() - start);
    if (ms >= 350) app.log.warn({ limit, ms, accessMs: Math.round(checked - start), timelineMs, hotMs }, "slow home timeline read");
    const page = { version, payload: { ...data, hot }, at: Date.now() };
    if (limit === 20) {
      documentPage = page;
      refreshRequested = false;
    }
    return page;
  }
  const homeTimeline = standby(
    (limit: number) => String(limit),
    readHome,
    { maxKeys: 40, waitMs: 350, giveUpMs: 10_000, maxAgeMs: 5 * 60_000, onFailure: (error) => app.log.warn({ err: error }, "home timeline read failed") },
  );

  // Hand the last public page to a restarting API. It is only a standby during
  // the first read, subject to the same age and access checks as a slow read.
  let previous: Awaited<ReturnType<typeof readHome>> | undefined;
  function warmTopics() {
    void warmTopicPages().catch((err) => app.log.warn({ err }, "topic page warmup failed"));
  }
  if (warmHome) {
    const file = path.join(config.dataDir, "home-standby-v1.json");
    // Hit the existing cache during its final 30s, even when the CDN absorbs all reads.
    // No separate inventory or deadline. Stop polling once this instance is drained.
    function warmLinks() {
      void Promise.all([recentIndexableStories(20), topIndexableTopics(18)])
        .catch((err) => app.log.warn({ err }, "home links warmup failed"));
    }
    let linksTimer: NodeJS.Timeout | undefined;
    app.addHook("onReady", async () => {
      try {
        const page = JSON.parse(await readFile(file, "utf8"));
        if (Array.isArray(page?.payload?.cards) && Number.isFinite(page.at)) previous = page;
      } catch {
        // A first start or an unavailable volume simply needs a live read.
      }
      warmLinks();
      warmTopics();
      linksTimer = setInterval(warmLinks, 25_000).unref();
      void homeTimeline(20).catch(() => {}).finally(() => { previous = undefined; });
    });
    app.addHook("onClose", async () => {
      clearInterval(linksTimer);
      if (!documentPage) return;
      const temp = file + "." + randomUUID();
      try {
        await writeFile(temp, JSON.stringify(documentPage), { mode: 0o600 });
        await rename(temp, file);
      } catch (err) {
        app.log.warn({ err }, "could not save home standby");
      }
    });
  }

  // Browsers post a page's Content-Security-Policy violations here (apps/web/app/lib/csp.ts). Each is one
  // log line, short and without the page's query, and the same fields kept in a file on the data volume for a
  // month (operations/csp.ts): a report is whatever the visitor's browser says it is. It names the host the page
  // came from and the kind of browser that sent it, never the user agent itself: a page served by another host,
  // or an app's built-in browser, is where a violation the site's own pages never make comes from.
  app.addContentTypeParser("application/csp-report", { parseAs: "string" }, (_req, body, done) => done(null, body));
  app.post("/api/site/csp-report", { bodyLimit: 16 * 1024 }, async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    if (limited(`csp-report:${clientIp(req)}`, 30)) return reply.code(429).send();
    const text = (value: unknown, max: number) => (typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, max) : undefined);
    // An address a report names (the script or the resource stopped) without its query and fragment, which a
    // page's own address carries just as its document address does, and without user information. What is not
    // an address ("inline", "eval") stays as it is. Both come off the whole value before it is cut to length:
    // cut first, the start of a long user name would stay, and an "@" in a query would pass for the end of
    // user information. User information stands between the "//" the address starts with (after its schemes,
    // a blob: address's inner address included) and the first "/", "?" or "#": an "@" further on is the path's.
    const USER_INFO = /^(?:[a-z][a-z0-9+.-]*:)*\/\/[^/?#]*@/i;
    const address = (value: unknown, max: number) => {
      if (typeof value !== "string") return undefined;
      const whole = value.replace(/[?#][\s\S]*$/, "");
      return text(whole.replace(USER_INFO, (found) => `${found.slice(0, found.indexOf("//"))}//`), max);
    };
    let report: unknown;
    try { report = (JSON.parse(String(req.body)) as { "csp-report"?: unknown })["csp-report"]; } catch { report = null; }
    if (!report || typeof report !== "object" || Array.isArray(report)) return reply.code(400).send();
    const r = report as Record<string, unknown>;
    let page: string | undefined;
    let host: string | undefined;
    try { const document = new URL(String(r["document-uri"])); page = text(document.pathname, 300); host = text(document.hostname, 200); } catch { page = undefined; }
    const userAgent = String(req.headers["user-agent"] ?? "");
    const violation = {
      directive: text(r["effective-directive"], 60), blocked: address(r["blocked-uri"], 200), page, host,
      browser: reportBrowser(userAgent), os: reportSystem(userAgent), source: address(r["source-file"], 200),
      line: Number(r["line-number"]) || undefined, disposition: text(r.disposition, 10), status: Number(r["status-code"]) || undefined,
    };
    req.log.warn(violation, "csp.violation");
    // The line above is the record; the file keeps it past the api container's next rebuild. A report that
    // cannot be kept is answered all the same: the browser sent it as a favour, and a failure would only have
    // it sent again.
    try {
      if (!(await keepCspReport(violation))) req.log.warn({ reason: "the day's file is full" }, "csp.report not kept");
    } catch (error) {
      req.log.warn({ err: error, reason: "the file could not be written" }, "csp.report not kept");
    }
    return reply.code(204).send();
  });

  app.get("/api/site/meta", siteHandler(async (req, reply) => {
    return sendJsonWithEtag(req, reply, siteMeta(), { etagPrefix: "meta", cacheControl: "public, max-age=60, s-maxage=60" });
  }));

  app.get("/api/site/timeline", siteHandler(async (req, reply) => {
    const q = looseQuery(req);
    const filters = parseFilters(q);
    const size = Number(q.limit);
    const limit = Number.isInteger(size) && size > 0 ? Math.min(size, 40) : 20;
    const unfiltered = filters.channel === "all" && !filters.category && !filters.tag && !q.cursor;

    async function sendTimeline(payload: TimelineResponse, stale = false, reusedAt?: number) {
      const lead = q.cover === "inline" && !q.cursor ? firstScreenPictures(payload.cards)[0]?.item : null;
      const inline = lead?.channel === "news" && lead.cover && await cachedCover(lead.cover.url);
      // The page and API share one deadline. Reuse never extends it.
      const now = Date.now();
      const deadline = Math.floor((reusedAt ?? now) / 1000) + 60;
      const ttl = Math.max(0, deadline - Math.floor(now / 1000));
      if (!stale) reply.header("X-Accel-Expires", `@${deadline}`);
      const cacheControl = stale ? "no-store" : `public, max-age=${ttl}, s-maxage=${ttl}`;
      return sendJsonWithEtag(req, reply, inline ? { ...payload, inline } : payload, { etagPrefix: "tl", cacheControl });
    }

    if (!unfiltered) {
      const data = await loadTimeline({ ...filters, cursor: q.cursor || null, limit });
      return sendTimeline({ ...data, hot: null });
    }
    const saved = previous;
    const age = saved ? Date.now() - saved.at : Infinity;
    const restored = limit === 20 && saved && age >= 0 && age <= 5 * 60_000
      && saved.version === await timelineAccessVersion();
    const page = documentPage;
    const pageAge = page ? Date.now() - page.at : Infinity;
    const reuse = q.cover === "inline" && limit === 20 && page && pageAge >= 0 && pageAge < 15_000
      && page.version === await timelineAccessVersion();
    const joiningRefresh = !reuse && limit === 20 && refreshRequested;
    const served = restored ? { value: saved, stale: true } : reuse ? { value: page, stale: false } : await homeTimeline(limit);
    // One visit in the last five seconds starts the next read. A failed attempt leaves
    // this page and its deadline intact. After expiry, readers still go through standby.
    if (!restored && reuse && page === documentPage && pageAge >= 10_000 && !refreshRequested) {
      refreshRequested = true;
      void homeTimeline(limit).catch(() => {});
    }
    // A joined read may have started before this request and a change of access.
    if (!restored && (served.stale || joiningRefresh) && served.value.version !== await timelineAccessVersion()) {
      reply.header("Cache-Control", "no-store");
      return sendProblem(req, reply, { status: 503, code: "temporarily_unavailable", detail: "temporarily unavailable", retryAfter: 10 });
    }
    if (served.stale) {
      req.log = req.log.child({ reason: "home_timeline_stale" });
      reply.header("Warning", '110 - "Response is stale"');
    }
    return sendTimeline(served.value.payload, served.stale, reuse ? served.value.at : undefined);
  }));

  app.get("/api/site/pool", siteHandler(async (req, reply) => {
    const q = looseQuery(req);
    const filters = parseFilters(q);
    // Keep legacy reads unchanged. An explicit 'all' requests the picker with no restriction.
    const wanted = new Set(q.fields && q.fields !== "all" ? q.fields.split(",") : []);
    const fields = q.fields === undefined ? undefined : POOL_FIELDS.filter(f => wanted.has(f.slug)).map(f => f.slug);
    if (fields && fields.length !== wanted.size) throw new BadRequest("invalid fields");
    const requested = Number(q.page);
    const page = Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, POOL_MAX_PAGES) : 1;
    const search = q.q?.trim() ? q.q.trim().slice(0, 200) : null;
    const tab = q.tab === "relevance" ? "relevance" : "time";
    return sendJsonWithEtag(req, reply, await loadPool({ ...filters, fields, q: search, tab, page }), { etagPrefix: "pool", cacheControl: "public, max-age=60, s-maxage=60" });
  }));

  app.get("/api/site/items/:id", siteHandler(async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) return sendProblem(req, reply, { status: 404, code: "not_found", detail: "item not found" });
    const result = await loadItemDetail(id);
    if (result.kind === "not_found") return sendProblem(req, reply, { status: 404, code: "not_found", detail: "item not found", cacheControl: "public, max-age=60" });
    reply.header("X-Accel-Expires", `@${Math.floor(Date.now() / 1000) + 60}`);
    return sendJsonWithEtag(req, reply, result.item, { etagPrefix: "item", cacheControl: "public, max-age=60, s-maxage=60" });
  }));

  app.get("/api/site/items/:id/original", siteHandler(async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) return sendProblem(req, reply, { status: 404, code: "not_found", detail: "item not found" });
    const result = await loadItemDetail(id, "original");
    if (result.kind === "not_found") return sendProblem(req, reply, { status: 404, code: "not_found", detail: "item not found", cacheControl: "public, max-age=60" });
    reply.header("X-Accel-Expires", `@${Math.floor(Date.now() / 1000) + 60}`);
    return sendJsonWithEtag(req, reply, result.item, { etagPrefix: "item-original", cacheControl: "public, max-age=60, s-maxage=60" });
  }));

  app.get("/api/site/stories/:publicId/followups", siteHandler(async (req, reply) => {
    const result = await loadStoryFollowups((req.params as { publicId: string }).publicId);
    if (!result) return sendProblem(req, reply, { status: 404, code: "not_found", detail: "story not found" });
    return reply.header("Cache-Control", "no-store").send(result);
  }));

  app.get("/api/site/groups/:factId/reports", siteHandler(async (req, reply) => {
    const data = await loadGroupReports({ factPublicId: (req.params as { factId: string }).factId, ...parseFilters(looseQuery(req)) });
    if (!data) return sendProblem(req, reply, { status: 404, code: "not_found", detail: "reading group unavailable" });
    return reply.header("Cache-Control", "no-store").send(data);
  }));

  app.get("/api/site/contact", siteHandler(async (req, reply) => {
    const [contact, makerAvatar] = await Promise.all([loadContact(), loadMakerAvatar()]);
    const body: SiteContact = { ...contact, makerAvatar };
    return sendJsonWithEtag(req, reply, body, { etagPrefix: "contact", cacheControl: "public, max-age=300, s-maxage=300" });
  }));

  app.get("/api/site/stats", siteHandler(async (req, reply) => {
    return sendJsonWithEtag(req, reply, await loadSiteStats(), { etagPrefix: "stats", cacheControl: "public, max-age=300, s-maxage=300" });
  }));

  app.get("/api/site/changelog", siteHandler(async (req, reply) => {
    return sendJsonWithEtag(req, reply, loadChangelog(), { etagPrefix: "changelog", cacheControl: "public, max-age=300, s-maxage=300" });
  }));

  app.get("/api/site/items/availability", siteHandler(async (req, reply) => {
    const ids = (looseQuery(req).ids ?? "").split(",").filter(Boolean);
    reply.header("Cache-Control", "no-store");
    return reply.send(await itemAvailability(ids));
  }));

  app.get("/api/site/topics", siteHandler(async (req, reply) => {
    if (warmHome) warmTopics();
    const data = await listTopicSummaries();
    reply.header("X-Accel-Expires", `@${Math.floor(Date.now() / 1000) + 60}`);
    return sendJsonWithEtag(req, reply, data, { etagPrefix: "topics", cacheControl: "public, max-age=60, s-maxage=60" });
  }));

  app.get('/api/site/search/suggestions', siteHandler(async (req, reply) => {
    const body: SearchSuggestions = { topics: topicBrowseLinks(), hot: await hotSearchLinks() };
    if (looseQuery(req).related === "1") {
      body.daily = (await listReports("daily", 30)).map(({ key, title }) => ({ key, title }));
    }
    return sendJsonWithEtag(req, reply, body, { etagPrefix: 'suggestions', cacheControl: 'public, max-age=30, s-maxage=30, must-revalidate' });
  }));

  app.get("/api/site/topics/:slug/reports", siteHandler(async (req, reply) => {
    const { slug } = req.params as { slug: string };
    const { lead, after } = looseQuery(req);
    if (!lead || lead.length > 200 || (after !== undefined && (!after || after.length > 200))) throw new BadRequest("invalid report id");
    const data = await loadTopicReports(slug, lead, after);
    if (!data) return sendProblem(req, reply, { status: 404, code: "not_found", detail: "topic reports not found" });
    return sendJsonWithEtag(req, reply, data, { etagPrefix: "topic-reports", cacheControl: "no-store" });
  }));

  app.get("/api/site/topics/:slug", siteHandler(async (req, reply) => {
    const slug = (req.params as { slug: string }).slug;
    const data = await loadTopicPage(slug, Number(looseQuery(req).page ?? 1));
    if (!data) return sendProblem(req, reply, { status: 404, code: "not_found", detail: "topic page not found", cacheControl: "public, max-age=60" });
    // The topics the site names (TOPIC_EVENTS) link from their page to all their events.
    const events = await topicEventsCount(slug);
    if (events) data.events = { total: events };
    reply.header("X-Accel-Expires", `@${Math.floor(Date.now() / 1000) + 60}`);
    return sendJsonWithEtag(req, reply, data, { etagPrefix: "topic", cacheControl: "public, max-age=60, s-maxage=60" });
  }));

  app.get("/api/site/topics/:slug/events", siteHandler(async (req, reply) => {
    const slug = (req.params as { slug: string }).slug;
    const data = await loadTopicEvents(slug, Math.max(Number(looseQuery(req).page) || 1, 1));
    if (!data) return sendProblem(req, reply, { status: 404, code: "not_found", detail: "no events for this topic", cacheControl: "public, max-age=60" });
    reply.header("X-Accel-Expires", `@${Math.floor(Date.now() / 1000) + 60}`);
    return sendJsonWithEtag(req, reply, data, { etagPrefix: "topic-events", cacheControl: "public, max-age=60, s-maxage=60" });
  }));

  // The story archive: every event page by the day it was first reported (站长 2026-12-27).
  app.get("/api/site/story-archive", siteHandler(async (req, reply) => {
    return sendJsonWithEtag(req, reply, await loadStoryArchive(), { etagPrefix: "story-archive", cacheControl: "public, max-age=60, s-maxage=60" });
  }));

  app.get("/api/site/story-archive/:date", siteHandler(async (req, reply) => {
    const date = (req.params as { date: string }).date;
    const data = await loadStoryArchiveDay(date, Math.max(Number(looseQuery(req).page) || 1, 1));
    if (!data) return sendProblem(req, reply, { status: 404, code: "not_found", detail: "no events that day", cacheControl: "public, max-age=60" });
    reply.header("X-Accel-Expires", `@${Math.floor(Date.now() / 1000) + 60}`);
    return sendJsonWithEtag(req, reply, data, { etagPrefix: "story-archive-day", cacheControl: "public, max-age=60, s-maxage=60" });
  }));

  registerFeedback(app);

  app.get("/api/site/hot", siteHandler(async (req, reply) => {
    const data = await loadHot(looseQuery(req).view === "board" ? "board" : "top");
    reply.header("X-Accel-Expires", `@${Math.floor(Date.now() / 1000) + 60}`);
    return sendJsonWithEtag(req, reply, data, { etagPrefix: "hot", cacheControl: "public, max-age=30, s-maxage=30" });
  }));

  app.get("/api/site/stories/:publicId", siteHandler(async (req, reply) => {
    const publicId = (req.params as { publicId: string }).publicId;
    const found = await resolveStory(publicId);
    if (found.kind === "merged") {
      return reply.code(308).header("Location", `/api/site/stories/${found.target}`).header("Cache-Control", "public, max-age=300").send({ mergedInto: found.target });
    }
    if (found.kind === "not_found") return sendProblem(req, reply, { status: 404, code: "not_found", detail: "story not found" });
    const q = looseQuery(req);
    const order = q.order ?? "desc";
    if (order !== "asc" && order !== "desc") throw new BadRequest("invalid order");
    const filter = q.filter ?? "all";
    if (filter !== "all" && filter !== "selected") throw new BadRequest("invalid filter");
    const page = Math.max(Number(q.page) || 1, 1);
    const data = await loadStoryDetail(found.storyId, undefined, { order, filter, page });
    if (!data) return sendProblem(req, reply, { status: 404, code: "not_found", detail: "story not public" });
    reply.header("X-Accel-Expires", `@${Math.floor(Date.now() / 1000) + 60}`);
    return sendJsonWithEtag(req, reply, data, { etagPrefix: "story", cacheControl: "public, max-age=60, s-maxage=60" });
  }));

  app.get("/api/site/reports/:kind", siteHandler(async (req, reply) => {
    const kind = (req.params as { kind: string }).kind;
    if (!["daily", "weekly", "monthly"].includes(kind)) return sendProblem(req, reply, { status: 404, code: "not_found", detail: "unknown report kind" });
    const body: ReportIndexResponse = { kind: kind as ReportKind, items: await listReports(kind as ReportKind) };
    reply.header("X-Accel-Expires", `@${Math.floor(Date.now() / 1000) + 60}`);
    return sendJsonWithEtag(req, reply, body, { etagPrefix: "reports", cacheControl: "public, max-age=60, s-maxage=60" });
  }));

  // The latest report page needs its archive selector and the report in one HTTP request.
  app.get("/api/site/reports/:kind/latest-page", siteHandler(async (req, reply) => {
    const kind = (req.params as { kind: string }).kind;
    if (!["daily", "weekly", "monthly"].includes(kind)) return sendProblem(req, reply, { status: 404, code: "not_found", detail: "unknown report kind" });
    const index = await listReports(kind as ReportKind);
    const report = index[0] ? await loadReport(kind as ReportKind, index[0].key) : null;
    const body: ReportLatestPage = { index: reportNavigation(kind as ReportKind, index, report?.key ?? ""), report };
    reply.header("X-Accel-Expires", `@${Math.floor(Date.now() / 1000) + 60}`);
    return sendJsonWithEtag(req, reply, body, { etagPrefix: "report-latest", cacheControl: "public, max-age=60, s-maxage=60" });
  }));

  app.get("/api/site/reports/:kind/navigation/:key", siteHandler(async (req, reply) => {
    const { kind, key } = req.params as { kind: string; key: string };
    if (!["daily", "weekly", "monthly"].includes(kind) || !/^\d{4}-(\d{2}(-\d{2})?|W\d{2})$/.test(key)) return sendProblem(req, reply, { status: 404, code: "not_found", detail: "report not found" });
    const body: ReportNavigationResponse = { items: await loadReportNavigation(kind as ReportKind, key) };
    reply.header("X-Accel-Expires", `@${Math.floor(Date.now() / 1000) + 60}`);
    return sendJsonWithEtag(req, reply, body, { etagPrefix: "report-navigation", cacheControl: "public, max-age=60, s-maxage=60" });
  }));

  app.get("/api/site/reports/daily/months/:month", siteHandler(async (req, reply) => {
    const { month } = req.params as { month: string };
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return sendProblem(req, reply, { status: 404, code: "not_found", detail: "month not found" });
    const body: ReportNavigationResponse = { items: await loadReportMonth("daily", month) };
    reply.header("X-Accel-Expires", `@${Math.floor(Date.now() / 1000) + 60}`);
    return sendJsonWithEtag(req, reply, body, { etagPrefix: "report-month", cacheControl: "public, max-age=60, s-maxage=60" });
  }));

  app.get("/api/site/reports/:kind/:key", siteHandler(async (req, reply) => {
    const { kind, key } = req.params as { kind: string; key: string };
    if (!["daily", "weekly", "monthly"].includes(kind) || !/^\d{4}-(\d{2}(-\d{2})?|W\d{2})$/.test(key)) {
      return sendProblem(req, reply, { status: 404, code: "not_found", detail: "report not found" });
    }
    const data = await loadReport(kind as ReportKind, key);
    if (!data) return sendProblem(req, reply, { status: 404, code: "not_found", detail: "report not found" });
    reply.header("X-Accel-Expires", `@${Math.floor(Date.now() / 1000) + 60}`);
    return sendJsonWithEtag(req, reply, data, { etagPrefix: "report", cacheControl: "public, max-age=60, s-maxage=60" });
  }));

  // Markdown export: attachment, 404 when there is nothing to export (same predicate as the button).
  app.get("/items/:id/markdown", siteHandler(async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) return reply.code(404).type("text/plain; charset=utf-8").send("Not found");
    const md = await exportMarkdown(id);
    return sendMarkdown(reply, md && { ...md, url: itemUrl(id) }, 300);
  }));

  app.get("/api/site/hot/markdown", siteHandler(async (_req, reply) => {
    return sendMarkdown(reply, hotMarkdown(await loadHot()), 30);
  }));

  app.get("/api/site/stories/:publicId/markdown", siteHandler(async (req, reply) => {
    const found = await resolveStory((req.params as { publicId: string }).publicId);
    if (found.kind === "merged") {
      return reply.code(308).header("Location", `/api/site/stories/${found.target}/markdown`).header("Cache-Control", "public, max-age=300").send();
    }
    const story = found.kind === "found" ? await loadStoryExport(found.storyId) : null;
    return sendMarkdown(reply, story && storyMarkdown(story), 60);
  }));

  app.get("/api/site/reports/daily/:key/markdown", siteHandler(async (req, reply) => {
    const { key } = req.params as { key: string };
    const report = isValidDate(key) ? await loadReport("daily", key) : null;
    return sendMarkdown(reply, report && dailyMarkdown(report), 60);
  }));

  // Internal link hubs: indexable story neighbors, recent indexable stories/topics and a topic's stories.
  app.get("/api/site/story-hubs/neighbors/:publicId", siteHandler(async (req, reply) => {
    const publicId = (req.params as { publicId: string }).publicId;
    const found = await resolveStory(publicId);
    const { value: items, expiresAt } = found.kind === "found" ? await storyNeighbors(found.storyId, 10) : { value: [], expiresAt: Date.now() + 120_000 };
    reply.header("X-Accel-Expires", `@${Math.floor(Math.min(expiresAt, Date.now() + 120_000) / 1000)}`);
    return sendJsonWithEtag(req, reply, { items }, { etagPrefix: "story-neighbors", cacheControl: discoveryCache(expiresAt, 120, 120) });
  }));

  app.get("/api/site/story-hubs/recent", siteHandler(async (req, reply) => {
    // Use the same inventory as llms.txt. The home page fills 16 slots after excluding the hot strip.
    const [stories, topics] = await Promise.all([recentIndexableStories(20), topIndexableTopics(18)]);
    const expiresAt = Math.min(stories.expiresAt, topics.expiresAt);
    reply.header("X-Accel-Expires", `@${Math.floor(Math.min(expiresAt, Date.now() + 120_000) / 1000)}`);
    return sendJsonWithEtag(req, reply, { items: stories.value, topics: topics.value }, { etagPrefix: "story-hub-recent", cacheControl: discoveryCache(expiresAt, 60, 120) });
  }));

  app.get("/api/site/story-hubs/topic/:slug", siteHandler(async (req, reply) => {
    const slug = (req.params as { slug: string }).slug;
    if (!/^[a-z0-9-]{1,80}$/.test(slug)) throw new BadRequest("invalid topic slug");
    const { value: items, expiresAt } = await topicStories(slug, 16);
    reply.header("X-Accel-Expires", `@${Math.floor(Math.min(expiresAt, Date.now() + 120_000) / 1000)}`);
    return sendJsonWithEtag(req, reply, { items }, { etagPrefix: "story-hub-topic", cacheControl: discoveryCache(expiresAt, 60, 120) });
  }));
}
