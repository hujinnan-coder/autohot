import { config, isProduction } from "../config.ts";
import type { Finding } from "../notify/feishu.ts";
import type { AlertState } from "./alerts.ts";

// The origin caches pages for 59–60 seconds. Ten minutes is ten times that. On 2026-12-03/04,
// a bad CDN rule froze the homepage for 24 hours before anyone noticed.
export const EDGE_STALE_AFTER_MS = 10 * 60_000;

export type EdgeReading = { url: string; age: number | null; maxAge: number | null };

const EDGE_URLS = [`${config.siteUrl}/`, `${config.siteUrl}/api/site/timeline`];
const EDGE_ALERT = {
  key: "site.stale",
  level: "now",
  agentFirst: true,
  action: "转给 AI 处理",
  impact: "读者打开首页看到的是旧内容，新收录的要闻和刚更新到站上的改动到不了读者",
  heals: "不会。CDN 会一直给这份旧副本，直到缓存规则改回或手动刷新",
} as const;

// A whole number of seconds, the first item when a CDN that merges repeated headers writes "720, 0".
// Anything else is not a duration.
function seconds(raw: string): number | null {
  const first = raw.split(",")[0]!.trim();
  if (!/^\d+$/.test(first)) return null;
  const value = Number(first);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * A 200 answer carries the copy being served: `age` is its Age header, null when there is none (nothing is
 * cached in front of the site). Anything else says nothing: a failed request, another status (a redirect
 * included), or an Age header that is not a whole number of seconds.
 */
export async function edgeAge(
  url: string,
  read: (url: string) => Promise<Response> = (url) => fetch(url, {
    method: "GET", credentials: "omit", redirect: "manual", signal: AbortSignal.timeout(10_000),
  }),
): Promise<EdgeReading | null> {
  try {
    const response = await read(url);
    // Only the headers matter. Release the response without waiting for the body.
    void response.body?.cancel().catch(() => {});
    if (response.status !== 200) return null;
    const header = response.headers.get("Age");
    const age = header == null ? null : seconds(header);
    // A header that is there but is not a number of seconds does not read as a missing one.
    if (header != null && age == null) return null;
    const maxAge = /(?:^|,)\s*max-age\s*=\s*(?:"(\d+)"|(\d+))\s*(?=,|$)/i.exec(response.headers.get("Cache-Control") ?? "");
    return { url, age, maxAge: seconds(maxAge?.[1] ?? maxAge?.[2] ?? "") };
  } catch {
    return null;
  }
}

/**
 * One round's verdict. A copy older than `staleAfterMs` at any address opens (or keeps) the incident.
 * An incident already told closes only when every address answered: a request that failed, or an answer
 * that is not a 200, says nothing, and a reading that went missing is not a copy that recovered (as with
 * the disk).
 * An address that answers 200 without an Age header has no CDN in front of it: that is an answer, and
 * it closes the incident (the CDN was taken out of the site's path).
 */
export function edgeStaleCheck(readings: Array<EdgeReading | null>, open: AlertState, staleAfterMs = EDGE_STALE_AFTER_MS): Finding[] {
  let oldest: EdgeReading | null = null;
  let unanswered = 0;
  for (const reading of readings) {
    if (!reading) unanswered++;
    else if (reading.age != null && reading.age > (oldest?.age ?? -1)) oldest = reading;
  }
  const age = oldest?.age;
  if (oldest && age != null && age * 1000 > staleAfterMs) {
    const origin = oldest.maxAge == null ? "" : `，源站允许缓存 ${oldest.maxAge} 秒`;
    return [{
      ...EDGE_ALERT,
      title: `读者看到的是旧的站点：CDN 上的副本已 ${Math.floor(age / 60)} 分钟没换`,
      detail: `${oldest.url} 的响应头 Age 是 ${age} 秒${origin}。多半是 CDN 的缓存规则没有按源站（火山 CDN 的缓存规则应为「遵循源站」）；先在 CDN 刷新这个地址，再核对规则`,
    }];
  }
  if (!unanswered || !open[EDGE_ALERT.key]) return [];
  return [{
    ...EDGE_ALERT,
    title: "读者看到的站点可能还是旧的（缓存时长读不到）",
    detail: `这次有 ${unanswered} 个地址取不到，不能确认已恢复，上次的告警不算解除。探测地址为 ${EDGE_URLS.join("、")}`,
  }];
}

/** Production alone: only the production site may sit behind a CDN. */
export async function staleEdge(_now: number, open: AlertState): Promise<Finding[]> {
  if (!isProduction) return [];
  return edgeStaleCheck(await Promise.all(EDGE_URLS.map((url) => edgeAge(url))), open);
}
