import { Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Await, isRouteErrorResponse, Link, useAsyncError, useLoaderData, useNavigate, useNavigationType, useRevalidator, type ClientLoaderFunctionArgs } from "react-router";
import type { Route } from "./+types/item";
import { REPORT_NAMES, WEIBO_PROFILE, reportDateLabel, type FeedItemSummary, type SiteItemDetail, type StoryFollowupsResponse } from "@aihot/contracts/site";
import { ITEM_COPY, SITE, withSubject } from "@aihot/site";
import { linkMentions } from "@aihot/contracts/mentions";
import { addressRuns } from "@aihot/contracts/addresses";
import { cachedPage, loadOr404 } from "../lib/api.server";
import { loadFollowups } from "../features/item/followups.server";
import { loadReaderPreview } from "../lib/reader-preview.server";
import { ReaderPreview } from "../components/ReaderPreview";
import { pageReuse } from "../lib/page-reuse";
import { articleLd, breadcrumbLd, pageMeta, titled } from "../lib/seo";
import { fullDateTime, timeAgo } from "../lib/format";
import { topicLabel } from "../lib/topic-label";
import { markRead } from "../lib/local-state";
import { ShareActions, usePhoneShare } from "../features/share/ShareActions";
import { SameEventBadge, SelectedBadge } from "../components/ui/Badge";
import { ScoreLabel, shownScore } from "../components/ui/Score";
import { PillTabs } from "../components/ui/Tabs";
import { ArticleLayout, RailSection, useContainedScroll } from "../components/ui/Page";
import { SourceLine, StarButton } from "../features/feed/parts";
import { GroupButton, GroupSources } from "../features/feed/ReadingGroup";
import { StoryFollowups } from "../features/item/StoryFollowups";
import { MediaGallery } from "../features/item/MediaGallery";
import { QuotedPost } from "../features/item/QuotedPost";
import { ArticleBody } from "../features/item/ArticleBody";
import { MentionText } from "../components/ui/MentionText";
import { ReaderToolbar } from "../features/item/ReaderTools";
import { OutlineSheet } from "../components/ui/OutlineSheet";
import { scrollToAnchor } from "../lib/motion";
import { takePreview } from "../features/item/preview";
import { IconArrowLeft, IconDoc, IconExternal, IconFlame, IconList } from "../components/icons";
import { inNav } from "../components/shell/nav";
import { PhoneBar } from "../components/shell/PhoneBar";
import { isPhone, type Screen } from "../components/shell/screens";

export const handle: Screen = { home: "featured", toolbar: true };
export { pageHeaders as headers } from "../lib/api.server";

export async function loader({ params, request, context }: Route.LoaderArgs) {
  const share = await loadReaderPreview(context, request, "items", params.id);
  if (share) return share;
  const upstream = new Headers();
  const item = await loadOr404<SiteItemDetail>(`/api/site/items/${encodeURIComponent(params.id)}`, { responseHeaders: upstream, signal: request.signal });
  return cachedPage(60, { item, followups: await loadFollowups(item, request.signal) }, upstream);
}

type Loaded = { item: SiteItemDetail; followups: StoryFollowupsResponse | null };

/**
 * Phones: an article tapped in a list opens at once with what the card showed (title, summary, reason),
 * while its full text loads. Opened any other way, or on desktop, the page waits for its data as usual.
 */
const reuse = pageReuse<typeof loader>();
type Preview = { item: null; preview: FeedItemSummary; detail: ReturnType<typeof reuse.clientLoader> };
export const { shouldRevalidate } = reuse;
export async function clientLoader(args: ClientLoaderFunctionArgs) {
  const { params } = args;
  const preview = isPhone() && params.id ? takePreview(params.id) : null;
  if (!preview) return reuse.clientLoader(args);
  return { item: null, preview, detail: reuse.clientLoader(args) } satisfies Preview;
}
clientLoader.hydrate = true as const;

const itemSource = (item: SiteItemDetail) => item.channel === "x" && item.x
  ? `${item.x.authorName} (@${item.x.handle}) · X` : item.source.name;

export function meta({ loaderData }: Route.MetaArgs) {
  if (!loaderData) return [{ title: titled("内容不存在") }, { name: "robots", content: "noindex" }];
  if ("readerPreview" in loaderData) return [{ title: titled(loaderData.readerPreview.title) }, { name: "robots", content: "noindex, nofollow" }];
  const { item } = loaderData;
  if (!item) return [{ title: titled(loaderData.preview.title) }];
  const source = itemSource(item);
  const description = item.summary?.trim() || `${item.title} · ${source}`;
  const correction = item.corrections?.at(-1)?.at;
  const modified = correction && (!item.publishedAt || Date.parse(correction) >= Date.parse(item.publishedAt)) ? correction : null;
  return pageMeta({
    title: item.title,
    description,
    path: `/items/${item.id}`,
    markdown: item.markdownAvailable ? `/md/items/${item.id}` : undefined,
    image: `/og/items/${item.id}.png`,
    type: "article",
    publishedTime: item.publishedAt,
    modifiedTime: modified,
    noindex: !item.indexable,
    googleNoindex: item.googleNoindex,
    jsonLd: [
      articleLd({
        path: `/items/${item.id}`, headline: item.title, description, image: `/og/items/${item.id}.png`,
        publishedAt: item.publishedAt, modifiedAt: modified, corrections: item.corrections?.map(c => c.note),
        basedOn: item.originalSuppressed || WEIBO_PROFILE.test(item.links.original) ? null : item.links.original,
        sourceName: source, topics: item.topics, social: item.channel !== "news",
      }),
      breadcrumbLd([
        { name: SITE.name, path: "/" },
        { name: item.selected ? "精选" : "全部动态", path: item.selected ? "/" : "/all" },
        { name: item.title, path: `/items/${item.id}` },
      ]),
    ],
  });
}

/** A 2px accent line across the top that follows long bodies. */
function ReadingProgress() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let frame = 0;
    const update = () => {
      frame = 0;
      const max = document.documentElement.scrollHeight - window.innerHeight;
      if (ref.current) ref.current.style.transform = `scaleX(${max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0})`;
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    const resize = new ResizeObserver(schedule);
    resize.observe(document.body);
    update();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, []);
  return <div ref={ref} aria-hidden="true" className="fixed inset-x-0 top-0 z-50 h-[2px] origin-left bg-accent" style={{ transform: "scaleX(0)" }} />;
}

/** An outline link: a plain click scrolls in place (above); modifier clicks keep the browser's behaviour. */
function jumpTo(e: React.MouseEvent, id: string) {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  if (!document.getElementById(id)) return;
  e.preventDefault();
  scrollToAnchor(id);
}

/**
 * The outline takes what is left of its rail and scrolls within it; with room for fewer than six entries it
 * keeps six (an entry is its 12.5px line at leading-snug plus 8px of padding), and the rail scrolls instead.
 */
function ArticleOutline({ outline }: { outline: SiteItemDetail["outline"] }) {
  const [nav, overscroll] = useContainedScroll<HTMLElement>();
  const containKeys = (e: React.KeyboardEvent<HTMLElement>) => {
    const nav = e.currentTarget;
    if (nav.scrollHeight <= nav.clientHeight || e.altKey || e.ctrlKey || e.metaKey) return;
    const up = ["ArrowUp", "PageUp", "Home"].includes(e.key) || (e.key === " " && e.shiftKey);
    const down = ["ArrowDown", "PageDown", "End"].includes(e.key) || (e.key === " " && !e.shiftKey);
    // WebKit can chain keyboard scrolling even with overscroll-behavior: contain.
    if ((up && nav.scrollTop <= 0) || (down && nav.scrollTop + nav.clientHeight >= nav.scrollHeight - 1)) e.preventDefault();
  };
  return (
    <RailSection title="本文目录" shrink>
      <nav ref={nav} aria-label="本文目录" tabIndex={overscroll ? 0 : undefined} onKeyDown={containKeys} className={`scrollbar-thin min-h-[calc(6*(12.5px*1.375+8px))] overflow-y-auto ${overscroll}`}>
        <ol className="space-y-0.5 border-l border-line">
          {outline.map((o) => (
            <li key={o.id}>
              <a href={`#${o.id}`} onClick={(e) => jumpTo(e, o.id)} className={`-ml-px block border-l border-transparent py-1 text-[12.5px] leading-snug text-ink-3 transition-colors hover:border-accent hover:text-ink focus-visible:outline-offset-[-2px] ${o.level > 2 ? "pl-5" : "pl-3"}`}>
                {o.text}
              </a>
            </li>
          ))}
        </ol>
      </nav>
    </RailSection>
  );
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** The byline, unless the source's name already says it (公众号：卡尔的AI沃茨 by AI沃茨, Claude：YouTube by Claude). */
function bylineOf(author: string | null, source: string): string | null {
  const key = (s: string) => s.toLowerCase().replace(/[\s\p{P}]/gu, "");
  const a = author ? key(author) : "";
  const s = key(source);
  return a && !s.includes(a) && !a.includes(s) ? author : null;
}

/** "11月7日 AI 日报 · 头条": the daily that carries the article, named as the site names its issues. */
function dailyName(daily: NonNullable<SiteItemDetail["daily"]>): string {
  return `${reportDateLabel("daily", daily.key)} ${REPORT_NAMES.daily}${daily.lead ? " · 头条" : ""}`;
}

/**
 * The tag chips that go beside the article's topic chips (every place showing tags shows all its topics): a
 * tag that is a topic's own leads to the topic's page, not to a filtered list search engines are kept from,
 * and beside that topic's chip it is not repeated.
 */
function tagChips(item: SiteItemDetail): Array<{ tag: string; to: string }> {
  const shown = new Set(item.topics.map((t) => t.slug));
  return item.tags.flatMap((tag) => {
    const topic = item.tagTopics[tag];
    if (topic && shown.has(topic)) return [];
    return [{ tag, to: topic ? `/topics/${topic}` : `/all?tag=${encodeURIComponent(tag)}` }];
  });
}

export default function ItemPage() {
  const data = useLoaderData<typeof clientLoader>();
  if ("readerPreview" in data) return <ReaderPreview preview={data.readerPreview} returnTo={data.returnTo} />;
  if (data.item) return <ItemView key={`${data.item.id}:${data.item.bodyLanguage}`} item={data.item} followups={data.followups} />;
  return (
    <Suspense fallback={<ItemPreview preview={data.preview} />}>
      <Await resolve={data.detail} errorElement={<ItemGone />}>
        {(loaded: Awaited<Preview["detail"]>) => "readerPreview" in loaded
          ? <ReaderPreview preview={loaded.readerPreview} returnTo={loaded.returnTo} />
          : <ItemView key={`${loaded.item.id}:${loaded.item.bodyLanguage}`} item={loaded.item} followups={loaded.followups} />}
      </Await>
    </Suspense>
  );
}

/** Phones, while the article loads: what the card showed, in the article's own places. */
function ItemPreview({ preview }: { preview: FeedItemSummary }) {
  const share = usePhoneShare({ kind: "item", id: preview.id, title: preview.title, markdownAvailable: false });
  const isX = preview.channel === "x" && !!preview.x;
  // A post reads under its author; one that publishes a long X Article reads like an article, under its headline.
  const isPost = isX && !preview.x!.article;
  // Without a reliable date from the original, the card's time is when it was collected, and says so.
  const shownAt = preview.publishedAt ?? preview.timelineAt;
  return (
    <div className="mx-auto max-w-[var(--page-max-reading)] pb-8">
      <PhoneBar
        back={{ to: preview.selected ? "/" : "/all", label: preview.selected ? "精选" : "全部" }}
        title={isPost ? preview.x!.authorName : preview.title}
        actions={share.button}
      />
      <article className="pb-6 pt-3" aria-busy="true">
        <div className={`flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[13px] text-ink-3 ${isPost ? "" : "mb-3"}`}>
          {isX ? <span className="font-semibold text-ink-2">{preview.x!.authorName}</span>
            : <SourceLine item={preview} className="font-semibold text-ink-2" />}
          {isX && <span>· @{preview.x!.handle} · X</span>}
          <span>·</span>
          {!preview.publishedAt && <span>收录于</span>}
          <time dateTime={shownAt} className="mono">{fullDateTime(shownAt)}</time>
          {preview.selected && <span className="ml-1">{preview.sameEvent ? <SameEventBadge /> : <SelectedBadge />}</span>}
          {shownScore(preview.score) !== null && (
            <span className="ml-1">
              <ScoreLabel score={preview.score} />
            </span>
          )}
        </div>
        {isPost ? <h1 className="sr-only">{preview.title}</h1> : <h1 data-page-title="" className="text-[26px] font-bold leading-[1.38] tracking-[-0.01em] text-ink">{preview.title}</h1>}
        {preview.summary && (
          <section className={isPost ? "mt-4" : "mt-7"}>
            <div className="mb-2 text-[12px] font-semibold text-accent">{isPost && preview.summary.replace(/\s+/g, " ").trim() === preview.title ? "原文" : "AI 导读"}</div>
            <p className="text-[18px] leading-[1.7] text-ink"><MentionText runs={addressRuns(preview.summary)} /></p>
          </section>
        )}
        {preview.reason && (
          <section className="mt-6 border-t border-line pt-4">
            <div className="mb-1 text-[12px] font-semibold text-ink-3">{ITEM_COPY.reasonLabel}</div>
            <p className="text-[15px] leading-[1.75] text-ink-2">{preview.reason}</p>
          </section>
        )}
        <div className="mt-9 space-y-3 border-t border-line pt-6" aria-hidden="true">
          {[92, 100, 96, 88, 98, 64].map((w, i) => (
            <div key={i} className="skeleton h-4" style={{ width: `${w}%` }} />
          ))}
        </div>
      </article>
      <ReaderToolbar
        item={preview}
        originalLabel={isX ? "原推" : "原文"}
        onShare={share.show}
      />
    </div>
  );
}

/** The article could not load after the tap: gone (withdrawn, merged away), or the service is busy. */
function ItemGone() {
  const error = useAsyncError();
  const revalidator = useRevalidator();
  const gone = isRouteErrorResponse(error) && error.status === 404;
  return (
    <div className="mx-auto max-w-sm pb-8">
      <PhoneBar back={{ to: "/", label: "精选" }} />
      <div className="py-24 text-center">
        <div className="text-[20px] font-bold text-ink">{gone ? "找不到这篇内容" : "暂时无法加载"}</div>
        <p className="mt-2 text-[13.5px] leading-relaxed text-ink-3">{gone ? "链接可能有误，或者这篇内容已经下架。" : "服务暂时繁忙，请稍后再试。"}</p>
        {!gone && (
          <button type="button" onClick={() => void revalidator.revalidate()} className="mt-6 h-11 rounded-full border border-line-strong bg-surface px-5 text-[14px] font-medium text-ink-2 active:bg-bg-sunk">
            重试
          </button>
        )}
      </div>
    </div>
  );
}

let languageScroll: { id: string; lang: SiteItemDetail["bodyLanguage"]; top: number } | null = null;

function ItemView({ item, followups }: Loaded) {
  const navigate = useNavigate();
  const navigationType = useNavigationType();
  const hasTranslation = item.hasTranslation;
  const lang = item.bodyLanguage;
  const [outlineOpen, setOutlineOpen] = useState(false);
  useEffect(() => { markRead(item.id); }, [item.id]);
  useLayoutEffect(() => {
    const saved = languageScroll;
    languageScroll = null;
    if (navigationType !== "REPLACE" || saved?.id !== item.id || saved.lang !== lang) return;
    const frame = requestAnimationFrame(() => window.scrollTo({ top: saved.top, behavior: "instant" }));
    return () => cancelAnimationFrame(frame);
  }, [item.id, lang, navigationType]);

  const saveLanguageScroll = (next: typeof lang) => (event: React.MouseEvent) => {
    if (next === lang || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    languageScroll = { id: item.id, lang: next, top: window.scrollY };
  };

  const bodyHtml = lang === "zh" ? (item.body?.zh ?? item.body?.original) : (item.body?.original ?? item.body?.zh);
  const bodyLabel = !item.body ? null : lang === "zh" && item.body.zhKind === "translation" ? "正文 · AI 翻译" : lang === "original" ? "正文 · 原文" : "正文";
  const isX = item.channel === "x" && !!item.x;
  // A post reads under its author; one that publishes a long X Article reads like an article, under its headline.
  const isPost = isX && !item.x!.article;
  const byline = isX ? null : bylineOf(item.author, item.source.name);
  // Without a reliable date from the original, the time shown is when it was collected, labelled as such.
  const shownAt = item.publishedAt ?? item.discoveredAt;
  const timeLabel = item.publishedAt ? "发布时间" : "收录时间";
  const summaryOnly = item.readingMode === "summary-only";
  const showOutline = item.outline.length >= 3;
  // 微博短帖拿不到 mid 时只有博主主页可去，按钮如实说明去向。
  const originalIsProfile = WEIBO_PROFILE.test(item.links.original);
  const originalLabel = isX ? "在 X 查看原推" : originalIsProfile ? "博主微博主页" : "打开原文";

  // Follow-ups count selected facts, not outlets or the number of reports.
  const selectedFacts = new Set(followups?.items.map(d => d.factId)).size;
  const eventLink = selectedFacts > 1 && !followups?.more ? `看 ${selectedFacts} 条精选进展和出处` : "事件全部";
  const related = item.relatedStories.filter((s) => s.publicId !== item.story?.publicId);
  const [summaryRuns] = useMemo(() => linkMentions([item.summary], item.mentions), [item.summary, item.mentions]);
  const daily = item.daily && { to: `/daily/${item.daily.key}`, name: dailyName(item.daily) };
  const tags = tagChips(item);

  const back = () => {
    if (window.history.state?.idx > 0) navigate(-1);
    else navigate(item.selected ? "/" : "/all");
  };
  // In the left rail (a flex column) it keeps its own height and width.
  const backButton = (
    <button type="button" onClick={back} className="-ml-1.5 inline-flex h-8 shrink-0 items-center gap-1.5 self-start rounded-full px-1.5 text-[13px] text-ink-3 transition-colors hover:text-ink touch:h-11">
      <IconArrowLeft size={16} /> 返回
    </button>
  );
  // Keep the source and any qualifications in the public summary when forwarded outside the site.
  const summary = item.summary?.replace(/\s+/g, " ").trim();
  const source = itemSource(item);
  const corrections = item.corrections?.map(c => `事实更正 · ${fullDateTime(c.at)} · ${c.note}`) ?? [];
  const description = summary && summary !== item.title ? [`${summaryOnly ? "AI 摘要" : "AI 导读"}：${summary}`] : [];
  const brief = description.length || corrections.length
    ? [item.title, ...corrections, ...description, `来源：${source} · ${SITE.name}`].join("\n")
    : undefined;
  const target = { kind: "item", id: item.id, title: item.title, markdownAvailable: item.markdownAvailable, brief } as const;
  const share = usePhoneShare(target);
  const shareMenu = <ShareActions target={target} />;
  const originalLink = (className: string) => (
    <a
      href={item.links.original}
      target="_blank"
      rel="noopener noreferrer"
      className={`inline-flex h-8 items-center justify-center gap-1.5 rounded-full border border-line-strong bg-surface px-3.5 text-[12.5px] font-medium text-ink-2 transition-colors hover:border-ink-4 hover:text-ink ${className}`}
    >
      {originalLabel} <IconExternal size={13} />
    </a>
  );
  // Desktop actions head the right rail, one row as tall as 返回 at the head of the left one.
  const actions = (
    <div className="flex items-center gap-1">
      {originalLink("flex-1 touch:h-11")}
      <StarButton item={item} className="size-8 touch:size-11" />
      {shareMenu}
    </div>
  );
  const verdict = (item.selected || shownScore(item.score) !== null) && (
    <div className="flex items-center gap-2">
      {item.selected && (item.sameEvent ? <SameEventBadge /> : <SelectedBadge />)}
      <ScoreLabel score={item.score} />
    </div>
  );

  // Rails: the piece's facts on the left (wide screens), the editor's notes on the right, the outline
  // under the facts (or under the notes when only the right rail shows).
  const facts = (
    <RailSection title="来源">
      <div className="text-[14px] font-semibold leading-snug text-ink">{isX ? item.x!.authorName : <SourceLine item={item} />}</div>
      <div className="mt-1 text-[12.5px] leading-relaxed text-ink-3">
        {isX ? `@${item.x!.handle} · X` : byline ?? hostOf(item.links.original)}
      </div>
      <div className="mt-3 text-[12px] text-ink-4">{timeLabel}</div>
      <time dateTime={shownAt} className="mono mt-0.5 block text-[12.5px] text-ink-2">
        {fullDateTime(shownAt)}
      </time>
      <div className="mt-0.5 text-[12px] text-ink-4 empty:hidden" suppressHydrationWarning>
        {timeAgo(shownAt)}
      </div>
    </RailSection>
  );
  const outline = showOutline && <ArticleOutline outline={item.outline} />;
  const notes = (
    <>
      {item.reason && !summaryOnly ? (
        <RailSection title={ITEM_COPY.reasonLabel}>
          {verdict && <div className="mb-3">{verdict}</div>}
          <p className="text-[13.5px] leading-[1.8] text-ink-2">{item.reason}</p>
        </RailSection>
      ) : (
        verdict && <RailSection title={shownScore(item.score) !== null ? "AI 评分" : undefined}>{verdict}</RailSection>
      )}
      {daily && (
        <RailSection title="收录于">
          <div className="flex flex-wrap gap-1.5">
            <Link viewTransition to={daily.to} className="chip">
              {daily.name}
            </Link>
          </div>
        </RailSection>
      )}
      {item.topics.length > 0 && (
        <RailSection title="主题">
          <div className="flex flex-wrap gap-1.5 touch:gap-y-4.5">
            {item.topics.map((t) => (
              <Link viewTransition key={t.slug} to={`/topics/${t.slug}`} {...topicLabel(t)} className="chip">
                {t.name}
              </Link>
            ))}
          </div>
        </RailSection>
      )}
      {tags.length > 0 && (
        <RailSection title="标签">
          <div className="flex flex-wrap gap-1.5 touch:gap-y-4.5">
            {tags.slice(0, 8).map(({ tag, to }) => (
              <Link key={tag} to={to} className="chip">
                #{tag}
              </Link>
            ))}
          </div>
        </RailSection>
      )}
    </>
  );

  return (
    <div className="mx-auto max-w-[var(--page-max-reading)] pb-8">
      {item.body && <ReadingProgress />}

      {/* Phones: back, the title once it has scrolled away, and sharing. */}
      <PhoneBar
        back={{ to: item.selected ? "/" : "/all", label: item.selected ? "精选" : "全部" }}
        title={isPost ? item.x!.authorName : item.title}
        actions={share.button}
      />

      {/* The text on the page in one column; back and the facts in the left rail, actions and notes in the right. */}
      <ArticleLayout
        left={
          <>
            {backButton}
            {facts}
            {outline}
          </>
        }
        right={
          <>
            {actions}
            {notes}
            <div className="flex min-h-0 flex-col space-y-8 2xl:hidden">{outline}</div>
          </>
        }
      >
        {/* Between lg and 2xl the left rail is hidden: 返回 stays at the top while reading, as on the original site.
            Below side the right rail is hidden too, and its actions and the outline join 返回. */}
        <div className="sticky top-0 z-20 -mx-2 hidden items-center justify-between gap-3 bg-bg/95 px-2 py-1.5 backdrop-blur lg:flex 2xl:hidden">
          {backButton}
          <div className="flex items-center gap-1 side:hidden">
            {showOutline && (
              <button type="button" onClick={() => setOutlineOpen(true)} className="inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-[12.5px] font-medium text-ink-3 transition-colors hover:bg-bg-sunk hover:text-ink touch:h-11">
                <IconList size={15} /> 目录
              </button>
            )}
            {originalLink("touch:h-11")}
            <StarButton item={item} className="size-8 touch:size-11" />
            {shareMenu}
          </div>
        </div>
        <article className="pb-6 pt-3 lg:pt-2 2xl:pt-1">
          <div className={`flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[13px] text-ink-3 2xl:hidden ${isPost ? "" : "mb-3"}`}>
            {isX ? <span className="font-semibold text-ink-2">{item.x!.authorName}</span>
              : <SourceLine item={item} className="font-semibold text-ink-2" />}
            {isX && <span>· @{item.x!.handle} · X</span>}
            {byline && <span>· {byline}</span>}
            <span>·</span>
            {!item.publishedAt && <span>收录于</span>}
            <time dateTime={shownAt} className="mono">{fullDateTime(shownAt)}</time>
            <span className="empty:hidden" suppressHydrationWarning>{timeAgo(shownAt) && `· ${timeAgo(shownAt)}`}</span>
            {item.selected && (
              <span className="ml-1 side:hidden">
                {item.sameEvent ? <SameEventBadge /> : <SelectedBadge />}
              </span>
            )}
            {shownScore(item.score) !== null && (
              <span className="ml-1 side:hidden">
                <ScoreLabel score={item.score} />
              </span>
            )}
          </div>
          {/* A post reads under its author on screen; its title is still the page's heading, for readers of headings. */}
          {isPost ? <h1 className="sr-only">{item.title}</h1> : <h1 data-page-title="" className="text-[26px] font-bold leading-[1.38] tracking-[-0.01em] text-ink lg:text-[32px] lg:leading-[1.34] xl:text-[36px] xl:leading-[1.3]">{item.title}</h1>}
          {!isPost && item.originalTitle && <p lang={item.originalLanguage ?? undefined} className="mt-2.5 text-[14px] leading-relaxed text-ink-4">{item.originalTitle}</p>}

          {item.corrections?.length ? (
            <section aria-label="事实更正" className="mt-4 space-y-1 rounded-card bg-bg-sunk p-3 text-[14px] leading-relaxed text-ink-2">
              {item.corrections.map(c => <p key={c.at}><strong>事实更正</strong> · <time dateTime={c.at}>{fullDateTime(c.at)}</time> · {c.note}</p>)}
            </section>
          ) : null}
          {item.summary && (!isPost || item.summary.replace(/\s+/g, " ").trim() !== item.title) && (
            <section className={isPost ? "mt-4" : "mt-7 xl:mt-8"}>
              <div className="mb-2 text-[12px] font-semibold text-accent">AI 导读</div>
              <p className="text-[18px] leading-[1.7] text-ink xl:text-[20px] xl:leading-[1.7]"><MentionText runs={summaryRuns} /></p>
            </section>
          )}

          {item.reason && !summaryOnly && (
            <section className="mt-6 border-t border-line pt-4 side:hidden">
              <div className="mb-1 text-[12px] font-semibold text-ink-3">{ITEM_COPY.reasonLabel}</div>
              <p className="text-[15px] leading-[1.75] text-ink-2">{item.reason}</p>
            </section>
          )}

          {item.sameEvent && (
            <p className="mt-5 text-[13px] leading-relaxed text-ink-4">
              同一件事，精选收录的是
              <Link viewTransition to={`/items/${item.sameEvent.id}`} className="text-ink-3 transition-colors hover:text-accent">
                《{item.sameEvent.title}》
              </Link>
            </p>
          )}

          {item.group && item.group.reportCount > 1 && (
            <div className="mt-5">
              <div className="hidden lg:block"><GroupSources group={item.group} parentId={item.id} /></div>
              <GroupButton group={item.group} parentId={item.id} />
            </div>
          )}

          {summaryOnly && <p className="mt-7 rounded-control bg-bg-sunk px-4 py-3 text-[13.5px] leading-relaxed text-ink-3">本站只提供摘要与原文链接。</p>}

          {item.body && bodyHtml && (
            <section className="mt-9 border-t border-line pt-4 xl:mt-10">
              <div className="mb-6 flex items-center justify-between gap-3">
                <span className="text-[12px] text-ink-4">{bodyLabel}</span>
                {hasTranslation && (
                  <PillTabs
                    size="xs"
                    layoutId="item-body-lang"
                    className="touch:[&_a]:h-11"
                    label="正文语言"
                    active={lang}
                    items={[
                      { key: "zh", label: "中文", prefetchOnPress: true, replace: true, to: `/items/${item.id}`, onClick: saveLanguageScroll("zh") },
                      { key: "original", label: "原文", rel: "nofollow", prefetchOnPress: true, replace: true, to: `/items/${item.id}/original`, onClick: saveLanguageScroll("original") },
                    ]}
                  />
                )}
              </div>
              {hasTranslation && lang === "zh" && !item.body.complete && (
                <p className="mb-5 rounded-control bg-bg-sunk px-3 py-2 text-[13px] text-ink-3">译文尚不完整，完整内容请切换到原文。</p>
              )}
              <ArticleBody html={bodyHtml} lang={lang === "original" ? item.originalLanguage ?? undefined : undefined} />
            </section>
          )}

          {isX && item.x!.media.length > 0 && <MediaGallery media={item.x!.media} postUrl={item.links.original} />}
          {isX && item.x!.quoted?.html && <QuotedPost quoted={item.x!.quoted} original={lang === "original"} />}

          <p className="mt-8 text-[13px] text-ink-4">
            来源：
            <a href={item.links.original} target="_blank" rel="noopener noreferrer" className="text-ink-3 underline decoration-line-strong underline-offset-[3px] hover:text-accent hover:decoration-accent">
              {isX ? item.x!.authorName : item.source.name}{originalIsProfile ? "（博主微博主页）" : ""}
            </a>
            <span> · {hostOf(item.links.original)}</span>
          </p>

          {(daily || item.topics.length > 0 || tags.length > 0) && (
            <div className="mt-4 flex flex-wrap gap-1.5 side:hidden touch:gap-y-4.5">
              {daily && (
                <Link viewTransition to={daily.to} className="chip">
                  收录于 {daily.name}
                </Link>
              )}
              {item.topics.map((t) => (
                <Link viewTransition key={t.slug} to={`/topics/${t.slug}`} {...topicLabel(t)} className="chip">
                  {t.name}
                </Link>
              ))}
              {tags.slice(0, 6).map(({ tag, to }) => (
                <Link key={tag} to={to} className="chip">
                  #{tag}
                </Link>
              ))}
            </div>
          )}

          {item.story && item.storyReports.length > 0 && (
            <section className="mt-6 border-t border-line pt-4">
              <div className="mb-2 flex flex-wrap items-baseline justify-between gap-3">
                <span className="text-[12px] font-semibold text-ink-3">同事件另有 {item.storyReportCount} 篇报道{item.storyReportCount > item.storyReports.length ? `（展示 ${item.storyReports.length} 篇）` : ""}</span>
                <Link viewTransition to={`/story/${item.story.publicId}`} className="text-[12px] text-ink-4 transition-colors hover:text-accent">{eventLink} ›</Link>
              </div>
              <ul className="flex flex-col gap-1.5">
                {item.storyReports.map((r) => (
                  <li key={r.id} className="text-[14px] leading-[1.6]">
                    <Link viewTransition to={`/items/${r.id}`} className="text-ink-2 transition-colors hover:text-accent">
                      {r.title}
                    </Link>
                    <span className="ml-2 whitespace-nowrap text-[12px] text-ink-4">{r.sourceName}{r.selected ? " · 精选" : ""}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {item.story && <StoryFollowups followups={followups} story={item.story} currentId={item.id} />}

          {related.length > 0 && (
            <section className="mt-8">
              <h2 className="mb-2 text-[14px] font-semibold text-ink">相关事件</h2>
              <ul className="divide-y divide-line-soft">
                {related.map((s) => (
                  <li key={s.publicId}>
                    <Link viewTransition to={`/story/${s.publicId}`} className="block py-2.5 text-[14px] text-ink-2 hover:text-accent">
                      {s.title}
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {/* A shared article opens without the phone's main tab bar. */}
          <nav aria-label="继续阅读" className="mt-8 flex flex-wrap gap-x-6 border-t border-line pt-2 text-[14px] font-medium lg:hidden">
            {inNav("/hot") && (
              <Link to="/hot" className="inline-flex min-h-11 items-center gap-1.5 text-ink-2 active:text-accent">
                <IconFlame size={16} className="text-accent" />{withSubject("热点榜")}
              </Link>
            )}
            <Link to="/daily" className="inline-flex min-h-11 items-center gap-1.5 text-ink-2 active:text-accent">
              <IconDoc size={16} className="text-accent" />最新日报
            </Link>
          </nav>
        </article>
      </ArticleLayout>

      <ReaderToolbar
        item={item}
        originalUrl={item.links.original}
        originalLabel={isX ? "原推" : originalIsProfile ? "主页" : "原文"}
        onOutline={showOutline ? () => setOutlineOpen(true) : undefined}
        onShare={share.show}
      />
      {showOutline && <OutlineSheet open={outlineOpen} onClose={() => setOutlineOpen(false)} outline={item.outline} />}
    </div>
  );
}
