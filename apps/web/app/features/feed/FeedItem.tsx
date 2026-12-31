// One report in a feed. Desktop (≥ 700px): a white card beside the time rail. Phones: a compact row with
// the time in the source line, the bookmark at hand, the reason in one line and duplicate reports
// behind one button that opens a sheet. One markup, two presentations. The card is a link as a whole, so
// addresses in its text read short as plain words.
import { memo, useEffect, useRef, useState, type ReactElement } from "react";
import { shortAddresses } from "@aihot/contracts/addresses";
import { Link } from "react-router";
import { IntentLink } from "../../components/ui/IntentLink";
import { Picture } from "../../components/ui/Picture";
import type { GroupInfo, FeedItemSummary, TimelineFilters, TimelineCard } from "@aihot/contracts/site";
import { CATEGORY_LABELS } from "@aihot/contracts/taxonomy";
import { ITEM_COPY } from "@aihot/site";
import { SameEventBadge, SelectedBadge } from "../../components/ui/Badge";
import { ScoreLabel } from "../../components/ui/Score";
import { cardTimeLabel } from "../../lib/format";
import { MediaThumbs, SourceLine, StarButton, readTone } from "./parts";
import { GroupButton, GroupSources } from "./ReadingGroup";
import { QuotedLine } from "../item/QuotedPost";
import { rememberPreview } from "../item/preview";

const FEED_COVER_SIZES = "(min-width: 700px) 168px, (min-width: 640px) 608px, calc(100vw - 32px)";

export interface FeedItemProps {
  item: FeedItemSummary;
  group?: GroupInfo | null;
  progress?: TimelineCard[];
  filters?: TimelineFilters;
  read?: boolean;
  /** Show category and tags under the text (全部动态, topics, search). */
  showTags?: boolean;
  /** The time the item sits at in its list; phones show it in the source line (desktop: on the rail). */
  at?: string;
  /** The list day `at` belongs to; a time from another day shows its date (cardTimeLabel). */
  atDay?: string;
  priority?: boolean;
  deferCover?: boolean;
}

// Native lazy loading still downloads several screens of covers on mobile.
// Keep the same space and start fetching before the card scrolls into view.
function NearbyCover({ children, className = "feed-cover" }: { children: ReactElement; className?: string }) {
  const slot = useRef<HTMLSpanElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    if (!window.IntersectionObserver) return setNear(true);
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        observer.disconnect();
        setNear(true);
      }
    }, { rootMargin: "400px 0px" });
    observer.observe(slot.current!);
    return () => observer.disconnect();
  }, []);
  return near ? children : <><span ref={slot} className={`${className} [@media(scripting:none)]:hidden`} aria-hidden="true" /><noscript>{children}</noscript></>;
}

export const FeedItem = memo(function FeedItem({ item, group, progress, filters, read = false, showTags = false, at, atDay, deferCover, priority = false }: FeedItemProps) {
  const cover = item.channel === "news" && item.cover && (
    <Picture inlineCover src={item.cover.url} srcSet={item.cover.srcSet} alt={`报道配图｜${item.title}`} sizes={FEED_COVER_SIZES}
      loading={priority ? "eager" : "lazy"} fetchPriority={priority ? "high" : undefined}
      decoding="async" className="feed-cover" />
  );
  const isX = item.channel === "x" && !!item.x;
  const media = isX ? item.x!.media : item.weibo?.media;
  const thumbnails = media?.length ? <MediaThumbs title={item.title} media={media} priority={priority} className="mt-2.5" /> : null;
  const open = () => rememberPreview(item);
  const showSources = !!group && (group.additionalSourceCount > 0 || group.reportCount > 1);
  const tags = showTags ? item.tags.slice(0, 3) : [];

  return (
    <article className="feed-card" data-item-id={item.id}>
      <header className="feed-head">
        <SourceLine item={item} className="text-ink-4" />
        {at && (
          <time dateTime={at} className="mono shrink-0 text-[12px] lg:hidden">
            · {cardTimeLabel(at, atDay)}
          </time>
        )}
        {item.selected && (
          <span className="hidden lg:inline-flex">
            {item.sameEvent ? <SameEventBadge /> : <SelectedBadge />}
          </span>
        )}
        <span className="feed-actions">
          <ScoreLabel score={item.score} compactOnPhone />
          <span className="-my-[11px] -mr-3 inline-flex lg:-my-1 lg:mr-0">
            <StarButton item={item} className="size-11 lg:size-[26px]" />
          </span>
        </span>
      </header>

      {isX ? (
        item.summary ? <p className={`mt-1.5 whitespace-pre-line text-[15px] leading-[1.75] line-clamp-5 lg:mt-2 lg:line-clamp-4 ${readTone(read, "text-ink")}`}>
          <IntentLink viewTransition to={`/items/${item.id}`} onClick={open} className="feed-link">
            {shortAddresses(item.summary)}
          </IntentLink>
        </p> : <IntentLink viewTransition to={`/items/${item.id}`} onClick={open} aria-label={`查看 ${item.x!.authorName} 的帖子`} className="absolute inset-0" />
      ) : (
        <div className="lg:flex lg:items-start lg:gap-4">
          {deferCover && cover ? <NearbyCover>{cover}</NearbyCover> : cover}
          <div className="min-w-0 flex-1">
            {/* A card is a section of the list under the page's own heading: level 2, never a skipped level. */}
            <h2 className={`feed-title ${readTone(read, "text-ink")}`}>
              <IntentLink viewTransition to={`/items/${item.id}`} onClick={open} className="feed-link">
                {item.title}
              </IntentLink>
            </h2>
            {item.summary && <p className="feed-summary">{shortAddresses(item.summary)}</p>}
          </div>
        </div>
      )}

      {deferCover && thumbnails ? <NearbyCover className="mt-2.5 block h-[112px]">{thumbnails}</NearbyCover> : thumbnails}
      {isX && item.x!.quoted?.text && <QuotedLine quoted={item.x!.quoted} />}

      {(tags.length > 0 || (showTags && item.category)) && (
        <div className="feed-tags">
          {showTags && item.category && (
            <Link to={`/all?category=${item.category}`} className="hover:text-accent">
              {CATEGORY_LABELS[item.category]}
            </Link>
          )}
          {tags.map((t) => (
            <Link key={t} to={`/all?tag=${encodeURIComponent(t)}`} className="hover:text-accent">
              #{t}
            </Link>
          ))}
        </div>
      )}

      {item.sameEvent && (
        <p className="relative z-10 mt-2 line-clamp-1 text-[12.5px] text-ink-4">
          同一件事，精选收录的是
          <Link viewTransition to={`/items/${item.sameEvent.id}`} className="text-ink-3 transition-colors hover:text-accent">
            《{item.sameEvent.title}》
          </Link>
        </p>
      )}
      {progress && (
        <details className="relative z-10 mt-2 text-[13px]">
          <summary className="w-fit cursor-pointer py-1 font-medium text-accent">同一事件当天另有 {progress.length} 条进展</summary>
          <ul className="mt-1 space-y-1 border-l border-line pl-3">
            {progress.map(({ key, anchorAt, item: related }) => (
              <li key={key}>
                <Link viewTransition to={`/items/${related.id}`} className="block py-1 text-ink-2 hover:text-accent">
                  <span className="mr-2 text-ink-4">{cardTimeLabel(related.publishedAt ?? anchorAt, atDay)} · {related.source.name}</span>
                  {related.title}
                </Link>
              </li>
            ))}
          </ul>
        </details>
      )}
      {group && showSources && (
        <div className="mt-2 hidden lg:block">
          <GroupSources group={group} filters={filters} parentId={item.id} />
        </div>
      )}

      {item.reason && (
        <div className="mt-1 lg:mt-3 lg:border-t lg:border-line-soft lg:pt-3">
          <p className="feed-reason">{`${ITEM_COPY.reasonLabel}：`}{item.reason}</p>
        </div>
      )}

      {/* Phones: duplicate reports open in a sheet. */}
      {group && showSources && <GroupButton group={group} filters={filters} parentId={item.id} />}
    </article>
  );
});
