import { CATEGORY_LABELS } from "@aihot/contracts/taxonomy";
import { useEffect, useState } from "react";
import { Link, redirect, useLoaderData, useNavigation, useSearchParams } from "react-router";
import type { Route } from "./+types/all";
import type { PoolResponse, SearchSuggestions } from "@aihot/contracts/site";
import { SEARCH_DESCRIPTIONS, SEO_TITLES, SITE } from "@aihot/site";
import { beijingTime } from "@aihot/contracts/time";
import { cachedPage, loadOr404, redirectUrl } from "../lib/api.server";
import { pageReuse } from "../lib/page-reuse";
import { filterParams, hasFeedFilters, itemListLd, listPath, pageMeta, readFilters } from "../lib/seo";
import { ActiveFilters, CategoryTabs, FeedBar, SearchField } from "../features/feed/Filters";
import { PoolFields, poolPath, rememberFields } from "../features/feed/PoolFields";
import { PillTabs } from "../components/ui/Tabs";
import { DayList, Pagination } from "../features/feed/DayList";
import { EmptyState } from "../components/ui/Page";
import { IconSearch } from "../components/icons";
import { PhoneBar } from "../components/shell/PhoneBar";
import { isPhone, type Screen } from "../components/shell/screens";
import { openSearch } from "../features/search/SearchOverlay";
import { addRecentSearch } from "../lib/local-state";
import { topicLabel } from "../lib/topic-label";
import { TOPICS_NAME } from "../components/shell/nav";

export const handle: Screen = { tab: "featured", name: "全部" };
export { pageHeaders as headers } from "../lib/api.server";
export const { clientLoader, shouldRevalidate } = pageReuse<typeof loader>();

const ALL_TITLE = "全部";

export async function loader({ request }: Route.LoaderArgs) {
  const url = redirectUrl(request);
  if (url.searchParams.get("channel") === "firstParty") {
    for (const key of ["channel", "page", "cursor"]) url.searchParams.delete(key);
    throw redirect(`/all${url.search}`);
  }
  const q = url.searchParams.get("q")?.trim().slice(0, 200) || null;
  const tab = url.searchParams.get("tab") === "relevance" ? "relevance" : null;
  // Older deep-paging parameters (deep, anchorAt) still open a normal page.
  const requested = Number(url.searchParams.get("page") ?? "1");
  const page = Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, 50) : 1;
  if (url.searchParams.has("page") && (page === 1 || url.searchParams.get("page") !== String(page))) throw redirect(pageHref(url.searchParams, page));
  const data = await loadOr404<PoolResponse>(
    listPath("/api/site/pool", { ...filterParams(readFilters(url.searchParams)), fields: url.searchParams.get("fields") || "all", q, tab, page: page > 1 ? page : null }),
    // The busy page keeps the search, so it can be tried again as it was.
    { signal: request.signal, busyRedirect: `/all/search-busy${url.search}` },
  );
  // Past the last page of what there is: the last page, with the same search and filters.
  if (page > Math.max(1, data.pageCount)) throw redirect(pageHref(url.searchParams, data.pageCount));
  return cachedPage(60, { data });
}

export function meta({ loaderData }: Route.MetaArgs) {
  const f = loaderData?.data.filters;
  const q = f?.q;
  const page = loaderData?.data.page ?? 1;
  const path = f ? poolPath(f, page) : "/all";
  const filtered = !!q || hasFeedFilters(f) || !!f?.fields?.length;
  // Only non-empty single-category landing pages have a distinct search intent.
  const category = f?.category && f.channel === "all" && !f.tag && !q && page === 1
    && loaderData?.data.items.length && !f.fields?.length ? CATEGORY_LABELS[f.category] : null;
  const subject = category ? `${category} · ${SEO_TITLES.all}` : q ? `搜索：${q}` : filtered ? ALL_TITLE : SEO_TITLES.all;
  const title = `${subject}${page > 1 ? ` · 第 ${page} 页` : ""}`;
  const noindex = (filtered && !category) || page > 1;
  let description = SEARCH_DESCRIPTIONS.all;
  if (category && loaderData) {
    description = `${SITE.name} 汽车行业${category}动态，按时间汇总最新消息和原始报道。`;
    for (const item of loaderData.data.items.slice(0, 3)) {
      if (description.length + item.title.length + 1 <= 160) description += ` ${item.title}`;
    }
  }
  return pageMeta({
    title,
    description,
    path,
    noindex,
    jsonLd: noindex ? undefined : itemListLd(path, title, loaderData?.data.items.map((i) => i.title) ?? []),
  });
}

function pageHref(params: URLSearchParams, page: number) {
  const sp = new URLSearchParams(params);
  sp.delete("deep");
  sp.delete("anchorAt");
  sp.delete("search");
  if (page <= 1) sp.delete("page");
  else sp.set("page", String(page));
  const s = sp.toString();
  return s ? `/all?${s}` : "/all";
}

/** Only published suggestions, independent of the query. No client search history is sent to this route. */
function RelatedResults({ query }: { query: string }) {
  const [data, setData] = useState<SearchSuggestions | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/site/search/suggestions?related=1", { signal: controller.signal })
      .then(r => { if (!r.ok) throw new Error(String(r.status)); return r.json() as Promise<SearchSuggestions>; })
      .then(result => { if (!controller.signal.aborted) setData(result); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, []);
  if (failed) return <p role="status" className="py-2 text-sm text-ink-3">相关专题和日报暂不可用，文章结果仍可浏览。</p>;
  if (!data) return null;
  const tidy = (s: string) => s.toLowerCase().replace(/[\s.-]+/gu, "");
  const term = tidy(query);
  if (!term) return null;
  const links: Array<{ to: string; label: string; attrs?: ReturnType<typeof topicLabel> }> = [
    ...data.topics.filter(t => [t.slug, t.name].some(x => tidy(x).includes(term))).slice(0, 3)
      .map(t => ({ to: `/topics/${t.slug}`, label: `主题 · ${t.name}`, attrs: topicLabel(t, `主题 · ${t.name}`) })),
    ...data.hot.filter(e => tidy(e.title).includes(term)).slice(0, 2).map(e => ({ to: e.to, label: `热点事件 · ${e.title}` })),
    ...(data.daily ?? []).filter(d => tidy(d.key).includes(term) || tidy(d.title ?? "").includes(term)).slice(0, 2)
      .map(d => ({ to: `/daily/${d.key}`, label: `日报 · ${d.key} ${d.title ?? ""}` })),
  ];
  if (!links.length) return null;
  return (
    <nav aria-label="相关主题、热点和近 30 期日报" className="mb-2 flex flex-wrap gap-x-4 text-[13px] text-accent">
      {links.map(link => <Link className="max-w-full truncate py-3 hover:underline" key={link.to} to={link.to} {...link.attrs}>{link.label}</Link>)}
    </nav>
  );
}

export default function AllPage() {
  const { data } = useLoaderData<typeof loader>();
  const [params] = useSearchParams();
  const navigation = useNavigation();
  const f = data.filters;
  const busy = navigation.state === "loading" && navigation.location?.pathname === "/all";
  const keep = { ...filterParams(f), fields: f.fields?.join(",") || null, tab: f.tab === "relevance" ? "relevance" : null };
  const searchTabHref = (tab: "time" | "relevance") => {
    const sp = new URLSearchParams(params);
    sp.delete("page");
    if (tab === "relevance") sp.set("tab", "relevance");
    else sp.delete("tab");
    return `/all?${sp}`;
  };
  const title = f.q ? `搜索“${f.q}”` : f.tag ? `#${f.tag}` : null;
  const updated = beijingTime(data.freshness);
  // Searches are remembered in this browser for the phone search (listed in the privacy notice).
  useEffect(() => {
    if (f.q) addRecentSearch(f.q);
  }, [f.q]);
  // Older phone links (/all?search=1) opened the search field; they open the search now.
  useEffect(() => {
    if (params.get("search") === "1" && isPhone()) openSearch(f.q ?? "");
  }, []);

  return (
    <div className="pb-6">
      {/* Phones: the feed bar, or for a search the query (tap to change it) and back to 全部. */}
      {f.q ? (
        <PhoneBar
          back={{ to: listPath("/all", { ...filterParams(f), fields: keep.fields }), label: "全部" }}
          center={
            <button type="button" onClick={(event) => openSearch(f.q ?? "", event.currentTarget)} className="flex h-11 min-w-0 max-w-full items-center gap-2 rounded-full bg-well px-3.5 text-[15px] text-ink ring-1 ring-inset ring-line-soft">
              <IconSearch size={16} className="shrink-0 text-ink-4" />
              <span className="truncate">{f.q}</span>
            </button>
          }
        />
      ) : (
        <FeedBar base="/all" category={f.category} channel={f.channel} />
      )}
      <ActiveFilters base="/all" category={f.category} channel={f.channel} tag={f.tag} />

      {/* One heading on every screen, as on 精选: phones hear it, desktop sets it above the filters. */}
      <h1 className="sr-only text-[24px] font-semibold leading-[1.3] text-ink [overflow-wrap:anywhere] lg:not-sr-only">{title ?? ALL_TITLE}{!title && f.category && <span className="sr-only"> · {CATEGORY_LABELS[f.category]}</span>}</h1>
      <div className="hidden lg:block">
        <div className="mb-5 mt-4 flex items-center justify-between gap-4">
          <CategoryTabs base="/all" category={f.category} layoutId="all-cat-desk" className="min-w-0" />
          <SearchField defaultValue={f.q ?? ""} keep={keep} />
        </div>
      </div>

      {!!data.fieldOptions?.length && <PoolFields data={data} />}

      {f.q && (
        <div className="mb-3 mt-1 flex flex-wrap items-center justify-between gap-2 lg:mt-0">
          <PillTabs
            size="xs"
            layoutId="all-search-sort"
            label="搜索排序"
            active={f.tab}
            items={(["time", "relevance"] as const).map((t) => ({ key: t, label: t === "time" ? "按时间（不搜正文）" : "按相关度（含正文）", to: searchTabHref(t) }))}
          />
          <span className="text-[12px] text-ink-4">
            找到 <span className="num">{data.total >= 2000 ? "2000+" : data.total}</span> 条 · 更新于 <span className="num">{updated}</span>
          </span>
        </div>
      )}

      {f.searchedTerms && <p className="mb-3 text-[13px] text-ink-3 [overflow-wrap:anywhere]">
        本次只检索前 {f.searchedTerms.length} 个词：{f.searchedTerms.join("、")}。可缩短关键词再搜。
      </p>}
      {f.q && data.page === 1 && <RelatedResults key={f.q} query={f.q} />}
      {busy && <span role="status" className="sr-only">正在加载搜索结果</span>}
      <div data-results="" aria-busy={busy} className={`transition-opacity ${busy ? "opacity-75 delay-150" : ""}`}>
        {data.items.length === 0 ? (
          <div className="mt-2 lg:card">
            <EmptyState
              title="没有找到相关内容"
              action={
                hasFeedFilters(f) || f.fields?.length ? (
                  <Link to={listPath("/all", { q: f.q, tab: keep.tab })} onClick={() => { if (f.fields?.length) rememberFields([]); }}
                    className="inline-flex min-h-11 items-center text-sm font-medium text-accent hover:underline">
                    {f.q ? "去掉筛选，搜索全部动态" : "查看全部动态"}
                  </Link>
                ) : f.q && f.tab === "time" ? (
                  <Link to={searchTabHref("relevance")} className="text-[13px] font-medium text-accent hover:underline">
                    试试“按相关度”，连正文一起搜
                  </Link>
                ) : undefined
              }
            >
              {f.q ? "试试更短的关键词或其他说法。" : "这个筛选下暂时没有内容。"}
            </EmptyState>
          </div>
        ) : (
          <DayList items={data.items} todayCount={f.q ? null : data.todayCount} />
        )}
      </div>
      <Pagination page={data.page} pageCount={data.pageCount} href={(p) => pageHref(params, p)} />
      {data.page >= 50 && <p className="mt-4 text-center text-[12px] text-ink-4">最多提供 50 页，更早的内容可搜索，或到「{TOPICS_NAME}」里找。</p>}
    </div>
  );
}
