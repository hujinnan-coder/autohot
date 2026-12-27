// Published dates as list pages, articles and JSON lists print them, read the same on every host.
import { beijingDate, beijingTime } from "@aihot/contracts/time";
import type { SourceRow } from "./types.ts";

/** The offset a source's article pages print their dates in: its detail rules' own, else its listing's. */
export function articleUtcOffset(config: SourceRow["config"]): string | undefined {
  return config.detail?.publishedAtUtcOffset ?? config.publishedAtUtcOffset;
}

/**
 * A time followed by its zone: "10:00Z", "10:00:00+08:00", "10:00:00 +0000", "10:00 PM GMT", "10:00 EST".
 * CST is no zone here: Date.parse reads US Central, Chinese pages mean China, so it is read in the source's offset.
 */
const EXPLICIT_ZONE = /\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s*(?:[AP]M\s*)?(?:Z|[+-]\d{2}:?\d{2}|GMT|UTC?|[EMP][SD]T|CDT)\b/i;
const ZONE_OFFSETS: Record<string, string> = {
  Z: "+00:00", GMT: "+00:00", UTC: "+00:00", UT: "+00:00",
  EDT: "-04:00", EST: "-05:00", CDT: "-05:00", MDT: "-06:00", MST: "-07:00", PDT: "-07:00", PST: "-08:00",
};
const CHINESE_MONTH_DAY = /^(?:(?:发布于|发布时间)\s*[:：]?\s*)?(\d{1,2})月(\d{1,2})日(?:\s*(\d{1,2}):(\d{2})(?::(\d{2}))?)?/;

function printedOffset(suffix: string): string | undefined {
  // The publisher may write GMT+8, GMT+0800 or GMT+08:00.
  const gmt = /^(?:GMT|UTC?)\s*([+-])(\d{1,2})(?::?(\d{2}))?\b/i.exec(suffix);
  if (gmt) return `${gmt[1]}${gmt[2]!.padStart(2, "0")}:${gmt[3] ?? "00"}`;
  const zone = /^([+-]\d{2}:?\d{2}|[A-Z]{1,3})\b/i.exec(suffix)?.[0];
  if (zone) return /^[+-]/.test(zone) ? zone : ZONE_OFFSETS[zone.toUpperCase()];
}

function calendarDay(y: string | number, mo: string | number, d: string | number): boolean {
  const date = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
  return date.getUTCFullYear() === Number(y) && date.getUTCMonth() === Number(mo) - 1 && date.getUTCDate() === Number(d);
}

function atOffset(y: string | number, mo: string | number, d: string | number, h: string | number, mi: string | number, s: string | number, utcOffset: string, fraction = ""): Date | null {
  if (!calendarDay(y, mo, d) || Number(h) > 23 || Number(mi) > 59 || Number(s) > 59) return null;
  const p = (n: string | number) => String(n).padStart(2, "0");
  const t = Date.parse(`${y}-${p(mo)}-${p(d)}T${p(h)}:${p(mi)}:${p(s)}${fraction}${utcOffset}`);
  return Number.isFinite(t) ? new Date(t) : null;
}

/** Normalize Japanese wall clocks before matching the date and its time. */
function normalizePrintedTime(value: string): string {
  return value.replace(
    /(?:(午前|午後)\s*)?(\d{1,2})\s*[時时]\s*(\d{1,2})\s*分(?:\s*(\d{1,2})\s*秒)?/g,
    (match, meridiem: string | undefined, hour: string, minute: string, second: string | undefined, at: number) => {
      const h = Number(hour);
      if (h > (meridiem ? 12 : 23) || Number(minute) > 59 || (second !== undefined && Number(second) > 59)) return match;
      const clockHour = meridiem ? h % 12 + (meridiem === "午後" ? 12 : 0) : h;
      // A meridiem next to a numeric day separates it from the hour ("2026/11/2午前9時47分").
      const gap = meridiem && /\d/.test(value.charAt(at - 1)) ? " " : "";
      return `${gap}${clockHour}:${minute.padStart(2, "0")}${second === undefined ? "" : `:${second.padStart(2, "0")}`}`;
    },
  );
}

interface PrintedDate {
  at: Date | null;
  timed: boolean;
}

/**
 * A published date as a source prints it. Date.parse is kept only where it reads the same
 * on every host: a time with its zone. A calendar day always belongs to the source, including ISO date-only text. Anything else it would read
 * in the server's local zone (UTC in Docker), so "2026-09-26 10:00" is read in the source's offset instead.
 */
function parsePrintedDate(value: string | null | undefined, utcOffset: string, dayFirst: boolean): PrintedDate {
  const none: PrintedDate = { at: null, timed: false };
  if (!value) return none;
  // "Sep 26, 2026 at 10:30": "at" joins a date and its time like a space.
  const trimmed = normalizePrintedTime(value.trim()).replace(/(\d),?\s+at\s+(?=\d{1,2}:\d{2})/gi, "$1 ");
  // "2026 年 12 月 10 日 17 : 34": a page's padding inside a Chinese calendar date joins its parts like nothing.
  const v = /年/.test(trimmed) ? trimmed.replace(/\s*([年月日])\s*/gu, "$1").replace(/(\d)\s*:\s*(\d)/gu, "$1:$2") : trimmed;
  if (!v) return none;
  const compact = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(v);
  if (compact) return { at: atOffset(compact[1]!, compact[2]!, compact[3]!, compact[4]!, compact[5]!, compact[6]!, utcOffset), timed: true };
  const monthDay = CHINESE_MONTH_DAY.exec(v);
  if (monthDay) {
    const [, mo, d, h = "00", mi = "00", s = "00"] = monthDay;
    const now = new Date();
    const year = wallTimeAt(now, utcOffset).getUTCFullYear();
    const at = atOffset(year, mo!, d!, h, mi, s, utcOffset);
    const timed = monthDay[3] !== undefined;
    if (at && at.getTime() - now.getTime() > 86400e3) return { at: atOffset(year - 1, mo!, d!, h, mi, s, utcOffset), timed };
    return { at, timed };
  }
  const yearFirst = /(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:(?:T|\s*)(\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(v);
  const monthFirst = /\b(\d{1,2})\/(\d{1,2})\/(\d{4})(?:(?:T|,\s*|\s+)(\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(v);
  // A slash date is US month-first unless the source says its pages print day-first (e.g. Porsche's newsroom).
  // A dotted date (21.12.2026) is day-first, and is read only for such a source (AutoFlight's news index).
  const dotted = dayFirst ? /\b(\d{1,2})\.(\d{1,2})\.(\d{4})(?!\d)(?:(?:T|\s*)(\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(v) : null;
  const numericMatch = yearFirst ?? monthFirst ?? dotted;
  const numeric = yearFirst ?? monthFirst?.map((part, i, match) => {
    if (i === 1) return match[3]!;
    if (i === 2) return dayFirst ? match[2]! : match[1]!;
    if (i === 3) return dayFirst ? match[1]! : match[2]!;
    return part;
  }) ?? dotted?.map((part, i, match) => i === 1 ? match[3]! : i === 2 ? match[2]! : i === 3 ? match[1]! : part);
  if (numeric && !calendarDay(numeric[1]!, numeric[2]!, numeric[3]!)) return none;
  const english = /\b([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?[,]?\s+(\d{4})\b/i.exec(v)
    ?? /\b(\d{1,2})\s+([a-z]{3,9})\.?[,]?\s+(\d{2}|\d{4})\b/i.exec(v)?.map((part, i, match) => i === 1 ? match[2]! : i === 2 ? match[1]! : part);
  if (english) {
    if (english[3]!.length === 2) english[3] = String(Number(english[3]) + (Number(english[3]) < 50 ? 2000 : 1900));
    const month = Date.parse(`${english[1]} 1, ${english[3]} 00:00:00 GMT`);
    if (!Number.isFinite(month) || !calendarDay(english[3]!, new Date(month).getUTCMonth() + 1, english[2]!)) return none;
  }
  if (!numeric && !english) return none;
  const text = v.replace(/(\d)(st|nd|rd|th)\b/gi, "$1");
  // Date.parse skips parenthesized comments, so they cannot supply a clock or its zone.
  const dateText = text.replace(/\([^)]*\)/g, " ");
  // Date.parse always assumes month-first slash dates. Keep the source's numeric fields
  // even when its clock carries a zone, including dates that Date.parse cannot read.
  if (!numeric?.[4] && EXPLICIT_ZONE.test(dateText)) {
    const direct = Date.parse(text);
    if (Number.isFinite(direct)) return { at: new Date(direct), timed: true };
    if (!numeric) return none;
  }
  // 2026-09-26 / 2026/09/26 / 2026-09-26T10:00 / 2026年9月26日 (+ optional time), interpreted in the given offset.
  if (numeric && numericMatch) {
    const [, y, mo, d, h = "00", mi = "00", s = "00"] = numeric;
    // A later clock's AM/PM belongs to that clock. A weekday may leave the first match with just a day.
    const timed = numeric[4] !== undefined;
    const after = timed ? v.slice(numericMatch.index + numericMatch[0].length) : "";
    const fraction = numeric[6] ? /^\.\d+/.exec(after)?.[0] ?? "" : "";
    const clock = after.slice(fraction.length).trimStart();
    const meridiem = /^[AP]M\b/i.exec(clock)?.[0]?.toUpperCase();
    if (meridiem && (Number(h) < 1 || Number(h) > 12)) return none;
    const hour = meridiem ? Number(h) % 12 + (meridiem === "PM" ? 12 : 0) : h;
    const offset = printedOffset(clock.slice(meridiem?.length ?? 0).trimStart()) ?? utcOffset;
    return { at: atOffset(y!, mo!, d!, hour, mi, s, offset, fraction), timed };
  }
  // Parse English wall-clock fields in UTC so the host's daylight-saving rules cannot shift them.
  const en = Date.parse(`${text} GMT`);
  const timed = /\d{1,2}:\d{2}/.test(dateText);
  const englishDay = english && !timed ? Date.parse(`${english[1]} ${english[2]}, ${english[3]} GMT`) : NaN;
  if (!Number.isFinite(en) && !Number.isFinite(englishDay)) return none;
  const utc = new Date(Number.isFinite(en) ? en : englishDay);
  return { at: atOffset(utc.getUTCFullYear(), utc.getUTCMonth() + 1, utc.getUTCDate(), utc.getUTCHours(), utc.getUTCMinutes(), utc.getUTCSeconds(), utcOffset), timed };
}

export function parseLooseDate(value: string | null | undefined, utcOffset = "+08:00", dayFirst = false): Date | null {
  return parsePrintedDate(value, utcOffset, dayFirst).at;
}

/** A source's claim keeps its precision, apart from the instant used for ordering and windows. */
export interface PublicationDate {
  publishedAt: Date | null;
  /** YYYY-MM-DD for a calendar day; ISO timestamp for a real time; null for unknown. */
  publicationTime: string | null;
}

export function readPublicationDate(value: string | null | undefined, utcOffset = "+08:00", dayFirst = false): PublicationDate {
  const { at: publishedAt, timed } = parsePrintedDate(value, utcOffset, dayFirst);
  if (!publishedAt) return { publishedAt: null, publicationTime: null };
  if (timed) return { publishedAt, publicationTime: publishedAt.toISOString() };
  return { publishedAt, publicationTime: dayAt(publishedAt, utcOffset) };
}

/** Legacy timestamps have lost their source precision; midnight never tells us which it was. */
export function describePublicationTime(at: Date | null, source: string | null | undefined): string {
  if (!at) return "未知";
  if (!source) return `${beijingDate(at)} ${beijingTime(at)}（历史记录，原始精度未知）`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(source)) return `${source}（原文仅有日期，时刻未知）`;
  return `${beijingDate(at)} ${beijingTime(at)}（北京时间）`;
}

const RELATIVE_UNITS: Record<string, number> = { 秒: 1e3, 分钟: 60e3, 分: 60e3, 小时: 3600e3, 天: 86400e3, second: 1e3, minute: 60e3, min: 60e3, m: 60e3, hour: 3600e3, hr: 3600e3, h: 3600e3, day: 86400e3, d: 86400e3 };
const DAYS_BACK: Record<string, number> = { 今天: 0, 昨天: 1, 前天: 2, yesterday: 1 };

/** The source's wall-clock fields, readable through the UTC getters. */
function wallTimeAt(at: Date, utcOffset: string): Date {
  const offsetMs = Date.UTC(2000, 0, 1) - Date.parse(`2000-01-01T00:00:00${utcOffset}`);
  return new Date(at.getTime() + offsetMs);
}

/** The calendar day `at` falls on in the given offset, as YYYY-MM-DD. */
function dayAt(at: Date, utcOffset: string): string {
  return wallTimeAt(at, utcOffset).toISOString().slice(0, 10);
}

/**
 * A page's own element printing an age instead of a date ("20小时前", "2天前", "昨天", "今天 15:46", "3 hours ago",
 * "16h ago"), counted back from `now`, the moment it was read. Only the whole text of a date rule's element is read
 * this way, after a byline that leads it ("版面之外·今天 15:46"): a sentence that mentions "两天前" is no date. Some
 * listing pages print the age for an article's first days and the date only after, so every new article came in
 * undated and missed that day's news. Hours and minutes keep a time, however many; days keep the calendar day in the
 * source's offset, and "今天/昨天/前天 HH:MM" is that time on that day there.
 */
export function readRelativeDate(value: string | null | undefined, now: Date, utcOffset = "+08:00"): PublicationDate {
  // A leading separator needs a space ("· 37分钟前"); "·今天 15:46" stays attached to the words.
  const v = collapse(value).replace(/^(?:[^·]+·\s*|·\s+)/, "");
  const none = { publishedAt: null, publicationTime: null };
  if (!v) return none;
  const dayTime = /^(今天|昨天|前天)\s*(\d{1,2}):(\d{2})$/.exec(v);
  if (dayTime) {
    const day = dayAt(new Date(now.getTime() - DAYS_BACK[dayTime[1]!]! * 86400e3), utcOffset);
    const at = atOffset(day.slice(0, 4), day.slice(5, 7), day.slice(8, 10), dayTime[2]!, dayTime[3]!, 0, utcOffset);
    return at ? { publishedAt: at, publicationTime: at.toISOString() } : none;
  }
  let ms: number | null = null;
  let unitMs = 0;
  if (/^(刚刚|just now)$/i.test(v)) ms = 0;
  else if (/^(昨天|前天|yesterday)$/i.test(v)) [ms, unitMs] = [DAYS_BACK[v.toLowerCase()]! * 86400e3, 86400e3];
  else {
    const m = /^(\d{1,3})\s*(秒|分钟|分|小时|天)前$/.exec(v) ?? /^(\d{1,3})\s*(?:(second|minute|min|hour|hr|day)s?|(m|h|d))\s+ago$/i.exec(v);
    const name = (m?.[2] ?? m?.[3])?.toLowerCase();
    if (m && name) [ms, unitMs] = [Number(m[1]) * RELATIVE_UNITS[name]!, RELATIVE_UNITS[name]!];
  }
  if (ms === null) return none;
  const at = new Date(now.getTime() - ms);
  // The text's own unit sets the precision: "47小时前" keeps its time, though it is more than a day back.
  if (unitMs < 86400e3) return { publishedAt: at, publicationTime: at.toISOString() };
  const day = dayAt(at, utcOffset);
  return { publishedAt: atOffset(day.slice(0, 4), day.slice(5, 7), day.slice(8, 10), 0, 0, 0, utcOffset), publicationTime: day };
}

const collapse = (v: string | null | undefined) => (v ?? "").replace(/\s+/g, " ").trim();
