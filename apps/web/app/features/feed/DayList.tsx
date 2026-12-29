// A page of reports grouped by Beijing day with the same rail and rows as the home timeline
// (全部动态, topics, search results).
import { IntentLink } from "../../components/ui/IntentLink";
import { useMemo, useState } from "react";
import type { FeedItemSummary, TopicPage, TopicReports } from "@aihot/contracts/site";
import { IconChevronRight } from "../../components/icons";
import { beijingDate } from "@aihot/contracts/time";
import { shortAddresses } from "@aihot/contracts/addresses";
import { byBeijingDay, cardTimeLabel } from "../../lib/format";
import { useReadSet } from "../../lib/local-state";
import { DayHeader, TimelineSlot } from "./Timeline";
import { FeedItem } from "./FeedItem";
import { readTone } from "./parts";
import { rememberPreview } from "../item/preview";

/** Group before adding day headers, so a fact covered for several days appears once on this page. */
export function reportDays(items: FeedItemSummary[]) {
  const groups = new Map<string, { lead: FeedItemSummary; others: FeedItemSummary[] }>();
  for (const item of items) {
    const group = item.sameFactAs && groups.get(item.sameFactAs);
    if (group) group.others.push(item);
    else groups.set(item.id, { lead: item, others: [] });
  }
  return byBeijingDay([...groups.values()], ({ lead }) => lead.timelineAt);
}

type TopicGroup = TopicPage["additionalReports"][string] & { slug: string; lead: string };

function OtherReports({ items, day, group }: { items: FeedItemSummary[]; day: string; group?: TopicGroup }) {
  const read = useReadSet();
  const [reports, setReports] = useState<TopicReports>({ items, nextCursor: null });
  const [status, setStatus] = useState<"idle" | "loading" | "failed" | "changed">("idle");
  async function loadMore() {
    if (!group || status === "loading") return;
    setStatus("loading");
    const query = new URLSearchParams({ lead: group.lead });
    if (reports.nextCursor) query.set("after", reports.nextCursor);
    try {
      const res = await fetch(`/api/site/topics/${encodeURIComponent(group.slug)}/reports?${query}`);
      if (res.status === 404) return setStatus("changed");
      if (!res.ok) throw new Error();
      const batch: TopicReports = await res.json();
      setReports({ items: reports.items.concat(batch.items), nextCursor: batch.nextCursor });
      setStatus("idle");
    } catch {
      setStatus("failed");
    }
  }
  return (
    <details className="mt-1 rounded-control bg-well px-3 text-[13px]" onToggle={e => {
      if (e.currentTarget.open && group && !reports.items.length && status === "idle") void loadMore();
    }}>
      <summary className="cursor-pointer py-3 text-ink-3 hover:text-accent lg:py-2">
        同一消息的其他 {group?.count ?? items.length} 篇报道
        {(group?.hasSelected ?? items.some(item => item.selected && !item.sameEvent)) && <span className="ml-2 text-amber-ink">含精选</span>}
      </summary>
      <ul className="divide-y divide-line-soft border-t border-line-soft">
        {(group ? reports.items : items).map(item => {
          const at = item.publishedAt ?? item.timelineAt;
          const title = item.x ? shortAddresses(item.summary ?? "") || "查看原帖" : item.title;
          return (
            <li key={item.id}>
              <IntentLink viewTransition to={`/items/${item.id}`} onClick={() => rememberPreview(item)}
                className="block py-2 lg:flex lg:items-baseline lg:gap-3">
                <span className="block text-[12px] text-ink-4">
                  <time dateTime={at} className="num">{cardTimeLabel(at, day)}</time> · {item.weibo?.author ?? item.x?.authorName ?? item.source.name}
                  {item.selected && !item.sameEvent && <span className="ml-2 text-amber-ink">精选</span>}
                </span>
                <span className={`line-clamp-2 text-[14px] hover:text-accent lg:flex-1 ${readTone(read.has(item.id), "text-ink-2")}`}>{title}</span>
              </IntentLink>
            </li>
          );
        })}
      </ul>
      {status === "changed" ? <p role="status" className="py-3 text-ink-3">报道已更新，请刷新页面查看。</p>
        : (status !== "idle" || reports.nextCursor) && (
          <button type="button" className="w-full py-3 text-accent" disabled={status === "loading"} onClick={loadMore}>
            {status === "loading" ? "加载中…" : status === "failed" ? "加载失败，点击重试" : "加载更多报道"}
          </button>
        )}
    </details>
  );
}

export function DayList({ items, todayCount = null, headerAside, topicPage }: {
  items: FeedItemSummary[]; todayCount?: number | null; headerAside?: React.ReactNode;
  topicPage?: TopicPage;
}) {
  const readSet = useReadSet();
  const today = beijingDate(Date.now());
  const days = useMemo(() => reportDays(items), [items]);
  return (
    <div>
      {days.map(({ day, entries: list }, i) => (
        <section key={day} aria-label={day}>
          <DayHeader day={day} today={today} count={day === today ? todayCount : null} aside={i === 0 ? headerAside : undefined} />
          <ol className="lg:pt-1">
            {list.map(({ lead: it, others }) => {
              // The card shows when it was published, not when the site received it; a card whose
              // publication predates its day carries its date (cardTimeLabel).
              const shownAt = it.publishedAt ?? it.timelineAt;
              const extra = topicPage?.additionalReports?.[it.id];
              const group = extra && { ...extra, slug: topicPage!.topic.slug, lead: it.id };
              const card = <FeedItem item={it} priority={it === items[0]} read={readSet.has(it.id)} showTags at={shownAt} atDay={day} />;
              return (
                <TimelineSlot key={it.id} dataKey={it.id} at={shownAt} day={day}>
                  {others.length || group ? <div className="min-w-0">{card}
                    <OtherReports key={group && `${group.slug}:${group.count}`} items={others} day={day} group={group} />
                  </div> : card}
                </TimelineSlot>
              );
            })}
          </ol>
        </section>
      ))}
    </div>
  );
}

/**
 * Numbered pages (the list stays crawlable), with previous / next at the ends. Phones show previous,
 * "2 / 50" and next as large buttons; the numbers stay in the page for crawlers.
 */
export function Pagination({ page, pageCount, href }: { page: number; pageCount: number; href: (p: number) => string }) {
  if (pageCount <= 1) return null;
  const pages = [...new Set([1, pageCount, page - 2, page - 1, page, page + 1, page + 2].filter((p) => p >= 1 && p <= pageCount))].sort((a, b) => a - b);
  const btn = "inline-flex h-9 min-w-9 items-center justify-center rounded-full px-2.5 text-[13px] transition-colors";
  return (
    <nav aria-label="分页" className="mt-6 flex flex-wrap items-center justify-center gap-3 lg:gap-1">
      {page > 1 && (
        <IntentLink to={href(page - 1)} className={`${btn} h-11 border border-line-strong bg-surface px-5 text-[14px] text-ink-2 active:bg-bg-sunk lg:h-9 lg:px-3 lg:text-[13px] lg:text-ink-3 lg:hover:border-ink-4 lg:hover:text-ink`}>
          上一页
        </IntentLink>
      )}
      <span className="num px-1 text-[13px] text-ink-4 lg:hidden">
        {page} / {pageCount}
      </span>
      {pages.map((p, i) => (
        <span key={p} className="hidden items-center gap-1 lg:flex">
          {i > 0 && p - pages[i - 1]! > 1 && <span className="px-0.5 text-ink-4">…</span>}
          <IntentLink
            to={href(p)}
            aria-current={p === page ? "page" : undefined}
            className={`num ${btn} ${p === page ? "bg-ink font-semibold text-bg" : "text-ink-3 hover:bg-bg-sunk hover:text-ink"}`}
          >
            {p}
          </IntentLink>
        </span>
      ))}
      {page < pageCount && (
        <IntentLink to={href(page + 1)} className={`${btn} h-11 gap-0.5 border border-line-strong bg-surface px-5 text-[14px] text-ink-2 active:bg-bg-sunk lg:h-9 lg:px-3 lg:text-[13px] lg:text-ink-3 lg:hover:border-ink-4 lg:hover:text-ink`}>
          下一页 <IconChevronRight size={14} />
        </IntentLink>
      )}
    </nav>
  );
}
