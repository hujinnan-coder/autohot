import { SITE } from "@aihot/site";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { beijingDate, beijingTime } from "@aihot/contracts/time";
import { CATEGORY_KEYS, CATEGORY_LABELS } from "@aihot/contracts/taxonomy";
import type { Route } from "./+types/content-item";
import type { AdminContentChain, AdminMergeOptions, AdminMergeStory, AdminPresentationRefresh } from "@aihot/contracts/admin";
import { FigureChecks } from "../../features/admin/FigureChecks";
import { adminGet } from "../../lib/admin.server";
import { useAdminAction } from "../../features/admin/action";
import { bj, money } from "../../features/admin/format";
import { BODY_STATUS_LABEL, DELIVERY_STATUS_LABEL, KIND_LABEL, MODE_LABEL, PROCESSING_LABEL, RECEIPT_STATUS_LABEL, RELEVANCE_LABEL, VISIBILITY_LABEL } from "../../features/admin/labels";
import { AdminPage, AuditAction, AuditActor, Badge, Button, Card, Empty, Field, Input, Json, KV, ReasonDialog, Select, Textarea } from "../../features/admin/ui";


export async function loader({ request, params }: Route.LoaderArgs) {
  return adminGet<AdminContentChain>(request, `/api/admin/content/${encodeURIComponent(params.id)}`);
}

export const meta: Route.MetaFunction = ({ loaderData }) => [{ title: `${loaderData?.publication?.title ?? loaderData?.article.title ?? "内容"} · ${SITE.name} 后台` }];

function Step({ title, meta, children, tone = "accent", last }: { title: ReactNode; meta?: ReactNode; children: ReactNode; tone?: "accent" | "muted" | "bad"; last?: boolean }) {
  const dot = tone === "bad" ? "bg-hot" : tone === "muted" ? "bg-ink-4" : "bg-accent";
  return (
    <li className="relative pl-7">
      {!last && <span className="absolute left-[7px] top-4 h-full w-px bg-line-strong" aria-hidden />}
      <span className={`absolute left-[3px] top-[7px] size-[9px] rounded-full ring-4 ring-bg ${dot}`} aria-hidden />
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h3 className="text-[13.5px] font-semibold text-ink">{title}</h3>
        {meta && <div className="text-[12px] text-ink-4">{meta}</div>}
      </div>
      <div className="mt-2 pb-6 text-[13px] text-ink-2">{children}</div>
    </li>
  );
}

type Dialog = null | "visibility" | "seo" | "override" | "analyze" | "extract" | "presentation" | "group" | "detach" | "merge";

export default function ContentItem({ loaderData }: Route.ComponentProps) {
  const c = loaderData;
  const a = c.article;
  const p = c.publication;
  const { run, pending } = useAdminAction();
  const [dialog, setDialog] = useState<Dialog>(null);
  const [presentation, setPresentation] = useState<AdminPresentationRefresh | null>(null);
  const [visibility, setVisibility] = useState<string>(p?.visibility ?? "public");
  const [fields, setFields] = useState({ title: "", summary: "", reason: "", category: "", tags: "", scoreMode: "", score: "", selected: "", silent: "" });
  const [publicCorrection, setPublicCorrection] = useState("");
  const version = c.override?.version ?? 0;
  const base = `/api/admin/content/${encodeURIComponent(a.id)}`;
  const story = c.membership[0];
  const title = p?.title ?? a.title;

  const openOverride = () => {
    setPublicCorrection("");
    const f = (c.override?.fields ?? {}) as Record<string, unknown>;
    setFields({
      title: String(f.title ?? ""),
      summary: String(f.summary ?? ""),
      reason: String(f.reason ?? ""),
      category: String(f.category ?? ""),
      tags: Array.isArray(f.tags) ? (f.tags as string[]).join(", ") : "",
      scoreMode: f.score === null ? "none" : typeof f.score === "number" ? "value" : "",
      score: typeof f.score === "number" ? String(f.score) : "",
      selected: f.selected === undefined ? "" : String(f.selected),
      silent: f.silent === undefined ? "" : String(f.silent),
    });
    setDialog("override");
  };

  return (
    <AdminPage
      title={<span className="line-clamp-2">{title}</span>}
      subtitle={
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="font-mono text-[12px]">{a.id}</span>
          <span>·</span>
          <Link className="hover:text-accent" to={`/admin/sources/${encodeURIComponent(a.source_id)}`}>{a.source_name}</Link>
          <span>·</span>
          <a className="max-w-[420px] truncate hover:text-accent" href={a.url} target="_blank" rel="noreferrer">{a.url}</a>
          {p?.visibility !== "withdrawn" && p && (
            <>
              <span>·</span>
              <a className="text-accent" href={`/items/${a.id}`} target="_blank" rel="noreferrer">公开页</a>
            </>
          )}
        </span>
      }
      actions={
        <>
          <Button onClick={() => setDialog("visibility")}>公开范围</Button>
          {p && <Button onClick={() => setDialog("seo")}>{p.indexable ? "取消收录" : "标记收录"}</Button>}
          <Button onClick={openOverride}>人工修正</Button>
          <Button onClick={() => { setPresentation(null); setDialog("presentation"); }}>刷新正文展示</Button>
          <Button onClick={() => setDialog("analyze")}>重新评估</Button>
        </>
      }
    >
      <div className="mb-5 flex flex-wrap gap-1.5">
        {p ? <Badge tone={p.visibility === "public" ? "ok" : "warn"}>{VISIBILITY_LABEL[p.visibility] ?? p.visibility}</Badge> : <Badge>未公开</Badge>}
        {p?.selected && <Badge tone="accent">精选</Badge>}
        {p?.eligible === false && <Badge>不进公开面</Badge>}
        {a.backfill && <Badge tone="warn">历史回灌</Badge>}
        <Badge>处理 {PROCESSING_LABEL[a.processing_state] ?? a.processing_state}</Badge>
        {c.override && <Badge tone="info" title={c.override.reason ?? undefined}>有人工设置 v{c.override.version}</Badge>}
      </div>
      {a.processing_error && <div className="mb-5 rounded-card bg-hot-soft px-4 py-3 text-[13px] text-hot ring-1 ring-hot/20">{a.processing_error}</div>}

      {!!c.figureIssues.length && (
        <Card title="精选数字核对" className="mb-5">
          <p className="mb-3 text-[13px] text-ink-3">请结合原文和配图确认。提示不会更改稿件、分数或发布状态。</p>
          <FigureChecks issues={c.figureIssues} />
        </Card>
      )}
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_360px]">
        <Card title="处理链路">
          <ol className="pt-1">
            <Step title="信源" meta={`${KIND_LABEL[a.source_kind] ?? a.source_kind} · ${String(a.tier).replace("_", ".")} · ${MODE_LABEL[a.participation_mode] ?? a.participation_mode}`}>
              <Link className="text-ink hover:text-accent" to={`/admin/sources/${encodeURIComponent(a.source_id)}`}>{a.source_name}</Link>
              <span className="text-ink-4"> · 站内全文 {a.site_fulltext ? "允许" : "不允许"} · 对外全文 {a.syndicate_fulltext ? "允许" : "不允许"}</span>
            </Step>
            <Step title="发现" meta={`${c.discoveries.length} 次`}>
              <ul className="space-y-1">
                {c.discoveries.map((d, i) => (
                  <li key={i} className="flex gap-2">
                    <span className="num text-ink-4">{bj(d.discovered_at, true)}</span>
                    <span>{d.via}</span>
                    {d.source_id !== a.source_id && <span className="text-ink-3">经 {d.source_id}</span>}
                  </li>
                ))}
              </ul>
              <div className="mt-1.5 text-[12px] text-ink-4">
                原文时间 {a.published_at ? bj(a.published_at, true) : "未知"}{a.published_at_claim && !a.published_at ? `（声称 ${a.published_at_claim}，未采信）` : ""} · 时间轴 {bj(a.timeline_at, true)}
              </div>
            </Step>
            <Step title="正文与修订" meta={`第 ${a.revision} 版 · 正文 ${BODY_STATUS_LABEL[a.body_status] ?? a.body_status} · ${a.body_chars ?? 0} 字符`}>
              {c.revisions.length ? (
                <ul className="space-y-1">
                  {c.revisions.map((r) => (
                    <li key={r.revision} className="flex gap-2">
                      <span className="num text-ink-4">v{r.revision}</span>
                      <span className="min-w-0 flex-1 truncate">{r.title}</span>
                      <span className="num shrink-0 text-ink-4">{bj(r.created_at)}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <span className="text-ink-4">只有初始版本</span>
              )}
              <div className="mt-2 flex gap-2">
                <Button size="sm" onClick={() => setDialog("extract")}>重新抽取正文</Button>
              </div>
            </Step>
            <Step title="模型判断" meta={`${c.analyses.length} 次`} tone={c.analyses.length ? "accent" : "muted"}>
              {c.analyses.length ? (
                <div className="space-y-3">
                  {c.analyses.map((an) => (
                    <div key={an.id} className="rounded-control bg-bg-sunk/60 p-3 ring-1 ring-line">
                      <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
                        <Badge tone={an.relevance === "pass" ? "ok" : "muted"}>{an.relevance ? RELEVANCE_LABEL[an.relevance] ?? an.relevance : "未判断"}</Badge>
                        {an.selected && <Badge tone="accent">入选</Badge>}
                        <Badge tone="info">分数 {an.score}</Badge>
                        {an.category && <Badge>{CATEGORY_LABELS[an.category as keyof typeof CATEGORY_LABELS] ?? an.category}</Badge>}
                        <span className="text-ink-4">{an.model} · {an.prompt_version} · 输入 v{an.input_revision} · {an.origin} · {bj(an.created_at)}</span>
                      </div>
                      {an.title_zh && <div className="mt-2 font-medium text-ink">{an.title_zh}</div>}
                      {an.reason_zh && <div className="mt-1 text-[12.5px] leading-relaxed text-ink-3">{an.reason_zh}</div>}
                      {an.receipts.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1.5 text-[11.5px]">
                          {an.receipts.map((r) => (
                            <span key={r.id} className="num rounded-mark bg-surface px-1.5 py-0.5 text-ink-3 ring-1 ring-line">
                              回执 #{r.id} · {RECEIPT_STATUS_LABEL[r.status] ?? r.status} · {r.model ?? r.service}{r.cost !== null ? ` · ${money(r.cost, r.currency ?? "CNY")}` : ""}
                              {" · "}{r.bodiesPruned ? "正文已清理，重跑可能再次付费" : ["completed", "received"].includes(r.status) ? "相同请求可复用" : "当前不可复用"}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <span className="text-ink-4">{a.participation_mode === "editorial" ? "还没有判断（等待队列或失败）" : "氛围信源不做编辑判断"}</span>
              )}
            </Step>
            <Step title="公开" tone={p ? (p.visibility === "withdrawn" ? "bad" : "accent") : "muted"} meta={p ? `更新于 ${bj(p.updated_at, true)}` : undefined}>
              {p ? (
                <KV
                  items={[
                    ["范围", VISIBILITY_LABEL[p.visibility] ?? p.visibility],
                    ["精选", p.selected ? `是 · 可见于 ${p.visible_after ? bj(p.visible_after, true) : "立即"}` : "否"],
                    ["栏目", p.category ? CATEGORY_LABELS[p.category as keyof typeof CATEGORY_LABELS] ?? p.category : null],
                    ["标签", (p.tags as string[] | null)?.join("、")],
                    ["摘要", p.summary],
                    ["推荐理由", p.reason],
                    [
                      "正文展示",
                      `${p.body_mode}${p.syndicate ? " · 对外可带全文" : ""}${
                        p.indexable ? (p.seo_indexed_at ? " · 可收录（手动标记）" : " · 可收录（精选自动）") : p.seo_excluded_at ? " · 不收录（手动排除）" : " · 不收录"
                      }`,
                    ],
                  ]}
                />
              ) : (
                <span className="text-ink-4">没有公开投影（未通过相关性或仍在处理）</span>
              )}
              {c.override && (
                <div className="mt-3 rounded-control bg-accent-softer p-3 ring-1 ring-accent/15">
                  <div className="text-[12px] text-ink-3">人工设置 v{c.override.version} · {c.override.updated_by} · {bj(c.override.updated_at, true)}{c.override.reason ? ` · ${c.override.reason}` : ""}</div>
                  <Json value={{ visibility: c.override.visibility, ...c.override.fields }} label="覆盖字段" collapsed={false} />
                </div>
              )}
            </Step>
            <Step title="精选同步流水" meta={`${c.ledger.length} 条`} tone={c.ledger.length ? "accent" : "muted"}>
              {c.ledger.length ? (
                <ul className="space-y-1">
                  {c.ledger.map((l) => (
                    <li key={l.seq} className="flex gap-2">
                      <span className="num text-ink-4">#{l.seq}</span>
                      <Badge tone={l.op === "remove" ? "warn" : "ok"}>{l.op}</Badge>
                      <span className="num text-ink-4">写入 {bj(l.changed_at)}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <span className="text-ink-4">没有进入过精选同步流</span>
              )}
            </Step>
            <Step title="事件归组" tone={story ? "accent" : "muted"} meta={a.grouped_at ? `归组于 ${bj(a.grouped_at, true)}` : "未归组"}>
              {c.membership.map((m) => (
                <div key={m.fact_id} className="mb-2">
                  <div>
                    事实 <span className="font-mono text-[12px]">#{m.fact_id}</span> {m.fact_title} <Badge>{m.role}</Badge> {m.manual && <Badge tone="info">人工</Badge>}
                  </div>
                  {m.story_public_id && (
                    <div className="mt-0.5">
                      事件 <a className="text-accent" href={`/story/${m.story_public_id}`} target="_blank" rel="noreferrer">{m.story_title}</a> <span className="font-mono text-[12px] text-ink-4">#{m.story_id}</span>
                    </div>
                  )}
                </div>
              ))}
              {c.decisions.length > 0 && (
                <ul className="mt-2 space-y-1 text-[12.5px]">
                  {c.decisions.map((d, i) => (
                    <li key={i} className="flex flex-wrap gap-2">
                      <span className="num text-ink-4">{bj(d.created_at)}</span>
                      <Badge>{d.verdict}</Badge>
                      {d.fact_id && <span>事实 #{d.fact_id}</span>}
                      {d.receipt_id && <span className="text-ink-4">回执 #{d.receipt_id}</span>}
                    </li>
                  ))}
                </ul>
              )}
              <div className="mt-2 flex flex-wrap gap-2">
                <Button size="sm" onClick={() => setDialog("group")}>重新归组</Button>
                {c.membership.length > 0 && <Button size="sm" onClick={() => setDialog("detach")}>移出事件</Button>}
                {story?.story_id && <Button size="sm" onClick={() => setDialog("merge")}>把这个事件并入…</Button>}
              </div>
            </Step>
            <Step title="投递" last meta={`${c.deliveries.length} 条`} tone={c.deliveries.some((d) => d.status === "unknown") ? "bad" : c.deliveries.length ? "accent" : "muted"}>
              {c.deliveries.length ? (
                <ul className="space-y-1">
                  {c.deliveries.map((d, i) => (
                    <li key={i} className="flex flex-wrap gap-2">
                      <span>{d.target_key}</span>
                      <Badge tone={d.status === "sent" ? "ok" : d.status === "unknown" ? "bad" : "muted"}>{DELIVERY_STATUS_LABEL[d.status] ?? d.status}</Badge>
                      <span className="num text-ink-4">{bj(d.created_at)}{d.sent_at ? ` → ${bj(d.sent_at)}` : ""}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <span className="text-ink-4">没有推送记录</span>
              )}
            </Step>
          </ol>
        </Card>

        <div className="space-y-5">
          <Card title="原始信息">
            <KV
              items={[
                ["原标题", a.title],
                ["作者", a.author],
                ["语言", a.language],
                ["身份键", <span className="break-all font-mono text-[11.5px]">{a.identity_key}</span>],
              ]}
            />
          </Card>
          <Card title="修改记录">
            {c.history.length ? (
              <ul className="space-y-3 text-[12.5px]">
                {c.history.map((h, i) => (
                  <li key={i}>
                    <div className="text-ink-2"><span className="font-medium"><AuditAction action={h.action} /></span> · <AuditActor actor={h.actor} /> · {bj(h.created_at)}</div>
                    {h.reason && <div className="text-ink-3">{h.reason}</div>}
                  </li>
                ))}
              </ul>
            ) : (
              <Empty>没有人工操作</Empty>
            )}
          </Card>
        </div>
      </div>

      <ReasonDialog
        open={dialog === "seo"}
        title={p?.indexable ? "取消搜索收录" : "标记为可收录"}
        description={
          p?.indexable
            ? "详情页改回 noindex 并移出站点地图；即使是精选，也不再自动收录，直到重新标记。"
            : "详情页默认 noindex，精选内容自动收录。标记后（仅在公开状态下）改为 index、进入站点地图，并在下一次 IndexNow 提交。适合有独立价值、摘要与正文完整的内容。"
        }
        confirmLabel={p?.indexable ? "取消收录" : "标记收录"}
        busy={pending === "seo"}
        onClose={() => setDialog(null)}
        onSubmit={async (reason) => (await run("POST", `${base}/seo`, { indexed: !p?.indexable, reason }, { label: "seo", success: p?.indexable ? "已取消收录" : "已标记为可收录" })) !== null}
      />

      <ReasonDialog
        open={dialog === "visibility"}
        title="公开范围"
        description="改动会同时作用于网页、API、RSS、MCP、同步流和搜索索引，并刷新缓存。来源方要求下架时，先核实身份与范围。"
        danger={visibility === "withdrawn"}
        confirmLabel="应用"
        busy={pending === "visibility"}
        onClose={() => setDialog(null)}
        onSubmit={async (reason) => (await run("POST", `${base}/visibility`, { visibility, reason, version }, { label: "visibility", success: "公开范围已更新" })) !== null}
      >
        <div className="grid gap-2 sm:grid-cols-3">
          {([
            ["public", "公开", "正常展示"],
            ["summary-only", "仅摘要", "不展示正文，保留标题摘要"],
            ["withdrawn", "下架", "所有出口移除，链接 404"],
          ] as const).map(([v, label, hint]) => (
            <label key={v} className={`cursor-pointer rounded-card p-3 ring-1 transition-colors ${visibility === v ? "bg-accent-soft ring-accent" : "ring-line-strong hover:bg-bg-sunk"}`}>
              <input type="radio" name="visibility" className="sr-only" checked={visibility === v} onChange={() => setVisibility(v)} />
              <div className="text-[13.5px] font-medium text-ink">{label}</div>
              <div className="mt-0.5 text-[12px] text-ink-3">{hint}</div>
            </label>
          ))}
        </div>
      </ReasonDialog>

      <ReasonDialog
        open={dialog === "override"}
        title="人工修正"
        description="人工值优先于模型输出，之后的重处理不会覆盖；留空的字段不修正，已有的修正留空即清除。"
        confirmLabel="保存修正"
        busy={pending === "override"}
        onClose={() => setDialog(null)}
        onSubmit={async (reason) => {
          const next: Record<string, unknown> = {};
          const clear: string[] = [];
          for (const k of ["title", "summary", "reason"] as const) {
            if (fields[k].trim()) next[k] = fields[k].trim();
            else if (c.override?.fields[k] !== undefined) clear.push(k);
          }
          if (fields.category) next.category = fields.category;
          else if (c.override?.fields.category !== undefined) clear.push("category");
          if (fields.tags.trim()) next.tags = fields.tags.split(/[,，]/).map((t) => t.trim()).filter(Boolean);
          else if (c.override?.fields.tags !== undefined) clear.push("tags");
          if (fields.scoreMode === "none") next.score = null;
          else if (fields.scoreMode === "value") next.score = Number(fields.score);
          else if (c.override?.fields.score !== undefined) clear.push("score");
          for (const k of ["selected", "silent"] as const) {
            if (fields[k] === "true" || fields[k] === "false") next[k] = fields[k] === "true";
            else if (c.override?.fields[k] !== undefined) clear.push(k);
          }
          return (await run<{ selected: boolean; visibility: string; gapAfter?: string }>("POST", `${base}/override`, { fields: next, clear, publicCorrection: publicCorrection.trim() || undefined, reason, version }, {
            label: "override",
            success: (result) => {
              if (next.selected !== true) return "修正已保存";
              if (result?.gapAfter) return `已保存，距前序报道（${beijingDate(result.gapAfter)} ${beijingTime(result.gapAfter)} 北京时间）已满 96 小时，未入选`;
              if (result?.visibility !== "public") return "修正已保存，报道未公开";
              return result.selected ? "已保存并入选精选" : "已保存，当前未满足精选条件";
            },
          })) !== null;
        }}
      >
        <Field label="标题"><Input value={fields.title} placeholder={p?.title ?? ""} onChange={(e) => setFields({ ...fields, title: e.target.value })} /></Field>
        <Field label="摘要"><Textarea rows={3} value={fields.summary} placeholder={p?.summary ?? ""} onChange={(e) => setFields({ ...fields, summary: e.target.value })} /></Field>
        <Field label="重大事实更正说明（可选，保存后公开）">
          <Textarea rows={2} maxLength={240} value={publicCorrection} placeholder="普通文案修改请留空。只写核实后的事实，勿填写身份、内部原因或已撤下的内容。" onChange={(e) => setPublicCorrection(e.target.value)} />
        </Field>
        <Field label="推荐理由"><Textarea rows={2} value={fields.reason} placeholder={p?.reason ?? ""} onChange={(e) => setFields({ ...fields, reason: e.target.value })} /></Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="栏目">
            <Select value={fields.category} onChange={(e) => setFields({ ...fields, category: e.target.value })}>
              <option value="">不修正</option>
              {CATEGORY_KEYS.map((k) => <option key={k} value={k}>{CATEGORY_LABELS[k]}</option>)}
            </Select>
          </Field>
          <Field label="标签（逗号分隔）"><Input value={fields.tags} onChange={(e) => setFields({ ...fields, tags: e.target.value })} /></Field>
          <Field label="评分">
            <Select value={fields.scoreMode} onChange={(e) => setFields({ ...fields, scoreMode: e.target.value })}>
              <option value="">按模型</option>
              <option value="none">撤销评分</option>
              <option value="value">人工评分</option>
            </Select>
          </Field>
          {fields.scoreMode === "value" && <Field label="分数（0–100）"><Input type="number" min={0} max={100} step="any" required value={fields.score} onChange={(e) => setFields({ ...fields, score: e.target.value })} /></Field>}
          <Field label="精选">
            <Select value={fields.selected} onChange={(e) => setFields({ ...fields, selected: e.target.value })}>
              <option value="">按模型</option>
              <option value="true">申请恢复精选（受 96 小时限制）</option>
              <option value="false">强制不选</option>
            </Select>
          </Field>
          <Field label="推送">
            <Select value={fields.silent} onChange={(e) => setFields({ ...fields, silent: e.target.value })}>
              <option value="">正常</option>
              <option value="true">静默（入选也不推送）</option>
              <option value="false">取消静默</option>
            </Select>
          </Field>
        </div>
      </ReasonDialog>

      <ReasonDialog
        open={dialog === "analyze"}
        title="对当前修订重新评估"
        description="会发起一次新的模型调用（计费并记录回执）。同一次提交重复点击不会重复收费。"
        requireReason={false}
        confirmLabel="重新评估"
        busy={pending === "analyze"}
        onClose={() => setDialog(null)}
        onSubmit={async () => (await run("POST", `${base}/rerun`, { step: "analyze" }, { label: "analyze", success: "已加入评估队列" })) !== null}
      />
      <ReasonDialog
        open={dialog === "presentation"}
        title="刷新正文展示"
        description="先检查原网页的图片、链接和排版变化。文字内容相同时保留现有摘要、译文、精选和事件归属。"
        requireReason={false}
        confirmLabel={presentation?.ready && presentation.changed ? "应用展示更新" : "预览变化"}
        busy={pending === "presentation"}
        onClose={() => setDialog(null)}
        onSubmit={async () => {
          const apply = presentation?.ready && presentation.changed;
          const result = await run<AdminPresentationRefresh>("POST", `${base}/rerun`,
            { step: "presentation", ...(apply ? { version: presentation.version } : { preview: true }) },
            { label: "presentation", revalidate: !!apply, ...(apply ? { success: "正文展示已更新" } : {}) });
          if (!result) { setPresentation(null); return false; }
          setPresentation(result);
          return result.applied;
        }}
      >
        {presentation && <div className="space-y-2 text-[13px] text-ink-2">
          <p>图片 {presentation.images.before} → {presentation.images.after}，链接 {presentation.links.before} → {presentation.links.after}。</p>
          <p>{presentation.reason ?? (presentation.changed ? "可以应用本次展示更新。" : "当前正文展示无需更新。")}</p>
          {presentation.translation === "reused" && <p>中文译文会保留原有文字，并同步图片和链接。</p>}
        </div>}
      </ReasonDialog>
      <ReasonDialog
        open={dialog === "extract"}
        title="重新抽取正文"
        requireReason={false}
        confirmLabel="重新抽取"
        busy={pending === "extract"}
        onClose={() => setDialog(null)}
        onSubmit={async () => (await run("POST", `${base}/rerun`, { step: "extract" }, { label: "extract", success: "已加入抽取队列" })) !== null}
      />
      <ReasonDialog
        open={dialog === "group"}
        title="重新归组"
        description="人工归组的成员关系不会被覆盖。"
        requireReason={false}
        confirmLabel="重新归组"
        busy={pending === "group"}
        onClose={() => setDialog(null)}
        onSubmit={async () => (await run("POST", `${base}/rerun`, { step: "group" }, { label: "group", success: "已加入归组队列" })) !== null}
      />
      <ReasonDialog
        open={dialog === "detach"}
        title="移出事件"
        description="这条内容会作为独立内容展示，事件页随之更新。"
        danger
        confirmLabel="移出"
        busy={pending === "detach"}
        onClose={() => setDialog(null)}
        onSubmit={async (reason) => (await run("POST", `${base}/detach`, { reason }, { label: "detach", success: "已移出事件" })) !== null}
      />
      {dialog === "merge" && story?.story_id && (
        <MergeDialog from={story.story_id} onClose={() => setDialog(null)} />
      )}
    </AdminPage>
  );
}

function MergeDialog({ from, onClose }: { from: number; onClose: () => void }) {
  const { run } = useAdminAction();
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<AdminMergeOptions | null>(null);
  const [chosen, setChosen] = useState<AdminMergeStory | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const term = query.trim();

  useEffect(() => {
    if (!term) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(async () => {
      try {
        const params = new URLSearchParams({ from: String(from), q: term });
        const response = await fetch(`/api/admin/stories/merge-options?${params}`, { signal: controller.signal });
        if (!response.ok) throw new Error();
        const data: AdminMergeOptions = await response.json();
        if (controller.signal.aborted) return;
        setResults(data);
        // A title may have similar matches. Let the editor pick it even if only one result was found.
        if (/^(?:#?\d+$|(?:https?:\/\/[^/]+)?\/story\/)/i.test(term)) setChosen(data.matches[0] ?? null);
      } catch {
        if (!controller.signal.aborted) setError(true);
      }
    }, 200);
    return () => { clearTimeout(timeout); controller.abort(); };
  }, [term, from, attempt]);
  function clear() {
    setError(false);
    setResults(null);
    setChosen(null);
  }
  const problem = !results ? "" : !results.from || results.from.merged ? "当前事件已合并或不存在，请重新查看内容归属。"
    : !results.matches.length ? "找不到目标事件，请检查链接、编号或标题。"
    : chosen?.id === from ? "不能并入当前事件，请换一个目标。"
    : chosen?.merged ? "目标事件已经合并，请选择仍在使用的事件。" : "";
  const valid = results?.from && chosen && !problem;
  const storyLink = (story: AdminMergeStory) => (
    <a href={`/story/${story.publicId}`} target="_blank" rel="noreferrer" className="break-words text-accent hover:underline">
      {story.title} · #{story.id} · {story.reports} 篇报道
    </a>
  );

  return (
    <ReasonDialog open title="合并事件" danger confirmLabel="确认合并" confirmDisabled={!valid} onClose={onClose} initialFocus={input}
      onSubmit={async reason => {
        if (!valid || !chosen) return false;
        const result = await run("POST", "/api/admin/stories/merge", { from, into: chosen.id, reason }, { success: "事件已合并" });
        if (!result) { clear(); setAttempt(n => n + 1); }
        return result !== null;
      }}>
      <Field label="并入哪个事件">
        <Input ref={input} value={query} placeholder="粘贴事件链接、#编号或搜索标题" onChange={e => {
          if (e.target.value.trim() !== term) clear();
          setQuery(e.target.value);
        }} />
      </Field>
      <div className="space-y-2 text-[13px] leading-relaxed text-ink-2" aria-live="polite">
        {error ? <p>暂时无法查询。<Button size="sm" onClick={() => { clear(); setAttempt(n => n + 1); }}>重试</Button></p>
          : term && !results && <p>查询中…</p>}
        {problem ? <p role="alert" className="text-hot">{problem}</p> : results && !chosen && results.matches.map(story => (
          <button key={story.id} type="button" onClick={() => setChosen(story)}
            className="block w-full rounded-control bg-surface p-3 text-left text-accent ring-1 ring-line hover:ring-accent">
            {story.title} · #{story.id} · {story.reports} 篇报道
          </button>
        ))}
        {valid && results.from && chosen && (
          <>
            <p>从 {storyLink(results.from)}</p>
            <p>→ 并入 {storyLink(chosen)}</p>
            <p>原事件的事实和热度记录会迁入目标事件，原链接将跳转到目标事件。</p>
            {results.matches.length > 1 && <Button size="sm" onClick={() => setChosen(null)}>重新选择</Button>}
          </>
        )}
      </div>
    </ReasonDialog>
  );
}
