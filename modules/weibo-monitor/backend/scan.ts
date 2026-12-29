import { quietSources } from "@aihot/industry/quiet-sources";
import { isNewsRoundup } from "@aihot/industry/roundups";
import { chromium } from "playwright-core";
import { sql, type Db } from "@aihot/backend/db";
import { credential } from "@aihot/backend/config";
import { spendPace } from "@aihot/backend/operations/spend-pace";
import { IngestError, ingestItems, MAX_ITEMS } from "@aihot/backend/ingest/items";
import { runOwner } from "@aihot/backend/jobs/runs";
import { shutdownSignal } from "@aihot/backend/lib/shutdown";
import { isWeiboPlaceholderUrl } from "@aihot/backend/lib/url";
import { jinaRead } from "@aihot/backend/providers/jina";
import { produceImage } from "@aihot/backend/media/images";
import { BudgetExceededError, completeReceipt } from "@aihot/backend/providers/receipts";
import { accounts, nextDueAt, tickTime } from "./accounts.ts";
import { readTier } from "./party.ts";
import { resolveNewPosts } from "./resolve-links.ts";
import { parseSinaProfile, parseTimeline, selectFirstScanItems, weiboUrlForIngest } from "./timeline.ts";

// Preserve the regular slots even when new priority profiles are due.
const PRIORITY_PER_TICK = 2;
// Thirteen since 2026-12-26. The tiers ask for about 11.5 regular reads a tick, more than ten allowed, so
// ten left a backlog behind whenever a deploy restart cost a few ticks; twelve would only keep pace.
const MAX_ACCOUNTS_PER_TICK = 13;

// Reader 按返回内容计费。只去掉播放器控件和帖子外的转评赞按钮，保留视频、媒体、时间和转发原文。
export const TIMELINE_CHROME = [
  ".video-player.mwb-layer .vjs-text-track-settings",
  ".video-player.mwb-layer .vjs-control-bar",
  "article.weibo-main + footer.m-ctrl-box > div.m-diy-btn",
].join(", ");

interface DueAccount {
  source_id: string;
  next_due_at: Date;
  extra?: boolean;
}

interface Outcome {
  found: number;
  created: number;
  error: string | null;
}

const errorMessage = (error: unknown) => String(error instanceof Error ? error.message : error).slice(0, 1000);

async function finishRun(db: Db, runId: number, status: "ok" | "failed" | "skipped", outcome: Outcome, reader?: string) {
  return db`UPDATE fetch_runs SET status = ${status}, finished_at = now(),
    detail = detail || ${sql.json(reader ? { reader } : {})},
    found_count = ${outcome.found}, new_count = ${outcome.created}, error = ${outcome.error}
    WHERE id = ${runId} AND status = 'running'`;
}

async function recordResult(db: Db, runId: number, sourceId: string, dueAt: Date, outcome: Outcome, receiptId?: number) {
  const ok = outcome.error === null;
  const reader = accounts.get(sourceId)?.profile ?? (receiptId === undefined && ok ? "browser" : "jina");
  const changed = await finishRun(db, runId, ok ? "ok" : "failed", outcome, reader);
  if (!changed.count) return false;
  await db`UPDATE sources SET last_fetch_at = now(), last_ok_at = CASE WHEN ${ok} THEN now() ELSE last_ok_at END,
    last_error = ${outcome.error}, fail_count = CASE WHEN ${ok} THEN 0 ELSE fail_count + 1 END,
    health = CASE WHEN NOT enabled THEN 'paused' WHEN ${ok} THEN 'ok' WHEN fail_count + 1 >= 5 THEN 'failing' ELSE 'degraded' END,
    updated_at = now() WHERE id = ${sourceId} AND kind = 'external'`;
  await db`UPDATE weibo_monitor_due SET next_due_at = ${dueAt} WHERE source_id = ${sourceId}`;
  // The run keeps the result and the articles keep the text. Drop the original timeline from the receipt.
  if (receiptId !== undefined) await completeReceipt(db, receiptId, "text");
  return true;
}

/** The image proxy must actually be able to serve the avatar before it goes near the database. */
async function canShow(avatar: string): Promise<boolean> {
  try {
    await produceImage(avatar, "avatar");
    return true;
  } catch {
    return false;
  }
}

// One browser process per worker, one isolated context per account: launching Chromium for each scan kept
// several workers alive at once. A disconnected browser is dropped so the next scan starts a fresh one.
let sharedBrowser: Promise<import("playwright-core").Browser> | undefined;
let browserInUse = 0;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
const BROWSER_IDLE_MS = 10 * 60_000;
function timelineBrowser() {
  clearTimeout(idleTimer);
  if (!sharedBrowser) {
    const launched = chromium.launch({
      executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: true, timeout: 10_000,
    });
    sharedBrowser = launched;
    launched.then((browser) => browser.on("disconnected", () => {
      if (sharedBrowser === launched) sharedBrowser = undefined;
    }), () => {
      if (sharedBrowser === launched) sharedBrowser = undefined;
    });
  }
  return sharedBrowser;
}
function releaseBrowser() {
  if (browserInUse > 0) return;
  const current = sharedBrowser;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (browserInUse > 0 || sharedBrowser !== current) return;
    sharedBrowser = undefined;
    current?.then((browser) => browser.close()).catch(() => {});
  }, BROWSER_IDLE_MS);
  idleTimer.unref?.();
}

// 仅访问公开移动主页。页面未完整加载时交给原有 Reader 处理，不把访客页当作空时间线。
async function publicProfile(uid: string): Promise<string> {
  browserInUse++;
  let context;
  try {
    context = await (await timelineBrowser()).newContext({
      viewport: { width: 390, height: 844 }, isMobile: true, serviceWorkers: "block", timezoneId: "Asia/Shanghai",
    });
    const page = await context.newPage();
    await page.route("**/*", route => {
      const request = route.request();
      const url = new URL(request.url());
      // 解析图片地址即可。普通访客页只需微博自身的页面与脚本。
      const allowed = /^(?:m\.weibo\.cn|(?:visitor\.)?passport\.weibo\.cn|passport\.weibo\.com|[a-z0-9.-]+\.sinaimg\.cn|js\.t\.sinajs\.cn|static\.geetest\.com|cstaticdun\.126\.net)$/;
      if (url.protocol !== "https:" || url.port || !allowed.test(url.hostname)
          || ["media", "image", "font"].includes(request.resourceType())) return route.abort();
      return route.continue();
    });
    const url = "https://m.weibo.cn/u/" + uid;
    const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 12_000 });
    if (!response?.ok()) throw new Error("Weibo profile unavailable");
    await page.locator("body:has(.mod-fil-n):has(article.weibo-main)").waitFor({ state: "attached", timeout: 8_000 });
    if (page.url() !== url) throw new Error("Unexpected Weibo profile URL");
    await page.locator(TIMELINE_CHROME).evaluateAll(nodes => nodes.forEach(node => node.remove()));
    return await page.content();
  } finally {
    await context?.close().catch(() => {});
    browserInUse--;
    releaseBrowser();
  }
}

export async function readPublicTimeline(uid: string, load = publicProfile) {
  if (!/^[1-9]\d+$/.test(uid)) return null;
  try {
    // 不传预期 UID，让解析器从主页自身读取，避免把跳转或错位页面记到当前作者。
    const timeline = parseTimeline(await load(uid));
    if (timeline.profileUid !== uid || !timeline.items.some(item => item.author && item.publishedAt)) return null;
    return timeline;
  } catch {
    return null;
  }
}

async function readSinaProfile(account: { uid: string; name: string }) {
  if (!/^[1-9]\d+$/.test(account.uid)) throw new Error("Invalid Sina UID");
  const response = await fetch("https://www.sina.cn/media/" + account.uid, {
    redirect: "error", signal: AbortSignal.any([shutdownSignal.signal, AbortSignal.timeout(15_000)]),
  });
  if (!response.ok) throw new Error("Sina profile HTTP " + response.status);
  return parseSinaProfile(await response.text(), account);
}

export function keepIndustryPost(text: string): boolean {
  if (isNewsRoundup(text) || /微博抽奖平台|抽奖详情|恭喜中奖|转发抽奖|转发有奖|现金红包|早安打卡|晚安打卡|每日一抽|一周盘点|一周回顾|限时购车权益/.test(text)) return false;
  return /车|试驾|智驾|驾驶|座舱|底盘|轮胎|电池|充电|闪充|快充|换电|新能源|混动|续航|三电|销量|交付|下线|清关|平行进口|赛道|圈速|电驱|激光雷达|比亚迪|小鹏|问界|鸿蒙智行|蔚来|理想[LiM]|极氪|腾势|吉利|大众安徽|长城|特斯拉|地平线|华为乾崑|小米[SY]|Robotaxi|OTA|DMS|FSD|ADAS|FFR|CarPlay|SUV|PHEV|BEV|ET5|MEGA|SU7|YU7|L[234]级/i.test(text);
}

export async function scanAccount(row: DueAccount, tick: Date, read: typeof readPublicTimeline): Promise<"ok" | "failed" | "budget" | "skipped"> {
  const sourceId = row.source_id;
  const account = accounts.get(sourceId);
  if (!account) return "skipped";
  const [run] = await sql<{ id: number; first: boolean }[]>`
    INSERT INTO fetch_runs (source_id, detail)
    SELECT id, ${sql.json({ owner: await runOwner(), extra: !!row.extra })} FROM sources
    WHERE id = ${sourceId} AND enabled AND kind = 'external'
    RETURNING id, (SELECT last_ok_at FROM sources WHERE sources.id = fetch_runs.source_id) IS NULL AS first`;
  if (!run) return "skipped";

  const dueAt = row.extra ? row.next_due_at : nextDueAt(readTier(account), tick);
  const uid = account.uid;
  let receiptId: number | undefined;
  let timeline: ReturnType<typeof parseTimeline>;
  try {
    const direct = account.profile === "sina" ? await readSinaProfile(account) : await read(uid);
    shutdownSignal.signal.throwIfAborted();
    if (direct) {
      timeline = direct;
    } else if (row.extra) {
      await finishRun(sql, run.id, "skipped", { found: 0, created: 0, error: "extra public read unavailable" });
      return "skipped";
    } else {
      if (credential("collectors", "JINA_API_KEY") && (await spendPace()).emergency) {
        throw new BudgetExceededError("jina", "priority", 3600);
      }
      const page = await jinaRead("https://m.weibo.cn/u/" + uid, {
        purpose: "source_listing",
        subject: "weibo:" + uid,
        round: row.next_due_at.toISOString(),
        waitForSelector: ".wb-item, .card-wrap, article",
        removeSelector: TIMELINE_CHROME,
        renderTimeoutSeconds: 90,
        format: "html",
      });
      receiptId = page.receiptId;
      timeline = parseTimeline(page.markdown, { uid });
    }
  } catch (error) {
    const budget = error instanceof BudgetExceededError;
    const outcome = { found: 0, created: 0, error: errorMessage(error) };
    if (budget || shutdownSignal.signal.aborted) {
      await sql.begin(async tx => {
        const changed = await finishRun(tx, run.id, "skipped", outcome);
        if (budget && changed.count) await tx`UPDATE weibo_monitor_due SET next_due_at = ${dueAt} WHERE source_id = ${sourceId}`;
      });
      return budget ? "budget" : "skipped";
    }
    await sql.begin(tx => recordResult(tx, run.id, sourceId, dueAt, outcome, receiptId));
    return "failed";
  }

  const { items, avatar } = timeline;
  const after = account.publishedAfter ? Date.parse(account.publishedAfter) : 0;
  const relevant = items.filter(item => (!after || (item.publishedAt && Date.parse(item.publishedAt) > after))
    && (!account.priority || keepIndustryPost(item.bodyText)));
  const itemsToIngest = run.first ? selectFirstScanItems(relevant) : relevant;
  // Verify the avatar with the image proxy before opening the write transaction: fetching and
  // resizing an uncached image (and its queue wait) must not hold source and article row locks.
  const avatarUsable = avatar !== null && (await canShow(avatar));
  let created: number;
  try {
    created = await sql.begin(async tx => {
      let created = 0;
      // 短帖变成长帖后页面可能直接给出地址。补链已认领、尚未投影的 mid 不能在这里另建一条。
      await tx`SELECT id FROM sources WHERE id = ${sourceId} FOR NO KEY UPDATE`;
      const pending = await tx`SELECT mid FROM weibo_link_pending WHERE source_id = ${sourceId}`;
      const reserved = new Set(pending.map(row => `https://m.weibo.cn/status/${row.mid}`));
      const ready = itemsToIngest.filter(item => !reserved.has(item.url));
      for (let i = 0; i < ready.length; i += MAX_ITEMS) {
        const batch = ready.slice(i, i + MAX_ITEMS).map(item => ({ ...item, url: weiboUrlForIngest(item.url) }));
        created += (await ingestItems({ sourceId, items: batch }, { collectorTx: tx })).created;
      }
      const recorded = await recordResult(tx, run.id, sourceId, dueAt, { found: items.length, created, error: null }, receiptId);
      // 微博图床对无 cookie 的抓取返回 403：头像写库前必须经图片代理验证真的出图（已在事务外验证），
      // 否则页面上就是裂图（11-21 深夜的教训——75 个源被写成抓不到的 wx*.sinaimg.cn 直链）。
      if (!recorded || !avatarUsable) return created;
      await tx.savepoint(sp => sp`
        UPDATE sources SET icon_url = ${avatar}
        WHERE id IN (${`weibopage-${uid}`}, ${`weibo-${uid}`}) AND icon_url IS DISTINCT FROM ${avatar}
      `).catch(error => {
        console.warn(`Weibo avatar update failed for ${uid}: ${errorMessage(error)}`);
      });
      return created;
    });
  } catch (error) {
    const message = errorMessage(error);
    if (error instanceof IngestError && error.status === 409 || shutdownSignal.signal.aborted) {
      await finishRun(sql, run.id, "skipped", { found: items.length, created: 0, error: message });
      return "skipped";
    }
    // Record health and the next due slot with the failed run and return instead of throwing: an
    // unrecorded account still due at the same timestamp sorts first on every tick and aborts the
    // rest of the batch, starving every account queued behind it.
    await sql.begin(tx => recordResult(tx, run.id, sourceId, dueAt, { found: items.length, created: 0, error: message }, receiptId));
    return "failed";
  }

  // 扫描只看得到首屏：新收进的帖子这会儿一定还在首屏上，当场补链；等例行补链（半小时一轮、每轮 12 个博主）多半已翻出去。
  if (created > 0 && items.some(item => isWeiboPlaceholderUrl(item.url))) {
    try {
      const result = await resolveNewPosts(sourceId);
      if (result?.resolved) console.log(`Weibo ${uid}: resolved ${result.resolved} post links`);
      if (result?.failed) console.warn(`Weibo ${uid}: ${result.failed} resolved post could not be republished`);
    } catch (error) {
      console.warn(`Weibo link resolution failed for ${uid}: ${errorMessage(error).replace(/[\r\n]+/g, " ")}`);
    }
  }
  return "ok";
}

const reviewedPages = [...quietSources].filter(([, rule]) => rule.kind === "external").map(([id]) => id);

export async function extraReads(tick: Date) {
  return sql<DueAccount[]>`WITH pages AS (
    SELECT s.id AS source_id, d.next_due_at, '高管' = ANY(s.tags) AS executive,
      EXISTS (SELECT 1 FROM articles a WHERE a.source_id = s.id AND NOT a.backfill
        AND a.discovered_at >= ${tick}::timestamptz - interval '24 hours') AS active,
      greatest(s.last_fetch_at, (SELECT max(f.started_at) FROM fetch_runs f WHERE f.source_id = s.id)) AS checked
    FROM weibo_monitor_due d JOIN sources s ON s.id = d.source_id
    WHERE s.id = ANY(${reviewedPages}::text[]) AND s.enabled AND s.kind = 'external'
      AND s.last_ok_at IS NOT NULL AND d.next_due_at > ${tick}::timestamptz + interval '10 minutes'
  ), slots AS (
    SELECT *, checked + CASE WHEN executive AND active THEN interval '1 hour'
      WHEN executive THEN interval '2 hours' WHEN active THEN interval '4 hours' END AS due
    FROM pages
  )
  SELECT source_id, next_due_at, true AS extra FROM slots
  WHERE due <= ${tick} ORDER BY due, source_id LIMIT 4`;
}

export async function scanDueAccounts(read = readPublicTimeline) {
  const tick = tickTime(new Date());
  // The worker's singleton schedule serializes these ticks across worker processes.
  const readDue = (priority: boolean, limit: number) => sql<DueAccount[]>`
    SELECT d.source_id, d.next_due_at FROM weibo_monitor_due d JOIN sources s ON s.id = d.source_id
    WHERE d.next_due_at <= ${tick} AND s.enabled AND s.kind = 'external' AND d.source_id = ANY(${[...accounts].filter(([, a]) => !!a.priority === priority).map(([id]) => id)}::text[])
    ORDER BY d.next_due_at, d.source_id LIMIT ${limit}`;
  const due = [...await readDue(true, PRIORITY_PER_TICK), ...await readDue(false, MAX_ACCOUNTS_PER_TICK)];
  const result = { checked: 0, failed: 0, budgetStopped: false };
  // Extra public reads run behind both regular queues. Leave their due times and paid fallback intact.
  due.push(...await extraReads(tick));
  for (const row of due) {
    if (shutdownSignal.signal.aborted) break;
    try {
      const status = await scanAccount(row, tick, read);
      if (status === "budget") {
        result.budgetStopped = true;
        continue;
      }
      if (status === "ok" || status === "failed") result.checked += 1;
      if (status === "failed") result.failed += 1;
    } catch (error) {
      if (shutdownSignal.signal.aborted) break;
      result.checked += 1;
      result.failed += 1;
      console.warn(`Weibo scan failed outside run handling for ${row.source_id}: ${errorMessage(error)}`);
    }
  }
  return result;
}
