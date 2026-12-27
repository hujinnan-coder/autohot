import { useEffect, useState } from "react";
import { SITE } from "@aihot/site";
import { Link, useFetcher } from "react-router";
import { beijingTime } from "@aihot/contracts/time";
import type { Route } from "./+types/runs";
import type { AdminDeliveryIssue, AdminReceiptIssue, AdminRuns } from "@aihot/contracts/admin";
import { adminGet } from "../../lib/admin.server";
import { useAdminAction } from "../../features/admin/action";
import { ago, balanceMoney, bj, duration, num, pct } from "../../features/admin/format";
import { DELIVERY_STATUS_LABEL, HEALTH_LABEL, jobLabel, PURPOSE_LABEL, RECEIPT_STATUS_LABEL, RUN_STATUS_LABEL } from "../../features/admin/labels";
import { AdminPage, Badge, Button, Card, DataTable, Dot, Empty, Field, Json, ReasonDialog, Select, Stat, Time } from "../../features/admin/ui";


export async function loader({ request }: Route.LoaderArgs) {
  return adminGet<AdminRuns>(request, "/api/admin/runs");
}

export const meta: Route.MetaFunction = () => [{ title: `运行 · ${SITE.name} 后台` }];

const waitReason: Record<string, string> = {
  month: "月度硬上限，预留释放或下月恢复", priority: "分层保护线，额度释放或下月恢复",
  emergency: "付费查新暂停，降回应急线以下恢复", rate: "缺少汇率，补齐后恢复", unpriced: "缺少单价或单次上界，补齐后恢复",
  stopped: "服务额度设为零，调整限额后恢复", busy: "相同请求处理中，等待回执", provider: "供应商拒绝服务，冷却后复查",
  outage: "供应商暂不可用，稍后复查", minute: "分钟限额，窗口滚动后恢复", hour: "小时限额，窗口滚动后恢复", day: "日限额，窗口滚动后恢复",
};
const stepName: Record<string, string> = { extract: "正文", analyze: "分析", group: "归组", source: "查新" };

function Health({ health: h }: { health: AdminRuns["health"] }) {
  const s = h.sources, p = h.pipeline;
  const monitored = s.enabled - s.paused - s.provider;
  return (
    <Card className="mb-5" title="内容处理与业务连续性" right={<Link className="text-accent" to="/admin/costs">查看费用</Link>}>
      <div className="grid grid-cols-1 gap-3 [overflow-wrap:anywhere] text-[13px] leading-6 text-ink-3 lg:grid-cols-2">
        <div>
          <p>自动采集正常率 {monitored ? `${(100 * s.healthy / monitored).toFixed(1)}%（${s.healthy}/${monitored}）` : "暂无样本"} · 另有停用 {s.disabled}、预算暂缓 {s.paused}、供应商暂停 {s.provider}</p>
          <details>
            <summary className="cursor-pointer">重点信源最近采集成功时间（最久未更新的 5 个）</summary>
            {h.important.map(source => <div key={source.id}>
              <Link className="text-accent" to={`/admin/sources/${encodeURIComponent(source.id)}`}>{source.name}</Link> · <Time at={source.last_ok_at} />
            </div>)}
          </details>
          <p>近 24 小时编辑稿 · 正文未确认 {p.unconfirmed} · 待分析 {p.analysis} · 待归组 {p.grouping} · 分析与发布版本不同 {p.publication}</p>
          <p>当前分析未选、公开投影仍选中 {p.differences}（已排除人工覆盖）
            {p.example && <Link className="ml-2 text-accent" to={`/admin/content/${p.example}`}>核对样本</Link>}
          </p>
        </div>
        <div>
          <p>下一期日报截至 {bj(h.daily.end)} · 窗口内已有 {h.daily.judged} 篇公开稿完成评分</p>
          {h.recoveries.map(row => <p key={row.role}>{row.role} 上次恢复 <Time at={row.at} /></p>)}
          {h.runway.map(row => <p key={row.accounts.join(",")}>
            {row.accounts[0]?.replace(/_API_KEY$/, "")} {row.manual ? "手工快照扣减后估算" : "平台快照"}
            {" "}{balanceMoney(row.balance, row.currency)}
            {row.balance !== null && row.balance <= 0 ? null : <>{" · "}{row.daysLeft === null ? "剩余天数未知" : row.daysLeft < 0 ? "已用完" : `约可用 ${row.daysLeft} 天`}</>}
          </p>)}
        </div>
      </div>
      {h.waits.length > 0 && <div className="mt-3 overflow-x-auto">
        <DataTable dense rows={h.waits} rowKey={row => `${row.step}:${row.reason}`} columns={[
          { key: "step", label: "暂缓环节", render: row => stepName[row.step] ?? row.step },
          { key: "reason", label: "原因和恢复条件", render: row => waitReason[row.reason] ?? row.reason },
          { key: "tasks", label: "数量", render: row => row.step === "source" ? `${row.sources} 个信源` : `${row.tasks} 条 · ${row.sources} 个信源` },
          { key: "since", label: "最早等待记录", render: row => row.since ? ago(row.since) : "未知" },
          { key: "retry", label: "下次检查", render: row => row.retry ? <Time at={row.retry} /> : "定时巡检" },
        ]} />
      </div>}
    </Card>
  );
}

export default function RunsAdmin({ loaderData }: Route.ComponentProps) {
  const refresh = useFetcher<typeof loader>();
  const r = refresh.data ?? loaderData;
  const { run, pending } = useAdminAction();
  const [receipt, setReceipt] = useState<AdminReceiptIssue | null>(null);
  const [receiptAction, setReceiptAction] = useState<"archive" | "release">("archive");
  const [billed, setBilled] = useState("unknown");
  const archive = receiptAction === "archive";
  function review(item: AdminReceiptIssue, action: "archive" | "release") {
    setBilled("unknown");
    setReceiptAction(action);
    setReceipt(item);
  }
  const [delivery, setDelivery] = useState<AdminDeliveryIssue | null>(null);
  const [outcome, setOutcome] = useState<"sent" | "drop" | "resend">("sent");
  // Failure group to put back into processing ("" = every failure of the last 30 days).
  const [requeue, setRequeue] = useState<string | null>(null);

  // Live view: refresh every 20 s while visible.
  useEffect(() => {
    const t = setInterval(() => document.visibilityState === "visible" && refresh.state === "idle" && refresh.load("/admin/runs"), 20_000);
    return () => clearInterval(t);
  }, [refresh]);

  const backlog = new Map<string, Record<string, { n: number; oldest: string }>>();
  for (const q of r.queues) backlog.set(q.name, { ...(backlog.get(q.name) ?? {}), [q.state]: { n: q.n, oldest: q.oldest } });
  const queued = r.queues.filter((q) => q.state !== "active").reduce((a, q) => a + q.n, 0);
  const worker = r.processes.find((p) => p.role === "worker");
  const failing = r.jobs.filter((j) => j.status === "failed");
  const unknownReceipts = r.receipts.issues.filter((x) => x.status === "unknown").length;
  const unknownDeliveries = r.deliveries.filter((d) => d.status === "unknown").length;
  const attention = [
    { id: "processes", label: "工作进程心跳", issue: !worker?.alive },
    { id: "queues", label: "队列积压", issue: !r.queueReady || queued > 500 },
    { id: "scheduled-jobs", label: "定时任务", issue: !r.queueReady || failing.length > 0 },
    { id: "receipts", label: "付费回执", issue: unknownReceipts > 0 },
    { id: "deliveries", label: "投递", issue: unknownDeliveries > 0 },
    { id: "disk", label: "数据盘接近写满", issue: !!r.disk?.warning },
  ].filter((item) => item.issue);

  return (
    <AdminPage title="运行" subtitle={<>任务、队列、信源延迟与需要人工核对的回执和投递。每 20 秒自动刷新 · 最近检查 {bj(r.checkedAt)}</>}>
      <div className="mb-4 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-[14px]">
        <p className={attention.length ? "font-semibold text-hot" : "font-medium text-ok"}>
          {attention.length ? `有 ${attention.length} 处需要你看` : `现在一切正常 · ${beijingTime(r.checkedAt)} 检查`}
        </p>
        {attention.map(({ id, label }) => <a key={id} href={`#${id}`} className="text-accent underline">{label}</a>)}
      </div>
      {!r.queueReady && <p role="status" className="mb-5 text-[14px] text-hot">队列尚未初始化。请检查 worker 首次启动情况。当前无法核对队列积压、定时任务和精选去重进度。</p>}
      <div className="mb-5 grid grid-cols-1 gap-3 [overflow-wrap:anywhere] min-[360px]:grid-cols-2 lg:grid-cols-5">
        <Stat
          label="工作进程"
          value={<span className="inline-flex items-center gap-2 text-[18px]"><Dot tone={worker?.alive ? "ok" : "bad"} />{worker ? (worker.alive ? "运行中" : "心跳中断") : "无心跳"}</span>}
          hint={worker ? `${worker.host} · 心跳 ${ago(worker.at)}` : "工作进程还未上报心跳"}
        />
        <Stat label="队列积压" value={r.queueReady ? num(queued) : "未知"} tone={!r.queueReady || queued > 500 ? "warn" : undefined} hint="排队与等待重试" />
        <Stat label="失败的定时任务" value={r.queueReady ? num(failing.length) : "未知"} tone={!r.queueReady ? "warn" : failing.length ? "bad" : "ok"} hint="最近一次运行失败" />
        <Stat label="回执结果未知" value={num(unknownReceipts)} tone={unknownReceipts ? "bad" : "ok"} hint={`7 天 ${num(Object.values(r.receipts.counts).reduce((a, b) => a + b, 0))} 次付费请求`} />
        <Stat label="投递待核实" value={num(unknownDeliveries)} tone={unknownDeliveries ? "bad" : "ok"} />
      </div>
      {r.disk && (
        <p id="disk" className={`mb-5 scroll-mt-28 text-[13px] lg:scroll-mt-5 ${r.disk.warning ? "font-medium text-hot" : "text-ink-3"}`}>
          数据盘用量 <span>{pct(r.disk.used / r.disk.total)}</span>（已用 {num(r.disk.used / 1024 ** 3, 1)} / {num(r.disk.total / 1024 ** 3, 1)} GB）{r.disk.warning ? "，接近写满" : ""}
        </p>
      )}

      <Health health={r.health} />
      {r.grouping.waiting > 0 && (
        <Card className="mb-5" title="等待去重确认的精选" right={<span>{num(r.grouping.waiting)} 条等待 · {num(r.grouping.needsAttention)} 条超过 10 分钟</span>} pad={false} scrollable>
          <p className="px-4 py-3 text-[13px] text-ink-3">这些新闻已达到精选条件，确认是否重复后才会进入精选。最多展示等待最久的 30 条。</p>
          <DataTable dense rows={r.grouping.items} rowKey={(item) => item.articleId} columns={[
            { key: "title", label: "新闻", render: (item) => <Link className="text-accent" to={`/admin/content/${item.articleId}`}>{item.title}</Link> },
            { key: "since", label: "开始等待", render: (item) => <Time at={item.since} /> },
            { key: "recovery", label: "下一步", render: (item) => <Badge tone={item.recovery === "manual" ? "bad" : "warn"}>{item.recovery === "manual" ? "需处理后恢复" : item.recovery === "receipt" ? "等待付费结果自动恢复" : "自动处理中"}</Badge> },
            { key: "error", label: "原因", render: (item) => <span className="line-clamp-2 text-[12px] text-ink-3">{item.receiptId ? `回执 #${item.receiptId} · ` : ""}{item.error ?? "等待身份确认"}</span> },
          ]} />
        </Card>
      )}

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-2">
        <Card id="queues" title="队列" pad={false} scrollable>
          <DataTable
            dense
            rows={[...backlog.entries()]}
            rowKey={([name]) => name}
            empty={r.queueReady ? "队列是空的" : "队列尚未初始化"}
            columns={[
              { key: "n", label: "队列", render: ([name]) => <span title={name} className="font-mono text-[12.5px]">{jobLabel(name)}</span> },
              ...(["created", "retry", "active"] as const).map((st) => ({
                key: st,
                label: RUN_STATUS_LABEL[st],
                align: "right" as const,
                render: ([, v]: [string, Record<string, { n: number; oldest: string }>]) => (v[st] ? <span title={`最早 ${bj(v[st]!.oldest, true)}`}>{num(v[st]!.n)}</span> : <span className="text-ink-4">0</span>),
              })),
              { key: "old", label: "最早排队", render: ([, v]) => <Time at={v.created?.oldest ?? v.retry?.oldest ?? null} /> },
            ]}
          />
        </Card>
        <Card id="scheduled-jobs" title="定时任务" pad={false} scrollable>
          <DataTable
            dense
            rows={r.jobs}
            empty={r.queueReady ? "暂无运行记录" : "定时任务尚未初始化"}
            rowKey={(j) => j.job}
            columns={[
              { key: "j", label: "任务", render: (j) => <span title={j.job} className="font-mono text-[12.5px]">{jobLabel(j.job)}</span> },
              { key: "s", label: "上次", render: (j) => <Badge tone={j.status === "ok" ? "ok" : j.status === "failed" ? "bad" : "muted"} title={j.error ?? undefined}>{RUN_STATUS_LABEL[j.status] ?? j.status}</Badge> },
              { key: "at", label: "时间", render: (j) => <Time at={j.started_at} /> },
              { key: "ok", label: "最近成功", render: (j) => <Time at={j.last_ok} /> },
              { key: "d", label: "耗时", align: "right", render: (j) => duration(j.started_at, j.finished_at) },
              { key: "f", label: "24h 失败", align: "right", render: (j) => (j.failed_24h ? <span className="text-hot">{j.failed_24h}/{j.runs_24h}</span> : `0/${j.runs_24h}`) },
            ]}
          />
        </Card>
      </div>

      {r.failedJobs.length > 0 && (
        <Card className="mt-5" title="24 小时内失败的队列任务" pad={false} scrollable>
          <DataTable
            dense
            rows={r.failedJobs}
            rowKey={(j) => j.name}
            columns={[
              { key: "n", label: "队列", render: (j) => <span title={j.name} className="font-mono text-[12.5px]">{jobLabel(j.name)}</span> },
              { key: "c", label: "失败", align: "right", render: (j) => num(j.failed) },
              { key: "l", label: "最近", render: (j) => <Time at={j.last} /> },
              { key: "o", label: "最近错误", render: (j) => <span className="line-clamp-2 font-mono text-[11.5px] text-ink-3">{j.last_output}</span> },
            ]}
          />
        </Card>
      )}

      <div className="mt-5 grid grid-cols-1 gap-5 xl:grid-cols-2">
        <Card id="receipts" title="需要核对的付费回执" right={<Link className="text-accent" to="/admin/audit?action=receipt.archive">归档记录</Link>} pad={false} scrollable>
          <p className="px-4 py-2 text-xs text-ink-3">近 7 天原始回执（含已归档） {Object.entries(r.receipts.counts).map(([k, v]) => `${RECEIPT_STATUS_LABEL[k] ?? k} ${v}`).join(" · ")}</p>
          <DataTable
            dense
            rows={r.receipts.issues}
            rowKey={(x) => x.id}
            empty="没有待处理的回执"
            columns={[
              { key: "id", label: "回执", render: (x) => <span className="num">#{x.id}</span> },
              { key: "s", label: "状态", render: (x) => <Badge tone={x.status === "unknown" ? "bad" : "warn"}>{RECEIPT_STATUS_LABEL[x.status] ?? x.status}</Badge> },
              { key: "w", label: "服务", render: (x) => <span className="whitespace-nowrap">{x.service}{x.model ? ` · ${x.model}` : ""}</span> },
              { key: "p", label: "用途", render: (x) => {
                const id = /^article:([\w-]+)/.exec(x.subject ?? "")?.[1];
                const purpose = Object.hasOwn(PURPOSE_LABEL, x.purpose) ? PURPOSE_LABEL[x.purpose] : x.purpose;
                return id ? <Link className="text-accent" to={`/admin/content/${id}`}>{purpose} · {x.subject}</Link> : purpose;
              } },
              { key: "reuse", label: "响应复用", render: (x) => x.bodies_pruned ? "正文已清理，可能重新付费"
                : x.status === "received" ? "相同请求可复用" : x.status === "pending" ? "等待响应" : "不可复用，重试可能重新付费" },
              { key: "e", label: "错误", render: (x) => <span className="line-clamp-2 text-[12px] text-ink-3" title={x.error ?? ""}>{x.error}</span> },
              { key: "a", label: "操作", render: (x) => x.status === "unknown" ? (
                <div className="flex gap-2 whitespace-nowrap">
                  <Button size="sm" onClick={() => review(x, "archive")}>仅归档</Button>
                  <Button size="sm" onClick={() => review(x, "release")}>核对放行</Button>
                </div>
              ) : null },
            ]}
          />
        </Card>
        <Card id="deliveries" title="需要核实的投递" pad={false} scrollable>
          <DataTable
            dense
            rows={r.deliveries}
            rowKey={(d) => d.id}
            empty="没有待核实的投递"
            columns={[
              { key: "t", label: "目标", render: (d) => d.target_key },
              { key: "s", label: "状态", render: (d) => <Badge tone={d.status === "unknown" ? "bad" : "warn"}>{DELIVERY_STATUS_LABEL[d.status] ?? d.status}</Badge> },
              { key: "sub", label: "内容", render: (d) => (d.subject_kind === "selected" ? <Link className="text-accent" to={`/admin/content/${d.subject_id}`}>{d.subject_id}</Link> : `${d.subject_kind} ${d.subject_id}`) },
              { key: "at", label: "时间", render: (d) => <Time at={d.updated_at} /> },
              { key: "a", label: "", render: (d) => <Button size="sm" onClick={() => setDelivery(d)}>处理</Button> },
            ]}
          />
        </Card>
      </div>

      <div className="mt-5 grid grid-cols-1 gap-5 xl:grid-cols-2">
        <Card title="延迟或失败的信源" right={<Link className="text-accent" to="/admin/sources?health=failing">全部失败信源</Link>} pad={false} scrollable>
          <DataTable
            dense
            rows={r.lagging}
            rowKey={(s) => s.id}
            empty="信源都按时采集"
            columns={[
              { key: "n", label: "信源", render: (s) => <Link className="text-ink hover:text-accent" to={`/admin/sources/${encodeURIComponent(s.id)}`}>{s.name}</Link> },
              { key: "h", label: "健康", render: (s) => <Badge tone={s.health === "failing" ? "bad" : s.health === "degraded" ? "warn" : "muted"}>{HEALTH_LABEL[s.health] ?? s.health}</Badge> },
              { key: "ok", label: "上次成功", render: (s) => <Time at={s.last_ok_at} /> },
              { key: "nx", label: "应抓", render: (s) => <Time at={s.next_fetch_at} /> },
              { key: "e", label: "错误", render: (s) => <span className="line-clamp-1 text-[12px] text-ink-3" title={s.last_error ?? ""}>{s.last_error}</span> },
            ]}
          />
        </Card>
        <Card
          title="处理失败（30 天，按错误归类）"
          right={
            <span className="flex items-center gap-3">
              {r.retrying.count > 0 && <span>等待重试 {num(r.retrying.count)} 条 · 下一次 <Time at={r.retrying.next} /></span>}
              {r.errors.length > 0 && <Button size="sm" onClick={() => setRequeue("")}>全部重新处理</Button>}
            </span>
          }
          pad={false} scrollable
        >
          <DataTable
            dense
            rows={r.errors}
            rowKey={(e) => e.error}
            empty="没有处理失败"
            columns={[
              { key: "e", label: "错误", render: (e) => <span className="font-mono text-[11.5px] text-ink-2">{e.error}</span> },
              { key: "n", label: "条数", align: "right", render: (e) => num(e.n) },
              { key: "x", label: "示例", render: (e) => <Link className="text-accent" to={`/admin/content/${e.example}`}>查看</Link> },
              { key: "l", label: "最近", render: (e) => <Time at={e.last} /> },
              { key: "a", label: "", align: "right", render: (e) => <Button size="sm" onClick={() => setRequeue(e.error)}>重新处理</Button> },
            ]}
          />
        </Card>
      </div>

      <div className="mt-5 grid grid-cols-1 gap-5 xl:grid-cols-2">
        <Card title="任务时间线" pad={false} scrollable>
          <DataTable
            dense
            rows={r.timeline}
            rowKey={(t) => t.id}
            columns={[
              { key: "at", label: "开始", render: (t) => <span className="num whitespace-nowrap">{bj(t.started_at)}</span> },
              { key: "j", label: "任务", render: (t) => <span title={t.job} className="font-mono text-[12px]">{jobLabel(t.job)}</span> },
              { key: "s", label: "结果", render: (t) => <Badge tone={t.status === "ok" ? "ok" : t.status === "failed" ? "bad" : "muted"} title={t.error ?? undefined}>{t.status ? RUN_STATUS_LABEL[t.status] ?? t.status : "运行中"}</Badge> },
              { key: "d", label: "耗时", align: "right", render: (t) => duration(t.started_at, t.finished_at) },
            ]}
          />
        </Card>
        <Card title="外部上报" pad={false} scrollable>
          {r.ingest.length ? (
            <DataTable
              dense
              rows={r.ingest}
              rowKey={(e) => `${e.client}-${e.created_at}`}
              columns={[
                { key: "at", label: "时间", render: (e) => <Time at={e.created_at} /> },
                { key: "c", label: "客户端", render: (e) => e.client },
                { key: "k", label: "类型", render: (e) => e.kind },
                { key: "s", label: "结果", render: (e) => <Badge tone={e.status === "ok" ? "ok" : e.status === "error" ? "bad" : "muted"} title={e.error ?? undefined}>{RUN_STATUS_LABEL[e.status] ?? e.status}</Badge> },
                { key: "x", label: "摘要", render: (e) => <Json value={e.summary} label="摘要" /> },
              ]}
            />
          ) : (
            <Empty>还没有外部上报（采集脚本）</Empty>
          )}
        </Card>
      </div>

      <Card id="processes" className="mt-5" title="进程">
        {r.processes.length ? (
          <ul className="grid gap-2 text-[13px] sm:grid-cols-2 lg:grid-cols-3">
            {r.processes.map((p) => (
              <li key={p.role} className="flex items-center gap-2">
                <Dot tone={p.alive ? "ok" : "bad"} />
                <span className="font-medium">{p.role}</span>
                <span className="text-ink-3">{p.host} · pid {p.pid} · {p.release} · 启动于 {bj(p.startedAt)}</span>
              </li>
            ))}
          </ul>
        ) : <Empty>暂无进程心跳</Empty>}
      </Card>

      <ReasonDialog
        open={!!receipt}
        title={`${archive ? "仅核账归档" : "核对放行"} #${receipt?.id ?? ""}`}
        description={archive
          ? `${receipt?.service} / ${receipt?.purpose}，已尝试 ${receipt?.attempts} 次。仅用于无需恢复的请求。归档后移出待办，不再放行或重试，保留原始结果和预算占用。请写明核账依据或保留未知的原因。`
          : "放行会允许再次调用，可能重复计费。选“未计费”会退回预留额度。无法核实时，须已获准恢复并写明授权。"}
        confirmLabel={archive ? "仅归档，不重试" : "记录并放行"}
        danger={!archive}
        busy={pending === receiptAction}
        onClose={() => setReceipt(null)}
        onSubmit={async (note) => (await run("POST", `/api/admin/receipts/${receipt!.id}/${receiptAction}`, {
          billed: billed === "unknown" ? null : billed === "true", note, ...(archive ? { attempts: receipt!.attempts } : {}),
        }, { label: receiptAction, success: archive ? "已归档，未重新调用" : "已放行" })) !== null}
      >
        <Field label="供应商是否计费">
          <Select value={billed} onChange={(e) => setBilled(e.target.value)}>
            <option value="false">未计费（请求没有被接受）</option>
            <option value="true">已计费（结果没有取回）</option>
            <option value="unknown">{archive ? "计费未知（保留待查）" : "计费未知（已获准恢复）"}</option>
          </Select>
        </Field>
      </ReasonDialog>
      <ReasonDialog
        open={requeue !== null}
        title={requeue ? "重新处理这一类失败" : "重新处理全部失败"}
        description="这些文章会重新进入处理队列（正文、判断、发布）。模型调用会重新计费；供应商拒绝的内容可能再次失败。"
        confirmLabel="重新处理"
        busy={pending === "requeue"}
        onClose={() => setRequeue(null)}
        onSubmit={async (reason) => (await run("POST", "/api/admin/processing/requeue", { group: requeue || null, reason }, { label: "requeue", success: "已重新排队" })) !== null}
      />
      <ReasonDialog
        open={!!delivery}
        title="处理投递"
        description="先到对应飞书群确认有没有收到。确认没收到再重发；开发环境不会真的发出。"
        confirmLabel="确认"
        danger={outcome === "resend"}
        busy={pending === "delivery"}
        onClose={() => setDelivery(null)}
        onSubmit={async (note) => (await run("POST", `/api/admin/deliveries/${delivery!.id}/resolve`, { outcome, note }, { label: "delivery", success: "已处理" })) !== null}
      >
        <Field label="结果">
          <Select value={outcome} onChange={(e) => setOutcome(e.target.value as typeof outcome)}>
            <option value="sent">群里已收到，标记为已送达</option>
            <option value="drop">不再发送</option>
            <option value="resend">群里没有，重新发送</option>
          </Select>
        </Field>
      </ReasonDialog>
    </AdminPage>
  );
}
