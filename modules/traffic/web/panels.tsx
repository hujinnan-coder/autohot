// The traffic page's tabs: which pages were read, where the visits came from, who the readers are, and who asks
// the api for what. A list is drawn as ranked bars: the longest bar is the day's own most read or most come from.
import { useEffect, useState, type ReactNode } from "react";
import { Button, Card, DataTable, Empty, KV, Stat, type Column } from "@aihot/web/features/admin/ui";
import { num, pct } from "@aihot/web/features/admin/format";
import { Bars } from "./charts.tsx";
import { McpPanel } from "./mcp.tsx";
import { clock, count, dayLabel } from "./show.ts";
import type { TrafficApi, TrafficAudience, TrafficPages, TrafficRow, TrafficSources, TrafficStatus } from "../types.ts";

/** The browser flag the page's script reads (web/tracker.js): with it set, this browser's own visits are not reported. */
export const OWN_VISITS_OFF = "autohot:traffic-off";

const REFUSED: Readonly<Record<string, string>> = {
  rate: "发得太频繁", origin: "不是本站页面发出", bot: "程序或爬虫", shape: "格式不对", path: "不是本站的页面", dup: "重复上报", overflow: "排队已满",
};

const GRID = "grid grid-cols-1 gap-3 lg:grid-cols-2";

interface RankProps {
  title: ReactNode;
  right?: ReactNode;
  rows: TrafficRow[];
  /** What the bar and the number are: page views (requests, for the api), readers, or visits. */
  metric?: "pv" | "uv" | "sessions";
  /** What the number is a share of; left out when the list is not parts of a whole. */
  total?: number;
  note?: ReactNode;
  /** The row's own link, where it has one. */
  href?: (row: TrafficRow) => string | undefined;
  /** A second figure beside the first. */
  beside?: (row: TrafficRow) => ReactNode;
  show?: number;
}

/** Things ranked by `metric`, the longest bar the first, each with its number and its share of `total`. */
export function RankList({ title, right, rows, metric = "pv", total, note, href, beside, show = 12 }: RankProps) {
  const shown = rows.slice(0, show);
  const most = Math.max(1, ...shown.map((r) => r[metric]));
  return (
    <Card title={title} right={right}>
      {note && <p className="mb-2 text-[12.5px] leading-relaxed text-ink-4">{note}</p>}
      {!shown.length ? <Empty>还没有数据</Empty> : (
        <ol className="divide-y divide-line/70">
          {shown.map((r, i) => (
            <li key={r.key} className="flex items-center gap-2 py-2 sm:gap-3">
              <span className="num w-4 shrink-0 text-[12px] text-ink-4">{i + 1}</span>
              <span className="min-w-0 flex-1">
                {href?.(r)
                  ? <a href={href(r)} target="_blank" rel="noreferrer" className="block truncate text-[13px] text-ink hover:text-accent" title={r.label}>{r.label}</a>
                  : <span className="block truncate text-[13px] text-ink" title={r.label}>{r.label}</span>}
                <span className="mt-1 block h-1 rounded-full bg-bg-sunk">
                  <span className="block h-1 rounded-full bg-accent/70 origin-left transition-transform duration-(--motion-change)" style={{ transform: `scaleX(${r[metric] / most})` }} />
                </span>
              </span>
              {beside?.(r)}
              <span className="num w-14 shrink-0 text-right text-[13px] font-medium text-ink">{count(r[metric])}</span>
              {total !== undefined && <span className="num w-11 shrink-0 text-right text-[12px] text-ink-4">{pct(r[metric] / total)}</span>}
            </li>
          ))}
        </ol>
      )}
      {rows.length > shown.length && <p className="mt-2 text-[12px] text-ink-4">还有 {rows.length - shown.length} 项没有列出</p>}
    </Card>
  );
}

/** The day's pages; a row opens the page's own readers by where they came from. */
export function PagesPanel({ data, onOpen }: { data: TrafficPages; onOpen: (path: string | null) => void }) {
  const total = data.total;
  const columns: Column<TrafficRow>[] = [
    { key: "label", label: "页面", render: (r) => (
      <a href={r.key} target="_blank" rel="noreferrer" className="block max-w-[440px] truncate text-ink hover:text-accent" title={r.label}>{r.label}</a>
    ) },
    { key: "pv", label: "浏览量", align: "right", render: (r) => num(r.pv) },
    { key: "share", label: "占比", align: "right", render: (r) => pct(total ? r.pv / total : 0) },
    { key: "uv", label: "读者", align: "right", render: (r) => num(r.uv) },
    { key: "sessions", label: "访问", align: "right", render: (r) => num(r.sessions) },
    { key: "dwell", label: "平均停留", align: "right", render: (r) => (r.dwellN ? clock(r.dwellMs / r.dwellN) : "—") },
    { key: "outbound", label: "外链点击", align: "right", render: (r) => (r.outbound ? num(r.outbound) : "—") },
  ];
  if (data.page) {
    return (
      <div className="space-y-3">
        <Card title={<span className="num font-mono text-[13px]">{data.page}</span>} right={<Button size="sm" onClick={() => onOpen(null)}>回到全部页面</Button>} pad={false}>
          <DataTable rows={data.pages} columns={columns} rowKey={(r) => r.key} />
        </Card>
        <RankList title="这一页的读者从哪里来" rows={data.refs} total={data.pages[0]?.pv}
          note="站内跳转是从本站别的页面点进来的；其余是打开这一页时所在的地方。" />
      </div>
    );
  }
  return (
    <div className={GRID}>
      <Card title="页面" right={<span>共 {num(data.pages.length)} 页</span>} pad={false} className="lg:col-span-2">
        <DataTable rows={data.pages} columns={columns} rowKey={(r) => r.key} onRowClick={(r) => onOpen(r.key)} empty="这一天还没有页面浏览" />
        <p className="px-4 pb-3 pt-2 text-[12px] text-ink-4">点一行看这一页的读者从哪里来。停留时长在读者离开或切到后台时才上报，没有上报的记作“—”。</p>
      </Card>
      <RankList title="按类型" rows={data.types} total={total} />
      <RankList title="点去的外部链接" rows={data.outbound} note="从本站点向别的网站的链接，只记目标的主机和路径。" />
    </div>
  );
}

export function SourcesPanel({ data }: { data: TrafficSources }) {
  const visits = data.groups.reduce((n, g) => n + g.sessions, 0);
  // Visits are counted; beside each, how many pages those visits read.
  // 「N 次浏览」在竖折外屏（360px 以下）收起：行里三个数塞不下，数字列仍在。
  const pages = (r: TrafficRow) => <span className="num hidden min-[360px]:inline shrink-0 text-[12px] text-ink-4">{num(r.pv)} 次浏览</span>;
  const read = data.views.reduce((n, v) => n + v.pv, 0);
  return (
    <div className={GRID}>
      <RankList title="访问从哪里来" rows={data.groups} metric="sessions" total={visits} beside={pages}
        note="一次访问算在它第一页的来源上：搜索、平台、别的网站，或直接打开。从微信、钉钉这类 App 里点开的不报来源，算在直接打开里。" />
      <RankList title="页面浏览从哪里来" rows={data.views} total={read}
        note="每一页各算各的，所以有“站内跳转”：从本站别的一页点进来的。这两张的数字对不上是对的：一次访问可以读很多页。" />
      <RankList title="来源网站" rows={data.hosts} metric="sessions" total={visits} beside={pages} note="搜索引擎和内容平台按站点归并。站外的搜索词看不到：来源页只报站点。" />
      <RankList title="落地页" rows={data.entries} metric="sessions" beside={pages} note="访问的第一页。" />
      <div className="lg:col-span-2"><RankList title="站内搜索" rows={data.search} show={24} note="搜一次也算一个词，按搜索次数排名。具体的词保留 365 天，之后只显示总量。" /></div>
    </div>
  );
}

export function AudiencePanel({ data }: { data: TrafficAudience }) {
  const total = data.devices.reduce((n, r) => n + r.pv, 0);
  const list = (title: string, rows: TrafficRow[], note?: string) => <RankList key={title} title={title} rows={rows} total={total} show={8} note={note} />;
  return (
    <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
      {list("设备", data.devices)}
      {list("浏览器", data.browsers)}
      {list("浏览器版本", data.versions, "还要照顾多老的浏览器，看这里。")}
      {list("操作系统", data.systems)}
      {list("App 内置浏览器", data.apps, "在微信、钉钉这类 App 里打开的。")}
      {list("语言", data.languages)}
      {list("屏幕宽度", data.screens)}
      {list("国家与地区", data.countries)}
      {list("省份", data.regions)}
      {list("城市", data.cities)}
      {list("运营商与云", data.networks, "来自云厂商的“读者”，多半是机房里的程序。")}
    </div>
  );
}

export function ApiPanel({ data }: { data: TrafficApi }) {
  const of = (key: string) => data.clients.find((c) => c.key === key)?.pv ?? 0;
  const share = (n: number) => (data.hits ? pct(n / data.hits) : "—");
  const bots = of("crawler") + of("program");
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
        <Stat label="接口请求" value={num(data.hits)} hint={`${dayLabel(data.from)} 至 ${dayLabel(data.to)}`} />
        <Stat label="浏览器" value={num(of("browser"))} hint={share(of("browser"))} />
        <Stat label="AI 产品" value={num(of("ai"))} hint={share(of("ai"))} />
        <Stat label="订阅阅读器" value={num(of("feed"))} hint={share(of("feed"))} />
        <Stat label="爬虫与脚本" value={num(bots)} hint={share(bots)} />
      </div>
      <Card title="按天" right={<span>接口请求</span>}>
        <Bars name="接口请求" bars={data.series.map((s) => ({ label: s.at.slice(5), value: s.hits, hint: `${dayLabel(s.at)}：${num(s.hits)} 次` }))} />
      </Card>
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
        <RankList title="按出口" rows={data.exits} total={data.hits} />
        <RankList title="谁来读的" rows={data.clients} total={data.hits} />
        <RankList title="怎么回答的" rows={data.statuses} total={data.hits} note={data.mediaErrors && (data.mediaErrors.failed || data.mediaErrors.busy)
          ? `429 是被限流。5xx 中已分项的图片请求有 ${num(data.mediaErrors.failed)} 次取图或处理失败（502），${num(data.mediaErrors.busy)} 次队列或额度受限（503）。`
          : "429 是被限流，5xx 是本站出错。"} />
      </div>
      {data.mcp && <McpPanel data={data.mcp} to={data.to} />}
      {!!data.mcpToday?.length && (
        <Card title="今日 MCP 应答（北京时间）" pad={false}>
          <p className="px-4 py-3 text-[12.5px] text-ink-3">
            仅含当前 API 进程今天的应答，重启后清零，独立于上方日期范围。GET 和 DELETE 返回 405 属于预期行为。HTTP 2xx 仍可能包含协议或工具错误。
          </p>
          <DataTable rows={data.mcpToday} columns={[
            { key: "operation", label: "请求类型", render: (r) => r.operation },
            { key: "status", label: "HTTP", render: (r) => r.status },
            { key: "hits", label: "应答次数", align: "right", render: (r) => num(r.hits) },
          ]} rowKey={(r) => r.operation + " " + r.status} />
        </Card>
      )}
      <Card title="程序、阅读器与 AI 在读什么" pad={false}>
        <DataTable rows={data.byExit} columns={[
          { key: "exit", label: "出口", render: (r) => r.exitLabel },
          { key: "client", label: "谁", render: (r) => r.client },
          { key: "hits", label: "请求", align: "right", render: (r) => num(r.hits) },
        ]} rowKey={(r) => `${r.exit}\u0000${r.client}`} empty="这段时间没有程序来读" />
      </Card>
      <Card title="按地址" right={<span>请求最多的 120 个</span>} pad={false}>
        <DataTable rows={data.paths} columns={[
          { key: "exit", label: "出口", render: (r) => r.exitLabel },
          { key: "path", label: "地址", render: (r) => <span className="font-mono text-[12.5px]">{r.label}</span> },
          { key: "hits", label: "请求", align: "right", render: (r) => num(r.pv) },
        ]} rowKey={(r) => `${r.exit}\u0000${r.label}`} />
      </Card>
    </div>
  );
}

/** How the counting is going and what it counts: what was refused and why, and this browser's own switch. */
export function StatusCard({ status }: { status: TrafficStatus }) {
  // Whether this browser's own visits are reported is kept in the browser alone, and read once the page runs.
  const [off, setOff] = useState<boolean | null>(null);
  useEffect(() => {
    try { setOff(localStorage.getItem(OWN_VISITS_OFF) === "1"); } catch { setOff(false); }
  }, []);
  const toggle = () => {
    const next = !off;
    try {
      if (next) localStorage.setItem(OWN_VISITS_OFF, "1");
      else localStorage.removeItem(OWN_VISITS_OFF);
    } catch {
      // A browser that keeps nothing cannot keep the choice: it keeps counting, and the button keeps saying so.
      return;
    }
    setOff(next);
  };
  const refused = Object.entries(status.refused).filter(([, n]) => n > 0);
  return (
    <details className="rounded-panel bg-surface ring-1 ring-line">
      <summary className="cursor-pointer select-none px-4 py-3 text-[14px] font-semibold text-ink">采集状态与口径</summary>
      <div className="grid grid-cols-1 gap-4 border-t border-line p-4 lg:grid-cols-2">
        <KV items={[
          ["从哪天起有数据", status.firstDay ? dayLabel(status.firstDay) : "还没有收到上报"],
          ["原始上报", `保留 ${status.rawDays} 天，之后只留每天的计数；不进备份`],
          ["地址", status.geo ? "当场查成省、市和运营商就丢掉，不写入、不保留" : "离线库没有加载，不记录地区；地址同样不保留"],
          ["服务启动以来", `收下 ${num(status.accepted)} 条，待写入 ${num(status.waiting)} 条`],
          ["没有计入", refused.length ? refused.map(([why, n]) => `${REFUSED[why] ?? why} ${num(n)}`).join("；") : "无"],
        ]} />
        <div className="space-y-3 text-[13px] leading-relaxed text-ink-2">
          <p>只统计浏览器里的阅读：程序、爬虫、本站自己的检查，和表达了“不追踪”的浏览器都不计。读者数按每天轮换的标识估算，同一人换网络或换浏览器会算作两位，是上限。站内的自动刷新和预加载不算浏览。</p>
          {status.strangers.length > 0 && (
            <div>
              <div className="mb-1 text-[12.5px] font-medium text-ink">被拒的、不认识的客户端（也许有该计入的浏览器）</div>
              <ul className="space-y-1 font-mono text-[11.5px] text-ink-3">
                {status.strangers.slice(0, 5).map((s) => <li key={s.userAgent} className="truncate" title={s.userAgent}>{s.reports} 次 · {s.userAgent}</li>)}
              </ul>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <Button size="sm" disabled={off === null} onClick={toggle}>{off ? "在这个浏览器里恢复计入我的访问" : "在这个浏览器里不计入我的访问"}</Button>
            <a href="/privacy" className="text-[12.5px] text-ink-3 hover:text-ink">隐私说明</a>
          </div>
        </div>
      </div>
    </details>
  );
}
