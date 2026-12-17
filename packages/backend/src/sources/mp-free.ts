import { load } from "cheerio";
import { sql } from "../db.ts";
import { guardedFetch } from "../lib/http-fetch.ts";
import { wechatPostUrl } from "../lib/url.ts";
import { collapseWhitespace } from "../lib/text.ts";
import type { MpPost } from "../providers/dajiala.ts";

const account = "mp-c2214cb9a8f6";
const key = "wechat.trial.20261231.ggfeed";
const feed = "https://decemberpei.cyou/rssbox/wechat-gaogongzhinengqiche.xml";
const biz = "MzYyNDE5OTMyMw==";
type Body = { content?: string; author?: string | null; desc?: string | null; html: string };
type ReadBody = (post: MpPost, page: string) => Promise<Body | null>;

export async function trialActive(id: string, ghid: string) {
  if (id !== account || ghid !== "gh_c2214cb9a8f6") return false;
  const [row] = await sql`SELECT 1 FROM settings WHERE key=${key} AND value->>'mode'='armed'`;
  return !!row;
}

export async function revertTrial(reason: string) {
  await sql`UPDATE settings SET value=jsonb_build_object('mode','original','reason',${reason}::text),
    updated_at=now(),updated_by='worker' WHERE key=${key} AND value->>'mode'='armed'`;
}

async function read(url: string, deadline: number) {
  const timeoutMs = Math.min(5000,deadline-Date.now());
  if (timeoutMs<=0) throw Error("timeout");
  const res = await guardedFetch(url,{route:"direct",maxRedirects:0,timeoutMs,maxBytes:8*1024*1024});
  if (res.status!==200 || res.truncated) throw Error("unavailable");
  return res.text();
}

// Only this trial RSS covers a whole account. Validate through the last known send before any writes.
export async function verifiedFeed(last: number, readBody: ReadBody) {
  const deadline = Date.now()+15000;
  const rss = load(await read(feed,deadline),{xmlMode:true});
  const items = rss("channel > item").toArray();
  if (rss("channel > title").text().trim()!=="微信公众号-高工智能汽车" || !items.length) throw Error("feed");
  const posts: MpPost[] = [];
  const bodies = new Map<string,Body>();
  const batches = new Map<string,{time:number;positions:Set<number>}>();
  let anchor = false;
  for (const item of items.slice(0,9)) {
    const link = URL.parse(rss(item).children("link").text().trim());
    const title = collapseWhitespace(rss(item).children("title").text());
    if (!title || !link || link.origin!=="https://mp.weixin.qq.com" || link.username || link.password ||
        !/^\/s(?:\/[\w-]+)?$/.test(link.pathname)) throw Error("link");
    const page = await read(link.href,deadline);
    const $ = load(page);
    const url = URL.parse($('meta[property="og:url"]').attr("content") ?? "");
    const ref = url && wechatPostUrl(url.href);
    if (!url || !ref || url.searchParams.get("__biz")!==biz || url.pathname!=="/s" ||
        url.origin!=="https://mp.weixin.qq.com" || !url.searchParams.get("sn") ||
        (link.pathname==="/s" && wechatPostUrl(link.href)!==ref) ||
        $("#js_name").text().trim()!=="高工智能汽车" || collapseWhitespace($("#activity-name").text())!==title)
      throw Error("identity");
    const time = Number($("script").text().match(/\bvar\s+ct\s*=\s*["']?(\d{10})\b/)?.[1]);
    const position = Number(url.searchParams.get("idx"));
    const mid = url.searchParams.get("mid")!;
    if (!time || time>Date.now()/1000 || !Number.isInteger(position) || position<1 || position>8 || !/^\d+$/.test(mid))
      throw Error("metadata");
    if (time<=last) {
      if (time===last && (await sql`SELECT 1 FROM articles WHERE source_id=${account} AND body_status='ok'
        AND published_at=to_timestamp(${last}) AND (url=${url.href} OR identity_key=${"url:"+ref}) LIMIT 1`).length) anchor=true;
      break;
    }
    const batch = batches.get(mid) ?? {time,positions:new Set<number>()};
    if (batch.time!==time || batch.positions.has(position)) throw Error("duplicate");
    batch.positions.add(position);
    batches.set(mid,batch);
    const post = {title,url:url.href,post_time:time,position,item_show_type:0,sn:url.searchParams.get("sn")!};
    const body = await readBody(post,page);
    if (!body) throw Error("body");
    posts.push(post);
    bodies.set(post.url,body);
  }
  if (!anchor || posts.length>8 || [...batches.values()].some(b=>Math.max(...b.positions)!==b.positions.size))
    throw Error("gap");
  return {posts,bodies};
}
