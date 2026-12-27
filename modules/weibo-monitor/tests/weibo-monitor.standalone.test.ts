import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { contentDocument } from "@aihot/backend/lib/page-content";
import { identityKeyForUrl } from "@aihot/backend/lib/url";
import { priceCopy } from "@aihot/industry/price-copy";
import { accounts, initialDueAccounts, nextDueAt, tickTime } from "../backend/accounts.ts";
import { classifyPostStatus } from "../backend/link-check.ts";
import { matchMblog, matchRepost } from "../backend/resolve-links.ts";
import { keepIndustryPost, readPublicTimeline, TIMELINE_CHROME } from "../backend/scan.ts";
import { parseSinaProfile, parseTimeline, parseWeiboDate, parseWeiboDisplayDate, selectFirstScanItems, weiboUrlForIngest } from "../backend/timeline.ts";

const profile = readFileSync(new URL("../fixtures/sample-profile.html", import.meta.url), "utf8");
const renderedAt = new Date("2026-11-28T11:00:00+08:00");

test("distinguishes price commentary from an announcement and a price change", () => {
  const title = "领克 10 价格公布，售价 17.58 万至 24.99 万元";
  const post = "领克 10 的价格出来了。先说结论：它卖的不是便宜，是级别。";
  const copy = priceCopy(post, title, title, "observer", "new_car", ["车评人"]);
  assert.equal(copy?.title, "价格解读｜领克 10 售价 17.58 万至 24.99 万元");
  assert.equal(copy?.kind, "commentary");
  assert.doesNotMatch(copy!.summary, /公布/);
  assert.equal(priceCopy("今日正式上市，我认为很有竞争力", title, title, "observer")?.title, title);
  assert.equal(priceCopy("即日起指导价下调 1 万", title, title)?.title, "领克 10 价格调整，售价 17.58 万至 24.99 万元");
  assert.equal(priceCopy(post, title, title, "principal")?.title, title);
  assert.equal(priceCopy("我认为今年销量很好", "销量破万", ""), undefined);
});

test("Sina profiles keep the original Weibo status, author and Beijing time without counters or duplicate links", () => {
  const account = { uid: "123", name: "测试车联" };
  const post = `<a class="post-link" href="/news/detail/5377910820834364.html"><article>
    <div class="post-head"><div class="uname">测试车联</div><div class="time">2026-12-19 18:48<span class="src">来自 微博网页版</span></div></div>
    <div class="post-text">新车 <b>上市</b>\u200b</div><div class="post-actions">36</div></article></a>`;
  const page = (body: string) => `<html><head><title>测试车联的微博_新浪新闻</title></head><body><div class="feed">${body}</div></body></html>`;
  const now = new Date("2026-12-19T19:00:00+08:00");
  const read = (body: string, expected = account) => parseSinaProfile(page(body), expected, now);
  const result = read(post + post + post.replace("测试车联", "其他账号").replace("4364", "4365"));
  assert.equal(result.profileUid, "123");
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0]!.url, "https://m.weibo.cn/status/5377910820834364");
  assert.equal(result.items[0]!.publishedAt, "2026-12-19T10:48:00.000Z");
  assert.equal(result.items[0]!.bodyText, "新车 上市");
  assert.equal(result.items[0]!.author, account.name);
  const withDate = (value: string) => post.replace('class="time"', `class="time" datetime="${value}"`);
  assert.equal(read(withDate("  ")).items[0]!.publishedAt, "2026-12-19T10:48:00.000Z");
  assert.equal(read(post.replace("2026-12-19 18:48", '<time datetime="">2026-12-19 18:48</time>')).items[0]!.publishedAt, "2026-12-19T10:48:00.000Z");
  for (const invalid of ["2026-02-30T00:01:15.123Z", "2026-12-19T11:01:00.001Z", "2026-12-19 18:48.123", "2026-12-19T18:48:00+25:00"]) {
    assert.throws(() => read(withDate(invalid)), /No dated posts/);
  }
  assert.throws(() => read(post, { ...account, name: "其他账号" }));
  assert.throws(() => read(post.replace("2026-12-19 18:48", "")));
  assert.throws(() => read("登录后查看更多"));
});

test("Sina distinguishes quoted text from the comment, skips avatars and respects explicit offsets", () => {
  const html = `<html><head><title>车评的微博_新浪新闻</title></head><body><div class="feed">
    <a class="post-link" href="/news/detail/234.html"><div class="post-head"><img src="https://wx1.sinaimg.cn/large/avatar.jpg">
    <span class="uname">车评</span><time class="time" datetime="2026-01-01T00:01:15+08:00">昨天</time></div>
    <div class="post-text">看好</div><div class="post-repost" data-mid="567"><span class="orig-name">@厂家：</span>量产
    <img data-src="//wx2.sinaimg.cn/mw690/car.jpg"><img src="https://wx2.sinaimg.cn/large/car.jpg">
    <img src="https://wx2.sinaimg.cn.invalid/large/bad.jpg"></div></a></div></body></html>`;
  const read = (s: string) => parseSinaProfile(s, { uid: "123", name: "车评" }, renderedAt).items[0]!;
  const item = read(html);
  assert.equal(item.publishedAt, "2025-12-31T16:01:15.000Z");
  assert.equal(read(html.replace("15+08:00", "15.123+08:00")).publishedAt, "2025-12-31T16:01:15.123Z");
  assert.equal(read(html.replace("15+08:00", "15.5")).publishedAt, "2025-12-31T16:01:15.500Z");
  assert.equal(item.bodyText, "看好\n转发原文（@厂家）：量产");
  assert.deepEqual(item.raw.weibo_repost, { comment: "看好", origin_mid: "567", original_author: "厂家", original_text: "量产" });
  assert.deepEqual(item.media, [{ kind: "image", url: "https://wx2.sinaimg.cn/large/car.jpg" }]);
  assert.equal(read(html.replace(' data-mid="567"', "").replace("@厂家：", "")).raw.weibo_repost?.origin_mid, null);
  assert.throws(() => read(html.replace("2026-01-01", "2026-02-30")));
  assert.throws(() => read(html.replace("2026-01-01", "2027-01-01")));
});

test("Weibo timestamps use the supplied offset, including across a year boundary", () => {
  assert.equal(parseWeiboDate("Thu Nov 05 07:35:12 +0800 2026")?.toISOString(), "2026-11-04T23:35:12.000Z");
  assert.equal(parseWeiboDate("Fri Jan 01 00:15:00 +0800 2027")?.toISOString(), "2026-12-31T16:15:00.000Z");
  assert.equal(parseWeiboDate("Thu Dec 31 23:45:00 -0330 2026")?.toISOString(), "2027-01-01T03:15:00.000Z");
  assert.equal(parseWeiboDate("Fri Feb 30 07:35:12 +0800 2026"), null);
  assert.equal(parseWeiboDate("Thu Nov 05 07:35:12 2026"), null);
});

test("a public profile must identify the expected author and contain dated posts before replacing Reader", async () => {
  const direct = await readPublicTimeline("1749127163", async () => profile);
  assert.ok(direct);
  assert.deepEqual(direct.items.map(item => item.bodyText), parseTimeline(profile).items.map(item => item.bodyText));
  assert.equal(await readPublicTimeline("123", async () => profile), null);
  assert.equal(await readPublicTimeline("1749127163", async () => "<div class=mod-fil-n>雷军</div>"), null);
  assert.equal(await readPublicTimeline("1749127163", async () => "<title>Sina Visitor System</title>"), null);
  assert.equal(await readPublicTimeline("1749127163", async () => { throw new Error("timeout"); }), null);
});

test("reads the posts, page author and signed avatar from a hydrated profile", () => {
  const { items, avatar } = parseTimeline(profile, { now: renderedAt });
  assert.ok(items.some(item => "weibo_time_estimated" in item.raw));
  assert.ok(items.some(item => item.publishedAt && !("weibo_time_estimated" in item.raw)));
  const statusPosts = items.filter(item => !item.url.includes("#"));
  const shortPosts = items.filter(item => item.url.includes("#"));
  assert.ok(items.length >= 9);
  assert.equal(statusPosts.length, 5);
  assert.equal(shortPosts.length, 6);
  for (const item of statusPosts) {
    assert.match(item.url, /^https:\/\/m\.weibo\.cn\/status\/\d+$/);
    assert.match(item.bodyText, /\.\.\.$/);
  }
  for (const item of shortPosts) {
    assert.match(item.url, /^https:\/\/m\.weibo\.cn\/u\/1749127163#[a-f0-9]{16}$/);
    assert.equal(new URL(item.url).hash.slice(1), createHash("sha1").update(item.bodyText).digest("hex").slice(0, 16));
  }
  for (const item of items) {
    assert.equal(item.author, "雷军");
    assert.ok(item.title.length <= 143);
    assert.doesNotMatch(item.bodyText, /置顶|展开全文|21分钟前|6万次播放/);
    assert.equal("retweeted_status" in item.raw, false);
    assert.equal("weibo_repost" in item.raw, false);
  }
  assert.ok(items.some(item => item.bodyText.includes("关注和支持")));
  assert.equal(items.find(item => item.url.endsWith("/5369510837357649"))?.publishedAt, "2026-11-25T14:30:00.000Z");
  assert.deepEqual(items.find(item => item.url.endsWith("/5370190923040007"))?.media, [
    { kind: "image", url: "https://wx1.sinaimg.cn/large/001Un9Srly1ijgi54mc5tj60u013z42p02.jpg" },
    { kind: "image", url: "https://wx2.sinaimg.cn/large/001Un9Srly1ijgi545xddj60u013z44902.jpg" },
    { kind: "image", url: "https://wx2.sinaimg.cn/large/001Un9Srly1ijgi54f70lj60u013z0xt02.jpg" },
  ]);
  assert.ok(avatar);
  assert.ok(new URL(avatar).searchParams.get("ssig"));
  assert.equal(parseTimeline(profile.replaceAll("ssig=", "unsigned="), { now: renderedAt }).avatar, null);
});

test("keeps up to nine distinct Weibo CDN images per post, upgrading only thumbnail path segments", () => {
  const cdn = "https://wx1.sinaimg.cn";
  const urls = [
    `${cdn}/thumb180/a.jpg?name=thumb300`, `${cdn}/large/a.jpg?name=thumb300`,
    `${cdn}/album/thumb300/b.jpg`, `${cdn}/mw690/c.jpg`, `${cdn}/mw2000/d.jpg`, `${cdn}/other/e.jpg`,
    "https://sinaimg.cn/large/root.jpg", "https://wx1.sinaimg.cn.example.org/large/other.jpg", "ftp://wx1.sinaimg.cn/large/a.jpg",
    ...Array.from({ length: 5 }, (_, i) => `http://wx2.sinaimg.cn/large/${i}.jpg`),
  ];
  const html = `<article class="weibo-main"><p>微博正文</p><img src="${cdn}/large/outside.jpg">
    <div class="weibo-media">图片控件${urls.map(url => `<img src="${url}">`).join("")}</div></article>`;
  const [item] = parseTimeline(html, { uid: "123" }).items;
  assert.equal(item?.bodyText, "微博正文");
  assert.deepEqual(item?.media, [
    `${cdn}/large/a.jpg?name=thumb300`, `${cdn}/album/large/b.jpg`, `${cdn}/mw690/c.jpg`, `${cdn}/mw2000/d.jpg`, `${cdn}/other/e.jpg`,
    ...Array.from({ length: 4 }, (_, i) => `http://wx2.sinaimg.cn/large/${i}.jpg`),
  ].map(url => ({ kind: "image", url })));
});

test("reads relative dates from post headers and keeps a short post URL when its age changes", () => {
  const { items } = parseTimeline(profile, { now: renderedAt });
  const minutePost = items.find(item => item.bodyText.startsWith("这个雪季，你最期待的是什么？"));
  const hourPost = items.find(item => item.url.endsWith("/5370204134838420"));
  assert.ok(minutePost?.publishedAt);
  assert.ok(hourPost?.publishedAt);
  const minutes = (renderedAt.getTime() - Date.parse(minutePost.publishedAt)) / 60_000;
  const hours = (renderedAt.getTime() - Date.parse(hourPost.publishedAt)) / 3_600_000;
  assert.ok(minutes >= 21 && minutes < 22);
  assert.ok(hours >= 2 && hours < 3);
  assert.equal(parseTimeline(profile.replace(">21分钟前<", ">22分钟前<"), { now: renderedAt }).items
    .find(item => item.bodyText === minutePost.bodyText)?.url, minutePost.url);
});

test("short posts remain distinct after the ingest URL is normalized", () => {
  const { items } = parseTimeline(profile, { now: renderedAt });
  const identities = items.map(item => identityKeyForUrl(weiboUrlForIngest(item.url)));
  assert.equal(new Set(identities).size, items.length);
  assert.ok(identities.every(Boolean));
});

// 页面结构取自 2026-12-12 孙智戴的主页。
const repostOrigin = { mid: "5374596832559951", text: "理想汽车，五项销量第一！" };
const reposterPage = { now: new Date("2026-12-12T12:00:00+08:00"), uid: "2152196377" };
const original = `<div class="weibo-rp"><div class="weibo-text"><span><a href="https://m.weibo.cn/u/6001272153"> @理想汽车</a>: </span>
  <span>${repostOrigin.text}<a href="/status/${repostOrigin.mid}">全文</a></span></div>
  <div class="weibo-media"><img src="https://wx1.sinaimg.cn/thumb180/original.jpg"></div></div>`;

function timelinePost(time: string, own: string, reposted = "") {
  return `<header class="weibo-top"><h4><span class="time">${time}</span></h4></header>
    <article class="weibo-main"><div class="tips-box"></div>
    <div class="weibo-og"><div class="weibo-text">${own}</div></div>${reposted}</article>`;
}

test("the lean Reader response preserves the full timeline, including reposts and signed media", () => {
  const html = profile.replace("</body>", timelinePost("11-26 12:13", '这条有更新<a href="/status/123">全文</a>', original) + "</body>");
  const doc = contentDocument(html);
  const before = doc.toString();
  const media = () => Array.from(doc.querySelectorAll("video, source, img[src], a[href]"), el => el.outerHTML);
  const originalMedia = media();
  for (const el of doc.querySelectorAll(TIMELINE_CHROME)) el.remove();
  const after = doc.toString();
  assert.ok(after.length < before.length);
  assert.deepEqual(media(), originalMedia);
  assert.deepEqual(parseTimeline(after, { now: renderedAt }), parseTimeline(html, { now: renderedAt }));
});

test("a repost retains both texts and records the original's mid without taking its address", () => {
  const { items } = parseTimeline(`<div><div class="mod-fil-n">孙智戴</div>
    <div class="mod-fil-desc">微博认证：汽车博主</div>
    ${timelinePost("12-10 00:05", '奥利给<span class="url-icon"><img alt=""></span>', original)}
    ${timelinePost("12-10 00:06", "转发微博", original)}
    ${timelinePost("12-11 23:29", '蔚来NIOLife 全新自研的16寸智能折叠自行车<a href="/status/5374961519951882">全文</a>')}
    </div>`, reposterPage);
  const [withComment, bare, own] = items;
  // 两条转发稿各走短帖的兜底地址：互相不同，也都不是原帖的地址。
  for (const item of [withComment, bare]) {
    assert.match(item.url, /^https:\/\/m\.weibo\.cn\/u\/2152196377#[a-f0-9]{16}$/);
    assert.ok(item.bodyText.includes("理想汽车，五项销量第一"));
  }
  assert.notEqual(withComment.url, bare.url);
  assert.ok(withComment.bodyText.startsWith("奥利给"));
  assert.deepEqual(withComment.raw.weibo_repost, { comment: "奥利给", origin_mid: repostOrigin.mid });
  assert.equal(withComment.raw.verified_reason, "汽车博主");
  // 自己的长帖照常用自己的地址。
  assert.equal(own.url, "https://m.weibo.cn/status/5374961519951882");
  assert.equal("weibo_repost" in own.raw, false);
});

test("a long repost comment uses its own full-text link and cleans the comment like the body", () => {
  const [item] = parseTimeline(timelinePost("12-10 00:05", `
    <span>今天发布</span>  欢迎试驾<a href="/status/5374608150892629">全文</a>
    <button>展开全文</button><a>关注</a><button>私信</button>
    <span class="time">12-10 00:05</span><div class="weibo-media">播放次数</div>`, original), reposterPage).items;
  assert.equal(item.url, "https://m.weibo.cn/status/5374608150892629");
  assert.deepEqual(item.raw.weibo_repost, { comment: "今天发布 欢迎试驾", origin_mid: repostOrigin.mid });
});

test("a link to another status in a repost comment does not replace the fallback URL", () => {
  const [item] = parseTimeline(timelinePost("12-10 00:05", '奥利给<a href="/status/2">参见另一帖</a>', original), reposterPage).items;
  assert.match(item.url, /^https:\/\/m\.weibo\.cn\/u\/2152196377#[a-f0-9]+$/);
});

test("a repost without an original status link records a null origin mid", () => {
  const quoted = `<div class="weibo-rp"><div class="weibo-text">${repostOrigin.text}</div></div>`;
  const [item] = parseTimeline(timelinePost("12-10 00:05", "奥利给", quoted), reposterPage).items;
  assert.deepEqual(item.raw.weibo_repost, { comment: "奥利给", origin_mid: null });
});

test("a status citation identifies neither an original post nor a repost's origin", () => {
  const citation = '技术解读<a href="/status/12">相关报道</a>';
  const [item, repost] = parseTimeline(timelinePost("12-10 00:05", citation) +
    timelinePost("12-10 00:06", "参考", `<div class="weibo-rp">${citation}</div>`), reposterPage).items;
  assert.match(item.url, /\/u\/2152196377#/);
  assert.equal(repost.raw.weibo_repost?.origin_mid, null);
});

test("a repost and its original from separate profiles have distinct ingest identities", () => {
  const [repost] = parseTimeline(timelinePost("12-10 00:05", "奥利给", original), reposterPage).items;
  const [originalPost] = parseTimeline(timelinePost("12-09 23:45",
    `${repostOrigin.text}<a href="/status/${repostOrigin.mid}">全文</a>`), { ...reposterPage, uid: "6001272153" }).items;
  assert.equal(originalPost.url, `https://m.weibo.cn/status/${repostOrigin.mid}`);
  const keys = [repost, originalPost].map(item => identityKeyForUrl(weiboUrlForIngest(item.url)));
  assert.ok(keys.every(Boolean));
  assert.notEqual(keys[0], keys[1]);
});

test("matches a Weibo post by its exact text", () => {
  const post = { mid: "5370288431696843", text: "这个雪季，你最期待的是什么？" };
  assert.equal(matchMblog(post.text, [post]), post);
});

test("matches a Weibo post with HTML, topic decorations and extra whitespace", () => {
  const post = {
    mid: "5370288431696843",
    text: '<a href="/search">#冬日出行#</a><br><span>新车今天发布</span>&nbsp;\n  欢迎试驾',
  };
  assert.equal(matchMblog("新车今天发布 欢迎试驾", [post]), post);
});

test("matches a 60-character article prefix against a truncated Weibo post", () => {
  const articleText = "新车今天发布，欢迎到店了解配置和试驾安排。".repeat(5);
  const post = { mid: "5370288431696843", text: `${articleText.slice(0, 72)}…<a href="/status/5370288431696843">全文</a>` };
  assert.equal(matchMblog(articleText.slice(0, 60), [post]), post);
});

test("a common opening alone cannot identify either post, even if one is longer", () => {
  const older = { mid: "5370288431696843", text: "新车试驾开放，首批门店已上线。" };
  const newer = { mid: "5370288431696844", text: "新车试驾开放，第二批门店名单明天公布。" };
  const available = [older, newer];
  assert.equal(matchMblog("新车试驾开放", available), null);
  assert.equal(matchMblog(older.text, available), older);
  assert.equal(matchMblog(newer.text, available), newer);
});

test("uses the closest Weibo post date to break ties between equally long matches", () => {
  const text = "新车试驾开放，欢迎预约。";
  const older = { mid: "5370288431696843", text, createdAt: new Date("2026-11-26T10:00:00Z") };
  const newer = { mid: "5370288431696844", text, createdAt: new Date("2026-11-28T10:00:00Z") };
  assert.equal(matchMblog(text, [older, newer], new Date("2026-11-28T10:01:00Z")), newer);
});

test("returns null for a Weibo post with no match or an empty article prefix", () => {
  const post = { mid: "5370288431696843", text: "这个雪季，你最期待的是什么？" };
  assert.equal(matchMblog("新车试驾开放", [post]), null);
  assert.equal(matchMblog("", [post]), null);
});

test("matches a repost's own mid by original mid and comment", () => {
  const post = { mid: "5374608150892629", text: "<span>奥 利给</span>", retweeted: repostOrigin };
  const otherComment = { ...post, mid: "3", text: "转发微博" };
  const otherOrigin = { ...post, mid: "4", retweeted: { ...repostOrigin, mid: "5" } };
  const standalone = { mid: "6", text: post.text };
  assert.equal(matchRepost({ comment: "奥利 给", origin_mid: repostOrigin.mid }, "",
    [otherComment, otherOrigin, standalone, post])?.mid, post.mid);
  assert.equal(matchRepost({ comment: " ", origin_mid: repostOrigin.mid }, "", [post]), post);
});

test("leaves a repost unresolved when two candidates match", () => {
  const post = { mid: "5374608150892629", text: "奥利给", retweeted: repostOrigin };
  const other = { ...post, mid: "3" };
  assert.equal(matchRepost({ comment: "奥利给", origin_mid: repostOrigin.mid }, "", [post, other]), null);
});

test("without an original mid, matches both the comment and a prefix of the quoted text", () => {
  const quoted = "🏅理想汽车，五项销量第一！公布了最新销量和细分市场排名。".repeat(2);
  const post = { mid: "5374608150892629", text: "奥利给", retweeted: {
    mid: repostOrigin.mid, text: `<span>${quoted}</span><br>后续公布完整数据。`,
  } };
  const differentQuote = { ...post, mid: "3", retweeted: { mid: "4", text: "其他销量消息" } };
  const differentComment = { ...post, mid: "5", text: "转发微博" };
  const emptyQuote = { ...post, mid: "6", retweeted: { mid: "7", text: "<br>" } };
  assert.equal(matchRepost({ comment: "奥利给", origin_mid: null }, `奥利给@理想汽车:${quoted}`,
    [differentQuote, differentComment, emptyQuote, post]), post);
});

test("leaves a repost unresolved when both the comment and the original mid are absent", () => {
  const post = { mid: "5374608150892629", text: "", retweeted: repostOrigin };
  assert.equal(matchRepost({ comment: " \n ", origin_mid: null }, repostOrigin.text, [post]), null);
});

test("a repost comment matches as a whole: text that merely starts with it is another post", () => {
  // 同一个账号转了同一个原帖两次，评论一个是「值得一看」，一个是「值得一看，等下再补」。
  const longer = { mid: "5374608150892630", text: "值得一看，等下再补", retweeted: repostOrigin };
  const exact = { mid: "5374608150892629", text: "值得一看", retweeted: repostOrigin };
  assert.equal(matchRepost({ comment: "值得一看", origin_mid: repostOrigin.mid }, "", [longer, exact]), exact);
  assert.equal(matchRepost({ comment: "值得一看", origin_mid: repostOrigin.mid }, "", [longer]), null);
  // 页面把评论截短了显示：省略号结尾的短评论仍是卡片文字的开头。
  assert.equal(matchRepost({ comment: "值得一看…", origin_mid: repostOrigin.mid }, "", [longer]), longer);
  // 接口文字里长评论的结尾是「全文」链接，页面上这个控件是清掉的。
  const withFullTextLink = { mid: "5374608150892631", text: '值得一看<a href="/status/5374608150892631">全文</a>', retweeted: repostOrigin };
  assert.equal(matchRepost({ comment: "值得一看", origin_mid: repostOrigin.mid }, "", [withFullTextLink]), withFullTextLink);
});

test("the original's opening quoted in the comment does not stand in for the original", () => {
  const opening = "工艺堪比单台定制的大学生方程式了";
  const post = { mid: "5374608150892629", text: `「${opening}」说得好`, retweeted: { mid: repostOrigin.mid, text: opening } };
  assert.equal(matchRepost({ comment: post.text, origin_mid: null }, post.text, [post]), null);
  assert.equal(matchRepost({ comment: post.text, origin_mid: null }, `${post.text} @圣安东尼奥小石匠 : ${opening}`, [post]), post);
});

test("Weibo calendar dates use Beijing time and roll back a year only beyond one day", () => {
  const now = new Date("2026-12-31T16:30:00Z");
  for (const [label, expected] of [
    ["12-2 06:17", "2026-12-01T22:17:00.000Z"],
    ["9-5 17:52", "2026-09-05T09:52:00.000Z"],
    ["12-31 23:45", "2026-12-31T15:45:00.000Z"],
    ["12-31", "2026-12-30T16:00:00.000Z"],
    ["昨天 23:45", "2026-12-31T15:45:00.000Z"],
    ["00:15", "2026-12-31T16:15:00.000Z"],
    ["01-02 00:30", "2027-01-01T16:30:00.000Z"],
    ["01-02 00:31", "2026-01-01T16:31:00.000Z"],
  ] as const) {
    assert.equal(parseWeiboDisplayDate(label, now)?.toISOString(), expected, label);
  }
  for (const label of ["02-30", "25:00", "昨天 22:60", "未知"]) {
    assert.equal(parseWeiboDisplayDate(label, now), null, label);
  }
});

test("a stale render crossing midnight keeps display dates in the past", () => {
  // 页面在 11-30 深夜渲染、12-1 00:30 才抓到：裸「20:54」属于 11-30，不是抓取那天的 20:54（李想 11-30 20:54 存成 12-1 20:54 的实证）。
  const fetchAt = new Date("2026-12-01T00:30:00+08:00");
  assert.equal(parseWeiboDisplayDate("20:54", fetchAt)?.toISOString(), "2026-11-30T12:54:00.000Z");
  assert.equal(parseWeiboDisplayDate("今天 20:54", fetchAt)?.toISOString(), "2026-11-30T12:54:00.000Z");
  assert.equal(parseWeiboDisplayDate("08:01", fetchAt)?.toISOString(), "2026-11-30T00:01:00.000Z");
  // 相对偏移从抓取时刻起算，不受影响；没跨午夜的读取也不变。
  assert.equal(parseWeiboDisplayDate("5分钟前", fetchAt)?.toISOString(), "2026-11-30T16:25:00.000Z");
  assert.equal(parseWeiboDisplayDate("08:01", new Date("2026-12-01T09:00:00+08:00"))?.toISOString(), "2026-12-01T00:01:00.000Z");
});

test("the first scan selects the five newest items even when an old post is pinned first", () => {
  const items = [1, 7, 6, 5, 4, 3, 2].map(day => ({ publishedAt: `2026-11-0${day}T00:00:00.000Z` }));
  const originalOrder = [...items];
  assert.deepEqual(selectFirstScanItems(items), items.slice(1, 6));
  assert.deepEqual(items, originalOrder);
});

test("the first scan keeps every item when there are fewer than five", () => {
  const older = { publishedAt: "2026-11-04T00:00:00.000Z" };
  const newer = { publishedAt: "2026-11-05T00:00:00.000Z" };
  assert.deepEqual(selectFirstScanItems([older, newer]), [newer, older]);
});

test("the first scan puts items without a publication date after dated items", () => {
  const dated = [5, 4, 3, 2].map(day => ({ publishedAt: `2026-11-0${day}T00:00:00.000Z` }));
  const undated = { publishedAt: null, id: "undated" };
  const otherUndated = { publishedAt: null, id: "other-undated" };
  assert.deepEqual(selectFirstScanItems([undated, ...dated, otherUndated]), [...dated, undated]);
});

test("industry monitoring keeps engineering and export leads while rejecting giveaways", () => {
  assert.ok(keepIndustryPost("归元平台白车身结构变化"));
  assert.ok(keepIndustryPost("部分进口车型清关要求有变化"));
  assert.ok(!keepIndustryPost("转发抽奖，送车展门票"));
  assert.ok(!keepIndustryPost("今天出门天气好"));
});

test("profile intervals run from the tick", () => {
  const tick = tickTime(new Date("2026-11-20T23:51:30Z"));
  assert.equal(tick.toISOString(), "2026-11-20T23:50:00.000Z");
  assert.equal(nextDueAt("fast", tick).toISOString(), "2026-11-21T01:50:00.000Z");
  assert.equal(nextDueAt("mid", tick).toISOString(), "2026-11-21T03:50:00.000Z");
  assert.equal(nextDueAt("eightHour", tick).toISOString(), "2026-11-21T07:50:00.000Z");
  assert.equal(nextDueAt("rest", tick).toISOString(), "2026-11-21T23:50:00.000Z");
});

test("initial due times spread all configured accounts evenly across their tier intervals", () => {
  const now = new Date("2026-11-20T00:00:00Z");
  const due = initialDueAccounts(now);
  assert.equal(due.length, accounts.size);
  assert.equal(new Set(due.map(({ sourceId }) => sourceId)).size, accounts.size);
  for (const tier of ["fast", "mid", "eightHour", "rest"] as const) {
    const count = [...accounts.values()].filter(account => account.tier === tier).length;
    const minutes = due.filter(({ sourceId }) => accounts.get(sourceId)!.tier === tier)
      .map(({ nextDueAt }) => (nextDueAt.getTime() - now.getTime()) / 60_000)
      .sort((a, b) => a - b);
    assert.equal(minutes.length, count);
    if (count === 0) continue;
    const interval = (nextDueAt(tier, now).getTime() - now.getTime()) / 60_000;
    const spacing = interval / count;
    assert.equal(minutes[0], 0);
    for (const [index, minute] of minutes.entries()) {
      const gap = (minutes[index + 1] ?? interval) - minute;
      assert.ok(minute >= 0 && minute < interval);
      assert.ok(gap >= Math.floor(spacing) && gap <= Math.ceil(spacing));
    }
  }
  assert.deepEqual(accounts.get("weibopage-1243861097"), {
    uid: "1243861097", name: "李想", tier: "rest", source: { tier: "T2", tags: ["高管", "微博"] },
  });
});

test("only the two answers that mean readers lost the post withdraw it", () => {
  // 实测应答（2026-12-03，页面会话里调用 m.weibo.cn/statuses/show）。
  assert.equal(classifyPostStatus({ ok: 1, data: { mid: "5371413280065125" } }), "alive");
  assert.equal(classifyPostStatus({ ok: 0, errno: "20101", msg: "该微博不存在", error_type: "alert", extra: "target weibo does not exist!" }), "deleted");
  assert.equal(classifyPostStatus({ ok: 0, errno: "20112", msg: "暂无查看权限", error_type: "alert", extra: "Permission Denied!" }), "restricted");
  // 限流、服务异常、访客墙都没有「这条没了」的意思：不下结论，留到下一次。
  assert.equal(classifyPostStatus({ ok: 0, errno: "100001", msg: "系统繁忙" }), "unknown");
  assert.equal(classifyPostStatus({ ok: -100, url: "https://visitor.passport.weibo.cn/visitor/visitor" }), "unknown");
  assert.equal(classifyPostStatus(null), "unknown");
  assert.equal(classifyPostStatus("not json"), "unknown");
});
