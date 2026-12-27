import type { Route } from "./+types/costs";
import type { AdminCosts } from "@aihot/contracts/admin";
import { addDays, beijingDate } from "@aihot/contracts/time";
import { SITE } from "@aihot/site";
import { SPEND_PLAN, spendLimits } from "@aihot/site/models";
import { adminGet } from "../../lib/admin.server";
import { PURPOSE_LABEL } from "../../features/admin/labels";
import { useAdminAction } from "../../features/admin/action";
import { balanceMoney, bj, money, num } from "../../features/admin/format";
import { toast } from "../../features/admin/toast";
import { AdminPage, Badge, Button, Card, DataTable, Empty, Field, FilterChips, FormActions, Input, ReasonDialog, Select, Stat, TableKey, TableScroll } from "../../features/admin/ui";
import { useEffect, useState } from "react";

export async function loader({ request }: Route.LoaderArgs) {
  const days = new URL(request.url).searchParams.get("days") ?? "7";
  return adminGet<AdminCosts>(request, `/api/admin/costs?days=${encodeURIComponent(days)}`);
}

export const meta: Route.MetaFunction = () => [{ title: `成本 · ${SITE.name} 后台` }];

// Currencies keep a stable order (¥ before $) in the combined Stat values.
const moneyTotals = (totals: Record<string, number>, prefix = "") =>
  Object.entries(totals)
    .sort(([a], [b]) => (a === "CNY" ? -1 : b === "CNY" ? 1 : a.localeCompare(b)))
    .map(([c, v]) => `${prefix}${money(v, c)}`)
    .join(" + ") || "—";

// Recorded estimates and price-derived estimates are separate sources of the same guess: they add up.
const sumMoney = (...parts: Array<Record<string, number>>): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const part of parts) for (const [cur, v] of Object.entries(part)) out[cur] = (out[cur] ?? 0) + v;
  return out;
};

// The spend that decides the reading order: yuan dominates, other currencies follow, calls come last.
const spendRank = (totals: Record<string, number>, calls: number) => totals["CNY"] || totals["USD"] || calls / 1e9;

/** A call whose tokens no price covers and the provider reported no cost. */
function Unpriced() {
  return <span className="whitespace-nowrap text-ink-4" title="没有服务商返回的费用，service_prices 里也没有覆盖它的单价">未定价</span>;
}

// One line per (service, model): purpose rows of the API summed back to the model.
interface ModelCost {
  service: string;
  model: string | null;
  calls: number;
  retried: number;
  tokensIn: number;
  tokensOut: number;
  actual: Record<string, number>;
  recorded: Record<string, number>;
  estimate: Record<string, number>;
  waste: number;
  failed: number;
}

function costsByModel(rows: AdminCosts["rows"]) {
  const by = new Map<string, ModelCost>();
  for (const r of rows) {
    const key = `${r.service}|${r.model ?? ""}`;
    const t = by.get(key) ?? { service: r.service, model: r.model, calls: 0, retried: 0, tokensIn: 0, tokensOut: 0, actual: {}, recorded: {}, estimate: {}, waste: 0, failed: 0 };
    t.calls += r.calls;
    t.retried += r.retried;
    t.tokensIn += r.tokensIn;
    t.tokensOut += r.tokensOut;
    t.waste += r.wasteCost ?? 0;
    t.failed += r.failedCost ?? 0;
    if (r.actualCost !== null) t.actual[r.currency ?? "CNY"] = (t.actual[r.currency ?? "CNY"] ?? 0) + r.actualCost;
    if (r.recordedCost !== null) t.recorded[r.currency ?? "CNY"] = (t.recorded[r.currency ?? "CNY"] ?? 0) + r.recordedCost;
    if (r.estimate) t.estimate[r.estimate.currency] = (t.estimate[r.estimate.currency] ?? 0) + r.estimate.amount;
    by.set(key, t);
  }
  return [...by.values()];
}

// Cost per call only makes sense in one currency; mixed-currency rows stay silent instead of guessing a rate.
const perCall = (t: { calls: number; totals: Record<string, number> }) => {
  const entries = Object.entries(t.totals);
  return t.calls > 0 && entries.length === 1 ? { amount: entries[0]![1] / t.calls, currency: entries[0]![0] } : null;
};

// A money field as the request takes it: null when left empty (not set), undefined when it is not a number.
const amountOf = (s: string): number | null | undefined => (s.trim() === "" ? null : Number.isFinite(Number(s)) ? Number(s) : undefined);

const toneOfDays = (daysLeft: number) => (daysLeft <= 3 ? "bad" : daysLeft <= 7 ? "warn" : "ok") as "bad" | "warn" | "ok";

// The monthly budget editor: inline like the settings page's quota rows, saved through the audited PUT.
function BudgetEditor({ initial }: { initial: AdminCosts["budget"] }) {
  const { run, pending } = useAdminAction();
  const [v, setV] = useState({
    monthlyCNY: initial.monthlyCNY?.toString() ?? "",
    monthlyUSD: initial.monthlyUSD?.toString() ?? "",
    alertBalance: initial.alertBalance?.toString() ?? "",
  });
  useEffect(() => {
    setV({
      monthlyCNY: initial.monthlyCNY?.toString() ?? "",
      monthlyUSD: initial.monthlyUSD?.toString() ?? "",
      alertBalance: initial.alertBalance?.toString() ?? "",
    });
  }, [initial]);
  const changed = v.monthlyCNY !== (initial.monthlyCNY?.toString() ?? "") || v.monthlyUSD !== (initial.monthlyUSD?.toString() ?? "") || v.alertBalance !== (initial.alertBalance?.toString() ?? "");
  const save = async () => {
    const amounts = { monthlyCNY: amountOf(v.monthlyCNY), monthlyUSD: amountOf(v.monthlyUSD), alertBalance: amountOf(v.alertBalance) };
    if (Object.values(amounts).some((a) => a === undefined || a! < 0)) return toast("金额要填 0 或更大的数，不带逗号；留空表示不设", "error");
    await run("PUT", "/api/admin/costs/budget", amounts, { label: "budget", success: "预算已保存" });
  };
  return (
    <div className="flex flex-wrap items-end gap-3 max-lg:flex-col max-lg:items-stretch">
      <label className="text-[12px] text-ink-3">
        月预算 ¥
        <Input className="mt-1 w-28 max-lg:w-full" inputMode="decimal" value={v.monthlyCNY} onChange={(e) => setV({ ...v, monthlyCNY: e.target.value })} placeholder="不设" />
      </label>
      <label className="text-[12px] text-ink-3">
        月预算 $
        <Input className="mt-1 w-28 max-lg:w-full" inputMode="decimal" value={v.monthlyUSD} onChange={(e) => setV({ ...v, monthlyUSD: e.target.value })} placeholder="不设" />
      </label>
      <label className="text-[12px] text-ink-3">
        余额告警阈值
        <Input className="mt-1 w-28 max-lg:w-full" inputMode="decimal" value={v.alertBalance} onChange={(e) => setV({ ...v, alertBalance: e.target.value })} placeholder="不告警" />
      </label>
      <FormActions className="justify-end lg:contents">
        <Button size="sm" busy={pending === "budget"} disabled={!changed} onClick={save}>保存</Button>
      </FormActions>
    </div>
  );
}

const limitMoney = (value: number) => value > 0 && value < 0.001 ? "<¥0.001" : money(value);

// The hard cap editor: the month's limit and the rate a USD-priced call is converted at, through the audited PUT.
function HardCapEditor({ initial, used }: { initial: AdminCosts["hardCap"]; used: number }) {
  const { run, pending } = useAdminAction();
  const [v, setV] = useState({ monthlyCNY: initial.monthlyCNY?.toString() ?? "", usdCny: initial.usdCny?.toString() ?? "" });
  useEffect(() => {
    setV({ monthlyCNY: initial.monthlyCNY?.toString() ?? "", usdCny: initial.usdCny?.toString() ?? "" });
  }, [initial]);
  const cap = amountOf(v.monthlyCNY);
  const limits = cap && cap > 0 ? spendLimits(cap) : null;
  const changed = v.monthlyCNY !== (initial.monthlyCNY?.toString() ?? "") || v.usdCny !== (initial.usdCny?.toString() ?? "");
  const save = async () => {
    const amounts = { monthlyCNY: amountOf(v.monthlyCNY), usdCny: amountOf(v.usdCny) };
    // Checked here: a value the request cannot carry ("3,000") would otherwise go out as null and clear
    // the cap. Left empty is a null of its own: no cap, or no rate.
    if (Object.values(amounts).some((a) => a === undefined || (a !== null && a <= 0))) return toast("金额要填大于 0 的数，不带逗号；留空表示不设", "error");
    await run("PUT", "/api/admin/costs/hard-cap", amounts, { label: "hardCap", success: "硬上限已保存" });
  };
  return (
    <div className="flex flex-wrap items-end gap-3 max-lg:flex-col max-lg:items-stretch">
      <label className="text-[12px] text-ink-3">
        月度硬上限 ¥
        <Input className="mt-1 w-28 max-lg:w-full" inputMode="decimal" value={v.monthlyCNY} onChange={(e) => setV({ ...v, monthlyCNY: e.target.value })} placeholder="不拦" />
      </label>
      <label className="text-[12px] text-ink-3">
        美元兑人民币汇率{initial.usdCny === null && "（未设置）"}
        <Input className="mt-1 w-28 max-lg:w-full" inputMode="decimal" value={v.usdCny} onChange={(e) => setV({ ...v, usdCny: e.target.value })} placeholder="每美元折合人民币" />
      </label>
      <FormActions className="justify-end lg:contents">
        <Button size="sm" busy={pending === "hardCap"} disabled={!changed} onClick={save}>保存</Button>
      </FormActions>
      <div aria-live="polite" className="basis-full text-[12px] leading-5 text-ink-3">
        {limits && cap ? <>
          辅助处理上限 {limitMoney(limits.auxiliary)} · 付费查新上限 {limitMoney(limits.collection)} · 核心独享区间 {limitMoney(limits.coreReserve)}
          {initial.monthlyCNY !== null && <> · 扣除本月已结算与预留后，核心最多还可用 {limitMoney(Math.max(0, cap - used))}</>}
          {initial.monthlyCNY === null && <> · 开启时还会计入本月已有消耗及在途预留</>}
          <div>评分、归组和日报等核心任务独享最后至少 {SPEND_PLAN.minCorePercent}% 的额度。各上限按全站累计占用计算。</div>
          {initial.monthlyCNY !== null && used < cap && used >= limits.collection && <div className="text-hot">当前占用已达付费查新上限，只能继续核心处理。</div>}
          {initial.monthlyCNY !== null && used >= cap && <div className="text-hot">当前占用已达此上限，新的付费请求将暂停。</div>}
        </> : cap === null ? "未设硬上限，分层保护不生效。" : null}
      </div>
    </div>
  );
}

const capReason = (reason: string) => (({ month: "额度用完", unpriced: "算不出费用上界", rate: "缺美元汇率" }) as Record<string, string>)[reason] ?? reason;

const PRICE_FIELDS = {
  inputPerMtok: "输入 / 百万 token",
  cachedPerMtok: "缓存 / 百万 token",
  outputPerMtok: "输出 / 百万 token",
  perRequest: "单次上界",
} as const;

// One editable service_prices row: prices the estimates and the hard cap rely on, editable without touching SQL.
function PriceRow({ p }: { p: AdminCosts["prices"][number] }) {
  const { run, pending } = useAdminAction();
  const [editing, setEditing] = useState<"inline" | "dialog" | null>(null);
  const [v, setV] = useState({
    inputPerMtok: p.inputPerMtok?.toString() ?? "",
    cachedPerMtok: p.cachedPerMtok?.toString() ?? "",
    outputPerMtok: p.outputPerMtok?.toString() ?? "",
    perRequest: p.perRequest?.toString() ?? "",
  });
  const save = async () => {
    const rates = { inputPerMtok: amountOf(v.inputPerMtok), cachedPerMtok: amountOf(v.cachedPerMtok), outputPerMtok: amountOf(v.outputPerMtok), perRequest: amountOf(v.perRequest) };
    const bad = Object.values(rates).some((r) => r === undefined || r! < 0);
    // Checked here: a value the request cannot carry would go out as null and wipe the rate.
    if (bad || (rates.perRequest != null && rates.perRequest <= 0)) {
      toast("单价要填 0 或更大的数，不带逗号；单次上界要大于 0；留空表示没有", "error");
      return false;
    }
    const ok = (await run("PUT", "/api/admin/costs/prices", { service: p.service, model: p.model, currency: p.currency, ...rates }, { label: `price-${p.service}-${p.model}`, success: "单价已更新，新的估算立即生效" })) !== null;
    if (ok && editing === "inline") setEditing(null);
    return ok;
  };
  const priceInput = (key: keyof typeof PRICE_FIELDS, className?: string) => (
    <Input className={className} inputMode="decimal" value={v[key]} onChange={(e) => setV({ ...v, [key]: e.target.value })} />
  );
  const fields = Object.keys(PRICE_FIELDS) as Array<keyof typeof PRICE_FIELDS>;
  return (
    <tr className={`border-b border-line/70 last:border-0 ${editing === "inline" ? "lg:bg-bg-sunk" : ""}`}>
      <td className="px-3 py-2 font-mono text-[12px]">
        <TableKey>
          {p.service}
          <div className="mt-1 font-sans lg:hidden"><Button size="sm" onClick={() => setEditing("dialog")}>改价</Button></div>
        </TableKey>
      </td>
      <td className="px-3 py-2 font-mono text-[12px]">{p.model || "（全服务通用价）"}</td>
      <td className="px-3 py-2 text-right">{p.currency}</td>
      {fields.map((k) => (
        <td key={k} className={`py-2 text-right ${editing === "inline" ? "px-2" : "px-3 font-mono text-[12px]"}`}>
          {editing === "inline" ? priceInput(k, "w-24") : p[k] ?? "—"}
        </td>
      ))}
      <td className="px-3 py-2 text-right max-lg:p-0">
        {editing === "inline" ? (
          <span className="inline-flex gap-1.5 max-lg:hidden">
            <Button size="sm" busy={pending === `price-${p.service}-${p.model}`} onClick={save}>保存</Button>
            <Button size="sm" onClick={() => setEditing(null)}>取消</Button>
          </span>
        ) : <Button size="sm" className="max-lg:hidden" onClick={() => setEditing("inline")}>改价</Button>}
        <ReasonDialog open={editing === "dialog"} title={`调整单价 · ${p.service}`}
          description={`${p.model || "全服务通用价"} · ${p.currency}`}
          confirmLabel="保存" requireReason={false} busy={pending === `price-${p.service}-${p.model}`}
          onClose={() => setEditing(null)} onSubmit={save}>
          {fields.map((k) => <Field key={k} label={PRICE_FIELDS[k]}>{priceInput(k)}</Field>)}
        </ReasonDialog>
      </td>
    </tr>
  );
}

// A new service_prices row, with no rates yet. Sent as create-only: the row then shows above to be priced, and one
// that exists already is refused (here and by the api) instead of having its rates overwritten with blanks.
function PriceRowAdd({ prices }: { prices: AdminCosts["prices"] }) {
  const { run, pending } = useAdminAction();
  const [v, setV] = useState({ service: "", model: "", currency: "CNY" });
  const save = async () => {
    const row = { service: v.service.trim(), model: v.model.trim(), currency: v.currency };
    if (!row.service) return toast("服务名不能为空", "error");
    if (prices.some((p) => p.service === row.service && p.model === row.model)) return toast("这一行已经有了：点它后面的「改价」", "error");
    if ((await run("PUT", "/api/admin/costs/prices", { ...row, createOnly: true, inputPerMtok: null, cachedPerMtok: null, outputPerMtok: null, perRequest: null }, { label: "price-new", success: "已新增一行，点「改价」填上单价" })) !== null) setV({ service: "", model: "", currency: "CNY" });
  };
  return (
    <div className="flex flex-wrap items-end gap-3 border-t border-line/70 px-4 py-3 max-lg:flex-col max-lg:items-stretch">
      <label className="min-w-0 max-w-full text-[12px] text-ink-3">
        服务（如 jina、deepseek）
        <Input className="mt-1 max-w-full font-mono w-44 max-lg:w-full" value={v.service} onChange={(e) => setV({ ...v, service: e.target.value })} placeholder="service_prices 的 service" />
      </label>
      <label className="min-w-0 max-w-full text-[12px] text-ink-3">
        模型（按次计费的服务留空）
        <Input className="mt-1 max-w-full font-mono w-44 max-lg:w-full" value={v.model} onChange={(e) => setV({ ...v, model: e.target.value })} placeholder="留空 = 全服务通用价" />
      </label>
      <label className="text-[12px] text-ink-3">
        币种
        <Select className="mt-1 w-24 max-lg:w-full" value={v.currency} onChange={(e) => setV({ ...v, currency: e.target.value })}>
          <option value="CNY">CNY</option>
          <option value="USD">USD</option>
        </Select>
      </label>
      <FormActions className="justify-end lg:contents">
        <Button size="sm" busy={pending === "price-new"} onClick={save}>新增一行</Button>
      </FormActions>
    </div>
  );
}

export default function CostsAdmin({ loaderData: c }: Route.ComponentProps) {
  const isLocal = (service: string) => c.localServices.includes(service);
  const byModel = costsByModel(c.rows)
    .map((t) => ({ ...t, totals: sumMoney(t.actual, t.recorded, t.estimate) }))
    .sort((a, b) => spendRank(b.totals, b.calls) - spendRank(a.totals, a.calls));
  // Purposes first, then the models inside one purpose by spend: same-task models sit side by side.
  const byPurpose = c.rows
    .map((r) => {
      const currency = r.currency ?? "CNY";
      const cell = {
        actual: r.actualCost !== null ? { [currency]: r.actualCost } : {},
        recorded: r.recordedCost !== null ? { [currency]: r.recordedCost } : {},
        estimate: r.estimate ? { [r.estimate.currency]: r.estimate.amount } : {},
      };
      return { ...r, cell, totals: sumMoney(cell.actual, cell.recorded, cell.estimate) };
    })
    .sort((a, b) => a.purpose.localeCompare(b.purpose) || spendRank(b.totals, b.calls) - spendRank(a.totals, a.calls));
  const totals = byModel.reduce(
    (a, t) => ({
      calls: a.calls + t.calls,
      retried: a.retried + t.retried,
      tokensIn: a.tokensIn + t.tokensIn,
      tokensOut: a.tokensOut + t.tokensOut,
      waste: a.waste + t.waste,
      failed: a.failed + t.failed,
      actual: sumMoney(a.actual, t.actual),
      recorded: sumMoney(a.recorded, t.recorded),
      estimate: sumMoney(a.estimate, t.estimate),
    }),
    { calls: 0, retried: 0, tokensIn: 0, tokensOut: 0, waste: 0, failed: 0, actual: {} as Record<string, number>, recorded: {} as Record<string, number>, estimate: {} as Record<string, number> },
  );
  const spent = sumMoney(totals.actual, totals.recorded, totals.estimate);
  const costCell = (t: { service?: string; actual: Record<string, number>; recorded: Record<string, number>; estimate: Record<string, number> }) => {
    if (t.service && isLocal(t.service)) return <Badge tone="ok">本地 · 免费</Badge>;
    const guessed = sumMoney(t.recorded, t.estimate);
    return (
      <>
        <div>{moneyTotals(t.actual)}</div>
        {Object.keys(guessed).length ? (
          <div className="text-ink-3" title="调用方记录的估算费用，加上没有费用记录的用量按 service_prices 单价的推算">{moneyTotals(guessed, "≈ ")}</div>
        ) : (
          <Unpriced />
        )}
      </>
    );
  };
  const wasteCell = (waste: number, failed: number) => {
    if (waste <= 0 && failed <= 0) return <span className="text-ink-4">0</span>;
    return (
      <span className={waste / Math.max(1e-9, spent["CNY"] ?? 1) > 0.05 || failed > 0 ? "text-hot" : ""} title={`重试浪费 ≈${money(waste)}；失败与结果未知的尝试 ≈${money(failed)}（可能计费但没有产出）`}>
        {`≈ ${money(waste + failed)}`}
      </span>
    );
  };

  // Runway rows merge accounts that resolve to the same key; platform rows fill in sampling detail.
  const platformRows = [
    ...c.runway.map((r) => {
      const details = c.platform.filter((p) => r.accounts.includes(p.account));
      const fetchedAt = details.map((p) => p.fetchedAt).sort().at(-1) ?? null;
      const balanceSpend = details.reduce((a, p) => (p.spendWindow ? { ...a, [p.currency]: (a[p.currency] ?? 0) + p.spendWindow.amount } : a), {} as Record<string, number>);
      return { runway: r, detail: details[0] ?? null, fetchedAt, samples: details.reduce((a, p) => Math.max(a, p.samples), 0), balanceSpend };
    }),
    ...c.platform.filter((p) => !c.runway.some((r) => r.accounts.includes(p.account))).map((p) => ({
      runway: null, detail: p, fetchedAt: p.fetchedAt, samples: p.samples,
      balanceSpend: p.spendWindow ? { [p.currency]: p.spendWindow.amount } : {},
    })),
  ];

  const today = beijingDate(Date.now());
  const windowDays = Array.from({ length: c.days }, (_, i) => addDays(today, -(c.days - 1 - i)));
  const daySpend = new Map(c.daily.map((d) => [d.day, d]));
  const maxDaySpend = Math.max(...c.daily.map((d) => d.spend.find((s) => s.currency === "CNY")?.amount ?? 0), 0.01);
  const activeDays = c.daily.length;
  const dailyAverage = sumMoney(...c.daily.flatMap((d) => d.spend.map((s) => ({ [s.currency]: s.amount }))));
  for (const [cur, v] of Object.entries(dailyAverage)) dailyAverage[cur] = v / Math.max(1, activeDays);
  const labelEvery = (day: string, i: number) => (c.days > 31 ? day.endsWith("-01") || i === windowDays.length - 1 : true);
  const staleHours = (at: string | null) => (at ? Math.floor((Date.now() - new Date(at).getTime()) / 3600_000) : null);
  const csvHref = (kind: string) => `/api/admin/costs/export?kind=${kind}&days=${c.days}`;

  // The month budget progress: spent of budget, and where the current pace lands at month end.
  const budgetCNY = c.budget.monthlyCNY;
  const forecastCNY = c.budget.forecast["CNY"] ?? 0;
  const overBudget = budgetCNY != null && forecastCNY > budgetCNY;
  const perSelected = c.outputs.selectedArticles > 0 ? c.outputs.pipelineCost : null;

  // Reservations count in-flight and unknown requests alongside settled spend.
  const capUsed = Math.round((c.hardCap.settledCNY + c.hardCap.reservedCNY) * 1e6) / 1e6;
  const capLeft = c.hardCap.monthlyCNY !== null ? c.hardCap.monthlyCNY - capUsed : null;
  const capSpentUp = capLeft !== null && capLeft <= 0;

  return (
    <AdminPage
      title="成本"
      subtitle="平台余额每 15 分钟采样一次。月度预算用于提醒，硬上限用于拦截付费请求。直连 DeepSeek 按已核实的时段计价，其他情况按已录单价估算。"
      actions={
        <FilterChips
          param="days"
          options={[
            { value: "1", label: "24 小时" },
            { value: "", label: "7 天" },
            { value: "30", label: "30 天" },
            { value: "90", label: "90 天" },
          ]}
        />
      }
    >
      <div className="grid grid-cols-1 gap-3 [overflow-wrap:anywhere] min-[360px]:grid-cols-2 lg:grid-cols-4">
        <Stat label="付费调用" value={num(totals.calls)} hint={`输入 ${num(totals.tokensIn)} / 输出 ${num(totals.tokensOut)} token · 重试 ${num(totals.retried)}`} />
        <Stat
          label={`窗口花费（${c.days} 天）`}
          value={moneyTotals(spent, "≈ ")}
          hint={Object.keys(totals.actual).length ? `账单 ${moneyTotals(totals.actual)}，其余为记录的估算与单价推算` : "服务商未返回账单金额，全部为记录的估算与单价推算"}
        />
        <Stat label="日均消耗" value={moneyTotals(dailyAverage, "≈ ")} hint={`${activeDays} 个有调用的日子平均（全服务）`} />
        <Stat
          label="重试与失败浪费"
          value={moneyTotals({ CNY: totals.waste + totals.failed, USD: 0 }, "≈ ").replace(/ \+ \$0/, "")}
          tone={totals.waste + totals.failed > 0 ? "warn" : "ok"}
          hint={`重试 ≈${money(totals.waste)} · 失败/未知 ≈${money(totals.failed)}（可能计费但没有产出）`}
        />
      </div>

      <div className="mt-5 grid grid-cols-1 gap-5 [overflow-wrap:anywhere]">
        <Card title="月度预算">
          <div className="mb-4"><BudgetEditor initial={c.budget} /></div>
          {budgetCNY != null || c.budget.monthlyUSD != null ? (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {(["CNY", "USD"] as const).filter((cur) => (cur === "CNY" ? budgetCNY != null : c.budget.monthlyUSD != null)).map((cur) => {
                const budget = cur === "CNY" ? budgetCNY : c.budget.monthlyUSD;
                const spentMonth = c.budget.monthSpend[cur] ?? 0;
                const forecast = c.budget.forecast[cur] ?? 0;
                const pct = budget ? Math.min(100, Math.round((spentMonth / budget) * 100)) : 0;
                return (
                  <div key={cur}>
                    <div className="flex flex-wrap items-baseline justify-between text-[13px]">
                      <span>{cur === "CNY" ? "人民币" : "美元"}：本月已花 <span className="num font-semibold">{money(spentMonth, cur)}</span> / 预算 {money(budget ?? 0, cur)}</span>
                      <span className={`num ${overBudget ? "text-hot" : "text-ink-3"}`}>{`预计月底 ${money(forecast, cur)}（${overBudget ? "超" : "未超"}）`}</span>
                    </div>
                    <div className="mt-2 h-2 overflow-hidden rounded-full bg-surface ring-1 ring-line">
                      <span className={`block h-full transition-[width] duration-300 ${overBudget ? "bg-hot" : "bg-accent"}`} style={{ width: `${budget ? Math.min(100, Math.round((forecast / budget) * 100)) : 0}%` }} />
                    </div>
                    <div className="mt-1 text-[11px] text-ink-4">浅色进度条按月底预测画（本月日均 × 当月天数）；花费占比 {pct}%。</div>
                  </div>
                );
              })}
            </div>
          ) : (
            <Empty>上方按币种设置月预算后，这里会显示本月花费与月底预测。超过预算时会发送告警。</Empty>
          )}
          <div className="mt-4 border-t border-line/70 pt-3 text-[12.5px] text-ink-3">
            产出对照：窗口内精选 <span className="num font-semibold">{num(c.outputs.selectedArticles)}</span> 篇、日报 <span className="num font-semibold">{num(c.outputs.reports)}</span> 份；文章流水线（预筛/评分/理解/摘要/结构化）花费 {moneyTotals(perSelected ?? {})}
            {c.outputs.selectedArticles > 0 && perSelected && Object.keys(perSelected).length === 1 ? <>，每篇入选 ≈ <span className="num font-semibold">{money(Object.values(perSelected)[0]! / c.outputs.selectedArticles, Object.keys(perSelected)[0]!)}</span></> : null}。
          </div>
        </Card>

        <Card title="月度硬上限（拦住付费调用）">
          <div className="mb-3"><HardCapEditor initial={c.hardCap} used={capUsed} /></div>
          {c.hardCap.monthlyCNY !== null ? (
            <>
              <div className="text-[13px]">
                本月已结算 <span className="num font-semibold">{limitMoney(c.hardCap.settledCNY)}</span>
                {c.hardCap.openingCNY > 0 && <span className="text-ink-3">（含开启前的 {limitMoney(c.hardCap.openingCNY)}）</span>}
                {c.hardCap.openingUnpriced > 0 && (
                  <Badge tone="warn" title="开启前这个月里没有单价可循的调用：算不出金额，没有计入上面的数。补上单价后重新保存硬上限会按新价重算">另有 {num(c.hardCap.openingUnpriced)} 次调用没有单价、未计入</Badge>
                )}
                ，仍占用 <span className="num font-semibold">{limitMoney(c.hardCap.reservedCNY)}</span>
                ，上限 <span className="num">{limitMoney(c.hardCap.monthlyCNY)}</span>
                <span className={`num ml-2 ${capSpentUp ? "font-semibold text-hot" : "text-ink-3"}`}>{capLeft! > 0 ? `还剩 ${limitMoney(capLeft!)}` : capLeft === 0 ? "已用完" : `已超 ${limitMoney(-capLeft!)}`}</span>
              </div>
              <div className="mt-2 h-2 overflow-hidden rounded-full bg-surface ring-1 ring-line">
                <span className={`block h-full transition-[width] duration-300 ${capSpentUp ? "bg-hot" : "bg-accent"}`} style={{ width: `${Math.min(100, (capUsed / c.hardCap.monthlyCNY) * 100)}%` }} />
              </div>
              {c.hardCap.pace && (
                <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px]">
                  <Badge tone={c.hardCap.pace.mode === "normal" ? "ok" : "warn"}>
                    {{normal: "正常", conserve: "减少普通综述", tight: "优先重点内容", core: "暂停辅助处理", emergency: "暂停付费查新"}[c.hardCap.pace.mode]}
                  </Badge>
                  <span>余下日均目标 {money(c.hardCap.pace.dailyCNY)}</span>
                  <span>本月运行目标 {money(c.hardCap.pace.targetCNY)}</span>
                  <span>按当前进度预计占用 {money(c.hardCap.pace.forecastCNY)}</span>
                </div>
              )}
              <div className="mt-1 text-[11px] text-ink-4">
                {c.hardCap.creditCNY > 0 && <>本月已结算金额已扣除核对过的历史价差 {money(c.hardCap.creditCNY)}。</>}
                付费请求按配置的费用上界预留。直连 DeepSeek 在已核实的错峰时段按折扣结算。尚未确认费用的请求仍占用额度。
                月底预测含预留，美元调用按保存的汇率换算。实际预留取决于硬上限与付费查新上限的差额。
              </div>
              {c.hardCap.refused && (
                <div className="mt-3 text-[12.5px] text-hot">
                  本月被硬上限拒发 <span className="num font-semibold">{num(c.hardCap.refused.refusals)}</span> 次（{bj(c.hardCap.refused.firstAt)} — {bj(c.hardCap.refused.lastAt)}）：
                  {Object.entries(c.hardCap.refused.reasons).map(([reason, n]) => `${capReason(reason)} ${num(n)}`).join("、")}
                  ；按服务：{Object.entries(c.hardCap.refused.services).map(([service, n]) => `${service} ${num(n)}`).join("、")}
                </div>
              )}
            </>
          ) : (
            <Empty>
              没有设硬上限：付费调用只受按次数的限流约束。填一个月度金额保存后，每次付费调用发送前先按费用上界预留，本月已结算加预留超过上限就拒发，被拒的调用不发送。
            </Empty>
          )}
          {c.hardCap.blockers.length ? (
            <div className="mt-3 text-[12.5px]">
              <div className="text-ink-3">硬上限开着时，近 24 小时调过的这些服务现在会被拒发，先在单价表里补齐：</div>
              <ul className="mt-1.5 space-y-1">
                {c.hardCap.blockers.map((b) => (
                  <li key={`${b.service}|${b.model ?? ""}`} className="flex items-center gap-2 font-mono text-[12px]">
                    <span>{b.service}</span>
                    <span className="text-ink-4">{b.model || "（不限模型）"}</span>
                    <Badge tone="warn">{capReason(b.reason)}</Badge>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <div className="mt-3 text-[12.5px] text-ink-4">近 24 小时调过的服务和模型，按现在的单价和汇率都能算出费用上界。</div>
          )}
        </Card>

        <Card title="平台侧余额与跑道" pad={false}>
          {platformRows.length ? (
            <DataTable
              dense
              rows={platformRows}
              rowKey={(row) => `${row.runway?.accounts.join("+") ?? row.detail?.account}`}
              columns={[
                {
                  key: "a",
                  label: "平台 / 账户",
                  render: (row) => (
                    <>
                      <div className="whitespace-nowrap font-mono text-[12px]">{row.runway ? row.runway.accounts[0]!.replace(/_API_KEY$/, "") : row.detail?.service}</div>
                      <div className="whitespace-nowrap font-mono text-[11px] text-ink-4" title={row.runway ? row.runway.accounts.join(" + ") : row.detail?.account ?? ""}>
                        {row.runway ? (row.runway.accounts.length > 1 ? `${row.runway.accounts.length} 把密钥` : row.runway.accounts[0]) : row.detail?.account}
                      </div>
                    </>
                  ),
                },
                {
                  key: "b",
                  label: "余额",
                  align: "right",
                  render: (row) => (
                    <span className="whitespace-nowrap" title={row.detail?.granted ? `其中赠金 ${money(row.detail.granted, row.detail.currency)}` : undefined}>
                      {row.runway ? balanceMoney(row.runway.balance, row.runway.currency) : balanceMoney(row.detail!.balance, row.detail!.currency)}
                      <span className="block text-[11px] text-ink-3">{row.runway?.manual
                        ? `手工快照 ${money(row.runway.manual.amount, row.runway.currency)} · ${row.runway.balance === null ? "费用不完整" : "扣除后续回执估算"}`
                        : "平台快照"}</span>
                      {row.detail && !row.detail.isAvailable && <Badge tone="bad">不可用</Badge>}
                    </span>
                  ),
                },
                {
                  key: "w",
                  label: "近窗消耗（余额差）",
                  align: "right",
                  render: (row) =>
                    Object.keys(row.balanceSpend).length ? (
                      <span className="whitespace-nowrap" title="由相邻快照的余额差推算，充值与赠金发放不计入">{moneyTotals(row.balanceSpend, "≈ ")}</span>
                    ) : (
                      <span className="text-ink-4" title="窗口内快照不足两个，还推算不出消耗">—</span>
                    ),
                },
                {
                  key: "r",
                  label: "日均消耗（回执口径）",
                  align: "right",
                  render: (row) =>
                    row.runway?.dailySpend != null ? (
                      <span className="whitespace-nowrap" title="窗口内有调用的日子（北京日）的平均消耗，按回执费用与单价估算">≈ {money(row.runway.dailySpend, row.runway.currency)} / 天</span>
                    ) : (
                      <span className="text-ink-4" title="窗口内没有可折算的消耗，或消耗币种与余额不同">—</span>
                    ),
                },
                {
                  key: "d",
                  label: "预计还能用",
                  align: "right",
                  render: (row) =>
                    row.runway?.daysLeft != null ? (
                      <Badge tone={toneOfDays(row.runway.daysLeft)} title="余额 ÷ 日均消耗（向下取整）。低于 7 天该留意，低于 3 天该充值了">{row.runway.daysLeft < 0 ? "已用完" : `≈ ${row.runway.daysLeft} 天`}</Badge>
                    ) : (
                      <span className="text-ink-4">未知</span>
                    ),
                },
                {
                  key: "t",
                  label: "采样",
                  render: (row) => {
                    const stale = staleHours(row.fetchedAt);
                    return (
                      <span className="num whitespace-nowrap text-ink-3">
                        {bj(row.fetchedAt)} · {row.samples} 次
                        {!row.runway?.manual && stale !== null && stale >= 2 && <Badge tone="warn" title="余额采样落后：worker 可能停了，跑道数字不再是当前余额">{`采样落后 ${stale} 小时`}</Badge>}
                      </span>
                    );
                  },
                },
              ]}
            />
          ) : (
            <Empty>
              还没有平台余额快照：在 .env 设 PROVIDER_BALANCE_ENABLED=true 后，worker 每 15 分钟采集一次。DeepSeek、MiMo 提供官方余额接口；
              Jina、SocialData 没有，以回执里记录的估算为准。
            </Empty>
          )}
        </Card>

        <Card title="每日消耗（北京日）" right={<span className="num text-[12.5px] text-ink-3">{`${moneyTotals(spent, "合计 ≈")} · ${moneyTotals(dailyAverage, "日均 ≈")} · `}<a className="text-accent underline decoration-accent/35 underline-offset-2 hover:decoration-accent" href={csvHref("daily")}>导出 CSV</a></span>} pad={false}>
          {activeDays ? (
            <div className="overflow-x-auto px-4 py-4" tabIndex={0}>
              <div className="flex h-28 min-w-60 items-end gap-px sm:gap-1">
                {windowDays.map((day) => {
                  const row = daySpend.get(day);
                  const cny = row?.spend.find((s) => s.currency === "CNY")?.amount ?? 0;
                  return (
                    <div
                      key={day}
                      className="flex h-full min-w-0 flex-1 flex-col justify-end"
                      title={`${day}：${row ? `${moneyTotals(sumMoney(...row.spend.map((s) => ({ [s.currency]: s.amount }))))} · ${num(row.calls)} 次` : "没有调用"}`}
                    >
                      <div
                        className={`rounded-t-mark ${row ? "bg-accent/80 hover:bg-accent" : "bg-ink/10"}`}
                        style={{ height: `${row ? Math.max(2, Math.round((cny / maxDaySpend) * 100)) : 4}%` }}
                      />
                    </div>
                  );
                })}
              </div>
              <div className="mt-1.5 flex min-w-60 gap-px text-[10px] sm:gap-1 text-ink-4">
                {windowDays.map((day, i) => (
                  <div key={day} className="min-w-0 flex-1 overflow-visible whitespace-nowrap">
                    {labelEvery(day, i) ? day.slice(5) : ""}
                  </div>
                ))}
              </div>
              <div className="mt-2 text-[12px] text-ink-4">柱高按当日人民币消耗归一，包含按单价推算的费用。灰柱表示当天没有调用。悬停查看各币种金额。</div>
            </div>
          ) : (
            <Empty>这个窗口内没有按日消耗可画</Empty>
          )}
        </Card>

        <Card title="按模型汇总" right={<a className="text-accent underline decoration-accent/35 underline-offset-2 hover:decoration-accent" href={csvHref("models")}>导出 CSV</a>} pad={false}>
          {byModel.length ? (
            <DataTable
              dense
              rows={byModel}
              rowKey={(t) => `${t.service}|${t.model ?? ""}`}
              columns={[
                { key: "s", label: "服务", render: (t) => <span className="whitespace-nowrap font-mono text-[12px]">{t.service}</span> },
                { key: "m", label: "模型", render: (t) => <span className="whitespace-nowrap font-mono text-[12px]">{t.model ?? "—"}</span> },
                { key: "c", label: "调用", align: "right", render: (t) => num(t.calls) },
                { key: "rt", label: "重试", align: "right", render: (t) => (t.retried === 0 ? <span className="text-ink-4">0</span> : <span className={t.retried / Math.max(1, t.calls) > 0.1 ? "text-hot" : ""}>{`${num(t.retried)}（${Math.round((t.retried / Math.max(1, t.calls)) * 100)}%）`}</span>) },
                { key: "t", label: "输入 / 输出 token", align: "right", render: (t) => <span className="whitespace-nowrap">{`${num(t.tokensIn)} / ${num(t.tokensOut)}`}</span> },
                { key: "$", label: "实际 / 估算费用", align: "right", render: (t) => costCell(t) },
                {
                  key: "pc",
                  label: "次均",
                  align: "right",
                  render: (t) => {
                    const pc = perCall(t);
                    return pc ? <span className="whitespace-nowrap" title="窗口内该模型全部费用 ÷ 调用次数">≈ {money(pc.amount, pc.currency)}</span> : <span className="text-ink-4" title="费用跨多种货币，不折算">—</span>;
                  },
                },
                { key: "w", label: "浪费（重试+失败）", align: "right", render: (t) => wasteCell(t.waste, t.failed) },
              ]}
            />
          ) : (
            <Empty>{c.days} 天内没有付费调用</Empty>
          )}
        </Card>

        <Card title="按用途拆分（同用途的模型相邻，按花费排序）" right={<a className="text-accent underline decoration-accent/35 underline-offset-2 hover:decoration-accent" href={csvHref("purposes")}>导出 CSV</a>} pad={false}>
          {byPurpose.length ? (
            <DataTable
              dense
              rows={byPurpose}
              rowKey={(r) => `${r.service}|${r.model ?? ""}|${r.purpose}`}
              columns={[
                { key: "p", label: "用途", render: (r) => <span className="whitespace-nowrap font-mono text-[11.5px] text-ink-3">{Object.hasOwn(PURPOSE_LABEL, r.purpose) ? PURPOSE_LABEL[r.purpose] : r.purpose}</span> },
                { key: "s", label: "服务", render: (r) => <span className="whitespace-nowrap font-mono text-[12px]">{r.service}</span> },
                { key: "m", label: "模型", render: (r) => <span className="whitespace-nowrap font-mono text-[12px]">{r.model ?? "—"}</span> },
                { key: "c", label: "调用", align: "right", render: (r) => num(r.calls) },
                { key: "$", label: "实际 / 估算费用", align: "right", render: (r) => costCell(r.cell) },
                {
                  key: "pc",
                  label: "次均",
                  align: "right",
                  render: (r) => {
                    const pc = perCall(r);
                    return pc ? <span className="whitespace-nowrap" title="窗口内该用途全部费用 ÷ 调用次数">≈ {money(pc.amount, pc.currency)}</span> : <span className="text-ink-4">—</span>;
                  },
                },
                { key: "w", label: "浪费（重试+失败）", align: "right", render: (r) => wasteCell(r.wasteCost ?? 0, r.failedCost ?? 0) },
              ]}
            />
          ) : (
            <Empty>{c.days} 天内没有付费调用</Empty>
          )}
        </Card>

        <div className="grid grid-cols-1 gap-5 xl:grid-cols-2">
          <Card title="最贵的内容 Top 10" right={<a className="text-accent underline decoration-accent/35 underline-offset-2 hover:decoration-accent" href={csvHref("subjects")}>导出 CSV</a>} pad={false}>
            {c.topSubjects.length ? (
              <DataTable
                dense
                rows={c.topSubjects}
                rowKey={(s) => s.subject}
                columns={[
                  { key: "s", label: "内容", render: (s) => <span className="block max-w-56 truncate font-mono text-[11.5px]" title={s.subject}>{s.subject}</span> },
                  { key: "c", label: "调用", align: "right", render: (s) => num(s.calls) },
                  { key: "$", label: "花费", align: "right", render: (s) => (s.cost !== null ? <span className="num">{money(s.cost, s.currency ?? "CNY")}</span> : <span className="text-ink-4">—</span>) },
                ]}
              />
            ) : (
              <Empty>窗口内没有按内容归因的调用</Empty>
            )}
          </Card>

          <Card title="按月汇总（近 6 个北京月）" pad={false}>
            {c.monthly.length ? (
              <DataTable
                dense
                rows={[...c.monthly].reverse()}
                rowKey={(m) => m.month}
                columns={[
                  { key: "m", label: "月份", render: (m) => <span className="num">{m.month}</span> },
                  { key: "$", label: "花费", align: "right", render: (m) => <span className="num">{moneyTotals(sumMoney(...m.spend.map((s) => ({ [s.currency]: s.amount }))))}</span> },
                ]}
              />
            ) : (
              <Empty>还没有跨月的消耗记录</Empty>
            )}
          </Card>
        </div>

        <Card title="单价表（估算与硬上限的依据，改价立即生效且记入审计）" pad={false}>
          {c.prices.length ? (
            <TableScroll>
              <table className="w-full text-[13px] max-lg:min-w-[640px]">
                <thead>
                  <tr className="border-b border-line text-left text-[12px] text-ink-3">
                    <th className="px-3 py-2 font-medium"><TableKey>服务</TableKey></th>
                    <th className="px-3 py-2 font-medium">模型</th>
                    <th className="px-3 py-2 text-right font-medium">币种</th>
                    <th className="px-3 py-2 text-right font-medium">输入 ¥/Mtok</th>
                    <th className="px-3 py-2 text-right font-medium">缓存 ¥/Mtok</th>
                    <th className="px-3 py-2 text-right font-medium">输出 ¥/Mtok</th>
                    <th className="px-3 py-2 text-right font-medium" title="按次计费的服务一次调用最多花多少，硬上限按它预留；按 token 计费的模型留空">单次上界</th>
                    <th className="px-3 max-lg:p-0"><span className="sr-only">操作</span></th>
                  </tr>
                </thead>
                <tbody>
                  {c.prices.map((p) => <PriceRow key={`${p.service}|${p.model}`} p={p} />)}
                </tbody>
              </table>
            </TableScroll>
          ) : (
            <Empty>service_prices 表为空：没有单价的服务显示"未定价"。DeepSeek 与 MiMo 的官方价可从各自价格页抄入。</Empty>
          )}
          <div className="px-4 py-3 text-[12px] text-ink-4">改价只影响之后的估算，历史数据不按新价重算；直连 DeepSeek 仅在已核实的错峰时段自动折算。单次上界给按次计费的服务（Jina、SocialData、大家拉）填，硬上限开着时缺它的调用会被拒发。</div>
          <PriceRowAdd prices={c.prices} />
        </Card>
      </div>
    </AdminPage>
  );
}
