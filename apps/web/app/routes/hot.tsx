import { watchPicks } from "../features/hot/watch";
import { rankingDescription } from "../lib/search-description";
import { useLoaderData, useSearchParams } from "react-router";
import type { Route } from "./+types/hot";
import { IntentLink } from "../components/ui/IntentLink";
import { PillTabs } from "../components/ui/Tabs";
import type { HotBoardRow, HotEntryView, HotResponse } from "@aihot/contracts/site";
import { beijingDate } from "@aihot/contracts/time";
import { shortAddresses } from "@aihot/contracts/addresses";
import { SEO_TITLES, withSubject } from "@aihot/site";
import { cachedPage, loadOr404 } from "../lib/api.server";
import { pageReuse } from "../lib/page-reuse";
import { archiveLd, pageMeta } from "../lib/seo";
import { monthDay, monthDayTime } from "../lib/format";
import { Badge } from "../components/ui/Badge";
import { EmptyState } from "../components/ui/Page";
import { IconChevronDown, IconInfo } from "../components/icons";
import { Sparkline } from "../features/hot/Sparkline";
import { Faces } from "../features/hot/Faces";
import { Delta } from "../features/hot/Delta";
import { PhoneShare, ShareActions, shareBrief } from "../features/share/ShareActions";
import { PhoneBar } from "../components/shell/PhoneBar";
import { Picture } from "../components/ui/Picture";
import { navUp } from "../components/shell/nav";
import { scrollBehavior } from "../lib/motion";
import type { Screen } from "../components/shell/screens";

export const handle: Screen = { tab: navUp("/hot").tab, name: "热点" };
export { pageHeaders as headers } from "../lib/api.server";
export const { clientLoader, shouldRevalidate } = pageReuse<typeof loader>((url) => url.pathname);

export async function loader({ request }: { request: Request }) {
  const upstream = new Headers();
  const hot = await loadOr404<HotResponse>("/api/site/hot?view=board", { responseHeaders: upstream, signal: request.signal });
  return cachedPage(60, { hot }, upstream);
}

function boardViews(hot: HotResponse, tab: string | null) {
  const all = [...hot.entries, ...(hot.more ?? [])];
  const rising = all.filter((e) => e.trend === "up" && e.trendPct !== null).sort((a, b) => b.trendPct! - a.trendPct! || a.rank - b.rank);
  // A new listing can also be an old event without comparable heat. Use the first report instead.
  const fresh = all.filter((e) => e.badges.includes("new"));
  const views = [
    { key: "all", label: "热度榜", to: "/hot", rows: all },
    ...(tab === "watch" ? [{ key: "watch", label: "看点", to: "/hot?tab=watch", rows: watchPicks(hot) }] : []),
    { key: "rising", label: "快速上升", to: "/hot?tab=rising", rows: rising },
    { key: "new", label: "新事件", to: "/hot?tab=new", rows: fresh },
  ];
  return { views, active: views.find((v) => v.key === tab) ?? views[0]!, total: all.length };
}

export function meta({ loaderData, location }: Route.MetaArgs) {
  const hot = loaderData?.hot;
  const active = hot && boardViews(hot, new URLSearchParams(location.search).get("tab")).active;
  const entries = active?.rows ?? [];
  const path = active?.to ?? "/hot";
  const title = active && active.key !== "all" ? SEO_TITLES.hot + " · " + active.label : SEO_TITLES.hot;
  return pageMeta({
    title,
    description: rankingDescription(active?.key ?? "all", hot?.computedAt ? monthDay(beijingDate(hot.computedAt)) : "",
      hot?.windowHours ?? 24, entries.map(e => e.story.title)),
    path,
    markdown: active?.key === "watch" ? undefined : "/md/hot",
    noindex: !!active && active.key !== "all" && !entries.length,
    image: "/og/pages/hot.png",
    jsonLd: entries.length ? archiveLd(path, title, entries.map((e) => ({ path: `/story/${e.story.publicId}`, name: e.story.title }))) : undefined,
  });
}

const BADGES: Record<HotEntryView["badges"][number], { label: string; tone: "hot" | "accent" | "amber"; hint: string }> = {
  surge: { label: "爆", tone: "hot", hint: "讨论快速增加" },
  new: { label: "新", tone: "accent", hint: "首报 6 小时内" },
  rising: { label: "发酵中", tone: "amber", hint: "讨论仍在增加" },
};

const RANK_COLOR = ["text-rank-1", "text-rank-2", "text-rank-3"];
const rankColor = (rank: number) => RANK_COLOR[rank - 1] ?? "text-rank-rest";
const pad = (rank: number) => String(rank).padStart(2, "0");

/** "某媒体、某账号 等 4 个来源 · 7 位参与者". */
function Voices({ e }: { e: HotEntryView }) {
  const names = e.sourceNames.slice(0, 2);
  return (
    <span className="min-w-0 text-[12.5px] leading-snug text-ink-4">
      <span className="break-words">
        {names.length > 0 && <span className="text-ink-3">{names.join("、")}</span>}
        {e.sourceCount > names.length ? ` 等 ${e.sourceCount} 个来源` : names.length ? " 报道" : `${e.sourceCount} 个来源`}
      </span>
      <span className="mx-1.5 text-line-strong">·</span>
      <span className="whitespace-nowrap">
        <span className="num">{e.participantCount}</span> 位参与者
      </span>
    </span>
  );
}

function Badges({ e }: { e: HotBoardRow }) {
  return e.badges.map((b) => (
    <Badge key={b} tone={BADGES[b].tone} title={BADGES[b].hint}>
      {BADGES[b].label}
    </Badge>
  ));
}

/** The whole card opens the event; the title carries the link and stretches over the card. */
function StoryLink({ e, className }: { e: HotBoardRow; className: string }) {
  return (
    <IntentLink viewTransition to={`/story/${e.story.publicId}`} className={`break-words transition-colors after:absolute after:inset-0 after:content-[''] ${className}`}>
      {e.story.title}
    </IntentLink>
  );
}

/**
 * The lead card's picture slot when the story has no picture of its own: its day of heat, drawn large
 * on a faint wash, with where it peaked. Without enough comparable hours the text takes the width.
 */
function HeatPanel({ e }: { e: HotEntryView }) {
  const seen = e.spark.filter((v): v is number => v !== null);
  const peak = Math.max(...seen);
  const peakAt = e.spark.findIndex((v) => v === peak);
  return (
    <div className="order-first flex aspect-[2/1] flex-col rounded-panel bg-accent-softer p-4 ring-1 ring-inset ring-line-soft xl:order-none xl:aspect-[16/10] dark:bg-accent-soft">
      <div className="flex items-baseline justify-between text-[11.5px] text-ink-4">
        <span className="font-semibold text-ink-3">24 小时热度</span>
        <span>
          峰值 <span className="mono text-ink-2">{Math.round(peak)}</span>
          {peakAt >= 0 && <span> · {peakAt === e.spark.length - 1 ? "当前" : `${e.spark.length - 1 - peakAt} 小时前`}</span>}
        </span>
      </div>
      <Sparkline values={e.spark} className="mt-3 min-h-0 w-full flex-1" />
      <div className="mt-2 flex justify-between text-[11px] text-ink-4">
        <span>24 小时前</span>
        <span>现在</span>
      </div>
    </div>
  );
}

/** No. 1: the event people are talking about most, with its picture, digest, latest turn and day of heat. */
function Lead({ e }: { e: HotEntryView }) {
  const panel = !e.cover && e.spark.filter((v) => v !== null).length >= 3;
  return (
    <article className="card card-hover group relative flex flex-col overflow-hidden p-5 sm:p-6">
      <div className="flex items-center gap-2.5">
        <span className={`mono text-[12px] font-bold tracking-[0.16em] ${rankColor(e.rank)}`}>NO.{pad(e.rank)}</span>
        <Badges e={e} />
        <Delta trend={e.trend} pct={e.trendPct} className="ml-auto" />
      </div>
      <div className={`mt-4 grid gap-5 ${e.cover || panel ? "xl:grid-cols-[minmax(0,1fr)_minmax(0,0.72fr)] xl:gap-7" : ""}`}>
        <div className="min-w-0">
          <h2 className="text-[21px] font-bold leading-[1.4] tracking-[-0.01em] text-ink sm:text-[23px] lg:text-[25px] lg:leading-[1.38]">
            <StoryLink e={e} className="group-hover:text-accent" />
          </h2>
          {e.summary && <p className="mt-3 line-clamp-3 text-[14px] leading-[1.75] text-ink-3">{shortAddresses(e.summary)}</p>}
        </div>
        {e.cover ? (
          <div className="order-first overflow-hidden well rounded-panel xl:order-none">
            <Picture src={e.cover.url} srcSet={e.cover.srcSet} sizes="(min-width: 1280px) calc(28vw - 96px), (min-width: 1024px) calc(58vw - 180px), (min-width: 640px) 568px, calc(100vw - 74px)" width={e.cover.width ?? undefined} height={e.cover.height ?? undefined} alt={`热点配图｜${e.story.title}`} loading="eager" fetchPriority="high" decoding="async" className="aspect-[16/9] size-full object-cover transition-transform duration-(--motion-change) motion-safe:group-hover:scale-[1.02] xl:aspect-[16/10]" />
          </div>
        ) : (
          panel && <HeatPanel e={e} />
        )}
      </div>
      {/* Side by side while the card is wide enough; on a narrow card the day of heat and the index
          move under the voices, to the right, instead of squeezing them into a column. */}
      <div className="mt-auto flex flex-wrap items-end gap-x-6 gap-y-4 pt-5">
        <div className="min-w-0 flex-[1_1_18rem] space-y-2.5">
          {e.latest && (
            <p className="line-clamp-2 text-[13px] leading-[1.7] text-ink-2">
              <span className="mr-2 text-[12px] font-semibold text-accent">最新进展</span>
              {e.latest}
            </p>
          )}
          {/* The voices drop under the faces when the card is too narrow for both (small phones). */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <Faces participants={e.participants} total={e.participantCount} size={24} />
            <Voices e={e} />
          </div>
        </div>
        <div className="flex w-full shrink-0 items-end justify-between gap-5 sm:ml-auto sm:w-auto sm:justify-end">
          {!panel && <Sparkline values={e.spark} className="h-10 w-[140px]" />}
          <div className="text-right">
            <div className="mono text-[34px] font-semibold leading-none tracking-[-0.03em] text-ink">{Math.round(e.heat)}</div>
            <div className="mt-1 text-[11.5px] text-ink-4">热度指数</div>
          </div>
        </div>
      </div>
    </article>
  );
}

/** No. 2 and 3: the same card, smaller, without the picture. */
function Runner({ e }: { e: HotEntryView }) {
  return (
    <article className="card card-hover group relative flex flex-col px-5 py-4">
      <div className="flex items-center gap-2.5">
        <span className={`mono text-[12px] font-bold tracking-[0.16em] ${rankColor(e.rank)}`}>NO.{pad(e.rank)}</span>
        <Badges e={e} />
        <Delta trend={e.trend} pct={e.trendPct} className="ml-auto" />
      </div>
      <h2 className="mt-2.5 line-clamp-2 text-[16px] font-[650] leading-[1.5] text-ink">
        <StoryLink e={e} className="group-hover:text-accent" />
      </h2>
      {e.summary && <p className="mt-1.5 line-clamp-2 text-[13px] leading-[1.7] text-ink-3 lg:line-clamp-1">{shortAddresses(e.summary)}</p>}
      <div className="mt-auto flex flex-wrap items-end justify-between gap-x-4 gap-y-2 pt-3">
        <div className="flex min-w-0 flex-col gap-1.5">
          <Faces participants={e.participants} total={e.participantCount} size={20} />
          <span className="text-[12px] text-ink-4">
            <span className="whitespace-nowrap"><span className="num">{e.sourceCount}</span> 个来源</span> ·{" "}
            <span className="whitespace-nowrap"><span className="num">{e.participantCount}</span> 位参与者</span>
          </span>
        </div>
        <div className="ml-auto flex items-end gap-3">
          <Sparkline values={e.spark} className="h-7 w-[92px]" />
          <span className="mono text-[24px] font-semibold leading-none tracking-[-0.02em] text-ink">{Math.round(e.heat)}</span>
        </div>
      </div>
    </article>
  );
}

/** No. 4–10: a row each, with a line of the digest, faces, the day of heat and the index. */
function Row({ e }: { e: HotEntryView }) {
  return (
    <li className="group relative grid grid-cols-[30px_minmax(0,1fr)] items-start gap-x-3 px-4 py-3 transition-colors hover:bg-bg-sunk/70 sm:px-5 wide:grid-cols-[44px_minmax(0,1fr)_auto_104px_76px] wide:items-center wide:gap-x-6 wide:px-6 wide:py-3.5 dark:hover:bg-bg-muted/40">
      <span className={`mono text-[16px] font-semibold leading-[24px] wide:text-[17px] ${rankColor(e.rank)}`} aria-label={`热度排名第 ${e.rank} 位`}>
        {pad(e.rank)}
      </span>
      <div className="min-w-0">
        <h3 className="text-[15px] font-[650] leading-[1.55] text-ink">
          <StoryLink e={e} className="group-hover:text-accent" />
          {e.badges.length > 0 && (
            <span className="ml-2 inline-flex translate-y-[-2px] gap-1 align-middle">
              <Badges e={e} />
            </span>
          )}
        </h3>
        {e.summary && <p className="mt-0.5 line-clamp-2 text-[13px] leading-[1.65] text-ink-4 wide:line-clamp-1">{shortAddresses(e.summary)}</p>}
      </div>
      <div className="col-start-2 mt-2 flex flex-wrap items-center gap-2.5 wide:contents">
        <Faces participants={e.participants} total={e.participantCount} size={20} />
        <span className="text-[12px] text-ink-4 wide:hidden">
          <span className="num">{e.sourceCount}</span> 个来源
        </span>
        <Sparkline values={e.spark} className="hidden h-7 w-[104px] wide:block" />
        <div className="ml-auto flex items-center gap-2 wide:ml-0 wide:flex-col wide:items-end wide:gap-1">
          <span className="mono text-[17px] font-semibold leading-none text-ink wide:text-[20px] wide:tracking-[-0.02em]">{Math.round(e.heat)}</span>
          <Delta trend={e.trend} pct={e.trendPct} />
        </div>
      </div>
    </li>
  );
}

function CompactList({ rows }: { rows: HotBoardRow[] }) {
  return (
    <ol className="card divide-y divide-line-soft overflow-hidden">
      {rows.map((e) => (
        <li key={e.story.publicId} className="group relative grid grid-cols-[24px_minmax(0,1fr)_auto] items-start gap-x-2 px-3 py-3 transition-colors hover:bg-bg-sunk/70 sm:gap-x-4 sm:px-5 wide:grid-cols-[44px_minmax(0,1fr)_76px] wide:gap-x-6 wide:px-6 dark:hover:bg-bg-muted/40">
          <span className={`mono text-[16px] font-semibold ${rankColor(e.rank)}`} aria-label={`热度排名第 ${e.rank} 位`}>{pad(e.rank)}</span>
          <div className="min-w-0">
            <h3 className="text-[15px] font-[650] leading-[1.55] text-ink">
              <StoryLink e={e} className="group-hover:text-accent" />
            </h3>
            <div className="mt-1 flex flex-wrap items-center gap-1 text-[12px] text-ink-4">
              <span>{e.sourceCount} 个来源 · {e.participantCount} 位参与者</span>
              <Badges e={e} />
            </div>
          </div>
          <div className="flex flex-col items-end gap-1">
            <span className="mono text-[17px] font-semibold leading-none text-ink" aria-label={`热度指数 ${Math.round(e.heat)}`}>{Math.round(e.heat)}</span>
            <Delta trend={e.trend} pct={e.trendPct} />
          </div>
        </li>
      ))}
    </ol>
  );
}

/** Opens "热度是怎么算的" at the foot of the page and brings it into view. */
function showMethod() {
  const method = document.getElementById("hot-method") as HTMLDetailsElement | null;
  if (!method) return;
  method.open = true;
  method.scrollIntoView({ behavior: scrollBehavior(), block: "center" });
}

export default function HotPage() {
  const { hot } = useLoaderData<typeof loader>();
  const [params] = useSearchParams();
  const { views, active, total } = boardViews(hot, params.get("tab"));
  const [lead, ...rest] = hot.entries;
  const runners = rest.slice(0, 2);
  const others = rest.slice(2);
  const board = active.key === "all" ? "" : ` · ${active.label}`;
  const brief = hot.computedAt
    ? shareBrief(`${withSubject("热点榜")}${board}｜${monthDayTime(hot.computedAt)} 更新`, active.rows.map((e) => e.story.title))
    : undefined;
  const target = { kind: "hot", path: active.to, title: SEO_TITLES.hot + board, brief } as const;
  return (
    <div className="pb-10">
      <PhoneBar
        title="热点"
        heading={withSubject("热点榜") + board}
        large
        sub={
          <>
            过去 {hot.windowHours} 小时 · {total} 件热点
            {hot.computedAt && (
              <>
                {" · "}
                <time dateTime={hot.computedAt} className="num whitespace-nowrap">{monthDayTime(hot.computedAt)} 更新</time>
              </>
            )}
          </>
        }
        leading={
          <button type="button" onClick={showMethod} className="flex h-11 shrink-0 items-center gap-1 px-2 text-[14px] text-accent active:opacity-50">
            <IconInfo size={17} /> 怎么算
          </button>
        }
        actions={lead && <PhoneShare target={target} />}
      />
      <header className="hidden flex-wrap items-end justify-between gap-x-6 gap-y-2 pb-5 pt-1 lg:flex">
        <div>
          <div className="flex items-center gap-2 text-[12px] font-semibold tracking-[0.08em] text-hot">
            <span className="relative flex size-2" aria-hidden="true">
              <span className="relative inline-flex size-2 rounded-full bg-hot" />
            </span>
            讨论热度
          </div>
          <div aria-hidden="true" className="mt-1.5 text-[24px] font-bold leading-[1.3] tracking-[-0.01em] text-ink lg:text-[26px]">{withSubject("热点榜")}</div>
          <p className="mt-1.5 text-[13.5px] text-ink-3">过去 {hot.windowHours} 小时 · 共 {total} 件热点</p>
        </div>
        <div className="flex items-center gap-4">
          {hot.computedAt && (
            <p className="text-[12px] text-ink-4">
              <time dateTime={hot.computedAt} className="num">{monthDayTime(hot.computedAt)}</time> 更新 · 北京时间
            </p>
          )}
          {lead && <ShareActions target={target} />}
        </div>
      </header>

      {total > 0 && (
        <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2">
          <PillTabs items={views.map(({ key, label, to, rows }) => ({ key, label, to, count: rows.length }))} active={active.key} label="热点筛选" layoutId="hot-views" size="xs" />
          <p className="text-[12px] leading-relaxed text-ink-3">
            {active.key === "rising" ? "按近 6 小时热度涨幅排序，序号为总榜名次。" :
             active.key === "new" ? "近 6 小时首次报道的事件，按总榜名次排列。" :
             "按讨论热度排序，最多展示 50 件。"}
          </p>
        </div>
      )}

      <div data-results="">
        {!total ? (
          <div className="card rounded-sheet">
            <EmptyState title="暂时没有热点">还没有足够多来源共同讨论的事件。</EmptyState>
          </div>
        ) : active.key !== "all" ? (
          active.rows.length ? <CompactList rows={active.rows} /> : (
            <div className="card rounded-sheet">
              <EmptyState title={`暂无${active.label}${active.key === "rising" ? "的事件" : ""}`}>
                {active.key === "rising" ? "当前没有可与 6 小时前比较、热度涨幅超过 10% 的事件。" : "本期热度榜中，没有在近 6 小时内首次报道的事件。"}
              </EmptyState>
            </div>
          )
        ) : (
          <>
            {lead && (
              <section aria-label="领先热点" className="grid grid-cols-1 gap-3 lg:grid-cols-12 lg:gap-4">
                <div className={runners.length ? "grid grid-cols-1 lg:col-span-7 lg:row-span-2 xl:col-span-8" : "lg:col-span-12"}>
                  <Lead e={lead} />
                </div>
                {runners.map((e) => (
                  <div key={e.story.publicId} className="grid grid-cols-1 lg:col-span-5 xl:col-span-4">
                    <Runner e={e} />
                  </div>
                ))}
              </section>
            )}

            {others.length > 0 && (
              <section aria-label="其余热点" className="mt-6 lg:mt-7">
                <div className="mb-3 flex items-baseline justify-between px-1">
                  <h2 className="text-[15px] font-semibold text-ink">
                    继续看 <span className="num font-normal text-ink-4">No.{pad(others[0]!.rank)}–{pad(others[others.length - 1]!.rank)}</span>
                  </h2>
                  <span className="hidden text-[12px] text-ink-4 wide:block">参与者 · 24 小时走势 · 热度指数</span>
                </div>
                <ol className="card divide-y divide-line-soft overflow-hidden">
                  {others.map((e) => (
                    <Row key={e.story.publicId} e={e} />
                  ))}
                </ol>
              </section>
            )}
            {hot.more && hot.more.length > 0 && (
              <section aria-label="更多热点" className="mt-6 lg:mt-7">
                <h2 className="mb-3 px-1 text-[15px] font-semibold text-ink">更多热点</h2>
                <CompactList rows={hot.more} />
              </section>
            )}
          </>
        )}
      </div>

      <details id="hot-method" className="disclosure group/method mt-8 scroll-mt-[calc(var(--bar-h)+16px)] text-[12px] text-ink-4">
        <summary className="flex items-center gap-1.5 py-1 transition-colors hover:text-ink-2">
          <IconInfo size={15} />
          热度是怎么算的？
          <span className="ml-auto inline-flex items-center gap-0.5">
            <span className="group-open/method:hidden">了解榜单</span>
            <span className="hidden group-open/method:inline">收起</span>
            <IconChevronDown size={13} className="transition-transform duration-(--motion-change) group-open/method:rotate-180" />
          </span>
        </summary>
        <div className="max-w-[760px] space-y-2 pb-2 pl-[21px] pt-2 leading-[1.75] text-ink-3">
          <p>榜单以标注的北京时间为准，只统计此前 {hot.windowHours} 小时内火起来的新闻在这期间的讨论；一条新闻火起来满 {hot.windowHours} 小时后，之后的复述不再计入，有新进展时重新起算。入榜事件至少有一篇精选报道，同一账号或机构重复发布只算一次，讨论的权重每过 24 小时减半。</p>
          <p>热度反映本站跟踪范围内的讨论活跃度，无法代表全网搜索量或报道质量。来源名单仅展示可公开阅读的报道，参与者还包括其他发声的账号和机构，同一机构的多个平台账号会合并计算。</p>
          <p>快速上升只收录热度较 6 小时前上涨超过 10% 的事件，按涨幅排序。对比仅使用持续跟踪的来源，缺少可比记录的事件不参与。新事件按首次报道时间筛选。</p>
          <p>总榜最多展示 50 件，撤稿等情况可能导致名次空缺。分享链接和复制要点跟随当前榜单。海报取总榜前 4 条，Markdown 导出总榜前 10 名，均以实际可见内容为准。</p>
          <dl className="flex flex-wrap gap-x-5 gap-y-1.5 pt-1">
            {Object.values(BADGES).map((b) => (
              <div key={b.label} className="flex items-center gap-1.5">
                <dt>
                  <Badge tone={b.tone}>{b.label}</Badge>
                </dt>
                <dd>{b.hint}</dd>
              </div>
            ))}
          </dl>
        </div>
      </details>
    </div>
  );
}
