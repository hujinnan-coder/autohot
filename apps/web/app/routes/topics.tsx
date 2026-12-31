import { searchDescription } from "../lib/search-description";
import { memo, useLayoutEffect, useMemo, useState } from "react";
import { useLoaderData, useLocation } from "react-router";
import { SITE, subjectAfter } from "@aihot/site";
import type { Route } from "./+types/topics";
import type { TopicSummary, TopicsResponse } from "@aihot/contracts/site";
import { apiGet, cachedPage } from "../lib/api.server";
import { pageReuse } from "../lib/page-reuse";
import { breadcrumbLd, pageMeta, siteUrl } from "../lib/seo";
import { relativeTime } from "../lib/format";
import { topicLabel } from "../lib/topic-label";
import { IconSearch } from "../components/icons";
import { IntentLink } from "../components/ui/IntentLink";
import { BrandMark } from "../components/BrandMark";
import { useChangedValue } from "../lib/motion";
import { readReturnSnapshot, restoreAnchor, useSaveOnLeave } from "../lib/restore";
import { PhoneBar } from "../components/shell/PhoneBar";
import { navUp, TOPICS_NAME } from "../components/shell/nav";
import type { Screen } from "../components/shell/screens";

export const handle: Screen = { home: navUp("/topics").tab, name: TOPICS_NAME };
export { pageHeaders as headers } from "../lib/api.server";
export const { clientLoader, shouldRevalidate } = pageReuse<typeof loader>();

export async function loader({ request }: { request: Request }) {
  const upstream = new Headers();
  const data = await apiGet<TopicsResponse>("/api/site/topics", { responseHeaders: upstream, signal: request.signal });
  // Share one order across the visible cards, metadata and local filters. Only ship visible definitions.
  const topics = data.groups.flatMap(g => data.topics.filter(t => t.group === g.key)
    .sort((a, b) => b.recent - a.recent || b.total - a.total))
    .map(t => t.latest?.title != null ? { ...t, definition: "" } : t);
  return cachedPage(60, { groups: data.groups, topics }, upstream);
}

export function meta({ loaderData }: Route.MetaArgs) {
  if (!loaderData) return pageMeta({ title: SITE.topicsTitle, path: "/topics", image: "/og/pages/topics.png" });
  const { groups, topics } = loaderData;
  const by = groups.map((g) => g.name).join("、");
  const indexed = topics.filter((t) => t.indexable);
  const named = groups.map(g => indexed.find(t => t.group === g.key)?.name.split(" / ")[0]).filter(Boolean).join("、");
  const description = searchDescription(`按${by}${subjectAfter("追踪", "最新动态")}，共 ${topics.length} 个主题。${named ? `查看${named}等主题的最新动态与重要进展。` : ""}`,
    ["从车企名称进入品牌专题，了解企业经营、新车发布与技术路线", "按车型查找上市价格、配置变化与交付进展",
      "结合事件时间线追溯消息来源，对照不同日期的报道", "按主题浏览历史报道", "持续更新"]);
  const base = siteUrl();
  return pageMeta({
    title: SITE.topicsTitle,
    description,
    path: "/topics",
    image: "/og/pages/topics.png",
    jsonLd: [
      {
        "@context": "https://schema.org",
        "@type": "CollectionPage",
        "@id": `${base}/topics#collection`,
        url: `${base}/topics`,
        name: TOPICS_NAME,
        description,
        inLanguage: SITE.locale,
        isPartOf: { "@id": `${base}/#website` },
        mainEntity: indexed.length ? {
          "@type": "ItemList",
          numberOfItems: indexed.length,
          itemListElement: indexed.map((t, i) => ({ "@type": "ListItem", position: i + 1, name: t.name, url: `${base}/topics/${t.slug}` })),
        } : undefined,
      },
      breadcrumbLd([{ name: SITE.name, path: "/" }, { name: TOPICS_NAME, path: "/topics" }]),
    ],
  });
}

/** Phones: a row per topic in a grouped list; wider screens: a card per topic. */
const TopicCard = memo(function TopicCard({ t }: { t: TopicSummary }) {
  return (
    <IntentLink
      viewTransition
      data-card-key={t.slug}
      to={`/topics/${t.slug}`}
      className="topic-card"
      {...topicLabel(t)}
    >
      {t.brand && (
        <span className="flex shrink-0 lg:hidden">
          <BrandMark brand={t.brand} size={30} />
        </span>
      )}
      <span className="topic-copy">
        <span className="topic-name">
          {t.brand && (
            <span className="hidden lg:flex">
              <BrandMark brand={t.brand} size={22} />
            </span>
          )}
          {t.name}
        </span>
        <span className="topic-latest">
          {t.latest?.title ?? t.definition}
        </span>
        <span className="topic-stats">
          {t.latest && <time dateTime={t.latest.at} suppressHydrationWarning>{relativeTime(t.latest.at)}</time>}
          <span>
            {t.recent > 0 ? (
              <>
                近 30 天 <span className="num font-semibold text-ink-3">{t.recent}</span> 条
              </>
            ) : (
              "近 30 天暂无动态"
            )}
          </span>
        </span>
      </span>
    </IntentLink>
  );
});

const normalize = (s: string) => s.toLowerCase().replace(/[\s.-]+/gu, "");

export default function TopicsPage() {
  const { groups, topics } = useLoaderData<typeof loader>();
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState("");
  const historyKey = `topics:${useLocation().key}`;
  useSaveOnLeave(historyKey, () => ({ query, group }));
  useLayoutEffect(() => {
    const saved = readReturnSnapshot<{ query: string; group: string }>(historyKey);
    if (!saved || typeof saved.data?.query !== "string") return;
    setQuery(saved.data.query);
    setGroup(groups.some(g => g.key === saved.data.group) ? saved.data.group : "");
    restoreAnchor(saved.anchor, saved.scrollY);
  }, [historyKey]);
  const results = useChangedValue<HTMLDivElement>(group, "results");
  const directory = useMemo(() => {
    const byGroup = new Map(groups.map(g => [g.key, [] as TopicSummary[]]));
    for (const topic of topics) byGroup.get(topic.group)?.push(topic);
    return groups.map(g => ({
      ...g,
      cards: byGroup.get(g.key)!.map(t => ({ topic: t, name: normalize(t.name), slug: normalize(t.slug) })),
    }));
  }, [groups, topics]);
  const term = normalize(query);
  const sections = directory.filter(g => !group || group === g.key).map(g => ({
    ...g, cards: term ? g.cards.filter(t => t.name.includes(term) || t.slug.includes(term)) : g.cards,
  })).filter(g => g.cards.length);
  return (
    <div className="pb-10">
      <PhoneBar back={{ to: "/", label: "精选" }} title={TOPICS_NAME} />
      <header className="pb-2 pt-3 lg:pt-1">
        <h1 data-page-title="" className="text-[24px] font-semibold leading-[1.3] text-ink">{TOPICS_NAME}</h1>
        <p className="mt-1.5 text-[13px] leading-relaxed text-ink-3">
          {`按${groups.map((g) => g.name).join("、")}浏览 `}
          <span className="num">{topics.length}</span> 个主题，查看全部动态中的相关报道。
        </p>
      </header>
      <div className="mt-3 flex flex-col gap-3 lg:flex-row-reverse lg:items-center lg:justify-between">
        <label className="relative lg:w-64">
          <IconSearch size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-4" />
          <input type="search" aria-label="查找主题" placeholder="查找品牌、车型或其他主题" value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="h-11 w-full rounded-control border border-line bg-surface pl-9 pr-3 text-[16px] text-ink focus:border-accent lg:h-10 lg:text-[14px]" />
        </label>
        <div role="group" aria-label="主题分组" className="flex flex-wrap gap-1.5">
          {[{ key: "", name: "全部" }, ...groups].map((g) => (
            <button key={g.key} type="button" aria-pressed={group === g.key} onClick={() => setGroup(g.key)}
              className={`pressable min-h-10 rounded-full px-3 text-[13px] font-medium ${group === g.key ? "bg-ink text-bg" : "bg-bg-sunk text-ink-2 hover:text-accent"}`}>
              {g.name}
            </button>
          ))}
        </div>
      </div>
      <div ref={results}>
        {sections.length === 0 && <p role="status" className="py-10 text-center text-[14px] text-ink-3">没有匹配的主题，试试其他名称或分组。</p>}
        {sections.map((g) => (
          <section key={g.key} aria-labelledby={`topics-${g.key}`} className="pt-6">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
              <h2 id={`topics-${g.key}`} className="text-[15px] font-bold text-ink">
                {g.name}
              </h2>
              <p className="text-[12px] text-ink-4">{g.blurb}</p>
            </div>
            <ul className="mt-3 divide-y divide-line-soft overflow-hidden rounded-card border border-line bg-surface lg:mt-3.5 lg:grid lg:grid-cols-3 lg:gap-3 lg:divide-y-0 lg:overflow-visible lg:rounded-none lg:border-0 lg:bg-transparent xl:grid-cols-4">
              {g.cards.map(({ topic: t }) => (
                <li key={t.slug}>
                  <TopicCard t={t} />
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
