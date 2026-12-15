// Share images (1200×630 PNG) for pages, items, reports, topics and events. Only public content
// gets a card; anything else is a real 404.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { reportDateLabel } from "@aihot/contracts/site";
import { CATEGORY_LABELS } from "@aihot/contracts/taxonomy";
import { beijingDate, beijingTime, isValidDate } from "@aihot/contracts/time";
import { latestHotRanking } from "@aihot/backend/publication/hot";
import { dailyUrl, itemUrl, siteUrl, storyUrl } from "@aihot/backend/publication/links";
import { loadItemOgCard, loadItemShare } from "@aihot/backend/publication/og";
import { loadReport, type ReportKind } from "@aihot/backend/publication/reports";
import { findTopic, TOPIC_GROUPS, TOPICS } from "@aihot/backend/publication/topics";
import { loadStoryDetail, resolveStory } from "@aihot/backend/publication/stories";
import { storyTexts } from "@aihot/backend/publication/story-text";
import { ogEtag, renderOg, type OgCard } from "@aihot/backend/media/og";
import { posterEtag, renderPoster, type Poster, type PosterHeadline } from "@aihot/backend/media/poster";
import { CARDS, ITEM_COPY, REPORTS, subjectAfter, withSubject } from "@aihot/site";

/** The pages' share cards: the site's texts, and the topic count of the topic list. */
const PAGES: Record<string, OgCard> = {
  ...CARDS,
  topics: { kicker: "主题", title: `${TOPICS.length} ${subjectAfter("个长期追踪的", "方向")}`, subtitle: `${TOPIC_GROUPS.map((g) => g.name).join("、")}。` },
};

/**
 * Article, event and report images carry editable content. A reader may keep a copy for five
 * minutes; shared caches are refreshed on publication changes. Brand images keep their own lifetime.
 */
const CONTENT_IMAGE_CACHE = "public, max-age=300, s-maxage=3600, must-revalidate";

async function send(req: FastifyRequest, reply: FastifyReply, card: OgCard, maxAge: number, cacheControl = `public, max-age=${maxAge}, s-maxage=${maxAge * 7}, stale-while-revalidate=86400`) {
  const tag = `"og-${ogEtag(card)}"`;
  reply.header("ETag", tag).header("Cache-Control", cacheControl);
  if (String(req.headers["if-none-match"] ?? "").split(",").some((t) => t.trim().replace(/^W\//, "") === tag)) return reply.code(304).send();
  return reply.type("image/png").send((await renderOg(card)).png);
}

function notFound(reply: FastifyReply) {
  return reply.code(404).header("Cache-Control", "public, max-age=300").type("text/plain; charset=utf-8").send("Not found");
}

async function sendPoster(req: FastifyRequest, reply: FastifyReply, poster: Poster, cacheControl = CONTENT_IMAGE_CACHE) {
  const tag = `"poster-${posterEtag(poster)}"`;
  reply.header("ETag", tag).header("Cache-Control", cacheControl);
  if (String(req.headers["if-none-match"] ?? "").split(",").some((t) => t.trim().replace(/^W\//, "") === tag)) return reply.code(304).send();
  return reply.type("image/png").send((await renderPoster(poster)).png);
}

async function storyForImage(file: string) {
  if (!file.endsWith(".png")) return null;
  const found = await resolveStory(file.slice(0, -4));
  return found.kind === "found" ? loadStoryDetail(found.storyId) : null;
}

const REPORT_NAMES: Record<ReportKind, string> = { daily: withSubject("日报"), weekly: withSubject("周报"), monthly: withSubject("月报") };

export function registerOg(app: FastifyInstance, summaryOnly = false) {
  const sendCard = (req: FastifyRequest, reply: FastifyReply, card: OgCard, maxAge: number, cacheControl?: string) =>
    send(req, reply, summaryOnly ? { kicker: "", title: card.title, subtitle: card.subtitle } : card, maxAge, cacheControl);

  app.get("/og/site.png", (req, reply) => sendCard(req, reply, PAGES.site!, 86400));

  app.get("/og/pages/:file", async (req, reply) => {
    const name = (req.params as { file: string }).file.replace(/\.png$/, "");
    const card = Object.hasOwn(PAGES, name) ? PAGES[name] : undefined;
    if (!card || !(req.params as { file: string }).file.endsWith(".png")) return notFound(reply);
    return sendCard(req, reply, card, 86400);
  });

  app.get("/og/items/:file", async (req, reply) => {
    const file = (req.params as { file: string }).file;
    if (!file.endsWith(".png")) return notFound(reply);
    const card = await loadItemOgCard(file.slice(0, -4));
    if (!card) return notFound(reply);
    return sendCard(req, reply, card, 3600, CONTENT_IMAGE_CACHE);
  });

  // Phone share posters carry details and stay behind the reader wall when enabled.
  app.get("/og/posters/:file", async (req, reply) => {
    const file = (req.params as { file: string }).file;
    if (!file.endsWith(".png")) return notFound(reply);
    const d = await loadItemShare(file.slice(0, -4));
    if (!d) return notFound(reply);
    return sendPoster(req, reply, {
      url: itemUrl(d.id),
      kicker: d.category ? CATEGORY_LABELS[d.category] : withSubject("动态"),
      title: d.title,
      summary: d.summary,
      headlines: d.reason && d.reason !== d.summary ? [{ title: ITEM_COPY.reasonLabel, summary: d.reason }] : [],
      source: d.source.name,
      date: beijingDate(d.timelineAt),
      score: d.selected && ITEM_COPY.showScore ? d.score : null,
    });
  });

  app.get("/og/posters/hot.png", async (req, reply) => {
    const hot = await latestHotRanking();
    if (!hot?.entries.length) return notFound(reply);
    const entries = hot.entries.slice(0, 4);
    const texts = await storyTexts(entries.map((e) => e.storyId));
    const [first, ...headlines] = entries.map(({ rank, title, storyId }) => {
      const text = texts.get(storyId);
      const summary = text?.digest ?? text?.summary ?? text?.latest?.summary ?? text?.latest?.title;
      return { rank, title, summary: summary && summary !== title ? summary : null };
    });
    return sendPoster(req, reply, {
      url: siteUrl("/hot"),
      kicker: `${withSubject("热点榜")} · 第 ${first.rank} 名`,
      date: `${beijingDate(hot.computedAt)} ${beijingTime(hot.computedAt)} 更新`,
      title: first.title,
      summary: first.summary,
      headlines,
      meta: `共 ${hot.entries.length} 个事件 · 按讨论热度排序`,
      hint: "查看实时榜单与热度走势",
    }, "public, max-age=30, s-maxage=30, must-revalidate");
  });

  app.get("/og/posters/stories/:file", async (req, reply) => {
    const s = await storyForImage((req.params as { file: string }).file);
    if (!s) return notFound(reply);
    const summary = s.digest ?? s.summary ?? s.excerpt?.text ?? (s.latest !== s.title ? s.latest : null);
    // Each development has a representative report. The introduction may already quote one.
    const seen = new Set([s.title, summary]);
    const headlines: PosterHeadline[] = [];
    for (const { representative: report } of s.developments) {
      if (!report.summary || seen.has(report.title) || seen.has(report.summary)) continue;
      headlines.push({ title: report.title, summary: report.summary });
      seen.add(report.title);
      seen.add(report.summary);
      if (headlines.length === 2) break;
    }
    return sendPoster(req, reply, {
      url: storyUrl(s.publicId),
      kicker: s.whyHot.rank ? `热点第 ${s.whyHot.rank} · 事件` : "事件追踪",
      date: s.latestAt ? `${beijingDate(s.latestAt)} 更新` : "",
      title: s.title,
      summary,
      headlines,
      meta: `${s.sourceCount} 个来源 · ${s.reportCount} 篇报道`,
      hint: "查看事件进展与各方报道",
    });
  });

  app.get("/og/posters/daily/:file", async (req, reply) => {
    const file = (req.params as { file: string }).file;
    if (!file.endsWith(".png") || !isValidDate(file.slice(0, -4))) return notFound(reply);
    const r = await loadReport("daily", file.slice(0, -4));
    if (!r) return notFound(reply);
    const entries = r.sections.flatMap((s) => s.items).filter((c) => c.available);
    const lead = r.leadItemId ? entries.find((c) => c.itemId === r.leadItemId) : null;
    const title = r.lead?.title ?? lead?.title ?? r.title;
    // Highlights can repeat section entries. Keep their order and omit withdrawn citations.
    const others = new Map<string, string | null>();
    for (const c of [...r.highlights, ...entries, ...r.flashes]) {
      if (!c.available || (r.leadItemId && c.itemId === r.leadItemId) || c.title === title) continue;
      others.set(c.title, c.summary);
      if (others.size === 3) break;
    }
    return sendPoster(req, reply, {
      url: dailyUrl(r.key),
      kicker: `${REPORT_NAMES.daily} · 第 ${r.issueNumber} 期`,
      date: r.key,
      title,
      summary: r.lead?.leadParagraph || lead?.summary || null,
      headlines: [...others].map(([title, summary]) => ({ title, summary })),
      meta: entries.length ? `${entries.length} ${REPORTS.shareUnit} · 约 ${r.readingMinutes} 分钟读完` : null,
      hint: "阅读本期日报",
    });
  });

  app.get("/og/reports/:kind/:file", async (req, reply) => {
    const { kind, file } = req.params as { kind: string; file: string };
    if (!["daily", "weekly", "monthly"].includes(kind) || !file.endsWith(".png")) return notFound(reply);
    const r = await loadReport(kind as ReportKind, file.slice(0, -4));
    if (!r) return notFound(reply);
    const issue = `${REPORT_NAMES[r.kind]} · ${reportDateLabel(r.kind, r.key)}`;
    if (summaryOnly) return sendCard(req, reply, { kicker: "", title: issue }, 3600, CONTENT_IMAGE_CACHE);
    const count = r.sections.reduce((n, s) => n + s.items.length, 0);
    return sendCard(req, reply, {
      kicker: issue,
      title: r.lead?.title ?? r.title,
      subtitle: r.lead?.leadParagraph ?? r.overview,
      // A quiet day's issue (REPORTS.quiet) has nothing to count.
      meta: count > 0 ? `${count} ${REPORTS.shareUnit} · 约 ${r.readingMinutes} 分钟读完` : null,
    }, 3600, CONTENT_IMAGE_CACHE);
  });

  app.get("/og/topics/:file", async (req, reply) => {
    const file = (req.params as { file: string }).file;
    const t = file.endsWith(".png") ? findTopic(file.slice(0, -4)) : null;
    if (!t) return notFound(reply);
    return sendCard(req, reply, { kicker: `主题 · ${TOPIC_GROUPS.find((g) => g.key === t.group)?.name ?? ""}`, title: `${t.name} 最新动态`, subtitle: summaryOnly ? undefined : t.definition }, 86400);
  });

  app.get("/og/stories/:file", async (req, reply) => {
    const s = await storyForImage((req.params as { file: string }).file);
    if (!s) return notFound(reply);
    return sendCard(req, reply, {
      kicker: s.whyHot.rank ? `热点第 ${s.whyHot.rank} · 事件` : "事件",
      title: s.title,
      subtitle: summaryOnly ? undefined : s.latest ?? s.digest,
      meta: `${s.sourceCount} 个来源 · ${s.reportCount} 篇报道`,
      accent: s.whyHot.rank ? "hot" : "teal",
    }, 3600, CONTENT_IMAGE_CACHE);
  });
}
