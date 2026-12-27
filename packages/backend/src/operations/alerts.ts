// Operations alerts. The person reading them is the site owner, not an engineer: each
// message says what readers see, whether it heals by itself and what, if anything, the owner must do.
//   now   — readers are affected and it has not healed: sent at once, repeated every four hours (站长 2026-12-04：重启瞬间的几分钟积压不值得一小时一吵), recovery reported.
//   today — money at risk or only the owner can act: sent at once, repeated at most daily, recovery reported.
//   later — other follow-ups: one 09:00 list a day for the agent (the owner's only without one). A source's follow-up is
//           closed on its own: a fix removes it, and one judged not worth fixing is closed with a reason.
// A finding with agentOnly is still now or today, but it only wakes the agent: nothing is sent when it
// opens, nothing is sent when it clears, and it stays off the 09:00 digest.
// With an agent taking the alerts (notify/agent.ts), a now or today problem that is not the owner's own
// (Finding.owner) is handed to the agent instead. The owner hears of it when the same problem is handed over
// a third time in a day, or when it is still open HANDED_MS after the handoff, and from then on as above;
// an incident the agent judged not a fault (holdAlert) is not told before its hold ends. The agent is not
// woken for what is the owner's alone (owner "only" or "private"). While the channel to the agent fails, the owner hears everything again.
// The shared hub owns serial execution and retry; accepted events are never dispatched again here.
// Delivery goes through sendAlert (alert webhook or ops chat, internal-chat fallback; off unless FEISHU_INTERNAL_ENABLED).
import { randomUUID } from "node:crypto";
import { statfs } from "node:fs/promises";
import type { AdminCosts } from "@aihot/contracts/admin";
import { addDays, beijingAt, beijingDate, beijingDay, beijingMidnight, beijingStamp, isValidDate, isoWeekLabel, isoWeekRange, monthRange, nightQuiet } from "@aihot/contracts/time";
import { ALERTS, EDITION_TIMES } from "@aihot/site";
import { audit } from "../audit.ts";
import { config, isProduction } from "../config.ts";
import { sql } from "../db.ts";
import { agentConfigured, agentTransportFindings, flushAgentEvents, handoffs, wakeAgent, wakeDigest } from "../notify/agent.ts";
import { adminAlertLink, duration, formatAlert, formatRecovery, formatReturn, sendAlert, type Finding, type Level } from "../notify/feishu.ts";
import { stepsOnService } from "../editorial/models.ts";
import { backupConfigured, KEEP_LOCAL } from "./backup.ts";
import { balanceRunway, balancesEnabled, dailyAttemptCosts, latestProviderBalances } from "./balances.ts";
import { staleEdge } from "./edge-cache.ts";
import { GROUPING_WARN_AFTER_MS, waitingSelectedNews } from "./grouping.ts";
import { upstreamFindings } from "../media/upstream.ts";
import { serverModules } from "../modules.ts";
import { awaitingRelease, budgetMessage, costCapMonthSpend, HARD_CAP_REFUSED_KEY, providerAccessRefused, readCostHardCap, type CostCapRefusal } from "../providers/receipts.ts";
import { dueMonthly, dueWeekly } from "../reports/compose.ts";
import { SOURCE_PROBLEMS, sourceHealth } from "../sources/health.ts";

const REPEAT_MS: Record<Exclude<Level, "later">, number> = { now: 4 * 3600_000, today: 24 * 3600_000 };
/**
 * How long the agent has a problem before the owner hears of it too: readers affected now, the first hourly
 * reminder; otherwise time to ship a fix and retry it once (10-19..10-21 the agent closed its alerts within 25 minutes).
 */
const HANDED_MS: Record<Exclude<Level, "later">, number> = { now: 3600_000, today: 3 * 3600_000 };
/** The handoff that tells the owner a problem keeps coming back, counted over a day; told at most once a day. */
const RETURNS = 3;
const DAY_MS = 86_400_000;

function alertAdminPath(key: string): NonNullable<Finding["adminPath"]> {
  if (key.startsWith("cost.") || key.startsWith("provider.") || key.startsWith("budget.month.")) return "/admin/costs";
  if (key.startsWith("budget.day.") || key === "webhook.transport") return "/admin/settings";
  if (key === "content.fetch") return "/admin/sources?health=failing";
  if (key.startsWith("sources.")) return "/admin/sources";
  if (key.startsWith("traffic.")) return "/admin/traffic";
  if (key.startsWith("deliveries.")) return "/admin/runs#deliveries";
  if (key.startsWith("receipts.")) return "/admin/runs#receipts";
  if (key.startsWith("queue.")) return "/admin/runs#queues";
  if (key.startsWith("report.") || key.startsWith("backup.") || key.startsWith("seo.") || key === "ops.stuck") return "/admin/runs#scheduled-jobs";
  if (key === "ops.interrupted" || key === "ops.unclean-exit") return "/admin/runs#processes";
  return "/admin/runs";
}

// Valves default off: read at call time, only an explicit "true" turns them on.
const collecting = () => process.env.COLLECT_ENABLED === "true";
const modelsOn = () => process.env.MODEL_CALLS_ENABLED === "true";
/**
 * How long the site may go without a new article before it counts as stalled (ALERT_QUIET_MINUTES, else
 * the site's own setting; small source lists are quieter), and how long while editorial fetches keep
 * succeeding. At most a day: the check looks one day back.
 */
const QUIET_MINUTES = Math.min(Number(process.env.ALERT_QUIET_MINUTES || ALERTS.quietMinutes), 1440);
const QUIET_FETCHING_MINUTES = Math.min(Math.max(ALERTS.quietWhileFetchingMinutes, QUIET_MINUTES), 1440);

/** A check can leave an open incident unverified, without repeating it or announcing recovery. */
type Check = (now: number, open: AlertState, unverified: Set<string>) => Promise<Finding[]>;

/** Everything checked every round, in the order the findings are listed. */
const CHECKS: Check[] = [
  // Readers affected now
  contentCollection,
  sourcesFailing,
  selectedGrouping,
  contentProcessing,
  dailyReportFindings,
  staleEdge,
  periodReportFindings,
  // Money, and things only the owner can do
  providerFindings,
  providerRunwayFindings,
  jinaMonthlyCost,
  refusedDeliveries,
  backupAge,
  interruptedRuns,
  uncleanExitFindings,
  stuckJobsFindings,
  sourceDrift,
  diskSpace,
  upstreamFindings,
  moduleAlerts,
  // Follow-ups
  sourceFollowUps,
  baiduPushFailing,
  unknownOutcomes,
  agentTransportFindings,
  waitingQueues,
  moduleFollowUps,
];

/** Everything wrong right now, with its level. */
export async function collectFindings(now = Date.now(), open?: AlertState, unverified = new Set<string>()): Promise<Finding[]> {
  const announced = open ?? await alertState();
  const out: Finding[] = [];
  for (const check of CHECKS) out.push(...(await check(now, announced, unverified)));
  return out.map((finding) => finding.adminPath ? finding : { ...finding, adminPath: alertAdminPath(finding.key) });
}

// Content flow, judged by outcome: whatever broke (worker, egress proxy, models, queues), readers see
// a site that stops changing. Its persisted backlog survives worker restarts and paused valves.
async function contentCollection(now: number, open: AlertState): Promise<Finding[]> {
  if (!collecting() && !open["content.collect"]) return [];
  const [last] = await sql<{ at: Date | null }[]>`SELECT max(a.discovered_at) AS at FROM articles a
    JOIN sources s ON s.id = a.source_id WHERE s.participation_mode = 'editorial' AND a.discovered_at > now() - interval '1 day'`;
  const quietFor = last?.at ? now - last.at.getTime() : Infinity;
  if (quietFor <= QUIET_MINUTES * 60_000) return [];
  // Fetches still succeeding with nothing new is the sources being quiet, not collection stopping.
  const [fetching] = quietFor <= QUIET_FETCHING_MINUTES * 60_000 ? await sql`SELECT 1 FROM fetch_runs f JOIN sources s ON s.id = f.source_id
    WHERE s.participation_mode = 'editorial' AND f.status = 'ok' AND f.started_at > ${new Date(now - QUIET_MINUTES * 60_000)} LIMIT 1` : [];
  if (fetching) return [];
  // A site without an enabled source has nothing to collect.
  const [anySource] = await sql`SELECT 1 FROM sources WHERE enabled AND participation_mode = 'editorial' LIMIT 1`;
  if (!anySource) return [];
  return [{
    key: "content.collect",
    level: "now",
    title: "网站停止收录新文章",
    impact: last?.at ? `读者看不到新文章：最后一篇收录于 ${beijingStamp(last.at)}` : "读者看不到新文章：一天内没有收录任何文章",
    heals: ALERTS.usualFlow ? `没有，${ALERTS.usualFlow}` : "没有",
    action: "把这条发给 AI 排查处理",
    agentFirst: true,
    detail: quietFor <= QUIET_FETCHING_MINUTES * 60_000
      ? `editorial articles.discovered_at 超过 ${QUIET_MINUTES} 分钟没有新值，期间没有一次成功的 editorial fetch_runs（热度信号单独评估）；查 worker、sources.schedule、出网代理与采集失败`
      : `editorial articles.discovered_at 超过 ${QUIET_FETCHING_MINUTES} 分钟没有新值（采集仍成功也算）；查采集结果为何一直是 new_count=0：解析、去重与入库`,
    since: last?.at ?? undefined,
  }];
}

/**
 * Many sources failing at once points at the site's way out, not at the sources: the site keeps changing
 * with what still works, so the stall above stays quiet. Each enabled source counts by its latest fetch,
 * however long ago: a failing one waits hours before it is fetched again, and collection may be paused or the
 * worker down meanwhile, so only a fetch that works again is recovery. Production, 30 days to 2026-10-28:
 * the egress proxy dropped on 10-05, 10-17 and 10-26 and 23–37% of the sources were failing at the worst;
 * at no other time more than 11.5%. Fewer than 50 failing sources are each one's own follow-up.
 */
const FAILING_SHARE = 0.15;
const FAILING_SOURCES = 50;

async function sourcesFailing(now: number, open: AlertState): Promise<Finding[]> {
  if (!collecting() && !open["content.fetch"]) return [];
  const latest = sql`SELECT r.status, r.error, r.started_at FROM sources s CROSS JOIN LATERAL (
      SELECT status, error, started_at FROM fetch_runs f
      WHERE f.source_id = s.id AND f.status IN ('ok', 'failed')
        AND coalesce(f.error, '') NOT LIKE ${budgetMessage("%", "%")} AND f.started_at <= ${new Date(now)}
      ORDER BY started_at DESC LIMIT 1) r
    WHERE s.enabled`;
  const [r] = await sql<{ fetched: number; failing: number }[]>`
    SELECT count(*)::int AS fetched, count(*) FILTER (WHERE status = 'failed')::int AS failing FROM (${latest}) l`;
  if (!r || r.failing < FAILING_SOURCES || r.failing < r.fetched * FAILING_SHARE) return [];
  const errors = await sql<{ error: string; n: number; first: Date }[]>`
    SELECT left(coalesce(error, ''), 120) AS error, count(*)::int AS n, min(started_at) AS first FROM (${latest}) l
    WHERE status = 'failed' GROUP BY 1 ORDER BY 2 DESC`;
  return [{
    key: "content.fetch",
    level: "now",
    title: "大量信源抓取失败，这些信源的新文章进不来",
    impact: `最近抓取过的 ${r.fetched} 个信源里，${r.failing} 个最近一次抓取失败，读者暂时看不到它们的新文章`,
    heals: "服务器连外网的线路恢复后会按排程重新抓取，这段时间的新文章会晚到；线路不恢复就一直进不来",
    action: "转给 AI 检查出网代理和抓取错误",
    detail: `失败信源占 ${Math.round((r.failing / r.fetched) * 100)}%（门槛 ${FAILING_SHARE * 100}% 且至少 ${FAILING_SOURCES} 个）；常见错误：${errors.slice(0, 3).map((e) => `${e.error || "（无）"} ×${e.n}`).join("；")}`,
    since: new Date(Math.min(...errors.map((e) => e.first.getTime()))),
  }];
}

/** Processing is checked while collection and models run, and while either of its incidents is open. */
const watchingProcessing = (open: AlertState) => (collecting() && modelsOn()) || !!open["content.grouping"] || !!open["content.process"];

async function selectedGrouping(now: number, open: AlertState): Promise<Finding[]> {
  if (!watchingProcessing(open)) return [];
  const waiting = (await waitingSelectedNews()).filter((item) => open["content.grouping"] || now - item.since.getTime() >= GROUPING_WARN_AFTER_MS);
  if (!waiting.length) return [];
  const manual = waiting.filter((item) => item.recovery === "manual").length;
  const receipt = waiting.some((item) => item.recovery === "receipt");
  return [{
    key: "content.grouping",
    level: "now",
    title: "有精选新闻卡在去重确认，暂未发布",
    impact: `${waiting.length} 条已达到精选条件的新闻仍未完成去重确认，还没进入精选，读者可能晚看到这些更新`,
    heals: manual ? `${manual} 条需要人工处理后才能恢复${manual < waiting.length ? "；其余仍在自动恢复" : ""}`
      : receipt ? "仍在等待自动恢复；付费结果未知的请求会在 30 分钟后自动放行一次" : "还会自动重试，但等待已经超过正常范围",
    action: manual ? "转给 AI 处理；核对计费，或在已有恢复授权内如实记录计费未知后放行" : "转给 AI 检查等待原因，避免继续积压",
    detail: waiting.slice(0, 8).map((item) => `${item.articleId}${item.receiptId ? ` 回执 #${item.receiptId}` : ""}${item.error ? `：${item.error.slice(0, 120)}` : ""}`).join("；"),
    since: waiting[0]!.since,
  }];
}

async function contentProcessing(now: number, open: AlertState): Promise<Finding[]> {
  if (!watchingProcessing(open)) return [];
  // An article still new two hours after discovery is overdue, and one failed in the last three hours counts.
  // While an announced incident is open, the windows stay where its first detection put them: time passing
  // cannot remove unfinished articles from it. The alert's duration starts at detection, not article age.
  const incident = open["content.process"];
  const detectedAt = incident ? Math.min(now, Date.parse(incident.since)) : now;
  const overdueBefore = now - 2 * 3600_000;
  const waitingAfter = new Date(detectedAt - 2 * 86400_000);
  const waitingBefore = new Date(incident ? Math.max(overdueBefore, detectedAt) : overdueBefore);
  const failedAfter = new Date(detectedAt - 3 * 3600_000);
  const unfinished = sql`(processing_state = 'new' AND discovered_at > ${waitingAfter} AND discovered_at < ${waitingBefore})
    OR (processing_state = 'failed' AND discovered_at > ${failedAfter})`;
  const [p] = await sql<{ waiting: number; failed: number; oldest: Date | null }[]>`
    SELECT count(*) FILTER (WHERE processing_state = 'new')::int AS waiting,
           count(*) FILTER (WHERE processing_state = 'failed')::int AS failed,
           min(discovered_at) FILTER (WHERE processing_state = 'new') AS oldest
    FROM articles WHERE ${unfinished}`;
  if (p!.waiting < 10 && p!.failed < 20 && !(incident && p!.waiting + p!.failed > 0)) return [];
  const errors = await sql<{ error: string; n: number }[]>`
    SELECT left(coalesce(processing_error, '（无）'), 120) AS error, count(*)::int AS n FROM articles
    WHERE (${unfinished}) AND processing_error IS NOT NULL
    GROUP BY 1 ORDER BY 2 DESC LIMIT 3`;
  return [{
    key: "content.process",
    level: "now",
    title: "新内容卡住了，进不了网站",
    impact: [p!.waiting > 0 && `${p!.waiting} 篇积压文章仍在等待处理`, p!.failed > 0 && `${p!.failed} 篇处理失败的文章仍未补齐`]
      .filter(Boolean)
      .join("；") + "，精选和热点会缺内容",
    heals: p!.failed > 0 ? "已失败的文章需要恢复处理；服务恢复不代表积压已经补齐" : "排队中的文章会继续处理，仍需核实是否完成",
    action: "转给 AI 处理",
    // Article age is useful detail; incident duration starts at first detection.
    detail: [p!.oldest && `最老的一篇 ${beijingStamp(p!.oldest)} 收进`, errors.map((e) => `${e.error}（${e.n}）`).join("；") || "没有记录错误"].filter(Boolean).join("；"),
  }];
}

// Content-group pushes the group's webhook refused (a removed bot, a changed address); nothing resends them.
async function refusedDeliveries(now: number, open: AlertState): Promise<Finding[]> {
  const incident = open["deliveries.failed"];
  const since = new Date((incident ? Date.parse(incident.since) : now) - 86400_000);
  const [refused] = await sql<{ n: number; target: string | null; response: string | null }[]>`
    SELECT count(*)::int AS n, max(t.note) AS target, left(max(d.response), 200) AS response FROM deliveries d JOIN notify_targets t ON t.key = d.target_key
    WHERE d.updated_at > ${since}
      AND (d.status = 'failed' OR (${!!incident} AND (d.status = 'unknown' OR (d.status IN ('pending','sending') AND d.attempts > 0))))
      AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.action = 'delivery.drop'
        AND a.subject = 'delivery:' || d.id AND a.created_at >= d.updated_at)`;
  if (!refused!.n) return [];
  return [{
    key: "deliveries.failed",
    level: "today",
    title: `${refused!.target ?? "内容群"}有推送没发出去`,
    impact: `${refused!.n} 条通知尚未确认送达${refused!.target ?? "内容群"}`,
    heals: "不会自动重发",
    action: "转给 AI 处理；如果推送机器人被移出了群，需要你把它加回去",
    detail: refused!.response ?? "",
  }];
}

async function backupAge(now: number): Promise<Finding[]> {
  const [b] = await sql<{ value: { at: string; uploaded: boolean; filesError?: string } }[]>`SELECT value FROM settings WHERE key = 'backup.last'`;
  if (!backupConfigured()) {
    if (!b) return [];
    return [{ key: "backup.local-only", level: "later", title: "数据库备份只留在本机，没有上传",
      detail: `最近一次 ${beijingStamp(b.value.at)}；本机只保留最近 ${KEEP_LOCAL} 份，机器坏掉就没有备份` }];
  }
  // A failed archive updates backup.last too. Reuse the run history so repeated failures cannot
  // reset the age; before the first success, count from the first attempt rather than from now.
  const [runs] = await sql<{ last_ok: Date | null; first_attempt: Date | null }[]>`
    SELECT max(finished_at) FILTER (WHERE status = 'ok') AS last_ok, min(started_at) AS first_attempt
    FROM job_runs WHERE job = 'ops.backup'`;
  const lastOk = Math.max(runs?.last_ok?.getTime() ?? 0, b?.value.uploaded ? Date.parse(b.value.at) : 0);
  const since = lastOk || runs?.first_attempt?.getTime() || now;
  const age = now - since;
  const state = b?.value.filesError ? `数据库已上传，附件打包失败：${b.value.filesError}` : b?.value.uploaded === false ? "未上传" : "";
  if (age > 50 * 3600_000) {
    return [{
      key: "backup.failed",
      level: "today",
      title: "数据库备份连续两天没成功",
      impact: lastOk ? `万一服务器出事，最近 ${duration(age)} 的数据可能无法完整恢复` : "还没有成功的完整备份，服务器出事时可能无法恢复数据",
      heals: "不会",
      action: "转给 AI 处理",
      detail: `${lastOk ? "最近一次成功" : "首次备份尝试"} ${beijingStamp(since)}${state ? `；${state}` : ""}；看 ops.backup 的运行记录`,
      since: new Date(since),
    }];
  }
  if (!b || !b.value.uploaded || age > 30 * 3600_000) {
    return [{ key: "backup.stale", level: "later", title: "数据库备份超过一天没成功", detail: b ? `最近一次 ${beijingStamp(b.value.at)}${state ? `（${state}）` : ""}；看 ops.backup` : "还没有成功的备份记录" }];
  }
  return [];
}

/**
 * A process that stopped mid-run (the kernel's memory limit, a stop that did not wait for the drain)
 * leaves its runs to the next start, which only closes them: a paid answer in flight is lost, and a
 * backup is not made again. Production, 2026-11-28 to 12-02: 14 such exits left 38 runs, 8 of them
 * backups, and the runs' own records said "skipped", which no alert reads.
 */
async function interruptedRuns(now: number): Promise<Finding[]> {
  const [r] = await sql<{ runs: number; exits: number; first: Date | null; jobs: string[] | null; fetches: number }[]>`
    SELECT count(*) AS runs, count(DISTINCT before->'detail'->'owner'->>'birth') AS exits, min(created_at) AS first,
      array_agg(DISTINCT before->>'job') FILTER (WHERE subject LIKE 'job_runs:%') AS jobs,
      count(*) FILTER (WHERE subject LIKE 'fetch_runs:%') AS fetches
    FROM audit_log WHERE action = 'run.interrupted'
      AND created_at > ${new Date(now - DAY_MS)} AND created_at <= ${new Date(now)}`;
  if (!r?.runs) return [];
  const work = [...(r.jobs ?? []), ...(r.fetches ? [`${r.fetches} 次信源抓取`] : [])].join("、");
  return [{
    key: "ops.interrupted",
    level: "today",
    title: `后台进程意外退出，${r.runs} 个任务被中断`,
    impact: "被打断的付费请求结果未知；备份等定时任务可能未能完成",
    heals: "进程已自动重启；部分队列任务可能重试，需核对最近备份和任务记录",
    action: "转给 AI 处理",
    detail: `过去 24 小时退出 ${r.exits} 次；中断的任务：${work}。多为内存不足：看容器的内存上限和退出码`,
    since: r.first ?? undefined,
  }];
}

async function uncleanExitFindings(now: number): Promise<Finding[]> {
  const rows = await sql<{ key: string; value: { at: string; n: number } }[]>`
    SELECT key, value FROM settings WHERE key LIKE 'alerts.unclean-exit.%' ORDER BY key`;
  const recent = rows.map(({ key, value }) => ({ role: key.slice("alerts.unclean-exit.".length), at: Date.parse(value.at), n: value.n }))
    .filter(({ at }) => at > now - DAY_MS && at <= now);
  if (!recent.length) return [];
  const looping = recent.filter(({ at, n }) => at > now - 3600_000 && n >= 3);
  const roles = (looping.length ? looping : recent).map(({ role }) => role).join("/");
  return [{
    key: "ops.unclean-exit",
    level: looping.length ? "now" : "today",
    title: looping.length ? `${roles} 服务反复异常退出，正在崩溃循环` : `${roles} 服务上次异常退出，已自动重启恢复`,
    impact: "频繁退出会打断采集、处理和网页服务",
    heals: looping.length ? "不会，得先查清每次崩溃的原因" : "本次已恢复",
    action: "转给 AI 处理",
    detail: recent.map(({ role, at, n }) => `${role}：${duration(now - at)}前，${n} 次`).join("；"),
    since: new Date(Math.min(...recent.map(({ at }) => at))),
  }];
}

async function stuckJobsFindings(now: number): Promise<Finding[]> {
  // Backups grow with the data and have their own 30h/50h checks in backupAge.
  const jobs = await sql<{ job: string; n: number; oldest: Date }[]>`
    SELECT job, count(*)::int AS n, min(started_at) AS oldest FROM job_runs
    WHERE status = 'running' AND started_at < ${new Date(now - 4 * 3600_000)} AND job <> 'ops.backup'
    GROUP BY job ORDER BY oldest`;
  if (!jobs.length) return [];
  return [{
    key: "ops.stuck",
    level: "today",
    title: "有定时任务卡住超过 4 小时没结束",
    impact: "卡住的任务占着自己的位置不再运行，它负责的那件事停了",
    heals: "不会，要弄清卡住的原因、结束它之后才会恢复",
    action: "转给 AI 处理",
    detail: jobs.map(({ job, n, oldest }) => `${job}：${n} 次，最久卡了 ${duration(now - oldest.getTime())}`).join("；"),
    since: jobs[0]!.oldest,
  }];
}

const DRIFT_WORDS: Record<string, string> = {
  dbOnManifestMissing: "数据库开着、清单里没有",
  dbOnManifestOff: "清单已停用、数据库还开着",
  manifestOnDbMissing: "清单启用、数据库里没有",
  manifestOnDbOff: "清单启用、数据库里停着",
  configMismatch: "采集配置与清单不同",
};

/** Sources the database and the manifest disagree about, from the latest comparison that says (ops.source-drift). */
async function sourceDrift(now: number): Promise<Finding[]> {
  // A comparison's result is its `problems` array. A record without one (another version's, a damaged one)
  // says nothing: job_runs.detail has no shape to rely on, and one bad record must not end this round's alerts.
  const [run] = await sql<{ started_at: Date; problems: unknown }[]>`
    SELECT started_at, detail->'problems' AS problems FROM job_runs
    WHERE job = 'ops.source-drift' AND status = 'ok' AND jsonb_typeof(detail->'problems') = 'array'
    ORDER BY started_at DESC LIMIT 1`;
  type Problem = { kind: string; id?: string; name?: string | null; autoSelection?: unknown; fields?: unknown };
  const listed = (p: unknown): p is Problem => !!p && typeof p === "object" && typeof (p as Problem).kind === "string";
  const problems: Problem[] = Array.isArray(run?.problems) ? run.problems.filter(listed) : [];
  if (!problems.length) return [];
  const sourceRisks: NonNullable<Finding["sourceRisks"]> = [];
  if (problems.some(p => p.autoSelection === "unexpectedlyAllowed")) sourceRisks.push("selection");
  if (problems.some(p => Array.isArray(p.fields) && (p.fields.includes("site_fulltext") || p.fields.includes("syndicate_fulltext")))) sourceRisks.push("fulltext");
  // The short notification only has twelve slots. Routine parser differences must not hide a live policy change.
  const all = problems.map((p) => {
    const fields = Array.isArray(p.fields) ? p.fields : [];
    const item = (priority: number, label: string) => ({ priority, text: `${label}：${p.name ?? p.id ?? ""}` });
    if (p.autoSelection === "unexpectedlyAllowed") return item(0, "自动精选限制未生效");
    if (fields.includes("site_fulltext") || fields.includes("syndicate_fulltext")) return item(0, "全文权限与清单不同");
    if (fields.includes("participation_mode")) return item(0, "参与方式与清单不同");
    if (p.kind !== "configMismatch") return item(1, DRIFT_WORDS[p.kind] ?? p.kind);
    if (p.autoSelection === "unexpectedlyBlocked") return item(2, "自动精选被意外限制");
    if (fields.includes("tier")) return item(3, "信源分级与清单不同");
    return item(4, DRIFT_WORDS.configMismatch!);
  }).sort((a, b) => a.priority - b.priority).map(p => p.text);
  // A day without a comparison (the worker down, the manifest unreadable) proves nothing: what the last one
  // found stays open until a later one comes back clean. job_runs keeps 30 days; past that the alert lapses.
  const quiet = now - run!.started_at.getTime();
  const stale = quiet >= DAY_MS ? `最近一次比对是 ${duration(quiet)} 前，之后没有跑成，先看定时任务 ops.source-drift 为什么没跑` : "";
  return [{
    key: "sources.drift",
    sourceRisks,
    level: "today",
    owner: true,
    title: `信源清单和数据库对不上（${problems.length} 处）`,
    impact: "采集范围、启停状态或配置与清单不一致，以实际数据库配置为准",
    heals: "核对并同步后，下轮巡检确认恢复",
    action: `先核对管理员改动，再按站长决定同步清单或数据库：${all.slice(0, 12).join("；")}${all.length > 12 ? `；共 ${all.length} 处` : ""}${stale ? `。${stale}` : ""}`,
    detail: `${stale ? `${stale}。` : ""}${all.join("；")}`,
    since: run!.started_at,
  }];
}

export const DISK_USED_ALERT = 0.85;

/** How much of the disk holding `dir` is in use, in bytes; null where it cannot be read, or reads nonsense. */
export async function diskUse(dir: string, read: (dir: string) => Promise<{ blocks: number; bsize: number; bavail: number }> = statfs): Promise<{ used: number; total: number } | null> {
  try {
    const s = await read(dir);
    const block = Number(s.bsize), blocks = Number(s.blocks), avail = Number(s.bavail);
    if (!(Number.isFinite(block) && Number.isFinite(blocks) && Number.isFinite(avail) && block > 0 && blocks > 0 && avail >= 0 && avail <= blocks)) return null;
    // Space reserved for root is nobody's to write with: what is left for the site is bavail.
    return { used: (blocks - avail) * block, total: blocks * block };
  } catch {
    return null;
  }
}

const gigabytes = (bytes: number) => `${Math.round(bytes / 1024 ** 3)} GB`;

/** A reading that can be judged: finite, positive, and not claiming more used than there is. */
const readable = (use: { used: number; total: number }) =>
  Number.isFinite(use.used) && Number.isFinite(use.total) && use.total > 0 && use.used >= 0 && use.used <= use.total;

/** A disk nearly full, as the owner's to clear today; `use` as diskUse reports it. */
export function diskFinding(use: { used: number; total: number }, dir: string = config.dataDir): Finding[] {
  if (!readable(use) || use.used / use.total < DISK_USED_ALERT) return [];
  return [{
    key: "disk.usage",
    level: "today",
    title: `服务器磁盘快满了（已用 ${Math.round(use.used / use.total * 100)}%）`,
    impact: "磁盘写满后数据库停止写入：网站不再更新，备份失败",
    heals: "不会",
    action: "转给 AI 处理",
    detail: `数据目录 ${dir} 所在磁盘已用 ${gigabytes(use.used)} / ${gigabytes(use.total)}；先看 Docker 构建缓存和系统日志`,
  }];
}

/** An incident already told, when its disk can no longer be read: the same problem, without a number. */
function diskUnreadable(dir: string = config.dataDir): Finding {
  return {
    key: "disk.usage",
    level: "today",
    title: "服务器磁盘快满了（用量读不到）",
    impact: "磁盘写满后数据库停止写入：网站不再更新，备份失败",
    heals: "不会",
    action: "转给 AI 处理",
    detail: `数据目录 ${dir} 所在磁盘的用量这次读不到，上次的告警不算解除；登录服务器用 df -h 查看`,
  };
}

/** A reading that went missing is not a disk that recovered: an incident already told stays open until
 * a reading is below the line, and none starts without a reading. A reading that makes no sense counts
 * as none. */
export function diskCheck(use: { used: number; total: number } | null, open: AlertState, dir: string = config.dataDir): Finding[] {
  if (use && readable(use)) return diskFinding(use, dir);
  return open["disk.usage"] ? [diskUnreadable(dir)] : [];
}

/** The disk the data directory is on. Production alone: a development machine's own disk is not the site's. */
export async function diskSpace(_now: number, open: AlertState): Promise<Finding[]> {
  return isProduction ? diskCheck(await diskUse(config.dataDir), open) : [];
}

/**
 * Baidu's push (operations/baidu-push.ts) failing for a whole day: a revoked token or a site that lost its
 * verification does not heal, while Baidu answering "please retry later" for an hour does. Readers see
 * nothing; new pages reach Baidu later, so it is a follow-up.
 */
async function baiduPushFailing(now: number): Promise<Finding[]> {
  const [r] = await sql<{ since: Date | null; error: string | null }[]>`
    WITH last_ok AS (SELECT max(started_at) AS at FROM job_runs WHERE job = 'seo.baidu-push' AND status = 'ok')
    SELECT min(f.started_at) AS since, (array_agg(f.error ORDER BY f.started_at DESC))[1] AS error
    FROM job_runs f, last_ok
    WHERE f.job = 'seo.baidu-push' AND f.status = 'failed' AND f.started_at > coalesce(last_ok.at, '-infinity') AND f.started_at <= ${new Date(now)}`;
  if (!r?.since || now - r.since.getTime() < DAY_MS) return [];
  return [{
    key: "seo.baidu-push",
    level: "later",
    title: "百度主动推送一天没成功",
    detail: `从 ${beijingStamp(r.since)} 起 seo.baidu-push 一直失败，最近一次：${(r.error ?? "").slice(0, 200)}；401 是令牌失效（百度搜索资源平台 · 普通收录 · API提交 重新取，写进生产 backend.env 的 BAIDU_PUSH_TOKEN），400 site error 是站点掉了验证（首页的 baidu-site-verification 标签）`,
    since: r.since,
  }];
}

/** What the site's modules find. */
async function moduleAlerts(now: number): Promise<Finding[]> {
  const out: Finding[] = [];
  for (const m of serverModules()) if (m.alerts) out.push(...(await m.alerts(now)));
  return out;
}

/**
 * One follow-up per source and problem, so fixing a source removes its own line. A quiet source is left to
 * the weekly report: being slow, or too new to have a rhythm, is nothing anyone can fix, and may never end.
 */
async function sourceFollowUps(now: number): Promise<Finding[]> {
  if (!collecting()) return [];
  return (await sourceHealth(now)).flatMap(group => SOURCE_PROBLEMS.flatMap(p => group[p.problem].map((s): Finding => ({
    key: `sources.${p.problem}.${s.id}`, level: "later", title: `${group.name}信源「${s.name}」${p.title}`,
    adminPath: `/admin/sources/${encodeURIComponent(s.id)}`,
    detail: `${s.id}：${p.describe(s)}；${p.action}`, observedAt: p.observedAt(s) ?? undefined,
  }))));
}

/** Paid requests and content-group pushes whose outcome is not known yet. */
async function unknownOutcomes(): Promise<Finding[]> {
  const out: Finding[] = [];

  const [r] = await sql<{ receipts: number; services: string | null; deliveries: number; targets: string | null }[]>`
    SELECT (SELECT count(*)::int FROM receipts WHERE ${awaitingRelease()}) AS receipts,
           (SELECT string_agg(DISTINCT service || '/' || purpose, '、') FROM receipts WHERE ${awaitingRelease()}) AS services,
           (SELECT count(*)::int FROM deliveries WHERE status = 'unknown') AS deliveries,
           (SELECT string_agg(DISTINCT t.note, '、') FROM deliveries d JOIN notify_targets t ON t.key = d.target_key WHERE d.status = 'unknown') AS targets`;
  if (r!.receipts > 0) {
    out.push({ key: "receipts.unknown", level: "later", title: `${r!.receipts} 个付费请求的结果尚未确认`, detail: `${r!.services}；仍挡住内容发布的请求需核对计费或按已有授权放行` });
  }
  if (r!.deliveries > 0) out.push({ key: "deliveries.unknown", level: "later", title: `${r!.deliveries} 条内容群推送不确定是否送达`, detail: `核对${r!.targets ?? "内容群"}里有没有发出，再标记或补发` });
  return out;
}

/** Runnable jobs (deferred ones excluded) that have waited more than two hours. */
async function waitingQueues(now: number): Promise<Finding[]> {
  const queues = await sql<{ name: string; n: number; oldest: Date }[]>`
    SELECT name, count(*)::int AS n, min(start_after) AS oldest FROM pgboss.job
    WHERE state IN ('created', 'retry') AND start_after <= now() AND name NOT LIKE 'cron.%' GROUP BY 1`;
  return queues.filter((q) => now - q.oldest.getTime() > 2 * 3600_000).map((q): Finding => ({
    key: `queue.${q.name}`, level: "later", title: `后台任务排队超过 2 小时：${q.name}`,
    detail: `${q.n} 个等待，最早的等了 ${duration(now - q.oldest.getTime())}`
      + (q.name === "content.extract-body" && !collecting()
          ? "；采集已关闭（COLLECT_ENABLED 不是 true），这些正文任务不会被消费，打开采集后自动继续"
          : ""),
  }));
}

/** The site's modules' follow-ups. */
async function moduleFollowUps(now: number): Promise<Finding[]> {
  const out: Finding[] = [];
  for (const m of serverModules()) if (m.followUps) out.push(...(await m.followUps(now)));
  return out;
}

/** Current routing describes possible impact; recent failed calls do not prove every step has stopped. */
async function modelStops(service: string, models?: ReadonlySet<string>): Promise<string> {
  const steps = await stepsOnService(service, models);
  return steps.length ? `${steps.join("、")}可能受影响` : "当前没有处理步骤使用这家模型服务";
}
/** `stops` is for the services that are not models; a model service's follows from the steps that use it. */
const PROVIDERS: Record<string, { name: string; where: string; stops?: string }> = {
  llm: { name: "默认模型服务", where: "模型服务商的控制台" },
  zhipu: { name: "智谱", where: "智谱开放平台" },
  dashscope: { name: "阿里云百炼", where: "阿里云百炼控制台" },
  deepseek: { name: "DeepSeek", where: "DeepSeek 开放平台" },
  mimo: { name: "小米 MiMo", where: "小米 MiMo 开放平台" },
  socialdata: { name: "SocialData", stops: "X（推特）上的新内容收不到", where: "SocialData 后台" },
  jina: { name: "Jina", stops: "部分文章取不到正文", where: "Jina 后台" },
  dajiala: { name: "极致了（Dajiala）", stops: "公众号新文章收不到", where: "极致了后台" },
};
const provider = (service: string) => serverModules().find((module) => module.providers?.[service])?.providers?.[service] ?? PROVIDERS[service];
export const providerName = (service: string) => provider(service)?.name ?? service;
export const providerStops = async (service: string, models?: ReadonlySet<string>): Promise<string> => {
  const p = provider(service);
  return p ? (p.stops ?? modelStops(service, models)) : "相关功能停了";
};
export const providerConsole = (service: string) => provider(service)?.where ?? `${service} 后台`;

const REFUSED_PREFIX = "provider.refused.";

/** Paid services that refuse us (no balance, a dead key), and daily budgets used up. */
async function providerFindings(now: number, open: AlertState): Promise<Finding[]> {
  const out: Finding[] = [];
  const ongoing = Object.keys(open).filter(key => key.startsWith(REFUSED_PREFIX)).map(key => key.slice(REFUSED_PREFIX.length).split(":")[0]!);
  const failures = await sql<{ service: string; model: string | null; error: string; n: number; latest: Date }[]>`
    SELECT service, model, error, count(*)::int AS n, max(started_at) AS latest FROM receipt_attempts a
    WHERE status = 'failed' AND (started_at > ${new Date(now - 3600_000)} OR service = ANY(${ongoing})) AND error IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM receipt_attempts good WHERE good.service = a.service AND good.model IS NOT DISTINCT FROM a.model AND good.status = 'received' AND good.started_at > a.started_at)
    GROUP BY service, model, error ORDER BY latest DESC`;
  const models = new Map<string, { service: string; model: string | null; n: number; last: string; latest: number }>();
  for (const p of failures) {
    if (!providerAccessRefused(p.service, p.error)) continue;
    const key = `${REFUSED_PREFIX}${p.service}${p.model === null ? "" : `:${encodeURIComponent(p.model)}`}`;
    const summary = models.get(key) ?? { service: p.service, model: p.model, n: 0, last: p.error.slice(0, 200), latest: p.latest.getTime() };
    summary.n += p.n;
    models.set(key, summary);
  }
  for (const [key, p] of models) {
    if (!open[key] && p.latest <= now - 3600_000) continue;
    const service = p.service;
    const scope = p.model === null ? undefined : new Set([p.model]);
    const unused = scope && !provider(service)?.stops && !(await stepsOnService(service, scope)).length;
    out.push({
      key,
      // "now", not "today": a paid line that refuses every call re-pings every four hours until it is
      // fixed (12-08: SocialData's balance hit zero at 05:00, the single "today" reminder was read at
      // lunch, and X collection stood still for eight hours).
      level: unused ? "later" : "now",
      ...(unused ? {} : { owner: true as const }),
      title: unused ? `${providerName(service)} 的旧模型限制尚未验证` : `${providerName(service)} 拒绝调用，需要核对账号或额度`,
      impact: unused ? "当前处理步骤未使用这些受限模型；旧限制仍未验证" : await providerStops(service, scope),
      heals: "需先恢复访问，再确认失败任务已接续",
      action: `去${providerConsole(service)}看余额、套餐和消费上限；充值或恢复后让 AI 核实调用并补跑刚才失败的任务（后台看着都正常的话，也把这条发给 AI 查原因）`,
      detail: `${p.model !== null ? `模型 ${p.model}；` : ""}最近一次成功后被拒 ${p.n} 次，尚未取得后续成功调用：${p.last}`,
    });
  }
  const capped = await sql<{ service: string; per_day: number; used: number }[]>`
    SELECT b.service, b.per_day, count(a.id)::int AS used FROM budgets b
    JOIN receipt_attempts a ON a.service = b.service AND a.origin = 'live' AND a.started_at > now() - interval '1 day'
    WHERE b.per_day > 0 GROUP BY 1, 2 HAVING count(a.id) >= b.per_day`;
  // SocialData has no balance endpoint, so the cap is the only signal that X collection stopped.
  // On 12-08 it went unnoticed for eight hours when it only reached the agent's 09:00 digest.
  for (const c of capped) {
    out.push({
      key: `budget.day.${c.service}`,
      level: "today",
      title: `${providerName(c.service)} 过去 24 小时的调用额度用完了`,
      impact: `${await providerStops(c.service)}，直到额度随时间腾出来`,
      heals: "会，额度按 24 小时滚动恢复",
      action: "额度随时间滚动恢复；经常出现就让 AI 评估调高这个服务的每日调用上限",
      detail: `24 小时内 ${c.used} 次，上限 ${c.per_day}（budgets 表）`,
    });
  }
  return out;
}

const RUNWAY_PREFIX = "provider.runway.";
const runwayLabel = (accounts: readonly string[]) =>
  accounts.some((account) => account.includes("MIMO")) ? "Mimo"
    : accounts.some((account) => account.includes("SOCIALDATA")) ? "SocialData" : "DeepSeek";
const runwayService = (name: string) => (name === "Mimo" ? "mimo" : name === "SocialData" ? "socialdata" : "deepseek");

/** Balance runway from the provider-balance snapshots (ops.balances, PROVIDER_BALANCE_ENABLED): warn
 * two days before a prepaid account runs dry, so a top-up has time to happen before calls start
 * failing (12-11: DeepSeek hit zero balance at night; scoring and grouping stood still for 8.5 hours
 * until a manual top-up — the refusal alert only fires once the money is already gone). SocialData's
 * snapshots are hand-entered rows: it has no balance endpoint, so someone reads the number off
 * socialdata.tools/app/api-keys after a top-up and a session inserts it (see operations/balances.ts). */
async function providerRunwayFindings(_now: number, open: AlertState, unverified: Set<string>): Promise<Finding[]> {
  const runway = balancesEnabled() ? await balanceRunway(7) : [];
  const keyOf = (entry: typeof runway[number]) => `${RUNWAY_PREFIX}${entry.accounts.join(",")}`;
  // An in-flight SocialData request can temporarily hide the estimate. Require a reliable
  // reading for the same account before resolving a warning, even if a snapshot is missing.
  for (const key of Object.keys(open)) {
    if (key.startsWith(RUNWAY_PREFIX) && !runway.some(entry => keyOf(entry) === key && entry.daysLeft !== null)) unverified.add(key);
  }
  return runway.filter((entry) => entry.daysLeft !== null && entry.daysLeft <= 2).map((entry) => {
    const name = runwayLabel(entry.accounts);
    return {
      key: keyOf(entry),
      level: "today" as const,
      owner: true as const,
      title: `${name} 余额预计 ${entry.daysLeft} 天内用完，记得充值`,
      impact: name === "SocialData"
        ? `余额用完后 X（推特）上的新内容收不到（手工快照扣除后续回执，估算余额 ${entry.balance} ${entry.currency}，近 7 天日均 ${entry.dailySpend !== null ? Math.round(entry.dailySpend * 100) / 100 : "?"} ${entry.currency}）`
        : `余额用完后评分与归组停摆，网站不再更新（余额 ${entry.balance} ${entry.currency}，近 7 天日均 ${entry.dailySpend !== null ? Math.round(entry.dailySpend * 100) / 100 : "?"} ${entry.currency}）`,
      heals: "充值后自动恢复；恢复前已有的调用失败也会自动接续",
      action: name === "SocialData"
        ? `去 ${providerConsole("socialdata")}充值；充值后把新余额告诉 AI，让它补一行 provider_balances（service=socialdata），预估才准`
        : `去 ${providerConsole(runwayService(name))} 充值；充完让 AI 核实调用已恢复`,
      detail: `账户 ${entry.accounts.join("、")}`,
    };
  });
}

/** Jina charges recorded since the start of the Beijing calendar month. */
async function jinaMonthlyCost(now: number): Promise<Finding[]> {
  const start = beijingMidnight(`${beijingDate(now).slice(0, 7)}-01`);
  const [{ cost }] = await sql<[{ cost: number }]>`
    SELECT coalesce(sum(cost), 0) AS cost FROM (
      SELECT cost FROM receipt_attempts WHERE service = 'jina' AND origin = 'live'
        AND started_at >= ${start} AND started_at <= ${new Date(now)}
      UNION ALL
      SELECT r.cost FROM receipts r WHERE r.service = 'jina' AND r.created_at >= ${start} AND r.created_at <= ${new Date(now)}
        AND NOT EXISTS (SELECT 1 FROM receipt_attempts a WHERE a.receipt_id = r.id)
    ) charges`;
  const threshold = Number(process.env.ALERT_JINA_COST_CNY || 8);
  if (cost > threshold) {
    return [{
      key: "budget.month.jina",
      level: "today",
      owner: "only",
      title: "Jina 本月费用超过提醒门槛",
      impact: `读者照常使用网站。Jina 本月累计 ${cost} 元，提醒门槛为 ${threshold} 元`,
      heals: "下月会重新累计，本月已花的费用不会减少",
      action: "决定是否提高 Jina 预算，或减少使用 Jina 的信源",
    }];
  }
  return [];
}

const COST_BALANCE_PREFIX = "cost.balance.";
const PRICE_KEY = "cost.prices.missing";
type CostBudget = Partial<Pick<AdminCosts["budget"], "alertBalance" | "monthlyCNY" | "monthlyUSD">>;

function addDailyCNY(totals: Map<string, number>, day: string, spend: { amount: number; currency: string }[]) {
  const cny = spend.reduce((sum, item) => item.currency === "CNY" ? sum + item.amount : sum, 0);
  totals.set(day, (totals.get(day) ?? 0) + cny);
}

async function costSpendFindings(now: number, today: string, spikeKey: string | null, budgetKey: string, budgets: CostBudget): Promise<Finding[]> {
  const yesterday = addDays(today, -1);
  const month = monthRange(today.slice(0, 7))!;
  const hasBudget = budgets.monthlyCNY != null || budgets.monthlyUSD != null;
  const spikeStart = addDays(yesterday, -7);
  // Both spend checks share the same pricing pass. The spike compares only completed Beijing days.
  const from = spikeKey && (!hasBudget || spikeStart < month.start) ? spikeStart : month.start;
  const usage = await dailyAttemptCosts(beijingMidnight(from), hasBudget ? new Date(now) : beijingMidnight(today));
  const dailyCNY = new Map<string, number>();
  const monthSpend = { CNY: 0, USD: 0 };
  for (const { day, spend } of usage) {
    if (spikeKey && day < today) addDailyCNY(dailyCNY, day, spend);
    for (const { amount, currency } of spend) {
      if (day >= month.start && (currency === "CNY" || currency === "USD")) monthSpend[currency] += amount;
    }
  }
  const findings: Finding[] = [];
  const yesterdaySpend = dailyCNY.get(yesterday) ?? 0;
  if (spikeKey && yesterdaySpend > 10) {
    const baseline = [...dailyCNY].filter(([day]) => day < yesterday).slice(-7).map(([, amount]) => amount);
    if (baseline.length < 7) {
      // Quiet days can push the baseline outside the first window. Price only the missing active days.
      const before = beijingMidnight(from);
      const [older] = await sql<{ first_day: string | null }[]>`
        SELECT to_char(min(day), 'YYYY-MM-DD') AS first_day FROM (
          SELECT DISTINCT (started_at AT TIME ZONE 'Asia/Shanghai')::date AS day
          FROM receipt_attempts WHERE origin = 'live' AND started_at < ${before}
          ORDER BY day DESC LIMIT ${7 - baseline.length}
        ) days`;
      if (older?.first_day) {
        const olderCNY = new Map<string, number>();
        for (const { day, spend } of await dailyAttemptCosts(beijingMidnight(older.first_day), before)) {
          addDailyCNY(olderCNY, day, spend);
        }
        baseline.push(...olderCNY.values());
      }
    }
    const average = baseline.reduce((sum, amount) => sum + amount, 0) / 7;
    if (baseline.length === 7 && yesterdaySpend > average * 2) findings.push({
      key: spikeKey, level: "today", title: "昨日消耗突增",
      impact: `${yesterday} 花费 ¥${yesterdaySpend.toFixed(2)}，超过此前 7 个调用活动日日均 ¥${average.toFixed(2)} 的两倍`,
      action: "去后台成本页核对各服务的消耗，确认是否有批量任务或异常调用",
    });
  }
  const over = (["CNY", "USD"] as const).flatMap((currency) => {
    const budget = budgets[`monthly${currency}`];
    const forecast = monthSpend[currency] / Number(today.slice(8)) * Number(month.end.slice(8));
    if (budget == null || forecast <= budget) return [];
    return [`预计 ${currency === "CNY" ? "¥" : "$"}${forecast.toFixed(2)} 超 ${budget} ${currency === "CNY" ? "元" : "美元"}预算`];
  });
  if (over.length) findings.push({
    key: budgetKey, level: "today", title: `本月${over.join("，")}`,
    impact: "按本月截至今天的日均花费推算整月费用",
    action: "去后台成本页核对消耗，决定是否调整用量或预算",
  });
  return findings;
}

async function costPriceFindings(): Promise<Finding[]> {
  const [r] = await sql<{ prices: number; uncosted: number }[]>`
    SELECT (SELECT count(*)::int FROM service_prices) AS prices,
           (SELECT count(*)::int FROM receipt_attempts
             WHERE cost IS NULL AND origin = 'live' AND started_at > now() - interval '1 day') AS uncosted`;
  if (!r || r.prices > 0 || r.uncosted === 0) return [];
  return [{
    key: PRICE_KEY,
    level: "later",
    title: "成本页没有单价，花费无法估算",
    detail: `过去 24 小时 ${r.uncosted} 次付费调用没有费用记录。去后台 → 成本，按供应商价目页录入峰值单价`,
  }];
}

type PrivateNotice = ReturnType<typeof formatAlert> & { id: string; recovery: boolean };

interface AlertEntry {
  title: string;
  since: string;
  /** For a finding over a running count: the count this telling covered, so only what came after is told again. */
  count?: number;
  sentAt?: string;
  undeliveredAt?: string;
  agentOnly?: true;
  privateOwner?: true;
  privateNotice?: PrivateNotice;
  handedAt?: string;
  /** The severity the owner was last told at: an escalation to a higher level tells again inside the window. */
  toldLevel?: Level;
  toldSourceRisks?: Finding["sourceRisks"];
  /** A "told too many times today" message that fell into the quiet window and waits for the morning. */
  pendingReturn?: number;
  costClosed?: true;
}
export type AlertState = Record<string, AlertEntry>;

function undelivered(entry: AlertEntry, now: number): AlertEntry {
  return { ...entry, undeliveredAt: entry.undeliveredAt ?? new Date(now).toISOString() };
}

async function saveAlertEntry(key: string, entry: AlertEntry) {
  await sql`INSERT INTO settings (key, value, updated_by) VALUES ('alerts.state', ${sql.json({ [key]: entry } as never)}, 'alerts')
            ON CONFLICT (key) DO UPDATE SET value = coalesce(settings.value, '{}'::jsonb) || EXCLUDED.value, updated_at = now()`;
}

/** Cost notices use the same persisted state, with a Beijing-day limit even across a balance recovery. */
async function checkCostAlerts(now: number, state: AlertState, sent: string[]) {
  const today = beijingDate(now);
  const spikeKey = `cost.spike.${addDays(today, -1)}`;
  const budgetKey = `cost.overbudget.${today.slice(0, 7)}`;
  const capKey = `cost.hardcap.${today.slice(0, 7)}`;
  const sentToday = (key: string) => {
    const at = state[key]?.sentAt;
    return !!at && beijingDate(at) === today;
  };
  // `progress` is kept with the entry: how much of a running count this telling covered.
  async function tell(finding: Finding, progress: { count?: number } = {}) {
    if (nightQuiet(now)) return;
    if (sentToday(finding.key)) return;
    const open = state[finding.key];
    const since = open ? new Date(open.since) : new Date(now);
    const msg = formatAlert({ ...finding, adminPath: alertAdminPath(finding.key) }, since, now, !!open?.sentAt);
    const entry = { title: finding.title, since: since.toISOString() };
    if (await sendAlert(msg.title, msg.lines) === "sent") {
      const delivered = { ...entry, ...progress, sentAt: new Date(now).toISOString() };
      await saveAlertEntry(finding.key, delivered);
      state[finding.key] = delivered;
      sent.push(finding.key);
    } else {
      state[finding.key] = undelivered({ ...open, ...entry }, now);
    }
  }
  function close(key: string) {
    if (sentToday(key)) state[key] = { ...state[key]!, costClosed: true };
    else delete state[key];
  }

  const [row] = await sql<{ value: CostBudget }[]>`SELECT value FROM settings WHERE key = 'cost.budget'`;
  const { alertBalance, monthlyCNY, monthlyUSD } = row?.value ?? {};
  for (const [key, entry] of Object.entries(state)) {
    if ((entry.costClosed && !sentToday(key)) || (key.startsWith("cost.spike.") && key !== spikeKey)
      || (key.startsWith("cost.overbudget.") && key !== budgetKey) || (key.startsWith("cost.hardcap.") && key !== capKey)) delete state[key];
    else if (key.startsWith(COST_BALANCE_PREFIX) && alertBalance == null) close(key);
  }

  if (alertBalance != null) {
    for (const { account, currency, balance } of await latestProviderBalances()) {
      const key = `${COST_BALANCE_PREFIX}${account}`;
      if (balance === null) continue; // Missing usage is neither a reliable warning nor a recovery.
      if (balance < alertBalance) {
        await tell({
          key, level: "today", title: `${account} 余额低于阈值`,
          impact: `${account === "SOCIALDATA_API_KEY" ? "按回执估算余额" : "当前余额"} ${balance} ${currency}，提醒阈值 ${alertBalance} ${currency}`,
          action: "去服务商控制台核对余额，按需充值",
        });
      } else {
        // Only a snapshot that meets the threshold can confirm recovery.
        const open = state[key];
        if (!open || open.costClosed) continue;
        if (!open.sentAt) {
          close(key);
          continue;
        }
        if (nightQuiet(now)) continue;
        const msg = formatRecovery(open.title, new Date(open.since), now, alertAdminPath(key));
        if (await sendAlert(msg.title, [...msg.lines, `当前余额 ${balance} ${currency}`]) !== "sent") {
          state[key] = undelivered(open, now);
          continue;
        }
        state[key] = { ...open, undeliveredAt: undefined, costClosed: true };
        await saveAlertEntry(key, state[key]!);
        close(key);
        sent.push(`${key}:recovered`);
      }
    }
  }

  const budgets = sentToday(budgetKey) ? {} : { monthlyCNY, monthlyUSD };
  const checkSpike = !sentToday(spikeKey);
  if (checkSpike || budgets.monthlyCNY != null || budgets.monthlyUSD != null) {
    const findings = await costSpendFindings(now, today, checkSpike ? spikeKey : null, budgetKey, budgets);
    if (!sentToday(budgetKey) && !findings.some(({ key }) => key === budgetKey)) delete state[budgetKey];
    for (const finding of findings) await tell(finding);
  }
  // The hard cap refusing to send is the month's spending stopped, or a price missing under the cap.
  // Told once the count passes what the last telling covered: an old count does not come back every
  // day once the prices are entered or the cap is raised. (Times would not do: a refusal noted while
  // this check runs would read as newer than the telling that already includes it.)
  const [refused] = await sql<{ value: CostCapRefusal }[]>`SELECT value FROM settings WHERE key = ${HARD_CAP_REFUSED_KEY}`;
  const refusal = refused?.value;
  if (!sentToday(capKey) && refusal?.month === today.slice(0, 7) && refusal.refusals > (state[capKey]?.count ?? 0)) {
    const spent = refusal.reasons.month ?? 0;
    const month = await costCapMonthSpend(sql, new Date(now));
    const cap = await readCostHardCap();
    const byService = Object.entries(refusal.services).map(([service, n]) => `${providerName(service)} ${n} 次`).join("、");
    await tell({
      key: capKey, level: "today",
      title: spent ? "本月付费额度到了硬上限，付费调用被拒发" : "硬上限开着，但有调用算不出费用上界、发不出去",
      impact: [
        spent && `本月已结算 ¥${month.settledCNY.toFixed(2)}、仍占用 ¥${month.reservedCNY.toFixed(2)}，硬上限 ¥${cap?.monthlyCNY ?? "已取消"}`,
        !spent && `按现在的单价，这些调用在硬上限下发不出去`,
        `本月已拒发 ${refusal.refusals} 次（${Object.entries(refusal.reasons).map(([reason, n]) => reason === "month" ? `额度用完 ${n} 次` : reason === "rate" ? `缺美元汇率 ${n} 次` : `缺单价或单次上界 ${n} 次`).join("，")}）：${byService}`,
      ].filter(Boolean).join("；"),
      heals: spent ? "在途的请求结算后可能退回一部分；站长调高上限，或到下月 1 日" : "不会：补上缺的单价、单次上界或汇率后才恢复",
      action: spent ? "去后台成本页核对消耗：是正常用量就调高硬上限，不是就先查是哪一步在花钱" : "去后台成本页的硬上限一栏看会被拒发的清单，补上单价、单次上界或美元汇率",
    }, { count: refusal.refusals });
  }
  // Missing prices is a "later" follow-up: like the others it waits for the 09:00 digest (sendDigest), not an alert.
}

const GAP_PREFIX = { daily: "report.daily:", weekly: "report.weekly:", monthly: "report.monthly:" } as const;
type GapKind = keyof typeof GAP_PREFIX;
const GAP_KINDS = Object.keys(GAP_PREFIX) as GapKind[];
const gapOf = (stateKey: string): { kind: GapKind; key: string } | undefined => {
  for (const kind of GAP_KINDS) {
    if (!stateKey.startsWith(GAP_PREFIX[kind])) continue;
    const key = stateKey.slice(GAP_PREFIX[kind].length);
    if (kind === "daily" ? !isValidDate(key) : !/^\d{4}-(W\d{2}|\d{2})$/.test(key)) return undefined;
    return { kind, key };
  }
  return undefined;
};
const DAILY_PREFIX = GAP_PREFIX.daily;
const dailyDate = (key: string) => {
  const gap = gapOf(key);
  return gap?.kind === "daily" ? gap.key : undefined;
};
/** Missing dailies are looked for, and announced ones followed, over the last seven Beijing calendar days. */
const dailyScanFrom = (now: number) => addDays(beijingDate(now), -6);
const REPORT_NAMES = { daily: "日报", weekly: "周报", monthly: "月报" } as const;
const SCAN_SPANS = { daily: "七天", weekly: "四周", monthly: "三期" } as const;
const PERIOD_SCAN = {
  weekly: { due: dueWeekly, range: isoWeekRange, previous: isoWeekLabel, count: 4 },
  monthly: { due: dueMonthly, range: monthRange, previous: (date: string) => date.slice(0, 7), count: 3 },
};

function periodScan(kind: keyof typeof PERIOD_SCAN, now: number) {
  const { due, range, previous, count } = PERIOD_SCAN[kind];
  let key = due(new Date(now));
  return Array.from({ length: count }, () => {
    const period = range(key)!;
    const edition = { key, end: period.end };
    key = previous(addDays(period.start, -1));
    return edition;
  });
}

async function alertState(): Promise<AlertState> {
  const [row] = await sql<{ value: AlertState }[]>`SELECT value FROM settings WHERE key = 'alerts.state'`;
  return { ...(row?.value ?? {}) };
}

/** When the owner was last told that a problem keeps coming back, by key, for the last day. */
async function returnsTold(now: number): Promise<Record<string, string>> {
  const [row] = await sql<{ value: Record<string, string> }[]>`SELECT value FROM settings WHERE key = 'alerts.returns'`;
  return Object.fromEntries(Object.entries(row?.value ?? {}).filter(([, at]) => now - Date.parse(at) < DAY_MS));
}

/** A handed-over incident the agent judged not a fault: until when and why. `since` ties it to that incident. */
export interface HeldAlert { since: string; until: string; reason: string; by: string; at: string }

async function savedHolds(): Promise<Record<string, HeldAlert>> {
  const [row] = await sql<{ value: Record<string, HeldAlert> }[]>`SELECT value FROM settings WHERE key = 'alerts.held'`;
  return row?.value ?? {};
}

/**
 * The agent looked at an incident it was handed and judged it not a fault (10-25: a quiet Saturday morning
 * escalated as "停止收录"): the owner is not told of that incident before `until`, a day at most. Past it, or
 * for a later incident, the handoff runs as before. Audited.
 */
export async function holdAlert(key: string, reason: string, until: Date, actor: string, now = Date.now()): Promise<HeldAlert> {
  if (!reason?.trim()) throw new Error("reason is required");
  if (!(until.getTime() > now && until.getTime() <= now + DAY_MS)) throw new Error("hold until a time within the next day");
  const open = (await alertState())[key];
  if (!open?.handedAt || open.sentAt) throw new Error(`not an open incident the agent has and the owner was not told of: ${key}`);
  const before = (await savedHolds())[key] ?? null;
  const held: HeldAlert = { since: open.since, until: until.toISOString(), reason: reason.trim(), by: actor, at: new Date(now).toISOString() };
  await sql.begin(async (tx) => {
    // Merged by key in the row itself, so holds written at the same time all stand; ended ones are dropped here.
    await tx`INSERT INTO settings (key, value, updated_by) VALUES ('alerts.held', ${tx.json({ [key]: held } as never)}, ${actor})
             ON CONFLICT (key) DO UPDATE SET value = coalesce((SELECT jsonb_object_agg(k, v) FROM jsonb_each(settings.value) AS e(k, v)
               WHERE (v->>'until')::timestamptz > ${new Date(now)}), '{}'::jsonb) || EXCLUDED.value,
               updated_by = EXCLUDED.updated_by, updated_at = now()`;
    await audit(actor, "alert.hold", `alert:${key}`, held.reason, before, held, { db: tx });
  });
  return held;
}

async function dailyReportFindings(now: number, open: AlertState): Promise<Finding[]> {
  if (!collecting() || !modelsOn()) return [];
  const today = beijingDate(now);
  const [activity] = await sql<{ first_report: string | null; first_attempt: Date | null }[]>`
    SELECT (SELECT min(key) FROM reports WHERE kind = 'daily') AS first_report,
           (SELECT min(started_at) FROM job_runs WHERE job = 'reports.compose') AS first_attempt`;
  const starts = [activity?.first_report, activity?.first_attempt && beijingDate(activity.first_attempt)]
    .filter((date): date is string => !!date && isValidDate(date)).sort();
  const start = starts[0] ?? today;
  // New gaps and announced editions alike are followed for the scan window; settleReports closes older ones.
  const from = dailyScanFrom(now);
  const dates = new Set(Object.keys(open).map(dailyDate).filter((date): date is string => !!date && date >= from));
  for (let date = from; date <= today; date = addDays(date, 1)) {
    if (date >= start) dates.add(date);
  }
  const overdue = [...dates].filter(date => now >= beijingAt(date, EDITION_TIMES.daily).getTime() + 2 * 3600_000).sort();
  if (!overdue.length) return [];
  const published = new Set((await sql<{ key: string }[]>`SELECT key FROM reports WHERE kind = 'daily' AND key IN ${sql(overdue)}`).map(r => r.key));
  return overdue.filter(date => !published.has(date)).map(date => ({
    key: `${DAILY_PREFIX}${date}`, level: "now",
    title: `${date} 的日报还没生成`, impact: `读者看不到 ${date} 的日报`,
    heals: "尚未补齐；需查看运行记录确认是否需要人工补做",
    action: "把这条发给 AI 排查补跑",
    detail: `reports daily ${date} 不存在；看 reports.compose 的运行记录`,
  }));
}

async function periodReportFindings(now: number): Promise<Finding[]> {
  if (!collecting() || !modelsOn()) return [];
  const [{ first: firstDaily }] = await sql<{ first: string | null }[]>`SELECT min(key) AS first FROM reports WHERE kind = 'daily'`;
  if (!firstDaily) return [];
  const findings: Finding[] = [];
  for (const kind of ["weekly", "monthly"] as const) {
    const overdue = periodScan(kind, now).filter(({ end }) =>
      end >= firstDaily && now >= beijingAt(addDays(end, 1), EDITION_TIMES[kind]).getTime() + 2 * 3600_000).map(({ key }) => key);
    if (!overdue.length) continue;
    const published = new Set((await sql<{ key: string }[]>`SELECT key FROM reports WHERE kind = ${kind} AND key IN ${sql(overdue)}`).map(r => r.key));
    const name = REPORT_NAMES[kind];
    findings.push(...overdue.filter(key => !published.has(key)).map((key): Finding => ({
      key: `${GAP_PREFIX[kind]}${key}`, level: "now",
      title: `${key} 的${name}还没生成`, impact: `读者看不到 ${key} 的${name}`,
      heals: "尚未补齐；需查看运行记录确认是否需要人工补做",
      action: "把这条发给 AI 排查补跑",
      detail: `reports ${kind} ${key} 不存在；看 reports.compose 的运行记录`,
    })));
  }
  return findings;
}

/**
 * Announced editions this round did not find, because generation is paused or they fell out of the scan
 * window. Only an edition that exists has recovered (checkAlerts says so); one still missing stays open
 * quietly within the window, and past it is closed with one message instead of being reminded about forever.
 */
async function settleReports(open: AlertState, found: Set<string>, now: number): Promise<{ missing: Set<string>; sent: string[] }> {
  const missing = new Set<string>();
  const sent: string[] = [];
  const gaps = Object.keys(open).filter((key) => !found.has(key)).map(gapOf);
  for (const kind of GAP_KINDS) {
    const issues = gaps.flatMap(gap => gap?.kind === kind ? [gap.key] : []);
    if (!issues.length) continue;
    const published = new Set((await sql<{ key: string }[]>`SELECT key FROM reports WHERE kind = ${kind} AND key IN ${sql(issues)}`).map(r => r.key));
    const from = kind === "daily" ? dailyScanFrom(now) : periodScan(kind, now).at(-1)!.key;
    for (const issue of issues.filter(issue => !published.has(issue))) {
      const key = `${GAP_PREFIX[kind]}${issue}`;
      const entry = open[key]!;
      if (issue >= from) {
        missing.add(key);
        continue;
      }
      if (entry.sentAt) {
        if (nightQuiet(now)) {
          missing.add(key);
          continue;
        }
        const name = REPORT_NAMES[kind];
        const link = adminAlertLink(alertAdminPath(key));
        if (await sendAlert(`${issue} 的${name}没能补出，停止提醒`, [`读者看不到 ${issue} 的${name}；缺期从 ${beijingStamp(new Date(entry.since))} 起，已超出${SCAN_SPANS[kind]}的检查范围`, ...(link ? [link] : [])]) !== "sent") {
          open[key] = undelivered(entry, now);
          missing.add(key);
          continue;
        }
        sent.push(`${key}:expired`);
      }
      delete open[key];
    }
  }
  return { missing, sent };
}

/**
 * Every 10 minutes: new problems and recoveries of the now/today levels go out; follow-ups wait for 09:00.
 */
export async function checkAlerts(now = Date.now()) {
  const state = await alertState();
  const unverified = new Set<string>();
  const all = await collectFindings(now, state, unverified);
  const handing = agentConfigured() && !all.some((f) => f.key === "webhook.transport");
  const returns = await returnsTold(now);
  const holds = await savedHolds();
  const sent: string[] = [];
  async function tellPrivate(key: string, entry: AlertEntry, message: ReturnType<typeof formatAlert>, recovery = false) {
    const previous = entry.privateNotice;
    const notice = previous ?? { ...message, id: `alert-private-${randomUUID()}`, recovery };
    if (!previous) {
      // The hub may accept a notice before its response is lost. Keep its exact key and text across runs.
      entry = { ...entry, privateNotice: notice };
      await saveAlertEntry(key, entry);
      state[key] = entry;
    }
    const result = await sendAlert(notice.title, notice.lines, notice.id);
    if (result !== "sent") {
      // A disabled channel never tried a new notice. Retry only if it still applies next round.
      state[key] = undelivered({ ...entry, privateNotice: result === "pending" ? notice : previous }, now);
      return;
    }
    if (notice.recovery) delete state[key];
    else state[key] = { ...entry, sentAt: new Date(now).toISOString(), undeliveredAt: undefined, privateNotice: undefined };
    sent.push(notice.recovery ? `${key}:recovered` : key);
  }
  for (const [key, entry] of Object.entries(state)) {
    if (entry.privateNotice) await tellPrivate(key, entry, entry.privateNotice);
  }
  for (const f of all) {
    const open = state[f.key];
    if (open?.privateNotice) continue;
    if (f.level === "later") {
      // Switching before the first check changes the impact, not whether access has recovered.
      if (f.key.startsWith(REFUSED_PREFIX) && !open) state[f.key] = { title: f.title, since: new Date(now).toISOString() };
      continue;
    }
    if (f.agentOnly) {
      const since = open?.since ?? (f.since ?? new Date(now)).toISOString();
      state[f.key] = { title: f.title, since, agentOnly: true };
      continue;
    }
    if (handing && !f.owner && !open?.sentAt && (!open?.undeliveredAt || open.handedAt)) {
      const handedAt = open?.handedAt ?? new Date(now).toISOString();
      const hold = holds[f.key];
      const held = !!hold && hold.since === open?.since && now < Date.parse(hold.until);
      if (held || now - Date.parse(handedAt) < HANDED_MS[f.level]) {
        // Before this round's handoff is published, the earlier ones of the day are counted. A count that
        // fell into the quiet window waits on the entry and is told at the first daytime check.
        const pending = open?.pendingReturn;
        const earlier = pending !== undefined ? pending - 1 : open || returns[f.key] ? 0 : await handoffs(f.key, new Date(now - DAY_MS));
        const told = earlier >= RETURNS - 1;
        // The hold is the agent's call that this is not worth waking anyone for: it defers the summary too.
        if (told && !nightQuiet(now) && !held) {
          const msg = formatReturn(f, earlier + 1);
          if (await sendAlert(msg.title, msg.lines) === "sent") {
            returns[f.key] = new Date(now).toISOString();
            sent.push(`${f.key}:repeated`);
            state[f.key] = { title: f.title, since: open?.since ?? (f.since ?? new Date(now)).toISOString(), handedAt };
            continue;
          }
        }
        state[f.key] = {
          title: f.title,
          since: open?.since ?? (f.since ?? new Date(now)).toISOString(),
          handedAt,
          // Counted but not delivered (quiet hours, a hold, or the channel refused): it waits on the entry.
          ...(told && { pendingReturn: pending ?? earlier + 1 }),
        };
        continue;
      }
    }
    // Only an escalation to a higher level (today's notice turning into a crash loop, say) tells again
    // inside the repeat window; a downgrade waits for the window like any other repeat.
    const escalation = (open?.toldLevel === "today" && f.level === "now")
      || f.sourceRisks?.some(risk => !open?.toldSourceRisks?.includes(risk));
    if (open?.sentAt && !open.undeliveredAt && now - Date.parse(open.sentAt) <= REPEAT_MS[f.level] && !escalation) continue;
    const since = open ? new Date(open.since) : (f.since ?? new Date(now));
    // Claim AI was notified only after the hub actually accepts this incident's wake; persist the occurrence
    // timestamp first so a failed owner send or crash after waking cannot mint a second incident ID on retry.
    let woken = false;
    if (handing && f.agentFirst) {
      if (!open) {
        const entry = { title: f.title, since: since.toISOString() };
        state[f.key] = entry;
        await saveAlertEntry(f.key, entry);
      }
      woken = await wakeAgent({ ...f, since }, now);
    }
    // A problem the agent has had and not closed: the owner learns it is the agent's, and for how long.
    const shown = handing && !f.owner && open?.handedAt
      ? { ...f, heals: `AI 接手 ${duration(now - Date.parse(open.handedAt))} 还没解决`, action: "问问 AI 卡在哪了；需要你动手的它会说明" }
      : woken
        ? { ...f, action: "已自动通知 AI 排查处理，修不好或要你拍板时会再找你；恢复后会再发一条通知" }
        : f;
    const msg = formatAlert(shown, since, now, !!open?.sentAt);
    const entry = { ...open, title: f.title, since: since.toISOString() };
    if (f.owner === "private") {
      await tellPrivate(f.key, { ...entry, privateOwner: true }, msg);
      continue;
    }
    if (nightQuiet(now)) {
      // Keep the incident open without advancing delivery state so the morning check can tell it.
      state[f.key] ??= entry;
      continue;
    }
    if (await sendAlert(msg.title, msg.lines) === "sent") {
      state[f.key] = { ...entry, sentAt: new Date(now).toISOString(), undeliveredAt: undefined,
        toldLevel: f.level, toldSourceRisks: f.sourceRisks, pendingReturn: undefined };
      sent.push(f.key);
    } else {
      state[f.key] = undelivered(entry, now);
    }
  }
  const found = new Set(all.map((f) => f.key));
  const reports = await settleReports(state, found, now);
  sent.push(...reports.sent);
  for (const [key, open] of Object.entries(state)) {
    if (found.has(key) || unverified.has(key) || reports.missing.has(key) || open.privateNotice || key.startsWith("cost.")) continue;
    // An agent-only incident was never told to the owner, so clearing it stays quiet too.
    if (open.agentOnly || !open.sentAt) {
      delete state[key];
      continue;
    }
    const msg = formatRecovery(open.title, new Date(open.since), now, alertAdminPath(key));
    if (open.privateOwner) {
      await tellPrivate(key, open, msg, true);
      continue;
    }
    if (nightQuiet(now)) continue;
    const [dropped] = key === "deliveries.failed" ? await sql`SELECT count(*)::int AS n FROM deliveries d
      WHERE d.status IN ('failed','skipped') AND d.updated_at>${new Date(Date.parse(open.since)-86400_000)}
        AND EXISTS(SELECT 1 FROM audit_log a WHERE a.action='delivery.drop' AND a.subject='delivery:' || d.id AND a.created_at>=d.updated_at)` : [];
    const result = dropped?.n
      ? await sendAlert(`已结束跟进：${open.title}`, [`${dropped.n} 条旧通知已决定不再补发，未确认送达`])
      : await sendAlert(msg.title, msg.lines);
    if (result !== "sent") {
      state[key] = undelivered(open, now);
      continue;
    }
    sent.push(`${key}:${dropped?.n ? "closed" : "recovered"}`);
    delete state[key];
  }
  await checkCostAlerts(now, state, sent);
  await sql`INSERT INTO settings (key, value, updated_by) VALUES ('alerts.state', ${sql.json(state as never)}, 'alerts')
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  await sql`INSERT INTO settings (key, value, updated_by) VALUES ('alerts.returns', ${sql.json(returns)}, 'alerts')
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  // Revisit every open incident: a crash between saving the owner's alert and dispatching cannot lose it.
  // Transport receipts retain IDs across uncertain responses, independently from owner reminders.
  for (const f of all) if (f.level !== "later" && f.key !== "webhook.transport" && f.owner !== "only" && f.owner !== "private" && state[f.key]) {
    await wakeAgent({ ...f, since: new Date(state[f.key]!.since) }, now);
  }
  await flushAgentEvents();
  return { open: Object.keys(state).filter(key => !state[key]!.costClosed), sent };
}

/**
 * What a closure covers. "observed": the failures seen by its time (a fix whose old failures still sit in
 * the window): any new one reopens it, as on 10-17 when HN detail failures went on after "fixed". "ongoing":
 * the condition itself, judged acceptable (an upstream that fails a few times a day and recovers, dates
 * missing by rule): it holds through new failures for a week, then the condition is listed and judged again.
 * A source that stops working is another follow-up (`sources.failing.*`), never covered by either.
 */
export type ClosureScope = "observed" | "ongoing";
const ONGOING_CLOSURE_MS = 7 * 86_400_000;

/** A follow-up someone judged not worth fixing: who, when and why; `until` ends an ongoing closure. */
export interface DismissedFollowUp { title: string; reason: string; by: string; at: string; until?: string }

/** The follow-ups closed as not to be fixed, by key. */
async function savedDismissals(): Promise<Record<string, DismissedFollowUp>> {
  const [row] = await sql<{ value: Record<string, DismissedFollowUp> }[]>`SELECT value FROM settings WHERE key = 'alerts.dismissed'`;
  return row?.value ?? {};
}

/** The closures still covering a current follow-up (ClosureScope). */
export async function dismissedFollowUps(findings?: Finding[], now = Date.now()): Promise<Record<string, DismissedFollowUp>> {
  const current = findings ?? await sourceFollowUps(now);
  return Object.fromEntries(Object.entries(await savedDismissals()).filter(([key, closed]) => {
    const finding = current.find(f => f.key === key);
    if (!finding) return false;
    if (closed.until) return now < Date.parse(closed.until);
    return !finding.observedAt || finding.observedAt.getTime() <= Date.parse(closed.at);
  }));
}

/**
 * Closes a current source follow-up as not to be fixed, with the reason (audited): the digest stops listing
 * it. Only these name one source and one problem; a follow-up that counts many records would hide records
 * that arrive later. `scope` says what it covers (ClosureScope); disappearance also lapses the closure.
 */
export async function dismissFollowUp(key: string, reason: string, actor: string, now = Date.now(), scope: ClosureScope = "observed"): Promise<DismissedFollowUp> {
  if (!reason?.trim()) throw new Error("reason is required");
  const finding = (await sourceFollowUps(now)).find((f) => f.key === key);
  if (!finding) throw new Error(`not a current source follow-up: ${key}`);
  const before = (await savedDismissals())[key] ?? null;
  const dismissed: DismissedFollowUp = { title: finding.title, reason: reason.trim(), by: actor, at: new Date(now).toISOString(),
    ...(scope === "ongoing" ? { until: new Date(now + ONGOING_CLOSURE_MS).toISOString() } : {}) };
  await sql.begin(async (tx) => {
    await tx`INSERT INTO settings (key, value, updated_by) VALUES ('alerts.dismissed', ${tx.json({ [key]: dismissed } as never)}, ${actor})
             ON CONFLICT (key) DO UPDATE SET value = settings.value || EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`;
    await audit(actor, "followup.dismiss", `followup:${key}`, dismissed.reason, before, dismissed, { db: tx });
  });
  return dismissed;
}

/** Undoes a closure (audited): the digest lists the follow-up again while it lasts. Null when it is not closed. */
export async function restoreFollowUp(key: string, reason: string, actor: string): Promise<DismissedFollowUp | null> {
  if (!reason?.trim()) throw new Error("reason is required");
  const before = (await savedDismissals())[key];
  if (!before) return null;
  await sql.begin(async (tx) => {
    await tx`UPDATE settings SET value = value - ${key}::text, updated_by = ${actor}, updated_at = now() WHERE key = 'alerts.dismissed'`;
    await audit(actor, "followup.restore", `followup:${key}`, reason.trim(), before, null, { db: tx });
  });
  return before;
}

/** 09:00: the open follow-ups, one list; nothing when there are none. Closures whose problem is gone lapse here.
 *  Agent-only handoffs stay on the ops list and are not part of the owner's message. */
export async function sendDigest(now = Date.now()) {
  const found = [...(await collectFindings(now)).filter((f) => f.level === "later"), ...await costPriceFindings()];
  const dismissed = await dismissedFollowUps(found, now);
  const lapsed = Object.keys(await savedDismissals()).filter((key) => !dismissed[key]);
  if (lapsed.length) await sql`UPDATE settings SET value = value - ${sql.array(lapsed)}::text[], updated_at = now() WHERE key = 'alerts.dismissed'`;
  const items = found.filter((f) => !dismissed[f.key] && !f.agentOnly);
  const lines = items.map((f, i) => {
    const link = adminAlertLink(f.adminPath ?? alertAdminPath(f.key));
    return [`${i + 1}. ${f.title}`, f.detail && `   ${f.detail}`, link].filter(Boolean).join("\n");
  });
  // Once the hub has the list, the agent works through it alone and passes on what is still the owner's. Without
  // an agent, or when the list did not get through, the owner gets it as before.
  const taken = found.some(f => !dismissed[f.key]) && await wakeDigest(beijingDate(now), lines.length || found.length);
  const toldOwner = lines.length > 0 && !taken;
  if (toldOwner) await sendAlert(`📋 系统日报 · ${beijingDay(now)}`, ["以下事项需要跟进，具体影响见各条说明；可把整条转给 AI 处理。", ...lines]);
  await flushAgentEvents();
  return { items: lines.length, toldOwner };
}
