// What the counts are made of, read off real user agents and addresses: no database server, no network.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { migrationPlan } from "../../../scripts/migration-safety.ts";
import { agentOf, aiProduct, classifyAgent, classifyApi, classifyPath, classifyReferrer, clientClass, languageLabel, refHostLabel, statusClass } from "../backend/classify.ts";
import { geoReady, isVisitor, networkAddress, networkOf, placeOf, publicIPv4, publicIPv6 } from "../backend/geo.ts";
import { KIND, MAX_MS, NAV_KIND, landingTag, outboundTarget, screenBucket, languageTag } from "../backend/collect.ts";

const CHROME_WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const SAFARI_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4.1 (KHTML, like Gecko) Safari/605.1.15";
const SAFARI_IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const WECHAT_ANDROID = "Mozilla/5.0 (Linux; Android 14; PJD110 Build/UKQ1.230917.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/122.0.6261.119 Mobile Safari/537.36 XWEB/1220117 MMWEBSDK/20240404 MMWEBID/1234 MicroMessenger/8.0.49.2600(0x2800313A) WeChat/arm64 Weixin NetType/5G Language/zh_CN ABI/arm64";
const WECHAT_WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36 NetType/WIFI MicroMessenger/7.0.20.1781(0x6700143B) WindowsWechat(0x63090a13) XWEB/11275";
const HARMONY = "Mozilla/5.0 (Phone; OpenHarmony 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36 ArkWeb/4.1.6.1 Mobile";
// On an iPhone an app's own browser names no engine and no Safari: only the app says what it is.
const WECHAT_IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.44(0x18002c2b) NetType/WIFI Language/zh_CN";
const DINGTALK_IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 DingTalk/7.5.0(2)";
const IPHONE_SCRIPT = "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 python-requests/2.31.0";
const who = (userAgent: string) => clientClass(agentOf(userAgent), userAgent);

test("a browser is read by its engine, system and kind of device, and an app's own browser by the app", () => {
  assert.deepEqual(classifyAgent(CHROME_WINDOWS), { browser: "chrome", version: "131", os: "windows", device: "desktop", app: null, bot: false });
  assert.deepEqual(classifyAgent(SAFARI_MAC), { browser: "safari", version: "17", os: "macos", device: "desktop", app: null, bot: false });
  assert.deepEqual(classifyAgent(SAFARI_IPHONE), { browser: "safari", version: "17", os: "ios", device: "mobile", app: null, bot: false });
  assert.deepEqual(classifyAgent(WECHAT_ANDROID), { browser: "chrome", version: "122", os: "android", device: "mobile", app: "wechat", bot: false });
  assert.deepEqual(classifyAgent(WECHAT_WINDOWS), { browser: "chrome", version: "122", os: "windows", device: "desktop", app: "wechat", bot: false });
  assert.deepEqual(classifyAgent(HARMONY), { browser: "chrome", version: "114", os: "harmony", device: "mobile", app: null, bot: false });
  assert.deepEqual(classifyAgent(WECHAT_IPHONE), { browser: "webview", version: null, os: "ios", device: "mobile", app: "wechat", bot: false });
  assert.deepEqual(classifyAgent(DINGTALK_IPHONE), { browser: "webview", version: null, os: "ios", device: "mobile", app: "dingtalk", bot: false });
  // The engine's own token comes first: Chrome on an iPhone says Safari too, and a Linux desktop is not a phone.
  assert.equal(classifyAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/127.0.6533.77 Mobile/15E148 Safari/604.1").browser, "chrome");
  const linux = classifyAgent("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36");
  assert.deepEqual([linux.os, linux.device], ["linux", "desktop"]);
  assert.deepEqual([classifyAgent("Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1").device,
    classifyAgent("Mozilla/5.0 (Linux; Android 13; SM-X700) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36").device], ["tablet", "tablet"]);
  assert.equal(classifyAgent("").bot, false);
  assert.equal(classifyAgent("").browser, "other");
});

test("a person's browser, a feed reader, a crawler, an AI product and a script are told apart", () => {
  for (const userAgent of [CHROME_WINDOWS, SAFARI_IPHONE, WECHAT_ANDROID, WECHAT_IPHONE, DINGTALK_IPHONE, HARMONY]) assert.equal(who(userAgent), "browser", userAgent.slice(0, 40));
  assert.equal(who("Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148"), "browser", "an app's browser that names nothing is still somebody reading");
  assert.equal(who("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/605.1.15 (KHTML, like Gecko)"), "program", "on a desktop that shape of a name is more often a tool");
  assert.equal(who("Feedly/1.0 (+http://www.feedly.com/fetcher.html; like FeedFetcher-Google)"), "feed");
  assert.equal(who("Mozilla/5.0 (compatible; NetNewsWire/5.1 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15)"), "feed");

  const crawler = (userAgent: string) => assert.equal(who(userAgent), "crawler", userAgent);
  crawler("Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)");
  crawler("Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)");
  crawler("Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)");
  crawler("Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1 (compatible; PetalBot;+https://aspiegel.com/petalbot)");

  assert.equal(who("Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.2; +https://openai.com/gptbot"), "ai");
  assert.equal(who("Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Mobile Safari/537.36 (compatible; Bytespider; spider-feedback@bytedance.com)"), "ai");
  assert.equal(who("Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)"), "ai");
  for (const [token, product] of Object.entries({
    "Claude-SearchBot": "claude-search", "Claude-User": "claude", ClaudeBot: "anthropic", "Claude-Web": "anthropic",
    "OAI-SearchBot": "chatgpt-search", "ChatGPT-User": "chatgpt", GPTBot: "openai",
  })) {
    const ua = `Mozilla/5.0 (compatible; ${token}/1.0)`;
    assert.deepEqual([who(ua), aiProduct(ua)], ["ai", product], token);
  }
  assert.equal(aiProduct("Mozilla/5.0 (compatible; Bytespider; spider-feedback@bytedance.com)"), "doubao");

  const program = (userAgent: string) => assert.equal(who(userAgent), "program", userAgent);
  program("curl/8.4.0");
  program("python-requests/2.31.0");
  program("UptimeRobot/2.0; http://www.uptimerobot.com/");
  program("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0.0.0 Safari/537.36");
  program("foo/1.0");
  program(IPHONE_SCRIPT);
  // An in-app browser of an AI product is still a person reading.
  assert.equal(who("Mozilla/5.0 (Linux; Android 13; PJD110) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36 Doubao/6.5.0"), "browser");
});

test("only an address the site serves is a page, and a content page only by a well formed one", () => {
  const page = (path: string) => classifyPath(path);
  assert.deepEqual(page("/"), { path: "/", type: "home" });
  assert.deepEqual(page("/all/"), { path: "/all", type: "pool" });
  assert.deepEqual(page("/tools"), { path: "/tools", type: "tools" });
  assert.deepEqual(page("/more"), { path: "/more", type: "more" });
  assert.deepEqual(page("/About"), { path: "/about", type: "about" }, "the router matches a fixed page in any case");
  assert.deepEqual(page("/daily/archive"), { path: "/daily/archive", type: "daily" });
  assert.deepEqual(page("/Weekly/2026-W50"), { path: "/weekly/2026-W50", type: "weekly" }, "a week's key keeps its capital W: the back office links to what it counted");
  assert.deepEqual(page("/daily/2026-12-10/"), { path: "/daily/2026-12-10", type: "daily" });
  assert.deepEqual(page("/monthly/2026-11"), { path: "/monthly/2026-11", type: "monthly" });
  assert.deepEqual(page("/topics/byd/page/2"), { path: "/topics/byd/page/2", type: "topic" });
  assert.deepEqual(page("/login"), { path: "/login", type: "account" });
  const item = "ava3fkvunfb8qso052mri4345";
  assert.deepEqual(page(`/items/${item}`), { path: `/items/${item}`, type: "item" });
  assert.deepEqual(page(`/items/${item}/original`), { path: `/items/${item}/original`, type: "item_original" });
  assert.deepEqual(page("/story/3f2a9c1e-8b7d-4e6f-9a0b-1c2d3e4f5a6b"), { path: "/story/3f2a9c1e-8b7d-4e6f-9a0b-1c2d3e4f5a6b", type: "story" });

  for (const notAPage of [
    "", "all", "/topics/\uD83D", "/\uD83D\uDE00/x", "/wp-admin/setup.php", "/items/not-an-id", "/items/" + "a".repeat(33), "/items/../etc", "//evil.example/all", "/items/a%2Fb",
    "/all?x=1", "/all#top", "/story/not-a-uuid", "/daily/archive/2026", "/daily/2026-13-40", "/weekly/2026-w50", "/weekly/2026-W1", "/topics/a/b", "/admin", "/admin/traffic", "/preview/labeling",
    "/items/" + "a".repeat(300), "/all\n", "/favicon.ico", "/api/v1/items", "/tools/123",
  ]) assert.equal(classifyPath(notAPage), null, notAPage);
  assert.deepEqual(classifyPath("/hot/"), { path: "/hot", type: "hot" }, "one trailing slash is the router's own address");
});

test("an api answer is counted by its exit with the address taken out; what the api does not own is nothing", () => {
  const api = (path: string) => classifyApi(path);
  assert.deepEqual(api("/api/v1/items"), { exit: "api", path: "/api/v1/items" });
  assert.deepEqual(api("/api/v1/dailies/2026-12-10"), { exit: "api", path: "/api/v1/dailies" });
  assert.deepEqual(api("/api/v1/stories/3f2a9c1e-8b7d-4e6f-9a0b-1c2d3e4f5a6b"), { exit: "api", path: "/api/v1/stories" });
  assert.deepEqual(api("/api/v1/agent/stories/3f2a9c1e-8b7d-4e6f-9a0b-1c2d3e4f5a6b"), { exit: "agent", path: "/api/v1/agent/stories" });
  assert.deepEqual(api("/api/v1/agent/latest"), { exit: "agent", path: "/api/v1/agent/latest" });
  assert.deepEqual(api("/api/v1/selected/changes"), { exit: "api", path: "/api/v1/selected" });
  assert.deepEqual(api("/openapi-v1.json"), { exit: "api", path: "/openapi-v1.json" });
  assert.deepEqual(api("/api/mcp"), { exit: "mcp", path: "/api/mcp" });
  assert.deepEqual(api("/items/ava3fkvunfb8qso052mri4345/markdown"), { exit: "markdown", path: "/items/*/markdown" });
  assert.deepEqual(api("/api/site/hot/markdown"), { exit: "markdown", path: "/api/site/hot/markdown" });
  assert.deepEqual(api("/api/site/stories/3f2a9c1e-8b7d-4e6f-9a0b-1c2d3e4f5a6b/markdown"), { exit: "markdown", path: "/api/site/stories/*/markdown" });
  assert.deepEqual(api("/api/site/reports/daily/2026-12-10/markdown"), { exit: "markdown", path: "/api/site/reports/daily/*/markdown" });
  assert.deepEqual(api("/md/hot"), { exit: "markdown", path: "/md/hot" });
  for (const kind of ["story", "items", "daily", "weekly", "monthly"])
    assert.deepEqual(api(`/md/${kind}/some-key`), { exit: "markdown", path: `/md/${kind}` });
  assert.deepEqual(api("/md/unknown/some-key"), { exit: "static", path: "/md" });
  assert.deepEqual(api("/feed.xml"), { exit: "rss", path: "/feed.xml" });
  assert.deepEqual(api("/feed/full.xml"), { exit: "rss", path: "/feed/full.xml" });
  assert.deepEqual(api("/feed/category/byd.xml"), { exit: "rss", path: "/feed/category/*" });
  assert.deepEqual(api("/feed/topic/byd.xml"), { exit: "rss", path: "/feed/topic/*" });
  assert.deepEqual(api("/rss"), { exit: "rss", path: "/feed.xml" });
  assert.deepEqual(api("/feed/daily.xml"), { exit: "rss", path: "/feed/daily.xml" });
  assert.deepEqual(api("/feed/full/category/byd.xml"), { exit: "rss", path: "/feed/category/*" });
  assert.deepEqual([api("/feed"), api("/feed/" + "x".repeat(90)), api("/feed/old-cars.xml")], [{ exit: "rss", path: "/feed/*" }, { exit: "rss", path: "/feed/*" }, { exit: "rss", path: "/feed/*" }], "an address that is not a feed the site serves is any other");
  assert.deepEqual(api("/llms.txt"), { exit: "llms", path: "/llms.txt" });
  assert.deepEqual(api("/llms-full.txt"), { exit: "llms", path: "/llms-full.txt" });
  assert.deepEqual(api("/sitemaps/topics-1.xml"), { exit: "sitemap", path: "/sitemap.xml" });
  assert.deepEqual(api("/api/img-proxy"), { exit: "media", path: "/api/img-proxy" });
  assert.deepEqual(api("/og/items/ava3fkvunfb8qso052mri4345.png"), { exit: "og", path: "/og/items" });
  assert.deepEqual(api("/contact/qr.png"), { exit: "og", path: "/contact" });
  assert.deepEqual(api("/api/site/csp-report"), { exit: "csp", path: "/api/site/csp-report" });
  assert.deepEqual(api("/api/site/reports/daily/latest-page"), { exit: "site", path: "/api/site/reports" });
  assert.deepEqual(api("/api/site/timeline"), { exit: "site", path: "/api/site/timeline" });
  assert.deepEqual(api("/api/admin/sources/abc123"), { exit: "admin", path: "/api/admin/sources" });
  assert.deepEqual(api("/api/auth/login"), { exit: "admin", path: "/api/auth/login" });
  assert.deepEqual(api("/api/reader/session"), { exit: "reader", path: "/api/reader/session" });
  assert.deepEqual(api("/api/ingest/items"), { exit: "ingest", path: "/api/ingest" });
  assert.deepEqual(api("/api/health"), { exit: "health", path: "/api/health" });
  assert.deepEqual(api("/api/nope"), { exit: "other", path: "/api/*" });
  assert.deepEqual(api("/robots.txt"), { exit: "robots", path: "/robots.txt" });
  assert.deepEqual(api("/manifest.webmanifest"), { exit: "static", path: "/manifest.webmanifest" });
  assert.deepEqual(api("/.well-known/security.txt"), { exit: "static", path: "/.well-known" });
  assert.deepEqual(api("/favicon.ico"), { exit: "static", path: "/favicon.ico" });
  assert.deepEqual(api("/0123456789abcdef0123456789abcdef.txt"), { exit: "static", path: "/<key>.txt" }, "a search engine's key is not written out");
  for (const notApi of ["/api/site/track", "/", "/all", "/items/ava3fkvunfb8qso052mri4345", "/assets/app-9f3a.js", "/admin", "", "/api/site/" + "a".repeat(300)])
    assert.equal(classifyApi(notApi), null, notApi);
  assert.deepEqual([statusClass(200), statusClass(204), statusClass(301), statusClass(304), statusClass(404), statusClass(429), statusClass(500), statusClass(599)], ["2xx", "2xx", "3xx", "3xx", "4xx", "429", "5xx", "5xx"]);
});

test("where a reader came from is read off the referrer's site: a search engine, a platform, an AI assistant, another site, the site itself", () => {
  const site = "www.autohot.tech";
  const from = (referrer?: string) => classifyReferrer(referrer, site);
  assert.deepEqual(from(undefined), { group: "direct", host: null });
  assert.deepEqual(from(""), { group: "direct", host: null });
  assert.deepEqual(from("android-app://com.google.android.gm"), { group: "direct", host: null });
  assert.deepEqual(from("not a url"), { group: "direct", host: null });
  assert.deepEqual(from("https://www.baidu.com/s?wd=autohot"), { group: "search", host: "baidu.com" });
  assert.deepEqual(from("https://m.baidu.com/from=0a/"), { group: "search", host: "baidu.com" }, "a site's mobile and desktop names are one");
  assert.deepEqual(from("https://baijiahao.baidu.com/s?id=1"), { group: "link", host: "baijiahao.baidu.com" }, "an article on a search engine's domain is a link from that page");
  assert.deepEqual(from("https://tieba.baidu.com/p/1"), { group: "social", host: "tieba.baidu.com" });
  assert.deepEqual(from("https://www.google.com/search?q=x"), { group: "search", host: "google.com" });
  assert.deepEqual(from("https://news.google.com/read/CBMiabc"), { group: "social", host: "news.google.com" }, "Google News is a platform, not a search");
  assert.deepEqual(from("https://gemini.google.com/app/abc"), { group: "ai", host: "gemini.google.com" }, "a search engine's own assistant is the assistant");
  assert.deepEqual(from("https://www.toutiao.com/article/1"), { group: "link", host: "toutiao.com" });
  assert.deepEqual(from("https://so.toutiao.com/search?keyword=x"), { group: "search", host: "so.toutiao.com" });
  assert.deepEqual(from("https://zhuanlan.zhihu.com/p/1"), { group: "social", host: "zhihu.com" });
  assert.deepEqual(from("https://kimi.moonshot.cn/chat/1"), { group: "ai", host: "kimi.com" });
  assert.deepEqual(from("https://yuanbao.tencent.com/chat/abc"), { group: "ai", host: "yuanbao.tencent.com" });
  assert.deepEqual(from("https://www.bing.com/search?q=x"), { group: "search", host: "bing.com" });
  assert.deepEqual(from("https://www.sogou.com/web?query=x"), { group: "search", host: "sogou.com" });
  assert.deepEqual(from("https://mp.weixin.qq.com/s/abc"), { group: "social", host: "mp.weixin.qq.com" });
  assert.deepEqual(from("https://weibo.com/u/123"), { group: "social", host: "weibo.com" });
  assert.deepEqual(from("https://x.com/user/status/1"), { group: "social", host: "x.com" });
  assert.deepEqual(from("https://chatgpt.com/c/abc"), { group: "ai", host: "chatgpt.com" });
  assert.deepEqual(from("https://yuanbao.tencent.com/chat/abc"), { group: "ai", host: "yuanbao.tencent.com" });
  assert.deepEqual(from("https://news.qq.com/rain/a/abc"), { group: "link", host: "news.qq.com" });
  assert.deepEqual(from("https://www.autohot.tech/all"), { group: "internal", host: null });
  assert.deepEqual(from("https://autohot.tech/"), { group: "internal", host: null }, "with or without its www, the site is the site");
  assert.deepEqual(classifyReferrer("https://www.autohot.tech/all", null), { group: "link", host: "autohot.tech" }, "a site whose own address is unknown cannot say what is its own");
  // A referrer's hostname has no port; the site asked on one is still the site.
  assert.deepEqual(classifyReferrer("http://127.0.0.1:3200/hot", "127.0.0.1:3200"), { group: "internal", host: null });
  assert.deepEqual(classifyReferrer("https://example.com/a", "example.com:8443"), { group: "internal", host: null });
  assert.deepEqual(classifyReferrer("https://other.example.com/a", "example.com:8443"), { group: "link", host: "other.example.com" });
  assert.deepEqual([refHostLabel("baidu.com"), refHostLabel("mp.weixin.qq.com"), refHostLabel("chatgpt.com"), refHostLabel("news.qq.com")], ["百度", "微信公众号", "ChatGPT", "news.qq.com"]);
  assert.equal(refHostLabel(classifyReferrer("https://www.sogou.com/web?query=x", site)!.host!), "搜狗");
});

test("an address is a visitor's or the site's own, a network is named by its carrier or cloud, and nothing else is kept of it", () => {
  for (const own of ["", "127.0.0.1", "::1", "0:0:0:0:0:0:0:1", "10.0.0.1", "172.16.0.1", "192.168.1.1", "100.64.0.1", "169.254.1.1", "0.0.0.0", "224.0.0.1", "fc00::1", "fe80::1", "fec0::1", "ff02::1",
    "::ffff:10.0.0.1", "::ffff:a00:1", "1.2.3", "1.2.3.999", "::", "999.1.1.1", "not an address"])
    assert.equal(isVisitor(own), false, own);
  for (const visitor of ["114.114.114.114", "::ffff:114.114.114.114", "::ffff:726:7272", "172.32.0.1", "100.63.0.1", "2400:3200::1", "2001:db8::1"]) assert.equal(isVisitor(visitor), true, visitor);
  assert.deepEqual(
    [networkAddress("114.114.114.114"), networkAddress("2409:8a00:1:2::1"), networkAddress("2409:8a00:0:0:1:2:3:4"), networkAddress("::ffff:1.2.3.4"), networkAddress("::ffff:102:304"), networkAddress("")],
    ["114.114.114.114", "2409:8a00:1:2", "2409:8a00:0:0", "1.2.3.4", "1.2.3.4", ""], "an IPv6 address counts by its first 64 bits, however it is written");
  assert.equal(publicIPv4("::ffff:8.8.8.8"), "8.8.8.8");
  assert.equal(publicIPv4("::ffff:127.0.0.1"), null);

  assert.deepEqual([networkOf("联通"), networkOf("China Telecom"), networkOf("移动"), networkOf("中国教育网"), networkOf("阿里"), networkOf("腾讯"), networkOf("Google LLC"), networkOf("Microsoft Corporation"),
    networkOf("Amazon"), networkOf("Tencent Building, Kejizhongyi Avenue"), networkOf("Fastly, Inc."), networkOf("SK Broadband Co Ltd"), networkOf("0"), networkOf(null), networkOf(undefined)],
  ["联通", "电信", "移动", "教育网", "阿里云", "腾讯云", "Google", "Microsoft", "AWS", "腾讯云", "CDN", "SK Broadband Co Ltd", null, null, null]);
});

test("a public IPv6 address is written in its shortest form", () => {
  assert.equal(publicIPv6("2400:3200::1"), "2400:3200::1");
  assert.equal(publicIPv6(" [2400:3200:0:0:0:0:0:AB] "), "2400:3200::ab");
  for (const ip of ["::", "::1", "fd00::1", "fe80::1", "fec0::1", "ff02::1", "::ffff:114.114.114.114", "::ffff:726:7272"])
    assert.equal(publicIPv6(ip), null, ip);
});

test("public IPv4 and IPv6 addresses have a place, and local addresses do not", async () => {
  await geoReady();
  const ipv4 = placeOf("114.114.114.114");
  assert.equal(ipv4.country, "CN");
  assert.equal(ipv4.region, "江苏省");
  assert.equal(placeOf("::ffff:114.114.114.114").country, "CN");
  assert.equal(placeOf("2400:3200::1").country, "CN");
  assert.equal(placeOf("2606:4700::1111").country, "US");
  for (const ip of ["::1", "fd00::1", "fec0::1"])
    assert.deepEqual(placeOf(ip), { country: null, region: null, city: null, isp: null }, ip);
});

test("what a report says is folded to what is counted", () => {
  assert.deepEqual([screenBucket(0), screenBucket(320), screenBucket(375), screenBucket(393), screenBucket(430), screenBucket(768), screenBucket(1440), screenBucket(1920), screenBucket(3000)],
    ["<360", "<360", "360–389", "390–429", "430–479", "768–1023", "1440–1919", "≥1920", "≥1920"]);
  assert.deepEqual([languageTag("zh-CN"), languageTag("zh-Hans-CN"), languageTag(" EN-us "), languageTag("en-US,en;q=0.9"), languageTag(""), languageTag(undefined), languageTag("中文")], ["zh-hans", null, "en-us", null, null, null, null]);
  assert.deepEqual([languageTag("zh-TW"), languageTag("zh-HK"), languageTag("zh-SG"), languageTag("zh"), languageTag("fr")], ["zh-hant", "zh-hant", "zh-hans", "zh-hans", "fr"], "Chinese is kept by the script it is read in");
  assert.deepEqual([languageLabel("zh-hans"), languageLabel("en-us"), languageLabel("pt"), languageLabel("xx-yy")], ["简体中文", "英语（US）", "葡萄牙语", "XX-YY"]);
  assert.deepEqual([outboundTarget("https://www.dongchedi.com/article/1?utm_source=x&spmid=1#a"), outboundTarget("http://Example.COM:80/a/b"), outboundTarget("https://x.cn/"), outboundTarget("https://x.cn/" + "p".repeat(300)),
    outboundTarget("mailto:a@b.cn"), outboundTarget("javascript:alert(1)"), outboundTarget("https://x.cn/a%20b")],
  ["https://www.dongchedi.com/article/1", "http://example.com/a/b", "https://x.cn", "https://x.cn/" + "p".repeat(199), null, null, "https://x.cn/a%20b"]);
  assert.equal(MAX_MS, 4 * 3600_000);
  assert.deepEqual([KIND, NAV_KIND], [{ pageview: 1, engage: 2, outbound: 3, search: 4, filteredLanding: 5 }, { load: 1, spa: 2, reload: 3 }]);
});

test("only a fixed distribution tag on an external document opening can belong to a page view", () => {
  for (const tag of ["glama", "github", "mcptry", "pages", "mcp", "mcp-glama", "mcp-mcptry", "mcp-github", "mcp-pages"]) {
    assert.equal(landingTag(NAV_KIND.load, "direct", tag), tag);
    assert.equal(landingTag(NAV_KIND.load, "link", tag), tag);
    assert.equal(landingTag(NAV_KIND.load, "internal", tag), null);
    assert.equal(landingTag(NAV_KIND.reload, "link", tag), null);
    assert.equal(landingTag(NAV_KIND.spa, "direct", tag), null);
  }
  for (const tag of [undefined, null, "", 1, ["github"], { via: "glama" }, "GITHUB", "glama\n", "mcp-mcp", "mcp-unknown", "github?user=1", "#via=mcp"]) {
    assert.equal(landingTag(NAV_KIND.load, "direct", tag), null);
  }
});

test("each migration is one statement a live site may run, and the raw reports are never backed up", async () => {
  const dir = new URL("../migrations/", import.meta.url);
  const files = readdirSync(dir).sort();
  assert.deepEqual(files, [
    "0213_analytics_events.sql", "0214_analytics_events_day_kind_idx.sql", "0215_analytics_events_at_idx.sql", "0216_analytics_events_pageview_nav_idx.sql",
    "0217_analytics_daily.sql", "0218_analytics_api_hourly.sql", "0219_analytics_events_vacuum.sql",
    "0224_analytics_daily_search_expiry_idx.sql", "0236_analytics_api_mcp_counts.sql",
  ]);
  for (const file of files) {
    const plan = migrationPlan(readFileSync(new URL(file, dir), "utf8"));
    assert.ok(plan.kind === "index" || plan.kind === "transaction", file);
  }
  const backup = readFileSync(new URL("../../../packages/backend/src/operations/backup.ts", import.meta.url), "utf8");
  assert.match(backup, /exclude-table-data=analytics_events/);
});
