import { Link } from "react-router";
import { WEIBO_PROFILE, type SiteItemDetail, type StoryFollowupsResponse } from "@aihot/contracts/site";
import { IconExternal } from "../../components/icons";
import { MoreLink } from "../../components/ui/Page";
import { fullDateTime } from "../../lib/format";
import { addsContext } from "./ArticleContext";

type Report = SiteItemDetail["storyReports"][number];

function ReportRow({ report, summary, progress }: { report: Report; summary?: string; progress: boolean }) {
  const at = report.publishedAt ?? report.timelineAt;
  const profile = report.originalUrl && WEIBO_PROFILE.test(report.originalUrl);
  return (
    <li className="py-3 [overflow-wrap:anywhere]">
      <div className="flex items-baseline justify-between gap-2 text-[12px] text-ink-3">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          {report.firstParty && <span className="font-semibold text-accent">一手来源</span>}
          <span>{report.sourceName}</span>
          {at && <time dateTime={at} className="num">{fullDateTime(at)}{report.publishedAt ? "" : " 收录"}</time>}
          {report.selected && <span>{progress ? "精选进展" : "精选"}</span>}
        </div>
        {report.originalUrl && (
          <a href={report.originalUrl} target="_blank" rel="noopener noreferrer"
            className="inline-flex shrink-0 items-center gap-1 hover:text-accent touch:-my-3 touch:min-h-11">
            {profile ? "博主主页" : "原文"}<IconExternal size={12} />
          </a>
        )}
      </div>
      <Link viewTransition to={`/items/${report.id}`} className="mt-1 block text-[15px] font-medium leading-relaxed text-ink hover:text-accent">
        {report.title}
      </Link>
      {summary && <p className="mt-1.5 text-[14px] leading-[1.75] text-ink-2"><span className="text-ink-3">AI 摘要 · </span>{summary}</p>}
    </li>
  );
}

/** 进展可能早于本文。代表稿与报道列表重合时只展示一次，保留出处。 */
export function StoryFollowups({ followups, item, eventLink }: { eventLink: string; followups: StoryFollowupsResponse | null; item: SiteItemDetail }) {
  if (!item.story) return null;
  const path = `/story/${item.story.publicId}`;
  const seen = new Set([item.id, item.sameEvent?.id]);
  const reports = item.storyReports.filter(r => !seen.has(r.id));
  const progress = new Map(followups?.items
    .filter(d => d.factId !== item.group?.factId && !seen.has(d.representative.id))
    .map(d => [d.representative.id, d.representative]));
  const shown = [item.title, item.summary, item.reason, item.storyDigest?.text];
  const sources = new Set([item.source.name]);
  const rows = reports.map(r => {
    let summary;
    if (!item.body && r.summary && sources.size < 3 && !sources.has(r.sourceName) && addsContext(r.summary, r.title, ...shown)) {
      summary = r.summary;
      shown.push(summary);
      sources.add(r.sourceName);
    }
    const isProgress = progress.has(r.id);
    progress.delete(r.id);
    return <ReportRow key={r.id} report={r} summary={summary} progress={isProgress} />;
  });

  if (!rows.length && !progress.size) return <noscript><a href={path}>查看事件全部报道</a></noscript>;
  return (
    <section className="mt-8 border-t border-line pt-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-[16px] font-semibold text-ink">报道与进展</h2>
        <MoreLink to={path}>{eventLink}</MoreLink>
      </div>
      {rows.length > 0 && (
        <>
          <p className="mt-1 text-[12px] text-ink-3">
            同事件另有 {item.storyReportCount} 篇报道{item.storyReportCount > rows.length ? `（展示 ${rows.length} 篇）` : ""}
          </p>
          <ul className="divide-y divide-line-soft">{rows}</ul>
        </>
      )}
      {progress.size > 0 && (
        <ul className="divide-y divide-line-soft">
          {[...progress.values()].map(r => (
            <li key={r.id}>
              <Link viewTransition to={`/items/${r.id}`} className="block py-3 text-[15px] leading-relaxed text-ink-2 hover:text-accent">
                <span className="mb-1 block text-[12px] text-ink-3">
                  精选进展 · {r.source.name} · <time dateTime={r.publishedAt ?? r.timelineAt}>{fullDateTime(r.publishedAt ?? r.timelineAt)}{r.publishedAt ? "" : " 收录"}</time>
                </span>
                {r.title}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
