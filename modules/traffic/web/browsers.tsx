import { useState } from "react";
import { num, pct } from "@aihot/web/features/admin/format";
import { Card, Empty, Stat, TableKey, TableScroll } from "@aihot/web/features/admin/ui";
import type { TrafficBrowsers } from "../types.ts";
import { Bars } from "./charts.tsx";
import { dayLabel } from "./show.ts";

type Views = { key: string; label: string; pv: number };

function Share({ views, total }: { views: number; total: number }) {
  const share = total ? views / total : 0;
  return (
    <span className="flex items-center justify-end gap-2">
      <span aria-hidden className="hidden h-1.5 w-16 overflow-hidden rounded-full bg-bg-sunk sm:block">
        <span className="block h-full rounded-full bg-accent/75 origin-left transition-transform duration-(--motion-change)" style={{ transform: `scaleX(${share})` }} />
      </span>
      <span className="num w-14 text-right">{pct(share)}</span>
    </span>
  );
}

function ViewList({ rows, total }: { rows: Views[]; total: number }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <>
      <ul className="divide-y divide-line/70 text-[13px]">
        {rows.slice(0, expanded ? rows.length : 8).map((row) => (
          <li key={row.key} className="flex items-center gap-2 py-2.5">
            <span className="min-w-0 flex-1 break-words text-ink-2">{row.label}</span>
            <span className="num font-medium">{num(row.pv)}</span>
            <Share views={row.pv} total={total} />
          </li>
        ))}
      </ul>
      {rows.length > 8 && (
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)} className="min-h-10 text-[13px] font-medium text-accent">
          {expanded ? "收起" : `查看全部 ${rows.length} 项`}
        </button>
      )}
    </>
  );
}

export function BrowserPanel({ data }: { data: TrafficBrowsers }) {
  const [key, select] = useState("");
  const selected = data.browsers.find((b) => b.key === key);
  const name = selected?.label ?? "全部浏览器";
  const views = data.browsers.reduce((n, b) => n + b.pv, 0);
  const readers = data.browsers.reduce((n, b) => n + b.uv, 0);
  const active = data.active.reduce((n, b) => n + b.uv, 0);
  const appViews = data.apps.reduce((n, b) => n + b.pv, 0);
  const versions = selected ? data.versions.filter((v) => v.browser === key) : data.versions;
  const points = new Map(data.days.map((day) => [day, { pv: 0, uv: 0 }]));
  for (const browser of selected ? [selected] : data.browsers) {
    for (const { day, pv, uv } of browser.daily) {
      const point = points.get(day)!;
      point.pv += pv;
      point.uv += uv;
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-1 text-[12.5px] text-ink-3">
        <span>{data.from === data.to ? data.to : `${data.from} 至 ${data.to}`} · 有记录 {data.days.length} 天</span>
        <span>北京时间 {data.updated} 更新 · 页面可见时每 30 秒刷新</span>
      </div>
      <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
        <Stat label="近 15 分钟活跃读者" value={num(active)} hint="打开页面或上报阅读时长" />
        <Stat label="浏览量" value={num(views)} hint={`${data.browsers.length} 类浏览器`} />
        <Stat label="读者" value={num(readers)} hint="每日去重，跨天相加" />
        <Stat label="App 内浏览占比" value={views ? pct(appViews / views) : "—"} hint={`已识别 ${num(appViews)} 次浏览`} />
      </div>
      {data.active.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-1 text-[13px] text-ink-2">
          <span className="flex items-center gap-1.5 font-medium"><span className="size-2 rounded-full bg-ok" />近 15 分钟</span>
          {data.active.map((b) => <span key={b.key}>{b.label} <strong className="num font-semibold text-ink">{num(b.uv)}</strong> 人</span>)}
        </div>
      )}
      {!views ? <Card><Empty>所选时段暂无浏览器数据</Empty></Card> : (
        <>
          <div className="grid items-start gap-3 lg:grid-cols-2">
            <Card title="浏览器分布" right={<button type="button" aria-pressed={!selected} onClick={() => select("")}
              className={selected ? "text-accent hover:underline" : "text-ink-3"}>全部浏览器</button>}>
              <p className="mb-2 text-[12.5px] leading-relaxed text-ink-3">选择浏览器查看趋势和主版本。App 内打开的页面也会计入对应浏览器。</p>
              <TableScroll>
                <table className="w-full text-right text-[13px]">
                  <thead className="text-[12px] text-ink-4">
                    <tr><th className="py-1.5 text-left font-normal"><TableKey>浏览器</TableKey></th><th className="font-normal">读者</th><th className="font-normal">浏览量</th><th className="font-normal">浏览占比</th></tr>
                  </thead>
                  <tbody className="divide-y divide-line/70">
                    {data.browsers.map((b) => (
                      <tr key={b.key} className={selected === b ? "bg-accent-soft text-accent max-lg:[--admin-table-key-bg:var(--accent-soft)]" : "text-ink-2"}>
                        <th scope="row" className="text-left font-medium">
                          <TableKey>
                            <button type="button" aria-pressed={selected === b} onClick={() => select(selected === b ? "" : b.key)}
                              className="min-h-11 w-full pr-1 text-left text-accent hover:underline">{b.label}</button>
                          </TableKey>
                        </th>
                        <td className="num pl-1">{num(b.uv)}</td>
                        <td className="num pl-1 font-medium">{num(b.pv)}</td>
                        <td><Share views={b.pv} total={views} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableScroll>
            </Card>
            <div className="min-w-0 space-y-3">
              {data.days.length > 1 && (
                <Card title={`${name} · 每日趋势`}>
                  <div className="mb-2 flex flex-wrap gap-x-3 gap-y-1 text-[12.5px] text-ink-3">
                    <span className="inline-flex items-center gap-1.5"><span className="size-2 rounded-full bg-accent/75" />浏览量 {num(selected?.pv ?? views)}</span>
                    <span className="inline-flex items-center gap-1.5"><span className="h-0.5 w-3 bg-ink/50" />读者 {num(selected?.uv ?? readers)}</span>
                    <span>仅展示有记录的日期</span>
                  </div>
                  <Bars key={`${name}-${data.updated}`} name={`${name}每日浏览量与读者`} bars={[...points].map(([day, d]) => ({
                    label: day.slice(5), value: d.pv, readers: d.uv, hint: `${dayLabel(day)} · 浏览 ${num(d.pv)}，读者 ${num(d.uv)}`,
                  }))} />
                </Card>
              )}
              <Card title="App 内置浏览器" right={<span>全站浏览占比</span>}>
                <p className="text-[12.5px] leading-relaxed text-ink-3">按打开页面的 App 统计。微信中打开的页面可能同时被识别为 Chrome 或内置浏览器，两处数据有重叠。</p>
                {data.apps.length ? <ViewList rows={data.apps} total={views} /> : <Empty>暂无可识别的 App 内浏览</Empty>}
              </Card>
            </div>
          </div>
          <Card title={`${name} · 主版本`} right={<span>浏览量及占比</span>}>
            {versions.length ? <ViewList key={name} rows={versions} total={selected?.pv ?? views} /> : <Empty>暂无版本记录</Empty>}
          </Card>
        </>
      )}
    </div>
  );
}
