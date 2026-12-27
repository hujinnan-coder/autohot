import { redirect, useLoaderData } from "react-router";
import type { Route } from "./+types/report-latest";
import { REPORT_NAMES, type ReportLatestPage } from "@aihot/contracts/site";
import { REPORTS, subjectAfter, withSubject } from "@aihot/site";
import { cachedPage, loadOr404, withLandingSource } from "../lib/api.server";
import { pageReuse } from "../lib/page-reuse";
import { pageMeta } from "../lib/seo";
import { beijingDate } from "@aihot/contracts/time";
import { EmptyState } from "../components/ui/Page";
import { ReportLayout } from "../features/report/ReportLayout";
import { KIND_PATH, feedLink, kindFromPath, reportPath } from "../features/report/format";
import type { Screen } from "../components/shell/screens";

export const handle: Screen = { tab: "daily", name: "日报" };
export { pageHeaders as headers } from "../lib/api.server";
export const { clientLoader, shouldRevalidate } = pageReuse<typeof loader>();

export async function loader({ request }: Route.LoaderArgs) {
  const url = new URL(request.url);
  const kind = kindFromPath(url.pathname);
  const upstream = new Headers();
  const { index, report } = await loadOr404<ReportLatestPage>(`/api/site/reports/${kind}/latest-page`, { responseHeaders: upstream, signal: request.signal });
  // An issue has one address, its own: whoever arrives here is sent on to the newest. The answer is never
  // cached (a page response that is not a 200 carries no-store), so tomorrow it names tomorrow's issue.
  if (report) throw redirect(withLandingSource(reportPath(kind, report.key), request), 301);
  // Before the first issue exists the entry stays and says so.
  return cachedPage(60, { kind, index, today: beijingDate(Date.now()) }, upstream);
}

export function meta({ loaderData }: Route.MetaArgs) {
  const kind = loaderData?.kind ?? "daily";
  return [...pageMeta({
    title: withSubject(REPORT_NAMES[kind]),
    description: `${REPORTS.descriptions[kind]}。`,
    path: KIND_PATH[kind],
    noindex: true,
    image: `/og/pages/${kind}.png`,
  }), feedLink(kind)];
}

export default function ReportLatestPage() {
  const { kind, index, today } = useLoaderData<typeof loader>();
  return (
    <ReportLayout key={kind} kind={kind} index={index} current={null} today={today} outline={[]}>
      <EmptyState title={subjectAfter("还没有发布", REPORT_NAMES[kind])}>第一期发布后会出现在这里。</EmptyState>
    </ReportLayout>
  );
}
