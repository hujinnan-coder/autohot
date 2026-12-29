// The 精选 home's day-grouped feed: a time rail with cards on desktop, rows under grey day bars on phones.
// Keeps its place across back navigation and loads further pages. There is no "new items" prompt:
// readers refresh for the latest head — on phones also by tapping the tab again. The paged lists
// (DayList) share its day header and slot.
import { cloneElement, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigation } from "react-router";
import { Collapse } from "../../components/ui/Presence";
import { ToggleChip } from "../../components/ui/Controls";
import { firstScreenPictures, type TimelineCard, type TimelineFilters, type TimelineResponse } from "@aihot/contracts/site";
import { FeedItem } from "./FeedItem";
import { IconChevronDown } from "../../components/icons";
import { RingMark } from "@aihot/site/brand/Logo.tsx";
import { EmptyState } from "../../components/ui/Page";
import { beijingDate, beijingWeekday, monthDay } from "@aihot/contracts/time";
import { byBeijingDay, cardTimeLabel, weekdayShort } from "../../lib/format";
import { useChangedValue } from "../../lib/motion";
import { isHydrated } from "../../lib/hydration";
import { setUnreadOnly, useReadSet, useUnreadOnly } from "../../lib/local-state";
import { filterParams, listPath } from "../../lib/seo";
import { isReload, readSnapshot, restoreAnchor, saveSnapshot, useSaveOnLeave } from "../../lib/restore";

const AUTO_BATCHES = 3;

function DayCount({ count }: { count: number }) {
  const ref = useChangedValue<HTMLSpanElement>(count);
  return <span ref={ref} className="num inline-block">{count}</span>;
}

interface ListState {
  version: 2;
  cards: TimelineCard[];
  nextCursor: string | null;
  dayCounts: Record<string, number>;
  collapsed: string[];
  batches: number;
}

function fromResponse(r: TimelineResponse): ListState {
  return { version: 2, cards: r.cards, nextCursor: r.nextCursor, dayCounts: r.dayCounts, collapsed: [], batches: 1 };
}

/**
 * Sticky day header under the phone bar: a quiet row on desktop, a grey full-width bar on phones. `aside`
 * ends the row; on phones it sits beside the count unless `asideOnPhone` is false (a control: there the
 * whole bar is the fold button).
 */
export function DayHeader({ day, today, count, collapsed, onToggle, aside, asideOnPhone = true }: { day: string; today: string; count: number | null; collapsed?: boolean; onToggle?: React.MouseEventHandler<HTMLButtonElement>; aside?: React.ReactNode; asideOnPhone?: boolean }) {
  const date = monthDay(day, today);
  const weekday = beijingWeekday(day);
  const short = weekdayShort(day);
  const phoneRow = (
    <>
      <span className="text-[14px] font-bold text-ink">{day === today ? "今天" : date}</span>
      {day === today && <span className="text-[12.5px] text-ink-3">{date}</span>}
      <span className="text-[12.5px] text-ink-3">{short}</span>
      <span className="ml-auto flex items-center gap-1 text-[12.5px] text-ink-3">
        {asideOnPhone && aside}
        {count !== null && (
          <span>
            <DayCount count={count} /> 条
          </span>
        )}
        {onToggle && <IconChevronDown size={15} className={`transition-transform duration-(--motion-change) ${collapsed ? "-rotate-90" : ""}`} />}
      </span>
    </>
  );
  return (
    <div className="bleed sticky top-[var(--bar-h)] z-20 bg-daybar lg:mx-0 lg:bg-bg lg:px-0">
      {/* Phones: a full-width day bar; on the timeline the whole bar folds the day. No aria-label: the name keeps
          the text the bar shows, which is what a voice-control user says. */}
      {onToggle ? (
        <button type="button" onClick={onToggle} aria-expanded={!collapsed} className="flex h-11 w-full items-center gap-2 text-left lg:hidden">
          {phoneRow}
          <span className="sr-only">{collapsed ? "，展开" : "，收起"}</span>
        </button>
      ) : (
        <div className="flex h-9 items-center gap-2 lg:hidden">{phoneRow}</div>
      )}
      {/* Desktop: date text shares the page's left edge, regardless of how many digits it has. */}
      <div className="hidden h-11 items-center gap-3 lg:flex">
        {onToggle ? (
          <button type="button" onClick={onToggle} aria-expanded={!collapsed} className="whitespace-nowrap text-left text-[18px] font-semibold leading-6 text-ink">
            {date}
          </button>
        ) : (
          <time dateTime={day} className="whitespace-nowrap text-[18px] font-semibold leading-6 text-ink">{date}</time>
        )}
        {onToggle ? (
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={!collapsed}
            aria-label={collapsed ? `展开${date}` : `收起${date}`}
            className="grid size-6 place-items-center justify-self-center rounded-full text-ink-4 transition-colors hover:bg-bg-sunk hover:text-ink"
          >
            <IconChevronDown size={14} className={`transition-transform duration-(--motion-change) ${collapsed ? "-rotate-90" : ""}`} />
          </button>
        ) : null}
        <span className="text-[13px] text-ink-4">
          {weekday}
          {count !== null && (
            <>
              {" · "}
              <DayCount count={count} /> 条
            </>
          )}
        </span>
        {aside && <span className="ml-auto text-[12px] text-ink-4">{aside}</span>}
      </div>
    </div>
  );
}

/**
 * One dated slot: the time, the rail (desktop) and the item. As on the original timeline, the rail is a
 * 1px line from this node's centre to the next one's, so the day reads as one continuous thread.
 */
export function TimelineSlot({ at, day, children, fresh = false, delay = 0, dataKey }: { at: string; day?: string; children: React.ReactNode; fresh?: boolean; delay?: number; dataKey?: string }) {
  return (
    <li
      data-card-key={dataKey}
      className={fresh ? "timeline-slot animate-fade-up" : "timeline-slot"}
      style={fresh ? { animationDelay: `${delay}ms` } : undefined}
    >
      <div className="timeline-row">
        <time dateTime={at} className="mono timeline-time">{cardTimeLabel(at, day)}</time>
        <span aria-hidden="true" className="timeline-rail" />
        {children}
      </div>
    </li>
  );
}

export function Timeline({ initial, filters }: { initial: TimelineResponse; filters: TimelineFilters }) {
  const location = useLocation();
  const navigation = useNavigation();
  const readSet = useReadSet();
  const unreadOnly = useUnreadOnly();
  const historyKey = location.key;

  // Back navigation (client side): restore synchronously from the snapshot. A full reload restores
  // after hydration so the first client render matches the server HTML.
  const [state, setState] = useState<ListState>(() => {
    if (isHydrated()) {
      const snap = readSnapshot<ListState>(historyKey);
      if (snap?.data.version === 2 && snap.data.cards.length > 0) return snap.data;
    }
    return fromResponse(initial);
  });
  const restoredRef = useRef(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [freshCards, setFreshCards] = useState<Set<TimelineCard>>(() => new Set());
  const stateRef = useRef(state);
  stateRef.current = state;

  // Filters (i.e. the loader data) changed. A page still loading for the old filters is cancelled, and a
  // response that arrives anyway is dropped (it belongs to another list and cursor). Back or forward to a
  // filter already visited restores what that history entry had loaded and folded; a new one starts over.
  const filterKey = listPath("/api/site/timeline", filterParams(filters));
  const lastFilterKey = useRef(filterKey);
  const pageRequest = useRef<AbortController | null>(null);
  useEffect(() => () => pageRequest.current?.abort(), []);
  useLayoutEffect(() => {
    if (lastFilterKey.current !== filterKey) {
      lastFilterKey.current = filterKey;
      pageRequest.current?.abort();
      pageRequest.current = null;
      setLoadingMore(false);
      setLoadError(false);
      const snap = readSnapshot<ListState>(historyKey);
      if (snap?.data.version === 2 && snap.data.cards.length > 0) {
        setState(snap.data);
        restoreAnchor(snap.anchor, snap.scrollY);
      } else {
        setState(fromResponse(initial));
      }
    }
  }, [filterKey, initial, historyKey]);

  // The same list with new data (the tab tapped again at the top, or the brand tapped): start over from
  // the fresh head. A change of filters is handled above.
  const lastData = useRef({ initial, filterKey });
  useLayoutEffect(() => {
    const prev = lastData.current;
    lastData.current = { initial, filterKey };
    if (prev.initial === initial || prev.filterKey !== filterKey) return;
    pageRequest.current?.abort();
    pageRequest.current = null;
    setLoadingMore(false);
    setLoadError(false);
    setState(fromResponse(initial));
  }, [initial, filterKey]);

  useLayoutEffect(() => {
    if (restoredRef.current) return;
    restoredRef.current = true;
    const snap = readSnapshot<ListState>(historyKey);
    if (!isHydrated()) {
      // A full load keeps the server's fresh list when the reader reloaded; after a back/forward
      // that reloaded the document, it restores the saved list and position.
      if (snap?.data.version === 2 && snap.data.cards.length > 0 && !isReload()) {
        setState(snap.data);
        requestAnimationFrame(() => restoreAnchor(snap.anchor, snap.scrollY));
      }
      return;
    }
    if (snap?.data.version === 2 && snap.data.cards.length > 0) restoreAnchor(snap.anchor, snap.scrollY);
  }, [historyKey]);

  // Save the snapshot whenever we leave this history entry.
  useEffect(() => {
    if (navigation.state === "loading" && navigation.location && navigation.location.key !== historyKey) {
      saveSnapshot(historyKey, stateRef.current);
    }
  }, [navigation.state, navigation.location, historyKey]);
  useSaveOnLeave(historyKey, () => stateRef.current);

  const loadMore = useCallback(async () => {
    const s = stateRef.current;
    if (!s.nextCursor || pageRequest.current) return;
    const key = listPath("/api/site/timeline", filterParams(filters));
    const controller = new AbortController();
    pageRequest.current = controller;
    const current = () => lastFilterKey.current === key && !controller.signal.aborted;
    setLoadingMore(true);
    setLoadError(false);
    try {
      const res = await fetch(listPath("/api/site/timeline", { ...filterParams(filters), cursor: s.nextCursor }), { signal: controller.signal });
      if (res.status === 400) {
        // A cached head can still offer the rejected cursor. Stop there for a manual retry,
        // and count a restart against the automatic limit even if a later page failed.
        const head = await fetch(key, { signal: controller.signal });
        if (!head.ok) throw new Error(String(head.status));
        const page = (await head.json()) as TimelineResponse;
        if (!current()) return;
        if (page.nextCursor === s.nextCursor) throw new Error("Cursor did not refresh");
        setState({ ...fromResponse(page), batches: s.batches + 1 });
        return;
      }
      if (!res.ok) throw new Error(String(res.status));
      const page = (await res.json()) as TimelineResponse;
      if (!current()) return;
      const seen = new Set(stateRef.current.cards.map(c => c.key));
      const added = page.cards.filter(c => !seen.has(c.key));
      // Only stagger the leading rows. Animating the whole page creates layers off screen.
      setFreshCards(new Set(added.slice(0, 5)));
      setState((prev) => ({
        ...prev,
        cards: [...prev.cards, ...added],
        nextCursor: page.nextCursor,
        dayCounts: { ...prev.dayCounts, ...page.dayCounts },
        batches: prev.batches + 1,
      }));
    } catch {
      if (current()) setLoadError(true);
    } finally {
      if (pageRequest.current === controller) {
        pageRequest.current = null;
        setLoadingMore(false);
      }
    }
  }, [filters]);

  // Auto-load a few batches when the sentinel nears the viewport, then hand over to a button.
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sentinel.current;
    if (!el || loadError || !state.nextCursor || state.batches >= AUTO_BATCHES) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) void loadMore();
    }, { rootMargin: "900px 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, [state.nextCursor, state.batches, loadMore, loadError]);

  const today = beijingDate(Date.now());
  // 只看未读 hides cards read in this browser: an ordinary card by its own id, a reading group by any
  // of its selected reports, so a read representative does not hide the unread reports behind it.
  // A group kept that way is not drawn as read; its expansion marks which reports are unread.
  const unreadVisible = useCallback(
    (card: TimelineCard) => !readSet.has(card.item.id) || (card.group?.memberIds?.some((id) => !readSet.has(id)) ?? false),
    [readSet],
  );
  const days = useMemo(
    () => byBeijingDay(unreadOnly ? state.cards.filter(unreadVisible) : state.cards, (c) => c.anchorAt),
    [state.cards, unreadOnly, unreadVisible],
  );

  const visibleCount = useMemo(() => days.reduce((n, d) => n + d.entries.length, 0), [days]);
  // With the filter on, a page whose cards are all read would show nothing: keep paging until
  // something is visible. It stops at the list's own automatic bound and leaves the rest to the
  // button, so loading keeps a clear edge and a manual way to continue.
  useEffect(() => {
    if (!unreadOnly || visibleCount > 0 || loadingMore || loadError) return;
    if (!state.nextCursor || state.batches >= AUTO_BATCHES) return;
    void loadMore();
  }, [unreadOnly, visibleCount, loadingMore, loadError, state.nextCursor, state.batches, loadMore]);

  // Keep only the most recently folded long day mounted. Reopening it avoids rebuilding
  // all its cards. The arrow signals the change without painting a whole day into a layer.
  // Match the first card by identity so a new result set does not inherit the cache.
  const [retainedFirst, setRetainedFirst] = useState<TimelineCard | null>(null);
  const fold = useRef<{ section: HTMLElement; top: number } | null>(null);
  useLayoutEffect(() => {
    if (!fold.current) return;
    const { section, top } = fold.current;
    fold.current = null;
    const delta = section.getBoundingClientRect().top - top;
    if (delta < -1) window.scrollBy(0, delta);
  }, [state.collapsed]);
  const toggleDay = (day: string, button: HTMLButtonElement, keep: TimelineCard | null) => {
    const section = button.closest("section");
    if (keep && section) {
      const top = section.firstElementChild!.getBoundingClientRect().top;
      if (section.getBoundingClientRect().top < top - 1) fold.current = { section, top };
    }
    setRetainedFirst(keep);
    if (freshCards.size) setFreshCards(new Set());
    setState((s) => ({ ...s, collapsed: s.collapsed.includes(day) ? s.collapsed.filter((d) => d !== day) : [...s.collapsed, day] }));
  };

  const pictures = useMemo(() => firstScreenPictures(initial.cards), [initial.cards]);
  const lead = pictures[0];

  // Folding one date leaves every other date's rows intact.
  const lists = useMemo(() => {
    let order = 0;
    return days.map(({ day, entries: cards }) => {
      // Use only the cards the reader can see. Another page can add to the same day.
      const stories = new Map<string, TimelineCard[]>();
      for (const card of cards) {
        if (!card.storyPublicId) continue;
        const entries = stories.get(card.storyPublicId) ?? [];
        entries.push(card);
        stories.set(card.storyPublicId, entries);
      }
      return cards.map((c) => {
        const siblings = c.storyPublicId ? stories.get(c.storyPublicId) : undefined;
        const fresh = freshCards.has(c);
        const delay = fresh ? order++ * 12 : 0;
        // The card shows when it was published, not when the site received it; a card whose
        // publication predates its day carries its date (cardTimeLabel).
        const shownAt = c.item.publishedAt ?? c.anchorAt;
        return (
          <TimelineSlot key={c.key} dataKey={c.key} at={shownAt} day={day} fresh={fresh} delay={delay}>
            <FeedItem item={c.item} progress={siblings?.[0] === c && siblings.length > 1 ? siblings.slice(1) : undefined} priority={c === lead} deferCover={!pictures.includes(c)} group={c.group} filters={filters} read={readSet.has(c.item.id) && !(unreadOnly && unreadVisible(c))} at={shownAt} atDay={day} />
          </TimelineSlot>
        );
      });
    });
  }, [days, freshCards, pictures, lead, filters, readSet, unreadOnly, unreadVisible]);
  const unreadToggle = (
    <ToggleChip on={unreadOnly} onToggle={() => { setFreshCards(new Set()); setUnreadOnly(!unreadOnly); }}>
      只看未读
    </ToggleChip>
  );
  return (
    <div data-results="" className="relative">
      {/* Desktop puts it on the first date row; phones, and a list the filter left empty, keep its own row. */}
      <div className={`mb-2 flex justify-end ${days.length ? "lg:hidden" : ""}`}>{unreadToggle}</div>

      {days.length === 0 && !loadingMore && (
        <div className="lg:card">
          {unreadOnly ? (
            state.nextCursor ? (
              <EmptyState title="这批精选都读过了">点下方的按钮，继续找更早的未读精选。</EmptyState>
            ) : (
              <EmptyState title="没有未读的精选内容">关掉「只看未读」可以看到全部内容。</EmptyState>
            )
          ) : (
            <EmptyState title="这个筛选下还没有精选内容">换个类别看看，或者去全部动态里找找。</EmptyState>
          )}
        </div>
      )}

      {days.map(({ day, entries: cards }, dayIndex) => {
        const collapsed = state.collapsed.includes(day);
        const large = cards.length > 3;
        const hidden = large && collapsed && retainedFirst === cards[0];
        const rows = lists[dayIndex]!;
        // The server counts whole days; with the filter on, only the visible cards count.
        const count = unreadOnly ? cards.length : (state.dayCounts[day] ?? cards.length);
        return (
          <section key={day} aria-label={day} className="lg:mb-1">
            <DayHeader day={day} today={today} count={count} collapsed={collapsed} onToggle={(e) => toggleDay(day, e.currentTarget, large && !collapsed ? cards[0]! : null)} aside={dayIndex === 0 ? unreadToggle : undefined} asideOnPhone={false} />
            {(!large || !collapsed || hidden) && (
              <Collapse open={!collapsed || hidden}>
                <ol aria-hidden={hidden || undefined} className={hidden ? "timeline-folded" : "lg:pt-1"}>
                  {/* Hidden cards cannot be scroll anchors. */}
                  {hidden ? rows.map(row => cloneElement(row, { dataKey: undefined })) : rows}
                </ol>
              </Collapse>
            )}
          </section>
        );
      })}

      <div ref={sentinel} aria-hidden="true" />
      <FeedEnd loading={loadingMore} error={loadError} hasMore={!!state.nextCursor} manual={state.batches >= AUTO_BATCHES} empty={visibleCount === 0} onMore={loadMore} />
    </div>
  );
}

/** The foot of a paged list: loading, retry, "加载更多" after a few automatic pages, or the end. */
function FeedEnd({ loading, error, hasMore, manual, empty, onMore }: { loading: boolean; error: boolean; hasMore: boolean; manual: boolean; empty: boolean; onMore: () => void }) {
  return (
    <div aria-live="polite" className="flex min-h-[84px] items-center justify-center py-6">
      {loading ? (
        <span className="anim-swap-in inline-flex items-center gap-2 text-[12.5px] text-ink-4">
          <RingMark className="size-4 text-accent" spinning /> 正在加载
        </span>
      ) : error ? (
        <button type="button" onClick={onMore} className="pressable anim-swap-in h-9 rounded-full border border-hot/30 px-4 text-[13px] text-hot hover:bg-hot-soft">
          加载失败，点此重试
        </button>
      ) : hasMore ? (
        manual && (
          <button type="button" onClick={onMore} className="pressable h-9 rounded-full border border-line-strong bg-surface px-5 text-[13px] font-medium text-ink-2 transition-colors hover:border-ink-4 hover:text-ink">
            加载更多
          </button>
        )
      ) : (
        !empty && <span className="text-[12px] text-ink-4">已经到底了</span>
      )}
    </div>
  );
}
