import { data, useLoaderData } from "react-router";
import type { Route } from "./+types/report-detail";
import { REPORT_NAMES, reportDateLabel, type ReportDetail, type ReportNavigationResponse, type ReportKind } from "@aihot/contracts/site";
import { SITE, subjectAfter, withSubject } from "@aihot/site";
import { apiGet, cachedPage, loadOr404 } from "../lib/api.server";
import { pageReuse } from "../lib/page-reuse";
import { breadcrumbLd, pageMeta, reportDescription, reportLd, reportTitle, titled } from "../lib/seo";
import { beijingDate } from "@aihot/contracts/time";
import { ReportLayout } from "../features/report/ReportLayout";
import { ReportPaper, reportOutline } from "../features/report/ReportPaper";
import { PhoneShare, ShareActions, shareBrief } from "../features/share/ShareActions";
import { feedLink, kindFromPath, reportPath } from "../features/report/format";
import type { Screen } from "../components/shell/screens";

export const handle: Screen = { tab: "daily", name: "日报" };
export { pageHeaders as headers } from "../lib/api.server";
export const { clientLoader, shouldRevalidate } = pageReuse<typeof loader>();

const PATTERN: Record<ReportKind, RegExp> = {
  daily: /^\d{4}-\d{2}-\d{2}$/,
  weekly: /^\d{4}-W\d{2}$/,
  monthly: /^\d{4}-\d{2}$/,
};

export async function loader({ request, params }: Route.LoaderArgs) {
  const kind = kindFromPath(new URL(request.url).pathname);
  const key = params.key ?? "";
  if (!PATTERN[kind].test(key)) throw data({ message: "not_found" }, { status: 404 });
  const upstream = new Headers();
  const [report, { items: index }] = await Promise.all([
    loadOr404<ReportDetail>(`/api/site/reports/${kind}/${key}`, { responseHeaders: upstream, signal: request.signal }),
    apiGet<ReportNavigationResponse>(`/api/site/reports/${kind}/navigation/${key}`, { responseHeaders: upstream, signal: request.signal }),
  ]);
  return cachedPage(60, { report, index, today: beijingDate(Date.now()) }, upstream);
}

export function meta({ loaderData }: Route.MetaArgs) {
  if (!loaderData) return [{ title: titled("报告不存在") }, { name: "robots", content: "noindex" }];
  const r = loaderData.report;
  const description = reportDescription(r) ?? `${SITE.name} ${r.key} ${subjectAfter("的", REPORT_NAMES[r.kind])}。`;
  const path = `/${r.kind}/${r.key}`;
  return [...pageMeta({
    title: reportTitle(r),
    description,
    path,
    markdown: `/md/${r.kind}/${r.key}`,
    image: `/og/reports/${r.kind}/${r.key}.png`,
    type: "article",
    publishedTime: r.generatedAt,
    prev: r.prev ? reportPath(r.kind, r.prev) : null,
    next: r.next ? reportPath(r.kind, r.next) : null,
    jsonLd: [
      reportLd(r, path, description),
      breadcrumbLd([
        { name: SITE.name, path: "/" },
        ...(r.kind === "daily" ? [{ name: "日报合订本", path: "/daily/archive" }] : []),
        { name: reportTitle(r), path },
      ]),
    ],
  }), feedLink(r.kind)];
}

/** As in the paper, take the public lead first, then its visible highlights, then the inside pages. */
function reportBrief(report: ReportDetail) {
  const items = report.sections.flatMap((s) => s.items);
  if (!items.length && !report.flashes.length) return;
  const lead = report.leadItemId ? items.find((c) => c.itemId === report.leadItemId && c.available) : null;
  const highlights = report.highlights.filter((c) => !lead || c.itemId !== lead.itemId).slice(0, 3);
  const titles = new Map<string, string>();
  for (const c of [...(lead ? [lead] : []), ...highlights, ...items, ...report.flashes]) {
    const key = c.storyId ?? c.itemId ?? c.title;
    if (c.available && !titles.has(key)) titles.set(key, c === lead ? report.lead?.title ?? c.title : c.title);
  }
  const heading = `${withSubject(REPORT_NAMES[report.kind])}｜${reportDateLabel(report.kind, report.key)}`;
  return shareBrief(heading, [...titles.values()]);
}

export default function ReportDetailPage() {
  const { report, index, today } = useLoaderData<typeof loader>();
  const target = { kind: report.kind, id: report.key, title: reportTitle(report), brief: reportBrief(report) };
  return (
    <ReportLayout
      kind={report.kind}
      index={index}
      current={report.key}
      today={today}
      outline={reportOutline(report)}
      phoneActions={<PhoneShare key={report.key} target={target} />}
    >
      <ReportPaper report={report} index={index} actions={<ShareActions key={report.key} target={target} />} />
    </ReportLayout>
  );
}
