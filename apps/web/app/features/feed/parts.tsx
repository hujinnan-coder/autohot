// Small building blocks shared by feed items, detail pages and lists.
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router";
import type { FeedItemSummary, MediaView, XPostView } from "@aihot/contracts/site";
import { IconBookmark } from "../../components/icons";
import { SourceAvatar } from "../../components/ui/SourceAvatar";
import { Lightbox } from "../../components/ui/Lightbox";
import { Picture } from "../../components/ui/Picture";
import { toggleStar, useIsStarred } from "../../lib/local-state";

/** The text colour of a report: grey once this browser has opened it, so the unread ones stand out. */
export const readTone = (read: boolean, unread: string) => (read ? "text-ink-4" : unread);

type SourceLineItem = Pick<FeedItemSummary, "source" | "channel" | "weibo"> & {
  x: Pick<XPostView, "authorName" | "handle" | "avatarUrl" | "avatarSrcSet"> | null;
};

/** The source's name with its icon when available, or, for X, avatar + display name + @handle. */
export function SourceLine({ item, className = "" }: { item: SourceLineItem; className?: string }) {
  if (item.channel === "x" && item.x) {
    return (
      <span className={`flex min-w-0 items-center gap-1.5 ${className}`}>
        <SourceAvatar name={item.x.authorName} avatarUrl={item.x.avatarUrl} avatarSrcSet={item.x.avatarSrcSet} size={16} />
        <span className="truncate text-ink-3">{item.x.authorName}</span>
        <span className="hidden shrink-0 text-ink-4 min-[400px]:inline">@{item.x.handle}</span>
      </span>
    );
  }
  // A Weibo post is an account's own voice: the account avatar and name, not the feed's source label.
  if (item.channel === "weibo" && item.weibo) {
    return (
      <span className={`flex min-w-0 items-center gap-1.5 ${className}`}>
        {item.source.iconUrl && <SourceAvatar name={item.weibo.author} iconUrl={item.source.iconUrl} size={16} />}
        <span className="truncate text-ink-3">{item.weibo.author}</span>
        <span className="hidden shrink-0 text-ink-4 min-[400px]:inline">微博</span>
      </span>
    );
  }
  if (item.channel === "news" && item.source.iconUrl) {
    return (
      <span className={`flex min-w-0 items-center gap-1.5 ${className}`}>
        <SourceAvatar name={item.source.name} iconUrl={item.source.iconUrl} size={16} />
        <span className="truncate">{item.source.name}</span>
      </span>
    );
  }
  return <span className={`min-w-0 truncate ${className}`}>{item.source.name}</span>;
}

/** Up to four media thumbnails, kept small in lists (the detail page shows them larger). Videos are stills. */
export function MediaThumbs({ title, media, priority = false, className = "" }: { title: string; media: MediaView[]; priority?: boolean; className?: string }) {
  // Only mount the viewer on the card that was opened. Keep it for the exit animation.
  const [index, setIndex] = useState<number | null>();
  const shown = media.slice(0, 4);
  if (!shown.length) return null;
  const single = shown.length === 1;
  const frame = `relative shrink-0 overflow-hidden rounded-control border border-line-soft bg-bg-sunk ${single ? "max-w-[240px]" : "w-[112px]"}`;
  const mediaAlt = (m: MediaView, position: number) => m.alt?.trim() ||
    `${title} · ${m.kind === "video" ? "视频封面" : "配图"}${media.length > 1 ? " " + (position + 1) : ""}`;
  const images = index === undefined ? null : media.flatMap((m, i) => m.kind === "image" ? [{ src: m.fullUrl ?? m.url, alt: mediaAlt(m, i) }] : []);

  return (
    <div className={`flex gap-1.5 overflow-hidden ${className}`}>
      {shown.map((m, position) => {
        // With no intrinsic dimensions, use the card rendition for the 112px-high
        // preview. The gallery still opens the original, regardless of this choice.
        const width = single && m.width && m.height ? Math.min(240, Math.ceil(112 * m.width / m.height)) : 112;
        const lead = priority && position === 0;
        const thumbnail = (
          <Picture src={m.poster ?? m.url} srcSet={m.srcSet} sizes={`${width}px`}
            width={m.width ?? undefined} height={m.height ?? undefined} alt={mediaAlt(m, position)} loading={lead ? "eager" : "lazy"} fetchPriority={lead ? "high" : undefined} decoding="async"
            className={`h-[112px] object-cover ${single ? "w-auto max-w-[240px]" : "w-[112px]"}`} />
        );
        if (m.kind === "image") return (
          <button key={m.url} type="button" aria-label={`查看图片：${mediaAlt(m, position)}`}
            className={`${frame} z-10 cursor-zoom-in focus-visible:outline-offset-[-3px]`}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              setIndex(shown.slice(0, position).filter((entry) => entry.kind === "image").length);
            }}
          >
            {thumbnail}
          </button>
        );
        return (
          <span key={m.url} className={frame}>
            {thumbnail}
            <span className="absolute inset-0 grid place-items-center" aria-hidden="true">
              <span className="grid size-8 place-items-center rounded-full bg-black/55 text-white">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" className="ml-px">
                  <path d="M7 4.5v15a1 1 0 001.5.87l13-7.5a1 1 0 000-1.74l-13-7.5A1 1 0 007 4.5z" />
                </svg>
              </span>
            </span>
          </span>
        );
      })}
      {images && <Lightbox images={images} index={index ?? null} onIndex={setIndex} onClose={() => setIndex(null)} />}
    </div>
  );
}

type Starrable = Pick<FeedItemSummary, "id" | "title" | "summary" | "source" | "publishedAt" | "score" | "selected">;

/** Whether an item is in this browser's 收藏 and its toggle. */
export function useStar(item: Starrable) {
  const on = useIsStarred(item.id);
  const [pulse, setPulse] = useState(0);
  const [error, setError] = useState<{ full: boolean } | null>(null);
  useEffect(() => {
    if (!error) return;
    const timer = setTimeout(() => setError(null), 6000);
    return () => clearTimeout(timer);
  }, [error]);
  const toggle = () => {
    const result = toggleStar({
      id: item.id, title: item.title, summary: item.summary, sourceName: item.source.name,
      publishedAt: item.publishedAt, score: item.score, aiSelected: item.selected,
    });
    if (result === "added") setPulse((p) => p + 1);
    setError(result === "failed" || result === "full" ? { full: result === "full" } : null);
  };
  const notice = error && createPortal(
    <div role="alert" className="fixed bottom-[calc(76px+env(safe-area-inset-bottom))] left-1/2 z-[80] w-max max-w-[calc(100%_-_32px)] -translate-x-1/2 rounded-tile bg-ink px-4 py-3 text-[14px] text-bg shadow-[var(--shadow-pop)] lg:bottom-8">
      {error.full ? <>收藏已满，原有收藏已保留。<Link to="/starred" className="py-3 font-semibold underline">整理收藏</Link></>
        : "收藏未更改。浏览器存储已满或不可用，请检查后重试。"}
    </div>, document.body);
  return { on, toggle, pulse, notice };
}

/** Bookmark toggle kept in this browser (收藏): 26px, or sized by `className`. */
export function StarButton({ item, className = "size-[26px]" }: { item: Starrable; className?: string }) {
  const { on, toggle, pulse, notice } = useStar(item);
  return (
    <>
      <button
        type="button"
        aria-pressed={on}
        aria-label={on ? "取消收藏" : "收藏"}
        title={on ? "取消收藏" : "收藏"}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          toggle();
        }}
        className={`relative z-10 inline-flex shrink-0 items-center justify-center rounded-control transition-colors ${on ? "text-accent" : "text-ink-4 hover:bg-bg-sunk hover:text-ink-2"} ${className}`}
      >
        <span key={pulse} className={`flex ${pulse ? "anim-pop-in" : ""}`}>
          <IconBookmark size={16} filled={on} />
        </span>
      </button>
      {notice}
    </>
  );
}
