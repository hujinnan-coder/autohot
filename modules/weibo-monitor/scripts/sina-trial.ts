// Standalone, no database credentials. The host passes a read-only projection of the live channel.
import { readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { accounts as monitored, nextDueAt } from "../backend/accounts.ts";
import { parseSinaProfile } from "../backend/timeline.ts";

type Account = { uid: string; name: string; group: string; h: number };
type Sample = { first: number; published: number; length: number; images: string[]; repost: boolean; original: boolean; byline: boolean };
export type History = { ok: number; errors: number; last: number; error: string; baseline: number; baselineMids?: string[]; baselineImages: number; baselineReposts: number; posts: Record<string, Sample> };
type Reference = { uid: string; mid: string | null; seen: number; published: number | null; selected: boolean; images: string[]; repost: boolean; length: number };
type Config = { start: number; accounts: Account[] };
type Snapshot = { start: number; sources: { uid: string; enabled: boolean }[]; rows: Reference[] };
type Identity = { start: number; uids: string[] };
type PriorReport = { start: string; end: string; rows: { uid: string }[] };
type Runtime = {
  identity?: Identity;
  priorReport?: PriorReport;
  historyExists: boolean;
  persistIdentity: (identity: Identity) => void;
  collectEnabled: string | undefined;
  now: () => number;
  request: (uid: string) => Promise<Response>;
  pause: () => Promise<unknown>;
  blockedUntil: number;
  persistBlock: (until: number) => void;
};

const imageKey = (url: string) => url.split("?")[0].split("/").at(-1)!;

// Compare a stable UID set, independent of rotation order. Legacy reports hold the only trusted start.
function verifyIdentity(start: number, end: number, ids: Set<string>, history: Record<string, History>, io: Runtime) {
  const uids = [...ids].sort();
  const { identity, priorReport } = io;
  const hasHistory = io.historyExists || Object.keys(history).length > 0;
  if (identity !== undefined && (identity?.start !== start || JSON.stringify(identity.uids) !== JSON.stringify(uids))) {
    throw Error("Trial identity changed");
  }
  if (hasHistory && Object.keys(history).length !== ids.size) throw Error("Incomplete trial history");
  if (priorReport !== undefined) {
    if (!hasHistory || priorReport?.start !== new Date(start).toISOString() || priorReport.end !== new Date(end).toISOString()
      || !Array.isArray(priorReport.rows) || JSON.stringify(priorReport.rows.map(a => a.uid).sort()) !== JSON.stringify(uids)) {
      throw Error("Trial does not match prior report");
    }
  } else if (identity === undefined && (hasHistory || io.blockedUntil > 0)) {
    throw Error("Legacy trial requires its original report");
  }
  if (identity === undefined) io.persistIdentity({ start, uids });
}

export async function runSinaRound({ start, accounts }: Config, ref: Snapshot, history: Record<string, History>, io: Runtime) {
  if (io.collectEnabled !== "true") throw Error("Sina trial collection is disabled");
  const end = start + 7 * 86400_000;
  const ids = new Set(accounts.map(a => a.uid));
  if (!Number.isSafeInteger(start) || start <= 0 || !Number.isFinite(new Date(end).getTime()) || accounts.length !== 50 || ids.size !== 50
    || accounts.some(a => typeof a.uid !== "string" || !/^[1-9]\d+$/.test(a.uid) || !monitored.has("weibopage-" + a.uid))
    || Object.keys(history).some(uid => !ids.has(uid))) throw Error("Invalid trial configuration or history");
  if (ref.start !== start || !Array.isArray(ref.sources) || ref.sources.length !== ids.size
    || new Set(ref.sources.map(s => s.uid)).size !== ids.size
    || ref.sources.some(s => !ids.has(s.uid) || typeof s.enabled !== "boolean")
    || !Array.isArray(ref.rows) || ref.rows.some(r => !ids.has(r.uid))) throw Error("Invalid trial reference");
  if (!Number.isSafeInteger(io.blockedUntil) || io.blockedUntil < 0) throw Error("Invalid trial cooldown");
  verifyIdentity(start, end, ids, history, io);
  const primarySina = (uid: string) => monitored.get("weibopage-" + uid)!.profile === "sina";
  const enabled = new Set(ref.sources.filter(s => s.enabled && !primarySina(s.uid)).map(s => s.uid));
  const round = Math.floor((io.now() - start) / 480000);
  const order = accounts.slice(round % 50).concat(accounts.slice(0, round % 50));
  let blocked = io.now() < io.blockedUntil;
  for (const a of order) {
    const h = history[a.uid] ??= { ok: 0, errors: 0, last: 0, error: "", baseline: 0, baselineImages: 0, baselineReposts: 0, posts: {} };
    if (blocked || !enabled.has(a.uid) || io.now() < start || io.now() >= end) continue;
    try {
      const response = await io.request(a.uid);
      blocked = response.status === 429 || response.status === 403;
      if (!response.ok) throw Error("HTTP " + response.status);
      const { items } = parseSinaProfile(await response.text(), a, new Date(io.now()));
      const now = io.now();
      if (now >= end) continue;
      if (!h.ok) {
        h.baseline = items.length;
        h.baselineMids = items.map(item => item.url.split("/").at(-1)!);
        h.baselineImages = items.filter(item => item.media?.length).length;
        h.baselineReposts = items.filter(item => item.raw.weibo_repost?.original_text).length;
      }
      for (const item of items) {
        const published = Date.parse(item.publishedAt);
        const mid = item.url.split("/").at(-1)!;
        if (published < start || published >= end || h.baselineMids?.includes(mid)) continue;
        const repost = item.raw.weibo_repost;
        h.posts[mid] ??= {
          first: now, published, length: item.bodyText.length, images: (item.media ?? []).map(m => imageKey(m.url)),
          repost: !!repost, original: !!repost?.original_text, byline: !!repost?.original_author,
        };
      }
      h.ok++; h.error = ""; h.last = now;
    } catch (error) {
      h.errors++; h.error = String(error).slice(0, 120);
    }
    if (blocked) io.persistBlock(io.now() + 3600_000);
    else await io.pause();
  }
  // Supplements are a separate join after measurement. Never overwrite a Sina observation.
  const supplements: Record<string, string[]> = {};
  const rows = accounts.map(a => {
    const h = history[a.uid];
    const live = ref.rows.filter(r => r.uid === a.uid);
    // Older histories contain counts but no baseline IDs. Keep their observations without certifying them.
    const baseline = new Set(h.baselineMids);
    const known = Array.isArray(h.baselineMids) && h.baseline > 0 && baseline.size === h.baseline
      && h.baselineMids.every(mid => typeof mid === "string" && /^[1-9]\d*$/.test(mid));
    const baselineStatus = !h.ok ? "pending" : known ? "known" : "unknown";
    const independent = !primarySina(a.uid);
    const primaryIntervalHours = nextDueAt(monitored.get("weibopage-" + a.uid)!.tier, new Date(0)).getTime() / 3600_000;
    const comparable = live.filter(r => independent && baselineStatus === "known" && r.mid && !baseline.has(r.mid)
      && r.published && r.published >= start && r.published < end);
    const hits = comparable.filter(r => h.posts[r.mid!]);
    const entry = (r: Reference) => h.posts[r.mid!];
    let supplemented = 0;
    for (const r of hits) {
      const missing = r.images.filter(url => !entry(r).images.includes(imageKey(url)));
      if (!missing.length) continue;
      supplements[a.uid + "/" + r.mid] = missing;
      supplemented++;
    }
    const posts = independent && baselineStatus === "known" ? Object.values(h.posts) : [];
    return {
      ...a, primaryIntervalHours, independent, enabled: enabled.has(a.uid), baselineStatus,
      ok: h.ok, errors: h.errors, last: h.last, error: h.error, baseline: h.baseline,
      baselineImages: h.baselineImages, baselineReposts: h.baselineReposts,
      live: live.length, unresolved: live.filter(r => !r.mid).length,
      comparable: comparable.length, matches: hits.length, selected: comparable.filter(r => r.selected).length,
      selectedMatches: hits.filter(r => r.selected).length, sina: posts.length,
      short: hits.filter(r => entry(r).length < r.length * 0.8).length,
      withImages: hits.filter(r => r.images.length).length, supplemented,
      allImages: hits.filter(r => r.images.length && r.images.every(url => entry(r).images.includes(imageKey(url)))).length,
      reposts: hits.filter(r => r.repost).length, originalText: hits.filter(r => r.repost && entry(r).original).length,
      originalAuthor: hits.filter(r => r.repost && entry(r).byline).length,
      timeMismatch: hits.filter(r => Math.abs(entry(r).published - r.published!) > 60000).length,
      within10min: posts.filter(p => p.first >= p.published && p.first - p.published <= 600000).length,
      earlier: hits.filter(r => entry(r).first < r.seen).length,
      missing: comparable.filter(r => !h.posts[r.mid!]).map(r => r.mid),
    };
  });
  const totals = Object.fromEntries(Object.keys(rows[0]).filter(k => !["last", "h", "primaryIntervalHours"].includes(k) && typeof rows[0][k as keyof typeof rows[0]] === "number")
    .map(k => [k, rows.reduce((sum, r) => sum + Number(r[k as keyof typeof r]), 0)]));
  const asOf = new Date(io.now());
  const result = {
    start: new Date(start), end: new Date(end), asOf, complete: asOf.getTime() >= end,
    baselinesVerified: rows.every(r => r.baselineStatus === "known"), independentChannels: rows.every(r => r.independent), totals, rows,
  };
  return { result, supplements, blocked };
}

const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const save = (file: string, data: unknown) => {
  writeFileSync(file + ".tmp", JSON.stringify(data));
  renameSync(file + ".tmp", file);
};
if (import.meta.main) {
  const path = "/trial/history.json";
  const cooldown = "/trial/blocked-until.json";
  const identity = "/trial/identity.json";
  const report = "/trial/report.json";
  const historyExists = existsSync(path);
  const history = historyExists ? read(path) : {};
  const { result, supplements, blocked } = await runSinaRound(read("/config.json"), read("/reference.json"), history, {
    identity: existsSync(identity) ? read(identity) : undefined,
    priorReport: existsSync(report) ? read(report) : undefined,
    historyExists,
    persistIdentity: value => writeFileSync(identity, JSON.stringify(value), { flag: "wx" }),
    collectEnabled: process.env.COLLECT_ENABLED,
    now: Date.now,
    request: uid => fetch("https://www.sina.cn/media/" + uid, { redirect: "error", signal: AbortSignal.timeout(9000) }),
    pause: () => wait(1050),
    blockedUntil: existsSync(cooldown) ? read(cooldown) : 0,
    persistBlock: until => save(cooldown, until),
  });
  save(path, history);
  save("/trial/primary-images.json", supplements);
  save(report, result);
  const { totals } = result;
  console.log(result.asOf, totals.ok, totals.errors, totals.matches, totals.comparable);
  if (blocked) process.exitCode = 75;
}
