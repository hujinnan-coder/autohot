import { useState } from "react";
import { Form, Link } from "react-router";
import { GAP_LABELS, type DailyGapReview, type GapLabel } from "@aihot/contracts/admin";
import { useAdminAction } from "./action";
import { Badge, Button, Card, Empty, Select } from "./ui";

function Decision({ item, date }: { item: DailyGapReview["items"][number]; date: string }) {
  const { run, busy } = useAdminAction();
  const [label, setLabel] = useState<GapLabel>(item.label);
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2">
      <div>
        <Select aria-label={`复盘结论 · ${item.title}`} disabled={busy} value={label} onChange={e => setLabel(e.target.value as GapLabel)}>
          {GAP_LABELS.map(name => <option key={name}>{name}</option>)}
        </Select>
      </div>
      <Button disabled={item.label === label} busy={busy} onClick={() => void run("POST", "/api/admin/daily-gaps", {
        date, story: item.story, version: item.version, label,
      }, { success: "已记录复盘结论", onConflict: "refresh" })}>记录结论</Button>
    </div>
  );
}

export function DailyGaps({ data }: { data: DailyGapReview }) {
  const { editions, date, items } = data;
  const pending = items.filter(i => i.label === GAP_LABELS[0]).length;
  return (
    <Card title="日报补漏复盘" right={<span>{pending} 件待核实 · 共 {items.length} 件</span>}>
      {date && <Form method="get" className="mb-4 flex flex-wrap items-center gap-2">
        <input type="hidden" name="review" value="gaps" />
        <div>
          <Select key={date} aria-label="日报日期" defaultValue={date} name="date">
            {editions.map(key => <option key={key}>{key}</option>)}
          </Select>
        </div>
        <Button type="submit">查看该期</Button>
        <Link className="text-[13px] text-accent" to={`/daily/${date}`}>对照日报 ↗</Link>
      </Form>}
      <p className="text-[13px] text-ink-3">
        最近 21 期内，每期列出至少 3 方参与、截至截稿无精选且本期未收录的事件。同一供稿方只计一次，按当前可用记录复盘。优先核对召回、监管调查和停产线索。记录结论不会改动精选或日报。
      </p>
      {!items.length && <Empty>{date ? "这期没有符合条件的事件。" : "暂无可复盘的日报。"}</Empty>}
      <ul className="divide-y divide-line">
        {items.map(item => (
          <li key={item.story} className="py-4">
            <div className="mb-2 flex flex-wrap items-center gap-2 text-[12px] text-ink-3">
              {item.focus && <Badge tone="warn">{item.focus}</Badge>}
              <span>{item.participants} 方参与</span>
              <Badge tone={item.version ? "accent" : "muted"}>{item.label}</Badge>
            </div>
            <h3 className="break-words text-[15px] font-semibold">{item.title}</h3>
            {item.reports.map(r => (
              <Link key={r.id} className="mt-1.5 block break-words text-[13px] text-ink-2 hover:text-accent" to={`/admin/content/${r.id}`}>
                <span className="mr-2 text-ink-4">{r.source}</span>{r.title}
              </Link>
            ))}
            {date && <Decision key={`${date}-${item.version}`} item={item} date={date} />}
          </li>
        ))}
      </ul>
    </Card>
  );
}
