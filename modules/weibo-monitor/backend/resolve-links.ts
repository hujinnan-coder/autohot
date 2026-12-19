/// <reference lib="dom" />

import { sql } from "@aihot/backend/db";
import { shutdownSignal } from "@aihot/backend/lib/shutdown";
import { stripTags } from "@aihot/backend/lib/text";
import { groupingReset } from "@aihot/backend/content/provenance";
import { enqueue, QUEUES } from "@aihot/backend/jobs/queue";
import { republishTx } from "@aihot/backend/publication/publish";
import { chromium, type Browser } from "playwright-core";
import { parseWeiboDate, type WeiboRepost } from "./timeline.ts";

const WEIBO_ORIGIN = "https://m.weibo.cn";
const PENDING_URL = `${WEIBO_ORIGIN}/u/%weibo_post=%`;
const MOBILE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const statusUrl = (mid: string) => `${WEIBO_ORIGIN}/status/${mid}`;

let linkResolutionDone: Promise<void> | undefined;

interface PendingArticle {
  article_id: string;
  revision: number;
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
  user?: { id?: unknown; idstr?: unknown };
  created_at?: unknown;
  retweeted_status?: { mid?: unknown; id?: unknown; text?: unknown } | null;
}

interface TimelineResponse {
  data?: { cards?: { card_type?: number; mblog?: TimelineMblog }[] };
}

export function matchMblog<T extends Mblog>(articleNorm: string, mblogs: readonly T[], articleAt?: Date): T | null {
  const needle = articleNorm.replace(/\s+/g, "");
  if (!needle) return null;
  // 整篇优先。时间线有截断和话题装饰，只有一条可信匹配才可消歧，不能猜最长的一条。
  const originals = mblogs.filter(post => !post.retweeted);
  const exact = originals.filter(post => plainText(post.text) === needle);
  const candidates = exact.length ? exact : originals.filter(post => {
    const text = plainText(post.text);
    return text.replace(/^(?:#[^#]+#)+/, "") === needle || (Math.min(needle.length, text.length) >= 60 &&
      (sameComment(needle, text) || text.endsWith("…") && text.startsWith(needle)));
  });
  if (candidates.length === 1) return candidates[0];
  if (!articleAt || !exact.length || candidates.some(post => !post.createdAt)) return null;
  const distance = (post: T) => Math.abs(+articleAt - +post.createdAt!);
  const closest = Math.min(...candidates.map(distance));
  const nearest = candidates.filter(post => distance(post) === closest);
  return nearest.length === 1 ? nearest[0] : null;
}

/** 接口文字里长帖结尾的「全文」是个链接：页面解析去掉了这类控件（timeline.ts 的 postText），这里同样去掉再比。 */
function plainText(html: string): string {
  return stripTags(html.replace(/<(?:a|button)\b[^>]*>(?:展开全文|全文|关注|私信)<\/(?:a|button)>/g, "")).replace(/\s+/g, "");
}

/** 页面和接口把转发者的评论截短显示的方式一样：去空白后相等；一边截得更多时，短的一边以省略号结尾、仍是另一边的前缀。 */
function sameComment(comment: string, text: string): boolean {
  if (comment === text) return true;
  const [shorter, longer] = comment.length <= text.length ? [comment, text] : [text, comment];
  return shorter.length > 1 && shorter.endsWith("…") && longer.startsWith(shorter.slice(0, -1));
}

/**
 * 转发稿在时间线卡片里的那一张：原帖 mid 与自己写的评论一起认，被转的原文开头也要对得上，
 * 恰好一张卡片符合才补——补错地址比留着兜底地址更糟。
 */
export function matchRepost<T extends Mblog>(repost: WeiboRepost, articleNorm: string, mblogs: readonly T[]): T | null {
  const comment = repost.comment.replace(/\s+/g, "");
  const body = articleNorm.replace(/\s+/g, "");
  const originMid = repost.origin_mid;
  if (!comment && !originMid) return null;
  const matches = mblogs.filter(({ text, retweeted }) => {
    if (!retweeted || (originMid && retweeted.mid !== originMid)) return false;
    if (comment && !sameComment(comment, plainText(text))) return false;
    // 旧记录的 mid 可能来自正文里的第三方链接。只要能看到原文，就核对整个可见片段。
    if (!body && originMid) return true;
    if (!body.startsWith(comment)) return false;
    const originText = body.slice(comment.length).replace(/^@[^:：]+[:：]/, "");
    const quoted = plainText(retweeted.text);
    if (!originText || !quoted) return false;
    return originText === quoted || (Math.min(originText.length, quoted.length) >= 40 &&
      (sameComment(originText, quoted) || quoted.startsWith(originText)));
  });
  return matches.length === 1 ? matches[0] : null;
}

function mblogId(mid: unknown): string | null {
  if (typeof mid !== "string" && !(typeof mid === "number" && Number.isSafeInteger(mid))) return null;
  const id = String(mid);
  return /^[1-9]\d*$/.test(id) ? id : null;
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
      const { mid, text, created_at, retweeted_status, user } = card.mblog;
      const author = user?.idstr ?? user?.id;
      if (author != null && String(author) !== uid) continue;
      const id = mblogId(mid);
      if (!id || typeof text !== "string") continue;
      const previous = mblogs.get(id);
      if (previous && previous.text.length >= text.length) continue;
      const originMid = mblogId(retweeted_status?.mid ?? retweeted_status?.id);
      const retweeted = originMid && typeof retweeted_status?.text === "string"
        ? { mid: originMid, text: retweeted_status.text } : undefined;
      if (retweeted_status && !retweeted) continue;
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

// 先记住短暂可见的首屏匹配。释放源锁以后，每次只在一个条目的事务里拿发布席位和同步账本锁。
// 归组中的旧判断会按 URL 和版本校验失效，由同一条串行队列接手，不在采集进程里调用模型。
async function applyLink(articleId: string, signal: AbortSignal) {
  return sql.begin(async tx => {
    const [article] = await tx<{ source_id: string; revision: number }[]>`
      SELECT source_id, revision FROM articles WHERE id = ${articleId} FOR UPDATE`;
    const [link] = await tx<{ source_id: string; revision: number; mid: string }[]>`
      DELETE FROM weibo_link_pending WHERE article_id = ${articleId} RETURNING source_id, revision, mid`;
    if (!link || !article || link.revision !== article.revision || link.source_id !== article.source_id) return false;
    const url = statusUrl(link.mid);
    const updated = await tx`UPDATE articles SET url = ${url}, updated_at = now()
      WHERE id = ${articleId} AND url LIKE ${PENDING_URL} AND NOT EXISTS (
        SELECT 1 FROM articles WHERE url = ${url} OR identity_key = ${"url:" + url})`;
    if (!updated.count) return false;
    if ((await tx`SELECT 1 FROM publications WHERE article_id = ${articleId}`).length) {
      // 沿用人工归属、已确认的历史导入和等待失败回执的状态。只有实际缺了卡面比对的候选需要补判。
      const needed = await tx`UPDATE articles a SET ${groupingReset()}
        WHERE a.id = ${articleId} AND (a.grouping_status = 'pending'
          OR (a.grouping_status = 'complete' AND a.selection_adds_value IS NOT NULL))
          AND NOT EXISTS (SELECT 1 FROM grouping_overrides WHERE article_id = a.id)
          AND NOT EXISTS (SELECT 1 FROM fact_articles WHERE article_id = a.id AND manual)
          AND EXISTS (
            SELECT 1 FROM sources s
            JOIN LATERAL (SELECT selected, relevance FROM analyses WHERE article_id = a.id
              AND input_revision = a.revision ORDER BY id DESC LIMIT 1) an ON true
            LEFT JOIN editorial_overrides o ON o.article_id = a.id
            WHERE s.id = a.source_id AND s.participation_mode = 'editorial' AND coalesce(o.fields->>'relevance', an.relevance) = 'pass'
              AND coalesce(o.visibility, 'public') = 'public'
              AND coalesce(o.fields->'selected', to_jsonb(an.selected)) = 'true'::jsonb)`;
      await republishTx(tx, articleId);
      if (needed.count) await enqueue(QUEUES.group, { articleId }, { singletonKey: articleId }, tx);
    }
    signal.throwIfAborted();
    return true;
  });
}

export async function resumeWeiboLinks(signal: AbortSignal, ids?: string[]) {
  const pending = ids ?? (await sql`SELECT article_id FROM weibo_link_pending ORDER BY created_at, article_id`)
    .map(row => String(row.article_id));
  let resolved = 0;
  let failed = false;
  for (const id of pending) {
    if (signal.aborted) break;
    try {
      if (await applyLink(id, signal)) resolved++;
    } catch (error) {
      if (signal.aborted) break;
      console.error(`微博条目 ${id} 补链未提交，下轮恢复`, error);
      failed = true;
    }
  }
  return { resolved, failed };
}

export async function resolveAuthor(sourceId: string, articles: PendingArticle[], mblogs: Mblog[], signal: AbortSignal) {
  const ids = await sql.begin(async tx => {
    await tx`SELECT id FROM sources WHERE id = ${sourceId} FOR NO KEY UPDATE`;
    const current = await tx<PendingArticle[]>`
      SELECT id AS article_id, revision, source_id, title, body_text, raw, published_at, timeline_at
      FROM articles WHERE source_id = ${sourceId} AND id = ANY(${articles.map(a => a.article_id)})
        AND url LIKE ${PENDING_URL} ORDER BY id FOR UPDATE`;
    const revisions = new Map(articles.map(a => [a.article_id, a.revision]));
    const posts = mblogs.filter(post => mblogId(post.mid));
    const urls = posts.map(post => statusUrl(post.mid));
    const linked = await tx`SELECT url, identity_key FROM articles
      WHERE url = ANY(${urls}::text[]) OR identity_key = ANY(${urls.map(url => "url:" + url)}::text[])`;
    const used = new Set(linked.flatMap(row => [row.url, row.identity_key.replace(/^url:/, "")]));
    const matches = new Map<string, PendingArticle | null>();
    for (const article of current) {
      if (signal.aborted) return [];
      if (revisions.get(article.article_id) !== article.revision) continue;
      const body = article.body_text ?? "";
      const repost = article.raw?.weibo_repost;
      // 对完整候选集合做双向唯一校验。已被占用的强匹配不能退而分给另一条弱匹配。
      const post = repost
        ? matchRepost(repost, body.replace(/\s+/g, ""), posts)
        : matchMblog(stripTags(body) || stripTags(article.title), posts, article.published_at ?? article.timeline_at);
      if (post && !used.has(statusUrl(post.mid))) matches.set(post.mid, matches.has(post.mid) ? null : article);
    }
    // 跨作者的重复卡片也按同一 mid 顺序认领。
    for (const [mid, article] of [...matches].sort(([a], [b]) => a.localeCompare(b))) {
      if (!article) continue;
      await tx`INSERT INTO weibo_link_pending(article_id, revision, source_id, mid)
        VALUES (${article.article_id}, ${article.revision}, ${sourceId}, ${mid}) ON CONFLICT DO NOTHING`;
    }
    const pending = await tx<{ article_id: string }[]>`SELECT article_id FROM weibo_link_pending
      WHERE source_id = ${sourceId} AND article_id = ANY(${current.map(row => row.article_id)}::text[]) ORDER BY article_id`;
    return pending.map(row => row.article_id);
  });
  const { resolved, failed } = await resumeWeiboLinks(signal, ids);
  return { resolved, skipped: articles.length - ids.length, failed };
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
      SELECT id AS article_id, revision, source_id, body_text, title, timeline_at, published_at, raw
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
  const recovered = await resumeWeiboLinks(signal);
  const result = { resolved: recovered.resolved, authors: 0, skipped: 0, failed: Number(recovered.failed) };
  const pending = await sql<PendingArticle[]>`
    WITH pending AS (
      SELECT p.article_id, a.revision, s.id AS source_id, a.body_text, a.title, a.timeline_at, a.published_at, a.raw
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
    return { ...result, failed: result.failed + 1 };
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
