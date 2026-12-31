import { SITE } from "@aihot/site";
import { useLoaderData } from "react-router";
import type { StoryArchiveIndex } from "@aihot/contracts/site";
import { apiGet, cachedPage } from "../lib/api.server";
import { pageReuse } from "../lib/page-reuse";
import { pageMeta } from "../lib/seo";
import { monthDay, weekdayShort } from "../lib/format";
import { IntentLink } from "../components/ui/IntentLink";
import { PhoneBar } from "../components/shell/PhoneBar";
import type { Screen } from "../components/shell/screens";

// The story archive: every event page is reached from here, by the day it was first reported (a day, then its
// events), where before only the sitemap listed most of them (站长 2026-12-27).
export const handle: Screen = { tab: "featured", name: "事件" };
export { pageHeaders as headers } from "../lib/api.server";
export const { clientLoader, shouldRevalidate } = pageReuse<typeof loader>();

export async function loader({ request }: { request: Request }) {
  const upstream = new Headers();
  const index = await apiGet<StoryArchiveIndex>("/api/site/story-archive", { responseHeaders: upstream, signal: request.signal });
  // A minute, as the event pages are.
  return cachedPage(60, { index }, upstream);
}

export function meta() {
  return pageMeta({
    title: "事件档案",
    description: `${SITE.name} 收录的全部事件，按首次报道的日期归档。`,
    path: "/stories",
    // A way to the events, not a page search results need; its links stay followed.
    noindex: true,
  });
}

export default function Stories() {
  const { index } = useLoaderData<typeof loader>();
  return (
    <div className="pb-10">
      <PhoneBar title="事件档案" large sub={`共 ${index.total.toLocaleString("zh-CN")} 个事件 · 按首次报道的日期`} />
      <header className="hidden pb-5 pt-1 lg:block">
        <div aria-hidden="true" className="text-[24px] font-bold leading-[1.3] tracking-[-0.01em] text-ink lg:text-[26px]">事件档案</div>
        <p className="mt-1.5 text-[13.5px] text-ink-3">每个事件一页，汇聚同一件事的多篇报道。按首次报道的日期排列，共 {index.total.toLocaleString("zh-CN")} 个。</p>
      </header>
      <ul>
        {index.days.map((d) => (
          <li key={d.date} className="border-t border-line">
            <IntentLink viewTransition to={`/stories/day/${d.date}`} className="group flex items-baseline justify-between gap-4 py-3">
              <span className="text-[15px] font-bold text-ink transition-colors group-hover:text-accent">
                {monthDay(d.date)}
                <span className="ml-1.5 text-[12px] font-normal text-ink-4">{weekdayShort(d.date)}</span>
              </span>
              <span className="num text-[13px] text-ink-4">{d.count.toLocaleString("zh-CN")} 个事件</span>
            </IntentLink>
          </li>
        ))}
      </ul>
    </div>
  );
}
