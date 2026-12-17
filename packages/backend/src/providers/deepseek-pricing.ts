import { BEIJING_TIMEZONE } from "@aihot/contracts/time";
import { sql } from "../db.ts";

/** A relay or a similarly named host need not honour the direct endpoint's prices. */
export function isDirectDeepSeek(baseUrl: string | undefined) {
  return URL.parse(baseUrl ?? "")?.origin === "https://api.deepseek.com";
}

// Extend the verified years only after checking both the tariff and the work calendar.
// 2027: 国办发明电〔2026〕10号. Both ends of each holiday range are inclusive.
const HOLIDAYS = `{
  [2026-01-01,2026-01-03],[2026-02-15,2026-02-23],[2026-04-04,2026-04-06],[2026-05-01,2026-05-05],
  [2026-06-19,2026-06-21],[2026-09-25,2026-09-27],[2026-10-01,2026-10-07],
  [2027-01-01,2027-01-03],[2027-02-05,2027-02-13],[2027-04-03,2027-04-05],[2027-05-01,2027-05-05],
  [2027-06-09,2027-06-09],[2027-09-15,2027-09-15],[2027-10-01,2027-10-07]
}`;
const ADJUSTED_WORKDAYS = [
  "2026-01-04", "2026-02-14", "2026-02-28", "2026-05-09", "2026-09-20", "2026-10-10",
  "2027-01-31", "2027-02-14", "2027-05-08", "2027-09-26", "2027-10-09",
];

/** Both the costs page and settlement use the attempt's Beijing start time. */
export function deepSeekOffPeak(startedAt: ReturnType<typeof sql>) {
  const localTime = sql`(${startedAt} AT TIME ZONE ${BEIJING_TIMEZONE})`;
  const day = sql`${localTime}::date`;
  return sql`(EXTRACT(YEAR FROM ${localTime}) IN (2026, 2027) AND (
    ${day} <@ ${HOLIDAYS}::datemultirange OR
    (EXTRACT(ISODOW FROM ${localTime}) IN (6, 7) AND NOT (${day} = ANY(${ADJUSTED_WORKDAYS}::date[]))) OR
    (EXTRACT(HOUR FROM ${localTime}) NOT BETWEEN 9 AND 11 AND EXTRACT(HOUR FROM ${localTime}) NOT BETWEEN 14 AND 17)
  ))`;
}
