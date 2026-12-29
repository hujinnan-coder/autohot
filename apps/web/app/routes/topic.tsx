import { REPORTS, SEO_TITLES, SITE } from "@aihot/site";
import { Link, redirect, useLoaderData, useNavigate } from "react-router";
import type { Route } from "./+types/topic";
import type { TopicPage } from "@aihot/contracts/site";
import { shortAddresses } from "@aihot/contracts/addresses";
import { cachedPage, loadOr404 } from "../lib/api.server";
import { pageReuse } from "../lib/page-reuse";
import { breadcrumbLd, pageMeta, titled, topicLd } from "../lib/seo";
import { DayList, Pagination } from "../features/feed/DayList";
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

/** Selected items of a topic: shared caches keep the page as long as its api answer (one minute). */
export async function loader({ params, request }: Route.LoaderArgs) {
  if (/[\u0000-\u001f\u007f]/.test(params.slug)) throw new Response("Not found", { status: 404 });
  const page = params.page ? Number(params.page) : 1;
  if (params.page !== undefined && (!/^\d+$/.test(params.page) || page < 1)) throw new Response("Not found", { status: 404 });
  // Page 1 lives at the topic's own address (308).
  if (params.page === "1") throw redirect(`/topics/${encodeURIComponent(params.slug)}`, 308);
  const data = await loadOr404<TopicPage>(`/api/site/topics/${encodeURIComponent(params.slug)}?page=${page}`, { signal: request.signal });
  return cachedPage(60, { data });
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
  return items.map((item) => item.channel === "x" && item.x ? shortAddresses(item.summary ?? "") : item.title)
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

export function meta({ loaderData }: Route.MetaArgs) {
  if (!loaderData) return [{ title: titled("主题不存在") }, { name: "robots", content: "noindex" }];
  const data = loaderData.data;
  const { topic, page } = data;
  const parts = partsOf(data);
  const titles = page === 1 ? cardTitles(data.items) : [];
  const latest = data.items[0]?.timelineAt ?? (parts.length ? topic.latest?.at : null);
  const updated = latest ? monthDay(beijingDate(latest)) : null;
  const path = page > 1 ? `/topics/${topic.slug}/page/${page}` : `/topics/${topic.slug}`;
  const text = page > 1 ? `${topic.name}的精选归档第 ${page} 页。${topic.definition}`
    : description(topic.definition, updated, [...parts.flatMap((p) => p.news(p.data)), ...titles]);
  const brand = data.brandTopic;
  const crumbs = breadcrumbLd([
    { name: SITE.name, path: "/" }, ...UP.crumbs,
    ...(brand ? [{ name: brand.name, path: `/topics/${brand.slug}` }] : []),
    { name: topic.name, path: `/topics/${topic.slug}` },
  ]);
  return pageMeta({
    title: page > 1
      ? `${topic.name} 精选 · 第 ${page} 页`
      : SEO_TITLES.topic(topic.name, topic.group, updated),
    description: text,
    path,
    image: `/og/topics/${topic.slug}.png`,
    noindex: !topic.indexable,
    jsonLd: page > 1
      ? crumbs
      : [
          topicLd({
            path,
            name: `${topic.name} 最新动态`,
            description: text,
            dateModified: latest ?? null,
            lists: [
              ...parts.map((p) => ({ name: p.name, entries: p.entries(p.data) })),
              { name: "精选", entries: titles.map((title) => ({ title, href: null })) },
            ],
          }),
          crumbs,
        ],
  });
}

export default function TopicRoute() {
  const { data } = useLoaderData<typeof loader>();
  const navigate = useNavigate();
  const { topic, items, page, pageCount, pageSize } = data;
  const parts = partsOf(data);
  const href = (p: number) => (p <= 1 ? `/topics/${topic.slug}` : `/topics/${topic.slug}/page/${p}`);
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
                <span className="whitespace-nowrap font-semibold text-ink-4">最新动态</span>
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
              <span className="num font-semibold text-ink-2">{topic.total.toLocaleString("zh-CN")}</span>{` ${REPORTS.metricUnits.selectedCount}`}
            </span>
            <span>
              近 30 天 <span className="num font-semibold text-ink-2">{topic.recent.toLocaleString("zh-CN")}</span> 条
            </span>
            <span>
              共收录 <span className="num font-semibold text-ink-2">{topic.poolTotal.toLocaleString("zh-CN")}</span> 条
            </span>
            {/* Where the site offers them (TOPIC_EVENTS), the way to every event with a report in the topic. */}
            {data.events && (
              <Link to={`/topics/${topic.slug}/events`} className="font-medium text-accent hover:underline">
                全部事件 <span className="num">{data.events.total.toLocaleString("zh-CN")}</span> 个 ›
              </Link>
            )}
          </p>
        </div>
        <div className="flex items-center gap-4 text-[12px] text-ink-4">
          {topic.latest && (
            <span>
              <time dateTime={topic.latest.at} className="num">{monthDayTime(topic.latest.at)}</time> 更新
            </span>
          )}
        </div>
      </header>

      {parts.map((p) => (
        <div key={`${p.key}:${topic.slug}`} className="mb-8">
          <p.Block data={p.data} topic={topic} />
        </div>
      ))}

      <h2 className="sr-only">{page === 1 ? `${topic.name}的精选` : `精选归档 · 第 ${page} 页`}</h2>
      {items.length === 0 ? (
        <div className="lg:card">
          <EmptyState title="这个主题暂时还没有精选内容" />
        </div>
      ) : (
        <DayList items={items} headerAside={<span className="num whitespace-nowrap">第 {first}–{last} 条<span className="hidden sm:inline"> · 共 {topic.total.toLocaleString("zh-CN")} 条</span></span>} />
      )}
      <Pagination page={page} pageCount={pageCount} href={href} />
    </div>
  );
}
