import { useState } from "react";
import { addDays } from "@aihot/contracts/time";
import { Card, DataTable } from "@aihot/web/features/admin/ui";
import { num } from "@aihot/web/features/admin/format";
import type { McpUsage } from "../types.ts";

type Answer = McpUsage["rows"][number];

const CHANNELS: Record<string, string> = {
  glama: "Glama", mcptry: "MCPtry", github: "GitHub", pages: "GitHub Pages", mcp: "MCP", unknown: "未知渠道",
};
const SIGNALS: Record<string, string> = {
  referrer: "引荐域名", tag: "渠道标记", mcp: "MCP 链接", agent: "客户端自报", unknown: "无来源线索",
  conflict: "来源冲突", qa: "质检", probe: "显式探测",
};
const OPERATIONS: Record<string, string> = {
  ping: "心跳", initialize: "初始化", initialized: "初始化通知", discover: "工具发现",
  call: "调用请求", get: "GET", delete: "DELETE", options: "预检", other: "其他请求",
};
const OUTCOMES: Record<string, string> = {
  success: "执行成功", tool_error: "工具报错", exception: "执行异常", unfinished: "结果未确认",
  rejected: "调用被拒", http_error: "HTTP 错误", answered: "已应答",
};
const TOOLS: Record<string, string> = {
  latest: "最新资讯", search: "检索", hot: "热点榜", story: "事件时间线", daily: "日报",
  weekly: "周报", monthly: "月报", module: "模块工具", none: "—",
};

function hits(rows: Answer[]) {
  return rows.reduce((n, r) => n + r.hits, 0);
}

function Breakdown({ title, rows, unit = "次应答" }: { title: string; rows: Answer[]; unit?: string }) {
  const [show, setShow] = useState(false);
  if (!rows.length) return null;
  return (
    <details className="border-t border-line" onToggle={(e) => setShow(e.currentTarget.open)}>
      <summary className="cursor-pointer py-3 text-[13px] font-medium text-ink">{title} · {num(hits(rows))} {unit}</summary>
      {show && (
        <div className="max-h-80 overflow-auto">
          <DataTable dense rows={rows} columns={[
            { key: "operation", label: "请求", render: r => OPERATIONS[r.operation] ?? "其他请求" },
            { key: "tool", label: "工具", render: r => TOOLS[r.tool] ?? "未知" },
            { key: "outcome", label: "结果", render: r => OUTCOMES[r.outcome] ?? "未知" },
            { key: "channel", label: "渠道", render: r => CHANNELS[r.channel] ?? "未知渠道" },
            { key: "signal", label: "来源线索", render: r => SIGNALS[r.signal] ?? "未知" },
            { key: "hits", label: "次数", align: "right", render: r => num(r.hits) },
          ]} rowKey={r => [r.operation, r.tool, r.outcome, r.channel, r.signal].join("/")} />
        </div>
      )}
    </details>
  );
}

export function McpPanel({ data, to }: { data: McpUsage; to: string }) {
  const yesterday = addDays(to, -1);
  const rows = data.rows.filter(r => r.signal !== "qa" && r.signal !== "probe");
  const calls = rows.filter(r => r.operation === "call");
  const success = hits(calls.filter(r => r.outcome === "success"));
  const errors = hits(calls.filter(r => r.outcome === "tool_error" || r.outcome === "exception"));
  const unfinished = hits(calls.filter(r => r.outcome === "unfinished"));
  const figures = [
    ["心跳请求", hits(rows.filter(r => r.operation === "ping"))],
    ["工具发现请求", hits(rows.filter(r => r.operation === "discover"))],
    ["调用请求", hits(calls)],
    ["进入工具执行", success + errors + unfinished],
    ["执行成功", success],
    ["执行出错", errors],
  ] as const;
  return (
    <Card title="MCP 请求与站内引荐" right={<span>近 {num(data.days)} 天</span>}>
      <p className="text-[12.5px] leading-relaxed text-ink-3">
        HTTP 应答中已分类 {num(data.accounted)} 次，无法细分 {num(data.unclassified)} 次。下列指标已剔除质检和显式健康检查。自动化程序也能执行工具。
      </p>
      {data.accounted > 0 ? (
        <>
          <dl className="my-3 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
            {figures.map(([label, value]) => (
              <div key={label} className="min-w-0 rounded-control bg-bg-sunk p-3">
                <dt className="text-[12.5px] text-ink-3">{label}</dt>
                <dd className="num mt-1 break-all text-[18px] font-semibold text-ink">{num(value)}</dd>
              </div>
            ))}
          </dl>
          <p className="mb-2 text-[12.5px] leading-relaxed text-ink-3">
            调用请求含执行前拒绝。进入执行后有 {num(unfinished)} 次结果未确认。仅收到 HTTP 应答无法判断工具成功。
          </p>
          <Breakdown title="请求明细（剔除质检与显式探测）" rows={rows} />
          <Breakdown title="质检明细" rows={data.rows.filter(r => r.signal === "qa")} />
          <Breakdown title="显式探测明细（健康检查）" rows={data.rows.filter(r => r.signal === "probe")} />
        </>
      ) : <p className="py-3 text-[13px] text-ink-3">暂无可细分的 MCP 应答</p>}

      {data.interrupted?.length ? (
        <>
          <p className="my-2 text-[12.5px] text-ink-3">另有 {num(hits(data.interrupted))} 次已执行的请求在应答完成前断开，未计入上方数字。下表显示断开时的状态，含质检和显式探测。</p>
          <Breakdown title="应答前断连" rows={data.interrupted} unit="次断连" />
        </>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
        <h3 className="text-[13px] font-semibold text-ink">浏览器落地与阅读</h3>
        <span className="text-[12.5px] text-ink-3">有归因汇总 {num(data.landingDays)} / {num(data.days)} 天</span>
      </div>
      {data.landings.length ? (
        <div className="mt-2 overflow-x-auto" tabIndex={0}>
          <table className="w-full whitespace-nowrap text-right text-[13px]">
            <thead className="text-[12px] text-ink-3">
              <tr><th className="py-2 text-left">渠道与线索</th><th>落地 PV</th><th>首访</th><th>阅读</th><th>点外链</th></tr>
            </thead>
            <tbody className="divide-y divide-line/70">
              {data.landings.map(r => (
                <tr key={r.channel + "/" + r.signal}>
                  <th scope="row" className="py-2 pr-2 text-left font-medium">
                    {CHANNELS[r.channel] ?? "未知渠道"}
                    <span className="block text-[12px] font-normal text-ink-3 sm:ml-2 sm:inline">{SIGNALS[r.signal] ?? "未知"}</span>
                  </th>
                  {[r.pv, r.first, r.engaged, r.outbound].map((v, i) => <td key={i} className="num pl-2">{num(v)}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <p className="mt-2 text-[13px] text-ink-3">{data.landingDays ? "已有汇总中未识别到分发渠道落地" : "暂无站内归因汇总"}</p>}
      <p className="mt-2 text-[12.5px] leading-relaxed text-ink-3">
        落地按浏览次数统计，通常每 15 分钟汇总一次。首访、阅读、点外链按当日首次浏览的渠道计人日。阅读指当日浏览至少两个不同页面、累计停留至少 10 秒或点击外链。
        引荐域名由请求提供，渠道标记、MCP 链接和客户端自报仅供参考。来源冲突的落地按引荐域名列示。无法把站内读者与某次工具调用逐一对应。
      </p>
      {data.visits?.length ? (
        <section className="mt-4 border-t border-line pt-3">
          <h3 className="text-[13px] font-semibold text-ink">落地后的阅读行为</h3>
          <div className="mt-2 overflow-x-auto" tabIndex={0}>
            <table className="w-full whitespace-nowrap text-right text-[13px]">
              <thead className="text-[12px] text-ink-3">
                <tr><th className="text-left">渠道与线索</th><th>落地</th><th>停留 ≥10 秒</th><th>续读</th><th>点外链</th></tr>
              </thead>
              <tbody className="divide-y divide-line/70">
                {data.visits.map(r => (
                  <tr key={r.channel + "/" + r.signal + "/" + r.filtered}>
                    <th scope="row" className="py-2 pr-2 text-left font-medium">
                      {CHANNELS[r.channel] ?? "未知渠道"}
                      <span className="block text-[12px] font-normal text-ink-3">{SIGNALS[r.signal] ?? "未知"}{r.filtered && " · 已过滤"}</span>
                    </th>
                    {[r.arrivals, r.tenSeconds, r.continued, r.outbound].map((v, i) => <td key={i} className="num pl-2">{num(v)}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-[12.5px] leading-relaxed text-ink-3">
            按有记录的落地次数统计。停留和外链只看落地页。续读指同次访问中，下一次浏览在 30 分钟内从站内进入另一页面。三项可以重叠。
            已过滤的落地仅用于核查渠道，可能来自自动程序，不计入上方落地和读者。
          </p>
        </section>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-line pt-3 text-[13px]">
        <span>导出截至 {yesterday} 的完整自然日（JSON）</span>
        {[7, 14, 30].map(days => (
          <a className="underline underline-offset-2" key={days} href={`/api/admin/traffic/api?days=${days}&to=${yesterday}`}
            download={`traffic-${yesterday}-${days}d.json`}>{days} 天</a>
        ))}
      </div>
    </Card>
  );
}
