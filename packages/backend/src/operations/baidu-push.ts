// Baidu's push interface (搜索资源平台 · 普通收录 · API提交) takes newly published links only: resubmitting
// known ones spends the daily quota, and Baidu lowers the quota or withdraws the interface for it. So the
// first run records the discovery inventory as it is (those pages reach Baidu through the sitemap) and later
// runs submit URLs that joined it since, each once. A request over the remaining quota is refused and voids
// the rest of the day, so a request never asks for more than Baidu's previous reply said is left; the first
// request of a Beijing day carries one URL to learn that number.
import { beijingDate } from "@aihot/contracts/time";
import { config } from "../config.ts";
import { sql } from "../db.ts";
import { siteUrl } from "../publication/links.ts";
import { loadDiscoveryEntries } from "../publication/sitemap.ts";
import { storyTexts } from "../publication/story-text.ts";

const ENDPOINT = "http://data.zz.baidu.com/urls";
const MAX_URLS = 2000;
const KEY = "baidu-push.state";
/** `known`: inventory paths that are not new to Baidu; `remain`: what Baidu's last reply on `day` left, if known. */
type State = { known: string[]; day: string; remain: number | null };
type Entry = Awaited<ReturnType<typeof loadDiscoveryEntries>>[number];

const time = (e: Entry) => e.newsAt?.getTime() ?? e.lastmod?.getTime() ?? 0;
const newest = (a: Entry, b: Entry) => time(b) - time(a);
const STORY = "/story/";

/** The new stories whose digest stands, as their pages show it: storyTexts reads the evidence it was written from. */
async function standingDigests(stories: Entry[], now: Date): Promise<Set<string>> {
  const ids = stories.flatMap((e) => (e.loc.startsWith(STORY) ? [e.loc.slice(STORY.length)] : []));
  if (ids.length === 0) return new Set();
  const rows = await sql<{ id: number; public_id: string }[]>`SELECT id, public_id::text FROM stories WHERE public_id = ANY(${ids}::uuid[])`;
  const texts = await storyTexts(rows.map((r) => r.id), now);
  return new Set(rows.filter((r) => texts.get(r.id)?.digest).map((r) => STORY + r.public_id));
}

async function newPages(entries: Entry[], known: Set<string>, now: Date) {
  // Use the issue key, not the date of an edit. A known current issue still prevents an
  // older issue of the same series taking its place. /daily/archive is not an issue.
  const latest = new Map<string, string>();
  for (const { loc } of entries) {
    const kind = /^\/(daily|weekly|monthly)\/\d{4}-/.exec(loc)?.[1];
    if (kind && loc > (latest.get(kind) ?? "")) latest.set(kind, loc);
  }
  const current = new Set(latest.values());
  const issues: Entry[] = [], boards: Entry[] = [], topics: Entry[] = [], stories: Entry[] = [];
  const archives: Entry[] = [], articles: Entry[] = [], topicArchives: Entry[] = [], other: Entry[] = [];
  for (const e of entries) {
    if (known.has(e.loc)) continue;
    if (current.has(e.loc)) issues.push(e);
    else if (e.loc.startsWith("/leaderboard/")) boards.push(e);
    else if (/^\/topics\/[^/]+$/.test(e.loc)) topics.push(e);
    else if (e.loc.startsWith("/story/")) stories.push(e);
    else if (e.loc.startsWith("/topics/")) topicArchives.push(e);
    else if (/^\/(daily|weekly|monthly)\//.test(e.loc)) archives.push(e);
    else if (e.loc.startsWith("/items/")) articles.push(e);
    else other.push(e);
  }
  // The complete inventory already orders undated stories by latest activity. Give
  // each new topic a turn alongside a story, then let either use any spare places.
  const result = issues.sort(newest).concat(boards.sort(newest));
  topics.sort(newest);
  // Among stories one whose digest stands goes before one without: the digest is the page's own text, the
  // rest being a list of reports (站长 2026-12-27).
  const digested = await standingDigests(stories, now);
  stories.sort((a, b) => Number(digested.has(b.loc)) - Number(digested.has(a.loc)) || newest(a, b));
  for (let i = 0; i < topics.length || i < stories.length; i++) {
    if (topics[i]) result.push(topics[i]!);
    if (stories[i]) result.push(stories[i]!);
  }
  return result.concat(archives.sort(newest), articles.sort(newest), topicArchives.sort(newest), other.sort(newest));
}

export async function submitBaiduPush(now = new Date()) {
  const [row] = await sql<{ value: State }[]>`SELECT value FROM settings WHERE key = ${KEY}`;
  const today = beijingDate(now);
  const token = config.baiduPushToken;
  const enabled = config.baiduPushEnabled && !!token;
  // Only a confirmed zero for this Beijing day can skip inventory. No fresh count is known until
  // we read it again (including on a dry run); the saved progress still names exactly what was accepted.
  if (enabled && row?.value.day === today && row.value.remain === 0) {
    return { status: "quota" as const, urls: 0, more: null, sample: [] };
  }
  const entries = await loadDiscoveryEntries(now);
  if (!row) {
    await save({ known: entries.map((e) => e.loc), day: "", remain: null });
    return { status: "baseline" as const, urls: 0, more: false };
  }
  const known = new Set(row.value.known);
  const fresh = await newPages(entries, known, now);
  if (!fresh.length) return { status: "empty" as const, urls: 0, more: false };
  if (!enabled) return { status: "disabled" as const, urls: 0, more: true };

  let remain = row.value.day === today ? row.value.remain : null;
  // Paths that left the inventory are dropped, so the list stays as long as the inventory; one that comes
  // back later (a page withdrawn and restored) is new to Baidu again. Progress is saved after every reply,
  // so a failure further on cannot make a retry submit what Baidu already accepted.
  const current = new Set(entries.map((e) => e.loc));
  const kept = [...known].filter((loc) => current.has(loc));
  const accepted: string[] = [];
  const progress = () => save({ known: [...kept, ...accepted], day: today, remain });
  while (accepted.length < fresh.length && remain !== 0) {
    const batch = fresh.slice(accepted.length, accepted.length + (remain === null ? 1 : Math.min(remain, MAX_URLS)));
    // The address as the platform shows it: site is the verified origin, unencoded.
    const res = await fetch(`${ENDPOINT}?site=${config.siteUrl}&token=${encodeURIComponent(token)}`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: batch.map((e) => siteUrl(e.loc)).join("\n"),
      signal: AbortSignal.timeout(30_000),
    });
    const reply = await res.json().catch(() => null) as { remain?: number; message?: string } | null;
    if (res.ok && typeof reply?.remain === "number") {
      accepted.push(...batch.map((e) => e.loc));
      remain = reply.remain;
      await progress();
    } else if (res.status === 400 && reply?.message === "over quota") {
      remain = 0;
      await progress();
    } else {
      // A revoked token, a site that lost its verification or Baidu being down fails the run, and a day of
      // failures becomes a follow-up (operations/alerts.ts); nothing of this request is counted as sent.
      throw new Error(`Baidu push failed: ${res.status} ${reply?.message ?? ""}`);
    }
  }
  return { status: accepted.length ? "sent" as const : "quota" as const, urls: accepted.length, more: fresh.length > accepted.length, sample: accepted.slice(0, 3) };
}

async function save(state: State) {
  await sql`INSERT INTO settings (key, value, updated_by) VALUES (${KEY}, ${sql.json(state)}, 'worker')
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
}
