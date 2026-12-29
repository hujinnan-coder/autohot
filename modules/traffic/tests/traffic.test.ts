// The site's traffic from a report to the back office, on a real database: what is kept of a reader, how a day is
// counted, what the api's own answers add, and what the back office reads. Times are fixed Beijing ones.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, test } from "node:test";
import type { FastifyReply, FastifyRequest, InjectOptions } from "fastify";
import { z } from "zod";
import { MCP_TOOL_NAMES, mcpToolName } from "@aihot/contracts/mcp";
import { config } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";
import { sha256 } from "@aihot/backend/lib/ids";
import { installModules } from "@aihot/backend/modules";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { publishArticle } from "@aihot/backend/publication/publish";
import { tag } from "../../../tests/setup.ts";
import { addDays, beijingDate, beijingMidnight } from "@aihot/contracts/time";
import { buildApp } from "../../../apps/api/src/app.ts";
import traffic from "../server.ts";
import { activeReaders, flushTraffic, noteApiAnswer, pendingDays, recentMinutes, rollupDay, takeBeacon, trafficHealth, trafficRetention } from "../backend/collect.ts";
import { navId, visitorId } from "../backend/visitor.ts";
import { agentOf } from "../backend/classify.ts";
import { geoReady } from "../backend/geo.ts";
import { trafficAlerts, trafficFollowUps, todayAgainstLastWeek } from "../backend/alerts.ts";
import { apiUsage, audience, browsers, overview, pages, sources, status } from "../backend/read.ts";

const T = tag();
const DAY = "2024-01-09";
/** 10:30 in Beijing on DAY. */
const NOW = new Date("2024-01-09T02:30:00Z");
const at = (clock: string) => new Date(`2024-01-09T${clock}Z`);
const A_IP = "114.114.114.114", B_IP = "8.8.8.8", MOBILE_IP = "117.136.0.1";
const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const FIREFOX = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:121.0) Gecko/20100101 Firefox/121.0";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const WECHAT = "Mozilla/5.0 (Linux; Android 14; PJD110 Build/UKQ1.230917.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/122.0.6261.119 Mobile Safari/537.36 MicroMessenger/8.0.49.2600(0x2800313A) WeChat/arm64 Weixin NetType/5G Language/zh_CN ABI/arm64";
const VISIT_A = "a".repeat(32), VISIT_B = "b".repeat(32), VISIT_E = "e".repeat(32);
/** A browser too little known to be told from a program. */
const ODD = "Opera/9.80 (J2ME/MIDP; Opera Mini/9/28) Presto/2.0.14";
/** A page view's own id, distinct for each number. */
const uuid = (n: number) => {
  const hex = `00000000${n.toString(16)}`.slice(-8);
  return `${hex}-0000-4000-8000-${hex}${hex.slice(0, 4)}`;
};
/** That page view as it is stored: hashed for the day, so the time on it cannot be followed into another. */
const navOf = (n: number) => navId(uuid(n), DAY);

await geoReady();
const SOURCE = `traffic-${T}`;
await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, site_fulltext, syndicate_fulltext, next_fetch_at)
          VALUES (${SOURCE}, '汽车媒体', 'rss', 'T1', 'editorial', true, true, '2100-01-01')`;
installModules([traffic]);
const app = await buildApp();
after(async () => { await app.close(); await closeDb(); });

const SITE = "www.autohot.test";
const say = (ip: string, userAgent: string, events: unknown[], visit?: string, when = NOW) =>
  takeBeacon({ ip, userAgent, host: SITE, body: { v: 1, ...(visit ? { s: visit } : {}), e: events }, now: when });
const pv = (id: string, p: string, n: 1 | 2 | 3, more: Record<string, unknown> = {}) => ({ k: "pv", p, id, n, ...more });
/** A raw report as stored (what the assertions read; the rest is not typed). */
interface RawRow {
  kind: number; visitor: Buffer; session: Buffer | null; nav: string; path: string; ms: number | null; target: string | null; day_text: string;
  [column: string]: unknown;
}

async function published(title: string): Promise<string> {
  const found = new Date("2026-11-10T01:00:00Z");
  const { articleId } = await upsertMaterial({ sourceId: SOURCE, url: `https://example.com/${tag()}`, title, bodyText: `${title}的正文。`.repeat(20), bodyHtml: "<p>正文</p>", bodyStatus: "ok", via: "fetch", publishedAt: found, discoveredAt: found });
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, reason_zh, score, selected)
            VALUES (${articleId}, 1, 'rule', 'pass', 'new-car', ${title}, ${`${title}的摘要`}, '理由', 90, true)`;
  await sql`UPDATE articles SET grouping_status = 'complete' WHERE id = ${articleId}`;
  assert.ok(await publishArticle(articleId, { releasedAt: found }), "the item is published, so the back office can name it");
  return articleId;
}
const ITEM = await published("特斯拉 FSD 监督版国内分批推送");
const LINK = "https://www.dongchedi.com/article/1?spm=1";

test("a report is kept whole, and of its reader only what cannot be turned back into an address", async () => {
  const before = trafficHealth();
  // One visit: the home page from a search, then an item, then a search; later the same item again.
  assert.equal(say(A_IP, CHROME, [pv(uuid(1), "/", 1, { r: "https://www.baidu.com/s?wd=autohot", w: 1440, l: "zh-CN" }), { k: "en", id: uuid(1), p: "/", ms: 12_000 }], VISIT_A, at("02:00:00")), 2);
  assert.equal(say(A_IP, CHROME, [
    pv(uuid(2), `/items/${ITEM}`, 2, { w: 1440, l: "zh-CN" }), { k: "en", id: uuid(2), p: `/items/${ITEM}`, ms: 30_000 },
    { k: "ob", id: uuid(2), p: `/items/${ITEM}`, u: LINK }, { k: "ob", id: uuid(2), p: `/items/${ITEM}`, u: "https://www.dongchedi.com/article/1?from=other" },
  ], VISIT_A, at("02:01:00")), 4);
  assert.equal(say(A_IP, CHROME, [pv(uuid(3), "/all", 2), { k: "q", id: uuid(3), q: " 特斯拉 FSD " }], VISIT_A, at("02:02:00")), 2);
  assert.equal(say(B_IP, IPHONE, [pv(uuid(4), "/hot", 1, { w: 390, l: "zh-CN" })], VISIT_B, at("02:00:30")), 1);
  assert.equal(say(A_IP, FIREFOX, [pv(uuid(5), "/about", 1, { r: "https://news.qq.com/rain/a/1", w: 1536, l: "en-US" })], undefined, at("02:03:00")), 1, "a reader without a visit token is still counted");
  assert.equal(say(MOBILE_IP, WECHAT, [pv(uuid(6), "/", 1, { r: "https://mp.weixin.qq.com/s?__biz=1", w: 412, l: "zh-CN" })], VISIT_E, at("02:03:30")), 1);
  assert.equal(say(A_IP, CHROME, [pv(uuid(7), `/items/${ITEM}`, 2, { w: 1440 }), { k: "ob", id: uuid(7), p: `/items/${ITEM}`, u: "HTTPS://www.Autohome.com.cn/a?x=1#y" }], VISIT_A, at("02:27:00")), 2);

  // Not a reader, not a page, not well formed, or already counted: refused, and never written.
  assert.equal(say("8.8.4.4", "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", [pv(uuid(8), "/", 1)]), 0, "a crawler that runs the page's script is not a reader");
  assert.equal(say("8.8.4.4", ODD, [pv(uuid(8), "/", 1)]), 0, "a browser the counts do not know is turned away, and shown");
  assert.equal(say(A_IP, CHROME, [pv(uuid(9), "/wp-admin/setup.php", 1)], VISIT_A, at("02:28:00")), 0, "an address the site does not serve is not a page");
  assert.equal(say(A_IP, CHROME, [pv(uuid(10), "/items/not-an-id", 1)], VISIT_A, at("02:28:00")), 0);
  assert.equal(say(A_IP, CHROME, [pv(uuid(1), "/", 1)], VISIT_A, at("02:28:00")), 0, "a report that arrives again is the page view already counted");
  assert.equal(say(A_IP, CHROME, [{ k: "ob", id: uuid(2), p: `/items/${ITEM}`, u: "javascript:alert(1)" }], VISIT_A, at("02:28:00")), 0);
  assert.equal(say(A_IP, CHROME, [{ k: "pv", p: "/", id: "not-an-id", n: 1 }], VISIT_A, at("02:28:00")), 0);
  assert.equal(takeBeacon({ ip: A_IP, userAgent: CHROME, host: SITE, body: { v: 2, e: [] }, now: at("02:28:00") }), 0, "a report of another version is not read");
  const health = trafficHealth();
  assert.deepEqual({ ...health, accepted: health.accepted - before.accepted, strangers: health.strangers.slice(0, 1) }, {
    accepted: 13, waiting: 13,
    refused: { rate: 0, origin: 0, bot: 2, shape: 3, path: 2, dup: 1, overflow: 0 },
    strangers: [{ userAgent: ODD, reports: 1 }],
  });

  await flushTraffic();
  assert.equal(trafficHealth().waiting, 0);
  const rows = await sql<RawRow[]>`SELECT *, to_char(day, 'YYYY-MM-DD') AS day_text FROM analytics_events ORDER BY at, kind, id`;
  assert.equal(rows.length, 13);
  assert.deepEqual(rows.map((r) => r.kind).sort(), [1, 1, 1, 1, 1, 1, 1, 2, 2, 3, 3, 3, 4].sort());
  // One reader, one day: the same bytes on every report, and other bytes for a reader beside them.
  const a = rows.filter((r) => r.visitor.equals(rows[0]!.visitor));
  assert.equal(a.length, 10, "the four page views of one reader and the six reports about them share a visitor");
  assert.equal((rows[0]!.visitor as Buffer).length, 16);
  assert.equal(new Set(rows.map((r) => (r.visitor as Buffer).toString("hex"))).size, 4, "four readers: the same address with another browser is another reader");
  assert.equal(new Set(rows.map((r) => (r.session as Buffer | null)?.toString("hex") ?? "").filter(Boolean)).size, 3, "and three visits");

  const first = rows[0]!;
  assert.deepEqual([first.path, first.ptype, first.nav_kind, first.ref_group, first.ref_host, first.day_text, first.hour, first.screen, first.lang],
    ["/", "home", 1, "search", "baidu.com", DAY, 10, "1440–1919", "zh-hans"]);
  assert.deepEqual([first.country, first.region, first.city, first.isp], ["CN", "江苏省", "南京市", null]);
  const second = rows.find((r) => r.nav === navOf(2) && r.kind === 1)!;
  assert.deepEqual([second.path, second.nav_kind, second.ref_group, second.ref_host, second.bver, second.ptype], [`/items/${ITEM}`, 2, "internal", null, "131", "item"]);
  assert.equal(rows.find((r) => r.kind === 2 && r.nav === navOf(2))!.ms, 30_000);
  assert.deepEqual(rows.filter((r) => r.kind === 3).map((r) => r.target), ["https://www.dongchedi.com/article/1", "https://www.dongchedi.com/article/1", "https://www.autohome.com.cn/a"], "where a reader went has no query and no fragment");
  const search = rows.find((r) => r.kind === 4)!;
  assert.deepEqual([search.target, search.path, search.ref_group], ["特斯拉 FSD", "/all", null]);
  const iphone = rows.find((r) => r.nav === navOf(4))!;
  assert.deepEqual([iphone.browser, iphone.bver, iphone.os, iphone.device, iphone.screen, iphone.country, iphone.city, iphone.isp], ["safari", "17", "ios", "mobile", "390–429", "US", null, "Google"]);
  const wechat = rows.find((r) => r.nav === navOf(6))!;
  assert.deepEqual([wechat.app, wechat.isp, wechat.region], ["wechat", "移动", "北京市"]);

  const columns = (await sql<{ column_name: string }[]>`SELECT column_name FROM information_schema.columns WHERE table_name = 'analytics_events'`).map((c) => c.column_name);
  assert.equal(columns.filter((c) => /ip|addr|agent|ua|cookie|email|token/i.test(c)).length, 0, "no column of the raw reports can hold an address or a name");
  for (const row of rows) for (const value of Object.values(row)) assert.ok(!String(value).includes(A_IP) && !String(value).includes(CHROME), "neither the address nor the browser's name is written");

  // The page view's own id is unique in the table too: a report written twice is one page view after a restart.
  const copy = `INSERT INTO analytics_events (day, at, hour, kind, id, visitor, session, nav, path, ptype, nav_kind, ref_group, ref_host, target, ms, device, browser, bver, os, app, lang, screen, country, region, city, isp)
    SELECT day, at, hour, kind, gen_random_uuid(), visitor, session, nav, path, ptype, nav_kind, ref_group, ref_host, target, ms, device, browser, bver, os, app, lang, screen, country, region, city, isp
    FROM analytics_events WHERE kind = 1 LIMIT 1`;
  await assert.rejects(sql.unsafe(copy), (error: { code?: string; constraint_name?: string }) => error.code === "23505" && error.constraint_name === "analytics_events_pageview_nav_idx");
});

test("a reader is one for a day and another the next; an update of the browser is still the same reader", async () => {
  const chrome = agentOf(CHROME);
  assert.deepEqual(visitorId(A_IP, chrome, DAY), visitorId(A_IP, chrome, DAY));
  assert.deepEqual(visitorId(A_IP, chrome, DAY), visitorId(A_IP, agentOf(CHROME.replace("Chrome/131.0.0.0", "Chrome/132.0.0.0")), DAY));
  assert.notDeepEqual(visitorId(A_IP, chrome, DAY), visitorId(A_IP, chrome, "2024-01-10"));
  assert.notDeepEqual(visitorId(A_IP, chrome, DAY), visitorId(B_IP, chrome, DAY));
  assert.notDeepEqual(visitorId(A_IP, chrome, DAY), visitorId(A_IP, agentOf(FIREFOX), DAY));
  assert.equal(visitorId(A_IP, chrome, DAY).length, 16);
});

test("a day is counted from its reports: page views, readers, visits, the time they took, and by every thing the reports say", async () => {
  await rollupDay(DAY);
  interface Counted { dim: string; key: string; pv: number; uv: number; sessions: number; bounced: number; duration_ms: number; dwell_ms: number; dwell_n: number; outbound: number }
  const read = async () => sql<Counted[]>`
    SELECT dim, key, pv, uv, sessions, bounced, duration_ms, dwell_ms, dwell_n, outbound FROM analytics_daily WHERE day = ${DAY} ORDER BY dim, key`;
  const rows = await read();
  const one = (dim: string, key: string) => {
    const row = rows.find((r) => r.dim === dim && r.key === key);
    assert.ok(row, `${dim} ${key}`);
    return row;
  };
  const by = (dim: string) => Object.fromEntries(rows.filter((r) => r.dim === dim).map((r) => [r.key, r.pv]));
  const sum = (dim: string) => rows.filter((r) => r.dim === dim).reduce((n, r) => n + r.pv, 0);

  assert.deepEqual(one("total", ""), { dim: "total", key: "", pv: 7, uv: 4, sessions: 3, bounced: 2, duration_ms: 1_620_000, dwell_ms: 0, dwell_n: 0, outbound: 0 },
    "seven page views by four readers in three visits, two of which saw one page; the long visit took the half hour between its first and last page");
  assert.deepEqual(one("page", "/"), { dim: "page", key: "/", pv: 2, uv: 2, sessions: 2, bounced: 0, duration_ms: 0, dwell_ms: 12_000, dwell_n: 1, outbound: 0 });
  assert.deepEqual(one("page", `/items/${ITEM}`), { dim: "page", key: `/items/${ITEM}`, pv: 2, uv: 1, sessions: 1, bounced: 0, duration_ms: 0, dwell_ms: 30_000, dwell_n: 1, outbound: 3 });
  assert.deepEqual(by("page"), { "/": 2, "/about": 1, "/all": 1, [`/items/${ITEM}`]: 2, "/hot": 1 });
  assert.deepEqual(by("type"), { about: 1, home: 2, hot: 1, item: 2, pool: 1 });
  assert.deepEqual(by("hour"), { "10": 7 });
  assert.deepEqual(by("nav"), { "1": 4, "2": 3 });
  // Where a visit came from is read off its first page: the visit's pages are counted under it.
  assert.deepEqual(one("ref", "search"), { dim: "ref", key: "search", pv: 4, uv: 1, sessions: 1, bounced: 0, duration_ms: 0, dwell_ms: 0, dwell_n: 0, outbound: 0 });
  assert.deepEqual([by("ref"), by("host"), by("entry")], [{ direct: 1, search: 4, social: 1 }, { "baidu.com": 4, "mp.weixin.qq.com": 1 }, { "/": 5, "/hot": 1 }]);
  assert.deepEqual(one("entry", "/"), { dim: "entry", key: "/", pv: 5, uv: 2, sessions: 2, bounced: 0, duration_ms: 0, dwell_ms: 0, dwell_n: 0, outbound: 0 }, "two visits started on the home page and read five pages between them");
  assert.deepEqual(by("page_ref"), { "/\tsearch": 1, "/\tsocial": 1, "/about\tlink": 1, "/all\tinternal": 1, "/hot\tdirect": 1, [`/items/${ITEM}\tinternal`]: 2 });
  assert.deepEqual(by("device"), { desktop: 5, mobile: 2 });
  assert.deepEqual(by("browser"), { chrome: 5, firefox: 1, safari: 1 });
  assert.deepEqual(by("browser_version"), { "chrome 122": 1, "chrome 131": 4, "firefox 121": 1, "safari 17": 1 });
  assert.deepEqual(by("os"), { android: 1, ios: 1, windows: 5 });
  assert.deepEqual(by("app"), { "": 6, wechat: 1 });
  assert.deepEqual(by("lang"), { "": 2, "en-us": 1, "zh-hans": 4 }, "two page views said no language");
  assert.deepEqual(by("screen"), { "": 1, "1440–1919": 4, "390–429": 2 }, "one page view said no width");
  assert.deepEqual(by("country"), { CN: 6, US: 1 });
  assert.deepEqual(by("region"), { California: 1, "江苏省": 5, "北京市": 1 });
  assert.deepEqual(by("city"), { "": 1, "南京市": 5, "北京市": 1 });
  assert.deepEqual(by("isp"), { "": 5, Google: 1, "移动": 1 });
  assert.deepEqual(by("search"), { "特斯拉 FSD": 1 });
  assert.deepEqual(by("outbound"), { "https://www.autohome.com.cn/a": 1, "https://www.dongchedi.com/article/1": 2 });
  // Every page dimension's rows add up to the day's page views, the visit ones to the pages read in visits.
  for (const dim of ["type", "hour", "nav", "page_ref", "device", "browser", "browser_version", "os", "app", "lang", "screen", "country", "region", "city", "isp"]) assert.equal(sum(dim), 7, dim);
  for (const dim of ["ref", "entry"]) assert.equal(sum(dim), 6, dim);
  assert.equal(sum("host"), 5, "a visit that came directly has no site to name");
  assert.equal(rows.filter((r) => r.dim === "page").reduce((n, r) => n + r.dwell_ms, 0), 42_000);

  // Counting the day again from the same reports gives the same day.
  await rollupDay(DAY);
  assert.deepEqual(await read(), rows);
  assert.deepEqual(pendingDays(NOW), [DAY]);
  assert.deepEqual(pendingDays(new Date("2024-01-08T16:00:00.000Z")), [DAY, "2024-01-08"], "Beijing 00:00 still recounts yesterday");
  assert.deepEqual(pendingDays(new Date("2024-01-08T16:29:59.000Z")), [DAY, "2024-01-08"], "Beijing 00:29:59 is still inside the grace window");
  assert.deepEqual(pendingDays(new Date("2024-01-08T16:30:00.000Z")), [DAY], "from 00:30 on yesterday is sealed");
});

test("the back office reads the day: the range, each page by its own title, where visits came from, who the readers are", async () => {
  const range = await overview(7, NOW);
  assert.deepEqual([range.from, range.to, range.days, range.firstDay], ["2024-01-03", DAY, 7, DAY]);
  assert.deepEqual(range.totals, { pv: 7, uv: 4, sessions: 3, bounced: 2, durationMs: 1_620_000 });
  assert.deepEqual(range.previous, { pv: 0, uv: 0, sessions: 0, bounced: 0, durationMs: 0 });
  assert.deepEqual(range.opens, { load: 4, spa: 3, reload: 0 });
  assert.equal(range.series.length, 7);
  assert.deepEqual(range.series.at(-1), { day: DAY, pv: 7, uv: 4, sessions: 3, bounced: 2, durationMs: 1_620_000 });
  assert.deepEqual(range.series[0], { day: "2024-01-03", pv: 0, uv: 0, sessions: 0, bounced: 0, durationMs: 0 });
  assert.deepEqual(range.hours, [{ hour: 10, pv: 7, uv: 4 }]);
  // The last hour is read from the reports themselves, by the minute they arrived.
  assert.deepEqual(range.minutes, [
    { at: "2024-01-09T02:00:00.000Z", pv: 2, uv: 2 }, { at: "2024-01-09T02:01:00.000Z", pv: 1, uv: 1 }, { at: "2024-01-09T02:02:00.000Z", pv: 1, uv: 1 },
    { at: "2024-01-09T02:03:00.000Z", pv: 2, uv: 2 }, { at: "2024-01-09T02:27:00.000Z", pv: 1, uv: 1 },
  ]);
  assert.deepEqual(range.active, { five: 1, fifteen: 1 });
  assert.match(range.updated, /^\d{2}:\d{2}$/);
  assert.equal(range.now, NOW.toISOString());
  assert.equal(await activeReaders(60, NOW), 4);
  assert.deepEqual(Array.from(await recentMinutes(2, NOW)), []);
  // The range's own lists: each day's counts summed.
  assert.deepEqual(range.top.map((t) => [t.label, t.pv, t.key]), [["首页", 2, "/"], ["特斯拉 FSD 监督版国内分批推送", 2, `/items/${ITEM}`], ["关于", 1, "/about"], ["全部动态", 1, "/all"], ["热点", 1, "/hot"]]);
  assert.deepEqual(range.sources.map((r) => [r.label, r.sessions]), [["直接访问", 1], ["搜索引擎", 1], ["社交与内容平台", 1]]);
  assert.deepEqual(range.search.map((r) => [r.label, r.pv]), [["特斯拉 FSD", 1]]);
  // Where the range's readers are, as their addresses were read: most readers first, each day's readers summed; two
  // browsers on one address are two readers in one place, and a place not known reads as unknown.
  assert.deepEqual(range.places.regions.map((r) => [r.label, r.uv]), [["江苏省", 2], ["California", 1], ["北京市", 1]]);
  assert.deepEqual(range.places.cities.map((r) => [r.label, r.uv]), [["南京市", 2], ["未知", 1], ["北京市", 1]]);
  assert.deepEqual(range.places.networks.map((r) => [r.label, r.uv]), [["未知", 2], ["Google", 1], ["移动", 1]]);

  const all = await pages(DAY, null, NOW);
  assert.deepEqual(all.types.map((t) => [t.label, t.pv, t.uv]), [["首页", 2, 2], ["条目", 2, 1], ["关于", 1, 1], ["热点", 1, 1], ["全部动态", 1, 1]], "a type's readers are its own: one reader of two items is one");
  assert.deepEqual(all.pages.map((p) => p.label), ["首页", "特斯拉 FSD 监督版国内分批推送", "关于", "全部动态", "热点"], "most read first, then by address");
  const item = all.pages.find((p) => p.key === `/items/${ITEM}`)!;
  assert.deepEqual([item.pv, item.uv, item.sessions, item.dwellMs, item.dwellN, item.outbound], [2, 1, 1, 30_000, 1, 3]);
  assert.deepEqual(all.outbound.map((o) => [o.label, o.pv]), [["www.dongchedi.com/article/1", 2], ["www.autohome.com.cn/a", 1]]);
  assert.deepEqual(all.refs, []);
  assert.equal(all.total, 7, "what each page's count is a share of, read from the day's own count");
  const home = await pages(DAY, "/", NOW);
  assert.deepEqual(home.pages.map((p) => p.key), ["/"]);
  assert.deepEqual(home.refs.map((r) => [r.label, r.pv]), [["搜索引擎", 1], ["社交与内容平台", 1]]);
  assert.deepEqual((await pages(DAY, `/items/${ITEM}`, NOW)).refs.map((r) => [r.key, r.label, r.pv]), [["internal", "站内跳转", 2]]);

  const from = await sources(DAY, NOW);
  assert.deepEqual(from.groups.map((g) => [g.label, g.sessions, g.pv, g.uv]), [["搜索引擎", 1, 4, 1], ["直接访问", 1, 1, 1], ["社交与内容平台", 1, 1, 1]]);
  assert.deepEqual(from.views.map((v) => [v.label, v.pv]), [["站内跳转", 3], ["直接访问", 1], ["外部链接", 1], ["搜索引擎", 1], ["社交与内容平台", 1]], "each page on its own: three were reached from inside the site");
  assert.deepEqual(from.hosts.map((h) => [h.key, h.label, h.sessions]), [["baidu.com", "百度", 1], ["mp.weixin.qq.com", "微信公众号", 1]]);
  assert.deepEqual(from.entries.map((e) => [e.label, e.pv, e.sessions]), [["首页", 5, 2], ["热点", 1, 1]]);
  assert.deepEqual(from.search.map((s) => [s.label, s.pv, s.uv]), [["特斯拉 FSD", 1, 1]]);

  const who = await audience(DAY, NOW);
  const list = (rows: typeof who.devices) => rows.map((r) => [r.label, r.pv]);
  assert.deepEqual(list(who.devices), [["电脑", 5], ["手机", 2]]);
  assert.deepEqual(list(who.browsers), [["Chrome", 5], ["Firefox", 1], ["Safari", 1]]);
  assert.deepEqual(list(who.versions), [["Chrome 131", 4], ["Chrome 122", 1], ["Firefox 121", 1], ["Safari 17", 1]]);
  assert.deepEqual(list(who.systems), [["Windows", 5], ["Android", 1], ["iOS", 1]]);
  assert.deepEqual(list(who.apps), [["微信", 1]]);
  assert.deepEqual(list(who.languages), [["简体中文", 4], ["未知", 2], ["英语（US）", 1]]);
  assert.deepEqual(list(who.screens), [["1440–1919", 4], ["390–429", 2], ["未知", 1]]);
  assert.deepEqual(list(who.countries), [["中国", 6], ["美国", 1]]);
  assert.deepEqual(list(who.regions), [["江苏省", 5], ["California", 1], ["北京市", 1]]);
  assert.deepEqual(list(who.cities), [["南京市", 5], ["未知", 1], ["北京市", 1]]);
  assert.deepEqual(list(who.networks), [["未知", 5], ["Google", 1], ["移动", 1]]);

  // Before there was anything: an empty day reads as zeros, not as an error.
  const empty = await overview(7, new Date("2023-11-01T02:30:00Z"));
  assert.deepEqual([empty.totals, empty.series.length, empty.hours, empty.minutes, empty.active, empty.firstDay, empty.opens],
    [{ pv: 0, uv: 0, sessions: 0, bounced: 0, durationMs: 0 }, 7, [], [], { five: 0, fifteen: 0 }, DAY, { load: 0, spa: 0, reload: 0 }]);
});

test("browser monitoring separates app opens and versions from daily readers, even after retention", async () => {
  const today = await browsers(1, NOW);
  assert.deepEqual(today.days, [DAY]);
  assert.deepEqual(today.browsers.map((b) => [b.label, b.pv, b.uv]), [["Chrome", 5, 2], ["Firefox", 1, 1], ["Safari", 1, 1]]);
  assert.deepEqual(today.active, [{ key: "chrome", label: "Chrome", uv: 1 }]);
  assert.deepEqual(today.apps, [{ key: "wechat", label: "微信", pv: 1 }]);
  assert.deepEqual(today.versions.filter((v) => v.browser === "chrome").map((v) => [v.label, v.pv]), [["Chrome 131", 4], ["Chrome 122", 1]]);

  // One reader updated Chrome on the first day. No individual reports remain.
  await sql`INSERT INTO analytics_daily (day, dim, key, pv, uv) VALUES
    ('2024-06-01', 'total', '', 3, 1), ('2024-06-01', 'browser', 'chrome', 3, 1),
    ('2024-06-01', 'browser_version', 'chrome 121', 2, 1), ('2024-06-01', 'browser_version', 'chrome 122', 1, 1),
    ('2024-06-02', 'total', '', 5, 3), ('2024-06-02', 'browser', 'chrome', 4, 2),
    ('2024-06-02', 'browser_version', 'chrome 122', 4, 2), ('2024-06-02', 'browser', 'webview', 1, 1),
    ('2024-06-02', 'browser_version', 'webview ', 1, 1), ('2024-06-02', 'sealed', '', 0, 0)`;
  const history = await browsers(7, new Date("2024-06-01T16:30:00Z"));
  assert.deepEqual(history.days, ["2024-06-01", "2024-06-02"]);
  assert.deepEqual(history.browsers[0], { key: "chrome", label: "Chrome", pv: 7, uv: 3,
    daily: [{ day: "2024-06-01", pv: 3, uv: 1 }, { day: "2024-06-02", pv: 4, uv: 2 }] });
  assert.deepEqual(history.versions.map((v) => [v.label, v.pv]), [["Chrome 122", 5], ["Chrome 121", 2], ["内置浏览器 版本未知", 1]]);
  assert.deepEqual(history.active, []);
});

test("the api's own answers are counted by the hour: who asked, of what, and how it was answered", async () => {
  const call = (url: string, statusCode: number, headers: Record<string, string>, when = NOW) =>
    noteApiAnswer({ headers, raw: { url } } as unknown as FastifyRequest, { statusCode } as unknown as FastifyReply, url.split("?")[0]!, when);
  for (let i = 0; i < 3; i++) call("/api/v1/items?limit=5", 200, { "x-real-ip": "1.2.3.4", "user-agent": "curl/8.4.0" });
  call("/api/v1/items/not-an-id", 404, { "x-real-ip": "1.2.3.4", "user-agent": "curl/8.4.0" });
  call("/feed.xml", 200, { "x-real-ip": "1.2.3.5", "user-agent": "Feedly/1.0 (+http://www.feedly.com/fetcher.html)" });
  call(`/items/${ITEM}/markdown`, 200, { "x-real-ip": "2400:3200::1", "user-agent": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.2; +https://openai.com/gptbot" });
  // Not a visitor's own request (the site's own read from inside), or not one of the api's addresses: nothing is counted.
  const outside = new Date("2024-01-09T03:30:00Z");
  call("/api/v1/items", 200, { "user-agent": "curl/8.4.0" }, outside);
  call("/api/health", 200, { "x-real-ip": "127.0.0.1", "user-agent": "Mozilla/5.0 (Macintosh) Chrome/131.0.0.0 Safari/537.36" }, outside);
  call("/api/health", 200, { "x-real-ip": "::ffff:10.0.0.1", "user-agent": "curl/8.4.0" }, outside);
  call("/api/site/track", 204, { "x-real-ip": "1.2.3.6", "user-agent": "curl/8.4.0" }, outside);
  call("/all", 200, { "x-real-ip": "1.2.3.6", "user-agent": "curl/8.4.0" }, outside);
  // A browser that asked not to be tracked: its requests are not counted either.
  call("/api/v1/items", 200, { "x-real-ip": "1.2.3.6", "user-agent": CHROME, "sec-gpc": "1" }, outside);
  call("/api/v1/items", 200, { "x-real-ip": "1.2.3.6", "user-agent": CHROME, dnt: "1" }, outside);
  await flushTraffic();
  const stored = async () => Array.from(await sql<{ exit: string; path: string; status: string; client: string; browser: string; hits: number }[]>`SELECT exit, path, status, client, browser, hits FROM analytics_api_hourly ORDER BY exit, path, status`);
  assert.deepEqual(await stored(), [
    { exit: "api", path: "/api/v1/items", status: "2xx", client: "program", browser: "", hits: 3 },
    { exit: "api", path: "/api/v1/items", status: "4xx", client: "program", browser: "", hits: 1 },
    { exit: "markdown", path: "/items/*/markdown", status: "2xx", client: "ai", browser: "openai", hits: 1 },
    { exit: "rss", path: "/feed.xml", status: "2xx", client: "feed", browser: "", hits: 1 },
  ]);
  // The same hour asked again adds to what was counted.
  call("/api/v1/items", 200, { "x-real-ip": "1.2.3.4", "user-agent": "curl/8.4.0" });
  await flushTraffic();
  assert.deepEqual((await stored()).map((r) => r.hits), [4, 1, 1, 1]);

  const usage = await apiUsage(7, NOW);
  assert.deepEqual([usage.from, usage.to, usage.hits], ["2024-01-03", DAY, 7]);
  assert.deepEqual(usage.exits.map((e) => [e.label, e.pv]), [["公开 API", 5], ["Markdown 导出", 1], ["RSS 订阅", 1]]);
  assert.deepEqual(usage.clients.map((c) => [c.label, c.pv]), [["脚本与监控", 5], ["AI 产品", 1], ["订阅阅读器", 1]]);
  assert.deepEqual(usage.statuses.map((s) => [s.label, s.pv]), [["2xx", 6], ["4xx", 1]]);
  assert.deepEqual(usage.paths.map((p) => [p.label, p.exit, p.pv]), [["/api/v1/items", "api", 5], ["/items/*/markdown", "markdown", 1], ["/feed.xml", "rss", 1]]);
  assert.deepEqual(usage.byExit, [
    { exit: "api", exitLabel: "公开 API", client: "脚本与监控", hits: 5 }, { exit: "markdown", exitLabel: "Markdown 导出", client: "AI · OpenAI 爬虫", hits: 1 },
    { exit: "rss", exitLabel: "RSS 订阅", client: "订阅阅读器", hits: 1 },
  ]);
  assert.deepEqual(usage.paths.map((p) => p.exitLabel), ["公开 API", "Markdown 导出", "RSS 订阅"]);
  // A week is read by day, the last two days by hour; hours are Beijing ones.
  assert.deepEqual(usage.series, [{ at: DAY, hits: 7 }]);
  assert.deepEqual((await apiUsage(1, NOW)).series, [{ at: "2024-01-09T02:00:00.000Z", hits: 7 }]);
  assert.deepEqual((await apiUsage(7, new Date("2023-11-01T02:30:00Z"))).hits, 0);
});

test("media failures survive aggregation without duplicating 5xx or guessing historical causes", async () => {
  const now = new Date("2031-07-11T02:00:00Z");
  const path = "/api/img-proxy";
  const headers = { "x-real-ip": "1.2.3.4", "user-agent": CHROME };
  for (const statusCode of [502, 502, 503]) {
    noteApiAnswer({ headers } as unknown as FastifyRequest, { statusCode } as FastifyReply, path, now);
  }
  await flushTraffic();
  await sql`INSERT INTO analytics_api_hourly (hour, exit, path, status, client, browser, hits)
    VALUES (${now}, 'media', ${path}, '5xx', 'browser', 'chrome', 4)`;
  const report = await apiUsage(1, now);
  assert.equal(report.hits, 7);
  assert.deepEqual(report.statuses.map((s) => [s.key, s.pv]), [["5xx", 7]]);
  assert.deepEqual(report.mediaErrors, { failed: 2, busy: 1 });
});

async function adminCookie(): Promise<string> {
  const token = `session-${tag()}`;
  const [user] = await sql<{ id: number }[]>`INSERT INTO admin_users (display_name) VALUES ('流量测试') RETURNING id`;
  config.adminPassword = "traffic-test-admin-password";
  const binding = createHmac("sha256", process.env.SESSION_SECRET!).update(JSON.stringify(["admin-session-v1", "password", config.adminPassword])).digest("hex");
  await sql`INSERT INTO admin_sessions (id_hash, user_id, csrf_token, expires_at, auth_method, auth_binding)
            VALUES (${sha256(token)}, ${user!.id}, 'traffic-test-csrf', now() + interval '1 hour', 'password', ${binding})`;
  return `aihot_admin=${token}`;
}

const post = (payload: InjectOptions["payload"], headers: Record<string, string> = {}): InjectOptions => ({
  method: "POST", url: "/api/site/track", payload,
  headers: { "user-agent": CHROME, "x-real-ip": "223.5.5.5", host: SITE, "sec-fetch-site": "same-origin", ...headers },
});

test("the page's own report is answered at once with nothing to read, is believed from the site's own pages only, and is not itself counted", async () => {
  const day = beijingDate(new Date());
  const before = trafficHealth();
  const good = await app.inject(post({ v: 1, s: "c".repeat(32), e: [pv(uuid(21), "/daily", 1, { r: "https://www.sogou.com/web?query=x", w: 414 }), { k: "q", id: uuid(21), q: "比亚迪" }] }));
  assert.equal(good.statusCode, 204);
  assert.equal(good.body, "");
  assert.equal(good.headers["cache-control"], "no-store");
  assert.equal((await app.inject(post({ v: 1, e: [pv(uuid(22), "/", 2)] }, { "sec-fetch-site": "cross-site" }))).statusCode, 204, "another site's page is refused without being told so");
  // Without the browser's own word, the Origin of the POST must be the site's.
  const origin = (value: string) => post({ v: 1, e: [pv(uuid(23), "/hot", 2)] }, { "sec-fetch-site": "", origin: value });
  assert.equal((await app.inject(origin("https://evil.example/"))).statusCode, 204);
  assert.equal((await app.inject(origin(`https://${SITE}`))).statusCode, 204);
  assert.equal((await app.inject(post({ v: 1, e: [{ k: "pv", p: "/", id: "x", n: 1 }] }))).statusCode, 204, "a malformed report is answered the same way");
  assert.equal((await app.inject({ method: "POST", url: "/api/site/track", payload: JSON.stringify({ v: 1, e: [pv(uuid(24), "/", 1)] }), headers: { "content-type": "text/plain", "user-agent": CHROME, "x-real-ip": "223.5.5.5", "sec-fetch-site": "same-origin" } })).statusCode, 204, "only JSON is read: the same report as plain text is not");
  // One address sending more than a reader ever does is told to stop; another address is not affected.
  const flood = post({ v: 1, e: [] }, { "x-real-ip": "9.9.9.9" });
  for (let i = 0; i < 1200; i++) assert.equal((await app.inject(flood)).statusCode, 204);
  const stopped = await app.inject(flood);
  assert.equal(stopped.statusCode, 429);
  assert.equal(stopped.headers["cache-control"], "no-store");
  assert.equal((await app.inject(post({ v: 1, e: [] }, { "x-real-ip": "9.9.9.8" }))).statusCode, 204);
  // A request from elsewhere is turned away before it spends any of its address's share.
  assert.equal((await app.inject(post({ v: 1, e: [] }, { "x-real-ip": "9.9.9.7", "sec-fetch-site": "cross-site" }))).statusCode, 204);
  assert.equal((await app.inject(post({ v: 1, e: [] }, { "x-real-ip": "9.9.9.7" }))).statusCode, 204, "the one from elsewhere took none of the limit");
  // A browser that asked not to be tracked is not counted, whatever its page's script did.
  assert.equal((await app.inject(post({ v: 1, e: [pv(uuid(25), "/hot", 1)] }, { "x-real-ip": "9.9.9.6", "sec-gpc": "1" }))).statusCode, 204);
  assert.equal((await app.inject(post({ v: 1, e: [pv(uuid(26), "/hot", 1)] }, { "x-real-ip": "9.9.9.6", dnt: "1" }))).statusCode, 204);

  // The flood may outlast the automatic flush. Verify durable events on either side of it.
  await flushTraffic();
  const health = trafficHealth();
  assert.deepEqual({ ...health, accepted: health.accepted - before.accepted, strangers: health.strangers.slice(0, 1) }, {
    accepted: 3, waiting: 0,
    refused: { rate: 1, origin: 3, bot: 2, shape: 5, path: 2, dup: 1, overflow: 0 },
    strangers: [{ userAgent: ODD, reports: 1 }],
  });
  const days = new Set([day, beijingDate(new Date())]);
  const navs = (n: number) => sql([...days].map((d) => navId(uuid(n), d)));
  assert.deepEqual(Array.from(await sql`SELECT path, kind FROM analytics_events WHERE nav IN ${navs(23)}`), [{ path: "/hot", kind: 1 }]);
  const taken = Array.from(await sql<{ path: string; country: string; region: string; city: string; isp: string; session: Buffer; kind: number; target: string | null }[]>`
    SELECT path, country, region, city, isp, session, kind, target FROM analytics_events WHERE nav IN ${navs(21)} ORDER BY kind`);
  assert.deepEqual(taken, [
    { path: "/daily", country: "CN", region: "浙江省", city: "杭州市", isp: "阿里云", session: taken[0]!.session, kind: 1, target: null },
    { path: "/all", country: "CN", region: "浙江省", city: "杭州市", isp: "阿里云", session: taken[0]!.session, kind: 4, target: "比亚迪" },
  ]);
  assert.equal((await sql`SELECT 1 FROM analytics_api_hourly WHERE path = '/api/site/track'`).length, 0, "the beacon is not one of the api's own answers");
  // An answer of the api's from a visitor is counted, the same one from inside is not.
  await app.inject({ url: "/api/health", headers: { "x-real-ip": "1.2.3.7", "user-agent": "UptimeRobot/2.0; http://www.uptimerobot.com/" } });
  await app.inject({ url: "/api/health" });
  await flushTraffic();
  assert.deepEqual(Array.from(await sql`SELECT exit, path, status, client, browser, hits FROM analytics_api_hourly WHERE path = '/api/health'`), [{ exit: "health", path: "/api/health", status: "2xx", client: "program", browser: "", hits: 1 }]);
});

test("the back office's routes answer a signed-in admin and nobody else", async () => {
  const cookie = await adminCookie();
  assert.equal((await app.inject({ url: "/api/admin/traffic/overview" })).statusCode, 401);
  assert.equal((await app.inject({ url: "/api/admin/traffic/browsers" })).statusCode, 401);
  const report = await app.inject({ url: "/api/admin/traffic/browsers?days=7", headers: { cookie } });
  assert.equal(report.statusCode, 200);
  assert.equal(report.headers["cache-control"], "no-store");
  assert.deepEqual(report.json().browsers, (await browsers(7)).browsers);
  const range = await app.inject({ url: "/api/admin/traffic/overview?days=7", headers: { cookie } });
  assert.equal(range.statusCode, 200);
  assert.equal(range.headers["cache-control"], "no-store");
  // What the route answers is what the reader of the day returns; only live time can differ between two reads.
  assert.deepEqual({ ...(range.json() as object), minutes: null, updated: null, now: null }, { ...(await overview(7)), minutes: null, updated: null, now: null });
  for (const [route, query, read] of [
    ["pages", `?date=${DAY}`, () => pages(DAY, null)], ["sources", `?date=${DAY}`, () => sources(DAY)], ["audience", `?date=${DAY}`, () => audience(DAY)], ["api", "?days=7", () => apiUsage(7)],
  ] as const) {
    const res = await app.inject({ url: `/api/admin/traffic/${route}${query}`, headers: { cookie } });
    assert.equal(res.statusCode, 200, route);
    assert.deepEqual(res.json(), await read(), route);
  }
  const yesterday = addDays(beijingDate(new Date()), -1);
  const download = `/api/admin/traffic/api?days=14&to=${yesterday}`;
  assert.equal((await app.inject(download)).statusCode, 401);
  const complete = await app.inject({ url: download, headers: { cookie } });
  assert.equal(complete.statusCode, 200);
  assert.equal(complete.headers["cache-control"], "no-store");
  assert.deepEqual(complete.json(), await apiUsage(14, beijingMidnight(yesterday)));
  assert.equal(complete.json().from, addDays(yesterday, -13));
  const drill = await app.inject({ url: `/api/admin/traffic/pages?date=${DAY}&page=${encodeURIComponent("/")}`, headers: { cookie } });
  assert.equal(drill.statusCode, 200);
  assert.deepEqual((drill.json() as { refs: Array<{ key: string; pv: number }> }).refs.map((r) => [r.key, r.pv]), [["search", 1], ["social", 1]]);
  const state = await app.inject({ url: "/api/admin/traffic/status", headers: { cookie } });
  assert.equal(state.statusCode, 200);
  const health = state.json() as Awaited<ReturnType<typeof status>>;
  assert.deepEqual([health.geo, health.rawDays, health.firstDay, health.waiting], [true, 30, DAY, 0]);
  assert.deepEqual(Object.keys(health.refused).sort(), ["bot", "dup", "origin", "overflow", "path", "rate", "shape"]);
  assert.ok(health.accepted > 0 && health.strangers.length > 0);
  for (const url of ["/api/admin/traffic/overview?days=0", "/api/admin/traffic/overview?days=91", "/api/admin/traffic/browsers?days=91", "/api/admin/traffic/pages?date=2026-13-40", "/api/admin/traffic/pages?date=20261210", "/api/admin/traffic/api?days=x",
    "/api/admin/traffic/api?to=2024-02-30", "/api/admin/traffic/api?to=2999-02-01", "/api/admin/traffic/api?to=2000-01-01"]) {
    assert.equal((await app.inject({ url, headers: { cookie } })).statusCode, 400, url);
  }
});

test("more reports than one batch are all written, and a page view turned away for lack of room is not remembered as taken", async () => {
  const day = "2024-03-01";
  const when = new Date(`${day}T02:00:00Z`);
  const before = trafficHealth();
  const batch = (first: number) => Array.from({ length: 20 }, (_, i) => pv(uuid(first + i), "/hot", 2));
  let taken = 0;
  for (let i = 0; i < 1_100; i++) taken += say("223.5.5.8", CHROME, batch(10_000 + i * 20), undefined, when);
  assert.equal(taken, 20_000, "the room there is");
  const health = trafficHealth();
  assert.equal(health.refused.overflow - before.refused.overflow, 2_000);
  await flushTraffic();
  const stored = async () => (await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM analytics_events WHERE day = ${day} AND kind = 1`)[0]!.n;
  assert.equal(await stored(), 20_000, "ten batches, all written, though no report came after them");
  // The first page views that were turned away are not ones already taken: said again, they are counted.
  assert.equal(say("223.5.5.8", CHROME, batch(30_000), undefined, when), 20);
  assert.equal(trafficHealth().refused.dup, health.refused.dup);
  await flushTraffic();
  assert.equal(await stored(), 20_020);
  await sql`DELETE FROM analytics_events WHERE day = ${day}`;
});

test("half a character in a search (what cutting a word to its length can leave) takes no other report down with it", async () => {
  const when = new Date("2024-03-02T02:00:00Z");
  assert.equal(say("223.5.5.9", CHROME, [{ k: "q", id: uuid(31), q: "特斯拉 FSD \uD83D" }, pv(uuid(32), "/hot", 1), { k: "q", id: uuid(33), q: "\uD83D\uDE00\uDC00" }], undefined, when), 3);
  await flushTraffic();
  const rows = await sql<{ kind: number; target: string | null }[]>`SELECT kind, target FROM analytics_events WHERE day = '2024-03-02' ORDER BY kind`;
  assert.deepEqual(Array.from(rows), [{ kind: 1, target: null }, { kind: 4, target: "特斯拉 FSD" }, { kind: 4, target: "\uD83D\uDE00" }], "the half is left out, the rest is written");
  await sql`DELETE FROM analytics_events WHERE day = '2024-03-02'`;
});

test("more kinds of answer than one statement can bind are written in several", async () => {
  const ask = (path: string) => noteApiAnswer({ headers: { "x-real-ip": "1.2.4.1", "user-agent": CHROME }, raw: { url: path } } as unknown as FastifyRequest, { statusCode: 200 } as unknown as FastifyReply, path, NOW);
  for (let i = 0; i < 10_000; i++) ask(`/og/share-${i}/site.png`);
  await flushTraffic();
  const rows = await sql<{ n: number; hits: number }[]>`SELECT count(*)::int AS n, sum(hits)::int AS hits FROM analytics_api_hourly WHERE exit = 'og' AND client = 'browser'`;
  assert.deepEqual({ ...rows[0]! }, { n: 10_000, hits: 10_000 }, "each binds seven parameters: more than 9,362 of them do not fit one statement");
  await sql`DELETE FROM analytics_api_hourly WHERE exit = 'og'`;
});

test("a day asked for again while its reports are being removed keeps what was counted from them", async () => {
  const old = "2024-04-01";
  say("223.5.6.1", CHROME, [pv(uuid(41), "/", 1)], VISIT_A, new Date(`${old}T02:00:00Z`));
  await flushTraffic();
  await rollupDay(old);
  const total = async () => (await sql<{ pv: number }[]>`SELECT pv FROM analytics_daily WHERE day = ${old} AND dim = 'total'`)[0]?.pv;
  assert.equal(await total(), 1);
  // Another count of the day is asked for while the lock is held, and the day's reports go before the lock does:
  // what was counted from them stands, and is not replaced by a count of nothing.
  let asked: Promise<void> = Promise.resolve();
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('traffic.rollup'))`;
    asked = rollupDay(old);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await sql`DELETE FROM analytics_events WHERE day = ${old}`;
  });
  await asked;
  assert.equal(await total(), 1);
});

test("readers who stopped coming are an incident now; many more than usual is something to look at later", async () => {
  // A counted week before the day: 30 page views every hour of every day.
  for (let i = 7; i >= 1; i--) {
    const day = new Date(NOW.getTime() - i * 86_400_000).toISOString().slice(0, 10);
    await sql`INSERT INTO analytics_daily (day, dim, key, pv, uv, sessions) VALUES (${day}, 'total', '', 720, 200, 260)`;
    for (let hour = 0; hour < 24; hour++) await sql`INSERT INTO analytics_daily (day, dim, key, pv, uv) VALUES (${day}, 'hour', ${String(hour)}, 30, 12)`;
  }
  // By half past ten only the ten hours that are over are compared: the week had 300 page views by then, today
  // none, for today's seven all came in the hour still running.
  assert.deepEqual(await todayAgainstLastWeek(NOW.getTime()), { today: 0, usual: 300, hour: 10, days: 7 });
  const drop = await trafficAlerts(NOW.getTime());
  assert.equal(drop.length, 1);
  assert.deepEqual([drop[0]!.key, drop[0]!.level], ["traffic.drop", "now"]);
  assert.match(drop[0]!.impact!, /0 次/);
  assert.match(drop[0]!.impact!, /300 次/);
  assert.match(drop[0]!.action!, /首页/);
  assert.deepEqual(await trafficFollowUps(NOW.getTime()), []);
  // An hour later today's seven are in an hour that is over, against a week's eleven.
  const laterToday = new Date("2024-01-09T03:30:00Z");
  await rollupDay(DAY);
  assert.deepEqual(await todayAgainstLastWeek(laterToday.getTime()), { today: 7, usual: 330, hour: 11, days: 7 });
  // An hour that is over is in the comparison even before the next scheduled count.
  await sql`DELETE FROM analytics_daily WHERE day = ${DAY}`;
  assert.deepEqual(await todayAgainstLastWeek(laterToday.getTime()), { today: 7, usual: 330, hour: 11, days: 7 });
  assert.equal((await sql`SELECT 1 FROM analytics_daily WHERE day = ${DAY}`).length, 0, "the comparison does not write a day's rollup");
  // Before nine in the morning, or without a week counted, nothing is said.
  assert.deepEqual(await trafficAlerts(new Date("2024-01-09T00:30:00Z").getTime()), []);
  assert.deepEqual(await trafficAlerts(new Date("2024-01-05T02:30:00Z").getTime()), []);

  // The week before counted less by nine (three hours a day): the next morning ten times that is a follow-up.
  await sql`DELETE FROM analytics_daily WHERE dim = 'hour' AND key::int >= 3 AND day BETWEEN '2024-01-03' AND '2024-01-09'`;
  const morning = new Date("2024-01-10T01:30:00Z");
  const crowd = Array.from({ length: 450 }, (_, i) => pv(uuid(1000 + i), "/", 1, { r: "https://weibo.com/u/1", w: 390 }));
  let taken = 0;
  for (let i = 0; i < crowd.length; i += 20) taken += say(`198.18.10.${i / 20 + 1}`, IPHONE, crowd.slice(i, i + 20), undefined, morning);
  assert.equal(taken, 450);
  await flushTraffic();
  await rollupDay("2024-01-10");
  // At half past ten the nine o'clock hour with its 450 is one that is over.
  const crowdSeen = new Date("2024-01-10T02:30:00Z");
  assert.deepEqual(await todayAgainstLastWeek(crowdSeen.getTime()), { today: 450, usual: 90, hour: 10, days: 6 });
  const spike = await trafficFollowUps(crowdSeen.getTime());
  assert.deepEqual([spike.length, spike[0]!.key, spike[0]!.level], [1, "traffic.spike", "later"]);
  assert.match(spike[0]!.impact!, /450 次/);
  assert.match(spike[0]!.action!, /流量/);
  assert.deepEqual(await trafficAlerts(crowdSeen.getTime()), []);

  // The morning after, ordinary numbers: nothing at all.
  const later = new Date("2024-01-11T02:30:00Z");
  await rollupDay("2024-01-10");
  const earlierThatMorning = new Date("2024-01-11T01:30:00Z");
  say("198.18.20.1", CHROME, Array.from({ length: 20 }, (_, i) => pv(uuid(400 + i), "/", 1)), undefined, earlierThatMorning);
  say("198.18.20.2", CHROME, Array.from({ length: 20 }, (_, i) => pv(uuid(500 + i), "/hot", 1)), undefined, earlierThatMorning);
  await flushTraffic();
  await rollupDay("2024-01-11");
  assert.deepEqual(await todayAgainstLastWeek(later.getTime()), { today: 40, usual: 90, hour: 10, days: 6 }, "the day with the crowd counts for the week, the one with nothing in the hours over does not");
  assert.deepEqual([await trafficAlerts(later.getTime()), await trafficFollowUps(later.getTime()), (await overview(3, later)).firstDay], [[], [], "2024-01-02"]);
});

test("traffic comparisons use completed Beijing hours and respect restored or sealed counts", async () => {
  const day = "2024-09-08";
  const week = Array.from({ length: 7 }, (_, i) => addDays(day, -i - 1));
  await sql`INSERT INTO analytics_daily ${sql([...week, day].flatMap((date, i) => [
    { day: date, dim: "total", key: "", pv: i + 1 },
    { day: date, dim: "hour", key: "0", pv: i + 1 },
  ]))}`;
  const midnight = beijingMidnight(day).getTime();
  const compare = (hour: number) => todayAgainstLastWeek(midnight + hour * 3_600_000);
  assert.equal(await compare(0), null);
  assert.deepEqual(await compare(1), { today: 8, usual: 4, hour: 1, days: 7 }, "no raw reports remain");
  const first = new Date(midnight + 3_599_999);
  const next = new Date(+first + 1);
  say(A_IP, CHROME, [{ k: "en", id: uuid(1501), p: "/", ms: 500 }], VISIT_A, first);
  assert.equal((await compare(1))?.today, 0, "reports without page views count as zero");
  say(A_IP, CHROME, [pv(uuid(1502), "/hot", 2)], VISIT_A, next);
  say(A_IP, CHROME, [pv(uuid(1501), "/", 1)], VISIT_A, first);
  assert.equal((await compare(1))?.today, 1, "the late page view is in the first hour");
  assert.equal((await compare(2))?.today, 2);
  assert.equal((await sql`SELECT pv FROM analytics_daily WHERE day = ${day} AND dim = 'total'`)[0]!.pv, 8);
  assert.equal((await overview(1, new Date(midnight + 7_200_000))).totals.pv, 2, "the admin page still refreshes the day");
  await sql`INSERT INTO analytics_daily (day, dim, key) VALUES (${day}, 'sealed', '')`;
  say(A_IP, CHROME, [pv(uuid(1503), "/", 1)], VISIT_A, next);
  assert.equal((await compare(2))?.today, 2, "a late report cannot change a sealed day");
});

test("reports outlive their month as the day's counts and nothing more; the api's own counts stay a year", async () => {
  const muchLater = new Date("2099-01-01T02:00:00Z");
  say("223.5.5.5", CHROME, [pv(uuid(600), "/about", 3, { w: 1280 })], undefined, new Date("2024-02-23T02:00:00Z"));
  noteApiAnswer({ headers: { "x-real-ip": "1.2.3.9", "user-agent": "curl/8.4.0" }, raw: { url: "/api/health" } } as unknown as FastifyRequest, { statusCode: 200 } as unknown as FastifyReply, "/api/health", new Date("2023-01-15T00:00:00Z"));
  await flushTraffic();
  assert.equal((await sql`SELECT 1 FROM analytics_events WHERE day = '2024-02-23'`).length, 1);
  const count = async (table: "analytics_events" | "analytics_api_hourly") => (await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM ${sql(table)}`)[0]!.n;
  // The last thirty days, today among them, keep their reports: at noon on 10 March the last minutes of 9 February
  // have only their counts left, the first minutes of 10 February their reports too.
  say("223.5.6.2", CHROME, [pv(uuid(61), "/about", 1)], undefined, new Date("2024-02-09T15:55:00Z"));
  say("223.5.6.3", CHROME, [pv(uuid(62), "/about", 1)], undefined, new Date("2024-02-09T16:05:00Z"));
  await flushTraffic();
  await trafficRetention(new Date("2024-03-10T04:00:00Z"));
  const around = Array.from(await sql<{ day: string }[]>`SELECT to_char(day, 'YYYY-MM-DD') AS day FROM analytics_events WHERE day IN ('2024-02-09', '2024-02-10')`);
  assert.deepEqual(around.map((r) => r.day), ["2024-02-10"]);
  assert.equal((await sql<{ pv: number }[]>`SELECT pv FROM analytics_daily WHERE day = '2024-02-09' AND dim = 'total'`)[0]!.pv, 1, "counted in full before its reports went");
  const [rawBefore, apiBefore] = [await count("analytics_events"), await count("analytics_api_hourly")];
  // Every day past its month is counted in full from its reports first, then the reports go.
  const taken = await trafficRetention(muchLater);
  assert.deepEqual(taken, { analyticsEvents: rawBefore, analyticsApiHours: apiBefore, analyticsSearchRows: 0 });
  assert.deepEqual([await count("analytics_events"), await count("analytics_api_hourly")], [0, 0]);
  const kept = await sql<{ dim: string; key: string; pv: number }[]>`SELECT dim, key, pv FROM analytics_daily WHERE day = '2024-02-23' ORDER BY dim`;
  // One reload, without a visit token: counted as a page view and by everything it says, and as no visit.
  assert.deepEqual(Array.from(kept), [
    { dim: "app", key: "", pv: 1 }, { dim: "browser", key: "chrome", pv: 1 }, { dim: "browser_version", key: "chrome 131", pv: 1 }, { dim: "city", key: "杭州市", pv: 1 },
    { dim: "country", key: "CN", pv: 1 }, { dim: "device", key: "desktop", pv: 1 }, { dim: "distribution", key: "coverage", pv: 1 }, { dim: "hour", key: "10", pv: 1 }, { dim: "isp", key: "阿里云", pv: 1 },
    { dim: "lang", key: "", pv: 1 }, { dim: "nav", key: "3", pv: 1 }, { dim: "os", key: "windows", pv: 1 }, { dim: "page", key: "/about", pv: 1 },
    { dim: "page_ref", key: "/about\tdirect", pv: 1 }, { dim: "region", key: "浙江省", pv: 1 }, { dim: "screen", key: "1280–1439", pv: 1 },
    { dim: "sealed", key: "", pv: 0 }, { dim: "total", key: "", pv: 1 }, { dim: "type", key: "about", pv: 1 },
  ], "and the day is sealed, so a report of it that arrives later changes nothing");
  // A day past its month is never counted again: what was counted stands.
  await rollupDay(DAY);
  assert.equal((await sql<{ pv: number }[]>`SELECT pv FROM analytics_daily WHERE day = ${DAY} AND dim = 'total'`)[0]!.pv, 7);
  assert.deepEqual(await trafficRetention(muchLater), { analyticsEvents: 0, analyticsApiHours: 0, analyticsSearchRows: 0 });
  // The retention seals each day it takes: a report of it that arrives late changes nothing, and the day's
  // counts are not replaced by a count of the one late page view.
  assert.equal((await sql`SELECT 1 FROM analytics_daily WHERE day = '2024-02-23' AND dim = 'sealed'`).length, 1, "the day the retention took is sealed");
  say("223.5.6.4", CHROME, [pv(uuid(63), "/hot", 1)], undefined, new Date("2024-02-23T03:00:00Z"));
  await flushTraffic();
  await rollupDay("2024-02-23");
  assert.equal((await sql<{ pv: number }[]>`SELECT pv FROM analytics_daily WHERE day = '2024-02-23' AND dim = 'total'`)[0]!.pv, 1, "sealed: the count made before its reports went stands");
});

// Each case owns its day inside this file's disposable database. No real visitors.
test("one malformed or private search does not lose valid views or Unicode words", async () => {
  const when = new Date("2024-06-02T15:59:59Z");
  const word = "🚗".repeat(60);
  const terms = [word, word + "车", "测试 a@example.test", "+86 138-0000-0000", "139‐1234‐5678", "١٣٨٠٠٠٠٠٠٠٠", "۱۳۸۰۰۰۰۰۰۰۰", "138／0000／0000", 5];
  assert.equal(say(A_IP, CHROME, [pv(uuid(710), "/hot", 1), ...terms.map((q, i) => ({ k: "q", id: uuid(711 + i), q }))], undefined, when), 2);
  assert.equal(say(A_IP, CHROME, [pv(uuid(710), "/hot", 1)], undefined, new Date(+when + 1000)), 1);
  await flushTraffic();
  const rows = await sql`SELECT to_char(day,'YYYY-MM-DD') AS d, target FROM analytics_events WHERE day BETWEEN '2024-06-02' AND '2024-06-03' ORDER BY day, kind`;
  assert.deepEqual(rows.map(r => [r.d, r.target]), [["2024-06-02", null], ["2024-06-02", word], ["2024-06-03", null]]);
});

test("the province map and ranking denominators include the tail and unlocated visits", async () => {
  const keys = ["北京","上海","山东","河北","江苏","浙江","广东","福建","安徽","陕西","四川","云南","海南","","境外"];
  for (const dim of ["region", "city", "isp"]) {
    await sql`INSERT INTO analytics_daily ${sql(keys.map((key, i) => ({ day: "2024-07-04", dim, key, uv: keys.length - i })))}`;
  }
  const { places } = await overview(7, new Date("2024-07-05T03:00:00Z"));
  assert.equal(places.regions.find(r => r.key === "海南")?.uv, 3);
  assert.equal(places.regions.find(r => !r.key)?.label, "未知");
  assert.equal(places.regions.find(r => r.key === "境外")?.uv, 1);
  assert.deepEqual(places.totals, { regions: 120, cities: 120, networks: 120 });
});

test("API retry merges new counts and keeps the unattempted suffix of 1200 keys", async () => {
  // A check constraint fails one statement on this file's DB. Release it before retrying.
  for (const offset of [0, 500, 1000]) {
    const ask = (i: number) => {
      const path = `/og/replay-${offset}-${i}/site.png`;
      noteApiAnswer({ headers: { "x-real-ip": "1.2.4.1", "user-agent": CHROME }, raw: { url: path } } as unknown as FastifyRequest, { statusCode: 200 } as FastifyReply, path, NOW);
    };
    await sql.unsafe(`ALTER TABLE analytics_api_hourly ADD CONSTRAINT replay_fail CHECK (path <> '/og/replay-${offset}-${offset}')`);
    const read = () => sql`SELECT count(*)::int AS n, sum(hits)::int AS hits FROM analytics_api_hourly WHERE path LIKE ${`/og/replay-${offset}-%`}`;
    try {
      for (let i = 0; i < 1200; i++) ask(i);
      const writing = flushTraffic();
      await new Promise<void>(resolve => setImmediate(resolve));
      ask(1199);
      await writing;
      assert.equal((await read())[0]!.n, offset);
    } finally {
      await sql`ALTER TABLE analytics_api_hourly DROP CONSTRAINT replay_fail`;
    }
    await flushTraffic();
    assert.deepEqual({ ...(await read())[0] }, { n: 1200, hits: 1201 });
  }
});

// Isolated DB and virtual timers. Hold the first insert open until either the traffic stops
// or another count's timer has already run. No explicit flush or fresh traffic may rescue it.
for (const fails of [true, false]) test(`API counts drain automatically after a ${fails ? "failed" : "slow"} write`, async (t) => {
  const key = `/og/automatic-${fails}`;
  const path = `${key}/site.png`;
  const ask = () => noteApiAnswer({ headers: { "x-real-ip": A_IP, "user-agent": CHROME }, raw: { url: path } } as unknown as FastifyRequest,
    { statusCode: 200 } as FastifyReply, path, NOW);
  await flushTraffic();
  // Only advance the half-minute API timer. PostgreSQL's real connection timers must keep running.
  const nativeTimeout = globalThis.setTimeout;
  let fire = () => {};
  t.mock.method(globalThis, "setTimeout", (fn: () => void, ms: number, ...args: unknown[]) => {
    if (ms !== 30_000) return nativeTimeout(fn, ms, ...args);
    const timer = nativeTimeout(fn, ms);
    fire = () => { clearTimeout(timer); fire = () => {}; fn(); };
    return timer;
  });
  if (fails) await sql`ALTER TABLE analytics_api_hourly ADD CONSTRAINT automatic_fail CHECK (path <> '/og/automatic-true')`;
  try {
    await sql.begin(async tx => {
      await tx`LOCK TABLE analytics_api_hourly IN SHARE MODE`;
      ask();
      fire();
      const deadline = performance.now() + 5_000;
      while (!(await tx`SELECT 1 FROM pg_locks WHERE relation='analytics_api_hourly'::regclass
        AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND NOT granted`).length) {
        assert.ok(performance.now() < deadline, "the writer never reached the locked table");
      }
      if (!fails) {
        ask();
        fire();
      }
    });
  } finally {
    if (fails) await sql`ALTER TABLE analytics_api_hourly DROP CONSTRAINT automatic_fail`;
    else await sql.begin(async tx => { await tx`LOCK TABLE analytics_api_hourly IN SHARE MODE`; });
  }
  const read = async () => (await sql`SELECT hits FROM analytics_api_hourly WHERE path=${key}`)[0]?.hits ?? 0;
  try {
    const expected = fails ? 1 : 2;
    assert.equal(await read(), expected - 1);
    for (let i = 0; i < 10 && await read() < expected; i++) fire();
    assert.equal(await read(), expected);
  } finally {
    await flushTraffic();
  }
});

test("new search rollups keep every word, count distinct readers, then keep only totals after 365 Beijing days", async () => {
  // Use the migration time of this file's disposable database. Never change that timestamp to test the cutoff.
  const [migration] = await sql<{ applied_at: Date }[]>`
    SELECT applied_at FROM schema_migrations WHERE name = '0224_analytics_daily_search_expiry_idx.sql'`;
  const previous = beijingDate(migration!.applied_at);
  // A day of this case's own, past the migration. Not the day after it: on the day after the template was migrated
  // that is the real today, which other cases report to.
  const day = "2031-03-01";
  const onDay = (offset: number) => beijingMidnight(addDays(day, offset));
  const search = (ip: string, words: string[], when = onDay(0)) =>
    say(ip, CHROME, words.map((q, i) => ({ k: "q", q, id: uuid(4000 + i) })), undefined, when);
  // By code unit, so the lists expected below do not depend on the database's collation.
  const daily = async (date: string) => (await sql`
    SELECT key, pv, uv FROM analytics_daily WHERE day = ${date} AND dim = 'search'`).map(r => [r.key, r.pv, r.uv])
    .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1));

  // A legacy word must not be changed even when maintenance runs much later.
  await sql`INSERT INTO analytics_daily (day, dim, key, pv, uv) VALUES (${previous}, 'search', '原有记录', 1, 1)`;
  search(A_IP, ["车型", "车型", "车型", "厂商", "其他"]);
  search(B_IP, ["车型", "厂商"]);
  await rollupDay(day);
  // One search is a word too: a term few readers typed is listed like any other, and a repetition is not a new reader.
  assert.deepEqual(await daily(day), [["其他", 1, 1], ["厂商", 2, 2], ["车型", 4, 2]]);
  search(MOBILE_IP, ["其他", "其他"]);
  await rollupDay(day);
  const terms = [["其他", 3, 2], ["厂商", 2, 2], ["车型", 4, 2]];
  assert.deepEqual(await daily(day), terms);
  const rows = (await sources(day, onDay(0))).search;
  assert.deepEqual(rows.map(r => [r.label, r.pv, r.uv]), [["车型", 4, 2], ["其他", 3, 2], ["厂商", 2, 2]]);
  search(MOBILE_IP, ["车型", "其他"], onDay(1));
  await rollupDay(addDays(day, 1));
  const range = await overview(2, onDay(1));
  assert.deepEqual(range.search.map(r => [r.label, r.pv, r.uv]), [["车型", 5, 3], ["其他", 4, 3], ["厂商", 2, 2]], "a range adds its days, so a reader of a word on both days is two");
  const reports = async () => (await sql`SELECT 1 FROM analytics_events WHERE day = ${day} AND kind = 4`).length;
  await trafficRetention(onDay(29));
  assert.equal(await reports(), 9);
  await trafficRetention(onDay(30));
  assert.equal(await reports(), 0);
  assert.deepEqual(await daily(day), terms, "the sealed count keeps its words");
  await trafficRetention(onDay(364));
  assert.deepEqual(await daily(day), terms);
  const totals = async () => (await sources(day, onDay(365))).search.map(r => [r.label, r.pv, r.uv]);
  assert.deepEqual(await totals(), [["全部搜索", 9, 3]], "even before cleanup a read cannot return expired terms");
  assert.equal((await trafficRetention(onDay(365))).analyticsSearchRows, 3);
  assert.deepEqual(await daily(day), []);
  assert.deepEqual(await totals(), [["全部搜索", 9, 3]], "the total counts a reader of several words only once");
  assert.deepEqual(await daily(addDays(day, 1)), [["其他", 1, 1], ["车型", 1, 1]], "the day just inside the window remains");
  assert.equal((await trafficRetention(onDay(365))).analyticsSearchRows, 0);
  assert.ok((await daily(previous)).some(([word, pv, uv]) => word === "原有记录" && pv === 1 && uv === 1));
});

test("restored blank searches are no words and do not block 30-day deletion", async () => {
  const day = "2031-04-02";
  await sql`INSERT INTO analytics_events(id,day,at,hour,kind,visitor,path,target)
    SELECT gen_random_uuid(),${day},${beijingMidnight(day)},0,4,i::text::bytea,'/all',
      CASE WHEN i <= 3 THEN '' WHEN i <= 6 THEN ' ' ELSE '稀有' END FROM generate_series(1,7) i`;
  await trafficRetention(beijingMidnight(addDays(day, 30)));
  assert.equal((await sql`SELECT id FROM analytics_events WHERE day=${day}`).length, 0);
  const rows = await sql`SELECT dim,key,pv,uv FROM analytics_daily WHERE day=${day} AND dim LIKE 'search%' ORDER BY dim`;
  assert.deepEqual(rows.map(r => [r.dim,r.key,r.pv,r.uv]), [["search","稀有",1,1],["search_total","",1,1]]);
});

test("sparse page views cannot block a day rollup or expiry of raw records", async () => {
  const day = "2029-04-09";
  // The schema allows dimensions to be absent, including during restoration.
  await sql`INSERT INTO analytics_events(id,day,at,hour,kind,visitor,path,ref_group)
    VALUES (gen_random_uuid(),${day},${beijingMidnight(day)},0,1,'a','/tools',null),
           (gen_random_uuid(),${day},${beijingMidnight(day)},0,1,'b','/tools','')`;
  await rollupDay(day);
  const count = async () => (await sql`SELECT pv,uv FROM analytics_daily WHERE day=${day} AND dim='total'`)[0];
  assert.deepEqual({ ...await count() }, { pv: 2, uv: 2 });
  await trafficRetention(beijingMidnight(addDays(day, 30)));
  assert.equal((await sql`SELECT id FROM analytics_events WHERE day=${day}`).length, 0);
  assert.deepEqual({ ...await count() }, { pv: 2, uv: 2 });
});

test("MCP HTTP diagnostics preserve hourly counts and discard all message data and unrecognised names", async () => {
  const path = "/api/mcp";
  const now = new Date("2032-06-18T15:59:59Z");
  const midnight = new Date("2032-06-18T16:00:00Z");
  const send = (method: string, statusCode: number, body?: unknown, headers = {}, when = now, url = path) =>
    noteApiAnswer({ method, body, headers: { "x-real-ip": "1.2.3.4", ...headers } } as unknown as FastifyRequest, { statusCode } as FastifyReply, url, when);
  const rpc = (method: string) => ({ jsonrpc: "2.0", method, id: "private-id", params: { name: "private-tool", arguments: { query: "private-query" } } });
  send("GET", 405);
  send("DELETE", 405);
  send("DELETE", 403);
  send("OPTIONS", 204);
  send("POST", 200, rpc("initialize"));
  send("POST", 200, rpc("tools/list"));
  send("POST", 200, rpc("tools/call"));
  send("POST", 200, rpc("tools/call"));
  send("POST", 406, rpc("tools/call"));
  send("POST", 429, rpc("initialize"));
  send("POST", 500, rpc("tools/list"));
  send("POST", 400, rpc("private-method"));
  send("POST", 400, [rpc("tools/call")]);
  send("POST", 413);
  send("POST", 200, rpc("tools/call"), { dnt: "1" });
  send("POST", 200, rpc("tools/call"), { "sec-gpc": "1" });
  send("POST", 200, rpc("tools/call"), { "x-real-ip": "127.0.0.1" });
  await flushTraffic();
  // A historical hourly row has no operation. Never infer it or reclassify 405s in the main totals.
  await sql`INSERT INTO analytics_api_hourly (hour,exit,path,status,client,browser,hits)
    VALUES (date_trunc('hour', ${now}::timestamptz) - interval '1 hour','mcp','/api/mcp','4xx','program','',5)`;
  const report = await apiUsage(1, now);
  assert.equal(report.hits, 19);
  assert.deepEqual(report.exits.map((r) => [r.key, r.pv]), [["mcp", 19]]);
  assert.deepEqual(report.paths.map((r) => [r.key, r.pv]), [[path, 19]]);
  assert.deepEqual(report.statuses.map((r) => [r.key, r.pv]), [["4xx", 12], ["2xx", 5], ["429", 1], ["5xx", 1]]);
  assert.deepEqual(report.mcpToday?.map((r) => [r.operation, r.status, r.hits]), [
    ["GET", "405", 1], ["DELETE", "405", 1], ["DELETE", "4xx", 1], ["OPTIONS", "2xx", 1],
    ["POST 初始化", "2xx", 1], ["POST 列举工具", "2xx", 1], ["POST 调用工具", "2xx", 2],
    ["POST 调用工具", "4xx", 1], ["POST 初始化", "429", 1], ["POST 列举工具", "5xx", 1], ["其他 POST", "4xx", 3],
  ]);
  assert.doesNotMatch(JSON.stringify(report), /private-|1\.2\.3\.4|tools\//);
  assert.doesNotMatch(JSON.stringify(report.mcpToday), /initialize/);
  assert.equal(report.mcp?.accounted, 14);
  assert.equal(report.mcp?.unclassified, 5);
  assert.deepEqual((await apiUsage(7, now)).mcpToday, report.mcpToday);
  assert.deepEqual((await apiUsage(1, midnight)).mcpToday, []);
  send("POST", 404, rpc("tools/list"), {}, midnight, "/api/mcp-not-a-route");
  assert.deepEqual((await apiUsage(1, midnight)).mcpToday, []);
  send("POST", 200, rpc("tools/list"), {}, midnight);
  assert.deepEqual((await apiUsage(1, midnight)).mcpToday, [{ operation: "POST 列举工具", status: "2xx", hits: 1 }]);
  assert.equal(report.mcpToday?.length, 11);
  await flushTraffic();
  const next = await apiUsage(1, midnight);
  assert.equal(next.mcp?.accounted, 1);
  assert.equal(next.mcp?.unclassified, 0, "a lookalike URL cannot inflate MCP traffic");
});

test("MCP records the SDK callback outcome independently of HTTP 200, caller ids and probe traffic", async () => {
  const rpc = (method: string, params: object, extra = {}, suffix = "") => app.inject({
    url: "/api/mcp" + suffix, method: "POST", payload: { jsonrpc: "2.0", id: "same-id", method, params },
    headers: { host: "localhost", "x-real-ip": A_IP, accept: "application/json, text/event-stream", ...extra },
  });
  const latest = { name: MCP_TOOL_NAMES.latest, arguments: { limit: 1 } };
  const results = await Promise.all([
    rpc("tools/call", latest, {}, "?utm_source=glama"),
    rpc("tools/call", { name: MCP_TOOL_NAMES.daily, arguments: { date: "2026-02-31" } }, { referer: "https://mcptry.com/private-ref" }),
    rpc("tools/call", { name: "private-tool", arguments: { q: "private-arg" } }),
    rpc("tools/call", { ...latest, arguments: { limit: 99 } }),
    rpc("tools/call", latest, { "user-agent": "AutoHotReachAudit/1.0" }),
    rpc("tools/call", latest, { "user-agent": "kube-probe/1.1" }),
    rpc("ping", {}, { "user-agent": "MCPtry/1.2" }),
    rpc("tools/list", {}, { referer: "https://github.com" }, "?utm_source=glama"),
    rpc("tools/list", {}, { referer: "https://glama.ai.example.org" }, "?utm_source=github&utm_source=pages"),
    rpc("tools/call", latest, { dnt: "1" }),
    rpc("tools/call", latest, { "sec-gpc": "1" }),
    rpc("tools/call", latest, { "x-real-ip": "127.0.0.1" }),
  ]);
  for (const result of results) assert.equal(result.statusCode, 200, result.body.slice(0, 180));
  assert.match(results[0]!.body, /"structuredContent"/);
  for (const result of results.slice(1, 4)) assert.match(result.body, /"error"|"isError":true/);
  await flushTraffic();
  await rpc("tools/call", latest, {}, "?utm_source=glama");
  await rpc("tools/call", latest, { referer: "https://hujinnan-coder.github.io/autohot" });
  await flushTraffic();
  const { mcp } = await apiUsage(2);
  assert.equal(mcp!.accounted, 11);
  assert.equal(mcp!.unclassified, 0);
  assert.deepEqual(mcp!.rows.map(r => [r.operation, r.outcome, r.tool, r.channel, r.signal, r.hits].join(":")).sort(), [
    "call:success:latest:glama:tag:2", "call:tool_error:daily:mcptry:referrer:1", "call:rejected:none:unknown:unknown:2",
    "call:success:latest:unknown:qa:1", "call:success:latest:unknown:probe:1", "call:success:latest:pages:referrer:1",
    "ping:answered:none:mcptry:agent:1", "discover:answered:none:unknown:conflict:1", "discover:answered:none:unknown:unknown:1",
  ].sort());
  assert.doesNotMatch(JSON.stringify(mcp), /same-id|private-|2026-02-31/);
});

test("channel rollups count first arrivals once, preserve later arrivals, engagement and coverage after sealing", async () => {
  const when = new Date("2033-02-08T02:00:00Z");
  const view = (i: number, more: Record<string, unknown>, n: 1 | 2 | 3 = 1) => pv(uuid(12000 + i), "/daily", n, more);
  const a = view(1, { via: "mcp-glama" });
  assert.equal(say(A_IP, CHROME, [a, a], VISIT_A, when), 1);
  say(B_IP, CHROME, [view(2, { r: "https://github.com/org", via: "glama" })], VISIT_B, when);
  say(A_IP, IPHONE, [view(3, {})], VISIT_A, when);
  say(B_IP, IPHONE, [view(4, { via: "pages" }), { k: "en", id: uuid(12004), p: "/daily", ms: 10000 }], VISIT_B, when);
  say(A_IP, FIREFOX, [view(5, { r: "https://app.glama.ai" })], VISIT_A, when);
  say(B_IP, FIREFOX, [view(6, { via: "mcp" })], VISIT_B, when);
  const later = new Date(when.getTime() + 1000);
  say(A_IP, CHROME, [view(7, { r: "https://mcptry.com" }), ...[1, 2].map(() => ({ k: "ob", id: a.id, p: "/daily", u: LINK }))], VISIT_E, later);
  say(A_IP, IPHONE, [view(8, { via: "mcp-glama" })], VISIT_A, later);
  say(A_IP, FIREFOX, [pv(uuid(12009), "/hot", 2)], VISIT_E, later);
  say(B_IP, FIREFOX, [view(10, { via: "github" }, 2), view(11, { r: "https://github.com" }, 3),
    view(12, { r: "https://mcptry.com.evil.example", via: "private-value" }), view(13, { r: "https://github.com", restored: true })], VISIT_B, later);
  await flushTraffic();
  await rollupDay(beijingDate(when));
  const { mcp } = await apiUsage(2, when);
  assert.equal(mcp!.landingDays, 1);
  assert.deepEqual(mcp!.landings.map(r => [r.channel, r.signal, r.pv, r.first, r.engaged, r.outbound].join(":")).sort(), [
    "glama:mcp:2:1:1:1", "github:conflict:1:1:0:0", "mcptry:referrer:1:0:0:0", "pages:tag:1:1:1:0", "glama:referrer:1:1:1:0", "mcp:mcp:1:1:0:0",
  ].sort());
  await rollupDay(beijingDate(when));
  await trafficRetention(new Date("2033-04-18T02:00:00Z"));
  assert.deepEqual((await apiUsage(2, when)).mcp, mcp);
});

test("a real disconnect during a running module tool survives a failed flush without creating an HTTP response", { timeout: 12000 }, async () => {
  const start = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  installModules([traffic, { name: "fixture", on: { exitServed: (_, __, reply) => {
    reply?.raw.once("close", () => closed.resolve());
  } }, agent: { abilities: [{
    path: "/slow", title: "test", ask: "test", answer: async () => "", etagPrefix: "slow", cacheControl: "no-store",
    mcp: { tool: "slow", use: "for tests", description: "test", input: z.strictObject({}), run: async () => {
      start.resolve();
      await release.promise;
      return { text: "done", structured: {} };
    } },
  }] } }]);
  const local = await buildApp();
  try {
    const before = await apiUsage(2);
    const base = await local.listen({ host: "127.0.0.1", port: 0 });
    const run = async () => {
      const cancel = new AbortController();
      const result = fetch(base + "/api/mcp?utm_source=github", {
        method: "POST", signal: cancel.signal,
        headers: { "x-real-ip": A_IP, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: mcpToolName("slow"), arguments: {} } }),
      });
      await start.promise;
      cancel.abort();
      await assert.rejects(result, { name: "AbortError" });
      await closed.promise;
    };
    await run();
    await sql`ALTER TABLE analytics_api_hourly ADD CONSTRAINT interrupt_fail CHECK (status <> 'aborted')`;
    try {
      await flushTraffic();
      assert.deepEqual((await apiUsage(2)).mcp?.interrupted, []);
    } finally {
      await sql`ALTER TABLE analytics_api_hourly DROP CONSTRAINT interrupt_fail`;
    }
    release.resolve();
    await flushTraffic();
    const result = await apiUsage(2);
    assert.equal(result.hits, before.hits);
    assert.deepEqual(result.statuses, before.statuses);
    assert.deepEqual(result.mcp?.rows, before.mcp?.rows);
    assert.deepEqual(result.mcp?.interrupted, [{ operation: "call", tool: "module", outcome: "unfinished", channel: "github", signal: "tag", hits: 1 }]);
  } finally {
    release.resolve();
    await local.close();
    installModules([traffic]);
  }
});

test("a suppressed referrer keeps only a diagnostic channel, never a page view or an active reader", async () => {
  const when = new Date("2034-02-08T02:00:00Z");
  const day = beijingDate(when);
  const linux = CHROME.replace("Windows NT 10.0; Win64; x64", "X11; Linux x86_64");
  const first = (i: number, via: string, n: 1 | 2 | 3 = 1) => pv(uuid(13000 + i), "/hot", n, { l: "en-US", via });
  const a = first(1, "glama");
  const b = first(2, "mcp-glama");
  assert.equal(say(A_IP, linux, [a, a, b, first(3, "private-tag"), first(4, "github", 3),
    { ...first(5, "mcptry"), restored: true }, { ...first(6, "pages"), via: ["glama"] }], VISIT_A, when), 2);
  assert.equal(say(A_IP, "Googlebot/2.1", [first(7, "mcp")], VISIT_A, when), 0);
  say(A_IP, linux, [
    { k: "en", id: a.id, p: "/hot", ms: 9999 }, { k: "en", id: a.id, p: "/daily", ms: 11000 },
    { k: "en", id: b.id, p: "/hot", ms: 10000 }, { k: "en", id: b.id, p: "/hot", ms: 11000 },
    ...[1, 2].map(() => ({ k: "ob", id: b.id, p: "/hot", u: LINK })),
  ], VISIT_A, when);
  await rollupDay(day);
  const rows = await sql`SELECT * FROM analytics_events WHERE day = ${day} AND kind = 5`;
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.visitor.length, 0);
    assert.equal(row.id, row.nav);
    assert.deepEqual([row.browser, row.lang, row.country, row.city, row.screen], [null, null, null, null, null]);
  }
  assert.equal(await activeReaders(15, when), 0);
  assert.deepEqual((await browsers(1, when)).active, []);
  const { mcp } = await apiUsage(1, when);
  assert.deepEqual(mcp!.landings, []);
  assert.equal(mcp!.landingDays, 0);
  assert.deepEqual(mcp!.visits, [
    { channel: "glama", signal: "mcp", filtered: true, arrivals: 1, tenSeconds: 1, continued: 0, outbound: 1 },
    { channel: "glama", signal: "tag", filtered: true, arrivals: 1, tenSeconds: 0, continued: 0, outbound: 0 },
  ]);
  const [total] = await sql`SELECT pv, uv, sessions FROM analytics_daily WHERE day = ${day} AND dim = 'total'`;
  assert.deepEqual([total!.pv, total!.uv, total!.sessions], [0, 0, 0]);
  await rollupDay(day);
  assert.deepEqual((await apiUsage(1, when)).mcp, mcp);
  await trafficRetention(new Date("2034-04-18T02:00:00Z"));
  assert.equal((await sql`SELECT 1 FROM analytics_events WHERE day = ${day}`).length, 0);
  assert.deepEqual((await apiUsage(1, when)).mcp, mcp);
});

test("only the next internal page in the same visit credits a channel, independently of reader-day attribution", async () => {
  const when = new Date("2035-01-01T02:00:00Z");
  const linux = CHROME.replace("Windows NT 10.0; Win64; x64", "X11; Linux x86_64");
  const page = (i: number, seconds: number, path: string, via: string | null, visit = VISIT_A, ua = linux) =>
    say(A_IP, ua, [pv(uuid(14000 + i), path, via ? 1 : 2, { l: "en-US", via })], visit, new Date(+when + seconds * 1000));
  page(0, 0, "/daily", null);
  page(1, 1, "/hot", "glama");
  page(2, 2, "/daily", null, VISIT_B);
  page(3, 3, "/hot", "mcp-glama");
  page(4, 4, "/daily", null);
  page(5, 5, "/hot", "pages");
  page(6, 6, "/hot", null);
  page(7, 7, "/hot", "github");
  page(8, 1808, "/daily", null);
  page(9, 1810, "/hot", "mcptry", VISIT_E, CHROME);
  page(10, 1811, "/daily", null, VISIT_E, CHROME);
  await rollupDay(beijingDate(when));
  const { mcp } = await apiUsage(1, when);
  assert.deepEqual(mcp!.visits!.map(v => [v.channel, v.signal, v.filtered, v.continued].join(":")).sort(), [
    "github:tag:true:0", "glama:mcp:true:1", "glama:tag:true:0", "mcptry:tag:false:1", "pages:tag:true:0",
  ]);
  assert.deepEqual(mcp!.landings.map(v => v.channel), ["mcptry"]);
  assert.equal(await activeReaders(5, new Date(+when + 1812000)), 2);
});
