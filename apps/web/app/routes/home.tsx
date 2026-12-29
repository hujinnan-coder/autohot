import { Link, redirect, useLoaderData } from "react-router";
import { SITE } from "@aihot/site";
import type { Route } from "./+types/home";
import type { TimelineResponse } from "@aihot/contracts/site";
import { documentCover, cachedPage, loadOr404 } from "../lib/api.server";
import { pageReuse } from "../lib/page-reuse";
import { filterParams, hasFeedFilters, itemListLd, listPath, pageMeta, readFilters, siteLd } from "../lib/seo";
import { inNav } from "../components/shell/nav";
import type { Screen } from "../components/shell/screens";
import { Timeline } from "../features/feed/Timeline";
import { HotTopics } from "../features/feed/HotTopics";
import { ActiveFilters, CategoryTabs, FeedBar, SearchField } from "../features/feed/Filters";

export const handle: Screen = { tab: "featured", name: "精选" };
export { pageHeaders as headers } from "../lib/api.server";
export const { clientLoader, shouldRevalidate } = pageReuse<typeof loader>();

export async function loader({ request, context }: Route.LoaderArgs) {
  const url = new URL(request.url);
  if (url.searchParams.get("channel") === "firstParty") {
    for (const key of ["channel", "page", "cursor"]) url.searchParams.delete(key);
    throw redirect(`/${url.search}`);
  }
  const q = url.searchParams.get("q");
  // Search lives on /all; keep the parameters so old links still land on results.
  if (q && q.trim()) throw redirect(`/all${url.search}`);
  const filters = readFilters(url.searchParams);
  const upstream = new Headers();
  const params = filterParams(filters);
  // The CDN can fill its HTML cache from a crawler that sends no document-specific Accept header.
  const path = listPath("/api/site/timeline", { ...params, cover: "inline" });
  const { inline, ...data } = await loadOr404<TimelineResponse & { inline?: string }>(path, { responseHeaders: upstream, signal: request.signal });
  if (inline) context.set(documentCover, inline);
  // A minute at most, here and on /all: new selections must not wait longer at the edge or in a browser.
  return cachedPage(60, { data, filters }, upstream);
}

export function meta({ loaderData }: Route.MetaArgs) {
  const path = listPath("/", loaderData ? filterParams(loaderData.filters) : {});
  const titles = loaderData?.data.cards.map((c) => c.item.title) ?? [];
  const tags = pageMeta({ path, noindex: hasFeedFilters(loaderData?.filters), jsonLd: path === "/" ? [...siteLd(), itemListLd("/", "精选", titles)] : undefined });
  // Webmaster platforms look for their verification tag on the home page only.
  if (path !== "/") return tags;
  return [...tags, ...Object.entries(SITE.siteVerification).map(([name, content]) => ({ name, content }))];
}

export default function Home() {
  const { data, filters } = useLoaderData<typeof loader>();
  const title = filters.tag ? `#${filters.tag}` : "精选";
  return (
    <div className="pb-6">
      {/* Phones: the bar (精选 | 全部, filter, search), the filter in use, today's hot topics, the feed. */}
      <FeedBar base="/" category={filters.category} channel={filters.channel} />
      <ActiveFilters base="/" category={filters.category} channel={filters.channel} tag={filters.tag} />
      {/* One heading on every screen: phones hear it (it takes no room), desktop sets it above the filters. */}
      <h1 className="sr-only text-[24px] font-semibold leading-[1.3] text-ink lg:not-sr-only">{title}</h1>
      <div className="hidden lg:block">
        <div className="mb-5 mt-4 flex items-center justify-between gap-4">
          <CategoryTabs base="/" category={filters.category} layoutId="home-cat-desk" className="min-w-0" />
          <SearchField keep={filterParams(filters)} />
        </div>
      </div>

      {data.hot && inNav("/hot") && <HotTopics entries={data.hot} />}

      {data.localPreview ? (
        <section className="card my-4 space-y-3 p-5">
          <h2 className="text-sm font-medium text-accent">本地示例 · 未发布</h2>
          <p className="text-lg font-semibold text-ink">示例研究所发布年度行业报告</p>
          <p className="text-sm leading-relaxed text-ink-2">这里会显示报道摘要。同一件事的多篇报道会归在一起，方便对照不同来源。</p>
          <p className="border-t border-line pt-3 text-sm text-ink-2">
            自动采集和模型调用已关闭。<Link className="text-accent underline" to="/admin/sources">选择信源并核对预算</Link>
          </p>
        </section>
      ) : <Timeline initial={data} filters={data.filters} />}
    </div>
  );
}
