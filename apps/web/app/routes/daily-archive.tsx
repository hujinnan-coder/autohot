import { useLoaderData } from "react-router";
import { IntentLink } from "../components/ui/IntentLink";
import type { ReportIndexEntry, ReportIndexResponse } from "@aihot/contracts/site";
import { SITE, withSubject } from "@aihot/site";
import { apiGet, cachedPage } from "../lib/api.server";
import { pageReuse } from "../lib/page-reuse";
import { archiveLd, breadcrumbLd, pageMeta } from "../lib/seo";
import { beijingDate } from "@aihot/contracts/time";
import { weekdayShort } from "../lib/format";
import { ReportLayout } from "../features/report/ReportLayout";
import { archiveGroups, ENTRIES_UNIT } from "../features/report/format";
import { Rows, SectionPage } from "../features/report/ReportPaper";
import { Nameplate } from "../features/report/Nameplate";
import type { Screen } from "../components/shell/screens";

export const handle: Screen = { tab: "daily", name: "往期" };
export { pageHeaders as headers } from "../lib/api.server";
export const { clientLoader, shouldRevalidate } = pageReuse<typeof loader>();

export async function loader({ request }: { request: Request }) {
  const upstream = new Headers();
  const { items: index } = await apiGet<ReportIndexResponse>("/api/site/reports/daily", { responseHeaders: upstream, signal: request.signal });
  return cachedPage(60, { index, today: beijingDate(Date.now()) }, upstream);
}

export function meta({ loaderData }: { loaderData?: { index: ReportIndexEntry[] } }) {
  const entries = (loaderData?.index ?? []).map((e: ReportIndexEntry) => ({ path: `/daily/${e.key}`, name: e.title ? `${e.key} · ${e.title}` : `${SITE.name} 日报 · ${e.key}` }));
  const title = `${withSubject("日报")} · 历史存档`;
  const path = "/daily/archive";
  return pageMeta({
    title, path, description: `在 ${SITE.name} 日报合订本中按月份和日期查找往期汽车日报。浏览每期的标题和期号，打开当天的日报，阅读头条和精选报道，回顾新车上市与价格、车企经营、市场销量、智能驾驶和动力电池等行业动态。通过报道中的来源链接核对原始消息，按时间对照不同日期的报道，追踪同一车型、品牌或行业事件从首次发布到后续进展的变化。`, image: "/og/pages/daily.png",
    jsonLd: entries.length ? [
      archiveLd(path, `${SITE.name} 日报 · 历史存档`, entries),
      breadcrumbLd([{ name: SITE.name, path: "/" }, { name: title, path }]),
    ] : undefined,
  });
}

export default function DailyArchive() {
  const { index, today } = useLoaderData<typeof loader>();
  const months = archiveGroups("daily", index);
  return (
    <ReportLayout kind="daily" index={index} current={null} today={today} back={{ to: "/daily", label: "日报" }} title="日报合订本">
      <div className="@container">
        <header className="pt-5 lg:pt-0">
          <div className="flex items-center justify-between gap-4 text-[12px] text-ink-4">
            <span>{`${SITE.name} · 日报`}</span>
            <span>
              共 <span className="num">{index[0]?.issueNumber ?? 0}</span> 期
            </span>
          </div>
          <div className="py-6 @[880px]:py-8">
            <h1 id="report-start" data-page-title="">
              <span className="sr-only">日报合订本</span>
              <Nameplate which="archive" className="block h-[50px] w-auto @[520px]:h-[70px] @[880px]:h-[98px]" />
            </h1>
          </div>
          <div aria-hidden="true" className="border-t border-line-strong" />
        </header>
        {months.map((m) => (
          <SectionPage key={m.id} id={`m-${m.id}`} label={m.label}>
            <Rows items={m.entries}>
              {(e, cell) => (
                <IntentLink viewTransition key={e.key} to={`/daily/${e.key}`} className={`group flex gap-4 py-4 ${cell}`}>
                  <time dateTime={e.key} className="flex w-9 shrink-0 flex-col items-center">
                    <span className="num text-[24px] font-black leading-none tracking-[-0.03em] text-ink transition-colors group-hover:text-accent">{e.key.slice(8, 10)}</span>
                    <span className="mt-1.5 text-[10.5px] leading-none text-ink-4">{weekdayShort(e.key)}</span>
                  </time>
                  <span className="min-w-0">
                    <span className="block text-[15px] font-bold leading-[1.55] text-ink transition-colors group-hover:text-accent">{e.title ?? `日报 ${e.key}`}</span>
                    {!!e.count && (
                      <span className="mt-1 block text-[12px] text-ink-4">
                        <span className="num">{e.count}</span>{` ${ENTRIES_UNIT}`}
                      </span>
                    )}
                  </span>
                </IntentLink>
              )}
            </Rows>
          </SectionPage>
        ))}
      </div>
    </ReportLayout>
  );
}
