import { searchDescription } from "../lib/search-description";
import { SEO_TITLES, SITE } from "@aihot/site";
import { Link, redirect, useLoaderData, useNavigate } from "react-router";
import type { Route } from "./+types/topic";
import type { TopicHubStory, TopicPage } from "@aihot/contracts/site";
import { shortAddresses } from "@aihot/contracts/addresses";
import { apiGet, cachedPage, loadOr404, withLandingSource } from "../lib/api.server";
import { pageReuse } from "../lib/page-reuse";
import { breadcrumbLd, pageMeta, titled, topicLd } from "../lib/seo";
import { DayList, Pagination, reportDays } from "../features/feed/DayList";
import { BrandMark } from "../components/BrandMark";
import { EmptyState } from "../components/ui/Page";
import { IconArrowLeft } from "../components/icons";
import { beijingDate } from "@aihot/contracts/time";
import { monthDay, monthDayTime } from "../lib/format";
import { topicLabel } from "../lib/topic-label";
import { PhoneBar } from "../components/shell/PhoneBar";
import { navUp } from "../components/shell/nav";
import { previousScreen, type Screen } from "../components/shell/screens";
import type { TopicPagePart } from "../modules";
import { loadParts, webModules } from "../site-modules";

// Topics are reached from the topics page, as long as the site shows it.
const UP = navUp("/topics");
export const handle: Screen = { home: UP.tab };
export { pageHeaders as headers } from "../lib/api.server";
export const { clientLoader, shouldRevalidate } = pageReuse<typeof loader>();

function topicPath(slug: string, page = 1): string {
  return `/topics/${encodeURIComponent(slug)}${page > 1 ? `/page/${page}` : ""}`;
}

/** Browsable reports of a topic: shared caches keep the page as long as its api answer (one minute). */
export async function loader({ params, request }: Route.LoaderArgs) {
  if (/[\u0000-\u001f\u007f]/.test(params.slug)) throw new Response("Not found", { status: 404 });
  const page = params.page ? Number(params.page) : 1;
  if (params.page !== undefined && (!/^\d+$/.test(params.page) || !Number.isSafeInteger(page) || page < 1)) {
    throw new Response("Not found", { status: 404 });
  }
  // Give page one and zero-padded page numbers a single address, without loading the feed twice.
  if (params.page && (page === 1 || params.page !== String(page))) {
    throw redirect(withLandingSource(topicPath(params.slug, page), request), 308);
  }
  const upstream = new Headers();
  const [data, hubStories] = await Promise.all([
    loadOr404<TopicPage>(`/api/site/topics/${encodeURIComponent(params.slug)}?page=${page}`, { signal: request.signal, responseHeaders: upstream }),
    page === 1
      ? apiGet<{ items: TopicHubStory[] }>(`/api/site/story-hubs/topic/${encodeURIComponent(params.slug)}`, { signal: request.signal, responseHeaders: upstream })
        .then((r) => r.items).catch(() => [] as TopicHubStory[])
      : Promise.resolve([] as TopicHubStory[]),
  ]);
  return cachedPage(60, { data, hubStories }, upstream);
}

const PARTS = await loadParts((m) => m.topicPage);

type Part = TopicPagePart & { key: string; data: unknown };

/** The modules' parts that have something on this page, in the site's order. */
function partsOf(data: TopicPage): Part[] {
  return PARTS.flatMap(({ name, part }) => {
    const value = data.modules[name];
    return value !== undefined && part.shows(value, data.topic) ? [{ ...part, key: name, data: value }] : [];
  });
}

/** FeedItem shows an X post's summary instead of its title. Use only the cards still visible on this page. */
function cardTitles(items: TopicPage["items"]): string[] {
  return reportDays(items).flatMap(({ entries }) => entries.map(({ lead }) => lead))
    .map((item) => item.channel === "x" && item.x ? shortAddresses(item.summary ?? "") : item.title)
    .map((title) => title.trim().replace(/\s+/gu, " ")).filter(Boolean);
}

/** Lead with the module highlights when present, then the newest distinct headlines from the feed. */
function description(definition: string, updated: string | null, titles: string[]): string {
  const headlines = new Set(titles.map((title) => title.trim().replace(/[。.]$/u, "")).filter(Boolean));
  const news = [...headlines].slice(0, 2).join("；");
  const text = news && updated ? `${updated}更新：${news}${/[！？!?]$/.test(news) ? "" : "。"}${definition}` : definition;
  const chars = Array.from(text);
  return chars.length > 150 ? `${chars.slice(0, 149).join("")}…` : text;
}

/** Keep the visible event lists and their structured links in exactly the same order. */
function storyGroups({ topic, brandTopic }: TopicPage, hubStories: TopicHubStory[]) {
  const hubs = [{
    label: `${topic.name}相关事件`, title: `${topic.name}相关事件追踪`,
    stories: brandTopic ? hubStories.filter((s) => s.modelMatch) : hubStories,
  }];
  if (brandTopic) {
    const label = `${brandTopic.name}其他进展`;
    hubs.push({ label, title: label, stories: hubStories.filter((s) => !s.modelMatch) });
  }
  return hubs.filter((hub) => hub.stories.length > 0);
}

function archivePeriod(items: TopicPage["items"]): string {
  if (!items.length) return "";
  const start = beijingDate(items.at(-1)!.timelineAt);
  const end = beijingDate(items[0]!.timelineAt);
  return start === end ? start : `${start} 至 ${end}`;
}

export function meta({ loaderData }: Route.MetaArgs) {
  if (!loaderData) return [{ title: titled("主题不存在") }, { name: "robots", content: "noindex" }];
  const data = loaderData.data;
  const { topic, page } = data;
  const parts = partsOf(data);
  const titles = cardTitles(data.items);
  const latest = page === 1 ? data.items[0]?.timelineAt ?? (parts.length ? topic.latest?.at : null) : null;
  const updated = latest ? monthDay(beijingDate(latest)) : null;
  const path = topicPath(topic.slug, page);
  const period = page > 1 ? archivePeriod(data.items) : "";
  const summary = page > 1 ? `${topic.name}的动态归档第 ${page} 页${period ? `（${period}）` : ""}。${topic.definition}`
    : description(topic.definition, updated, [...parts.flatMap((p) => p.news(p.data)), ...titles]);
  const text = page > 1 || !updated ? summary : searchDescription(summary,
    [topic.group === "model" ? `追踪${topic.name}的版本、价格、配置与交付进展`
      : topic.group === "company" ? `关注${topic.name}的产品发布、业务调整和市场表现` : `按时间查看${topic.name}的相关报道`,
    ...loaderData.hubStories.slice(0, 3).map(story => story.title)],
    ["对照事件时间线和原始报道，了解消息前后变化", "可查阅历史动态", "附报道出处"]);
  const brand = data.brandTopic;
  const crumbs = breadcrumbLd([
    { name: SITE.name, path: "/" }, ...UP.crumbs,
    ...(brand ? [{ name: brand.name, path: `/topics/${brand.slug}` }] : []),
    { name: topic.name, path: topicPath(topic.slug) },
    ...(page > 1 ? [{ name: `动态归档 · 第 ${page} 页`, path }] : []),
  ]);
  const tags = pageMeta({
    title: page > 1
      ? `${topic.name} 动态 · 第 ${page} 页`
      : SEO_TITLES.topic(topic.name, topic.group, updated),
    description: text,
    path,
    image: `/og/topics/${topic.slug}.png`,
    noindex: !topic.indexable,
    prev: page > 1 ? topicPath(topic.slug, page - 1) : undefined,
    next: page < data.pageCount ? topicPath(topic.slug, page + 1) : undefined,
    jsonLd: [
      topicLd({
        path,
        name: page === 1 ? `${topic.name} 最新动态` : `${topic.name} 动态归档 · 第 ${page} 页`,
        description: text,
        dateModified: latest ?? null,
        lists: [
          ...parts.map((p) => ({ name: p.name, entries: p.entries(p.data) })),
          ...storyGroups(data, loaderData.hubStories).map((hub) => ({
            name: hub.title,
            entries: hub.stories.map((s) => ({ title: s.title, href: `/story/${s.publicId}` })),
          })),
          { name: "最新报道", entries: titles.map((title) => ({ title, href: null })) },
        ],
      }),
      crumbs,
    ],
  });
  if (page === 1) tags.push({ tagName: "link", rel: "alternate", type: "application/rss+xml", title: `${SITE.name} — ${topic.name} 最新动态`, href: `/feed/topic/${topic.slug}.xml` });
  return tags;
}

export default function TopicRoute() {
  const { data, hubStories } = useLoaderData<typeof loader>();
  const navigate = useNavigate();
  const { topic, items, page, pageCount, pageSize } = data;
  const parts = partsOf(data);
  const href = (p: number) => topicPath(topic.slug, p);
  const hubs = storyGroups(data, hubStories);
  const period = page > 1 ? archivePeriod(items) : "";
  const latestAt = items[0]?.timelineAt ?? topic.latest?.at;
  const first = (page - 1) * pageSize + 1;
  const last = first + items.length - 1;
  return (
    <div className="pb-6">
      <PhoneBar back={{ to: UP.to, label: UP.back }} title={<span {...topicLabel(topic)}>{topic.name}</span>} />
      <Link to={UP.to} onClick={event => {
        if (event.button || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || previousScreen() !== UP.name) return;
        event.preventDefault();
        navigate(-1);
      }} className="hidden items-center gap-1.5 py-2 text-[13px] text-ink-3 transition-colors hover:text-accent lg:inline-flex">
        <IconArrowLeft size={14} /> 返回{UP.back}
      </Link>
      <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2 pb-5 pt-3 lg:pt-1">
        <div className="min-w-0 max-w-[760px]">
          <p className="text-[12px] font-semibold tracking-[0.08em] text-accent">{topic.groupName}</p>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1">
            <h1 data-page-title="" {...topicLabel(topic, `${topic.name} 最新动态`)} className="flex min-w-0 items-center gap-3 text-[24px] font-bold leading-[1.3] tracking-[-0.01em] text-ink lg:text-[26px]">
              {topic.brand && <BrandMark brand={topic.brand} size={34} />}
              <span>
                {topic.name}{" "}
                <span className="font-semibold text-ink-4">{page === 1 ? "最新动态" : `动态归档 · 第 ${page} 页`}</span>
              </span>
            </h1>
            {webModules().map(m => m.topicAction && <m.topicAction key={m.name + topic.slug} topic={topic} brandTopic={data.brandTopic} />)}
          </div>
          <p className="mt-1.5 text-pretty text-[13.5px] leading-relaxed text-ink-3">{topic.definition}</p>
          {(data.brandTopic || data.models?.length) ? (
            <nav aria-label="相关专题" className="mt-3 flex flex-wrap items-center gap-2 text-[13px]">
              <span className="text-ink-3">{data.brandTopic ? "所属品牌" : "按车型看"}</span>
              {(data.brandTopic ? [data.brandTopic] : data.models!).map((link) => (
                <Link key={link.slug} to={`/topics/${link.slug}`} {...topicLabel(link)} className="inline-flex min-h-9 items-center rounded-full bg-accent-soft px-3 font-medium text-accent hover:underline">
                  {link.name}
                </Link>
              ))}
            </nav>
          ) : null}
          <p className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1 text-[12.5px] text-ink-4">
            <span>
              全部动态 <span className="num font-semibold text-ink-2">{(data.cardCount ?? topic.total).toLocaleString("zh-CN")}</span> 条
            </span>
            <span>
              共 <span className="num font-semibold text-ink-2">{topic.total.toLocaleString("zh-CN")}</span> 篇报道
            </span>
            <span>
              近 30 天 <span className="num font-semibold text-ink-2">{topic.recent.toLocaleString("zh-CN")}</span> 篇
            </span>
            {/* Where the site offers them (TOPIC_EVENTS), the way to every event with a report in the topic. */}
            {data.events && (
              <Link to={`/topics/${topic.slug}/events`} className="font-medium text-accent hover:underline">
                全部事件 <span className="num">{data.events.total.toLocaleString("zh-CN")}</span> 个 ›
              </Link>
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[12px] text-ink-4">
          {page > 1 ? (
            <>
              {period && <span className="num">{period}</span>}
              <Link to={href(1)} className="text-accent hover:underline">查看{topic.name}最新动态</Link>
            </>
          ) : latestAt && (
            <span>
              <time dateTime={latestAt} className="num">{monthDayTime(latestAt)}</time> 更新
            </span>
          )}
          {hubs.length > 0 && items.length > 0 && (
            <a href="#selected" className="text-accent hover:underline">跳到最新报道</a>
          )}
          <a href={`/feed/topic/${topic.slug}.xml`} target="_blank" rel="noopener noreferrer" className="hover:text-accent hover:underline">RSS 订阅</a>
        </div>
      </header>

      {parts.map((p) => (
        <div key={`${p.key}:${topic.slug}`} className="mb-8">
          <p.Block data={p.data} topic={topic} />
        </div>
      ))}

      {hubs.map(({ label, title, stories }) => (
        <details key={label} aria-label={label} className="card mb-4 px-4 lg:px-5">
          <summary className="cursor-pointer py-3 text-[14px] font-semibold text-ink-2 hover:text-accent">
            {title}
            <span className="ml-2 text-[12px] font-normal text-ink-4">查看 {stories.length} 个事件的进展</span>
          </summary>
          <ul className="grid border-t border-line-soft pb-2 grid-cols-1 gap-x-6 divide-y divide-line-soft sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-2">
            {stories.map((s) => (
              <li key={s.publicId} className="min-w-0 border-b border-line-soft py-2.5 last:border-b-0 sm:border-b sm:[&:nth-last-child(2)]:border-b-0">
                <Link viewTransition to={`/story/${s.publicId}`} className="line-clamp-2 break-words text-[14px] font-medium text-ink-2 transition-colors hover:text-accent">
                  {s.title}
                </Link>
              </li>
            ))}
          </ul>
        </details>
      ))}

      <h2 id="selected" className={hubs.length && items.length ? "mb-2 scroll-mt-20 text-[16px] font-semibold text-ink" : "sr-only"}>
        {page === 1 ? `${topic.name}的全部动态` : `动态归档 · 第 ${page} 页`}
      </h2>
      {items.length === 0 ? (
        <div className="lg:card">
          <EmptyState title="这个主题暂时还没有相关动态" />
        </div>
      ) : (
        <DayList items={items} topicPage={data} headerAside={<span className="num whitespace-nowrap">第 {first}–{last} 条</span>} />
      )}
      <Pagination page={page} pageCount={pageCount} href={href} />
    </div>
  );
}
