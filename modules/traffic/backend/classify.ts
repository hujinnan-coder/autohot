// What a visitor and a request are, read off what every browser sends. Coarse on purpose: a count says
// what kind of visitor came, never who. The reader's beacon (collect.ts) and the api's own counts read
// these same functions, so the two never disagree about a browser or a crawler.
import { createHash } from "node:crypto";
import { isbot } from "isbot";
import { isApiOwned } from "@aihot/contracts/http-policy";
import { isValidDate } from "@aihot/contracts/time";

export type Device = "mobile" | "tablet" | "desktop";

/** A browser as its user agent names it: the engine, its major version, the system, the kind of device and, for an
 *  app's built-in browser (微信、微博、钉钉…), the app. `bot` is isbot's judgement plus the automation its name betrays. */
export interface Agent {
  browser: string;
  version: string | null;
  os: string;
  device: Device;
  app: string | null;
  bot: boolean;
}

/** Who is behind an api request: a person's browser, a feed reader, a search engine's crawler, an AI product fetching
 *  for a model or an answer, or some other program (a script, the site's own checks). */
export type ClientClass = "browser" | "feed" | "crawler" | "ai" | "program";

// An app's built-in browser, before the engine it shares with desktop browsers.
const APPS: ReadonlyArray<readonly [RegExp, string]> = [
  [/wxwork/i, "wecom"], [/MicroMessenger/i, "wechat"], [/DingTalk/i, "dingtalk"], [/Lark|Feishu/i, "feishu"],
  [/Weibo/i, "weibo"], [/XiaoHongShu|RedNote|\bdiscover\/|\bxhs\//i, "xiaohongshu"], [/aweme|BytedanceWebview|douyin/i, "douyin"],
  [/NewsArticle|Toutiao/i, "toutiao"], [/AlipayClient|AliApp/i, "alipay"], [/baiduboxapp|BaiduApp/i, "baidu-app"],
  [/Zhihu/i, "zhihu"], [/bilibili|BiliApp/i, "bilibili"], [/Kuaishou/i, "kuaishou"], [/\bQQ\/[\d.]+/i, "qq"],
  [/FBAN|FBAV|Instagram|Facebook/i, "meta"], [/Line\//i, "line"], [/Slack/i, "slack"], [/Telegram/i, "telegram"],
];
export const APP_LABELS: Readonly<Record<string, string>> = {
  wecom: "企业微信", wechat: "微信", dingtalk: "钉钉", feishu: "飞书", weibo: "微博", xiaohongshu: "小红书", douyin: "抖音", toutiao: "今日头条",
  alipay: "支付宝", "baidu-app": "百度 App", zhihu: "知乎", bilibili: "哔哩哔哩", kuaishou: "快手", qq: "QQ", meta: "Facebook / Instagram",
  line: "LINE", slack: "Slack", telegram: "Telegram",
};

// The engine, by the token only it has. Chrome and Safari also write "Safari/", so they come last.
const ENGINES: ReadonlyArray<readonly [RegExp, string]> = [
  [/Edg(?:e|A|iOS)?\/(\d+)/, "edge"], [/OPR\/(\d+)/, "opera"], [/SamsungBrowser\/(\d+)/, "samsung"],
  [/MiuiBrowser\/(\d+)/, "xiaomi"], [/HuaweiBrowser\/(\d+)/, "huawei"], [/HeyTapBrowser\/(\d+)/, "oppo"],
  [/VivoBrowser\/(\d+)/, "vivo"], [/Quark\/(\d+)/, "quark"], [/UCBrowser\/(\d+)/, "uc"], [/(?:MQQBrowser|QQBrowser)\/(\d+)/, "qq-browser"],
  [/BIDUBrowser\/(\d+)/, "baidu"], [/SogouMobileBrowser\/(\d+)/, "sogou"], [/QihooBrowser\/(\d+)/, "360"], [/Vivaldi\/(\d+)/, "vivaldi"],
  [/DuckDuckGo\/(\d+)/, "duckduckgo"], [/(?:Firefox|FxiOS)\/(\d+)/, "firefox"], [/(?:Chrome|CriOS)\/(\d+)/, "chrome"],
  [/Version\/(\d+)\.[\d.]*.*Safari\//, "safari"], [/MSIE (\d+)/, "ie"],
];
export const BROWSER_LABELS: Readonly<Record<string, string>> = {
  safari: "Safari", chrome: "Chrome", edge: "Edge", firefox: "Firefox", opera: "Opera", samsung: "三星浏览器", xiaomi: "小米浏览器",
  huawei: "华为浏览器", oppo: "OPPO 浏览器", vivo: "vivo 浏览器", quark: "夸克", uc: "UC 浏览器", "qq-browser": "QQ 浏览器", baidu: "百度浏览器",
  sogou: "搜狗浏览器", "360": "360 浏览器", vivaldi: "Vivaldi", duckduckgo: "DuckDuckGo", ie: "IE", webview: "内置浏览器", other: "其他",
};
export const OS_LABELS: Readonly<Record<string, string>> = {
  ios: "iOS", ipados: "iPadOS", android: "Android", harmony: "鸿蒙", windows: "Windows", macos: "macOS", linux: "Linux", chromeos: "Chrome OS",
  other: "其他",
};
export const DEVICE_LABELS: Readonly<Record<Device, string>> = { mobile: "手机", tablet: "平板", desktop: "电脑" };

// AI products fetching a page to answer a question or to train, named apart from search engines' crawlers.
const AI_AGENTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/OAI-SearchBot/i, "chatgpt-search"], [/ChatGPT-User/i, "chatgpt"], [/GPTBot/i, "openai"],
  [/Claude-SearchBot/i, "claude-search"], [/Claude-User/i, "claude"], [/ClaudeBot|Claude-Web|anthropic/i, "anthropic"],
  [/Perplexity/i, "perplexity"], [/Bytespider/i, "doubao"], [/Google-Extended|Google-CloudVertexBot/i, "google-ai"],
  [/Applebot-Extended/i, "apple-ai"], [/CCBot/i, "common-crawl"], [/Amazonbot/i, "amazon"], [/meta-externalagent|meta-ai|FacebookBot/i, "meta-ai"],
  [/DuckAssistBot/i, "duckduckgo-ai"], [/YouBot/i, "you"], [/cohere/i, "cohere"], [/MistralAI-User|MistralBot/i, "mistral"],
  [/CopilotBot|Copilot/i, "copilot"], [/Kimi|Moonshot/i, "kimi"],
];
export const AI_LABELS: Readonly<Record<string, string>> = {
  "chatgpt-search": "ChatGPT 搜索", chatgpt: "ChatGPT", openai: "OpenAI 爬虫", "claude-search": "Claude 搜索", claude: "Claude", anthropic: "Anthropic 爬虫",
  perplexity: "Perplexity", doubao: "豆包（字节）", "google-ai": "Google AI", "apple-ai": "Apple Intelligence", "common-crawl": "Common Crawl",
  amazon: "Amazon", "meta-ai": "Meta AI", "duckduckgo-ai": "DuckDuckGo AI", you: "You.com", cohere: "Cohere", mistral: "Mistral", copilot: "Copilot", kimi: "Kimi",
};

// Feed readers name themselves when they ask for a feed; a browser opening one does not.
const FEED_READERS = /Feedly|Inoreader|NewsBlur|Feedbin|FreshRSS|Miniflux|tt-rss|Tiny Tiny RSS|Pocket Casts|Overcast|NetNewsWire|Reeder|Feedrocket|Fever|Omnivore|Readwise|rss-bridge|Feedspot|RSSOwl|Liferea|Akregator|newsboat|CommaFeed|Feedwright|Feedbin|BashPodder|Podcast Republic|Unread\/|wp-feed-post/i;
// The site's own checks and other scripts: not a crawler and not a person.
const PROGRAMS = /curl|wget|python|go-http|okhttp|libwww|httpclient|postman|node|undici|axios|ruby|php-Requests|dotnet|RestSharp|httpx|scrapy|java|Apache-HttpClient|uptimerobot|pingdom|site24x7|statuscake|better uptime|siteuptime|monitor/i;

export function classifyAgent(userAgent: string): Agent {
  const ua = userAgent ?? "";
  const app = APPS.find(([pattern]) => pattern.test(ua))?.[1] ?? null;
  const bot = isbot(ua) || /headless|phantom|puppeteer|playwright|selenium|webdriver|electron|lighthouse|gtmetrix/i.test(ua);
  const os = /iPhone|iPod/.test(ua) ? "ios"
    : /iPad/.test(ua) ? "ipados"
    : /HarmonyOS|OpenHarmony|ArkWeb/i.test(ua) ? "harmony"
    : /Android|\bAdr[; )]/.test(ua) ? "android"
    : /Windows/.test(ua) ? "windows"
    : /Mac OS X|Macintosh/.test(ua) ? "macos"
    : /CrOS/.test(ua) ? "chromeos"
    : /Linux|X11/.test(ua) ? "linux"
    : "other";
  let browser = "other";
  let version: string | null = null;
  for (const [pattern, name] of ENGINES) {
    const match = pattern.exec(ua);
    if (!match) continue;
    browser = name;
    version = match[1] ? match[1].split(".")[0]! : null;
    break;
  }
  if (browser === "other" && /\bSafari\//.test(ua)) browser = "safari";
  // An app's own browser on a phone names neither an engine nor Safari (WeChat and DingTalk on an iPhone do not):
  // it is still somebody reading. Only a phone's system is taken: on a desktop, that shape of a name is more
  // often a tool. A library's name in the rest of it says it is a script wearing the same.
  if (browser === "other" && (os === "ios" || os === "ipados" || os === "android" || os === "harmony")
    && /AppleWebKit/i.test(ua) && !bot && !PROGRAMS.test(ua)) browser = "webview";
  const device: Device = /iPad|Tablet|SM-T|Silk|Kindle/i.test(ua) || (/Android/.test(ua) && !/Mobile/.test(ua)) ? "tablet"
    : /iPhone|iPod|Mobile/.test(ua) || /harmony|android/.test(os) ? "mobile"
    : "desktop";
  return { browser, version, os, device, app, bot };
}

const agentCache = new Map<string, Agent>();
/** classifyAgent, kept per user agent: one answer for the many requests that share a browser. The cache is keyed
 *  by a digest, so no browser's whole name stays behind after its request. */
export function agentOf(userAgent: string): Agent {
  const key = createHash("sha1").update(userAgent).digest("base64");
  const cached = agentCache.get(key);
  if (cached) return cached;
  const agent = classifyAgent(userAgent);
  if (agentCache.size > 2000) agentCache.clear();
  agentCache.set(key, agent);
  return agent;
}

export function aiProduct(userAgent: string): string | null {
  return AI_AGENTS.find(([pattern]) => pattern.test(userAgent ?? ""))?.[1] ?? null;
}

/** Who is behind a request, by its user agent alone. */
export function clientClass(agent: Agent, userAgent: string): ClientClass {
  // A feed reader names itself so; a crawler names itself one, an AI product is named apart, and the rest of what
  // isbot knows is made of scripts and monitors.
  if (FEED_READERS.test(userAgent ?? "")) return "feed";
  if (!agent.bot) return agent.browser === "other" ? "program" : "browser";
  if (aiProduct(userAgent ?? "")) return "ai";
  return /bot|spider|crawl|slurp|scan|archiv|index|fetch|reader|preview/i.test(userAgent ?? "") && !PROGRAMS.test(userAgent ?? "") ? "crawler" : "program";
}

/** A page view by the distributed fetcher that made up most of what December 2026 counted as readers (站长
 *  2026-12-26: 这不是读者): desktop Chrome on Linux in US English, opened with no referrer, one page from each
 *  of thousands of addresses around the world, day and night, and time on a page in four of a hundred. A reader
 *  who arrives from a link or moves on inside the site is counted as before: only such a browser's first, direct
 *  page is turned away, and a reader that rare costs less than the fetcher. */
export function fetcherPage(agent: Agent, page: { lang: string | null; refGroup: string | null }): boolean {
  return agent.os === "linux" && agent.browser === "chrome" && agent.device === "desktop" && page.lang === "en-us" && page.refGroup === "direct";
}

export const CLIENT_LABELS: Readonly<Record<string, string>> = {
  browser: "浏览器", feed: "订阅阅读器", crawler: "搜索引擎爬虫", ai: "AI 产品", program: "脚本与监控",
};

/** Where a reader came from. The site answers cross-origin referrers with their origin only (its Referrer-Policy), so a
 *  search engine's address is known and its query is not. */
export type RefGroup = "direct" | "search" | "social" | "ai" | "link" | "internal";
export const REF_LABELS: Readonly<Record<RefGroup, string>> = { direct: "直接访问", search: "搜索引擎", social: "社交与内容平台", ai: "AI 助手", link: "外部链接", internal: "站内跳转" };

const LANGUAGE_LABELS: Readonly<Record<string, string>> = {
  "zh-hans": "简体中文", "zh-hant": "繁体中文", en: "英语", ja: "日语", ko: "韩语", de: "德语", fr: "法语", es: "西班牙语", pt: "葡萄牙语", ru: "俄语",
  it: "意大利语", ar: "阿拉伯语", hi: "印地语", bn: "孟加拉语", ur: "乌尔都语", fa: "波斯语", tr: "土耳其语", vi: "越南语", th: "泰语", id: "印尼语",
  ms: "马来语", nl: "荷兰语", pl: "波兰语", sv: "瑞典语", uk: "乌克兰语", el: "希腊语", he: "希伯来语", cs: "捷克语", da: "丹麦语", fi: "芬兰语",
  no: "挪威语", hu: "匈牙利语", ro: "罗马尼亚语",
};

/** A language tag as read: the language in Chinese, its region when the tag has one; one not in the table as it came. */
export function languageLabel(tag: string): string {
  const whole = LANGUAGE_LABELS[tag];
  if (whole) return whole;
  const [base, region] = tag.split("-");
  const name = LANGUAGE_LABELS[base ?? ""];
  return name ? (region ? `${name}（${region.toUpperCase()}）` : name) : tag.toUpperCase();
}

// Sites a reader is named by: the host as matched, what it is called, and the one host it is counted as (a site's
// mobile and desktop names are one). Only what a search or a platform's own pages are on: an article hosted on a
// search engine's domain is a link from that page, not a search.
const AI_SITES: ReadonlyArray<readonly [RegExp, string, string]> = [
  [/^([a-z0-9-]+\.)*(chatgpt\.com|openai\.com)$/, "ChatGPT", "chatgpt.com"], [/^([a-z0-9-]+\.)*(claude\.ai|anthropic\.com)$/, "Claude", "claude.ai"],
  [/^([a-z0-9-]+\.)*perplexity\.ai$/, "Perplexity", "perplexity.ai"], [/^([a-z0-9-]+\.)*doubao\.com$/, "豆包", "doubao.com"],
  [/^([a-z0-9-]+\.)*(kimi\.[a-z.]+|moonshot\.[a-z.]+)$/, "Kimi", "kimi.com"], [/^([a-z0-9-]+\.)*yuanbao\.tencent\.com$/, "腾讯元宝", "yuanbao.tencent.com"],
  [/^([a-z0-9-]+\.)*deepseek\.com$/, "DeepSeek", "deepseek.com"], [/^([a-z0-9-]+\.)*(gemini\.google\.com|bard\.google\.com)$/, "Gemini", "gemini.google.com"],
  [/^([a-z0-9-]+\.)*metaso\.cn$/, "秘塔 AI 搜索", "metaso.cn"], [/^([a-z0-9-]+\.)*(tongyi\.aliyun\.com|qianwen\.com|tongyi\.com)$/, "通义", "tongyi.aliyun.com"],
  [/^([a-z0-9-]+\.)*yiyan\.baidu\.com$/, "文心一言", "yiyan.baidu.com"], [/^([a-z0-9-]+\.)*hunyuan\.tencent\.com$/, "混元", "hunyuan.tencent.com"],
];
const SEARCH_SITES: ReadonlyArray<readonly [RegExp, string, string]> = [
  [/^(?:[mw]\.)?baidu\.com$/, "百度", "baidu.com"], [/^([a-z0-9-]+\.)*bing\.com$/, "必应", "bing.com"], [/^(?!news\.)((?:[a-z0-9-]+\.)*google\.[a-z.]+)$/, "谷歌", "google.com"],
  [/^([a-z0-9-]+\.)*sogou\.com$/, "搜狗", "sogou.com"], [/^([a-z0-9-]+\.)*(so\.com|so\.cn|360\.cn)$/, "360 搜索", "so.com"], [/^([a-z0-9-]+\.)*sm\.cn$/, "神马搜索", "sm.cn"],
  [/^so\.toutiao\.com$/, "头条搜索", "so.toutiao.com"], [/^([a-z0-9-]+\.)*chinaso\.(com|cn)$/, "中国搜索", "chinaso.com"],
  [/^([a-z0-9-]+\.)*yandex\.[a-z.]+$/, "Yandex", "yandex.com"], [/^([a-z0-9-]+\.)*duckduckgo\.com$/, "DuckDuckGo", "duckduckgo.com"],
];
const SOCIAL_SITES: ReadonlyArray<readonly [RegExp, string, string]> = [
  [/^news\.google\.[a-z.]+$/, "谷歌新闻", "news.google.com"],
  [/^([a-z0-9-]+\.)*(weibo\.(cn|com)|t\.cn)$/, "微博", "weibo.com"], [/^(mp\.weixin\.qq\.com|weixin\.qq\.com)$/, "微信公众号", "mp.weixin.qq.com"],
  [/^([a-z0-9-]+\.)*(zhihu\.com|zhihu\.cn)$/, "知乎", "zhihu.com"], [/^([a-z0-9-]+\.)*(xiaohongshu\.com|xhslink\.com)$/, "小红书", "xiaohongshu.com"],
  [/^([a-z0-9-]+\.)*(bilibili\.com|b23\.tv)$/, "哔哩哔哩", "bilibili.com"], [/^([a-z0-9-]+\.)*(douyin\.com|iesdouyin\.com)$/, "抖音", "douyin.com"],
  [/^([a-z0-9-]+\.)*(x\.com|twitter\.com|t\.co)$/, "X", "x.com"], [/^([a-z0-9-]+\.)*(kuaishou\.com|kwai\.[a-z.]+)$/, "快手", "kuaishou.com"],
  [/^tieba\.baidu\.com$/, "百度贴吧", "tieba.baidu.com"], [/^([a-z0-9-]+\.)*(youtube\.com|youtu\.be)$/, "YouTube", "youtube.com"],
  [/^([a-z0-9-]+\.)*linkedin\.com$/, "LinkedIn", "linkedin.com"], [/^([a-z0-9-]+\.)*(facebook\.com|fb\.com)$/, "Facebook", "facebook.com"],
  [/^([a-z0-9-]+\.)*reddit\.com$/, "Reddit", "reddit.com"],
];
type Site = readonly [pattern: RegExp, name: string, host: string];
const knownIn = (table: ReadonlyArray<Site>, host: string): Site | null => table.find(([pattern]) => pattern.test(host)) ?? null;

/** The host as compared and counted: a site is one name with or without its www. */
const bare = (host: string) => host.trim().toLowerCase().replace(/^www\./, "");

/** The name a site is addressed by, as a request's Host header gives it: without its port, which a referrer's
 *  hostname never carries. A null for what is not an address. */
export function siteHostname(host: string | null | undefined): string | null {
  if (!host?.trim()) return null;
  try {
    return bare(new URL(`http://${host.trim()}`).hostname);
  } catch {
    return null;
  }
}

export function classifyReferrer(referrer: string | null | undefined, siteHost: string | null | undefined): { group: RefGroup; host: string | null } {
  if (!referrer || referrer.length > 500) return { group: "direct", host: null };
  let host: string;
  try {
    const url = new URL(referrer);
    if (url.protocol !== "http:" && url.protocol !== "https:") return { group: "direct", host: null };
    host = bare(url.hostname);
  } catch {
    return { group: "direct", host: null };
  }
  // A referrer's hostname carries no port: the site's own is read without the port it was asked on.
  if (host === siteHostname(siteHost)) return { group: "internal", host: null };
  // An AI assistant is looked for first: a search engine's own assistant lives under the engine's domain.
  const group: RefGroup = knownIn(AI_SITES, host) ? "ai" : knownIn(SEARCH_SITES, host) ? "search" : knownIn(SOCIAL_SITES, host) ? "social" : "link";
  const site = knownIn(AI_SITES, host) ?? knownIn(SEARCH_SITES, host) ?? knownIn(SOCIAL_SITES, host);
  return site ? { group, host: site[2] } : { group, host };
}

/** What a referrer host is called, when it is one of the sites named above. */
export function refHostLabel(host: string): string {
  return (knownIn(AI_SITES, host) ?? knownIn(SEARCH_SITES, host) ?? knownIn(SOCIAL_SITES, host))?.[1] ?? host;
}

export const PAGE_TYPES: Readonly<Record<string, string>> = {
  home: "首页", pool: "全部动态", hot: "热点", item: "条目", item_original: "原文页", story: "事件", daily: "日报", weekly: "周报", monthly: "月报",
  topics: "主题", topic: "主题页", search: "站内搜索", about: "关于", terms: "条款", privacy: "隐私说明", changelog: "更新日志", feedback: "意见反馈",
  more: "我的", tools: "更多", starred: "收藏", agent: "Agent", following: "关注", account: "读者账号",
};

const ITEM_ID = /^[0-9a-z]{20,32}$/;
/** What names one issue of a report: the shape its page's own loader accepts (apps/web routes/report-detail.tsx),
 *  and for a day or a month one that is a date. */
function reportKey(kind: string, key: string): boolean {
  if (kind === "weekly") return /^\d{4}-W\d{2}$/.test(key);
  return /^\d{4}-\d{2}(-\d{2})?$/.test(key) && isValidDate(kind === "monthly" ? `${key}-01` : key);
}
const STORY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// The site's own fixed pages, matched as its router matches them (without regard to case) and counted in lower case.
const FIXED_PAGES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^\/$/, "home"], [/^\/all$/, "pool"], [/^\/hot$/, "hot"], [/^\/daily(\/archive)?$/, "daily"], [/^\/weekly$/, "weekly"], [/^\/monthly$/, "monthly"],
  [/^\/topics$/, "topics"], [/^\/about$/, "about"], [/^\/terms$/, "terms"], [/^\/privacy$/, "privacy"], [/^\/changelog$/, "changelog"],
  [/^\/feedback$/, "feedback"], [/^\/more$/, "more"], [/^\/tools$/, "tools"], [/^\/starred$/, "starred"], [/^\/agent$/, "agent"], [/^\/following$/, "following"],
  [/^\/(join|apply|register|login|account)(\/pending)?$/, "account"],
];

/** A page of one report, report, topic or event, each by its own address: null when the address is not well formed,
 *  for then the site serves nothing there. */
function contentPage(path: string, asAsked: string): { path: string; type: string } | null {
  // Spelled as the site spells its keys: a week's key has a capital W, and the back office links to what it counted.
  const report = /^\/(daily|weekly|monthly)\/([^/]+)$/i.exec(asAsked);
  if (report) {
    const kind = report[1]!.toLowerCase();
    return reportKey(kind, report[2]!) ? { path: `/${kind}/${report[2]}`, type: kind } : null;
  }
  if (/^\/topics\/[^/]+(\/page\/\d+)?$/.test(path)) return { path, type: "topic" };
  const original = /^\/items\/([^/]+)\/original$/.exec(path);
  const item = /^\/items\/([^/]+)$/.exec(path);
  if (original || item) return ITEM_ID.test((original ?? item)![1]!) ? { path, type: original ? "item_original" : "item" } : null;
  const story = /^\/story\/([^/]+)$/.exec(path);
  return story && STORY_ID.test(story[1]!) ? { path, type: "story" } : null;
}

/** The page a path names: its address as counted and its type. Only what the site serves is a page; a made-up or
 *  unknown address is null, so a scanner's addresses and a page not yet listed here are never counted. The back
 *  office and gray pages are not pages to readers and are never counted. */
export function classifyPath(pathname: string): { path: string; type: string } | null {
  // Half a character (a surrogate on its own) would make the database refuse the whole batch it travels in.
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(pathname)) return null;
  if (!pathname.startsWith("/") || pathname.length > 200 || /[\\\u0000-\u001f\u007f%?#]|\/\/|\.\./.test(pathname)) return null;
  const bare = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  const path = bare.toLowerCase();
  if (/^\/(admin|preview)(\/|$)/.test(path)) return null;
  const fixed = FIXED_PAGES.find(([pattern]) => pattern.test(path));
  return fixed ? { path, type: fixed[1] } : contentPage(path, bare);
}

/** A path with all but its first `keep` segments taken out: the keys an address names after them are not one row each. */
function leading(pathname: string, keep: number): string {
  return "/" + pathname.split("/").filter(Boolean).slice(0, keep).join("/");
}

// The api's own exits, by path: what they are for, the address as counted ("" is taken from the request's own)
// and, when it is, how many of its leading segments are kept.
const API_EXITS: ReadonlyArray<readonly [RegExp, string, string, number]> = [
  [/^\/api\/mcp$/, "mcp", "/api/mcp", 0], [/^\/api\/v1\/agent(?:\/|$)/, "agent", "", 4], [/^\/api\/v1\//, "api", "", 3],
  [/^\/openapi-v1\.json$/, "api", "/openapi-v1.json", 0], [/^\/items\/[^/]+\/markdown$/, "markdown", "/items/*/markdown", 0],
  [/^\/api\/site\/hot\/markdown$/, "markdown", "/api/site/hot/markdown", 0],
  [/^\/api\/site\/stories\/[^/]+\/markdown$/, "markdown", "/api/site/stories/*/markdown", 0],
  [/^\/api\/site\/reports\/daily\/[^/]+\/markdown$/, "markdown", "/api/site/reports/daily/*/markdown", 0],
  [/^\/md\/hot$/, "markdown", "/md/hot", 0], [/^\/md\/(?:story|items|daily|weekly|monthly)\/[^/]+$/, "markdown", "", 2],
  [/^\/feed\/(?:full\/)?category\//, "rss", "/feed/category/*", 0], [/^\/feed\/topic\/[^/]+\.xml$/, "rss", "/feed/topic/*", 0],
  [/^\/feed(?:\.xml|\/|$)/, "rss", "", 0], [/^\/(?:rss|rss\.xml|atom\.xml)$/, "rss", "/feed.xml", 0],
  [/^\/llms(?:-full)?\.txt$/, "llms", "", 1], [/^\/sitemap\.xml$|^\/sitemaps\//, "sitemap", "/sitemap.xml", 0], [/^\/robots\.txt$/, "robots", "/robots.txt", 0],
  [/^\/api\/img-proxy/, "media", "/api/img-proxy", 0], [/^\/og\//, "og", "", 2], [/^\/contact\//, "og", "/contact", 0], [/^\/api\/site\/csp-report$/, "csp", "/api/site/csp-report", 0],
  [/^\/api\/site\//, "site", "", 3], [/^\/api\/health/, "health", "/api/health", 0], [/^\/api\/(?:admin|auth)\//, "admin", "", 3],
  [/^\/api\/ingest/, "ingest", "/api/ingest", 0], [/^\/api\/reader\//, "reader", "", 3],
];

/** An api answer as counted: its exit and the path with an address taken out. Null for what is not one of the api's
 *  own addresses (a page's document, a built asset: http-policy.ts decides) and for the beacon itself. */
export function classifyApi(pathname: string): { exit: string; path: string } | null {
  if (pathname === "/api/site/track" || pathname.length > 200 || !isApiOwned(pathname)) return null;
  const found = API_EXITS.find(([pattern]) => pattern.test(pathname));
  if (found) {
    const [, exit, counted, depth] = found;
    // A feed is counted by its own address — one of those the site serves; anything else under /feed (a
    // scanner's guess) is counted with the rest of them.
    return { exit, path: counted || (exit === "rss" ? (/^\/feed(?:\.xml|\/full\.xml|\/all\.xml|\/daily\.xml|\/weekly\.xml|\/monthly\.xml)$/.test(pathname) ? pathname : "/feed/*") : leading(pathname, depth)) };
  }
  if (pathname.startsWith("/api/")) return { exit: "other", path: "/api/*" };
  // The site's own files (the manifest, icons, .well-known, a search engine's key): one row per kind of file.
  return { exit: "static", path: /^\/[0-9a-f]{32}\.txt$/.test(pathname) ? "/<key>.txt" : leading(pathname, 1) };
}

export const EXIT_LABELS: Readonly<Record<string, string>> = {
  api: "公开 API", agent: "Agent 接口", mcp: "MCP", markdown: "Markdown 导出", rss: "RSS 订阅", llms: "llms.txt", sitemap: "站点地图", robots: "robots.txt",
  media: "图片代理", og: "分享图", csp: "CSP 报告", site: "页面数据", health: "健康检查", admin: "后台", ingest: "推送入口", reader: "读者账号",
  static: "站点文件", other: "其他接口",
};

/** 429 apart, the class of a status as shown (2xx, 3xx, 4xx, 5xx). */
export function statusClass(status: number): string {
  return status === 429 ? "429" : `${Math.min(Math.floor(status / 100), 5)}xx`;
}
