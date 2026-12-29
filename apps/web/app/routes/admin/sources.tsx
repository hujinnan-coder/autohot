import { SITE } from "@aihot/site";
import { Form, Link, useNavigate, useSearchParams } from "react-router";
import type { Route } from "./+types/sources";
import { useState } from "react";
import { useAdminAction } from "../../features/admin/action";
import type { AdminSources, InitialSourceScope } from "@aihot/contracts/admin";
import { SELECTION } from "@aihot/industry/selection";
import { adminGet } from "../../lib/admin.server";
import { num } from "../../features/admin/format";
import { HEALTH_LABEL, KIND_LABEL, MODE_LABEL, TIER_HINT, TIER_LABEL } from "../../features/admin/labels";
import { AdminPage, Badge, Button, ButtonLink, Card, DataTable, Dot, FilterChips, healthTone, Input, Pager, Select, Stat, Time } from "../../features/admin/ui";



export async function loader({ request }: Route.LoaderArgs) {
  const url = new URL(request.url);
  return adminGet<AdminSources>(request, `/api/admin/sources${url.search}`);
}

export const meta: Route.MetaFunction = () => [{ title: `信源 · ${SITE.name} 后台` }];

export default function Sources({ loaderData }: Route.ComponentProps) {
  const { rows, totals, page, useLabels, preview } = loaderData;
  const [sp] = useSearchParams();
  const navigate = useNavigate();
  const pick = (param: string, value: string) => {
    const next = new URLSearchParams(sp);
    if (value) next.set(param, value);
    else next.delete(param);
    next.delete("page");
    navigate(`?${next}`, { preventScrollReset: true });
  };
  return (
    <AdminPage
      title="信源"
      subtitle="列表按健康度排序：失败的在最前。点进详情可以预览抓取、手动采集、调整频率与参与方式。"
      actions={<ButtonLink to="/admin/sources/new" tone="primary">新建信源</ButtonLink>}
    >
      {preview && (
        <Card title={!preview.collecting && !preview.models ? "本地预览 · 自动采集和模型调用已关闭" : preview.collecting ? "模型调用已关闭" : "自动采集已关闭"} className="mb-5">
          <div className="space-y-2 text-[14px] leading-relaxed text-ink-2">
            <p>已启用 {num(totals.enabled)} 个信源。其中 {num(preview.pending)} 个待首次采集，最多回填 {num(preview.articles)} 条。公众号和外部上报另计。</p>
            <p>{preview.monthlyCNY == null ? "尚未设置月度费用上限。" : `月度费用上限为 ¥${num(preview.monthlyCNY, 2)}。`}请先核对范围和预算，点击信源名称可暂停或恢复。</p>
            <div className="flex flex-wrap gap-2">
              <ButtonLink to="/admin/sources?enabled=true">查看已启用信源</ButtonLink>
              <ButtonLink to="/admin/costs">核对预算</ButtonLink>
            </div>
            {preview.scope && <SourcePicker key={preview.scope.version} scope={preview.scope} />}
            <details className="break-words">
              <summary className="cursor-pointer text-accent">如何开启服务</summary>
              <p>在服务器的 .env 中按需设置以下选项，保存后重建对应服务。</p>
              {!preview.collecting && <p>自动采集 <code>COLLECT_ENABLED=true</code>，将访问已启用的信源，部分渠道可能收费。</p>}
              {!preview.models && <p>配置模型密钥后设置 <code>MODEL_CALLS_ENABLED=true</code>，处理积压内容也会产生费用。</p>}
            </details>
          </div>
        </Card>
      )}
      <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="全部" value={num(totals.total)} />
        <Stat label="启用" value={num(totals.enabled)} />
        <Stat label="失败" value={num(totals.failing)} tone={totals.failing ? "bad" : "ok"} />
        <Stat label="不稳定" value={num(totals.degraded)} tone={totals.degraded ? "warn" : undefined} />
      </div>
      <Card pad={false}>
        <div className="flex flex-col gap-3 border-b border-line p-3 lg:flex-row lg:items-center lg:justify-between">
          <Form method="get" className="flex w-full max-w-md gap-2" preventScrollReset>
            {["kind", "health", "mode", "use", "enabled"].map((k) => sp.get(k) && <input key={k} type="hidden" name={k} value={sp.get(k)!} />)}
            <Input name="q" defaultValue={sp.get("q") ?? ""} placeholder="名称、ID 或地址" aria-label="搜索信源" />
          </Form>
          <div className="flex flex-wrap items-center gap-3">
            <FilterChips param="health" options={[{ value: "", label: "全部" }, { value: "failing", label: "失败" }, { value: "degraded", label: "不稳定" }, { value: "paused", label: "暂停" }]} />
            <Select aria-label="启用状态" className="!w-auto" value={sp.get("enabled") ?? ""} onChange={(e) => pick("enabled", e.target.value)}>
              <option value="">全部状态</option>
              <option value="true">已启用</option>
              <option value="false">已暂停</option>
            </Select>
            <Select aria-label="类型" className="!w-auto" value={sp.get("kind") ?? ""} onChange={(e) => pick("kind", e.target.value)}>
              <option value="">全部类型</option>
              {Object.entries(KIND_LABEL).map(([k, v]) => (
                <option key={k} value={k}>{v}</option>
              ))}
            </Select>
            {Object.keys(useLabels).length > 0 && (
              <Select aria-label="用途" className="!w-auto" value={sp.get("use") ?? ""} onChange={(e) => pick("use", e.target.value)}>
                <option value="">全部用途</option>
                {Object.entries(useLabels).map(([k, v]) => (
                  <option key={k} value={k}>{v}</option>
                ))}
              </Select>
            )}
          </div>
        </div>
        <DataTable
          rows={rows}
          rowKey={(r) => r.id}
          onRowClick={(r) => navigate(`/admin/sources/${encodeURIComponent(r.id)}`)}
          columns={[
            {
              key: "name",
              label: "信源",
              render: (r) => (
                <div className="lg:min-w-[220px]">
                  <Link to={`/admin/sources/${encodeURIComponent(r.id)}`} className="font-medium text-ink hover:text-accent" onClick={(e) => e.stopPropagation()}>
                    {r.name}
                  </Link>
                  <div className="font-mono text-[11.5px] text-ink-4">{r.id}</div>
                  {r.health === "failing" && r.last_error && <div className="mt-1 line-clamp-1 text-[12px] text-hot">{r.last_error}</div>}
                </div>
              ),
            },
            { key: "kind", label: "类型", render: (r) => <Badge>{KIND_LABEL[r.kind] ?? r.kind}</Badge> },
            {
              key: "mode",
              label: "参与",
              render: (r) => (
                <div className="flex gap-1">
                  <Badge tone={r.participation_mode === "editorial" ? "accent" : "muted"}>{MODE_LABEL[r.participation_mode] ?? r.participation_mode}</Badge>
                  {r.uses.map((u) => <Badge key={u} tone="info">{useLabels[u] ?? u}</Badge>)}
                  <Badge tone="info" title={TIER_HINT[r.tier]}>{TIER_LABEL[r.tier] ?? r.tier}</Badge>
                  {r.selection_class && <Badge tone="muted">{SELECTION.classes[r.selection_class]?.label ?? r.selection_class}</Badge>}
                  {r.first_party && <Badge tone="ok">一手</Badge>}
                </div>
              ),
            },
            {
              key: "health",
              label: "健康",
              render: (r) => (
                <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                  <Dot tone={r.enabled ? healthTone(r.health) : "muted"} />
                  {r.enabled ? HEALTH_LABEL[r.health] ?? r.health : "已暂停"}
                  {r.fail_count > 0 && <span className="num text-[11.5px] text-ink-4">×{r.fail_count}</span>}
                </span>
              ),
            },
            { key: "ok", label: "上次成功", render: (r) => <Time at={r.last_ok_at} /> },
            { key: "interval", label: "频率", align: "right", render: (r) => `${r.interval_minutes} 分` },
            { key: "items", label: "7 天条目", align: "right", render: (r) => num(r.items_7d) },
            { key: "sel", label: "30 天精选", align: "right", render: (r) => num(r.selected_30d) },
          ]}
        />
      </Card>
      <Pager page={page} hasMore={rows.length === 100} totalPages={Math.max(1, Math.ceil(totals.total / 100))} />
    </AdminPage>
  );
}

function SourcePicker({ scope }: { scope: InitialSourceScope }) {
  const [query, setQuery] = useState("");
  const [ids, setIds] = useState<string[]>([]);
  const [open, setOpen] = useState(false);
  const { busy, run } = useAdminAction();
  const selected = scope.choices.filter(s => ids.includes(s.id));
  const remaining = scope.choices.length - selected.length;
  const matches = scope.choices.filter(s => (s.name + " " + s.id).toLowerCase().includes(query.trim().toLowerCase()));
  const apply = (undo: boolean) => run("POST", "/api/admin/sources/initial-scope", {
    version: scope.version, ...(undo ? { undo: true } : { keep: ids }),
  }, { success: undo ? "已恢复原名单" : "已保存范围，自动采集仍然关闭", onConflict: "refresh" });
  if (!open) return (
    <div className="flex flex-wrap gap-2">
      {scope.choices.length > 1 && <Button onClick={() => setOpen(true)} disabled={busy}>先试几个信源</Button>}
      {scope.restorable > 0 && <Button onClick={() => apply(true)} busy={busy}>撤销上次调整，恢复 {scope.restorable} 个</Button>}
    </div>
  );
  return (
    <div className="space-y-3 rounded-control bg-bg-sunk p-3">
      <Input aria-label="查找要保留的信源" placeholder="输入信源名称或 ID" value={query} onChange={e => setQuery(e.target.value)} />
      <div className="max-h-48 overflow-auto">
        {matches.length === 0 && <p>没有匹配的信源，换个词试试。</p>}
        {matches.map(s => (
          <label className="flex min-h-11 cursor-pointer items-center gap-2" key={s.id}>
            <input type="checkbox" checked={ids.includes(s.id)} disabled={busy}
              onChange={e => setIds(e.target.checked ? [...ids, s.id] : ids.filter(id => id !== s.id))} />
            <span className="[overflow-wrap:anywhere]">{s.name}</span>
          </label>
        ))}
      </div>
      {selected.length > 0 && <>
        <p className="max-h-32 overflow-auto [overflow-wrap:anywhere]">保留 {selected.map(s => s.name).join("、")}</p>
        <p>首次最多回填 {num(selected.reduce((n, s) => n + (s.limit ?? 0), 0))} 条，公众号和外部上报另计。其余 {remaining} 个会暂停。保存后仍不开启自动采集。</p>
      </>}
      <div className="flex flex-wrap gap-2">
        <Button disabled={!selected.length || !remaining} busy={busy} tone="primary" onClick={() => apply(false)}>仅保留选中的 {selected.length} 个</Button>
        <Button disabled={busy} onClick={() => { setOpen(false); setIds([]); setQuery(""); }}>取消</Button>
      </div>
    </div>
  );
}
