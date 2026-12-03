/// <reference lib="dom" />

import { sql } from "@aihot/backend/db";
import { shutdownSignal } from "@aihot/backend/lib/shutdown";
import { stripTags, truncate } from "@aihot/backend/lib/text";
import { publishArticle, setPublicationUrl } from "@aihot/backend/publication/publish";
import { chromium, type Browser } from "playwright-core";
import { parseWeiboDate } from "./timeline.ts";

const WEIBO_ORIGIN = "https://m.weibo.cn";
const PENDING_URL = `${WEIBO_ORIGIN}/u/%weibo_post=%`;
const MOBILE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const statusUrl = (mid: string) => `${WEIBO_ORIGIN}/status/${mid}`;

interface PendingArticle {
  article_id: string;
  source_id: string;
  body_text: string | null;
  title: string;
  timeline_at: Date;
  published_at: Date | null;
}

interface Mblog {
  mid: string;
  text: string;
  createdAt?: Date | null;
}

interface TimelineResponse {
  data?: { cards?: { card_type?: number; mblog?: { mid?: unknown; text?: unknown; created_at?: unknown } }[] };
}

export function matchMblog<T extends Mblog>(articleNorm: string, mblogs: readonly T[], articleAt?: Date): T | null {
  if (!articleNorm) return null;
  // 中文正文里空白没有语义：水合 DOM 存的正文话题间带空格（#A# #B#），接口返回的 text 不带（#A##B#），
  // 匹配前两侧都去掉全部空白，否则同一段话配不上。
  const needle = articleNorm.replace(/\s+/g, "");
  let best: T | null = null;
  let bestLength = 0;
  let bestDistance = Infinity;
  for (const mblog of mblogs) {
    const text = stripTags(mblog.text).replace(/\s+/g, "");
    if (!text.includes(needle)) continue;
    const distance = articleAt && mblog.createdAt
      ? Math.abs(articleAt.getTime() - mblog.createdAt.getTime()) : Infinity;
    if (text.length > bestLength || (text.length === bestLength && distance < bestDistance)) {
      best = mblog;
      bestLength = text.length;
      bestDistance = distance;
    }
  }
  return best;
}

async function captureMblogs(browser: Browser, uid: string): Promise<Mblog[]> {
  const page = await browser.newPage({ userAgent: MOBILE_UA, viewport: { width: 390, height: 844 } });
  await page.addInitScript(() => Object.defineProperty(navigator, "webdriver", { get: () => false }));
  const mblogs = new Map<string, Mblog>();
  let captured = false;
  page.on("response", async response => {
    const url = new URL(response.url());
    if (!response.ok() || url.origin !== WEIBO_ORIGIN || url.pathname !== "/api/container/getIndex"
        || url.searchParams.get("containerid") !== `107603${uid}`) return;
    // 只读主页自己发出的请求；分页重复出现的帖子按 mid 合并。
    const json = await response.json().catch(() => null) as TimelineResponse | null;
    const cards = json?.data?.cards;
    if (!Array.isArray(cards)) return;
    captured = true;
    for (const card of cards) {
      if (card?.card_type !== 9 || !card.mblog) continue;
      const { mid, text, created_at } = card.mblog;
      if (typeof text !== "string" || !(typeof mid === "string" || (typeof mid === "number" && Number.isSafeInteger(mid)))) continue;
      const id = String(mid);
      if (!/^\d+$/.test(id)) continue;
      const previous = mblogs.get(id);
      if (previous && previous.text.length >= text.length) continue;
      mblogs.set(id, { mid: id, text, createdAt: typeof created_at === "string" ? parseWeiboDate(created_at) : null });
    }
  });
  try {
    await page.goto(`${WEIBO_ORIGIN}/u/${uid}`, { waitUntil: "domcontentloaded", timeout: 45_000 });
    // 只解首屏（约 10 帖）：微博的 SPA 翻页不响应编程滚动（实测滚动后捕获的 mid 集合不变），
    // container API 的 since_id/page 参数也被访客墙拒绝。翻出首屏的旧帖走展示层的博主主页兜底。
    await page.waitForTimeout(6_000);
    if (!captured) throw new Error("未捕获到微博时间线响应");
    return [...mblogs.values()];
  } finally {
    await page.close();
  }
}

export async function resolveAuthor(sourceId: string, articles: PendingArticle[], mblogs: Mblog[], signal: AbortSignal) {
  const { resolvedIds, skipped } = await sql.begin(async tx => {
    // 手动回填可能与定时任务重叠。锁住同一信源，再读取已占用的真链接。
    await tx`SELECT id FROM sources WHERE id = ${sourceId} FOR UPDATE`;
    const linked = await tx<{ url: string }[]>`
      SELECT url FROM articles WHERE source_id = ${sourceId} AND url = ANY(${mblogs.map(post => statusUrl(post.mid))}::text[])`;
    const usedUrls = new Set(linked.map(row => row.url));
    const available = mblogs.filter(post => !usedUrls.has(statusUrl(post.mid)));
    const resolvedIds: string[] = [];
    let skipped = 0;
    for (const article of articles) {
      if (signal.aborted) break;
      const norm = truncate(stripTags(article.body_text ?? "") || stripTags(article.title), 60, "").replace(/\s+/g, "");
      const post = matchMblog(norm, available, article.published_at ?? article.timeline_at);
      if (post) {
        const url = statusUrl(post.mid);
        // 合成链接仍作入库身份，两个读者链接随事务一同更新。
        const updated = await tx`UPDATE articles SET url = ${url} WHERE id = ${article.article_id}
          AND source_id = ${sourceId} AND url LIKE ${PENDING_URL}`;
        if (updated.count) {
          await setPublicationUrl(tx, article.article_id, url);
          available.splice(available.indexOf(post), 1);
          resolvedIds.push(article.article_id);
          continue;
        }
      }
      skipped += 1;
    }
    return { resolvedIds, skipped };
  });

  // The link transaction must release its source and article locks before publication takes seat and ledger locks.
  let failed = false;
  for (const articleId of resolvedIds) {
    try {
      await publishArticle(articleId);
    } catch (error) {
      console.error(`微博条目 ${articleId} 补链后重发布失败`, error);
      failed = true;
    }
  }
  return { resolved: resolvedIds.length, skipped, failed };
}

export async function resolvePendingWeiboLinks(
  { maxAuthors = 12 }: { maxAuthors?: number } = {},
  attemptedAuthors = new Set<string>(),
): Promise<{ resolved: number; authors: number; skipped: number; failed: number }> {
  const signal = AbortSignal.any([AbortSignal.timeout(20 * 60_000), shutdownSignal.signal]);
  const result = { resolved: 0, authors: 0, skipped: 0, failed: 0 };
  const pending = await sql<PendingArticle[]>`
    WITH pending AS (
      SELECT p.article_id, s.id AS source_id, a.body_text, a.title, a.timeline_at, a.published_at
      FROM articles a JOIN publications p ON p.article_id = a.id JOIN sources s ON s.id = a.source_id
      WHERE a.url LIKE ${PENDING_URL} AND s.id ~ '^weibopage-[0-9]+$'
        AND NOT (s.id = ANY(${[...attemptedAuthors]}::text[]))
    ), authors AS (
      SELECT source_id, max(timeline_at) AS latest FROM pending GROUP BY source_id
      ORDER BY latest DESC, source_id LIMIT ${maxAuthors}
    )
    SELECT pending.* FROM pending JOIN authors USING (source_id)
    ORDER BY authors.latest DESC, pending.source_id, pending.timeline_at DESC, pending.article_id DESC`;
  if (!pending.length || signal.aborted) return result;

  let browser: Browser;
  try {
    // 容器里没有用户命名空间，chromium 的沙箱起不来：隔离靠容器本身。
    // 微博的指纹脚本检测到 headless 自动化会静默卡死 SPA（时间线 ajax 都不发）：
    // 关掉 AutomationControlled 特征并隐藏 navigator.webdriver，页面才能正常水合。
    browser = await chromium.launch({
      headless: true, executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", chromiumSandbox: false,
      args: ["--disable-blink-features=AutomationControlled"],
    });
  } catch (error) {
    console.error("微博真链接解析器启动 Chromium 失败", error);
    return { ...result, failed: 1 };
  }
  let closing: Promise<void> | undefined;
  const closeBrowser = () => closing ??= browser.close().catch(error => console.error("关闭 Chromium 失败", error));
  signal.addEventListener("abort", closeBrowser, { once: true });
  try {
    const groups = Map.groupBy(pending, article => article.source_id);
    for (const [sourceId, articles] of groups) {
      if (signal.aborted) break;
      const uid = sourceId.slice("weibopage-".length);
      try {
        const mblogs = await captureMblogs(browser, uid);
        if (signal.aborted) break;
        const counts = await resolveAuthor(sourceId, articles, mblogs, signal);
        result.resolved += counts.resolved;
        result.skipped += counts.skipped;
        if (counts.failed) result.failed += 1;
      } catch (error) {
        if (signal.aborted) break;
        console.error(`微博作者 ${uid} 真链接解析失败`, error);
        result.failed += 1;
      }
      if (signal.aborted) break;
      attemptedAuthors.add(sourceId);
      result.authors += 1;
    }
  } finally {
    signal.removeEventListener("abort", closeBrowser);
    await closeBrowser();
  }
  return result;
}
