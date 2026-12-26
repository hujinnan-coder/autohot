// What readers do on the site, as the site's own pages report it and as the api answers. A page is kept by a CDN,
// so the origin never sees a reader's request for one: the page itself says it was opened (web/tracker.js posts to
// /api/site/track), and that is what a page view is. Reports wait in memory and are written together.
// Every check of a report is here: a program is not a reader, an address the site does not serve is not a page,
// and one page view counts once however often its report arrives.
import { randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { redactContacts } from "@aihot/backend/lib/privacy";
import { z } from "zod";
import { clientIp } from "@aihot/api/http/respond";
import { limited } from "@aihot/api/routes/ingest";
import { addDays, BEIJING_TIMEZONE, beijingDate, beijingTime } from "@aihot/contracts/time";
import { sql } from "@aihot/backend/db";
import { agentOf, aiProduct, classifyApi, classifyPath, classifyReferrer, clientClass, fetcherPage, statusClass, type Agent } from "./classify.ts";
import { isVisitor, networkAddress, placeOf } from "./geo.ts";
import { addressKey, navId, sessionId, visitorId } from "./visitor.ts";

export const KIND = { pageview: 1, engage: 2, outbound: 3, search: 4 } as const;
/** load: a document opened; spa: the router moved to another page; reload: the same document opened again. */
export const NAV_KIND = { load: 1, spa: 2, reload: 3 } as const;
/** The longest one page view, or one visit, is taken to last: a tab left open overnight is not reading time. */
export const MAX_MS = 4 * 3600_000;
/** Raw reports are kept this long (the privacy notice says 30 days; backups leave them out), then only the day's
 *  counts remain. The api's own counts are already small and stay longer. */
export const RAW_DAYS = 30;
export const API_DAYS = 400;
export const SEARCH_DAYS = 365;
// The first full Beijing day after this migration starts the new policy. Never rewrite legacy words on expiry.
const SEARCH_MIGRATION = "0224_analytics_daily_search_expiry_idx.sql";
function searchMigrationDay() {
  return sql`(SELECT (applied_at AT TIME ZONE ${BEIJING_TIMEZONE})::date FROM schema_migrations WHERE name = ${SEARCH_MIGRATION})`;
}

/** One address may send this many reports a minute; a reader sends a handful. */
const REPORTS_PER_MINUTE = 240;
const BUFFER_ROWS = 20_000;
const FLUSH_MS = 2_000;
const API_FLUSH_MS = 30_000;
const SEEN_MAX = 50_000;
const SEEN_MS = 30 * 60_000;

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const PATH = z.string().min(1).max(200);
const report = z.discriminatedUnion("k", [
  // A page view: its own id, how it was opened, where the reader came from and how they read.
  z.object({
    k: z.literal("pv"), p: PATH, id: UUID, n: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    r: z.string().max(500).optional(), w: z.number().int().min(0).max(20_000).optional(), l: z.string().max(16).optional(),
  }),
  z.object({ k: z.literal("en"), id: UUID, p: PATH, ms: z.number().int().min(0).max(MAX_MS) }),
  z.object({ k: z.literal("ob"), id: UUID, p: PATH, u: z.string().min(8).max(600) }),
  z.object({ k: z.literal("q"), id: UUID, q: z.string().min(1).max(120).refine(q => [...q].length <= 60) }),
]);
const payload = z.object({ v: z.literal(1), s: z.string().regex(/^[0-9a-f]{32}$/).optional(), e: z.array(z.unknown()).max(20) });
/** What a search is counted as: a row of its own, on the search page's address. */
const SEARCH_PAGE = { path: "/all", type: "search" } as const;

/** The width a page is read at, in the steps phone and desktop screens come in. */
export function screenBucket(width: number): string {
  const steps: ReadonlyArray<readonly [number, string]> = [[359, "<360"], [389, "360–389"], [429, "390–429"], [479, "430–479"], [767, "480–767"], [1023, "768–1023"], [1279, "1024–1279"], [1439, "1280–1439"], [1919, "1440–1919"]];
  return steps.find(([max]) => width <= max)?.[1] ?? "≥1920";
}

/** The reader's language as its first tag and region say ("en-us"), or nothing. Browsers name Chinese by country
 *  (CN, TW, HK…); what a Chinese site asks is which script it is read in, so that is what is kept. */
export function languageTag(language: string | undefined): string | null {
  const match = /^([a-z]{2,3})(?:-([a-z0-9]{2,8}))?$/i.exec((language ?? "").trim());
  if (!match) return null;
  const base = match[1]!.toLowerCase();
  const region = match[2]?.toLowerCase();
  if (base === "zh") return region === "tw" || region === "hk" || region === "mo" || region === "hant" ? "zh-hant" : "zh-hans";
  return region ? `${base}-${region}` : base;
}

/** With half a character (a surrogate on its own, what cutting a word to its length can leave) turned into a
 *  space: the database refuses text that has one, and would take the whole batch down with it. */
function wellFormed(text: string): string {
  return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, " ");
}

/** An address a reader left for, without its query and fragment: they can carry what is nobody's count. */
export function outboundTarget(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${parsed.pathname === "/" ? "" : parsed.pathname.slice(0, 200)}`;
  } catch {
    return null;
  }
}

interface Row {
  day: string; at: Date; hour: number; kind: number; id: string;
  visitor: Buffer; session: Buffer | null; nav: string | null;
  path: string; ptype: string | null; navKind: number | null;
  refGroup: string | null; refHost: string | null; target: string | null; ms: number | null;
  device: string; browser: string; bver: string | null; os: string; app: string | null; lang: string | null; screen: string | null;
  country: string | null; region: string | null; city: string | null; isp: string | null;
}

/** What came in and was not counted, since the process started: the back office shows it. */
export const refused = { rate: 0, origin: 0, bot: 0, shape: 0, path: 0, dup: 0, overflow: 0 };
let accepted = 0;
/** The last few user agents turned away without being known crawlers: what a browser that should count but does
 *  not looks like, for the back office to show. */
const strangers = new Map<string, number>();

function stranger(userAgent: string): void {
  const name = userAgent.slice(0, 200);
  const n = strangers.get(name) ?? 0;
  strangers.delete(name);
  strangers.set(name, n + 1);
  if (strangers.size > 20) strangers.delete(strangers.keys().next().value as string);
}

const buffer: Row[] = [];
const seen = new Map<string, number>();

function once(nav: string, now: number): boolean {
  for (const [key, until] of seen) {
    if (until <= now) seen.delete(key);
    else break;
  }
  if (seen.has(nav)) return false;
  seen.set(nav, now + SEEN_MS);
  if (seen.size > SEEN_MAX) seen.delete(seen.keys().next().value as string);
  return true;
}

function base(network: string, ip: string, agent: Agent, day: string, now: Date): Pick<Row, "day" | "at" | "hour" | "visitor" | "device" | "browser" | "bver" | "os" | "app" | "country" | "region" | "city" | "isp"> {
  const place = placeOf(ip);
  return {
    day, at: now, hour: Number(beijingTime(now).slice(0, 2)), visitor: visitorId(network, agent, day),
    device: agent.device, browser: agent.browser, bver: agent.version, os: agent.os, app: agent.app,
    country: place.country, region: place.region, city: place.city, isp: place.isp,
  };
}

/** Reads a report and keeps what it says. Returns how many events were taken. */
export function takeBeacon(input: { ip: string; userAgent: string; host: string | null; body: unknown; now?: Date }): number {
  const now = input.now ?? new Date();
  const agent = agentOf(input.userAgent);
  // A report is believed only from a browser: a crawler that runs scripts is still not a reader.
  const kind = clientClass(agent, input.userAgent);
  if (kind !== "browser") {
    refused.bot += 1;
    if (!agent.bot) stranger(input.userAgent);
    return 0;
  }
  const parsed = payload.safeParse(input.body);
  if (!parsed.success) { refused.shape += 1; return 0; }
  const { e: events, s: visit } = parsed.data;
  const day = beijingDate(now);
  const network = networkAddress(input.ip);
  const session = visit ? sessionId(visit, day) : null;
  let taken = 0;
  for (const raw of events) {
    const one = report.safeParse(raw);
    if (!one.success) { refused.shape += 1; continue; }
    const event = one.data;
    // Asked first: a page view turned away for lack of room must not be remembered as one already taken.
    if (buffer.length >= BUFFER_ROWS) { refused.overflow += 1; continue; }
    // A search is said with the page view it was typed in (its id); one typed on a search page already open has an id of its own.
    const page = event.k === "q" ? SEARCH_PAGE : classifyPath(event.p);
    if (!page) { refused.path += 1; continue; }
    const row: Row = {
      ...base(network, input.ip, agent, day, now), kind: KIND.pageview, id: randomUUID(), session, nav: navId(event.id.toLowerCase(), day), path: page.path, ptype: page.type,
      navKind: null, refGroup: null, refHost: null, target: null, ms: null,
      lang: "l" in event ? languageTag(event.l) : null, screen: "w" in event && event.w !== undefined ? screenBucket(event.w) : null,
    };
    if (event.k === "pv") {
      // A report can arrive twice (a beacon and its fallback): the page view's own id tells them apart. It is
      // taken as it is written lower case, so the memory key and the stored one are always the same day's.
      if (!once(row.nav!, now.getTime())) { refused.dup += 1; continue; }
      row.navKind = event.n;
      // A move inside the site came from the site: its page has no referrer to read.
      const ref = event.n === NAV_KIND.spa ? { group: "internal" as const, host: null } : classifyReferrer(event.r, input.host);
      row.refGroup = ref.group;
      row.refHost = ref.host;
      // A program loading a page in a browser's name is not a reader either (classify.ts, fetcherPage).
      if (fetcherPage(agent, row)) {
        refused.bot += 1;
        stranger(input.userAgent);
        continue;
      }
    } else if (event.k === "en") {
      row.kind = KIND.engage;
      row.ms = event.ms;
    } else if (event.k === "ob") {
      row.kind = KIND.outbound;
      row.target = outboundTarget(event.u);
      if (!row.target) { refused.shape += 1; continue; }
    } else {
      row.kind = KIND.search;
      row.target = wellFormed(event.q).replace(/[\u0000-\u001f\u007f]/g, " ").trim();
      if (!row.target) { refused.shape += 1; continue; }
      if (redactContacts(row.target) !== row.target.normalize("NFKC") || row.target.normalize("NFKC").includes("@")) continue;
    }
    buffer.push(row);
    taken += 1;
  }
  accepted += taken;
  if (buffer.length) scheduleFlush();
  return taken;
}

/** A report is believed only when it comes from the site's own pages: a browser says so itself (Sec-Fetch-Site, or the
 *  Origin of a POST), and another site's page cannot make a reader's browser post here. */
export function fromOwnPage(req: FastifyRequest): boolean {
  const fetchSite = String(req.headers["sec-fetch-site"] ?? "");
  if (fetchSite) return fetchSite === "same-origin" || fetchSite === "none";
  const site = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "").split(",")[0]!.trim().toLowerCase().replace(/^www\./, "");
  try {
    return site !== "" && new URL(String(req.headers.origin ?? "")).host.toLowerCase().replace(/^www\./, "") === site;
  } catch {
    return false;
  }
}

/** A browser asked not to be tracked says so in its requests too (Sec-GPC, DNT). The page's script keeps quiet; a
 *  request that arrives all the same is not counted here either. */
function asksNotToBeTracked(req: FastifyRequest): boolean {
  return req.headers["sec-gpc"] === "1" || req.headers.dnt === "1";
}

/** POST /api/site/track: always answered at once with nothing to read; what it said is written shortly after. */
export async function beaconRoute(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
  reply.header("Cache-Control", "no-store");
  // Asked of every request first: one from elsewhere spends no reader's share of the limit.
  if (!fromOwnPage(req)) { refused.origin += 1; return reply.code(204).send(); }
  if (asksNotToBeTracked(req)) return reply.code(204).send();
  const ip = clientIp(req);
  if (limited(addressKey(ip), REPORTS_PER_MINUTE)) { refused.rate += 1; return reply.code(429).send(); }
  // The address the page was opened on, as the proxy in front passes it: a referrer on it came from the site.
  const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "").split(",")[0]!.trim();
  takeBeacon({ ip, userAgent: String(req.headers["user-agent"] ?? ""), host, body: req.body });
  return reply.code(204).send();
}

// ---- The api's own answers -----------------------------------------------------------------------------------------
// Counted per hour, exit, path, status and kind of client, in memory; written as counts. Pages' own documents go
// through a cache and are not seen here, so this is for the exits a program asks for: the API, the feeds, MCP.

interface ApiHit { hour: Date; exit: string; path: string; status: string; client: string; browser: string; hits: number }
const apiHits = new Map<string, ApiHit>();

/** operations: every api answer, through EngineHooks.requestAnswered. Never throws and never waits. */
export function noteApiAnswer(req: FastifyRequest, reply: FastifyReply, path: string, now = new Date()): void {
  try {
    const where = classifyApi(path);
    if (!where) return;
    // Only a visitor's own request is counted: the web server's own read for a page, and the site's checks from
    // inside, arrive without a visitor's address.
    if (!isVisitor(clientIp(req)) || asksNotToBeTracked(req)) return;
    const userAgent = String(req.headers["user-agent"] ?? "");
    const agent = agentOf(userAgent);
    const client = clientClass(agent, userAgent);
    const browser = client === "browser" ? agent.browser : client === "ai" ? aiProduct(userAgent) ?? "other-ai" : "";
    const hour = new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000);
    const status = statusClass(reply.statusCode);
    const key = `${hour.getTime()}\u0000${where.exit}\u0000${where.path}\u0000${status}\u0000${client}\u0000${browser}`;
    const hit = apiHits.get(key);
    if (hit) hit.hits += 1;
    else apiHits.set(key, { hour, exit: where.exit, path: where.path, status, client, browser, hits: 1 });
    // More kinds of answer than the hour's table holds at once are written at once; none is dropped. One
    // writer at a time: a slow write must not have another queued behind it for every answer that comes.
    if (apiHits.size > 10_000) scheduleApiFlushNow();
    else scheduleApiFlush();
  } catch {
    // A count must never fail an answer.
  }
}

// ---- Writing -------------------------------------------------------------------------------------------------------

let flushTimer: NodeJS.Timeout | null = null;
let apiTimer: NodeJS.Timeout | null = null;
let writing: Promise<void> = Promise.resolve();

function scheduleFlush(): void {
  if (flushTimer) return;
  flushTimer = setTimeout(() => { flushTimer = null; write(flushEvents); }, FLUSH_MS);
  flushTimer.unref();
}

function scheduleApiFlush(): void {
  if (apiTimer) return;
  apiTimer = setTimeout(() => { apiTimer = null; scheduleApiFlushNow(); }, API_FLUSH_MS);
  apiTimer.unref();
}

let apiWriting = false;
/** The one writer of the api's counts: while one flush is queued or running, later calls wait for it. */
function scheduleApiFlushNow(): void {
  if (apiWriting) return;
  apiWriting = true;
  if (apiTimer) { clearTimeout(apiTimer); apiTimer = null; }
  write(async () => {
    try {
      await flushApi();
    } finally {
      apiWriting = false;
      // Failed rows were returned, or the timer for fresh counts fired during this write.
      // A quiet site may have no next request to start another timer.
      if (apiHits.size) scheduleApiFlush();
    }
  });
}

function write(job: () => Promise<void>): void {
  writing = writing.then(job).catch((error: unknown) => {
    console.warn(JSON.stringify({ level: "warn", msg: "traffic: could not write reports", error: String(error).slice(0, 200) }));
  });
}

async function flushEvents(): Promise<void> {
  // All that is waiting, a batch at a time. A batch the database will not take is let go of with a warning and a
  // stop: kept, it would hold back every report after it for as long as the fault lasts.
  while (buffer.length) {
    const rows = buffer.splice(0, 2_000);
    const plain = rows.map((r) => ({
      day: r.day, at: r.at.toISOString(), hour: r.hour, kind: r.kind, id: r.id, visitor: r.visitor.toString("hex"), session: r.session?.toString("hex") ?? null,
      nav: r.nav, path: r.path, ptype: r.ptype, nav_kind: r.navKind, ref_group: r.refGroup, ref_host: r.refHost, target: r.target, ms: r.ms,
      device: r.device, browser: r.browser, bver: r.bver, os: r.os, app: r.app, lang: r.lang, screen: r.screen, country: r.country, region: r.region, city: r.city, isp: r.isp,
    }));
    try {
      await sql`INSERT INTO analytics_events (day, at, hour, kind, id, visitor, session, nav, path, ptype, nav_kind, ref_group, ref_host, target, ms, device, browser, bver, os, app, lang, screen, country, region, city, isp)
      SELECT r.day, r.at, r.hour, r.kind, r.id, decode(r.visitor, 'hex'), CASE WHEN r.session IS NULL THEN NULL ELSE decode(r.session, 'hex') END,
             r.nav, r.path, r.ptype, r.nav_kind, r.ref_group, r.ref_host, r.target, r.ms, r.device, r.browser, r.bver, r.os, r.app, r.lang, r.screen, r.country, r.region, r.city, r.isp
      FROM json_to_recordset(${sql.json(plain as never)}::json) AS r(day date, at timestamptz, hour smallint, kind smallint, id uuid, visitor text, session text,
        nav uuid, path text, ptype text, nav_kind smallint, ref_group text, ref_host text, target text, ms integer, device text, browser text, bver text,
        os text, app text, lang text, screen text, country text, region text, city text, isp text)
      ON CONFLICT (nav) WHERE kind = 1 DO NOTHING`;
    } catch (error) {
      console.warn(JSON.stringify({ level: "warn", msg: "traffic: could not write reports", reports: rows.length, error: String(error).slice(0, 200) }));
      // What has not been tried yet waits for the next timer: no new report may come to bring it.
      if (buffer.length) scheduleFlush();
      return;
    }
  }
}

async function flushApi(): Promise<void> {
  const rows = [...apiHits.values()];
  apiHits.clear();
  // 500 rows at a time: each binds seven parameters, and one statement binds at most 65,534. A batch the
  // database will not take goes back to wait with the counts it still holds; a later batch is not lost with it.
  for (let i = 0; i < rows.length; i += 500) {
    const batch = rows.slice(i, i + 500);
    try {
      await sql`INSERT INTO analytics_api_hourly ${sql(batch)} ON CONFLICT (hour, exit, path, status, client, browser) DO UPDATE SET hits = analytics_api_hourly.hits + EXCLUDED.hits`;
    } catch (error) {
      console.warn(JSON.stringify({ level: "warn", msg: "traffic: could not write api counts", counts: rows.length - i, failedBatch: batch.length }));
      for (const row of rows.slice(i)) {
        const kept = apiHits.get(apiKey(row));
        if (kept) kept.hits += row.hits;
        else apiHits.set(apiKey(row), row);
      }
      return;
    }
  }
}

const apiKey = (row: ApiHit): string => `${row.hour.getTime()}\u0000${row.exit}\u0000${row.path}\u0000${row.status}\u0000${row.client}\u0000${row.browser}`;

/** Writes what is waiting now (the app closing, a test, a script). */
export async function flushTraffic(): Promise<void> {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  if (apiTimer) { clearTimeout(apiTimer); apiTimer = null; }
  await writing;
  await flushEvents();
  await flushApi();
  if (apiHits.size) scheduleApiFlush();
}

// ---- The day's counts ----------------------------------------------------------------------------------------------

/** What page views are counted by, each in rows of its own for the day. */
const PAGE_DIMENSIONS: ReadonlyArray<readonly [string, string]> = [
  // Older page views may lack these dimensions. Group missing values with the
  // existing unknown bucket so a sparse page cannot block daily expiry.
  ["type", "coalesce(ptype, '')"], ["nav", "coalesce(nav_kind::text, '')"], ["device", "coalesce(device, '')"],
  ["browser", "coalesce(browser, '')"], ["browser_version", "coalesce(browser || ' ' || coalesce(bver, ''), '')"], ["os", "coalesce(os, '')"],
  ["app", "coalesce(app, '')"], ["lang", "coalesce(lang, '')"], ["screen", "coalesce(screen, '')"], ["country", "coalesce(country, '')"], ["region", "coalesce(region, '')"],
  ["city", "coalesce(city, '')"], ["isp", "coalesce(isp, '')"],
];
/** What visits are counted by, read off the page each visit started on. */
const VISIT_DIMENSIONS: ReadonlyArray<readonly [string, string]> = [["ref", "entry_ref"], ["host", "entry_host"], ["entry", "entry_path"]];
/** The columns after the readers (uv) that a row of one thing does not fill in. */
const ZERO = "0::int, 0::int, 0::bigint, 0::bigint, 0::int, 0::int";

/**
 * A day as counted, from its reports: one row per thing counted (each page, hour, device, place…), and the day's
 * visits behind them. The whole day is recomputed each time, so it can run as often as the day grows and once
 * more after it has ended; nothing is added to a count that was made before. A day whose reports are gone (a
 * month old, or left out of a backup that was restored) is left alone: what was counted from them stands.
 */
export async function rollupDay(day: string): Promise<void> {
  await flushTraffic();
  await countDayLocked(day, false);
}

/** A day's count, under the rollup lock; `seal` is the daily retention, which also removes the day's reports
 *  and marks it sealed in the same transaction. Says how many reports it removed. */
async function countDayLocked(day: string, seal: boolean): Promise<number> {
  // Read committed, as the day's delete and re-insert need: a second count that waited for the first's lock must
  // see its rows to delete them.
  return sql.begin("isolation level read committed", async (tx) => {
    await tx`SET LOCAL statement_timeout = '120s'`;
    // The worker's schedule, a page asking for the day and the daily retention may meet here: one waits for the
    // other and then counts afresh.
    await tx`SELECT pg_advisory_xact_lock(hashtext('traffic.rollup'))`;
    // A day whose reports the retention took is sealed: what was counted from them stands, and a report of it
    // that arrives late changes nothing. (A day restored from a backup is sealed the same way at restore time;
    // see docs/deploy.md.)
    const [sealed] = await tx`SELECT 1 FROM analytics_daily WHERE day = ${day} AND dim = 'sealed'`;
    if (sealed) return 0;
    // Asked under the lock: before it came, the day may have been counted in full and its reports removed.
    const [kept] = await tx<{ reports: boolean; totals: boolean | null }[]>`
      SELECT EXISTS(SELECT 1 FROM analytics_events WHERE day = ${day}) AS reports,
             ${day}::date > ${searchMigrationDay()} AS totals`;
    if (!kept!.reports) return 0;
    if (kept!.totals === null) throw new Error(`traffic rollup requires migration ${SEARCH_MIGRATION}`);
    await tx`DELETE FROM analytics_daily WHERE day = ${day} AND dim <> 'sealed'`;
    await tx.unsafe(dayCounts(kept!.totals), [day]);
    if (seal) {
      // Counted and removed under the one lock: a recount that waited for it cannot see the day half gone.
      const gone = await tx`DELETE FROM analytics_events WHERE day = ${day} RETURNING 1`;
      await tx`INSERT INTO analytics_daily (day, dim, key) VALUES (${day}, 'sealed', '') ON CONFLICT DO NOTHING`;
      return gone.length;
    }
    return 0;
  });
}

/** A visit's page views, readers and visits, read off the visit's own pages: one visit whatever network it ran
 *  on. A row of a visit is a count of visits: it has no bounced visits, length, reading time or links of its own. */
const VISIT_COUNTS = "count(*)::int, count(DISTINCT p.visitor)::int, count(DISTINCT p.session)::int, 0::int, 0::bigint, 0::bigint, 0::int, 0::int";

/** The one statement that counts a day from its reports into analytics_daily. `withTotals` is the search count since
 *  migration 0224: every word by name, and the day's total beside it, which the words can expire from alone.
 *  The day's read page views are a row of their own (`engaged`): those that reported time on the page, which a
 *  reader's page almost always does and a program's next to never, so it is the one count no fetcher inflates. */
function dayCounts(withTotals: boolean): string {
  const byPage = PAGE_DIMENSIONS.map(([dim, column]) =>
    `, d_${dim} AS (INSERT INTO analytics_daily SELECT $1, '${dim}', ${column}, count(*)::int, count(DISTINCT visitor)::int, ${ZERO} FROM pv GROUP BY ${column} RETURNING 1)`).join("");
  const byVisit = VISIT_DIMENSIONS.map(([dim, column]) =>
    `, v_${dim} AS (INSERT INTO analytics_daily
        SELECT $1, '${dim}', v.${column}, ${VISIT_COUNTS} FROM visit v JOIN pv p ON p.session = v.session
        WHERE v.${column} IS NOT NULL GROUP BY v.${column} RETURNING 1)`).join("");
  // Every word is kept, however few readers searched it (站长 2026-12-21: 一次也是词). A blank target is no word:
  // ingestion refuses one, only a restored row can hold it. GROUPING sets the day's total apart, in which a reader
  // of several words counts once.
  const search = withTotals ? `queries AS MATERIALIZED (
      SELECT target, visitor FROM analytics_events WHERE day = $1 AND kind = ${KIND.search} AND target ~ '[^[:space:]]'
    ), s AS (INSERT INTO analytics_daily
      SELECT $1, CASE WHEN grouping(target) = 1 THEN 'search_total' ELSE 'search' END, coalesce(target, ''),
             count(*)::int, count(DISTINCT visitor)::int, ${ZERO}
      FROM queries GROUP BY GROUPING SETS ((target), ()) HAVING count(*) > 0 RETURNING 1
    )` : `s AS (INSERT INTO analytics_daily
      SELECT $1, 'search', target, count(*)::int, count(DISTINCT visitor)::int, ${ZERO}
      FROM analytics_events WHERE day = $1 AND kind = ${KIND.search} AND target IS NOT NULL GROUP BY target RETURNING 1
    )`;
  return `WITH raw AS MATERIALIZED (
      SELECT * FROM analytics_events WHERE day = $1 AND kind = ${KIND.pageview}
    ), dwell AS MATERIALIZED (
      SELECT nav, max(ms) AS ms FROM analytics_events WHERE day = $1 AND kind = ${KIND.engage} GROUP BY nav
    ), gone AS MATERIALIZED (
      SELECT nav, count(*)::int AS n FROM analytics_events WHERE day = $1 AND kind = ${KIND.outbound} GROUP BY nav
    ), pv AS MATERIALIZED (
      SELECT r.*, d.ms AS dwell, coalesce(g.n, 0) AS outbound FROM raw r
      LEFT JOIN dwell d ON d.nav = r.nav LEFT JOIN gone g ON g.nav = r.nav
    ), visit AS MATERIALIZED (
      SELECT session, count(*)::int AS pages, min(at) AS first_at, max(at) AS last_at,
             (array_agg(path ORDER BY at, id))[1] AS entry_path, (array_agg(ref_group ORDER BY at, id))[1] AS entry_ref,
             (array_agg(ref_host ORDER BY at, id))[1] AS entry_host, coalesce(sum(dwell), 0)::bigint AS dwell_sum
      FROM pv WHERE session IS NOT NULL GROUP BY session
    ), session AS MATERIALIZED (
      SELECT *, least(greatest((extract(epoch FROM (last_at - first_at)) * 1000)::bigint, dwell_sum), ${MAX_MS}::bigint) AS duration_ms FROM visit
    ), t AS (INSERT INTO analytics_daily
      SELECT $1, 'total', '', (SELECT count(*) FROM pv)::int, (SELECT count(DISTINCT visitor) FROM pv)::int, count(*)::int,
             count(*) FILTER (WHERE pages = 1)::int, coalesce(sum(duration_ms), 0)::bigint, 0::bigint, 0::int, 0::int FROM session RETURNING 1
    ), h AS (INSERT INTO analytics_daily
      SELECT $1, 'hour', hour::text, count(*)::int, count(DISTINCT visitor)::int, ${ZERO} FROM pv GROUP BY hour RETURNING 1
    ), p AS (INSERT INTO analytics_daily
      SELECT $1, 'page', path, count(*)::int, count(DISTINCT visitor)::int, count(DISTINCT session)::int, 0::int, 0::bigint,
             coalesce(sum(dwell), 0)::bigint, count(dwell)::int, coalesce(sum(outbound), 0)::int FROM pv GROUP BY path RETURNING 1
    ), pr AS (INSERT INTO analytics_daily
      SELECT $1, 'page_ref', path || chr(9) || coalesce(ref_group, ''), count(*)::int, count(DISTINCT visitor)::int, ${ZERO}
      FROM pv GROUP BY path, coalesce(ref_group, '') RETURNING 1
    ), e AS (INSERT INTO analytics_daily
      SELECT $1, 'engaged', '', count(*)::int, count(DISTINCT visitor)::int, count(DISTINCT session)::int, 0::int,
             0::bigint, coalesce(sum(dwell), 0)::bigint, count(*)::int, coalesce(sum(outbound), 0)::int
      FROM pv WHERE dwell IS NOT NULL HAVING count(*) > 0 RETURNING 1
    )${byPage}${byVisit}, ${search}, o AS (INSERT INTO analytics_daily
      SELECT $1, 'outbound', target, count(*)::int, count(DISTINCT visitor)::int, ${ZERO}
      FROM analytics_events WHERE day = $1 AND kind = ${KIND.outbound} AND target IS NOT NULL GROUP BY target RETURNING 1
    ) SELECT 1`;
}

/** The last RAW_DAYS days, today among them, keep their reports; before them a day keeps only what it counted to. */
function firstKeptDay(now: Date): string {
  return addDays(beijingDate(now), 1 - RAW_DAYS);
}

/** The days whose reports are still arriving: what the schedule rolls, today and the one before it. */
export function pendingDays(now = new Date()): string[] {
  const today = beijingDate(now);
  return [today, addDays(today, -1)];
}

/** The module's share of the daily retention run: every day past its month is counted in full first, then its
 *  reports go, and so do the api's counts past their 13 months. */
export async function trafficRetention(now = new Date()): Promise<Record<string, unknown>> {
  const cutoff = firstKeptDay(now);
  const days = await sql<{ day: string }[]>`SELECT DISTINCT to_char(day, 'YYYY-MM-DD') AS day FROM analytics_events WHERE day < ${cutoff} ORDER BY 1`;
  let removed = 0;
  for (const { day } of days) {
    await flushTraffic();
    removed += await countDayLocked(day, true);
  }
  const raw = await sql`DELETE FROM analytics_events WHERE day < ${cutoff}`;
  const api = await sql`DELETE FROM analytics_api_hourly WHERE hour < ${new Date(now.getTime() - API_DAYS * 86400_000)}`;
  // Only expire a day's breakdown if its exact totals have been counted under the new rules.
  const terms = await sql`
    DELETE FROM analytics_daily d WHERE d.dim = 'search' AND d.day < ${addDays(beijingDate(now), 1 - SEARCH_DAYS)}
      AND d.day > ${searchMigrationDay()}
      AND EXISTS (SELECT 1 FROM analytics_daily t WHERE t.day = d.day AND t.dim = 'search_total' AND t.key = '')`;
  return { analyticsEvents: removed + raw.count, analyticsApiHours: api.count, analyticsSearchRows: terms.count };
}

/** Page views per minute over the last `minutes`, by the minute they arrived. */
export async function recentMinutes(minutes: number, now = new Date()): Promise<Array<{ at: Date; pv: number; uv: number }>> {
  return sql`
    SELECT date_trunc('minute', at) AS at, count(*)::int AS pv, count(DISTINCT visitor)::int AS uv
    FROM analytics_events WHERE kind = ${KIND.pageview} AND at > ${new Date(now.getTime() - minutes * 60_000)} AND at <= ${now}
    GROUP BY 1 ORDER BY 1`;
}

/** Readers with a page view in the last `minutes`. */
export async function activeReaders(minutes: number, now = new Date()): Promise<number> {
  const [row] = await sql<{ n: number }[]>`
    SELECT count(DISTINCT visitor)::int AS n FROM analytics_events
    WHERE kind IN (${KIND.pageview}, ${KIND.engage}) AND at > ${new Date(now.getTime() - minutes * 60_000)} AND at <= ${now}`;
  return row!.n;
}

export interface TrafficHealth {
  accepted: number;
  waiting: number;
  refused: Record<string, number>;
  strangers: Array<{ userAgent: string; reports: number }>;
}

/** How the collection is going, for the back office: what was taken, what was refused and why. */
export function trafficHealth(): TrafficHealth {
  return { accepted, waiting: buffer.length, refused: { ...refused }, strangers: [...strangers].reverse().map(([userAgent, reports]) => ({ userAgent, reports })) };
}
