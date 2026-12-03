/// <reference lib="dom" />

// 每日巡检（站长 2026-12-03）：精选里的微博报道，原帖被作者删除或改成受限可见后，读者点「打开原文」
// 只会落到微博的错误页，站内也再没有可核对的来源——这条报道从所有公开出口下架（withdrawn）。
// 只凭微博自己的两种应答下架：20101「该微博不存在」（作者删了）、20112「暂无查看权限」（改成仅粉丝可见/私密）；
// 网络失败、访客墙、其他错误一律跳过，留到下一次——这几类不能当成内容没了。
// 范围是近 7 天已进精选的微博报道：再老的已经不在首页和事件页主流位置，逐日扫全量不值得。
import { sql } from "@aihot/backend/db";
import { setVisibility } from "@aihot/backend/admin/content";
import { shutdownSignal } from "@aihot/backend/lib/shutdown";
import { chromium, type Browser, type Page } from "playwright-core";

const WEIBO_ORIGIN = "https://m.weibo.cn";
const MOBILE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const ACTOR = "weibo-link-check";

/** 微博 statuses/show 的应答：活着、作者删除（20101）、改成受限可见（20112），其余一律不下结论。 */
export type PostOutcome = "alive" | "deleted" | "restricted" | "unknown";

export function classifyPostStatus(payload: unknown): PostOutcome {
  const body = payload as { ok?: unknown; errno?: unknown } | null;
  if (!body || typeof body !== "object") return "unknown";
  if (body.ok === 1) return "alive";
  if (body.errno === "20101") return "deleted";
  if (body.errno === "20112") return "restricted";
  return "unknown";
}

interface Candidate {
  article_id: string;
  url: string;
  source_id: string;
}

const USELESS_REASON: Record<Exclude<PostOutcome, "alive" | "unknown">, string> = {
  deleted: "原帖已被作者删除（微博返回「该微博不存在」），下架",
  restricted: "原帖已改为受限可见（微博返回「暂无查看权限」），下架",
};

/** 打开一条微博页面，让访客会话建立；接口只有在页面上下文里调用才通得过访客墙。 */
async function seedSession(browser: Browser, uid: string): Promise<Page> {
  const page = await browser.newPage({ userAgent: MOBILE_UA, viewport: { width: 390, height: 844 } });
  await page.addInitScript(() => Object.defineProperty(navigator, "webdriver", { get: () => undefined }));
  await page.goto(`${WEIBO_ORIGIN}/u/${uid}`, { waitUntil: "domcontentloaded", timeout: 45_000 });
  await page.waitForTimeout(3_000);
  return page;
}

async function readStatus(page: Page, mid: string): Promise<unknown> {
  return page.evaluate(async (id) => {
    const response = await fetch(`https://m.weibo.cn/statuses/show?id=${id}`, {
      credentials: "include", headers: { "X-Requested-With": "XMLHttpRequest", Referer: "https://m.weibo.cn/" },
    });
    return response.json().catch(() => null);
  }, mid).catch(() => null);
}

async function withdraw(articleId: string, reason: string): Promise<boolean> {
  // 编辑覆盖带版本号乐观锁：并发写入（另一会话手工下架、编辑覆盖）时重读一次再试。
  for (let attempt = 0; attempt < 2; attempt++) {
    const [row] = await sql<{ version: number }[]>`SELECT version FROM editorial_overrides WHERE article_id = ${articleId}`;
    try {
      await setVisibility(articleId, { visibility: "withdrawn", reason, version: Number(row?.version ?? 0) }, ACTOR);
      return true;
    } catch (error) {
      if (attempt === 1) {
        console.error(`微博原帖失效后下架失败：${articleId}`, error);
        return false;
      }
    }
  }
  return false;
}

export async function checkWeiboLinks(
  { days = 7, maxArticles = 800, spacingMs = 550 }: { days?: number; maxArticles?: number; spacingMs?: number } = {},
): Promise<{ checked: number; deleted: number; restricted: number; unknown: number; withdrawn: number; failed: number; truncated: boolean }> {
  const result = { checked: 0, deleted: 0, restricted: 0, unknown: 0, withdrawn: 0, failed: 0, truncated: false };
  const signal = AbortSignal.any([AbortSignal.timeout(20 * 60_000), shutdownSignal.signal]);
  const candidates = await sql<Candidate[]>`
    SELECT a.id AS article_id, a.url, a.source_id
    FROM articles a JOIN publications p ON p.article_id = a.id
    WHERE a.url ~ '^https://m\.weibo\.cn/status/[0-9]+$' AND a.source_id LIKE 'weibo%'
      AND p.selected AND p.visibility = 'public'
      AND a.discovered_at > now() - make_interval(days => ${days})
    ORDER BY a.discovered_at DESC LIMIT ${maxArticles + 1}`;
  if (candidates.length > maxArticles) {
    // 超出上限的落到下一次：它们仍在 7 天窗口里，明天还会被扫到。
    candidates.length = maxArticles;
    result.truncated = true;
  }
  if (!candidates.length || signal.aborted) return result;

  let browser: Browser;
  try {
    // 容器里没有用户命名空间，chromium 的沙箱起不来：隔离靠容器本身（同 resolve-links）。
    browser = await chromium.launch({
      headless: true, executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", chromiumSandbox: false,
      args: ["--disable-blink-features=AutomationControlled"],
    });
  } catch (error) {
    console.error("微博原帖巡检启动 Chromium 失败", error);
    return { ...result, failed: 1 };
  }
  let closing: Promise<void> | undefined;
  const closeBrowser = () => closing ??= browser.close().catch(error => console.error("关闭 Chromium 失败", error));
  signal.addEventListener("abort", closeBrowser, { once: true });
  try {
    const firstUid = /^weibopage-(\d+)$/.exec(candidates[0]!.source_id)?.[1];
    let page = await seedSession(browser, firstUid ?? "1052404565");
    let misses = 0;
    for (const candidate of candidates) {
      if (signal.aborted) break;
      const mid = /\/status\/(\d+)/.exec(candidate.url)?.[1];
      if (!mid) continue;
      const payload = await readStatus(page, mid);
      result.checked += 1;
      if (payload === null) {
        // 页面会话失效（崩溃、访客墙）就换一个，连续失败到一定次数直接收工，不空转到超时。
        misses += 1;
        result.failed += 1;
        if (misses >= 3) {
          await page.close().catch(() => {});
          if (misses >= 12) throw new Error("微博接口连续失败，本次巡检中止");
          page = await seedSession(browser, firstUid ?? "1052404565");
          misses = 0;
        }
        continue;
      }
      misses = 0;
      const outcome = classifyPostStatus(payload);
      if (outcome === "unknown") {
        result.unknown += 1;
      } else if (outcome !== "alive") {
        result[outcome] += 1;
        if (await withdraw(candidate.article_id, USELESS_REASON[outcome])) result.withdrawn += 1;
      }
      await page.waitForTimeout(spacingMs);
    }
    await page.close().catch(() => {});
  } catch (error) {
    if (!signal.aborted) console.error("微博原帖巡检失败", error);
  } finally {
    signal.removeEventListener("abort", closeBrowser);
    await closeBrowser();
  }
  return result;
}
