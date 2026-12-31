import { reportedMeasurements } from "@aihot/industry/reported-measurements";
// Item detail and Markdown export, both behind the same visibility and licence rules.
import type { OutlineEntry, SiteItemDetail, StoryRef } from "@aihot/contracts/site";
import { ITEM_COPY, SITE } from "@aihot/site";
import { markdownOriginal, markdownText } from "./markdown.ts";
import { bodyToMarkdown } from "../content/markdown.ts";
import { withCover, type Cover } from "../content/cover.ts";
import { sql } from "../db.ts";
import { isChineseText, pageLanguage, stripTagMarkup } from "../lib/text.ts";
import { articleImages } from "../media/imgproxy.ts";
import { textToHtml } from "../content/sanitize.ts";
import { xArticleBody } from "../content/posts.ts";
import { eventPageCondition, exportTranslation, isChineseBody, ITEM_COLUMNS, ITEM_FROM, seatHolders, showsPost, thinPageCondition, toItemSummary, publicOriginalTitle, xView, type ItemRow } from "./items.ts";
import { evidenceCondition, listedCondition, ownFactEvidenceCondition, releasedCondition } from "./scope.ts";
import { currentDetailFacts, matchesPublishedCopy, reportedTerms } from "./article-context.ts";
import { storyTexts } from "./story-text.ts";
import { itemUrl, readerWeiboLink, siteUrl } from "./links.ts";
import { hasItemPage, publicSourceName } from "./rules.ts";
import { tagTopics, topicLinks, topicMembership } from "./topics.ts";
import { firstDaily } from "./reports.ts";
import { mentionsIn } from "./mentions.ts";

interface DetailRow extends ItemRow {
  digest_story_id: number | null;
  source_title: string;
  publication_time: string | null;
  fact_lines: unknown;
  fact_hash: string | null;
  terms_allowed: boolean;
  measurements_allowed: boolean;
  corrections: SiteItemDetail["corrections"] | null;
  /** A post's long X Article as its page shows it (xArticleHtml); lists leave it out. */
  x_article_html: string | null;
  body_html: string | null;
  body_text: string | null;
  body_status: string;
  cover: Cover | null;
  tr_html: string | null;
  tr_complete: boolean | null;
  topics: string[];
  thin: boolean;
  /** Its event page stands for it in search (eventPageCondition). */
  event_page: boolean;
}

export type DetailResult =
  | { kind: "found"; item: SiteItemDetail; row: DetailRow }
  | { kind: "not_found" };

/** Adds stable ids to h2–h4 and returns the outline. */
function withOutline(html: string): { html: string; outline: OutlineEntry[] } {
  const outline: OutlineEntry[] = [];
  let n = 0;
  const out = html.replace(/<h([2-4])(?: id="sec-\d+")?>([\s\S]*?)<\/h\1>/gi, (_m, level: string, inner: string) => {
    n += 1;
    const id = `sec-${n}`;
    const text = stripTagMarkup(inner, "").trim();
    if (text) outline.push({ id, text: text.slice(0, 80), level: Number(level) });
    return `<h${level} id="${id}">${inner}</h${level}>`;
  });
  return { html: out, outline };
}

async function loadRow(id: string, now = new Date()): Promise<DetailRow | null> {
  const [row] = await sql<DetailRow[]>`
    SELECT ${ITEM_COLUMNS},
      CASE WHEN st.digest IS NOT NULL AND NOT p.suppress_original AND ${listedCondition(now)}
        AND ${ownFactEvidenceCondition()} THEN st.id END AS digest_story_id,
      (an.output->>'scope' = 'single' AND an.output->>'writer' IN ('understand','summarize')
        AND NOT (an.output ?| ARRAY['complaint','review','identityGuard'])
        AND coalesce(an.output->>'itemType','') <> 'marketing_buzz') AS measurements_allowed,
      a.title AS source_title, a.publication_time,
      an.output->'detailFacts' AS fact_lines, an.output->>'detailFactsHash' AS fact_hash,
      (an.id IS NOT NULL AND st.id IS NOT NULL AND ${ownFactEvidenceCondition()}) AS terms_allowed,
      CASE WHEN p.visibility = 'public' AND NOT p.suppress_original THEN
        (SELECT o.fields->'publicCorrections' FROM editorial_overrides o WHERE o.article_id = p.article_id)
      END AS corrections, CASE WHEN s.site_fulltext AND p.body_mode = 'full' THEN a.x_article->>'html' END AS x_article_html,
      a.body_html, a.body_text, a.body_status, a.cover, tr.body_html AS tr_html, tr.complete AS tr_complete,
      ${topicMembership()} AS topics, ${thinPageCondition()} AS thin, ${eventPageCondition(now)} AS event_page
    ${ITEM_FROM}
    LEFT JOIN analyses an ON an.id = p.analysis_id AND ${listedCondition(now)} AND ${matchesPublishedCopy}
    WHERE p.article_id = ${id} AND ${releasedCondition(now)}`;
  return row ?? null;
}

/**
 * The body a page reads in `language` when it has it, else in the other: Chinese is the article's own text
 * or a translation (shown even before it is complete), the original only the article's own. `page` turns
 * the HTML shown into what is sent, with its outline.
 */
function readingBody(
  language: "zh" | "original",
  zh: { html: string; kind: "translation" | "original" } | null,
  original: string | null,
  complete: boolean,
  page: (html: string) => { html: string; outline: OutlineEntry[] },
): Pick<SiteItemDetail, "body" | "outline" | "hasTranslation" | "bodyLanguage"> {
  const bodyLanguage = language === "original" && original ? "original" : zh?.html ? "zh" : "original";
  const shown = bodyLanguage === "zh" ? zh!.html : original;
  const sent = shown ? page(shown) : { html: shown, outline: [] };
  return {
    body: { zh: bodyLanguage === "zh" ? sent.html : null, original: bodyLanguage === "original" ? sent.html : null, zhKind: zh?.kind ?? null, complete },
    outline: sent.outline,
    hasTranslation: zh?.kind === "translation" && !!zh.html && !!original,
    bodyLanguage,
  };
}

/**
 * Public detail (rules.hasItemPage) in one language, Chinese unless the original is asked for.
 * Merged duplicates and items without a Chinese summary still keep a noindex page.
 * Withdrawn items (including low-relevance items withdrawn by projection) and hot_signal items return 404.
 */
export async function loadItemDetail(id: string, language: "zh" | "original" = "zh", now = new Date()): Promise<DetailResult> {
  const rowRead = loadRow(id, now);
  const relatedRead = sql<StoryRef[]>`
    SELECT DISTINCT st.public_id::text AS "publicId", st.title
    FROM fact_articles fa JOIN facts f ON f.id = fa.fact_id JOIN stories st ON st.id = f.story_id
    WHERE fa.article_id = ${id} AND fa.role <> 'mention' AND st.merged_into IS NULL
    ORDER BY "publicId" LIMIT 6`;
  const publicReads = Promise.all([relatedRead, firstDaily(id)]);
  // Missing and summary-only pages can return before these reads settle.
  void publicReads.catch(() => {});
  const row = await rowRead;
  if (!row || !hasItemPage({ visibility: row.visibility, sourceMode: row.source_mode })) return { kind: "not_found" };

  const summary = toItemSummary(row);
  if (row.visibility === "summary-only") {
    const item: SiteItemDetail = {
      ...summary,
      ...(row.suppress_original ? { originalSuppressed: true } : {}),
      selected: false,
      score: null,
      category: null,
      story: null,
      reason: null,
      tags: [],
      x: null,
      weibo: row.channel === "weibo" ? { author: summary.source.name } : null,
      readingMode: "summary-only",
      author: null,
      body: null,
      outline: [],
      relatedStories: [],
      topics: [],
      tagTopics: {},
      daily: null,
      indexable: false,
      googleNoindex: false,
      markdownAvailable: false,
      group: null,
      storyReports: [],
      storyReportCount: 0,
      hasTranslation: false,
      bodyLanguage: "original",
      originalLanguage: pageLanguage(row.language),
      mentions: await mentionsIn([summary.summary]),
    };
    return { kind: "found", item, row };
  }

  let x: SiteItemDetail["x"] = null;
  let reading: Pick<SiteItemDetail, "body" | "outline" | "hasTranslation" | "bodyLanguage"> = { body: null, outline: [], hasTranslation: false, bodyLanguage: "original" };
  if (showsPost(row)) {
    const post = xView(row, false, true);
    if (row.x_article_html) {
      // A long X Article reads as an article: what the post says besides its link, then the article as
      // its author laid it out, with pictures and an outline; selected, it is in Chinese as an article is.
      const html = xArticleBody(String(row.x_post?.text ?? ""), row.x_article_html);
      const chinese = isChineseText(row.x_article?.text ?? "", row.language);
      const zh = chinese ? { html, kind: "original" as const } : row.tr_html ? { html: row.tr_html, kind: "translation" as const } : null;
      reading = readingBody(language, zh, chinese ? null : html, chinese ? true : row.tr_complete ?? false, (shown) => withOutline(articleImages(shown, row.title)));
    } else {
      const text = post?.text ?? String(row.x_post?.text ?? row.body_text ?? "");
      // A post's text is sent as written: its headings make the outline, without anchors. One written in
      // Chinese is the Chinese text, as an article's own Chinese body is.
      const own = text.trim() ? textToHtml(text) : null;
      // Judged on what the author wrote, not on the 【X 长文】 mark joined to it.
      const written = row.x_article?.text ?? String(row.x_post?.text ?? row.body_text ?? "");
      const chinese = !post?.translation && !!own && isChineseText(written, row.language);
      if (post?.translation || own) reading = readingBody(language, post?.translation ? { html: textToHtml(post.translation), kind: "translation" } : chinese ? { html: own!, kind: "original" } : null, chinese ? null : own, true,
        (html) => ({ html, outline: withOutline(html).outline }));
    }
    if (post) {
      const { text: _text, translation: _translation, quoted, ...shown } = post;
      x = {
        ...shown,
        quoted: quoted && {
          authorName: quoted.authorName, handle: quoted.handle, url: quoted.url,
          html: textToHtml(quoted.text), translationHtml: quoted.translation ? textToHtml(quoted.translation) : null,
        },
      };
    }
  } else if (row.body_mode === "full" && row.body_html) {
    const chinese = isChineseBody(row);
    const zh = chinese ? { html: row.body_html, kind: "original" as const } : row.tr_html ? { html: row.tr_html, kind: "translation" as const } : null;
    reading = readingBody(language, zh, chinese ? null : row.body_html, chinese ? true : row.tr_complete ?? false,
      (html) => withOutline(articleImages(withCover(html, row.cover, row.body_html), row.title)));
  }

  // 只在缺正文时补事件背景。与事件页共用证据校验，撤稿或改稿后不能继续引用旧综述。
  const digestId = !reading.body && !row.corrections?.length && row.digest_story_id ? Number(row.digest_story_id) : null;
  const brief = !reading.body && !row.suppress_original && !row.corrections?.length;
  const detailFacts = brief ? currentDetailFacts(row) : undefined;
  const checkTerms = brief && row.terms_allowed && /订金|定金|上市|指导价|售价|权益|置换|免息|补贴|万元起|限时价|0息|零息/.test(row.title + " " + row.summary + " " + row.body_text?.slice(0, 3000));
  const [[related, daily], [g], holders, others, overview, purchaseTerms] = await Promise.all([
    publicReads,
    row.fact_id ? sql<{ public_id: string; reports: number; sources: number }[]>`
      SELECT f.public_id, count(p.article_id) AS reports, count(DISTINCT p.source_id) AS sources
      FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
      WHERE f.id = ${row.fact_id} AND ${evidenceCondition()} AND ${listedCondition(now)}
      GROUP BY f.public_id` : [],
    seatHolders([row], now),
    // 跨事实去重后统计总数，只读前 8 篇的文案。有公开更正的报道留链接，避免单独转述旧摘要。
    row.story_public_id ? sql<{
      id: string; title: string; summary: string | null; source_name: string; first_party: boolean;
      selected: boolean; url: string | null; published_at: Date | null; at: Date; total: number;
    }[]>`
      WITH reports AS (
        SELECT DISTINCT p.article_id AS id, s.name AS source_name, (s.tier = 'T1') AS first_party,
          p.selected, coalesce(p.published_at, p.discovered_at) AS at
        FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id JOIN sources s ON s.id = p.source_id
        WHERE f.story_id = (SELECT st.id FROM stories st WHERE st.public_id = ${row.story_public_id} AND st.merged_into IS NULL)
          AND p.article_id <> ${id} AND s.participation_mode = 'editorial' AND ${evidenceCondition()} AND ${listedCondition(now)}
      ), top_reports AS (
        SELECT *, count(*) OVER ()::int AS total FROM reports
        ORDER BY first_party DESC, selected DESC, at DESC, id LIMIT 8
      )
      SELECT r.*, p.title, CASE WHEN NOT p.suppress_original THEN p.url END AS url, p.published_at,
        CASE WHEN p.channel = 'news' AND NOT p.suppress_original AND char_length(p.summary) <= 200
          AND o.fields->'publicCorrections'->0 IS NULL THEN p.summary END AS summary
      FROM top_reports r JOIN publications p ON p.article_id = r.id LEFT JOIN editorial_overrides o ON o.article_id = r.id
      ORDER BY r.first_party DESC, r.selected DESC, r.at DESC, r.id` : [],
    digestId ? storyTexts([digestId], now, "item").then(texts => texts.get(digestId)) : null,
    checkTerms && row.fact_id ? reportedTerms(row.fact_id, now) : [],
  ]);
  const metrics = brief && row.terms_allowed && row.measurements_allowed && row.body_text &&
    (row.fact_lines == null || detailFacts) && !others.length && Number(g?.reports) === 1
    ? reportedMeasurements(row.body_text, row.title, [row.summary, row.reason, overview?.digest, ...(detailFacts ?? [])].join(" ")) : [];
  const supplements = [...new Set([...metrics, ...(detailFacts ?? [])])].slice(0, 3);
  const group = g ? {
    factId: g.public_id,
    reportCount: Number(g.reports),
    additionalSourceCount: Math.max(0, Number(g.sources) - 1),
  } : null;

  const storyReports = others.map(r => ({
    id: r.id, title: r.title, summary: r.summary, sourceName: publicSourceName(r.source_name),
    firstParty: r.first_party, selected: r.selected, originalUrl: r.url ? readerWeiboLink(r.url) : null,
    publishedAt: r.published_at?.toISOString() ?? null, timelineAt: r.at.toISOString(),
  }));

  // The reason goes with the seat; a report yielding it points to the one holding it.
  const sameEvent = holders.get(row.id) ?? null;
  const item: SiteItemDetail = {
    ...summary,
    ...(row.suppress_original ? { originalSuppressed: true } : {}),
    ...(row.corrections?.length ? { corrections: row.corrections.map(({ at, note }) => ({ at, note })) } : {}),
    x,
    weibo: row.channel === "weibo" ? { author: row.author ?? summary.source.name } : null,
    ...(sameEvent ? { reason: null, sameEvent } : {}),
    readingMode: "full",
    author: row.author,
    body: reading.body,
    outline: reading.outline,
    relatedStories: related,
    topics: topicLinks(row.topics),
    tagTopics: tagTopics(summary.tags),
    daily,
    indexable: row.indexable,
    googleNoindex: row.indexable && (row.thin || row.event_page),
    markdownAvailable: markdownAvailable(row),
    group,
    ...(supplements.length ? { detailFacts: supplements } : {}),
    ...(purchaseTerms.length ? { purchaseTerms } : {}),
    ...(overview?.digest ? { storyDigest: {
      text: overview.digest, reportCount: overview.digestReports, updatedAt: overview.digestUpdatedAt?.toISOString() ?? null,
    } } : {}),
    storyReports,
    storyReportCount: others[0]?.total ?? 0,
    hasTranslation: reading.hasTranslation,
    bodyLanguage: reading.bodyLanguage,
    originalLanguage: pageLanguage(row.language),
    mentions: await mentionsIn([summary.summary, overview?.digest ?? null]),
  };
  return { kind: "found", item, row };
}

/**
 * Same predicate for the export button and the export route: a public page with something to export
 * (a summary, the post where pages show it, or a full-text body).
 */
export function markdownAvailable(row: {
  visibility: string; source_mode: string; summary: string | null; body_mode: string; body_html?: string | null; channel: string; x_post: Record<string, any> | null;
}): boolean {
  if (row.visibility !== "public" || !hasItemPage({ visibility: row.visibility, sourceMode: row.source_mode })) return false;
  return !!row.summary || (showsPost(row) && (!!row.x_post?.text || !!row.x_post?.media?.length || !!row.x_post?.quoted?.text)) || (row.body_mode === "full" && !!row.body_html);
}

export async function exportMarkdown(id: string): Promise<{ filename: string; body: string } | null> {
  const row = await loadRow(id);
  if (!row || !markdownAvailable(row)) return null;
  const lines: string[] = [];
  lines.push(`# ${markdownText(row.title)}`, "", "> 标题、摘要或译文可能由 AI 生成，请对照原文核实。", "");
  const originalTitle = !row.suppress_original && publicOriginalTitle(row);
  if (originalTitle) lines.push(`> 原标题：${markdownText(originalTitle)}`, "");
  lines.push(`- 来源：${markdownText(publicSourceName(row.source_name))}`);
  // Without a reliable date from the original, the time it was collected says so.
  lines.push(row.published_at ? `- 发布时间：${row.published_at.toISOString()}` : `- 收录时间：${row.discovered_at.toISOString()}`);
  lines.push(`- ${SITE.name}：${itemUrl(row.id)}`);
  const original = !row.suppress_original && markdownOriginal(row.url);
  if (original) lines.push(`- ${original.profile ? "博主主页" : "原文"}：${original.url}`);
  lines.push("");
  for (const { at, note } of row.corrections ?? []) lines.push(`> 事实更正 · ${at} · ${markdownText(note)}`, "");
  if (row.summary) lines.push("## 摘要", "", markdownText(row.summary), "");
  if (row.selected && row.seat && row.reason) lines.push(`## ${ITEM_COPY.reasonLabel}`, "", markdownText(row.reason), "");
  if (showsPost(row) && row.x_post) {
    const post = xView(row);
    if (row.x_article_html) {
      // As an article's body is exported: a complete translation first, then the article as its page reads it.
      const written = { language: row.language, body_text: row.x_article?.text ?? "" };
      const translation = exportTranslation({ ...written, tr_html: row.tr_html, tr_complete: row.tr_complete });
      if (translation) lines.push("## 正文 · 中文译文", "", bodyToMarkdown(translation, row.url), "");
      lines.push(isChineseBody(written) ? "## 正文" : "## 正文 · 原文", "", bodyToMarkdown(xArticleBody(String(row.x_post.text ?? ""), row.x_article_html), row.url), "");
    } else if (post?.text) lines.push("## 正文", "", post.text, "");
    if (post?.translation) lines.push("## 中文译文", "", post.translation, "");
    for (const media of post?.media ?? []) {
      const url = media.url.startsWith("/") ? siteUrl(media.url) : media.url;
      lines.push(media.kind === "image" ? `![${media.alt ?? ""}](${url})` : `[视频](${url})`, "");
    }
    const q = post?.quoted;
    if (q?.text) lines.push(`## 引用 @${q.handle ?? ""}`, "", ...String(q.text).split("\n").map((l) => `> ${l}`), "", ...(q.url ? [q.url, ""] : []));
    if (q?.text && q.translation) lines.push("### 引用中文译文", "", ...q.translation.split("\n").map((l) => `> ${l}`), "");
  } else if (!row.suppress_original && row.body_mode === "full" && row.body_html) {
    const translation = exportTranslation(row);
    if (translation) lines.push("## 正文 · 中文译文", "", bodyToMarkdown(withCover(translation, row.cover, row.body_html), row.url), "");
    lines.push(isChineseBody(row) ? "## 正文" : "## 正文 · 原文", "", bodyToMarkdown(withCover(row.body_html, row.cover, row.body_html), row.url), "");
  }
  return { filename: `${SITE.mcpPrefix}-${row.id}.md`, body: lines.join("\n").replace(/\n{3,}/g, "\n\n") };
}
