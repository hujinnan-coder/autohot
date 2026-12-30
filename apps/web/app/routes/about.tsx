import { Fragment, useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { IntentLink } from "../components/ui/IntentLink";
import { Link, useLoaderData } from "react-router";
import type { SiteContact, SiteStats } from "@aihot/contracts/site";
import { SEARCH_DESCRIPTIONS, ABOUT, AGENT, POLICY, REPORTS, SEO_TITLES, SITE } from "@aihot/site";
import { apiGet, cachedPage, READER_WALL_ENABLED } from "../lib/api.server";
import { pageReuse } from "../lib/page-reuse";
import { MCP_TOOL_NAMES } from "@aihot/contracts/mcp";
import { organizationLd, pageMeta, siteUrl } from "../lib/seo";
import { Kicker } from "../components/ui/Kicker";
import { buttonClass } from "../components/ui/Controls";
import { IconArrowRight } from "../components/icons";
import { SignalRiver, type RiverSource } from "../features/about/SignalRiver";
import { PhoneBar } from "../components/shell/PhoneBar";
import type { Screen } from "../components/shell/screens";

export const handle: Screen = { tab: "me", name: "关于" };
export { pageHeaders as headers } from "../lib/api.server";
export const { clientLoader, shouldRevalidate } = pageReuse<typeof loader>();

export async function loader({ request }: { request: Request }) {
  const upstream = new Headers();
  const [contact, stats] = await Promise.all([
    apiGet<SiteContact>("/api/site/contact", { responseHeaders: upstream, signal: request.signal }).catch(() => null),
    apiGet<SiteStats>("/api/site/stats", { responseHeaders: upstream, signal: request.signal }).catch(() => null),
  ]);
  return cachedPage(300, { contact, stats, wall: READER_WALL_ENABLED }, upstream);
}

export function meta() {
  return pageMeta({ title: SEO_TITLES.about, rawTitle: true, description: SEARCH_DESCRIPTIONS.about, path: "/about", image: "/og/pages/about.png", jsonLd: organizationLd() });
}

const NO_SOURCES: RiverSource[] = [];

const PARTNER_LINKS = [
  ["汽车之家", "https://www.autohome.com.cn/"],
  ["第一电动", "https://www.d1ev.com/"],
  ["盖世汽车", "https://auto.gasgoo.com/"],
  ["太平洋汽车", "https://www.pcauto.com.cn/"],
  ["新浪汽车", "https://auto.sina.com.cn/"],
  ["网易汽车", "https://auto.163.com/"],
  ["央视网汽车", "https://auto.cctv.com/"],
  ["新华网汽车", "https://auto.news.cn/"],
  ["中国网汽车", "https://auto.china.com.cn/"],
  ["每日经济新闻汽车", "https://auto.nbd.com.cn/"],
  ["澎湃新闻", "https://www.thepaper.cn/"],
  ["网通社", "https://auto.news18a.com/"],
  ["车质网", "https://www.12365auto.com/"],
  ["第一商用车网", "https://www.cvworld.cn/"],
  ["中国电动汽车百人会", "https://www.chinaev100.com/"],
  ["易车", "https://www.yiche.com/"],
  ["无敌汽车网", "https://www.modiauto.com.cn/"],
  ["CnEVPost", "https://cnevpost.com/"],
] as const;

/** 3.6 万 from ten thousand up, digits with separators below. */
function figure(n: number): { value: string; unit: string } {
  return n >= 10_000 ? { value: (n / 10_000).toFixed(1).replace(/\.0$/, ""), unit: "万" } : { value: n.toLocaleString("en-US"), unit: "" };
}

function Figure({ n, unit }: { n: number; unit: string }) {
  const f = figure(n);
  return (
    <div className="flex items-baseline gap-1.5">
      <span className="num text-[30px] font-black leading-none tracking-[-0.03em] text-ink xl:text-[36px]">{f.value}</span>
      <span className="text-[13px] text-ink-3">
        {f.unit}
        {unit}
      </span>
    </div>
  );
}

const KIND_ORDER: Array<[string, string]> = [
  ["weibo", "微博"],
  ["x_search", "X"],
  ["rss", "RSS"],
  ["web_list", "网页"],
  ["mp_account", "公众号"],
  ["json_list", "接口"],
];

/**
 * The stage columns' rules: one column on phones, two by two from sm, and from lg four in a row whose
 * edges fall on the river's stage boundaries.
 */
const STAGE_CELL = [
  "sm:pr-6 lg:pr-6",
  "border-t sm:border-l sm:border-t-0 sm:pl-6 lg:px-6",
  "border-t sm:pr-6 lg:border-l lg:border-t-0 lg:px-6",
  "border-t sm:border-l sm:pl-6 lg:border-t-0 lg:px-6",
];

interface Stage {
  no: string;
  title: string;
  figure: ReactNode;
  text: string;
  note: ReactNode;
}

function stagesOf(stats: SiteStats | null, wall: boolean): Stage[] {
  const kinds = stats ? KIND_ORDER.filter(([k]) => stats.sourceKinds[k]).map(([k, label]) => `${label} ${stats.sourceKinds[k]}`).join(" · ") : null;
  return [
    {
      no: "01",
      title: "采集",
      figure: stats && <Figure n={stats.sources} unit="个信源" />,
      text: ABOUT.steps.collect,
      note: kinds,
    },
    {
      no: "02",
      title: "收录",
      figure: stats && <Figure n={stats.items} unit="条动态" />,
      text: ABOUT.steps.store,
      note: stats && <>过去 24 小时收进 {stats.day.collected.toLocaleString("en-US")} 条</>,
    },
    {
      no: "03",
      title: "精选",
      figure: stats && <Figure n={stats.selected} unit={REPORTS.metricUnits.selectedCount} />,
      text: ABOUT.steps.select,
      note: stats && <>过去 24 小时 {stats.day.selected} 条进了精选</>,
    },
    {
      no: "04",
      title: "成刊",
      figure: stats && <Figure n={stats.dailies} unit={REPORTS.metricUnits.reportsCovered} />,
      text: ABOUT.steps.publish,
      note: wall ? "RSS、API、MCP 也需要登录后访问" : "也可以用 RSS、API、MCP 订阅",
    },
  ];
}

/** The maker's round avatar before the greeting; it steps aside if the image fails. */
function MakerFace({ src }: { src: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return <img src={src} alt={`${ABOUT.maker?.name ?? ""}的头像`} width={48} height={48} onError={() => setFailed(true)} className="size-11 shrink-0 rounded-full bg-bg-sunk object-cover ring-1 ring-line xl:size-12" />;
}

function QrCard({ src, kind, title, note }: { src: string; kind: string; title: string; note: string }) {
  return (
    <figure className="card flex items-center gap-5 p-5">
      <img src={src} alt={`${kind}二维码`} width={112} height={112} loading="lazy" className="size-[104px] shrink-0 rounded-tile border border-line bg-white object-contain p-1.5 sm:size-[112px]" />
      <figcaption className="min-w-0">
        <div className="text-[12px] text-ink-4">{kind}</div>
        <div className="mt-1 text-[16px] font-semibold leading-snug text-ink">{title}</div>
        <p className="mt-2 text-[13px] leading-[1.7] text-ink-3">{note}</p>
      </figcaption>
    </figure>
  );
}

/**
 * The optional maker block (ABOUT.maker): a greeting on the left, the contact codes that are set on the
 * right. Without the contact settings (the api did not answer) the codes stay out, as the figures do.
 */
function Maker({ maker, contact }: { maker: NonNullable<typeof ABOUT.maker>; contact: SiteContact | null }) {
  const codes = [
    contact?.wechatQr && maker.wechat ? <QrCard key="wechat" src={contact.wechatQr} kind={maker.wechat.kind} title={maker.wechat.title} note={maker.wechat.note} /> : null,
    contact?.feishuQr && maker.feishu ? <QrCard key="feishu" src={contact.feishuQr} kind={maker.feishu.kind} title={maker.feishu.title} note={maker.feishu.note} /> : null,
  ].filter(Boolean);
  return (
    <section aria-labelledby="maker" className="mt-20 grid gap-10 xl:mt-28 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] lg:gap-16">
      <div>
        <Kicker>做这个站的人</Kicker>
        <h2 id="maker" className="mt-4 flex items-center gap-3.5 text-[26px] font-black leading-[1.3] tracking-[-0.02em] text-ink xl:gap-4 xl:text-[34px]">
          {contact?.makerAvatar && <MakerFace src={contact.makerAvatar} />}
          <span>
            嗨，我是 <span className="whitespace-nowrap text-accent">{maker.name}</span>
          </span>
        </h2>
        <div className="mt-5 space-y-4 text-[15.5px] leading-[1.9] text-ink-2 xl:text-[16.5px]">
          {maker.greeting.map((line) => (
            <p key={line}>{line}</p>
          ))}
          <p className="text-ink-3">
            它一直在改，改了什么都写在
            <Link viewTransition to="/changelog" className="text-accent underline decoration-accent/35 underline-offset-2 hover:decoration-accent">
              更新日志
            </Link>
            里；有想法、遇到问题，去
            <Link viewTransition to="/feedback" className="text-accent underline decoration-accent/35 underline-offset-2 hover:decoration-accent">
              反馈页
            </Link>
            告诉我。
          </p>
        </div>
      </div>
      {codes.length > 0 && (
        <div className="grid content-start gap-3">
          <h3 className="text-[15px] font-semibold text-ink">如果觉得有点用，欢迎加入</h3>
          {codes}
        </div>
      )}
    </section>
  );
}

/** The latest 精选 under the river's paper; it moves on each time an item reaches the paper. */
function Latest({ item, className = "" }: { item: SiteStats["latest"][number] | undefined; className?: string }) {
  if (!item) return null;
  return (
    <IntentLink viewTransition to={`/items/${item.id}`} className={`group block ${className}`}>
      <span className="text-[11px] font-semibold tracking-[0.2em] text-accent">最近精选</span>
      <span key={item.id} className="animate-fade-up mt-1.5 block">
        <span className="line-clamp-2 text-[13.5px] font-semibold leading-[1.55] text-ink transition-colors group-hover:text-accent">{item.title}</span>
        <span className="mt-1 block truncate text-[12px] text-ink-4">{item.source}</span>
      </span>
    </IntentLink>
  );
}

export default function AboutPage() {
  const { contact, stats, wall } = useLoaderData<typeof loader>();
  const [focus, setFocus] = useState<number | null>(null);
  const [at, setAt] = useState(0);
  const shown = useRef(0);
  const sources = useMemo(() => stats?.sampleSources ?? NO_SOURCES, [stats]);
  const stages = useMemo(() => stagesOf(stats, wall), [stats, wall]);
  const latest = stats?.latest ?? [];
  // A pulse reaches the paper every second or so; the headline under it changes at most every 2.8s.
  const onArrive = useCallback(() => {
    const now = Date.now();
    if (now - shown.current < 2800 || latest.length < 2) return;
    shown.current = now;
    setAt((i) => (i + 1) % latest.length);
  }, [latest.length]);

  return (
    <div className="mx-auto max-w-[var(--page-max-reading)] pb-14 lg:pt-3">
      <PhoneBar back={{ to: "/more", label: "我的" }} title={`关于 ${SITE.name}`} />
      <header className="grid items-end gap-8 pt-4 lg:grid-cols-[minmax(0,1fr)_auto] lg:pt-0">
        <div>
          <Kicker>{ABOUT.kicker}</Kicker>
          <h1 data-page-title="" className="mt-5 text-[34px] font-black leading-[1.18] tracking-[-0.03em] text-ink [text-wrap:balance] sm:text-[46px] xl:text-[56px] 2xl:text-[64px]">
            {ABOUT.headline[0]}
            <br />
            <span className="text-accent">{ABOUT.headline[1]}</span>
          </h1>
          <p className="mt-5 max-w-[36em] text-[15.5px] leading-[1.85] text-ink-3 xl:text-[17px]">
            {ABOUT.lead.split("{sources}").map((part, i) => (
              <Fragment key={i}>
                {i > 0 && (stats ? <>{" "}<span className="num font-semibold text-ink">{stats.sources}</span>{" "}</> : ABOUT.sourcesFallback)}
                {part}
              </Fragment>
            ))}
          </p>
        </div>
        <div className="flex flex-wrap gap-3 lg:pb-2">
          <IntentLink to="/" className={buttonClass("primary", "lg")}>
            看今天的精选 <IconArrowRight size={15} />
          </IntentLink>
          <IntentLink to="/daily" className={buttonClass("secondary", "lg")}>
            读最新日报
          </IntentLink>
        </div>
      </header>

      {!wall && (
        <section id="mcp" aria-labelledby="mcp-title" className="card mt-8 scroll-mt-24 p-5">
          <h2 id="mcp-title" className="text-[18px] font-bold text-ink">用 MCP 追踪车企动态</h2>
          <p className="mt-2 text-[14px] leading-6 text-ink-2">
            在支持 Streamable HTTP 的客户端添加以下地址，无需密钥。试问“{AGENT.example}最近 7 天有哪些新消息？请列出日期和原文出处。”
          </p>
          <code className="mt-3 block select-all break-all text-[14px] text-ink">{siteUrl()}/api/mcp</code>
          <p className="mt-2 break-words text-[13px] leading-6 text-ink-3">
            按品牌查报道用 <code>{MCP_TOOL_NAMES.search}</code>，读最新日报用 <code>{MCP_TOOL_NAMES.daily}</code>。
          </p>
          <div className="mt-3 flex flex-wrap gap-x-5 gap-y-2 text-[14px] font-medium text-accent">
            <Link to="/daily">读最新汽车日报 →</Link>
            <a href="/api/v1/agent/daily">预览日报 Markdown</a>
            <a href="/api/v1/agent">查看查询示例</a>
          </div>
        </section>
      )}

      <section aria-labelledby="how" className="mt-10 xl:mt-14">
        <h2 id="how" className="sr-only">
          {`${SITE.name} 怎么工作`}
        </h2>
        <SignalRiver sources={sources} focus={focus} onArrive={onArrive} className="h-[230px] sm:h-[300px] lg:h-[360px] 2xl:h-[420px]">
          <Latest item={latest[at]} className="absolute left-[75%] top-[calc(42%+42px)] hidden w-[25%] px-6 lg:block" />
        </SignalRiver>
        <p className="sr-only">{`示意图：每条线是一个信源；线汇成一束束，代表同一件事的多篇报道；经过精选的闸门，只有少数几束通过，${"汇入每天的日报"}。`}</p>
        <Latest item={latest[at]} className="mt-2 border-t border-line pt-4 lg:hidden" />
        <ol className="mt-4 grid grid-cols-1 border-t border-line-strong sm:grid-cols-2 lg:mt-0 lg:grid-cols-4">
          {stages.map((s, i) => (
            <li
              key={s.no}
              tabIndex={0}
              onPointerEnter={() => setFocus(i)}
              onPointerLeave={() => setFocus(null)}
              onFocus={() => setFocus(i)}
              onBlur={() => setFocus(null)}
              className={`border-line py-6 transition-colors focus-visible:outline-offset-[-3px] ${STAGE_CELL[i]} ${focus === i ? "bg-accent-softer" : ""}`}
            >
              <div className="flex items-baseline gap-2.5">
                <span className="num text-[12px] font-bold tracking-[0.12em] text-accent">{s.no}</span>
                <h3 className="text-[17px] font-bold text-ink">{s.title}</h3>
              </div>
              {s.figure && <div className="mt-4">{s.figure}</div>}
              <p className="mt-3 text-[14px] leading-[1.8] text-ink-3">{s.text}</p>
              {s.note && <p className="mt-3 text-[12px] text-ink-3">{s.note}</p>}
            </li>
          ))}
        </ol>
      </section>

      {ABOUT.maker && <Maker maker={ABOUT.maker} contact={contact} />}

      <section id="sources" aria-labelledby="sources-title" className="mt-16 border-t border-line pt-10">
        <h2 id="sources-title" className="text-[20px] font-bold tracking-[-0.01em] text-ink">部分监测信源与行业网站</h2>
        <p className="mt-2 text-[13.5px] leading-[1.8] text-ink-3">
          以下为本站持续监测的部分汽车媒体与行业机构官网（排名不分先后），点击可前往对方官网阅读原始报道。内容版权归各来源所有。
        </p>
        <ul className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          {PARTNER_LINKS.map(([name, url]) => (
            <li key={url}>
              <a href={url} target="_blank" rel="noopener noreferrer" className="card flex items-center justify-between rounded-control px-4 py-3 text-[14px] font-medium text-ink transition-colors hover:text-accent">
                <span>{name}</span>
                <span className="text-ink-4" aria-hidden="true">↗</span>
              </a>
            </li>
          ))}
        </ul>
        <p className="mt-4 text-[12.5px] text-ink-3">
          媒体/机构内容合作或友情链接互挂，欢迎通过
          <Link viewTransition to="/feedback" className="ml-1 text-accent underline decoration-accent/35 underline-offset-2 hover:decoration-accent">反馈页</Link>
          与我们联系。
        </p>
      </section>

      <p className="mt-16 well rounded-card px-5 py-4 text-[13px] leading-[1.85] text-ink-3">
        {ABOUT.copyright[0]}
        <Link viewTransition to="/feedback" className="text-accent underline decoration-accent/35 underline-offset-2 hover:decoration-accent">
          反馈页
        </Link>
        {ABOUT.copyright[1]}
      </p>

      <footer className="mt-8 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-5 text-[12.5px] text-ink-4">
        <span>{SITE.footerNote}</span>
        <nav className="flex gap-5" aria-label="规则与隐私">
          <Link
            viewTransition
            id={ABOUT.termsAnchor ?? undefined}
            to="/terms"
            className="transition-colors hover:text-accent"
          >
            {POLICY.terms.name}
          </Link>
          <Link viewTransition to="/privacy" className="transition-colors hover:text-accent">
            隐私说明
          </Link>
        </nav>
      </footer>
    </div>
  );
}
