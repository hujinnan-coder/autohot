import { SITE } from "@aihot/site";
import { Form, Link, useNavigate, useSearchParams } from "react-router";
import type { Route } from "./+types/content";
import { DailyGaps } from "../../features/admin/DailyGaps";
import type { AdminContentRow, AdminContentSearch, AdminFigureReview, DailyGapReview } from "@aihot/contracts/admin";
import { FigureChecks } from "../../features/admin/FigureChecks";
import { adminGet } from "../../lib/admin.server";
import { PROCESSING_LABEL, VISIBILITY_LABEL } from "../../features/admin/labels";
import { AdminPage, Badge, Button, Card, DataTable, Empty, Input, Time } from "../../features/admin/ui";

export async function loader({ request }: Route.LoaderArgs) {
  const params = new URL(request.url).searchParams;
  const q = params.get("q")?.trim() ?? "";
  if (!q && params.get("review") === "gaps") {
    const date = params.get("date");
    const gaps = await adminGet<DailyGapReview>(request, "/api/admin/daily-gaps" + (date ? "?" + new URLSearchParams({ date }) : ""));
    return { q, gaps, review: null, rows: [] as AdminContentRow[] };
  }
  if (!q) return { q, gaps: null, rows: [] as AdminContentRow[], review: await adminGet<AdminFigureReview>(request, "/api/admin/figure-review") };
  const { rows } = await adminGet<AdminContentSearch>(request, `/api/admin/content?q=${encodeURIComponent(q)}`);
  return { q, gaps: null, rows, review: null };
}

export const meta: Route.MetaFunction = () => [{ title: `内容诊断 · ${SITE.name} 后台` }];

function FigureList({ items }: { items: AdminFigureReview["items"] }) {
  return (
    <ul className="divide-y divide-line">
      {items.map(item => (
        <li key={item.id} className="space-y-3 py-4">
          <Link className="block break-words text-[14px] font-medium text-ink hover:text-accent" to={`/admin/content/${item.id}`}>
            {item.title} <span className="text-[12px] font-normal text-ink-3">{item.source}</span>
          </Link>
          <FigureChecks issues={item.issues} />
          <Link to={`/admin/content/${item.id}`} className="inline-block text-[13px] text-accent">打开详情核对</Link>
        </li>
      ))}
    </ul>
  );
}

export default function Content({ loaderData }: Route.ComponentProps) {
  const { q, rows, review, gaps } = loaderData;
  const compare: AdminFigureReview["items"] = [];
  const missing: AdminFigureReview["items"] = [];
  for (const item of review?.items ?? []) {
    if (item.issues.some(i => i.original)) compare.push(item);
    else missing.push(item);
  }
  const [sp] = useSearchParams();
  const navigate = useNavigate();
  return (
    <AdminPage title="内容诊断" subtitle="按 ID、原文链接或标题找到任何一条内容，看它从信源到公开出口的完整链路；下架、仅摘要、人工修正和重处理都在详情页。">
      <Form method="get" className="mb-5 flex max-w-2xl gap-2">
        <Input name="q" defaultValue={sp.get("q") ?? ""} placeholder="内容 ID、URL 或标题关键词" aria-label="搜索内容" autoFocus={!gaps} />
        <Button type="submit" tone="primary">查找</Button>
      </Form>
      <nav className="mb-4 flex gap-4 text-[14px]" aria-label="编辑复盘">
        <Link className="text-ink-3 aria-[current=page]:font-semibold aria-[current=page]:text-accent" aria-current={review ? "page" : undefined} to="/admin/content">核对数字</Link>
        <Link className="text-ink-3 aria-[current=page]:font-semibold aria-[current=page]:text-accent" aria-current={gaps ? "page" : undefined} to="/admin/content?review=gaps">日报补漏</Link>
      </nav>
      {gaps && <DailyGaps data={gaps} />}
      {q && (
        <Card pad={false} title={`“${q}” 的结果`} right={<span>{rows.length === 50 ? "仅显示最近 50 条" : `${rows.length} 条`}</span>}>
          <DataTable
            rows={rows}
            rowKey={(r) => r.id}
            onRowClick={(r) => navigate(`/admin/content/${r.id}`)}
            empty="没有找到。URL 会先规范化再比对；标题支持中英文片段。"
            columns={[
              {
                key: "t",
                label: "标题",
                render: (r) => (
                  <div className="lg:min-w-[320px]">
                    <Link to={`/admin/content/${r.id}`} className="font-medium text-ink hover:text-accent" onClick={(e) => e.stopPropagation()}>{r.title}</Link>
                    <div className="font-mono text-[11.5px] text-ink-4">{r.id}</div>
                  </div>
                ),
              },
              { key: "src", label: "信源", render: (r) => <span className="whitespace-nowrap">{r.source}</span> },
              {
                key: "st",
                label: "状态",
                render: (r) => (
                  <span className="flex flex-wrap gap-1">
                    {r.selected && <Badge tone="accent">精选</Badge>}
                    {r.visibility && <Badge tone={r.visibility === "public" ? "muted" : "warn"}>{VISIBILITY_LABEL[r.visibility] ?? r.visibility}</Badge>}
                    {!r.visibility && <Badge>{PROCESSING_LABEL[r.processing_state] ?? r.processing_state}</Badge>}
                  </span>
                ),
              },
              { key: "sc", label: "分数", align: "right", render: (r) => r.score ?? "—" },
              { key: "d", label: "发现", render: (r) => <Time at={r.discovered_at} /> },
            ]}
          />
        </Card>
      )}
      {review && (
        <Card title="精选数字核对" right={<span>近 24 小时 · {review.items.length} 篇待核对</span>}>
          <p className="text-[13px] text-ink-3">已检查 {review.checked} 篇精选。以下差异仅供核实，图片和表格可能包含补充信息。确认有误后，可在详情页人工修正。</p>
          {!review.items.length && <Empty>当前没有需要核对的数字。</Empty>}
          {!!compare.length && <FigureList items={compare} />}
          {!!missing.length && (
            <details className="mt-4 border-t border-line pt-3">
              <summary className="cursor-pointer text-[13px] text-ink-2">文字材料不足 · {missing.length} 篇需查看原文或配图</summary>
              <FigureList items={missing} />
            </details>
          )}
        </Card>
      )}
    </AdminPage>
  );
}
