// What the back office asks about the site's traffic. A day's counts (analytics_daily) answer everything but the
// last few minutes, which are read from the reports themselves. A day still growing is counted again when it is
// asked for (at most every half minute), so what the page shows is never more than that behind.
import { addDays, beijingDate, beijingMidnight, beijingTime } from "@aihot/contracts/time";
import { sql } from "@aihot/backend/db";
import { findTopic } from "@aihot/backend/publication/topics";
import { activeReaders, activeReports, mcpToday, NAV_KIND, RAW_DAYS, recentMinutes, rollupDay, SEARCH_DAYS, trafficHealth } from "./collect.ts";
import { AI_LABELS, APP_LABELS, BROWSER_LABELS, CLIENT_LABELS, DEVICE_LABELS, EXIT_LABELS, OS_LABELS, PAGE_TYPES, REF_LABELS, classifyPath, languageLabel, refHostLabel, type RefGroup } from "./classify.ts";
import { geoLoaded } from "./geo.ts";
import type { TrafficApi, TrafficAudience, TrafficBrowsers, TrafficOverview, TrafficPages, TrafficRow, TrafficSources, TrafficStatus, TrafficTotals } from "../types.ts";

const FRESH_MS = 30_000;
const TOP = 100;
const counted = new Map<string, number>();
const counting = new Map<string, Promise<number>>();

/** Counts the day again when its counts are older than half a minute — once, however many reads ask for the day
 *  at the same time — and says when its counts were last made. */
async function fresh(day: string, now: Date): Promise<number> {
  const last = counted.get(day) ?? 0;
  if (now.getTime() - last <= FRESH_MS) return last;
  let job = counting.get(day);
  if (!job) {
    job = rollupDay(day).then(() => { const made = now.getTime(); counted.set(day, made); return made; }).finally(() => { counting.delete(day); });
    counting.set(day, job);
  }
  return job;
}

interface Counted { key: string; pv: number; uv: number; sessions: number; bounced: number; duration_ms: number; dwell_ms: number; dwell_n: number; outbound: number }

const row = (r: Counted): TrafficRow => ({ key: r.key, label: r.key, pv: r.pv, uv: r.uv, sessions: r.sessions, bounced: r.bounced, durationMs: r.duration_ms, dwellMs: r.dwell_ms, dwellN: r.dwell_n, outbound: r.outbound });
const empty = (key: string): TrafficRow => ({ key, label: key, pv: 0, uv: 0, sessions: 0, bounced: 0, durationMs: 0, dwellMs: 0, dwellN: 0, outbound: 0 });
const totals = (r: TrafficRow): TrafficTotals => ({ pv: r.pv, uv: r.uv, sessions: r.sessions, bounced: r.bounced, durationMs: r.durationMs });

/** A day's counts in the dimensions asked for, read in one statement: they are one count of the day, whatever
 *  another process may be counting at the same time. Each list is most page views first. */
async function dayCount(day: string, dims: readonly string[]): Promise<Map<string, TrafficRow[]>> {
  const rows = await sql<(Counted & { dim: string })[]>`
    SELECT dim, key, pv, uv, sessions, bounced, duration_ms::float8 AS duration_ms, dwell_ms::float8 AS dwell_ms, dwell_n, outbound
    FROM analytics_daily WHERE day = ${day} AND dim = ANY(${dims as never}) ORDER BY dim, pv DESC, key`;
  const by = new Map<string, TrafficRow[]>();
  for (const r of rows) {
    const list = by.get(r.dim);
    if (list) list.push(row(r));
    else by.set(r.dim, [row(r)]);
  }
  return by;
}

/** One day, one thing counted: its rows, most page views first. */
const dayRows = async (day: string, dim: string): Promise<TrafficRow[]> => (await dayCount(day, [dim])).get(dim) ?? [];

/** A range's most read, most come from, most searched or most read from: each day's counts summed, so its readers are an upper bound. */
async function rangeRows(from: string, to: string, dim: string, by: "pv" | "uv" | "sessions"): Promise<(Counted & { total: number })[]> {
  // The map needs every province. Bound high-cardinality lists after computing their full denominator.
  return sql<(Counted & { total: number })[]>`
    SELECT key, sum(sum(uv)) OVER ()::float8 AS total, sum(pv)::int AS pv, sum(uv)::int AS uv, sum(sessions)::int AS sessions, 0::int AS bounced, 0::float8 AS duration_ms,
           coalesce(sum(dwell_ms), 0)::float8 AS dwell_ms, 0::int AS dwell_n, coalesce(sum(outbound), 0)::int AS outbound
    FROM analytics_daily WHERE dim = ${dim} AND day >= ${from} AND day <= ${to} GROUP BY key
    ORDER BY sum(${sql.unsafe(by)}) DESC, key ${dim === "region" ? sql`` : sql`LIMIT 12`}`;
}

/** What an address on the site is called: a report's or an event's own title, a topic's name, else the page's kind. */
async function named(rows: TrafficRow[]): Promise<TrafficRow[]> {
  const items: string[] = [];
  const stories: string[] = [];
  for (const r of rows) {
    const type = classifyPath(r.key)?.type;
    if (type === "item" || type === "item_original") items.push(r.key.split("/")[2]!);
    else if (type === "story") stories.push(r.key.split("/")[2]!);
  }
  const [titles, names] = await Promise.all([
    items.length ? sql<{ id: string; title: string }[]>`SELECT article_id AS id, title FROM publications WHERE article_id = ANY(${items})` : [],
    stories.length ? sql<{ id: string; title: string }[]>`SELECT public_id::text AS id, title FROM stories WHERE public_id::text = ANY(${stories})` : [],
  ]);
  const itemTitle = new Map(titles.map((r) => [r.id, r.title]));
  const storyTitle = new Map(names.map((r) => [r.id, r.title]));
  return rows.map((r) => {
    const type = classifyPath(r.key)?.type;
    const id = r.key.split("/")[2] ?? "";
    if (type === "item" || type === "item_original") {
      const title = itemTitle.get(id);
      return { ...r, label: title ? (type === "item_original" ? `${title}（原文）` : title) : `${PAGE_TYPES[type]} ${id.slice(0, 8)}` };
    }
    if (type === "story") return { ...r, label: storyTitle.get(id) ?? `${PAGE_TYPES.story} ${id.slice(-8)}` };
    if (type === "daily" || type === "weekly" || type === "monthly") return { ...r, label: r.key === "/daily/archive" ? "日报归档" : `${PAGE_TYPES[type]} ${r.key.split("/")[2] ?? ""}`.trim() };
    if (type === "topic") return { ...r, label: findTopic(id)?.name ?? `${PAGE_TYPES.topic} ${id}` };
    return { ...r, label: PAGE_TYPES[type ?? ""] ?? r.key };
  });
}

const labeled = (rows: TrafficRow[], labels: Readonly<Record<string, string>>) => rows.map((r) => ({ ...r, label: r.key ? (labels[r.key] ?? r.key) : "未知" }));

const COUNTRY_LABELS: Readonly<Record<string, string>> = {
  CN: "中国", US: "美国", JP: "日本", KR: "韩国", SG: "新加坡", DE: "德国", GB: "英国", FR: "法国", AU: "澳大利亚", CA: "加拿大", IN: "印度", RU: "俄罗斯",
  NL: "荷兰", IE: "爱尔兰", SE: "瑞典", FI: "芬兰", CH: "瑞士", PL: "波兰", UA: "乌克兰", IT: "意大利", ES: "西班牙", TR: "土耳其", VN: "越南", TH: "泰国",
  MY: "马来西亚", PH: "菲律宾", ID: "印度尼西亚", TW: "台湾", MO: "澳门", BR: "巴西", AE: "阿联酋", ZA: "南非", MX: "墨西哥", NZ: "新西兰", LU: "卢森堡",
};

/** The first day with anything counted, in one read. */
async function firstDay(): Promise<string | null> {
  const [first] = await sql<{ first: string | null }[]>`SELECT to_char(min(day), 'YYYY-MM-DD') AS first FROM analytics_daily WHERE dim = 'total' AND pv > 0`;
  return first?.first ?? null;
}

/** A range's read page views: those that reported time on the page, each day's own count summed. */
async function readViews(from: string, to: string): Promise<number> {
  const [r] = await sql<{ pv: number }[]>`SELECT coalesce(sum(pv), 0)::int AS pv FROM analytics_daily WHERE dim = 'engaged' AND day >= ${from} AND day <= ${to}`;
  return r!.pv;
}

export async function overview(days: number, now = new Date()): Promise<TrafficOverview> {
  const to = beijingDate(now);
  const from = addDays(to, -(days - 1));
  const updated = await fresh(to, now);
  const [current, previous, opens, first, hourRows, minutes, five, fifteen, read, came, searched, regions, cities, networks, readNow, readBefore] = await Promise.all([
    daySeries(from, to), daySeries(addDays(from, -days), addDays(from, -1)),
    sql<{ key: string; pv: number }[]>`SELECT key, sum(pv)::int AS pv FROM analytics_daily WHERE dim = 'nav' AND day >= ${from} AND day <= ${to} GROUP BY key`,
    firstDay(), dayRows(to, "hour"), recentMinutes(60, now), activeReaders(5, now), activeReaders(15, now),
    rangeRows(from, to, "page", "pv"), rangeRows(from, to, "ref", "sessions"), rangeRows(from, to, "search", "pv"),
    rangeRows(from, to, "region", "uv"), rangeRows(from, to, "city", "uv"), rangeRows(from, to, "isp", "uv"),
    readViews(from, to), readViews(addDays(from, -days), addDays(from, -1)),
  ]);
  const open = (kind: number) => opens.find((r) => r.key === String(kind))?.pv ?? 0;
  return {
    from, to, days, totals: totals(summed(current)), previous: totals(summed(previous)),
    read: { current: readNow, previous: readBefore },
    opens: { load: open(NAV_KIND.load), spa: open(NAV_KIND.spa), reload: open(NAV_KIND.reload) },
    series: Array.from({ length: days }, (_, i) => addDays(from, i)).map((day) => {
      const found = current.find((r) => r.key === day);
      return { day, ...(found ? totals(found) : totals(empty(day))) };
    }),
    hours: hourRows.map((r) => ({ hour: Number(r.key), pv: r.pv, uv: r.uv })).sort((x, y) => x.hour - y.hour),
    minutes: minutes.map((m) => ({ at: m.at.toISOString(), pv: m.pv, uv: m.uv })),
    active: { five, fifteen },
    // The range's own most read pages, where its visits came from and what was searched.
    top: await named(read.map(row)),
    sources: labeled(came.map(row), REF_LABELS),
    search: searched.map(row),
    places: {
      regions: labeled(regions.map(row), {}), cities: labeled(cities.map(row), {}), networks: labeled(networks.map(row), {}),
      totals: { regions: regions[0]?.total ?? 0, cities: cities[0]?.total ?? 0, networks: networks[0]?.total ?? 0 },
    },
    firstDay: first,
    updated: beijingTime(updated),
    now: now.toISOString(),
  };
}

/** Each day's own totals in a range. */
async function daySeries(from: string, to: string): Promise<TrafficRow[]> {
  const rows = await sql<Counted[]>`
    SELECT to_char(day, 'YYYY-MM-DD') AS key, pv, uv, sessions, bounced, duration_ms::float8 AS duration_ms, 0::float8 AS dwell_ms, 0 AS dwell_n, 0 AS outbound
    FROM analytics_daily WHERE dim = 'total' AND day >= ${from} AND day <= ${to} ORDER BY day`;
  return rows.map(row);
}

function summed(rows: TrafficRow[]): TrafficRow {
  return rows.reduce((sum, r) => ({ ...sum, pv: sum.pv + r.pv, uv: sum.uv + r.uv, sessions: sum.sessions + r.sessions, bounced: sum.bounced + r.bounced, durationMs: sum.durationMs + r.durationMs }), empty(""));
}

export async function pages(date: string, page: string | null, now = new Date()): Promise<TrafficPages> {
  await fresh(date, now);
  // One count of the day for all of it: the pages, their types (each its own readers, not a page's added up), and
  // what each is a share of. A day whose reports are gone still has its counts: the share is read from them.
  const count = await dayCount(date, ["total", "page", "type", "outbound", ...(page ? ["page_ref"] : [])]);
  return {
    date,
    total: count.get("total")?.[0]?.pv ?? 0,
    types: (count.get("type") ?? []).map((r) => ({ ...r, label: PAGE_TYPES[r.key] ?? r.key })),
    pages: await named((count.get("page") ?? []).filter((r) => !page || r.key === page).slice(0, TOP)),
    outbound: (count.get("outbound") ?? []).slice(0, TOP).map((r) => ({ ...r, label: r.key.replace(/^https?:\/\//, "") })),
    page,
    refs: (count.get("page_ref") ?? []).filter((r) => r.key.startsWith(`${page}\t`)).map((r) => ({ ...r, key: r.key.slice(page!.length + 1), label: REF_LABELS[r.key.slice(page!.length + 1) as RefGroup] ?? r.key })),
  };
}

export async function sources(date: string, now = new Date()): Promise<TrafficSources> {
  await fresh(date, now);
  const count = await dayCount(date, ["ref", "page_ref", "host", "entry", "search", "search_total"]);
  const search = count.get("search") ?? [];
  const total = count.get("search_total")?.[0];
  // New days have distinct-reader totals. Hide expired terms even while daily maintenance is pending.
  const totalsOnly = total && (!search.length || date < addDays(beijingDate(now), 1 - SEARCH_DAYS));
  // Where page views came from, every page together: a reader behind several pages is not one reader here, so
  // only views are added up.
  const views = new Map<string, number>();
  for (const r of count.get("page_ref") ?? []) {
    const group = r.key.slice(r.key.indexOf("\t") + 1);
    if (group) views.set(group, (views.get(group) ?? 0) + r.pv);
  }
  return {
    date,
    groups: labeled(count.get("ref") ?? [], REF_LABELS),
    views: [...views].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).map(([key, pv]) => ({ ...empty(key), label: REF_LABELS[key as RefGroup] ?? key, pv })),
    hosts: (count.get("host") ?? []).map((r) => ({ ...r, label: refHostLabel(r.key) })),
    entries: await named((count.get("entry") ?? []).slice(0, TOP)),
    search: totalsOnly ? [{ ...total, label: "全部搜索" }] : search.slice(0, TOP),
  };
}

export async function audience(date: string, now = new Date()): Promise<TrafficAudience> {
  await fresh(date, now);
  const count = await dayCount(date, ["device", "browser", "browser_version", "os", "app", "lang", "screen", "country", "region", "city", "isp"]);
  const at = (dim: string): TrafficRow[] => count.get(dim) ?? [];
  return {
    date,
    devices: labeled(at("device"), DEVICE_LABELS),
    browsers: labeled(at("browser"), BROWSER_LABELS),
    versions: at("browser_version").map((r) => {
      const cut = r.key.lastIndexOf(" ");
      const name = BROWSER_LABELS[r.key.slice(0, cut)] ?? r.key;
      return { ...r, label: r.key.slice(cut + 1) ? `${name} ${r.key.slice(cut + 1)}` : name };
    }).slice(0, TOP),
    systems: labeled(at("os"), OS_LABELS),
    apps: at("app").filter((r) => r.key !== "").map((r) => ({ ...r, label: APP_LABELS[r.key] ?? r.key })).slice(0, TOP),
    languages: at("lang").map((r) => ({ ...r, label: r.key ? languageLabel(r.key) : "未知" })), screens: labeled(at("screen"), { "<360": "不到 360", "≥1920": "1920 及以上" }),
    countries: labeled(at("country"), COUNTRY_LABELS), regions: labeled(at("region"), {}), cities: labeled(at("city"), {}), networks: labeled(at("isp"), {}),
  };
}

/** Browser totals come from the daily browser rows, never the overlapping version or app counts. */
export async function browsers(days: number, now = new Date()): Promise<TrafficBrowsers> {
  const to = beijingDate(now);
  const from = addDays(to, 1 - days);
  const updated = await fresh(to, now);
  const [rows, active] = await Promise.all([
    sql<{ dim: string; key: string; stamp: string; pv: number; uv: number }[]>`
      SELECT dim, key, CASE WHEN dim IN ('browser', 'total') THEN to_char(day, 'YYYY-MM-DD') ELSE '' END AS stamp,
             sum(pv)::int AS pv, sum(uv)::int AS uv
      FROM analytics_daily WHERE day BETWEEN ${from} AND ${to} AND dim IN ('browser', 'browser_version', 'app', 'total')
      GROUP BY 1, 2, 3 ORDER BY stamp, pv DESC, key`,
    sql<{ key: string; uv: number }[]>`
      SELECT browser AS key, count(DISTINCT visitor)::int AS uv ${activeReports(15, now)}
      GROUP BY browser ORDER BY uv DESC, browser`,
  ]);
  const byBrowser = new Map<string, TrafficBrowsers["browsers"][number]>();
  const versions: TrafficBrowsers["versions"] = [];
  const apps: TrafficBrowsers["apps"] = [];
  const countedDays: string[] = [];
  for (const { dim, key, stamp, pv, uv } of rows) {
    if (dim === "total") countedDays.push(stamp);
    if (dim === "browser") {
      const entry: TrafficBrowsers["browsers"][number] = byBrowser.get(key) ?? { key, label: BROWSER_LABELS[key] ?? key, pv: 0, uv: 0, daily: [] };
      entry.daily.push({ day: stamp, pv, uv });
      entry.pv += pv;
      entry.uv += uv;
      byBrowser.set(key, entry);
    }
    if (dim === "browser_version") {
      const [browser = "", version] = key.split(" ");
      versions.push({ key, browser: browser, label: `${BROWSER_LABELS[browser] ?? browser} ${version || "版本未知"}`, pv });
    }
    if (dim === "app" && key) apps.push({ key, label: APP_LABELS[key] ?? key, pv });
  }
  return {
    from, to, updated: beijingTime(updated), days: countedDays,
    browsers: [...byBrowser.values()].sort((a, b) => b.pv - a.pv || a.key.localeCompare(b.key)),
    versions, apps,
    active: active.map(({ key, uv }) => ({ key, label: BROWSER_LABELS[key] ?? key, uv })),
  };
}

export async function apiUsage(days: number, now = new Date()): Promise<TrafficApi> {
  const to = beijingDate(now);
  const from = addDays(to, -(days - 1));
  const start = beijingMidnight(from);
  const end = beijingMidnight(addDays(to, 1));
  const range = sql`hour >= ${start} AND hour < ${end}`;
  const between = sql`${range} AND hits > 0`;
  const [summary, clientRows, statusRows, pathRows, pairRows, hourRows] = await Promise.all([
    // Read the MCP denominator and breakdown in one snapshot, including during a concurrent flush.
    sql<{ kind: string; key: string; hits: number; firsts: number; engaged: number; outbound: number }[]>`
      SELECT 'exit' AS kind, exit AS key, sum(hits)::int AS hits, 0 AS firsts, 0 AS engaged, 0 AS outbound
      FROM analytics_api_hourly WHERE ${between} GROUP BY exit
      UNION ALL
      SELECT CASE WHEN status = 'aborted' THEN 'interrupted' ELSE 'mcp' END, r.key, sum(r.value::int)::int, 0, 0, 0
      FROM analytics_api_hourly CROSS JOIN LATERAL jsonb_each_text(mcp_counts) r
      WHERE ${range} AND exit = 'mcp' AND mcp_counts IS NOT NULL GROUP BY 1, r.key
      UNION ALL
      SELECT 'landing', key, CASE WHEN key = 'coverage' THEN count(*) ELSE sum(pv) END::int,
             coalesce(sum(uv) FILTER (WHERE dim = 'distribution'), 0)::int,
             coalesce(sum(uv) FILTER (WHERE dim = 'distribution_engaged'), 0)::int, sum(outbound)::int
      FROM analytics_daily WHERE day BETWEEN ${from} AND ${to} AND dim IN ('distribution','distribution_engaged')
      GROUP BY key
      UNION ALL
      SELECT dim, key, sum(pv)::int, sum(dwell_n)::int, sum(sessions)::int, sum(outbound)::int
      FROM analytics_daily WHERE day BETWEEN ${from} AND ${to} AND dim IN ('distribution_visit','distribution_filtered')
      GROUP BY dim, key ORDER BY 3 DESC, 2, 1`,
    sql<{ key: string; hits: number }[]>`
      SELECT client AS key, sum(hits)::int AS hits FROM analytics_api_hourly WHERE ${between} GROUP BY client ORDER BY 2 DESC, 1`,
    // Keep the historical 5xx total. Old rows have no detail and cannot be assigned to either cause.
    sql<{ key: string; hits: number; failed: number; busy: number }[]>`
      SELECT CASE WHEN status IN ('502','503') THEN '5xx' ELSE status END AS key, sum(hits)::int AS hits,
             coalesce(sum(hits) FILTER (WHERE exit = 'media' AND status = '502'), 0)::int AS failed,
             coalesce(sum(hits) FILTER (WHERE exit = 'media' AND status = '503'), 0)::int AS busy
      FROM analytics_api_hourly WHERE ${between} GROUP BY 1 ORDER BY 2 DESC, 1`,
    sql<{ exit: string; path: string; hits: number }[]>`
      SELECT exit, path, sum(hits)::int AS hits FROM analytics_api_hourly WHERE ${between} GROUP BY 1, 2 ORDER BY 3 DESC, 1, 2 LIMIT 120`,
    sql<{ exit: string; client: string; browser: string; hits: number }[]>`
      SELECT exit, client, browser, sum(hits)::int AS hits FROM analytics_api_hourly WHERE ${between} AND client <> 'browser' GROUP BY 1, 2, 3 ORDER BY 4 DESC, 1, 2, 3 LIMIT 60`,
    sql<{ hour: Date; hits: number }[]>`SELECT hour, sum(hits)::int AS hits FROM analytics_api_hourly WHERE ${between} GROUP BY 1 ORDER BY 1`,
  ]);
  const exitRows = summary.filter(r => r.kind === "exit");
  const details = (kind: "mcp" | "interrupted") => summary.filter(r => r.kind === kind).map(({ key, hits }) => {
    const [operation, outcome, tool, channel, signal] = key.split(":") as [string, string, string, string, string];
    return { operation, outcome, tool, channel, signal, hits };
  });
  const rows = details("mcp");
  const accounted = rows.reduce((n, r) => n + r.hits, 0);
  const unclassified = (exitRows.find(r => r.key === "mcp")?.hits ?? 0) - accounted;
  const landingDays = summary.find(r => r.kind === "landing" && r.key === "coverage")?.hits ?? 0;
  const landings = summary.filter(r => r.kind === "landing" && r.key !== "coverage").map(r => {
    const [channel, signal] = r.key.split(":") as [string, string];
    return { channel, signal, pv: r.hits, first: r.firsts, engaged: r.engaged, outbound: r.outbound };
  });
  const visits = summary.filter(r => r.kind === "distribution_visit" || r.kind === "distribution_filtered").map(r => {
    const [channel, signal] = r.key.split(":") as [string, string];
    return { channel, signal, filtered: r.kind === "distribution_filtered", arrivals: r.hits, tenSeconds: r.firsts, continued: r.engaged, outbound: r.outbound };
  });
  const hit = (key: string, hits: number, text: string): TrafficRow => ({ ...empty(key), label: text, pv: hits });
  // Hours are folded into Beijing days here, not in SQL: the range may be one day or a season.
  const perDay = new Map<string, number>();
  const errors = statusRows.find((r) => r.key === "5xx");
  for (const hour of hourRows) perDay.set(beijingDate(hour.hour), (perDay.get(beijingDate(hour.hour)) ?? 0) + hour.hits);
  return {
    from, to,
    hits: exitRows.reduce((n, r) => n + r.hits, 0),
    exits: exitRows.map((r) => hit(r.key, r.hits, EXIT_LABELS[r.key] ?? r.key)),
    clients: clientRows.map((r) => hit(r.key, r.hits, CLIENT_LABELS[r.key] ?? r.key)),
    statuses: statusRows.map((r) => hit(r.key, r.hits, r.key)),
    mcpToday: mcpToday(to),
    mcp: { days, accounted, unclassified, rows, interrupted: details("interrupted"), landings, visits, landingDays },
    mediaErrors: { failed: errors?.failed ?? 0, busy: errors?.busy ?? 0 },
    paths: pathRows.map((r) => ({ ...hit(r.path, r.hits, r.path), exit: r.exit, exitLabel: EXIT_LABELS[r.exit] ?? r.exit })),
    byExit: pairRows.map((r) => ({ exit: r.exit, exitLabel: EXIT_LABELS[r.exit] ?? r.exit, client: r.client === "ai" ? `AI · ${AI_LABELS[r.browser] ?? r.browser}` : (CLIENT_LABELS[r.client] ?? r.client), hits: r.hits })),
    series: days <= 2 ? hourRows.map((r) => ({ at: r.hour.toISOString(), hits: r.hits })) : [...perDay].map(([at, hits]) => ({ at, hits })).sort((a, b) => (a.at < b.at ? -1 : 1)),
  };
}

export async function status(): Promise<TrafficStatus> {
  return { ...trafficHealth(), firstDay: await firstDay(), geo: geoLoaded(), rawDays: RAW_DAYS };
}
