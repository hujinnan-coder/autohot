// Public read layer, item level. Every exit (site API, v1, RSS, MCP, sitemap) reads
// items through these columns and views; which rows are public is decided by scope.ts.
import { CATEGORY_KEYS, toPublicApiCategory, type CategoryKey, type ChannelKey, type PublicApiCategoryKey } from "@aihot/contracts/taxonomy";
import { STORY_INDEX_MIN_REPORTS, type FeedItemSummary, type ItemSummary, type MediaView, type XPostView } from "@aihot/contracts/site";
import { POLICY } from "@aihot/site";
import { sql, type Db } from "../db.ts";
import { isChineseText } from "../lib/text.ts";
import type { Cover } from "../content/cover.ts";
import { extremeAspect } from "../media/probe.ts";
import type { MediaItem } from "../content/materials.ts";
import { isEmptyOrLinkOnly, withXArticle } from "../content/posts.ts";
import { readerWeiboLink } from "./links.ts";
import { proxiedImage, proxiedImageSet } from "../media/imgproxy.ts";
import { sourceOwnsPost } from "../sources/account.ts";
import { holdSeatRepresentative, REPRESENTATIVE_COLUMNS, type RepresentativeRow } from "./representative.ts";
import { displayTags, latestWeiboBySource, publicSourceName } from "./rules.ts";
import { ownFactEvidenceCondition, seatedCondition, storyReportThresholdCondition } from "./scope.ts";

export interface ItemRow {
  id: string;
  title: string;
  original_title: string | null;
  summary: string | null;
  reason: string | null;
  category: string | null;
  tags: string[];
  score: number | null;
  selected: boolean;
  channel: ItemSummary["channel"];
  source_id: string;
  url: string;
  published_at: Date | null;
  discovered_at: Date;
  timeline_at: Date;
  /** Holds its fact's selected seat (publish.ts settleSeats). */
  seat: boolean;
  visibility: string;
  body_mode: "full" | "summary";
  suppress_original?: boolean;
  indexable: boolean;
  fact_id: number | null;
  source_name: string;
  source_icon_url: string | null;
  /** Participation mode of the source now (editorial, hot_signal, isolated). */
  source_mode: string;
  x_post: Record<string, any> | null;
  /** Saved long article, projected only where the publication allows full text; lists leave out its page HTML. */
  x_article: { title?: string; text?: string; html?: string | null } | null;
  /** Current source icon only when that account is this post's author. */
  author_avatar_url?: string | null;
  author: string | null;
  language: string | null;
  story_public_id: string | null;
  story_title: string | null;
  zh_text: string | null;
  /** Chinese translation of the post an X post quotes. */
  quoted_zh: string | null;
  media?: MediaItem[] | null;
  cover?: Cover | null;
}

/** Columns every item listing selects. Internal judgement details never leave this layer. */
export const ITEM_COLUMNS = sql`
  p.article_id, p.article_id AS id, p.title, p.original_title, p.summary, p.reason, p.category, p.tags, p.score,
  p.selected, p.seat, p.channel, p.source_id, p.url, p.published_at, p.discovered_at, p.timeline_at, p.visibility,
  CASE WHEN s.site_fulltext THEN p.body_mode ELSE 'summary' END AS body_mode, p.suppress_original, p.indexable, p.fact_id, s.name AS source_name, s.icon_url AS source_icon_url,
  s.participation_mode AS source_mode,
  CASE WHEN NOT p.suppress_original THEN a.x_post END AS x_post,
  CASE WHEN s.site_fulltext AND p.body_mode = 'full' AND NOT p.suppress_original THEN a.x_article - 'html' END AS x_article,
  a.author, a.language,
  CASE WHEN NOT p.suppress_original AND s.kind = 'x_search' AND ${sourceOwnsPost(sql`s.config`, sql`a.x_post->>'handle'`)} THEN s.icon_url END AS author_avatar_url,
  st.public_id::text AS story_public_id, st.title AS story_title,
  CASE WHEN p.channel = 'x' AND NOT p.suppress_original
    AND coalesce(a.x_article->>'text', '') = '' AND coalesce(a.x_article->>'html', '') = ''
    THEN tr.body_text END AS zh_text,
  CASE WHEN NOT p.suppress_original THEN qt.text_zh END AS quoted_zh`;

export const FEED_ITEM_COLUMNS = sql`${ITEM_COLUMNS},
  CASE WHEN NOT p.suppress_original AND (p.channel = 'weibo' OR p.selected) THEN a.media END AS media,
  CASE WHEN NOT p.suppress_original AND p.selected THEN a.cover END AS cover`;

/** Public API listings never render article bodies, X media or story metadata. */
export type ApiItemRow = Pick<ItemRow, "id" | "channel" | "title" | "original_title" | "summary" | "source_name" | "url" | "published_at" | "discovered_at" | "category" | "score" | "selected" | "reason">;
/** All-mode keeps the seat marker; selected-mode rows have already been picked by the timeline. */
export function apiItemColumns(timelineSelected: boolean) {
  return sql`p.article_id, p.article_id AS id, p.title, p.channel, p.original_title, p.summary, s.name AS source_name, p.url,
    p.published_at, p.discovered_at, p.category, p.score,
    ${timelineSelected ? sql`p.selected` : sql`(p.selected AND p.seat)`} AS selected, p.reason`;
}
export const API_ITEM_FROM = sql`FROM publications p JOIN sources s ON s.id = p.source_id`;

/** A translation of an older revision is left out: the original changed after it (the worker translates it again). */
export const ITEM_FROM = sql`
  FROM publications p
  JOIN sources s ON s.id = p.source_id
  JOIN articles a ON a.id = p.article_id
  LEFT JOIN stories st ON st.id = p.story_id AND st.merged_into IS NULL
  LEFT JOIN translations tr ON tr.article_id = p.article_id AND tr.lang = 'zh' AND tr.revision >= a.revision
  LEFT JOIN quote_translations qt ON p.channel = 'x' AND qt.tweet_id = substring(a.x_post->'quoted'->>'url' from '/status/([0-9]+)')`;

export function channelCondition(channel: ChannelKey | null | undefined) {
  if (!channel || channel === "all") return sql``;
  if (channel === "firstParty") return sql`AND p.source_id IN (SELECT id FROM sources WHERE tier = 'T1')`;
  return sql`AND p.channel = ${channel}`;
}

/** The website's filter: one of its own categories. */
export function categoryCondition(category: CategoryKey | null | undefined) {
  if (!category) return sql``;
  return sql`AND p.category = ${category}`;
}

/** The public API's, RSS's and MCP's filter: every category the site publishes as this one (PUBLIC_CATEGORIES). */
export function publicCategoryCondition(category: PublicApiCategoryKey | null | undefined) {
  if (!category) return sql``;
  return sql`AND p.category IN ${sql(CATEGORY_KEYS.filter((k) => toPublicApiCategory(k) === category))}`;
}

export function tagCondition(tag: string | null | undefined) {
  if (!tag) return sql``;
  return sql`AND p.tags @> ${[tag]}::text[]`;
}

function mediaView(m: Record<string, any>, mode: "card" | "thumb" | "full" = "thumb", responsive = false): MediaView | null {
  const url = proxiedImage(m.url, mode);
  if (!url) return null;
  const srcSet = responsive ? proxiedImageSet(m.poster ?? m.url, mode === "full" ? "body" : "card") : null;
  return {
    kind: m.kind === "video" ? "video" : "image",
    url,
    ...(responsive && mode !== "full" ? { fullUrl: proxiedImage(m.url, "full")! } : {}),
    ...(srcSet ? { srcSet } : {}),
    width: typeof m.width === "number" ? m.width : null,
    height: typeof m.height === "number" ? m.height : null,
    alt: m.alt ?? null,
    poster: m.poster ? proxiedImage(m.poster, mode === "card" ? "card" : "thumb") : null,
  };
}

export function xView(row: Pick<ItemRow, "x_post" | "zh_text"> & Partial<Pick<ItemRow, "quoted_zh" | "author_avatar_url" | "x_article">>, compact = false, responsive = compact): XPostView | null {
  const x = withXArticle(row.x_post, row.x_article ?? null);
  if (!x) return null;
  const quoted = x.quoted && typeof x.quoted === "object"
    ? {
      authorName: String(x.quoted.authorName ?? ""), handle: String(x.quoted.handle ?? ""), text: String(x.quoted.text ?? ""), url: String(x.quoted.url ?? ""),
      translation: !isEmptyOrLinkOnly(String(x.quoted.text ?? "")) && row.quoted_zh && row.quoted_zh.trim() !== String(x.quoted.text ?? "").trim() ? row.quoted_zh : null,
    }
    : null;
  const media = ((x.media ?? []) as Array<Record<string, any>>)
    .map((raw) => ({ raw, view: mediaView(raw, compact || !responsive ? "thumb" : "full", responsive) }))
    .filter((entry): entry is { raw: Record<string, any>; view: MediaView } => entry.view !== null);
  const avatarUrl = row.author_avatar_url ?? x.avatarUrl;
  const avatarSrcSet = responsive ? proxiedImageSet(avatarUrl, "avatar") : null;
  return {
    authorName: String(x.authorName ?? x.handle ?? ""),
    handle: String(x.handle ?? ""),
    avatarUrl: proxiedImage(avatarUrl, "avatar"),
    ...(avatarSrcSet ? { avatarSrcSet } : {}),
    text: String(x.text ?? ""),
    // The same translation column can hold the whole long article. Only show a short post’s own translation here.
    translation: !row.x_article?.text && !isEmptyOrLinkOnly(String(x.text ?? "")) && row.zh_text && row.zh_text.trim() !== String(x.text ?? "").trim() ? row.zh_text : null,
    quoted,
    article: !!row.x_article?.text,
    // A multi-image list grid is 112 CSS px wide; one image can be 240 px. Keep 3x pixels for both.
    // Detail retains full media for the lightbox; srcSet bounds the displayed image.
    media: media.map(({ raw, view }) => compact && media.length > 1 ? mediaView(raw, "card", responsive)! : view),
  };
}

/**
 * Whether pages show an X post's own text and media. A site that counts them as full text shows them
 * only where the source allows full text, as it does an article's body.
 */
export function showsPost(row: { channel: string; body_mode: string; suppress_original?: boolean }): boolean {
  return row.channel === "x" && !row.suppress_original && (!POLICY.xPostIsFullText || row.body_mode === "full");
}

/** A page's own text shorter than this is one standard post's worth (280 characters) or less. */
export const THIN_PAGE_CHARS = 300;

/**
 * A thin article page, over ITEM_FROM: its own text, as the page shows it (the post with its long article
 * where pages show posts, else the full text), runs under THIN_PAGE_CHARS, so the page says no more than its
 * summary (about 150 characters) already does. All engines are asked not to index it. Sitemaps and
 * notifications leave it out. A page an editor marked for
 * indexing is never thin. Counted on the article itself, never its translation, so a translation arriving
 * later does not flip the decision.
 */
export function thinPageCondition() {
  const post = POLICY.xPostIsFullText
    ? sql`p.channel = 'x' AND NOT p.suppress_original AND s.site_fulltext AND p.body_mode = 'full'`
    : sql`p.channel = 'x' AND NOT p.suppress_original`;
  return sql`(p.seo_indexed_at IS NULL AND CASE
    WHEN ${post} THEN char_length(CASE WHEN a.x_post IS NULL THEN coalesce(a.body_text, '') ELSE coalesce(a.x_post->>'text', '') END)
      + CASE WHEN s.site_fulltext AND p.body_mode = 'full' THEN char_length(coalesce(a.x_article->>'text', '')) ELSE 0 END
    WHEN s.site_fulltext AND p.body_mode = 'full' AND a.body_html IS NOT NULL THEN char_length(coalesce(a.body_text, ''))
    ELSE 0 END < ${THIN_PAGE_CHARS})`;
}

/**
 * The article's own event (`st`, over ITEM_FROM) gathers STORY_INDEX_MIN_REPORTS public reports or more, so the
 * event page stands for them in search. As with a thin page, all engines get noindex, and
 * sitemaps and notifications omit the article. A page an editor marked for indexing stays. The reports are counted as the
 * event page counts them; inside the count, `p` and `s` are the event's reports, not the article.
 */
export function eventPageCondition(now: Date) {
  return sql`(p.seo_indexed_at IS NULL AND st.id IS NOT NULL AND ${storyReportThresholdCondition(now, STORY_INDEX_MIN_REPORTS)})`;
}

/** A legacy X source title may contain the complete post. */
export function publicOriginalTitle(row: Pick<ItemRow, "channel" | "original_title">) {
  return POLICY.xPostIsFullText && row.channel === "x" ? null : row.original_title;
}

export function toItemSummary(row: ItemRow, avatar: "avatar" | "avatar-48" = "avatar"): ItemSummary {
  const iconUrl = proxiedImage(row.source_icon_url, avatar);
  return {
    id: row.id,
    title: row.title,
    originalTitle: publicOriginalTitle(row),
    summary: row.summary,
    reason: row.selected ? row.reason : null,
    source: { name: publicSourceName(row.source_name), ...(iconUrl ? { iconUrl } : {}) },
    links: { original: readerWeiboLink(row.url) },
    publishedAt: row.published_at?.toISOString() ?? null,
    discoveredAt: row.discovered_at.toISOString(),
    timelineAt: row.timeline_at.toISOString(),
    category: (row.category as CategoryKey | null) ?? null,
    tags: displayTags(row.tags),
    score: row.score === null ? null : Math.round(Number(row.score)),
    selected: row.selected,
    channel: row.channel,
    story: row.story_public_id ? { publicId: row.story_public_id, title: row.story_title ?? "" } : null,
  };
}

type CardImages = Pick<ItemRow, "selected" | "suppress_original" | "channel" | "body_mode" | "cover" | "media">;

/** 与热点卡一致。已知宽度至少 480，极端比例的竖长截图或超宽拼接图不裁进封面框。 */
export function cardImage(m: MediaItem): boolean {
  return !!m && m.kind === "image" && (m.width ?? 800) >= 480 && !extremeAspect(m);
}

function feedCover(row: CardImages, weiboImage: MediaView | undefined): FeedItemSummary["cover"] {
  if (!row.selected || row.suppress_original || (row.channel === "x" && !showsPost(row))) return null;
  if (weiboImage) return { url: weiboImage.url, srcSet: weiboImage.srcSet };
  const picture = (source: string | undefined) => {
    const url = proxiedImage(source, "thumb");
    return url ? { url, srcSet: proxiedImageSet(source, "hero") ?? undefined } : null;
  };
  return picture(row.cover && !extremeAspect(row.cover) ? row.cover.url : undefined)
    ?? picture(row.media?.find(cardImage)?.url);
}

/** Also used when checking whether a summary card still lends a picture to the proxy. */
export function feedPictures(row: CardImages) {
  const weiboMedia: MediaView[] = [];
  if (row.channel === "weibo" && !row.suppress_original) {
    for (const m of row.media ?? []) {
      if (m.kind !== "image") continue;
      const view = mediaView(m, "card", true);
      if (!view) continue;
      const { width, height, ...image } = view;
      weiboMedia.push({ ...image, ...(width != null ? { width } : {}), ...(height != null ? { height } : {}) });
      if (weiboMedia.length === 3) break;
    }
  }
  return { weiboMedia, cover: feedCover(row, weiboMedia[0]) };
}

/** Project the shared public article into the exact fields a site card renders. */
export function toFeedItemSummary(row: ItemRow): FeedItemSummary {
  // Feed bylines show a 16px icon, including on 3× screens.
  const item = toItemSummary(row, "avatar-48");
  const x = showsPost(row) ? xView(row, true) : null;
  const { weiboMedia, cover } = feedPictures(row);
  return {
    id: item.id, title: item.title, summary: item.summary ?? (x?.text || null), reason: item.reason,
    source: item.source, publishedAt: item.publishedAt, timelineAt: item.timelineAt,
    category: item.category, tags: item.tags, score: item.score, selected: item.selected, channel: item.channel,
    x: x ? {
      authorName: x.authorName, handle: x.handle, avatarUrl: x.avatarUrl,
      ...(x.avatarSrcSet ? { avatarSrcSet: x.avatarSrcSet } : {}), media: x.media, article: x.article,
      quoted: x.quoted ? { authorName: x.quoted.authorName, handle: x.quoted.handle, text: x.quoted.text, translation: x.quoted.translation } : null,
    } : null,
    // Weibo posts render as social cards: the account name (not the feed's source label) next to the avatar.
    weibo: item.channel === "weibo" ? {
      author: row.author ?? item.source.name,
      ...(weiboMedia.length ? { media: weiboMedia } : {}),
    } : null,
    ...(cover ? { cover } : {}),
  };
}

/** Flat lists show every report. Only the representative keeps its recommendation. */
export async function browseItems(rows: ItemRow[], now: Date): Promise<FeedItemSummary[]> {
  const holders = await seatHolders(rows, now);
  return rows.map((row) => {
    const item = toFeedItemSummary(row);
    const sameEvent = holders.get(row.id);
    return sameEvent ? { ...item, reason: null, sameEvent } : item;
  });
}

/**
 * Every exit uses the same language decision as writing and translation.
 */
export function isChineseBody(a: { language?: string | null; body_text?: string | null }): boolean {
  return isChineseText(a.body_text ?? "", a.language);
}

/** The complete Chinese translation an export (Markdown, full RSS) carries; a page also shows a partial one. */
export function exportTranslation(a: { language?: string | null; body_text?: string | null; tr_html?: string | null; tr_complete?: boolean | null }): string | null {
  return !isChineseBody(a) && a.tr_html && a.tr_complete ? a.tr_html : null;
}

/**
 * For listed rows that are selected but yield a seat: their account's latest Weibo post, the press
 * report that owns their story, or their fact's representative. (The home timeline folds these into
 * reading groups; flat lists say which report stands for them.)
 */
export async function seatHolders(rows: ItemRow[], now: Date, db: Db = sql): Promise<Map<string, { id: string; title: string }>> {
  const yielding = rows.filter((r) => r.selected && !r.seat && r.fact_id !== null);
  if (!yielding.length) return new Map();
  type Holder = RepresentativeRow & Pick<ItemRow, "channel" | "source_id" | "title"> & {
    fact_id: number; article_id: string; seated: boolean; evidence: boolean;
  };
  const factIds = [...new Set(yielding.map((r) => Number(r.fact_id)))];
  const holders = await db<Holder[]>`
    SELECT p.fact_id, p.article_id, p.source_id, p.channel, p.title, p.body_mode, p.score, p.timeline_at,
      ${REPRESENTATIVE_COLUMNS},
      (${seatedCondition(now)}) AS seated, ${ownFactEvidenceCondition()} AS evidence
    FROM publications p JOIN sources s ON s.id = p.source_id JOIN facts f ON f.id = p.fact_id
    WHERE p.fact_id IN ${db(factIds)}
      AND p.visibility = 'public' AND p.selected AND p.seat`;
  const byFact = Map.groupBy(holders, (h) => Number(h.fact_id));
  const targets = new Map([...byFact].map(([factId, members]) => {
    const representative = holdSeatRepresentative(members)!;
    const weibo = latestWeiboBySource(members.filter((m) => m.channel === "weibo" && m.evidence));
    return [factId, { representative, weibo }] as const;
  }));

  // Only Weibo retellings without a holder on their own fact need earlier press from the story.
  // A holder not yet visible still takes precedence, but must not be linked.
  const missing = new Set<number>();
  for (const row of yielding) {
    const id = Number(row.fact_id);
    if (row.channel === "weibo" && !targets.has(id)) missing.add(id);
  }
  const storyFacts = missing.size
    ? await db<{ fact_id: number; story_id: number }[]>`SELECT id AS fact_id, story_id FROM facts WHERE id IN ${db([...missing])} AND story_id IS NOT NULL`
    : [];
  const storyIds = [...new Set(storyFacts.map((f) => f.story_id))];
  const press = storyIds.length
    ? await db<(RepresentativeRow & { article_id: string; title: string; story_id: number; seated: boolean })[]>`
      SELECT p.article_id, p.source_id, p.title, p.body_mode, p.score, p.timeline_at, f.story_id, true AS seated, ${REPRESENTATIVE_COLUMNS}
      FROM publications p JOIN sources s ON s.id = p.source_id JOIN facts f ON f.id = p.fact_id
      WHERE f.story_id IN ${db(storyIds)} AND p.channel <> 'weibo' AND ${seatedCondition(now)}`
    : [];
  const pressByStory = Map.groupBy(press, (p) => p.story_id);
  const factStory = new Map(storyFacts.map((f) => [f.fact_id, f.story_id]));
  const earlierPress = (row: ItemRow) => {
    const storyId = factStory.get(Number(row.fact_id));
    const reports = storyId !== undefined ? pressByStory.get(storyId) : null;
    return reports ? holdSeatRepresentative(reports.filter((pr) => pr.timeline_at < row.timeline_at)) : null;
  };
  return new Map(yielding.flatMap((row) => {
    const fact = targets.get(Number(row.fact_id));
    const holder = row.channel === "weibo"
      ? fact?.weibo.get(row.source_id) ?? fact?.representative ?? earlierPress(row)
      : fact?.representative;
    return holder?.seated ? [[row.id, { id: holder.article_id, title: holder.title }] as const] : [];
  }));
}
