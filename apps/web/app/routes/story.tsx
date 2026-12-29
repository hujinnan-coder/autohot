import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { IntentLink } from "../components/ui/IntentLink";
import { Link, useLoaderData, useLocation, useNavigate, useNavigation, useNavigationType } from "react-router";
import type { Route } from "./+types/story";
import { STORY_INDEX_MIN_REPORTS, type StoryDetail, type StoryReportView, type StoryTimelineFilter, type StoryTimelineOrder, type StoryTimelineView } from "@aihot/contracts/site";
import { PAGE_TRIAL, SHARE_TRIAL, SITE } from "@aihot/site";
import { linkMentions } from "@aihot/contracts/mentions";
import { addressRuns } from "@aihot/contracts/addresses";
import { MentionText } from "../components/ui/MentionText";
import { apiGet, cachedPage, loadOr404, withLandingSource } from "../lib/api.server";
import { loadReaderPreview } from "../lib/reader-preview.server";
import { ReaderPreview } from "../components/ReaderPreview";
import { clearStoryVisits, visitStory } from "../lib/local-state";
import { pageReuse } from "../lib/page-reuse";
import { breadcrumbLd, latestStoryReport, pageMeta, storyLd, titled } from "../lib/seo";
import { beijingDate, beijingTime } from "@aihot/contracts/time";
import { byBeijingDay, fullDateTime, monthDay, monthDayTime, relativeTime } from "../lib/format";
import { topicLabel } from "../lib/topic-label";
import { useCurrentSection, useChangedValue } from "../lib/motion";
import { HeatChart } from "../features/story/HeatChart";
import { PhoneShare, ShareActions } from "../features/share/ShareActions";
import { Badge, SelectedBadge } from "../components/ui/Badge";
import { PillTabs } from "../components/ui/Tabs";
import { Select } from "../components/ui/Controls";
import { IconArrowLeft, IconCalendar, IconChevronRight, IconClock, IconDoc, IconUsers } from "../components/icons";
import { PhoneBar } from "../components/shell/PhoneBar";
import { inNav, navUp } from "../components/shell/nav";
import type { Screen } from "../components/shell/screens";

// Stories are reached from the hot board, as long as the site shows it.
const UP = navUp("/hot");
export const handle: Screen = { home: UP.tab };
export { pageHeaders as headers } from "../lib/api.server";
export const { clientLoader, shouldRevalidate } = pageReuse<typeof loader>();

function readTimelineView(params: URLSearchParams): StoryTimelineView {
  const page = Math.trunc(Number(params.get("page")));
  return {
    order: params.get("order") === "asc" ? "asc" : "desc",
    filter: params.get("filter") === "selected" ? "selected" : "all",
    page: Number.isFinite(page) && page > 0 ? page : 1,
  };
}

function timelineSearch({ order, filter, page }: StoryTimelineView): string {
  const params = new URLSearchParams();
  if (order !== "desc") params.set("order", order);
  if (filter !== "all") params.set("filter", filter);
  if (page !== 1) params.set("page", String(page));
  return params.size ? `?${params}` : "";
}

export async function loader({ params, request, context }: Route.LoaderArgs) {
  const share = await loadReaderPreview(context, request, "story", params.publicId);
  if (share) return share;
  const upstream = new Headers();
  const search = timelineSearch(readTimelineView(new URL(request.url).searchParams));
  // An event that was merged sends the reader on with the view of the address that asked for it.
  const [story, neighbors] = await Promise.all([
    loadOr404<StoryDetail>(`/api/site/stories/${encodeURIComponent(params.publicId)}${search}`, {
      responseHeaders: upstream, signal: request.signal,
      merged: (id) => withLandingSource(`/story/${encodeURIComponent(id)}${search}`, request),
    }),
    apiGet<{ items: Array<{ publicId: string; title: string }> }>(`/api/site/story-hubs/neighbors/${encodeURIComponent(params.publicId)}`, { signal: request.signal, responseHeaders: upstream })
      .then((r) => r.items).catch(() => [] as Array<{ publicId: string; title: string }>),
  ]);
  // Fixed by canonical event, including filtered views. Keep the trial lists out of client JS.
  const trial = PAGE_TRIAL.includes(story.publicId) ? "page" : SHARE_TRIAL.includes(story.publicId) ? "share" : null;
  return cachedPage(60, { story, neighbors, trial }, upstream);
}

export function meta({ loaderData }: Route.MetaArgs) {
  if (!loaderData) return [{ title: titled("事件不存在") }, { name: "robots", content: "noindex" }];
  if ("readerPreview" in loaderData) return [{ title: titled(loaderData.readerPreview.title) }, { name: "robots", content: "noindex, nofollow" }];
  const s = loaderData.story;
  const collection = storyLd(s);
  return pageMeta({
    title: s.title,
    description: collection.description?.slice(0, 150) ?? `${s.title} · ${s.sourceCount} 个报道来源，${s.reportCount} 篇报道。`,
    path: `/story/${s.publicId}`,
    markdown: `/md/story/${s.publicId}`,
    image: `/og/stories/${s.publicId}.png`,
    type: "article",
    modifiedTime: collection.dateModified,
    // With one report the page only repeats that report's own page, which stands in search instead.
    noindex: s.reportCount < STORY_INDEX_MIN_REPORTS,
    jsonLd: [
      collection,
      breadcrumbLd([{ name: SITE.name, path: "/" }, ...UP.crumbs, { name: s.title, path: `/story/${s.publicId}` }]),
    ],
  });
}

const STATUS = {
  active: { label: "持续更新", tone: "hot" },
  watching: { label: "观察中", tone: "amber" },
  settled: { label: "历史事件", tone: "neutral" },
} as const;

// What the report a development is shown by stands for; how the news reached the reader so far.
const TRACK_LABEL = { party: "官方或当事方来源", fullest: "信源更全", authority: "权威报道", first: "最早报道", representative: "代表报道" } as const;
const TRACK_TITLE = {
  party: "官方或当事方的报道，具体表述请核对原文",
  fullest: "掌握了此前报道没有的信源",
  authority: "来自权威媒体",
  first: "已收录报道中发布时间最早",
  representative: "本进展当前的代表报道",
} as const;

// Section anchors keep the old page's ids so shared links still land in the right place.
const SECTIONS = { overview: "event-overview", reports: "event-reports", heat: "event-heat" } as const;

const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

/** A main-column card: 17px title, 24px padding. */
function Panel({ id, title, sub, right, children, className = "" }: { id?: string; title: ReactNode; sub?: ReactNode; right?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section id={id} className={`card scroll-mt-[calc(var(--bar-h)+64px)] p-5 lg:p-6 ${className}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 tabIndex={id === SECTIONS.reports ? -1 : undefined} className="text-[17px] font-[650] leading-[1.5] text-ink">{title}</h2>
          {sub && <p className="mt-0.5 text-[12.5px] text-ink-4">{sub}</p>}
        </div>
        {right && <div className="shrink-0 text-[11.5px] text-ink-4">{right}</div>}
      </div>
      <div className="mt-3.5">{children}</div>
    </section>
  );
}

/** A rail card: 14px title, 22px padding. */
function RailCard({ title, right, children, className = "" }: { title: ReactNode; right?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`card p-5 lg:p-[22px] ${className}`}>
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-[14px] font-[650] text-ink">{title}</h2>
        {right && <span className="num text-[11.5px] text-ink-4">{right}</span>}
      </div>
      <div className="mt-2">{children}</div>
    </section>
  );
}

/** One report on the story timeline: time, source and marks, title, a summary that opens on demand. */
function TimelineRow({ r }: { r: StoryReportView }) {
  const [open, setOpen] = useState(false);
  const [clamped, setClamped] = useState(false);
  const ref = useRef<HTMLParagraphElement>(null);
  useIsoLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setClamped(el.scrollHeight > parseFloat(getComputedStyle(el).lineHeight) * 2 + 1);
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    measure();
    return () => observer.disconnect();
  }, [r.summary]);
  return (
    <li className="grid gap-x-3 border-b border-line-soft py-4 last:border-b-0 lg:grid-cols-[48px_minmax(0,1fr)]">
      <time dateTime={r.publishedAt} className="mono text-[12px] leading-[20px] text-ink-4">
        {r.undated ? "收录 " : ""}{beijingTime(r.publishedAt)}
      </time>
      <div className="min-w-0">
        <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1.5 text-[12px] leading-[20px] text-ink-4 lg:mt-0">
          <span className="min-w-0 truncate">{r.source.name}</span>
          {r.selected && <SelectedBadge />}
          {r.source.firstParty && <Badge tone="selected">官方来源</Badge>}
          {r.evidence && <Badge tone="neutral">{r.evidence === "restatement" ? "转述" : "补充信源"}</Badge>}
        </div>
        <IntentLink viewTransition to={`/items/${r.id}`} className="mt-1 block text-[16px] font-[650] leading-[1.6] text-ink transition-colors hover:text-accent lg:text-[15.5px]">
          {r.title}
        </IntentLink>
        {r.corrections?.map(c => <p key={c.at} className="mt-1 text-[13px] text-ink-2"><strong>事实更正</strong> · <time dateTime={c.at}>{monthDayTime(c.at)}</time> · {c.note}</p>)}
        {r.summary && (
          <>
            <div data-expanded={clamped ? open : undefined} className="report-summary mt-1 text-[14px] leading-[1.75] text-ink-3">
              <p ref={ref}><MentionText runs={addressRuns(r.summary)} /></p>
            </div>
            {(clamped || open) && (
              <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="relative mt-1 text-[12.5px] text-note transition-colors after:absolute after:inset-x-0 after:-top-1 after:h-11 hover:text-accent">
                {open ? "收起摘要" : "展开摘要"}
              </button>
            )}
          </>
        )}
      </div>
    </li>
  );
}

export default function StoryPage() {
  const loaded = useLoaderData<typeof loader>();
  if ("readerPreview" in loaded) return <ReaderPreview preview={loaded.readerPreview} returnTo={loaded.returnTo} />;
  return <StoryView key={loaded.story.publicId} story={loaded.story} neighbors={loaded.neighbors} trial={loaded.trial} />;
}

function StoryView({ story, neighbors = [], trial }: { story: StoryDetail; trial: string | null; neighbors?: Array<{ publicId: string; title: string }> }) {
  const location = useLocation();
  const pending = useNavigation().location;
  const view = readTimelineView(new URLSearchParams(pending?.pathname === location.pathname ? pending.search : location.search));
  const { order, filter } = view;
  const navigate = useNavigate();
  const changeView = (next: StoryTimelineView) => navigate({ search: timelineSearch({ ...next, page: 1 }) }, { preventScrollReset: true });
  const { timelinePage } = story;
  const { page, pageCount, total } = timelinePage;
  const action = useNavigationType();
  useIsoLayoutEffect(() => {
    // POP keeps the browser's saved position. Only an explicit page change moves the reader.
    if (action !== "PUSH" || !location.state?.focusTimeline) return;
    const frame = requestAnimationFrame(() => {
      const section = document.getElementById(SECTIONS.reports);
      section?.querySelector("h2")?.focus({ preventScroll: true });
      section?.scrollIntoView({ block: "start" });
    });
    return () => cancelAnimationFrame(frame);
  }, [action, location.key, location.state]);
  const visited = useRef(false);
  const [visit, setVisit] = useState<ReturnType<typeof visitStory> | null>(null);
  const [clearStatus, setClearStatus] = useState("");
  useEffect(() => {
    if (visited.current) return;
    visited.current = true;
    const newest = story.developments.reduce((at, d) => Math.max(at, Date.parse(d.firstSeenAt) || 0, Date.parse(d.latestSeenAt) || 0), 0);
    const now = Date.now();
    setVisit(visitStory(story.publicId, now, newest || now));
  }, [story.publicId, story.developments]);
  const previous = visit?.previous;
  const changed = (d: StoryDetail["developments"][number]) => !previous ? null
    : Date.parse(d.firstSeenAt) > previous ? "新增事实" : Date.parse(d.latestSeenAt) > previous ? "新增进展" : null;
  const updates = story.developments.filter(changed).length;
  const status = STATUS[story.status];
  // A settled story nobody watched (history pages) has no heat to explain or chart.
  const observed = story.status !== "settled" || story.heat.length > 0 || story.whyHot.participants24h > 0 || story.whyHot.rank !== null;
  const sections = observed ? [SECTIONS.overview, SECTIONS.reports, SECTIONS.heat] : [SECTIONS.overview, SECTIONS.reports];
  const [reading, goSection] = useCurrentSection(sections);
  const days = useMemo(() => byBeijingDay(story.timeline, (r) => r.publishedAt), [story.timeline]);
  const developmentList = useChangedValue<HTMLOListElement>(timelinePage.order, "results");
  const developments = useMemo(() => [...story.developments].sort((a, b) =>
    timelinePage.order === "desc" ? Date.parse(b.firstReportAt) - Date.parse(a.firstReportAt) : Date.parse(a.firstReportAt) - Date.parse(b.firstReportAt)
  ), [story.developments, timelinePage.order]);
  const opening = story.developments.at(-1);
  const openingReport = opening?.representative.id === opening?.firstReportId
    ? opening?.representative : opening?.chain.find(r => r.id === opening.firstReportId);
  const newest = story.latestReport;
  const latest = latestStoryReport(story);
  // The first and last developments keep the same order on every page of the timeline.
  const recent = story.developments[0]?.representative;
  const compare = trial && story.sourceCount > 1 && story.developments.length > 1 && openingReport && recent
    && recent.id !== openingReport.id && recent.title !== openingReport.title
    && Date.parse(openingReport.publishedAt) < Date.parse(recent.publishedAt)
    ? [openingReport, recent] : null;
  const showSources = trial === "page" && compare;
  const progress = trial === "share" && compare
    ? [story.title, ...compare.map((r, i) => `${i ? "后续" : "最早"} · ${fullDateTime(r.publishedAt)}${r.undated ? " 收录" : ""} · ${r.source.name}\n${r.title}`),
      `${SITE.name} · AI 整理 · 北京时间 · 查看报道和原文出处`].join("\n")
    : undefined;
  const overview = story.digest
    ? { label: "AI 综述", text: story.digest, note: "AI 根据报道生成" }
    : story.summary
      ? { label: "事实说明", text: story.summary, note: null }
      : story.excerpt
        ? { label: "报道摘要", text: story.excerpt.text, note: `摘自 ${story.excerpt.sourceName}` }
        : null;
  const [overviewRuns] = useMemo(() => linkMentions([overview?.text], story.mentions), [overview?.text, story.mentions]);
  const attribution = !story.digest && !story.summary && story.excerpt ? `摘自 ${story.excerpt.sourceName} · ` : "";
  const brief = overview && overview.text !== story.title
    ? `${story.title}\n${overview.label}：${overview.text}\n${attribution}${SITE.name} · ${story.sourceCount} 个报道来源`
    : undefined;
  const target = { kind: "story", id: story.publicId, title: story.title, brief, progress } as const;
  return (
    <div className="mx-auto max-w-[var(--page-max-reading)] pb-10">
      <PhoneBar back={{ to: UP.to, label: UP.back }} title={story.title} actions={<PhoneShare target={target} />} />
      <nav aria-label="位置" className="hidden items-center gap-2.5 pb-3 pt-2 text-[12px] text-ink-4 lg:flex">
        <Link to={UP.to} className="inline-flex items-center gap-1.5 transition-colors hover:text-ink">
          <IconArrowLeft size={15} /> {UP.name}
        </Link>
        <span className="h-3 w-px bg-line-strong" aria-hidden="true" />
        <span className="mr-auto">事件详情</span>
        <ShareActions target={target} />
      </nav>

      <header className="max-w-[960px] pt-3 lg:pt-0">
        <div className="flex items-center gap-2 text-[12px] text-ink-4">
          热点事件
          <Badge tone={status.tone}>{status.label}</Badge>
        </div>
        <h1 data-page-title="" className="mt-2.5 text-[27px] font-bold leading-[1.5] tracking-[-0.01em] text-ink lg:mt-3 lg:text-[36px] lg:font-[730]">{story.title}</h1>
        <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1 text-[12.5px] text-ink-3">
          <span className="inline-flex items-center gap-1.5">
            <IconDoc size={15} className="text-ink-4" />
            <b className="num font-semibold text-ink">{story.reportCount}</b> 篇报道
          </span>
          <span className="inline-flex items-center gap-1.5">
            <IconUsers size={15} className="text-ink-4" />
            <b className="num font-semibold text-ink">{story.sourceCount}</b> 个报道来源
          </span>
          {story.firstReportAt && (
            <span className="inline-flex items-center gap-1.5">
              <IconCalendar size={15} className="text-ink-4" />
              <b className="num font-semibold text-ink">
                <time dateTime={story.firstReportAt}>{monthDay(beijingDate(story.firstReportAt))}</time>
              </b>
              {openingReport?.undated ? "最早收录" : "首报"}
            </span>
          )}
          {story.latestAt && (
            <span className="inline-flex items-center gap-1.5">
              <IconClock size={15} className="text-ink-4" />
              <time dateTime={story.latestAt} suppressHydrationWarning>{relativeTime(story.latestAt)}更新</time>
            </span>
          )}
        </div>
        {inNav("/daily") && (
          <div className="mt-3 flex flex-wrap gap-x-4 gap-y-2 text-[13px] font-medium text-accent">
            {inNav("/topics") && story.topics?.slice(0, 2).map(t => (
              <Link key={t.slug} to={`/topics/${t.slug}`} className="hover:underline">追踪{t.name}动态</Link>
            ))}
            <Link to="/daily" className="hover:underline">读最新汽车日报 →</Link>
          </div>
        )}
      </header>

      <div className="bleed sticky top-[var(--bar-h)] z-20 mt-5 bg-bg/90 py-2 backdrop-blur-md lg:mx-0 lg:px-0">
        <PillTabs
          size="sm"
          layoutId="story-sections"
          label="事件内容导航"
          active={reading ?? SECTIONS.overview}
          onSelect={goSection}
          items={[
            { key: SECTIONS.overview, label: "事件概览" },
            { key: SECTIONS.reports, label: "报道时间线", count: story.reportCount },
            ...(observed ? [{ key: SECTIONS.heat, label: "热度走势" }] : []),
          ]}
        />
      </div>

      <div className="mt-5 grid grid-cols-[minmax(0,1fr)] items-start gap-4 lg:mt-6 lg:gap-6 side:grid-cols-[minmax(0,1fr)_300px] 2xl:grid-cols-[minmax(0,1fr)_340px]">
        {/* Below side (phones and narrow desktops) the main column dissolves so the rail's cards can sit between its sections. */}
        <div className="contents side:flex side:min-w-0 side:flex-col side:gap-6">
          <Panel id={SECTIONS.overview} title="先了解这件事" right={overview?.label} className="order-1">
            {updates > 0 && <p role="status" className="mb-3 text-[14px] font-medium text-accent">上次阅读后，有 {updates} 项事实或进展更新。</p>}
            {overview ? (
              <>
                <p className="max-w-[660px] whitespace-pre-line text-[15px] leading-[1.85] text-ink-2"><MentionText runs={overviewRuns} /></p>
                {overview.note && (
                  <p className="mt-2 text-[12px] text-ink-4">
                    {overview.note}
                    {story.digest && story.digestUpdatedAt && (
                      <> · 综述更新于 <time dateTime={story.digestUpdatedAt}>{fullDateTime(story.digestUpdatedAt)}</time>（北京时间）</>
                    )}
                  </p>
                )}
              </>
            ) : (
              <p className="text-[13.5px] text-ink-4">还没有综述，先看下面的报道时间线。</p>
            )}
            {showSources && (
              <section aria-label="进展与出处" className="mt-4 space-y-3 border-t border-line-soft pt-4">
                {showSources.map((r, i) => (
                  <div key={r.id}>
                    <p className="mb-1 text-[12px] text-ink-3">
                      <strong className="text-ink">{i ? "后续进展" : r.undated ? "最早收录" : "最早报道"}</strong>
                      {" · "}<time dateTime={r.publishedAt}>{fullDateTime(r.publishedAt)}</time>{r.undated ? " 收录" : ""} · {r.source.name}
                    </p>
                    <Link viewTransition to={`/items/${r.id}`} className="text-[14px] leading-relaxed text-ink-2 hover:text-accent">
                      {r.title} <span className="text-[12px] text-accent">查看出处 ›</span>
                    </Link>
                  </div>
                ))}
                <p className="text-[12px] text-ink-4">按已收录报道整理，时间均为北京时间。请以链接中的原文和更正为准。</p>
              </section>
            )}
            {story.latest && !(showSources && recent?.id === newest?.id) && (
              <div className="-mx-5 mt-5 border-t border-line-soft px-5 pt-4 lg:-mx-6 lg:px-6">
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[12px]">
                  <span className="font-semibold text-ink">最新进展</span>
                  {story.latestAt && <time dateTime={story.latestAt} className="num text-ink-4">{latest?.undated ? "收录于 " : ""}{monthDayTime(story.latestAt)}</time>}
                  {latest && <span className="text-ink-3">{latest.source.name}</span>}
                </div>
                {newest ? (
                  <Link viewTransition to={`/items/${newest.id}`} className="group mt-1.5 inline text-[14px] leading-[1.7] text-ink-2 transition-colors hover:text-accent">
                    {story.latest}
                    <IconChevronRight size={14} className="ml-0.5 inline -translate-y-px text-ink-4 transition-transform motion-safe:group-hover:translate-x-0.5" />
                  </Link>
                ) : (
                  <p className="mt-1.5 text-[14px] leading-[1.7] text-ink-2">{story.latest}</p>
                )}
              </div>
            )}
            <details className="mt-3 text-[12px] text-ink-3">
              <summary className="cursor-pointer">关于上次阅读提示</summary>
              <p className="mt-1">仅在此浏览器保存最近 100 个事件的编号、阅读时间和已显示的进展时间。清除后，再次访问会重新记录。</p>
              {visit && !visit.saved && <p>未能保存本次阅读时间。</p>}
              <button type="button" className="mt-1 min-h-9 text-accent" onClick={() => {
                if (clearStoryVisits()) {
                  setVisit(null);
                  setClearStatus("已清除本浏览器的事件阅读记录");
                } else setClearStatus("清除失败，请检查浏览器的存储权限");
              }}>清除事件阅读记录</button>
              <span role="status">{clearStatus}</span>
            </details>
          </Panel>

          {(story.developments.length > 1 || story.reportCount > 1 || updates > 0) && (
            <Panel title="事件进展" sub={`${story.developments.length} 个进展`} className="order-3" right={
              <Select value={order} onChange={(e) => changeView({ ...view, order: e.target.value as StoryTimelineOrder })} aria-label="事件进展排序">
                <option value="desc">最新在前</option>
                <option value="asc">最早在前</option>
              </Select>
            }>
              <p className="mb-3 text-[12px] leading-relaxed text-ink-3">来源对照按已收录的报道整理。仅在有依据时标注补充信源或转述，其余来源见时间线。</p>
              <ol ref={developmentList} className="relative space-y-4 pl-5 before:absolute before:bottom-2 before:left-[3px] before:top-2 before:w-px before:bg-line">
                {developments.map((d) => (
                  <li key={d.factId} className="relative">
                    <span className={`absolute -left-5 top-[7px] size-[7px] rounded-full ring-4 ring-surface ${d.factId === story.developments[0]?.factId ? "bg-accent" : "bg-line-strong"}`} aria-hidden="true" />
                    <div className="num flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-ink-4">
                      {changed(d) && <Badge tone="accent">{changed(d)}</Badge>}
                      <span>{d.reportCount} 篇报道</span>
                      <Badge tone={d.track === "party" ? "selected" : d.track === "fullest" ? "accent" : "neutral"} title={TRACK_TITLE[d.track]}>{TRACK_LABEL[d.track]}</Badge>
                    </div>
                    <Link viewTransition to={`/items/${d.representative.id}`} className="mt-0.5 block text-[15px] font-semibold leading-snug text-ink transition-colors hover:text-accent">
                      {d.title}
                    </Link>
                    <div className="mt-0.5 truncate text-[12.5px] text-ink-4">
                      {d.representative.source.firstParty ? "官方来源 · " : ""}
                      {d.representative.id === d.firstReportId && !d.representative.undated && d.track !== "first" ? "最早报道 · " : ""}
                      {d.representative.undated ? "收录于 " : ""}<time dateTime={d.representative.publishedAt}>{monthDayTime(d.representative.publishedAt)}</time> · {d.representative.source.name} · {d.representative.title}
                    </div>
                    {d.chain.length > 0 && (
                      <ol className="mt-1.5 space-y-1 border-l border-line-soft pl-2.5" aria-label="来源对照">
                        {d.chain.map((earlier) => (
                          <li key={earlier.id} className="flex items-baseline gap-1.5 text-[12px] text-ink-4">
                            <span className="shrink-0">
                              {earlier.id === d.firstReportId ? earlier.undated ? "最早收录" : "最早报道" : earlier.source.firstParty ? "官方来源" : "重要补充"}
                              {" · "}{earlier.undated && earlier.id !== d.firstReportId ? "收录于 " : ""}<time dateTime={earlier.publishedAt}>{monthDayTime(earlier.publishedAt)}</time>
                            </span>
                            <Link viewTransition to={`/items/${earlier.id}`} className="truncate transition-colors hover:text-accent">
                              {earlier.source.name}：{earlier.title}
                            </Link>
                          </li>
                        ))}
                      </ol>
                    )}
                  </li>
                ))}
              </ol>
            </Panel>
          )}

          <Panel
            id={SECTIONS.reports}
            title="报道时间线"
            sub="沿着报道，了解事件的不同侧面。"
            className="order-4"
            right={
              <Select value={order} onChange={(e) => changeView({ ...view, order: e.target.value as StoryTimelineOrder })} aria-label="报道时间线排序">
                <option value="desc">最新在前</option>
                <option value="asc">最早在前</option>
              </Select>
            }
          >
            <PillTabs
              size="xs"
              layoutId="story-report-filter"
              label="报道筛选"
              active={filter}
              onSelect={(k) => changeView({ ...view, filter: k as StoryTimelineFilter })}
              items={[
                { key: "all", label: "全部报道", count: story.reportCount },
                { key: "selected", label: "精选报道", count: story.selectedReportCount },
              ]}
            />
            <div data-results="" aria-busy={pending?.pathname === location.pathname}>
              {days.length === 0 ? (
                <p className="py-10 text-center text-[13px] text-ink-4">这个筛选下没有报道。</p>
              ) : (
                days.map(({ day, entries: rows }) => (
                  <div key={day}>
                    <div className="pb-0.5 pt-5 text-[14px] font-semibold text-ink">{monthDay(day)}</div>
                    <ol>
                      {rows.map((r) => (
                        <TimelineRow key={r.id} r={r} />
                      ))}
                    </ol>
                  </div>
                ))
              )}
            </div>
            {pageCount > 1 && (
              <nav aria-label="报道翻页" className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 pt-3 text-[12px] text-ink-4">
                {page > 1 && (
                  <Link to={{ search: timelineSearch({ ...timelinePage, page: page - 1 }) }} state={{ focusTimeline: true }} preventScrollReset className="col-start-1 row-start-1 justify-self-start hover:text-accent">
                    上一页
                  </Link>
                )}
                <span className="col-start-2 row-start-1 text-center">
                  第 {page} / {pageCount} 页 · 共 {total} 篇{timelinePage.filter === "selected" ? "精选报道" : "报道"}
                </span>
                {page < pageCount && (
                  <Link to={{ search: timelineSearch({ ...timelinePage, page: page + 1 }) }} state={{ focusTimeline: true }} preventScrollReset className="col-start-3 row-start-1 justify-self-end hover:text-accent">
                    下一页
                  </Link>
                )}
              </nav>
            )}
          </Panel>

          {observed && (
            <Panel id={SECTIONS.heat} title="本事件热度走势" className="order-5">
              <HeatChart points={story.heat} />
            </Panel>
          )}

          {(() => {
            const seen = new Set<string>();
            const combined: Array<{ publicId: string; title: string; relation?: string }> = [];
            for (const r of [...story.related, ...neighbors]) {
              if (seen.has(r.publicId) || r.publicId === story.publicId) continue;
              seen.add(r.publicId);
              combined.push(r);
              if (combined.length >= 10) break;
            }
            return combined.length > 0 ? (
              <Panel title="关联事件" className="order-6">
                <ul className="-my-1 divide-y divide-line-soft">
                  {combined.map((r) => (
                    <li key={r.publicId}>
                      <Link viewTransition to={`/story/${r.publicId}`} className="group flex items-baseline gap-3 py-3">
                        <span className="shrink-0 text-[12px] text-ink-4">{r.relation === "storyline" ? "同一故事线" : "相关事件"}</span>
                        <span className="min-w-0 flex-1 text-[14.5px] font-medium text-ink-2 transition-colors group-hover:text-accent">{r.title}</span>
                        <IconChevronRight size={14} className="shrink-0 self-center text-ink-4" />
                      </Link>
                    </li>
                  ))}
                </ul>
              </Panel>
            ) : null;
          })()}
        </div>

        <aside aria-label="事件热度" className="order-2 flex min-w-0 flex-col gap-4 lg:gap-5 side:order-none">
          {observed && (
            <RailCard title="为什么热">
              {/* The count is who the ranking counts: once the news is a day old, later reports only restate it. */}
              {story.whyHot.participants24h > 0 ? (
                <p className="text-[12.5px] leading-[1.75] text-ink-3">
                  过去 24 小时，有 <b className="num font-semibold text-ink">{story.whyHot.participants24h}</b> 个账号或机构报道、讨论了这件事，最近 6 小时新增{" "}
                  <b className="num font-semibold text-ink">{story.whyHot.newParticipants6h}</b> 个。
                </p>
              ) : (
                <p className="text-[12.5px] leading-[1.75] text-ink-3">
                  {story.whyHot.recentReports24h > 0 ? "过去 24 小时的报道多是对此前消息的转述，暂无多家关注的新进展。" : "过去 24 小时没有新的报道。"}
                </p>
              )}
              {!story.whyHot.observationComplete && <p className="mt-2 text-[12px] leading-relaxed text-ink-4">这段时间有些来源没能完整读到，实际参与的可能更多。</p>}
              <p className="mt-2 text-[12px] text-ink-4">
                <span className="num">{story.whyHot.recentReports24h}</span> 篇近期报道
                {story.whyHot.rank && inNav("/hot") && (
                  <>
                    <span className="mx-1">·</span>
                    <Link to="/hot" className="text-accent underline decoration-accent/35 underline-offset-2 hover:decoration-accent">
                      热点榜第 {story.whyHot.rank} 名
                    </Link>
                  </>
                )}
              </p>
            </RailCard>
          )}
          {story.topics.length > 0 && (
            <RailCard title={showSources ? "跟进相关主题" : "相关主题"}>
              {showSources && <p className="mb-2 text-[12px] leading-relaxed text-ink-3">打开主题页可查看后续精选，或通过 RSS 订阅。</p>}
              <div className="flex flex-wrap gap-1.5">
                {story.topics.map((t) => (
                  <Link viewTransition key={t.slug} to={`/topics/${t.slug}`} {...topicLabel(t)} className="chip">
                    {t.name}
                  </Link>
                ))}
              </div>
            </RailCard>
          )}
          <RailCard title="事件记录" className="hidden side:block">
            <dl className="space-y-2 text-[12.5px]">
              {story.firstReportAt && (
                <div className="flex justify-between gap-3">
                  <dt className="text-ink-4">{openingReport?.undated ? "最早收录" : "最早报道"}</dt>
                  <dd className="num text-ink-2">
                    <time dateTime={story.firstReportAt}>{monthDayTime(story.firstReportAt)}</time>
                  </dd>
                </div>
              )}
              {story.latestAt && (
                <div className="flex justify-between gap-3">
                  <dt className="text-ink-4">最近更新</dt>
                  <dd className="num text-ink-2">
                    <time dateTime={story.latestAt}>{monthDayTime(story.latestAt)}</time>
                  </dd>
                </div>
              )}
            </dl>
            <p className="mt-3 border-t border-line-soft pt-3 text-[12px] leading-relaxed text-ink-4">同一事件的报道集中在这里，新的进展会继续补充。</p>
          </RailCard>
        </aside>
      </div>
    </div>
  );
}
