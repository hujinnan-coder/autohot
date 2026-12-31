import { SITE } from "@aihot/site";
import { Link, redirect, useLoaderData } from "react-router";
import type { StoryArchiveDay } from "@aihot/contracts/site";
import { isValidDate } from "@aihot/contracts/time";
import { cachedPage, loadOr404 } from "../lib/api.server";
import { pageReuse } from "../lib/page-reuse";
import { pageMeta, titled } from "../lib/seo";
import { monthDay, weekdayShort } from "../lib/format";
import { IconArrowLeft } from "../components/icons";
import { PhoneBar } from "../components/shell/PhoneBar";
import type { Screen } from "../components/shell/screens";
import { Pagination } from "../features/feed/DayList";
import { EventList } from "../features/events/EventList";

// One day of the story archive: the events first reported that day, each a link to its page.
export const handle: Screen = { tab: "featured", name: "事件" };
export { pageHeaders as headers } from "../lib/api.server";
export const { clientLoader, shouldRevalidate } = pageReuse<typeof loader>();

const dayPath = (date: string) => `/stories/day/${date}`;
const pagePath = (date: string, page: number) => (page > 1 ? `${dayPath(date)}/page/${page}` : dayPath(date));

/** The page a path names; 1 when it names none, null for anything but a plain positive number. */
function pageNumber(param?: string): number | null {
  if (param === undefined) return 1;
  return /^[1-9]\d*$/.test(param) ? Number(param) : null;
}

export async function loader({ params, request }: { params: { date: string; page?: string }; request: Request }) {
  const page = pageNumber(params.page);
  if (!isValidDate(params.date) || page === null) throw new Response("Not found", { status: 404 });
  // Page 1 lives at the day's own address.
  if (params.page !== undefined && page === 1) throw redirect(dayPath(params.date), 308);
  const data = await loadOr404<StoryArchiveDay>(`/api/site/story-archive/${params.date}?page=${page}`, { signal: request.signal });
  return cachedPage(60, { data });
}

export function meta({ loaderData }: { loaderData?: { data: StoryArchiveDay } }) {
  if (!loaderData) return [{ title: titled("页面不存在") }, { name: "robots", content: "noindex" }];
  const { data } = loaderData;
  return pageMeta({
    title: `${monthDay(data.date)}的事件${data.page > 1 ? ` · 第 ${data.page} 页` : ""}`,
    description: `${SITE.name} ${monthDay(data.date)}首次报道的事件，共 ${data.total} 个，每个事件汇聚同一件事的多篇报道。`,
    path: pagePath(data.date, data.page),
    // The events' own pages stand in search; this one is the way to them.
    noindex: true,
  });
}

export default function StoryDay() {
  const { data } = useLoaderData<typeof loader>();
  const total = data.total.toLocaleString("zh-CN");
  return (
    <div className="pb-10">
      <PhoneBar back={{ to: "/stories", label: "事件档案" }} title={`${monthDay(data.date)}的事件`} large sub={`${weekdayShort(data.date)} · 共 ${total} 个事件`} />
      <Link to="/stories" className="hidden items-center gap-1.5 py-2 text-[13px] text-ink-3 transition-colors hover:text-accent lg:inline-flex">
        <IconArrowLeft size={14} /> 返回事件档案
      </Link>
      <header className="hidden pb-4 pt-1 lg:block">
        <div aria-hidden="true" className="text-[24px] font-bold leading-[1.3] tracking-[-0.01em] text-ink lg:text-[26px]">{monthDay(data.date)}的事件</div>
        <p className="mt-1.5 text-[13.5px] text-ink-3">{weekdayShort(data.date)}首次报道 · 共 {total} 个事件</p>
      </header>
      <EventList items={data.items} />
      <Pagination page={data.page} pageCount={data.pages} href={(p) => pagePath(data.date, p)} />
    </div>
  );
}
