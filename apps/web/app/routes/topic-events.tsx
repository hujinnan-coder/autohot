import { SITE } from "@aihot/site";
import { Link, redirect, useLoaderData } from "react-router";
import type { TopicEventsPage } from "@aihot/contracts/site";
import { cachedPage, loadOr404 } from "../lib/api.server";
import { pageReuse } from "../lib/page-reuse";
import { pageMeta, titled } from "../lib/seo";
import { IconArrowLeft } from "../components/icons";
import { PhoneBar } from "../components/shell/PhoneBar";
import { navUp } from "../components/shell/nav";
import type { Screen } from "../components/shell/screens";
import { Pagination } from "../features/feed/DayList";
import { EventList } from "../features/events/EventList";

// A topic's events, every event page with a report in the topic: the pilot topics of the site (TOPIC_EVENTS),
// whose page links here beside its selected reports (站长 2026-12-27).
const UP = navUp("/topics");
export const handle: Screen = { home: UP.tab };
export { pageHeaders as headers } from "../lib/api.server";
export const { clientLoader, shouldRevalidate } = pageReuse<typeof loader>();

const topicPath = (slug: string) => `/topics/${slug}`;
const pagePath = (slug: string, page: number) => (page > 1 ? `${topicPath(slug)}/events/page/${page}` : `${topicPath(slug)}/events`);

/** The page a path names; 1 when it names none, null for anything but a plain positive number. */
function pageNumber(param?: string): number | null {
  if (param === undefined) return 1;
  return /^[1-9]\d*$/.test(param) ? Number(param) : null;
}

export async function loader({ params, request }: { params: { slug: string; page?: string }; request: Request }) {
  if (/[\u0000-\u001f\u007f]/.test(params.slug)) throw new Response("Not found", { status: 404 });
  const page = pageNumber(params.page);
  if (page === null) throw new Response("Not found", { status: 404 });
  // Page 1 lives at the events' own address.
  if (params.page !== undefined && page === 1) throw redirect(pagePath(params.slug, 1), 308);
  const data = await loadOr404<TopicEventsPage>(`/api/site/topics/${encodeURIComponent(params.slug)}/events?page=${page}`, { signal: request.signal });
  return cachedPage(60, { data });
}

export function meta({ loaderData }: { loaderData?: { data: TopicEventsPage } }) {
  if (!loaderData) return [{ title: titled("页面不存在") }, { name: "robots", content: "noindex" }];
  const { data } = loaderData;
  return pageMeta({
    title: `${data.topic.name}的全部事件${data.page > 1 ? ` · 第 ${data.page} 页` : ""}`,
    description: `${SITE.name} 收录的${data.topic.name}相关事件，共 ${data.total} 个，按首次报道的时间排列。`,
    path: pagePath(data.topic.slug, data.page),
    // The events' own pages stand in search; this one is the way to them.
    noindex: true,
  });
}

export default function TopicEvents() {
  const { data } = useLoaderData<typeof loader>();
  const { topic } = data;
  return (
    <div className="pb-10">
      <PhoneBar back={{ to: topicPath(topic.slug), label: topic.name }} title={`${topic.name}的全部事件`} large sub={`共 ${data.total.toLocaleString("zh-CN")} 个事件 · 按首次报道的时间`} />
      <Link to={topicPath(topic.slug)} className="hidden items-center gap-1.5 py-2 text-[13px] text-ink-3 transition-colors hover:text-accent lg:inline-flex">
        <IconArrowLeft size={14} /> 返回{topic.name}
      </Link>
      <header className="hidden pb-4 pt-1 lg:block">
        <div aria-hidden="true" className="text-[24px] font-bold leading-[1.3] tracking-[-0.01em] text-ink lg:text-[26px]">{topic.name}的全部事件</div>
        <p className="mt-1.5 text-[13.5px] text-ink-3">报道过{topic.name}的事件，按首次报道的时间排列，共 {data.total.toLocaleString("zh-CN")} 个。</p>
      </header>
      <EventList items={data.items} />
      <Pagination page={data.page} pageCount={data.pages} href={(p) => pagePath(topic.slug, p)} />
    </div>
  );
}
