import { useLayoutEffect, useRef, type ReactNode } from "react";
import { Link, type LinkProps } from "react-router";
import { IntentLink, usePendingPath } from "./IntentLink";
import { useEntrance } from "../../lib/hydration";
import { animateFrom, reducedMotion, useChangedValue } from "../../lib/motion";

/** Where each switch's thumb sat when it last left, relative to its track. */
const thumbs = new Map<string, { left: number; width: number; at: number }>();

function placeOf(el: HTMLElement) {
  const tab = el.getBoundingClientRect();
  const track = el.closest("[data-pill-track]")?.getBoundingClientRect();
  return { left: tab.left - (track?.left ?? 0), width: tab.width, at: Date.now() };
}

/**
 * The white thumb inside the chosen option. It is rendered in place (so it is right without
 * JavaScript) and, when the choice moves, glides over from where the previous thumb was.
 */
function Thumb({ id }: { id: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const entrance = useEntrance();
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const now = placeOf(el);
    const prev = thumbs.get(id);
    if (entrance && !reducedMotion() && prev?.width && now.width && now.at - prev.at < 1000 && (prev.left !== now.left || prev.width !== now.width)) {
      animateFrom(el, { transform: `translateX(${prev.left - now.left}px) scaleX(${prev.width / now.width})` });
    }
    // Read the thumb itself, including its in-flight transform, before React detaches it.
    return () => {
      thumbs.set(id, placeOf(el));
    };
  }, [id, entrance]);
  return <span ref={ref} className="absolute inset-0 origin-left rounded-full bg-surface shadow-[var(--shadow-thumb)] ring-1 ring-line dark:bg-raised" />;
}

function TabCount({ count, active }: { count: number; active: boolean }) {
  const ref = useChangedValue<HTMLSpanElement>(count);
  return <span ref={ref} className={`num text-[0.86em] font-normal transition-colors ${active ? "text-ink-3" : "text-ink-4"}`}>{count}</span>;
}

export interface TabItem {
  key: string;
  label: ReactNode;
  /** Link target; tabs without one call onSelect. */
  to?: string;
  rel?: string;
  /** Prefetch the page when the reader presses the tab (IntentLink). */
  prefetchOnPress?: boolean;
  replace?: boolean;
  onClick?: LinkProps["onClick"];
  /** Start the page it opens at the top (another page rather than another view of this one). */
  resetScroll?: boolean;
  count?: number | null;
}

const SIZES = {
  md: "h-11 px-4 text-[14px] lg:h-9",
  sm: "h-11 px-3.5 text-[13px] lg:h-8",
  xs: "h-11 px-3 text-[12.5px] lg:h-7",
} as const;

/**
 * The site's one switch control: a grey pill track with a white thumb that glides to the chosen
 * option. Boards, categories, sources, report kinds, page sections and language all use it, so every
 * switch looks and moves the same. Scrolls sideways when it runs out of room; `fill` spreads the
 * options evenly across the available width.
 *
 * As links it is navigation; otherwise it chooses one view of the page's content, which assistive
 * technology is told as pressed buttons in a named group. It is not a tablist: no panel is shown or
 * hidden by id, and the tab roles would promise arrow keys and panel relations the control does not have.
 */
export function PillTabs({
  items, active, onSelect, layoutId, size = "md", label, fill = false, className = "",
}: {
  items: TabItem[];
  active: string;
  onSelect?: (key: string) => void;
  /** Unique per control on a page, for the gliding thumb. */
  layoutId: string;
  size?: keyof typeof SIZES;
  label?: string;
  fill?: boolean;
  className?: string;
}) {
  const pending = usePendingPath();
  const links = items.some((t) => t.to);
  const Track = links ? "nav" : "div";
  return (
    <div className={`scrollbar-none max-w-full overflow-x-auto ${fill ? "w-full" : ""} ${className}`}>
      <Track
        data-pill-track=""
        aria-label={label}
        role={links ? undefined : "group"}
        className={`${fill ? "grid w-full" : "inline-flex w-max"} gap-0.5 rounded-full bg-well p-0.5 lg:p-[3px] ring-1 ring-inset ring-line-soft`}
        style={fill ? { gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` } : undefined}
      >
        {items.map((t) => {
          const on = t.key === active;
          const inner = (
            <>
              {on && <Thumb id={layoutId} />}
              <span className="relative inline-flex items-center gap-1">
                {t.label}
                {t.count !== undefined && t.count !== null && <TabCount count={t.count} active={on} />}
              </span>
            </>
          );
          const cls = `relative inline-flex shrink-0 select-none items-center justify-center whitespace-nowrap rounded-full font-medium outline-offset-1 transition-colors active:opacity-75 aria-busy:bg-accent/10 aria-busy:text-accent ${SIZES[size]} ${on ? "text-ink" : "text-ink-3 hover:text-ink"}`;
          const TabLink = t.prefetchOnPress ? IntentLink : Link;
          return t.to ? (
            <TabLink key={t.key} to={t.to} rel={t.rel} replace={t.replace} preventScrollReset={!t.resetScroll} onClick={t.onClick} aria-current={on ? "page" : undefined} aria-busy={(!on && pending === t.to) || undefined} className={cls}>
              {inner}
            </TabLink>
          ) : (
            <button key={t.key} type="button" aria-pressed={on} onClick={() => onSelect?.(t.key)} className={cls}>
              {inner}
            </button>
          );
        })}
      </Track>
    </div>
  );
}
