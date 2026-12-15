import { BEIJING_TIMEZONE } from "@aihot/contracts/time";
import { sql } from "../db.ts";

/** A relay or a similarly named host need not honour the direct endpoint's prices. */
export function isDirectDeepSeek(baseUrl: string | undefined) {
  return URL.parse(baseUrl ?? "")?.origin === "https://api.deepseek.com";
}

// Extend the calendar only after verifying the next year's pricing and adjusted workdays.
const HOLIDAY_RANGES_2026 = [
  ["01-01", "01-03"], ["02-15", "02-23"], ["04-04", "04-06"], ["05-01", "05-05"],
  ["06-19", "06-21"], ["09-25", "09-27"], ["10-01", "10-07"],
] as const;
const ADJUSTED_WORKDAYS_2026 = ["01-04", "02-14", "02-28", "05-09", "09-20", "10-10"];

/** Both the costs page and settlement use the attempt's Beijing start time. */
export function deepSeekOffPeak(startedAt: ReturnType<typeof sql>) {
  const localTime = sql`(${startedAt} AT TIME ZONE ${BEIJING_TIMEZONE})`;
  const monthDay = sql`to_char(${localTime}, 'MM-DD')`;
  const starts = HOLIDAY_RANGES_2026.map(([start]) => start);
  const ends = HOLIDAY_RANGES_2026.map(([, end]) => end);
  return sql`(EXTRACT(YEAR FROM ${localTime}) = 2026 AND (
    EXISTS (
      SELECT 1 FROM unnest(${starts}::text[], ${ends}::text[]) AS holidays(first_day, last_day)
      WHERE ${monthDay} BETWEEN first_day AND last_day
    ) OR
    (EXTRACT(ISODOW FROM ${localTime}) IN (6, 7) AND NOT (${monthDay} = ANY(${ADJUSTED_WORKDAYS_2026}::text[]))) OR
    (EXTRACT(HOUR FROM ${localTime}) NOT BETWEEN 9 AND 11 AND EXTRACT(HOUR FROM ${localTime}) NOT BETWEEN 14 AND 17)
  ))`;
}
