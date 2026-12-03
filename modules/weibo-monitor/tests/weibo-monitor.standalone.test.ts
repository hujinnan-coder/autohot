import assert from "node:assert/strict";
import { test } from "node:test";
import { accounts, initialDueAccounts, nextDueAt, tickTime } from "../backend/accounts.ts";
import { classifyPostStatus } from "../backend/link-check.ts";
import { matchMblog } from "../backend/resolve-links.ts";
import { parseTimeline, parseWeiboDate, selectFirstScanItems } from "../backend/timeline.ts";

test("Weibo timestamps use the supplied offset, including across a year boundary", () => {
  assert.equal(parseWeiboDate("Thu Nov 05 07:35:12 +0800 2026")?.toISOString(), "2026-11-04T23:35:12.000Z");
  assert.equal(parseWeiboDate("Fri Jan 01 00:15:00 +0800 2027")?.toISOString(), "2026-12-31T16:15:00.000Z");
  assert.equal(parseWeiboDate("Thu Dec 31 23:45:00 -0330 2026")?.toISOString(), "2027-01-01T03:15:00.000Z");
  assert.equal(parseWeiboDate("Fri Feb 30 07:35:12 +0800 2026"), null);
  assert.equal(parseWeiboDate("Thu Nov 05 07:35:12 2026"), null);
});

test("reads real status URLs, post metadata and large images from a Jina timeline", () => {
  const response = String.raw`Title: 微博
URL Source: https://m.weibo.cn/api/container/getIndex?type=uid&value=1749127163&containerid=1076031749127163

Markdown Content:
{"ok":1,"data":{"cards":[
  {"card_type":1},
  {"card_type":9,"mblog":{
    "id":"5370190923040007",
    "bid":"Rueq3AIC7",
    "created_at":"Thu Dec 03 14:50:39 +0800 2026",
    "text":"新车&nbsp; 发布<br>欢迎 <a href=\"/search\">预约试驾</a><img src=\"face.png\" alt=\"[doge]\">",
    "pics":[{"pid":"photo","url":"https://wx1.sinaimg.cn/thumb180/photo.jpg",
      "large":{"url":"https://wx1.sinaimg.cn/large/photo.jpg"}}],
    "user":{"id":1749127163,"screen_name":"雷军","verified_reason":"小米创办人",
      "profile_image_url":"https://tvax1.sinaimg.cn/avatar.jpg"}
  }},
  {"card_type":9,"mblog":{
    "id":"5370190923040008",
    "created_at":"未知",
    "text":"第二条微博",
    "user":{"screen_name":"雷军","profile_image_url":"https://tvax1.sinaimg.cn/other.jpg"}
  }},
  {"card_type":9,"mblog":{"bid":"MissingMid","text":"缺少帖子 ID"}}
]}}`;
  const { items, avatar } = parseTimeline(response, { uid: "1749127163" });
  assert.equal(avatar, "https://tvax1.sinaimg.cn/avatar.jpg");
  assert.deepEqual(items, [{
    url: "https://m.weibo.cn/status/5370190923040007",
    bodyText: "新车 发布 欢迎 预约试驾 [doge]",
    title: "新车 发布 欢迎 预约试驾 [doge]",
    publishedAt: "2026-12-03T06:50:39.000Z",
    author: "雷军",
    media: [{ kind: "image", url: "https://wx1.sinaimg.cn/large/photo.jpg" }],
    raw: { verified_reason: "小米创办人" },
  }, {
    url: "https://m.weibo.cn/status/5370190923040008",
    bodyText: "第二条微博",
    title: "第二条微博",
    publishedAt: null,
    author: "雷军",
    raw: {},
  }]);
});

test("keeps the supplied long post excerpt and only the image cover of a video", () => {
  const excerpt = "长文".repeat(72);
  const response = `{"ok":1,"data":{"cards":[{"mblog":{
    "id":"5370190923040009",
    "isLongText":true,
    "text":"${excerpt}…<a href='/detail/5370190923040009'>全文</a>",
    "page_info":{"type":"video","page_pic":{"url":"https://wx1.sinaimg.cn/large/cover.jpg"},
      "media_info":{"stream_url":"https://example.com/video.mp4"}}
  }}]}}`;
  const [item] = parseTimeline(response, { uid: "1749127163", now: new Date("2026-12-03T10:00:00Z") }).items;
  assert.equal(item?.url, "https://m.weibo.cn/status/5370190923040009");
  assert.equal(item?.bodyText, excerpt + "… 全文");
  assert.equal(item?.title, excerpt.slice(0, 137) + "...");
  assert.deepEqual(item?.media, [{ kind: "image", url: "https://wx1.sinaimg.cn/large/cover.jpg" }]);
});

test("rejects an empty timeline as an unrendered profile", () => {
  assert.throws(() => parseTimeline('{"ok":1,"data":{"cards":[]}}'), /Weibo profile was not rendered/);
});

test("rejects a timeline explicitly belonging to a different profile", () => {
  const response = `{"ok":1,"data":{"cards":[{"mblog":{
    "id":"5370190923040009","text":"微博正文","user":{"idstr":"456"}
  }}]}}`;
  assert.throws(() => parseTimeline(response, { uid: "123" }), /Weibo profile UID 456 does not match requested UID 123/);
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

test("prefers the longer match and greedily assigns an available Weibo post only once", () => {
  const older = { mid: "5370288431696843", text: "新车试驾开放，首批门店已上线。" };
  const newer = { mid: "5370288431696844", text: "新车试驾开放，第二批门店名单明天公布。" };
  const available = [older, newer];
  const first = matchMblog("新车试驾开放", available);
  const second = matchMblog("新车试驾开放", available.filter(post => post.mid !== first?.mid));
  assert.deepEqual([first, second], [newer, older]);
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

test("fast, mid, and rest scans recur after 120, 240, and 720 minutes from the tick", () => {
  const tick = tickTime(new Date("2026-11-20T23:51:30Z"));
  assert.equal(tick.toISOString(), "2026-11-20T23:50:00.000Z");
  assert.equal(nextDueAt("fast", tick).toISOString(), "2026-11-21T01:50:00.000Z");
  assert.equal(nextDueAt("mid", tick).toISOString(), "2026-11-21T03:50:00.000Z");
  assert.equal(nextDueAt("rest", tick).toISOString(), "2026-11-21T11:50:00.000Z");
});

test("initial due times spread all configured accounts evenly across their tier intervals", () => {
  const now = new Date("2026-11-20T00:00:00Z");
  const due = initialDueAccounts(now);
  assert.equal(due.length, accounts.size);
  assert.equal(new Set(due.map(({ sourceId }) => sourceId)).size, accounts.size);
  for (const tier of ["fast", "mid", "rest"] as const) {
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
  assert.deepEqual(accounts.get("weibopage-1243861097"), { uid: "1243861097", name: "李想", tier: "rest" });
});

test("only the two answers that mean readers lost the post withdraw it", () => {
  // 实测应答（2026-12-03，m.weibo.cn/statuses/show 在页面会话里调用）。
  assert.equal(classifyPostStatus({ ok: 1, data: { mid: "5371413280065125" } }), "alive");
  assert.equal(classifyPostStatus({ ok: 0, errno: "20101", msg: "该微博不存在", error_type: "alert", extra: "target weibo does not exist!" }), "deleted");
  assert.equal(classifyPostStatus({ ok: 0, errno: "20112", msg: "暂无查看权限", error_type: "alert", extra: "Permission Denied!" }), "restricted");
  // 访客墙、限流、服务异常都没有「这条没了」的意思：不下结论，留到下一次。
  assert.equal(classifyPostStatus({ ok: 0, errno: "100001", msg: "系统繁忙" }), "unknown");
  assert.equal(classifyPostStatus({ ok: -100, url: "https://visitor.passport.weibo.cn/visitor/visitor" }), "unknown");
  assert.equal(classifyPostStatus(null), "unknown");
  assert.equal(classifyPostStatus("not json"), "unknown");
});
