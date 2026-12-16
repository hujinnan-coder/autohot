// 流量：读者从哪里来、读了什么、用什么读。数字来自页面自己的上报（web/tracker.js），只算浏览器里的阅读。
import { useEffect, useState, type ReactNode } from "react";
import { useNavigate, useRevalidator, useSearchParams } from "react-router";
import { SITE } from "@aihot/site";
import { addDays, beijingDate, isValidDate } from "@aihot/contracts/time";
import { adminPageGet, GRAY_HEADERS } from "@aihot/web/lib/admin.server";
import { num, pct } from "@aihot/web/features/admin/format";
import { AdminPage, Button, Card, Empty, FilterChips, Stat } from "@aihot/web/features/admin/ui";
import type { TrafficApi, TrafficAudience, TrafficBrowsers, TrafficOverview, TrafficPages, TrafficSources, TrafficStatus } from "../types.ts";
import { ApiPanel, AudiencePanel, PagesPanel, RankList, SourcesPanel, StatusCard } from "./panels.tsx";
import { Bars, Delta } from "./charts.tsx";
import { BrowserPanel } from "./browsers.tsx";
import { ChinaMap } from "./china-map.tsx";
import { clock, dayLabel, minute } from "./show.ts";

const RANGES = [7, 30, 90] as const;
const BROWSER_RANGES = [1, ...RANGES] as const;
type Range = (typeof BROWSER_RANGES)[number];
const TABS = [["overview", "总览"], ["pages", "页面"], ["sources", "来源"], ["audience", "受众"], ["browsers", "浏览器"], ["api", "接口"]] as const;
type Tab = (typeof TABS)[number][0];

interface Data {
  tab: Tab;
  range: Range;
  date: string;
  page: string | null;
  today: string;
  overview: TrafficOverview | null;
  status: TrafficStatus;
  pages: TrafficPages | null;
  sources: TrafficSources | null;
  audience: TrafficAudience | null;
  browsers: TrafficBrowsers | null;
  api: TrafficApi | null;
}

export async function loader({ request }: { request: Request }) {
  const sp = new URL(request.url).searchParams;
  const tab = TABS.find(([key]) => key === sp.get("tab"))?.[0] ?? "overview";
  const range = (tab === "browsers" ? BROWSER_RANGES : RANGES).find((r) => String(r) === sp.get("range")) ?? 7;
  const today = beijingDate(new Date());
  const asked = sp.get("date") ?? "";
  const date = /^\d{4}-\d{2}-\d{2}$/.test(asked) && isValidDate(asked) ? asked : today;
  const wanted = sp.get("page") ?? "";
  const page = tab === "pages" && wanted.startsWith("/") && wanted.length <= 200 ? wanted : null;
  // The overview also shows today’s most read pages and where today’s visits came from.
  const day = tab === "overview" ? today : tab === "pages" || tab === "sources" ? date : null;
  const read = <T,>(path: string) => adminPageGet<T>(request, path);
  const [overview, status, pages, sources, audience, browsers, api] = await Promise.all([
    tab === "browsers" ? null : read<TrafficOverview>(`/api/admin/traffic/overview?days=${range}`),
    read<TrafficStatus>("/api/admin/traffic/status"),
    day ? read<TrafficPages>(`/api/admin/traffic/pages?date=${day}${page ? `&page=${encodeURIComponent(page)}` : ""}`) : Promise.resolve(null),
    day ? read<TrafficSources>(`/api/admin/traffic/sources?date=${day}`) : Promise.resolve(null),
    tab === "audience" ? read<TrafficAudience>(`/api/admin/traffic/audience?date=${date}`) : Promise.resolve(null),
    tab === "browsers" ? read<TrafficBrowsers>(`/api/admin/traffic/browsers?days=${range}`) : null,
    tab === "api" ? read<TrafficApi>(`/api/admin/traffic/api?days=${range}`) : Promise.resolve(null),
  ]);
  return Response.json({ tab, range, date, page, today, overview, status, pages, sources, audience, browsers, api }, { headers: GRAY_HEADERS });
}

export const headers = () => GRAY_HEADERS;

export const meta = () => [{ title: `流量 · ${SITE.name} 后台` }, { name: "robots", content: "noindex, nofollow" }];

/** The overview read again every half minute while the page is in front of the reader: the figures and charts follow. */
function useLive(initial: TrafficOverview | null, range: Range) {
  const { revalidate, state } = useRevalidator();
  const [live, setLive] = useState(initial);
  useEffect(() => setLive(initial), [initial]);
  useEffect(() => {
    const read = async () => {
      if (document.visibilityState !== "visible" || state !== "idle") return;
      if (!initial) return revalidate();
      try {
        const res = await fetch(`/api/admin/traffic/overview?days=${range}`, { credentials: "same-origin", headers: { accept: "application/json" } });
        if (res.ok) setLive((await res.json()) as TrafficOverview);
      } catch {
        // Read again in half a minute.
      }
    };
    const timer = window.setInterval(() => void read(), 30_000);
    return () => window.clearInterval(timer);
  }, [range, initial, revalidate, state]);
  return initial && (live ?? initial);
}

/** A bounce rate's change in points of a hundred: the rate's own change in percent would mislead. */
function Points({ current, previous }: { current: number; previous: number }) {
  if (!previous) return <span className="text-ink-4">上一周期没有数据</span>;
  const diff = (current - previous) * 100;
  return (
    <span className={Math.abs(diff) < 0.05 ? "text-ink-4" : diff < 0 ? "text-ok" : "text-hot"}>
      较上一周期 {diff > 0 ? "+" : ""}{diff.toFixed(1)} 个百分点
    </span>
  );
}

function Figures({ live }: { live: TrafficOverview }) {
  const { totals: t, previous: p } = live;
  const bounce = t.sessions ? t.bounced / t.sessions : 0;
  const figures: Array<{ label: string; value: string; hint: ReactNode; says: string }> = [
    { label: "浏览量", value: num(t.pv), hint: <Delta current={t.pv} previous={p.pv} />, says: "页面被读者打开的次数。站内跳转和刷新各算一次；程序和爬虫不计。" },
    { label: "读者", value: num(t.uv), hint: <Delta current={t.uv} previous={p.uv} />, says: "这段时间里不同的读者，按每天轮换的标识估算，跨天不去重。" },
    { label: "访问", value: num(t.sessions), hint: <Delta current={t.sessions} previous={p.sessions} />, says: "一次连续的阅读；停顿超过半小时算新的访问。" },
    { label: "跳出率", value: t.sessions ? pct(bounce) : "—", hint: <Points current={bounce} previous={p.sessions ? p.bounced / p.sessions : 0} />, says: "只看了一页就走的访问占比。" },
    { label: "平均访问时长", value: t.sessions ? clock(t.durationMs / t.sessions) : "—", hint: "从访问的第一页到最后一页", says: "一次访问平均读了多久；超过四小时的按四小时算。" },
    { label: "人均浏览", value: t.uv ? `${(t.pv / t.uv).toFixed(1)} 页` : "—", hint: "浏览量 ÷ 读者", says: "每位读者平均打开了几页。" },
  ];
  return (
    <div className="mb-3 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
      {figures.map((f) => (
        <div key={f.label} title={f.says}>
          <Stat label={f.label} value={f.value} hint={f.hint} />
        </div>
      ))}
    </div>
  );
}

/** How the page views were opened, each with its share of them. */
function Openings({ live }: { live: TrafficOverview }) {
  const all = live.opens.load + live.opens.spa + live.opens.reload;
  const rows = [["直接打开", live.opens.load, "输入地址、从书签或别的 App 里点进来"], ["站内跳转", live.opens.spa, "在本站里从一页点到另一页"], ["刷新", live.opens.reload, "同一页重新载入"]] as const;
  return (
    <Card title="怎么打开的" right={<span>共 {num(all)} 次</span>}>
      <ol className="space-y-3">
        {rows.map(([label, value, says]) => (
          <li key={label} title={says}>
            <div className="flex items-baseline justify-between gap-3 text-[13px]">
              <span className="text-ink-2">{label}</span>
              <span className="num text-ink-3">{all ? pct(value / all) : "—"}<span className="ml-2 font-medium text-ink">{num(value)}</span></span>
            </div>
            <span className="mt-1.5 block h-1 rounded-full bg-bg-sunk">
              <span className="block h-1 rounded-full bg-accent/70" style={{ width: `${all ? (value / all) * 100 : 0}%` }} />
            </span>
          </li>
        ))}
      </ol>
    </Card>
  );
}

function DayPicker({ date, today, first, go }: { date: string; today: string; first: string | null; go: (change: Record<string, string | null>) => void }) {
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2 text-[13px]">
      <Button size="sm" onClick={() => go({ date: addDays(date, -1), page: null })}>前一天</Button>
      <Button size="sm" disabled={date >= today} onClick={() => go({ date: addDays(date, 1), page: null })}>后一天</Button>
      <input
        type="date" value={date} min={first ?? undefined} max={today} aria-label="看哪一天"
        onChange={(event) => { if (event.target.value) go({ date: event.target.value, page: null }); }}
        className="rounded-control bg-surface px-2 py-1 text-[13px] text-ink ring-1 ring-line-strong"
      />
      <span className="text-ink-3">{dayLabel(date)}{date === today ? "（今天，还在增长）" : ""}</span>
      {date !== today && <Button size="sm" tone="ghost" onClick={() => go({ date: null, page: null })}>回到今天</Button>}
    </div>
  );
}

export default function Traffic({ loaderData }: { loaderData: Data }) {
  const [sp] = useSearchParams();
  const navigate = useNavigate();
  const { tab, range, date, today, status, pages, sources, audience, browsers, api } = loaderData;
  const live = useLive(loaderData.overview, range);
  const go = (changes: Record<string, string | null>) => {
    const next = new URLSearchParams(sp);
    for (const [key, value] of Object.entries(changes)) {
      if (value === null || value === "") next.delete(key);
      else next.set(key, value);
    }
    navigate(`?${next}`, { preventScrollReset: true });
  };
  const byHour = new Map(live?.hours.map((h) => [h.hour, h]));
  // The last hour back from the moment this was read, a bar for each minute, quiet minutes included.
  const end = live ? Math.floor(Date.parse(live.now) / 60_000) : 0;
  const byMinute = new Map(live?.minutes.map((m) => [Math.floor(Date.parse(m.at) / 60_000), m]));
  const ranges = (
    <div className="flex flex-wrap gap-1.5">
      {(tab === "browsers" ? BROWSER_RANGES : RANGES).map((r) => (
        <button key={r} type="button" aria-pressed={range === r} onClick={() => go({ range: r === 7 ? null : String(r) })}
          className={`rounded-full px-3 py-1 text-[12.5px] transition-colors ${range === r ? "bg-ink text-bg" : "bg-surface text-ink-2 ring-1 ring-line hover:bg-bg-sunk"}`}>
          {r === 1 ? "今天" : `近 ${r} 天`}
        </button>
      ))}
    </div>
  );
  return (
    <AdminPage title="流量" subtitle="读者从哪里来、读了什么、用什么读。只算浏览器里的阅读，程序和爬虫不计。" actions={ranges}>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <FilterChips param="tab" options={TABS.map(([key, label]) => ({ value: key === "overview" ? "" : key, label }))} />
        {live && <span className="num text-[12.5px] text-ink-3">
          近 5 分钟 {live.active.five} 位读者 · 近 15 分钟 {live.active.fifteen} 位 · 更新于 {live.updated}
        </span>}
      </div>
      {live?.firstDay === null && tab === "overview" ? (
        <Card><Empty>还没有收到任何页面上报。读者打开页面后这里就有了。</Empty></Card>
      ) : live && tab === "overview" ? (
        <>
          <Figures live={live} />
          <div className="mb-3 grid grid-cols-1 gap-3 lg:grid-cols-2">
            <Card title="今天按小时" right={<span>浏览量</span>}>
              <Bars name="今天每小时的浏览量" bars={Array.from({ length: 24 }, (_, hour) => {
                const h = byHour.get(hour);
                return { label: `${hour}点`, value: h?.pv ?? 0, hint: `${hour} 点：浏览 ${num(h?.pv ?? 0)}，读者 ${num(h?.uv ?? 0)}` };
              })} />
            </Card>
            <Card title="近一小时" right={<span>每分钟的浏览量</span>}>
              <Bars name="最近一小时每分钟的浏览量" bars={Array.from({ length: 60 }, (_, i) => {
                const at = new Date((end - 59 + i) * 60_000).toISOString();
                const m = byMinute.get(end - 59 + i);
                return { label: minute(at), value: m?.pv ?? 0, hint: `${minute(at)}：浏览 ${num(m?.pv ?? 0)}，读者 ${num(m?.uv ?? 0)}` };
              })} />
            </Card>
          </div>
          <Card
            title={`近 ${range} 天`}
            right={(
              <span className="flex items-center gap-3">
                <span className="inline-flex items-center gap-1.5"><span className="inline-block size-2 rounded-full bg-accent/75" />浏览量</span>
                <span className="inline-flex items-center gap-1.5"><span className="inline-block h-0.5 w-3 bg-ink/50" />读者</span>
              </span>
            )}
          >
            <Bars name="每天的浏览量与读者" bars={live.series.map((d) => ({
              label: d.day.slice(5), value: d.pv, readers: d.uv, hint: `${dayLabel(d.day)}：浏览 ${num(d.pv)}，读者 ${num(d.uv)}，访问 ${num(d.sessions)}`,
            }))} />
          </Card>
          <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-3">
            <Openings live={live} />
            <RankList title="今天读得最多的页面" rows={pages?.pages ?? []} total={pages?.total} show={8} href={(row) => row.key} />
            <RankList title="今天的访问从哪里来" rows={sources?.groups ?? []} metric="sessions" total={sources?.groups.reduce((n, g) => n + g.sessions, 0)} show={8} />
          </div>
          <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-3">
            <RankList title={`近 ${range} 天读得最多的页面`} rows={live.top} note="读者数按天相加，同一个人跨天算两位。" href={(row) => row.key} />
            <RankList title={`近 ${range} 天的访问从哪里来`} rows={live.sources} metric="sessions" total={live.sources.reduce((n, g) => n + g.sessions, 0)} note="每次访问算在它第一页的来源上。" />
            <RankList title={`近 ${range} 天的站内搜索`} rows={live.search} note="读者在本站搜了什么。" />
          </div>
          <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-3">
            <div className="lg:col-span-2">
              <Card title="读者地图">
                <ChinaMap rows={live.places.regions} />
              </Card>
            </div>
            <RankList title={`近 ${range} 天的读者在哪些省份`} rows={live.places.regions} metric="uv" total={live.places.regions.reduce((n, r) => n + r.uv, 0)} show={8}
              note="按读者网络地址的归属地算。读者数按天相加，同一个人跨天算两位。" />
          </div>
          <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-2">
            <RankList title={`近 ${range} 天的读者在哪些城市`} rows={live.places.cities} metric="uv" total={live.places.cities.reduce((n, r) => n + r.uv, 0)} show={8} note="查不到城市的读者记为未知。" />
            <RankList title={`近 ${range} 天的运营商与云`} rows={live.places.networks} metric="uv" total={live.places.networks.reduce((n, r) => n + r.uv, 0)} show={8} note="来自云厂商的“读者”，多半是机房里的程序。" />
          </div>
          <div className="mt-3"><StatusCard status={status} /></div>
        </>
      ) : live && tab === "pages" && pages ? (
        <>
          <DayPicker date={date} today={today} first={live.firstDay} go={go} />
          <PagesPanel data={pages} onOpen={(path) => go({ page: path })} />
          <div className="mt-3"><StatusCard status={status} /></div>
        </>
      ) : live && tab === "sources" && sources ? (
        <>
          <DayPicker date={date} today={today} first={live.firstDay} go={go} />
          <SourcesPanel data={sources} />
          <div className="mt-3"><StatusCard status={status} /></div>
        </>
      ) : live && tab === "audience" && audience ? (
        <>
          <DayPicker date={date} today={today} first={live.firstDay} go={go} />
          <AudiencePanel data={audience} />
          <div className="mt-3"><StatusCard status={status} /></div>
        </>
      ) : tab === "browsers" && browsers ? (
        <>
          <BrowserPanel key={range} data={browsers} />
          <div className="mt-3"><StatusCard status={status} /></div>
        </>
      ) : tab === "api" && api ? (
        <>
          <ApiPanel data={api} />
          <div className="mt-3"><StatusCard status={status} /></div>
        </>
      ) : (
        <Card><Empty>这里还没有数据。</Empty></Card>
      )}
    </AdminPage>
  );
}
