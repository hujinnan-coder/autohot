import { stripTags, truncate } from "@aihot/backend/lib/text";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEIBO_ORIGIN = "https://m.weibo.cn";

interface Mblog {
  id?: unknown;
  created_at?: unknown;
  text?: unknown;
  pics?: ({ large?: { url?: unknown } } | null)[];
  page_info?: { type?: string; page_pic?: string | { url?: unknown } };
  user?: { id?: number | string; idstr?: string; screen_name?: string; profile_image_url?: string; verified_reason?: string };
}

interface TimelineResponse {
  data?: { cards?: ({ mblog?: Mblog } | null)[] };
}

export function parseWeiboDate(value: string): Date | null {
  const match = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) ([A-Z][a-z]{2}) (\d{2}) (\d{2}:\d{2}:\d{2}) ([+-]\d{2})(\d{2}) (\d{4})$/.exec(value);
  if (!match) return null;
  const [, month, day, time, offsetHours, offsetMinutes, year] = match;
  const monthNumber = MONTHS.indexOf(month) + 1;
  if (!monthNumber) return null;
  const local = `${year}-${String(monthNumber).padStart(2, "0")}-${day}T${time}`;
  const calendar = new Date(`${local}Z`);
  if (!Number.isFinite(calendar.getTime()) || !calendar.toISOString().startsWith(local)) return null;
  const date = new Date(`${local}${offsetHours}:${offsetMinutes}`);
  return Number.isFinite(date.getTime()) ? date : null;
}

function mblogImages({ pics, page_info }: Mblog): Array<{ url: string; kind: "image" }> {
  const candidates = Array.isArray(pics) ? pics.map(pic => pic?.large?.url) : [];
  const cover = page_info?.page_pic;
  if (page_info?.type === "video" || page_info?.type === "article") {
    candidates.push(typeof cover === "string" ? cover : cover?.url);
  }
  const urls = new Set<string>();
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const url = URL.parse(candidate);
    if (!url || !/^https?:$/.test(url.protocol) || !url.hostname.endsWith(".sinaimg.cn")) continue;
    urls.add(url.href);
    if (urls.size === 9) break;
  }
  return Array.from(urls, url => ({ url, kind: "image" }));
}

function mblogText(html: string): string {
  return stripTags(html.replace(/<img(?=\s|\/?>)(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi, tag => {
    const attributes = tag.matchAll(/\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g);
    for (const [, name, doubleQuoted, singleQuoted, unquoted] of attributes) {
      if (name?.toLowerCase() === "alt") return doubleQuoted ?? singleQuoted ?? unquoted ?? "";
    }
    return " ";
  }));
}

export function parseTimeline(text: string, { uid }: { now?: Date; uid?: string } = {}) {
  const start = text.search(/\{\s*"ok"/);
  if (start < 0) throw new Error("Weibo profile was not rendered");
  const response = JSON.parse(text.slice(start).replace(/\r?\n```\s*$/, "")) as TimelineResponse;
  const cards = response.data?.cards;
  if (!Array.isArray(cards) || !cards.length) throw new Error("Weibo profile was not rendered");

  const profile = cards.find(card => card?.mblog)?.mblog?.user;
  const profileUid = profile?.idstr ?? profile?.id;
  if (uid && profileUid != null && String(profileUid) !== uid) {
    throw new Error(`Weibo profile UID ${profileUid} does not match requested UID ${uid}`);
  }
  const avatar = typeof profile?.profile_image_url === "string" ? profile.profile_image_url || null : null;
  const items = cards.flatMap(card => {
    const mblog = card?.mblog;
    if (!mblog || typeof mblog.text !== "string") return [];
    const { id, created_at, user } = mblog;
    if (typeof id !== "string" && !(typeof id === "number" && Number.isSafeInteger(id))) return [];
    const mid = String(id);
    if (!/^\d+$/.test(mid)) return [];
    const bodyText = mblogText(mblog.text);
    if (!bodyText) return [];
    const publishedAt = typeof created_at === "string" ? parseWeiboDate(created_at)?.toISOString() ?? null : null;
    const media = mblogImages(mblog);
    return [{
      url: `${WEIBO_ORIGIN}/status/${mid}`,
      title: truncate(bodyText, 140, "..."),
      bodyText,
      publishedAt,
      author: user?.screen_name ?? null,
      ...(media.length ? { media } : {}),
      raw: user?.verified_reason ? { verified_reason: user.verified_reason } : {},
    }];
  });
  return { items, avatar };
}

export function selectFirstScanItems<T extends { publishedAt: string | null }>(items: readonly T[]): T[] {
  return items.toSorted((a, b) => {
    if (a.publishedAt === null) return b.publishedAt === null ? 0 : 1;
    if (b.publishedAt === null) return -1;
    return Date.parse(b.publishedAt) - Date.parse(a.publishedAt);
  }).slice(0, 5);
}
