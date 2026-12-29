import { BEIJING_TIMEZONE } from "@aihot/contracts/time";
import { sql } from "../db.ts";
import { HOLIDAYS } from "../lib/china-holidays.ts";
import type { Finding } from "../notify/feishu.ts";
import type { AlertState } from "./alerts.ts";

// 公众号和微博有一天一轮的账号，半日窗口可能正好错开。其余渠道按半日和前三周同一时段比。
const CHANNELS = {
  weibo: "微博",
  wechat: "公众号",
  x: "X",
  official: "官网和行业机构",
  media: "媒体及其他网页",
} as const;
type Channel = keyof typeof CHANNELS;
const MIN_USUAL = 10;
const LOW_SHARE = 0.2;
const PREFIX = "content.channel.";

/** 只查“正常抓取却少收稿”。停采、缺历史、调频或转成抓取失败，都不能证明已恢复。 */
export async function channelFlow(now: number, open: AlertState, unverified: Set<string>): Promise<Finding[]> {
  for (const key of Object.keys(open)) if (key.startsWith(PREFIX)) unverified.add(key);
  if (process.env.COLLECT_ENABLED !== "true") return [];

  // 先按当前启用名单取四个短窗口。两张大表分别用 (source_id, 时间) 索引，不把抓取次数乘进稿数。
  const rows = await sql<{
    channel: Channel; hours: number; recent: number; usual: number; sources: number; ok: number; runs: number; examples: string[];
  }[]>`
    WITH channels AS (
      SELECT s.id, s.name, CASE
        WHEN s.id LIKE 'weibo-%' OR s.id LIKE 'weibopage-%' THEN 'weibo'
        WHEN s.kind = 'mp_account' THEN 'wechat'
        WHEN s.kind = 'x_search' THEN 'x'
        WHEN s.kind = 'external' THEN NULL
        WHEN s.tier = 'T1' OR s.tags && ARRAY['官方', '行业组织'] THEN 'official'
        ELSE 'media' END AS channel
      FROM sources s WHERE s.enabled AND s.participation_mode = 'editorial'
    ), periods AS (
      SELECT week, ${new Date(now)}::timestamptz - week * interval '168 hours' AS until
      FROM (VALUES (0),(1),(2),(3)) w(week)
    ), sampled AS (
      SELECT c.id, c.name, c.channel, period.hours, p.week, a.n, r.ok, r.runs
      FROM channels c CROSS JOIN periods p
      CROSS JOIN LATERAL (SELECT CASE WHEN c.channel IN ('weibo','wechat') THEN 24 ELSE 12 END AS hours) period
      CROSS JOIN LATERAL (
        SELECT count(*) AS n FROM articles
        WHERE source_id = c.id AND NOT backfill
          AND discovered_at > p.until - period.hours * interval '1 hour' AND discovered_at <= p.until
      ) a
      CROSS JOIN LATERAL (
        SELECT count(*) FILTER (WHERE status = 'ok') AS ok, count(*) AS runs FROM fetch_runs
        WHERE source_id = c.id AND status IN ('ok','failed')
          AND started_at > p.until - period.hours * interval '1 hour' AND started_at <= p.until
      ) r
      WHERE c.channel IS NOT NULL
        -- 国内休刊窗口不参与本期判断或历史基线。X 以海外信源为主，照常检查。
        AND (c.channel = 'x' OR NOT (daterange(
          ((p.until - period.hours * interval '1 hour') AT TIME ZONE ${BEIJING_TIMEZONE})::date,
          (p.until AT TIME ZONE ${BEIJING_TIMEZONE})::date, '[]') && ${HOLIDAYS}::datemultirange))
    ), successful AS (
      -- 整个渠道大多失败时交给抓取失败告警，不能只看幸存的几个源。
      SELECT channel FROM sampled WHERE week = 0 GROUP BY channel HAVING sum(ok) * 2 > sum(runs)
    ), comparable AS (
      -- 同一批信源在可比时段都确实抓过。本轮成功占多数，成功次数至少还有平时的一半。
      SELECT id, name, channel, max(n) FILTER (WHERE week = 0) AS recent,
             percentile_disc(0.5) WITHIN GROUP (ORDER BY n) FILTER (WHERE week > 0) AS usual
      FROM sampled GROUP BY id, name, channel
      HAVING min(ok) > 0 AND max(ok * 2 - runs) FILTER (WHERE week = 0) > 0
        AND max(ok * 2) FILTER (WHERE week = 0) >= percentile_disc(0.5) WITHIN GROUP (ORDER BY ok) FILTER (WHERE week > 0)
    ), totals AS (
      SELECT channel, hours, week, sum(n)::int AS items, count(*) FILTER (WHERE n > 0) AS producers,
             count(*) AS sources, sum(ok)::int AS ok, sum(runs)::int AS runs
      FROM sampled JOIN comparable USING (id, channel) GROUP BY channel, hours, week
    )
    SELECT totals.channel, hours, max(items) FILTER (WHERE week = 0) AS recent,
           percentile_disc(0.5) WITHIN GROUP (ORDER BY items) FILTER (WHERE week > 0) AS usual,
           max(sources) AS sources, max(ok) FILTER (WHERE week = 0) AS ok, max(runs) FILTER (WHERE week = 0) AS runs,
           ARRAY(SELECT c.name || ' ' || c.recent || '/' || c.usual || ' 篇'
                 FROM comparable c WHERE c.channel = totals.channel AND c.recent < c.usual
                 ORDER BY c.usual - c.recent DESC, c.id LIMIT 3) AS examples
    FROM totals JOIN successful USING (channel) GROUP BY totals.channel, hours
    HAVING count(*) FILTER (WHERE week > 0 AND producers >= 3) >= 2`;

  const findings: Finding[] = [];
  for (const row of rows) {
    if (row.usual < MIN_USUAL) continue;
    const key = PREFIX + row.channel;
    unverified.delete(key);
    if (row.recent >= row.usual * LOW_SHARE) continue;
    const name = CHANNELS[row.channel];
    // 直接提醒显示 action，派给处理端的事件显示 detail。
    const examples = row.examples.length ? `。可先查${row.examples.join("、")}（本期/同期中位数，按减少篇数排序）` : "";
    findings.push({
      key, level: "today", title: `${name}抓取成功，新增内容却大幅减少`,
      impact: `近 ${row.hours} 小时只收到 ${row.recent} 篇新稿，前三周可比时段的中位数是 ${row.usual} 篇，读者可能漏看更新`,
      heals: "尚不确定，需核实原站更新情况",
      action: `核对原站和入库记录${examples}`,
      detail: `${name}共 ${row.sources} 个可比信源，抓取成功 ${row.ok}/${row.runs} 次。只计非回填首收稿${examples}`,
    });
  }
  return findings;
}
