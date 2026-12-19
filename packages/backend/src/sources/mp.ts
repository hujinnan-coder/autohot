// Dajiala supplies WeChat lists. Prefer a verified public article for the body, then the existing paid detail.
import { trialActive, verifiedFeed, revertTrial } from "./mp-free.ts";
import { load } from "cheerio";
import { guardedFetch } from "../lib/http-fetch.ts";
import { wechatPostUrl } from "../lib/url.ts";
import { sql } from "../db.ts";
import { spendPace } from "../operations/spend-pace.ts";
import { probeImageSize } from "../media/probe.ts";
import { materialIdentityForUrl, upsertMaterial } from "../content/materials.ts";
import { enqueue, QUEUES, shutdownSignal } from "../jobs/queue.ts";
import { runOwner } from "../jobs/runs.ts";
import { queueProcessing } from "../jobs/content.ts";
import { collapseWhitespace, stripTags } from "../lib/text.ts";
import { sanitizeBody } from "../content/sanitize.ts";
import { dajialaConfigured, mpArticle, mpHistory, type MpArticle, type MpPost } from "../providers/dajiala.ts";
import { failureKind } from "../providers/receipts.ts";
import { noiseFiltered, type NoiseFilterSource } from "./filters.ts";

const MAX_NEW_PER_CHECK = 8;
/** Posts older than this on the first check of an account are history, not news. */
const FIRST_CHECK_WINDOW_MS = 7 * 86400_000;
/** A body missing for a passing reason is fetched again on later checks: this often, while the post is this recent. */
const BODY_RETRIES = 3;
const BODY_RETRY_WINDOW_MS = 3 * 86400_000;

/** Only ordinary public articles with a matching WeChat identity and title can replace a paid detail. */
export async function readPublicMpBody(post: MpPost, page?: string): Promise<(Pick<MpArticle, "content" | "author" | "desc"> & { html: string }) | null> {
  const url = URL.parse(post.url);
  const identity = wechatPostUrl(post.url);
  if (!identity || !url || url.origin !== "https://mp.weixin.qq.com" || url.pathname !== "/s"
      || !url.searchParams.get("sn") || String(post.item_show_type) !== "0") return null;
  try {
    if (!page) {
      const res = await guardedFetch(post.url, {
        route: "direct", maxRedirects: 0, timeoutMs: 12_000, maxBytes: 8 * 1024 * 1024,
      });
      if (res.status !== 200 || res.truncated) return null;
      page = res.text();
    }
    const $ = load(page);
    const canonical = $('meta[property="og:url"]').attr("content");
    if (!canonical || wechatPostUrl(canonical) !== identity || !$("#js_name").text().trim()
        || collapseWhitespace($("#activity-name").text()) !== collapseWhitespace(post.title)) return null;
    const body = $("#js_content");
    if (body.length !== 1 || $("#js_pay_area, #js_pay_preview, #js_pay_content").length) return null;
    body.find("script, style, noscript, template, iframe").remove();
    body.find("img[data-src]").each((_, image) => {
      const src = $(image).attr("data-src");
      if (src?.startsWith("https://mmbiz.qpic.cn/")) $(image).attr("src", src);
    });
    const content = body.html() ?? "";
    const text = stripTags(content);
    if (text.length < 100 || /付费后阅读|付费阅读全文|剩余内容付费|此内容因违规无法查看/.test(text)) return null;
    // Some WeChat layouts lose linked illustrations during sanitization. Keep the paid copy in that case.
    const html = sanitizeBody(content, post.url);
    if (!html || (html.match(/<img\b/g) ?? []).length < body.find("img").length) return null;
    const author = $('meta[name="author"]').attr("content")?.trim() || $("#js_author_name").text().trim() || null;
    return { content, html, author, desc: $('meta[name="description"]').attr("content")?.trim() || null };
  } catch {
    return null;
  }
}

// A budget interruption after the list was paid for can cross a ten-minute boundary.
// Reuse its original receipt for up to two more slots, never an earlier successful round.
async function listWindow(sourceId: string, reason: "schedule" | "manual") {
  const slot = Math.floor(Date.now() / 600_000);
  if (reason === "manual") return `m:${slot}`;
  const [last] = await sql<{ retry: string | null }[]>`
    SELECT detail->>'mpRetryWindow' AS retry FROM fetch_runs WHERE source_id = ${sourceId} ORDER BY id DESC LIMIT 1`;
  const prior = last?.retry;
  if (prior && /^s:\d+$/.test(prior)) {
    const age = slot - Number(prior.slice(2));
    if (age >= 0 && age <= 2) return prior;
  }
  return `s:${slot}`;
}

/** The article body, and when it is missing for a reason that may pass (rate limit, server error, lost answer), that reason. */
async function fetchBody(url: string, sourceId: string, identity: string, retryBody: boolean): Promise<{ body: MpArticle | null; passing: string | null }> {
  try {
    return { body: await mpArticle(url, { subject: sourceId, identity, retryBody }), passing: null };
  } catch (error) {
    if (shutdownSignal.signal.aborted) throw error;
    const kind = failureKind(error);
    if (kind === "budget") throw error;
    return { body: null, passing: kind === "refused" ? null : String(error instanceof Error ? error.message : error).slice(0, 200) };
  }
}

interface MpSource {
  id: string;
  name: string;
  // The noise filter reads its own keys; its typed shape rides along (12-13 汽车纵横周报过滤).
  config: { wxid?: string; ghid?: string; nickname?: string } & NoiseFilterSource["config"];
  cursor: Record<string, unknown> | null;
  enabled: boolean;
  participation_mode: string;
}

export async function checkMpAccount(sourceId: string, reason: "schedule" | "manual") {
  const [source] = await sql<MpSource[]>`SELECT id, name, config, cursor, enabled, participation_mode FROM sources WHERE id = ${sourceId} AND kind = 'mp_account'`;
  if (!source) return { sourceId, status: "missing" as const };
  if (!source.enabled && reason !== "manual") return { sourceId, status: "paused" as const };
  const ghid = source.config.ghid ?? source.config.wxid;
  if (!ghid) return { sourceId, status: "unconfigured" as const };
  const window = await listWindow(sourceId, reason);
  const [run] = await sql<{ id: number }[]>`INSERT INTO fetch_runs (source_id, detail) VALUES (${sourceId}, ${sql.json({ reason, owner: await runOwner() })}) RETURNING id`;
  const firstCheck = !source.cursor?.lastCheckedAt;
  let created = 0;
  let publicBodies = 0;
  let listReceived = false;
  let free: Awaited<ReturnType<typeof verifiedFeed>> | undefined;
  try {
    const active = process.env.COLLECT_ENABLED === "true" && await trialActive(sourceId, ghid);
    const last = Number(source.cursor?.lastPostTime);
    const previous = source.cursor?.freeCheck as { from: number; until: number; refs: string[] } | undefined;
    const scheduled = active && reason === "schedule" && !firstCheck && last > 0;
    let checked = false;
    // A paid round after each substitution audits missed sends, without adding a scheduled request.
    if (scheduled && !previous && !(await sql`SELECT 1 FROM articles WHERE source_id=${sourceId}
        AND raw->'dajiala'->'bodyRetry' IS NOT NULL AND discovered_at>now()-interval '3 days' LIMIT 1`).length) {
      try {
        const candidate = await verifiedFeed(last, readPublicMpBody);
        checked = true;
        if (candidate.posts.length) free = candidate;
      } catch {
        shutdownSignal.signal.throwIfAborted();
        await revertTrial("免费源异常或无法核验整批原文");
      }
    }
    shutdownSignal.signal.throwIfAborted();
    const history = free ? { posts: free.posts, reused: false, remainMoney: source.cursor?.remainMoney }
      : await mpHistory(ghid, { subject: sourceId, window });
    listReceived = !free;
    if (active && !free && (previous || checked)) {
      const from = previous?.from ?? last;
      const until = previous?.until ?? Math.floor(Date.now()/1000);
      const observed = history.posts.filter(p=>p.post_time>from && p.post_time<=until).map(p=>wechatPostUrl(p.url));
      const expected = previous?.refs ?? [];
      if (!history.posts.length || observed.some(ref=>!ref || !expected.includes(ref)) || expected.some(ref=>!observed.includes(ref)))
        await revertTrial("原渠道对账发现漏稿或标识不一致");
    }
    const posts = [...history.posts].sort((a, b) => b.post_time - a.post_time);
    let deferred: unknown;
    let fetched = 0;
    for (const p of posts) {
      if (!p.url || !p.title) continue;
      const publishedAt = p.post_time ? new Date(p.post_time * 1000) : null;
      if (firstCheck && publishedAt && Date.now() - publishedAt.getTime() > FIRST_CHECK_WINDOW_MS) continue;
      // 标题层噪声（日报周报类栏目稿）不占正文抓取名额，也不入库（同 collect.ts 的列表过滤）。
      if (noiseFiltered({ url: p.url, title: p.title, excerpt: p.digest ?? null }, source)) continue;
      // Same account/post identity as every entrance, including stored historical keys. A known post is
      // skipped, unless its body failed for a passing reason: then it is tried again a few times.
      const key = await materialIdentityForUrl(p.url);
      const [known] = key
        ? await sql<{ id: string; body_status: string; discovered_at: Date; retry: { attempts: number } | null }[]>`
            SELECT id, body_status, discovered_at, raw->'dajiala'->'bodyRetry' AS retry FROM articles WHERE identity_key = ${key} LIMIT 1`
        : [];
      const retryBody = !!known?.retry && known.body_status === "none" && known.retry.attempts < BODY_RETRIES && Date.now() - known.discovered_at.getTime() < BODY_RETRY_WINDOW_MS;
      if (known && !retryBody) continue;
      if (!retryBody && fetched >= MAX_NEW_PER_CHECK) continue;
      // Without a body the post is listed anyway; analysis works from title and digest.
      const direct = free ? free.bodies.get(p.url)! : await readPublicMpBody(p);
      shutdownSignal.signal.throwIfAborted();
      if (direct) publicBodies += 1;
      let result;
      try {
        result = direct ? { body: direct, passing: null } : await fetchBody(p.url, sourceId, p.sn ?? p.url, retryBody);
      } catch (error) {
        if (shutdownSignal.signal.aborted || failureKind(error) !== "budget") throw error;
        deferred = error;
        continue;
      }
      fetched++;
      const { body, passing } = result;
      if (known && !body?.content) {
        const retry = passing ? sql`jsonb_set(raw, '{dajiala,bodyRetry}', ${sql.json({ attempts: known.retry!.attempts + 1, error: passing })})` : sql`raw #- '{dajiala,bodyRetry}'`;
        await sql`UPDATE articles SET raw = ${retry} WHERE id = ${known.id}`;
        continue;
      }
      // Mode 1 bodies are light HTML (paragraphs and image tags).
      const html = direct?.html ?? (body?.content ? sanitizeBody(body.content, p.url) : null);
      const text = body?.content ? stripTags(body.content) : null;
      // 引用性配图口径（同 og:image 先例，2026-11-29 站长批准）：列表层给的文章封面优先，
      // 正文首图兜底。只作卡片封面，不代表正文可全文展示（公众号仍是 C 档版权口径）。
      const firstBodyImage = html?.match(/https:\/\/mmbiz\.qpic\.cn\/[^"'\s<>]+/)?.[0] ?? null;
      const coverImage = p.cover_url ?? firstBodyImage;
      const coverSize = coverImage ? await probeImageSize(coverImage) : null;
      const res = await upsertMaterial({
        sourceId,
        url: p.url,
        title: p.title,
        author: body?.author ?? null,
        language: "zh",
        publishedAt,
        excerpt: p.digest ?? body?.desc ?? null,
        bodyHtml: html,
        bodyText: text || null,
        bodyStatus: text ? "ok" : "none",
        media: coverImage ? [{ url: coverImage, kind: "image" as const, ...(coverSize ?? {}) }] : undefined,
        via: "fetch",
        backfill: firstCheck ? "first-import" : null,
        raw: {
          dajiala: {
            ...(direct ? { bodySource: "wechat" } : {}),
            position: p.position, sn: p.sn ?? null, original: p.original ?? null, itemShowType: p.item_show_type ?? null, cover: p.cover_url ?? null,
            ...(passing ? { bodyRetry: { attempts: 1, error: passing } } : {}),
          },
        },
      });
      // A body fetched again arrives as a new revision (analysed again); stop retrying it.
      if (known) await sql`UPDATE articles SET raw = raw #- '{dajiala,bodyRetry}' WHERE id = ${known.id}`;
      if (res.created) created += 1;
      if (res.created || res.revised || res.processingNeeded) await queueProcessing(res.articleId);
    }
    // Keep the paid list reusable without advancing a partially processed cursor.
    if (deferred) throw deferred;
    const cursor: Record<string, unknown> = { ...(source.cursor ?? {}), lastCheckedAt: new Date().toISOString(), lastPostTime: posts[0]?.post_time ?? source.cursor?.lastPostTime ?? null, remainMoney: history.remainMoney };
    if (free) cursor.freeCheck = { from: last, until: Math.floor(Date.now()/1000), refs: posts.map(p=>wechatPostUrl(p.url)) };
    else if (previous) delete cursor.freeCheck;
    await sql.begin(async tx => {
      const changed = await tx`UPDATE fetch_runs SET status = 'ok', finished_at = now(),
        detail = detail || ${tx.json({ publicBodies, listReused: history.reused, ...(free ? { listSource: "verified-rss" } : {}) })}, found_count = ${posts.length}, new_count = ${created} WHERE id = ${run!.id} AND status = 'running'`;
      if (!changed.count) return;
      await tx`
        UPDATE sources SET last_fetch_at = now(), last_ok_at = now(), fail_count = 0, last_error = NULL, health = CASE WHEN enabled THEN 'ok' ELSE 'paused' END, cursor = ${tx.json(cursor as never)},
          next_fetch_at = now() + make_interval(mins => interval_minutes), updated_at = now()
        WHERE id = ${sourceId}`;
    });
    return { sourceId, status: "ok" as const, found: posts.length, created, reused: history.reused };
  } catch (error) {
    if (shutdownSignal.signal.aborted) {
      await sql`UPDATE fetch_runs SET status = 'skipped', finished_at = now(), new_count = ${created},
        error = 'worker stopped before collection completed' WHERE id = ${run!.id} AND status = 'running'`;
      throw error;
    }
    const message = String(error instanceof Error ? error.message : error).slice(0, 500);
    if (free) await revertTrial("免费原文入库失败");
    const kind = failureKind(error);
    const soft = kind === "budget" || kind === "outage";
    await sql.begin(async tx => {
      const changed = await tx`UPDATE fetch_runs SET status = ${kind === "budget" ? "skipped" : "failed"}, finished_at = now(), new_count = ${created},
        detail = detail || ${tx.json(kind === "budget" && listReceived && reason === "schedule" ? { mpRetryWindow: window, publicBodies } : { publicBodies })},
        error = ${message} WHERE id = ${run!.id} AND status = 'running'`;
      if (changed.count) await tx`
        UPDATE sources SET last_fetch_at = now(), last_error = ${message},
          fail_count = CASE WHEN ${soft} THEN fail_count ELSE fail_count + 1 END,
          health = CASE WHEN NOT enabled THEN 'paused' WHEN ${soft} THEN health WHEN fail_count + 1 >= 3 THEN 'failing' ELSE 'degraded' END, updated_at = now()
        WHERE id = ${sourceId}`;
    });
    if (kind === "budget") return { sourceId, status: "skipped" as const, error: message };
    if (soft) throw error; // retried by the queue
    return { sourceId, status: "failed" as const, error: message };
  }
}

/** Every enabled account is checked once per its interval (the paid list call is the cost). */
export async function scheduleMpReconcile(now = new Date()) {
  // Without Dajiala there is nothing to check the accounts with.
  if (!dajialaConfigured()) return { enqueued: 0 };
  const emergency = (await spendPace()).emergency;
  const rows = await sql<{ id: string; last: string | null; interval_minutes: number }[]>`
    SELECT id, cursor->>'lastCheckedAt' AS last, interval_minutes FROM sources WHERE kind = 'mp_account' AND enabled`;
  let enqueued = 0;
  for (const s of rows) {
    const since = s.last ? now.getTime() - Date.parse(s.last) : Infinity;
    if (since <= s.interval_minutes * 60_000) continue;
    if (emergency) {
      // Only revisit already paid lists in their existing short retry window.
      const window = await listWindow(s.id, "schedule");
      const [paid] = await sql`SELECT 1 FROM fetch_runs WHERE source_id = ${s.id}
        AND detail->>'mpRetryWindow' = ${window} AND finished_at > now() - interval '30 minutes' LIMIT 1`;
      if (!paid) continue;
    }
    await enqueue(QUEUES.mpCheck, { sourceId: s.id, reason: "schedule" }, { singletonKey: `mp:${s.id}` });
    enqueued += 1;
  }
  return { enqueued };
}
