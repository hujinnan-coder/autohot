/// <reference lib="dom" />

import { sql } from "@aihot/backend/db";
import { shutdownSignal } from "@aihot/backend/lib/shutdown";
import { stripTags, truncate } from "@aihot/backend/lib/text";
import { publishArticle, setPublicationUrl } from "@aihot/backend/publication/publish";
import { chromium, type Browser } from "playwright-core";
import { parseWeiboDate, type WeiboRepost } from "./timeline.ts";

const WEIBO_ORIGIN = "https://m.weibo.cn";
const PENDING_URL = `${WEIBO_ORIGIN}/u/%weibo_post=%`;
const MOBILE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const statusUrl = (mid: string) => `${WEIBO_ORIGIN}/status/${mid}`;

let linkResolutionDone: Promise<void> | undefined;

interface PendingArticle {
  article_id: string;
  source_id: string;
  body_text: string | null;
  title: string;
  timeline_at: Date;
  published_at: Date | null;
  raw?: { weibo_repost?: WeiboRepost } | null;
}

interface Mblog {
  mid: string;
  text: string;
  createdAt?: Date | null;
  retweeted?: { mid: string; text: string };
}

interface TimelineMblog {
  mid?: unknown;
  text?: unknown;
  created_at?: unknown;
  retweeted_status?: { mid?: unknown; id?: unknown; text?: unknown } | null;
}

interface TimelineResponse {
  data?: { cards?: { card_type?: number; mblog?: TimelineMblog }[] };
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

/** 接口文字里长帖结尾的「全文」是个链接：页面解析去掉了这类控件（timeline.ts 的 postText），这里同样去掉再比。 */
function plainText(html: string): string {
  return stripTags(html.replace(/<(?:a|button)\b[^>]*>(?:展开全文|全文|关注|私信)<\/(?:a|button)>/g, "")).replace(/\s+/g, "");
}

/** 页面和接口把转发者的评论截短显示的方式一样：去空白后相等；一边截得更多时，短的一边以省略号结尾、仍是另一边的前缀。 */
function sameComment(comment: string, text: string): boolean {
  if (comment === text) return true;
  const [shorter, longer] = comment.length <= text.length ? [comment, text] : [text, comment];
  return shorter.endsWith("…") && longer.startsWith(shorter.slice(0, -1));
}

/**
 * 转发稿在时间线卡片里的那一张：原帖 mid 与自己写的评论一起认，被转的原文开头也要对得上，
 * 恰好一张卡片符合才补——补错地址比留着兜底地址更糟。
 */
export function matchRepost<T extends Mblog>(repost: WeiboRepost, articleNorm: string, mblogs: readonly T[]): T | null {
  const comment = repost.comment.replace(/\s+/g, "");
  const originMid = repost.origin_mid;
  if (!comment && !originMid) return null;
  const matches = mblogs.filter(({ text, retweeted }) => {
    if (!retweeted || (originMid && retweeted.mid !== originMid)) return false;
    if (comment && !sameComment(comment, plainText(text))) return false;
    if (originMid) return true;
    // 没有原帖 mid 时只认原文开头，且要出现在评论之后：评论里引用的原文不算。
    const originPrefix = truncate(plainText(retweeted.text), 40, "");
    const quoted = comment ? articleNorm.indexOf(comment) : -1;
    const originText = quoted < 0 ? articleNorm : articleNorm.slice(quoted + comment.length);
    return originPrefix !== "" && originText.includes(originPrefix);
  });
  return matches.length === 1 ? matches[0] : null;
}

function mblogId(mid: unknown): string | null {
  if (typeof mid !== "string" && !(typeof mid === "number" && Number.isSafeInteger(mid))) return null;
  const id = String(mid);
  return /^\d+$/.test(id) ? id : null;
}

async function captureMblogs(browser: Browser, uid: string, navigationTimeoutMs = 45_000): Promise<Mblog[]> {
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
      const { mid, text, created_at, retweeted_status } = card.mblog;
      const id = mblogId(mid);
      if (!id || typeof text !== "string") continue;
      const previous = mblogs.get(id);
      if (previous && previous.text.length >= text.length) continue;
      const originMid = mblogId(retweeted_status?.mid ?? retweeted_status?.id);
      const retweeted = originMid && typeof retweeted_status?.text === "string"
        ? { mid: originMid, text: retweeted_status.text } : undefined;
      mblogs.set(id, {
        mid: id,
        text,
        createdAt: typeof created_at === "string" ? parseWeiboDate(created_at) : null,
        ...(retweeted ? { retweeted } : {}),
      });
    }
  });
  try {
    await page.goto(`${WEIBO_ORIGIN}/u/${uid}`, { waitUntil: "domcontentloaded", timeout: navigationTimeoutMs });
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
  const { resolvedIds, publishedIds, skipped } = await sql.begin(async tx => {
    // 手动回填可能与定时任务重叠。锁住同一信源，再读取已占用的真链接。
    await tx`SELECT id FROM sources WHERE id = ${sourceId} FOR UPDATE`;
    const linked = await tx<{ url: string }[]>`
      SELECT url FROM articles WHERE source_id = ${sourceId} AND url = ANY(${mblogs.map(post => statusUrl(post.mid))}::text[])`;
    const usedUrls = new Set(linked.map(row => row.url));
    const available = mblogs.filter(post => !usedUrls.has(statusUrl(post.mid)));
    // 原创短帖的正文可能是某条转发评论的开头：它只在自己的帖子（不带转发的卡片）里找。
    const originals = available.filter(post => !post.retweeted);
    const resolvedIds: string[] = [];
    const publishedIds: string[] = [];
    let skipped = 0;
    for (const article of articles) {
      if (signal.aborted) break;
      const body = article.body_text ?? "";
      const repost = article.raw?.weibo_repost;
      const post = repost
        ? matchRepost(repost, body.replace(/\s+/g, ""), available)
        : matchMblog(truncate(stripTags(body) || stripTags(article.title), 60, "").replace(/\s+/g, ""), originals,
          article.published_at ?? article.timeline_at);
      if (post) {
        const url = statusUrl(post.mid);
        // 合成链接仍作入库身份。
        const updated = await tx`UPDATE articles SET url = ${url} WHERE id = ${article.article_id}
          AND source_id = ${sourceId} AND url LIKE ${PENDING_URL}`;
        if (updated.count) {
          // 发布过的条目，读者看到的地址随事务一起改；还没发布的只改条目地址，第一次发布留给分析。
          if (await setPublicationUrl(tx, article.article_id, url)) publishedIds.push(article.article_id);
          available.splice(available.indexOf(post), 1);
          resolvedIds.push(article.article_id);
          continue;
        }
      }
      skipped += 1;
    }
    return { resolvedIds, publishedIds, skipped };
  });

  // The link transaction must release its source and article locks before publication takes seat and ledger locks.
  let failed = false;
  for (const articleId of publishedIds) {
    try {
      await publishArticle(articleId);
    } catch (error) {
      console.error(`微博条目 ${articleId} 补链后重发布失败`, error);
      failed = true;
    }
  }
  return { resolved: resolvedIds.length, skipped, failed };
}

async function withLinkResolution<T>(run: () => Promise<T>): Promise<T> {
  const { promise, resolve } = Promise.withResolvers<void>();
  linkResolutionDone = promise;
  try {
    return await run();
  } finally {
    linkResolutionDone = undefined;
    resolve();
  }
}

function launchBrowser(): Promise<Browser> {
  // 容器里没有用户命名空间，chromium 的沙箱起不来：隔离靠容器本身。
  // 微博的指纹脚本检测到 headless 自动化会静默卡死 SPA（时间线 ajax 都不发）：
  // 关掉 AutomationControlled 特征并隐藏 navigator.webdriver，页面才能正常水合。
  return chromium.launch({
    headless: true, executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", chromiumSandbox: false,
    args: ["--disable-blink-features=AutomationControlled"],
  });
}

async function captureAuthor(uid: string): Promise<Mblog[]> {
  const browser = await launchBrowser();
  try {
    // 当场补链排在扫描节拍里：导航最多等 20 秒，微博不响应时一个节拍最多多花三分多钟。
    return await captureMblogs(browser, uid, 20_000);
  } finally {
    await browser.close();
  }
}

/**
 * 扫描刚收进一个博主的新帖时当场补链：扫描只看得到首屏，这会儿帖子一定还在首屏上；等例行补链
 * （半小时一轮、每轮 12 个博主）轮到时多半已翻出去。例行补链正在跑时让开，返回 null。
 */
export async function resolveNewPosts(
  sourceId: string,
  deps: { capture?: (uid: string) => Promise<Mblog[]> } = {},
): Promise<{ resolved: number; skipped: number; failed: number } | null> {
  if (linkResolutionDone) return null;
  return withLinkResolution(async () => {
    const signal = AbortSignal.any([AbortSignal.timeout(2 * 60_000), shutdownSignal.signal]);
    // 近两小时的待补条目都要，包括扫描刚入库、还没分析发布的。
    const articles = await sql<PendingArticle[]>`
      SELECT id AS article_id, source_id, body_text, title, timeline_at, published_at, raw
      FROM articles WHERE source_id = ${sourceId} AND url LIKE ${PENDING_URL}
        AND discovered_at >= now() - interval '2 hours'
      ORDER BY timeline_at DESC, id DESC LIMIT 30`;
    if (!articles.length) return { resolved: 0, skipped: 0, failed: 0 };

    signal.throwIfAborted();
    const uid = sourceId.slice("weibopage-".length);
    const mblogs = await (deps.capture ?? captureAuthor)(uid);
    signal.throwIfAborted();
    const { resolved, skipped, failed } = await resolveAuthor(sourceId, articles, mblogs, signal);
    return { resolved, skipped, failed: Number(failed) };
  });
}

export async function resolvePendingWeiboLinks(
  { maxAuthors = 12 }: { maxAuthors?: number } = {},
  attemptedAuthors = new Set<string>(),
): Promise<{ resolved: number; authors: number; skipped: number; failed: number }> {
  while (linkResolutionDone) await linkResolutionDone;
  return withLinkResolution(() => resolvePending(maxAuthors, attemptedAuthors));
}

async function resolvePending(maxAuthors: number, attemptedAuthors: Set<string>) {
  const signal = AbortSignal.any([AbortSignal.timeout(20 * 60_000), shutdownSignal.signal]);
  const result = { resolved: 0, authors: 0, skipped: 0, failed: 0 };
  const pending = await sql<PendingArticle[]>`
    WITH pending AS (
      SELECT p.article_id, s.id AS source_id, a.body_text, a.title, a.timeline_at, a.published_at, a.raw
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
    browser = await launchBrowser();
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
