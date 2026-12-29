// First-party site API (/api/site/*). Not a public API: it may evolve with the website,
// but it is served from the same public read layer as v1, RSS and MCP.
import type { MentionTarget } from "./mentions.ts";
import type { CategoryKey, ChannelKey } from "./taxonomy.ts";
import { isoWeekRange, monthDay } from "./time.ts";

// A Weibo placeholder leads to the account, not to a citable post.
export const WEIBO_PROFILE = /^https:\/\/m\.weibo\.cn\/u\/\d+$/;

export interface SourceRef {
  /** The name readers see (publication/rules.ts publicSourceName), as is every source name here. */
  name: string;
  /** The proxied source icon, included only when the source has an icon to display. */
  iconUrl?: string | null;
}

export interface MediaView {
  kind: "image" | "video";
  url: string;
  /** Full image for an on-demand viewer; list previews stay small. */
  fullUrl?: string;
  width?: number | null;
  height?: number | null;
  alt: string | null;
  poster: string | null;
  srcSet?: string;
}

/** The image proxy's AVIF variant of a rendition: its mode with this suffix, under the rendition's own signature. */
export const AVIF_MODE_SUFFIX = "-avif";

/** A proxied srcset's candidates as their AVIF variants, for a <picture> source ahead of the img's own. */
export function avifCandidates(srcSet: string): string {
  return srcSet.replace(/([?&]mode=[a-z0-9-]+)(?=&)/g, `$1${AVIF_MODE_SUFFIX}`);
}

/**
 * The post an item quotes, as its page shows it: its words and their translation as HTML from the same
 * renderer as the post's own text and the full RSS (paragraphs, lists, addresses as short links).
 */
export interface QuotedPostView {
  authorName: string;
  handle: string;
  url: string;
  html: string;
  translationHtml: string | null;
}

export interface XPostView {
  authorName: string;
  handle: string;
  avatarUrl: string | null;
  avatarSrcSet?: string;
  text: string;
  translation: string | null;
  /** translation: Chinese translation of the quoted post, when it is in another language. */
  quoted: { authorName: string; handle: string; text: string; url: string; translation: string | null } | null;
  media: MediaView[];
  /** The post publishes a long X Article: its page reads like an article, under a headline. */
  article: boolean;
}

export interface StoryRef {
  publicId: string;
  title: string;
}

/** What every site answer about an article carries; a card and a page each add the X post in their own form. */
export interface ItemSummary {
  id: string;
  title: string;
  originalTitle: string | null;
  summary: string | null;
  reason: string | null;
  source: SourceRef;
  links: { original: string };
  publishedAt: string | null;
  discoveredAt: string;
  timelineAt: string;
  category: CategoryKey | null;
  tags: string[];
  score: number | null;
  selected: boolean;
  channel: "news" | "x" | "weibo";
  story: StoryRef | null;
}

/** The fields rendered by a site feed card; full original text lives in the item detail. */
export interface FeedItemSummary extends Pick<ItemSummary, "id" | "title" | "summary" | "reason" | "source" | "publishedAt" | "timelineAt" | "category" | "tags" | "score" | "selected" | "channel"> {
  x: (Pick<XPostView, "authorName" | "handle" | "avatarUrl" | "avatarSrcSet" | "media" | "article"> & {
    quoted: Omit<NonNullable<XPostView["quoted"]>, "url"> | null;
  }) | null;
  /** A Weibo post renders as a social card: its author's name next to the source avatar (parts.tsx). */
  weibo: { author: string; media?: MediaView[] } | null;
  cover?: { url: string; srcSet?: string } | null;
  /**
   * A selected report whose fact is represented by another report (全部动态 and search): that report,
   * so the card can say "同一件事，精选收录的是《…》" instead of claiming a seat of its own.
   */
  sameEvent?: { id: string; title: string } | null;
  /** Following only. The newest report of this exact fact in the same response. */
  sameFactAs?: string;
}

export interface GroupInfo {
  factId: string;
  /** Other public sources reporting this same news fact, under the current filters. */
  additionalSourceCount: number;
  /** Distinct public reports of this fact. */
  reportCount: number;
  /**
   * The selected reports of this fact under the current filters. The timeline's reader-side unread
   * filter keeps a group while any of them is unread; the timeline fills it, other callers omit it.
   */
  memberIds?: string[];
}

export interface TimelineCard {
  /** Only for cards representing a fact. The home page previews its visible siblings. */
  storyPublicId?: string;
  key: string;
  anchorAt: string;
  item: FeedItemSummary;
  group: GroupInfo | null;
}

// The API embeds the lead picture and the page prioritizes it. A social thumbnail
// or video still takes precedence over any later news cover. Two text-only cards
// can leave the third picture above the fold, but never load more than two eagerly.
export function firstScreenPictures(cards: TimelineCard[]) {
  return cards.slice(0, 3).filter(({ item }) =>
    item.channel === "news" ? !!item.cover : !!(item.x ?? item.weibo)?.media?.length
  ).slice(0, 2);
}

export interface HotStripEntry {
  rank: number;
  title: string;
  heat: number;
  trend: "up" | "down" | "flat" | "new" | "unknown";
  storyPublicId: string | null;
  itemId: string | null;
  participants: HotParticipant[];
  participantCount: number;
}

export interface TimelineFilters {
  channel: ChannelKey;
  category: CategoryKey | null;
  tag: string | null;
}

export interface TimelineResponse {
  localPreview?: true;
  filters: TimelineFilters;
  cards: TimelineCard[];
  nextCursor: string | null;
  hot: HotStripEntry[] | null;
  dayCounts: Record<string, number>;
}

export interface PoolResponse {
  filters: TimelineFilters & { q: string | null; tab: "time" | "relevance"; searchedTerms?: string[]; fields?: string[] };
  /** Only the pool requests the field picker. Slugs come from the existing direction topics. */
  fieldOptions?: { slug: string; name: string }[];
  items: FeedItemSummary[];
  page: number;
  pageCount: number;
  total: number;
  todayCount: number;
  freshness: string;
}

export interface OutlineEntry {
  id: string;
  text: string;
  level: number;
}

export interface PublicCorrection { at: string; note: string }

/**
 * An article page (/api/site/items/:id) in one language: Chinese (the article itself or its translation)
 * unless …/original asks for the original. Only the body shown is sent, with its outline.
 */
export interface SiteItemDetail extends ItemSummary {
  /** Do not reproduce the original as a source citation in machine-readable output. */
  originalSuppressed?: true;
  corrections?: PublicCorrection[];
  /** The post with all its media; its text is the body, and the post it quotes is set as that body is. */
  x: (Omit<XPostView, "text" | "translation" | "quoted"> & { quoted: QuotedPostView | null }) | null;
  /** Selected, but its fact's seat is held by this report: marked 同事件, without a reason of its own. */
  sameEvent?: { id: string; title: string } | null;
  /** A Weibo post's account name for the social card's source line (parts.tsx); null for other channels. */
  weibo: { author: string } | null;
  readingMode: "full" | "summary-only";
  author: string | null;
  /** Whitelisted HTML of the language shown; the other one is null. */
  body: { zh: string | null; original: string | null; zhKind: "translation" | "original" | null; complete: boolean } | null;
  outline: OutlineEntry[];
  relatedStories: StoryRef[];
  /** The topics the report belongs to. */
  topics: TopicLink[];
  /** Of its tags, each that is a topic's own (a direction's or a form's, or the tag shown for a company), with that topic's slug. */
  tagTopics: Record<string, string>;
  /** The first daily that carries it, while that issue lists it: the issue's key, and whether the issue leads with it. */
  daily: { key: string; lead: boolean } | null;
  indexable: boolean;
  /** Legacy field name. A short article or one represented by its event asks all engines not to index it. */
  googleNoindex: boolean;
  markdownAvailable: boolean;
  group: GroupInfo | null;
  /** 原稿补充事实，只含已核验的本站转述。 */
  detailFacts?: string[];
  /** 同一事实中各篇当时明确写明的条件。每项保留独立出处。 */
  purchaseTerms?: {
    text: string;
    sources: { name: string; url: string; publishedAt: string }[];
  }[];
  /** A saved overview of this event, only while its original public evidence still stands. */
  storyDigest?: { text: string; reportCount: number; updatedAt: string | null };
  /** Up to eight other listed reports of the event, first-party sources first. */
  storyReports: {
    id: string; title: string; summary: string | null; sourceName: string; selected: boolean; firstParty: boolean;
    originalUrl: string | null; publishedAt: string | null; timelineAt: string | null;
  }[];
  /** Total number of other reports, including those shown. */
  storyReportCount: number;
  hasTranslation: boolean;
  bodyLanguage: "zh" | "original";
  /**
   * The language the original is written in, as its BCP 47 tag, when it is not Chinese and the tag is one
   * a page can say (lib/text.ts pageLanguage): the text the page shows in it carries it as `lang`.
   */
  originalLanguage: string | null;
  /** The pages its summary names (mentions.ts). */
  mentions: MentionTarget[];
}

/** A fact's public reports under the list's filters: what "另外 N 家也报道了" opens. */
export interface GroupReport {
  sameTitle?: { differentSummary: boolean; summary: string | null };
  id: string;
  title: string;
  source: SourceRef;
  timelineAt: string;
  originalUrl: string;
}

export interface GroupReportsResponse {
  factId: string;
  reports: GroupReport[];
}

// Hot ranking and stories

/** Home and hot-ranking faces show the same maximum number of editorial participants. */
export const HOT_FACE_LIMIT = 6;

export interface HotParticipant {
  name: string;
  kind: "editorial" | "signal";
  /** Only visible faces carry images: the source's icon or its latest collected X avatar (proxied). */
  iconUrl?: string | null;
  iconSrcSet?: string;
}


/** Statistics shared by the top ten cards and the compact rows on the full board. */
export interface HotBoardRow {
  rank: number;
  story: StoryRef;
  heat: number;
  trend: "up" | "down" | "flat" | "new" | "unknown";
  trendPct: number | null;
  badges: Array<"surge" | "new" | "rising">;
  participantCount: number;
  sourceCount: number;
}

export interface HotEntryView extends HotBoardRow {
  sourceNames: string[];
  participants: HotParticipant[];
  /** Hourly heat over the 24 hours up to the ranking, oldest first; null where no comparable snapshot exists. */
  spark: Array<number | null>;
  /** A card excerpt of the story's AI digest, else its fact statement; full text is on the event page. */
  summary: string | null;
  /** The latest development, one line. */
  latest: string | null;
  /** A picture from the story's public reports (the representative first), for the leading cards. */
  cover: { url: string; srcSet?: string; width: number | null; height: number | null } | null;
}

export interface HotResponse {
  computedAt: string | null;
  windowHours: number;
  entries: HotEntryView[];
  /** Only on the full board, following the top ten in the same snapshot. */
  more?: HotBoardRow[];
}

export interface HeatPoint {
  hour: string;
  heat: number;
  participants: number;
}

export interface StoryReportView {
  undated?: boolean;
  evidence?: "restatement" | "supplement";
  corrections?: PublicCorrection[];
  id: string;
  title: string;
  summary: string | null;
  source: SourceRef & { firstParty: boolean };
  publishedAt: string;
  selected: boolean;
}

/**
 * What the fact's current report stands for (站长 2026-12-02): the party involved confirmed it, an
 * account with surer sources than the earlier reports, a trusted outlet, or the first report of the news.
 */
export type StoryTrack = "party" | "fullest" | "authority" | "first" | "representative";

export interface StoryFactView {
  firstReportId: string;
  firstSeenAt: string;
  latestSeenAt: string;
  factId: string;
  title: string;
  firstReportAt: string;
  reportCount: number;
  representative: StoryReportView;
  track: StoryTrack;
  /** The earlier reports of the news that added something, oldest first (the first report, then each with sources of its own). */
  chain: StoryReportView[];
}

/**
 * An event page stands for its reports in search once it gathers this many public reports (reportCount):
 * with fewer it only repeats its one report's page, so it is noindex and neither the sitemap nor change
 * notifications list it; with as many, its reports' own pages leave Google to it (2026-11-09).
 */
export const STORY_INDEX_MIN_REPORTS = 2;

/** An event page as a list names it: the story archive and a topic's events both list the events the sitemap does. */
export interface StoryListEntry {
  publicId: string;
  title: string;
  /** When the event was first reported. */
  firstReportAt: string;
  /** Its public reports, as its page counts them. */
  reportCount: number;
}

/** The story archive (/stories): every event page, reached from the day it was first reported. */
export interface StoryArchiveIndex {
  total: number;
  days: Array<{ date: string; count: number; pages: number }>;
}

export interface StoryArchiveDay {
  date: string;
  page: number;
  pages: number;
  pageSize: number;
  total: number;
  items: StoryListEntry[];
}

/** A topic's event pages (/topics/<slug>/events), newest first. */
export interface TopicEventsPage {
  topic: TopicLink;
  page: number;
  pages: number;
  pageSize: number;
  total: number;
  items: StoryListEntry[];
}

export type StoryTimelineOrder = "desc" | "asc";
export type StoryTimelineFilter = "all" | "selected";

export interface StoryTimelineView {
  order: StoryTimelineOrder;
  filter: StoryTimelineFilter;
  page: number;
}

export interface StoryTimelinePage extends StoryTimelineView {
  pageCount: number;
  /** The number of reports matching the filter across all pages. */
  total: number;
}

export interface StoryDetail {
  publicId: string;
  title: string;
  status: "active" | "watching" | "settled";
  reportCount: number;
  /** The number of selected reports across the entire public story. */
  selectedReportCount: number;
  sourceCount: number;
  firstReportAt: string | null;
  latestAt: string | null;
  digest: string | null;
  digestUpdatedAt: string | null;
  /** The story's own factual summary, when it has one. */
  summary: string | null;
  /** Without a digest or summary: the opening report's summary, or another public report's if absent. */
  excerpt: { text: string; sourceName: string } | null;
  latest: string | null;
  /** The current public report supplying latest; never inferred from an independently generated digest. */
  latestReport: { id: string } | null;
  whyHot: {
    /** Independent accounts and organisations that reported or discussed it over the heat window (24 hours), counted as the ranking counts them: only while its news took off within the window. */
    participants24h: number;
    newParticipants6h: number;
    recentReports24h: number;
    observationComplete: boolean;
    rank: number | null;
  };
  developments: StoryFactView[];
  officialReports: StoryReportView[];
  /** The requested page of reports in the timeline's order. */
  timeline: StoryReportView[];
  timelinePage: StoryTimelinePage;
  heat: HeatPoint[];
  related: Array<StoryRef & { relation: "storyline" | "related" }>;
  /** The topics its reports belong to, most reports first. */
  topics: TopicLink[];
  /** The pages its overview names (mentions.ts). */
  mentions: MentionTarget[];
}

// Reports (daily / weekly / monthly)

export type ReportKind = "daily" | "weekly" | "monthly";

/** What each kind of report is called. */
export const REPORT_NAMES: Record<ReportKind, string> = { daily: "日报", weekly: "周报", monthly: "月报" };

/** An issue's date as Chinese readers write and search it: "10月17日", "10月12日—18日" (or "9月28日—10月4日"), "2026年10月". */
export function reportDateLabel(kind: ReportKind, key: string): string {
  if (kind === "daily") return monthDay(key);
  if (kind === "monthly") return `${key.slice(0, 4)}年${Number(key.slice(5, 7))}月`;
  const { start, end } = isoWeekRange(key)!;
  return `${monthDay(start)}—${start.slice(5, 7) === end.slice(5, 7) ? `${Number(end.slice(8, 10))}日` : monthDay(end)}`;
}

export interface ReportCitation {
  itemId: string | null;
  title: string;
  summary: string | null;
  sourceName: string;
  sourceUrl: string;
  sourceIconUrl: string | null;
  sourceIconSrcSet?: string;
  firstParty: boolean;
  /** When undated this is collection time. An imported historical timestamp can represent either. */
  publishedAt: string | null;
  undated?: boolean;
  historicalTime?: true;
  /** False once the item was withdrawn; the citation then shows as removed. */
  available: boolean;
  /** A daily entry: other sources that reported the event by the issue's cutoff. */
  otherSources?: number;
  /** That event's page (publicId). */
  storyId?: string;
  /** Distinct, still supported developments among this daily entry and its visible citations. */
  citedDevelopments?: number;
  /** A daily entry's other developments of the event, or reports of the launch merged into it: the first few it lists (titles only). */
  related?: ReportCitation[];
  /** A daily entry whose event an earlier daily covered: that issue's date. */
  followUp?: string;
}

export interface ReportDetail {
  kind: ReportKind;
  key: string;
  /** The issue's place among the existing issues of its kind, oldest first ("第 N 期"). */
  issueNumber: number;
  title: string;
  generatedAt: string;
  lead: { title: string; leadParagraph: string } | null;
  /** The still-public item the front page leads with (its headline links there). */
  leadItemId: string | null;
  overview: string | null;
  highlights: ReportCitation[];
  /** As edited: daily categories, weekly and monthly themes. */
  sections: Array<{ label: string; summary: string | null; items: ReportCitation[] }>;
  flashes: ReportCitation[];
  /**
   * The front page's picture: from the lead item (a daily's lead, a weekly or monthly's first highlight),
   * else from another public report of that event. Captioned with the story when it is not the lead's own.
   */
  cover: { url: string; srcSet?: string; width: number | null; height: number | null; caption: string | null } | null;
  metrics: Record<string, number>;
  readingMinutes: number;
  prev: string | null;
  next: string | null;
  /** The pages its paragraphs and summaries name (mentions.ts). */
  mentions: MentionTarget[];
}

export interface ReportIndexEntry {
  key: string;
  issueNumber: number;
  title: string | null;
  count: number;
}

export interface ReportIndexResponse {
  kind: ReportKind;
  items: ReportIndexEntry[];
}

/** The latest report page: its archive selector and the report in one request. */
export interface ReportLatestPage {
  index: ReportNavigationEntry[];
  report: ReportDetail | null;
}

/** A report's archive selector, or one month of the daily archive. */
export interface ReportNavigationResponse {
  items: ReportNavigationEntry[];
}

/** Site-wide facts for the web shell: the changelog red-dot anchor. */
export interface SiteMeta {
  changelogVersion: string;
}

/** One entry of the site's changelog (site/changelog.json), newest first. */
export interface ChangelogRelease {
  date: string;
  time: string;
  kind: "更新" | "优化" | "公告" | "下线";
  title: string;
  body: string[];
  /** A notice readers must act on: drawn in the warning red so it cannot be skimmed past. */
  urgent?: true;
  /** A major release's long form, drawn by the site's own drawing when it ships one; its shape is the site's. */
  feature?: unknown;
}

export interface ChangelogResponse {
  latestVersion: string;
  releases: ChangelogRelease[];
}

/**
 * The about page's contact codes (uploaded in the admin or shipped with the site; null when there is
 * none) and the maker's avatar through the image proxy.
 */
export interface SiteContact {
  wechatQr: string | null;
  feishuQr: string | null;
  makerAvatar: string | null;
}

/** Figures and samples for the about page (site-only; not part of v1). */
export interface SiteStats {
  /** Sources collected from now. */
  sources: number;
  /** Enabled sources by kind: x_search, rss, web_list, mp_account, json_list. */
  sourceKinds: Record<string, number>;
  /** Everything collected and not withdrawn, heat-only sources included. */
  items: number;
  selected: number;
  dailies: number;
  /** The last 24 hours: items found (heat-only sources included), and items that made 精选 (by their place on the timeline). */
  day: { collected: number; selected: number };
  /** Enabled sources in a daily shuffle, for the about page's river: one line per source. */
  sampleSources: Array<{ name: string; kind: string; heatOnly: boolean }>;
  /** The latest 精选, newest first. */
  latest: Array<{ id: string; title: string; source: string }>;
}

export interface StoryFollowup {
  factId: string;
  representative: { id: string; title: string; source: { name: string }; timelineAt: string; publishedAt: string | null };
}
export interface StoryFollowupsResponse { items: StoryFollowup[]; more: boolean }

/**
 * A starred item as the site can show it now (/api/site/items/availability, keyed by id). Stars keep the
 * source name of the day they were saved; a public item also brings the name shown today.
 */
export interface ItemAvailability {
  status: "public" | "summary-only" | "unavailable";
  sourceName?: string;
}

/** An issue in the archive and the calendar, numbered in its whole series; closed daily months omit their titles. */
export interface ReportNavigationEntry { key: string; issueNumber: number; title?: string | null; count?: number }

// Topics

export type TopicGroupKey = "company" | "model" | "field" | "genre";

export interface TopicGroup {
  key: TopicGroupKey;
  name: string;
  blurb: string;
}

export interface TopicLink {
  slug: string;
  name: string;
  /** For a group topic, the brand topics it covers, in directory order. */
  memberBrands?: Array<Pick<TopicLink, "slug" | "name">>;
}

/** A mark drawn beside a name: its logo, or a monogram when there is none. */
export interface Brand {
  /** Site-relative logo path, or null when only a monogram is available. */
  src: string | null;
  monogram: string;
  /** Raster marks get a light backing plate in dark mode. */
  raster: boolean;
  /** An app icon: its own tile, drawn edge to edge. */
  fill?: boolean;
}

export interface TopicSummary extends TopicLink {
  group: TopicGroupKey;
  definition: string;
  /** Companies: their logo mark where the site has one, else their initial. */
  brand: Brand | null;
  /** Selected reports, one per fact (as v1 and RSS count the selected set). */
  total: number;
  /** Of those, in the last 30 days. */
  recent: number;
  /** Enough content to be listed and indexed. */
  indexable: boolean;
  /** The newest selected report. */
  latest: { title: string; at: string } | null;
}

export interface TopicsResponse {
  groups: TopicGroup[];
  topics: TopicSummary[];
}

/** Phone search only needs links, not the topic pages or full hot ranking. */
export interface SearchSuggestions {
  /** Only on the results page. The phone overlay stays small. */
  daily?: Array<Pick<ReportIndexEntry, "key" | "title">>;
  topics: Array<TopicLink & { group: TopicGroupKey }>;
  hot: Array<{ rank: number; title: string; to: string }>;
}

export interface TopicHubStory extends StoryRef {
  latestAt: string | null;
  /** On a model page, both the event title and a public report name this model. */
  modelMatch?: boolean;
}

export interface TopicPage {
  topic: TopicSummary & { groupName: string; /** Every listed report, selected or not. */ poolTotal: number };
  /** Browse from a model to its brand, or from the brand to its model pages. */
  brandTopic?: TopicLink;
  models?: TopicLink[];
  /** The site's modules' parts of the page, under their names; each module's web part draws its own. */
  modules: Record<string, unknown>;
  /** Newest report per fact, plus standalone reports. Counts in topic still measure reports. */
  items: FeedItemSummary[];
  cardCount: number;
  /** Only leads with other browsable reports in this topic have an entry. */
  additionalReports: Record<string, { count: number; hasSelected: boolean }>;
  page: number;
  pageCount: number;
  pageSize: number;
  /** The topic's event pages, how many there are to show; where the site offers them (site/site.ts). */
  events?: { total: number };
}

export interface TopicReports {
  items: FeedItemSummary[];
  nextCursor: string | null;
}
