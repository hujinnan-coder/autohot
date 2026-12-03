-- 精选健康日检（站长 2026-12-03）：昨日归组延迟分布 / 无持卡事实 / restates 判定 / 当天卡数。
-- 用法：docker exec aihot-db-1 psql -U $POSTGRES_USER -d $POSTGRES_DB -f /tmp/selection-health.sql
\echo == 归组延迟（昨日判定的 same-fact，发布→判定）==
SELECT count(*) FILTER (WHERE j.created_at - coalesce(j.published_at, j.discovered_at) < interval '30 min') AS within_30m,
       count(*) FILTER (WHERE j.created_at - coalesce(j.published_at, j.discovered_at) BETWEEN interval '30 min' AND interval '2 hours') AS m30_2h,
       count(*) FILTER (WHERE j.created_at - coalesce(j.published_at, j.discovered_at) BETWEEN interval '2 hours' AND interval '6 hours') AS h2_6,
       count(*) FILTER (WHERE j.created_at - coalesce(j.published_at, j.discovered_at) > interval '6 hours') AS over_6h,
       max(j.created_at - coalesce(j.published_at, j.discovered_at)) AS worst
FROM (SELECT d.created_at, a.published_at, a.discovered_at
      FROM grouping_decisions d JOIN articles a ON a.id = d.article_id
      WHERE d.created_at >= current_date - 1 AND d.verdict IN ('same-fact','same-url','same-card')) j
WHERE j.created_at >= current_date - 1;

\echo == 无持卡行的精选事实（应恒 0；非 0 跑 scripts/reseat-all.ts --apply）==
SELECT count(*) AS facts_without_holder FROM (
  SELECT p.fact_id FROM publications p
  WHERE p.selected AND p.visibility = 'public' AND p.fact_id IS NOT NULL
  GROUP BY p.fact_id HAVING count(*) FILTER (WHERE p.seat AND p.selected) = 0
) t;

\echo == restatesOthers / fullerSource 新判定（近 24h）==
SELECT count(*) FILTER (WHERE restates_others) AS restates, count(*) FILTER (WHERE fuller_source) AS fuller,
  count(*) AS joined FROM fact_articles WHERE created_at >= current_date - 1 AND created_at >= '2026-12-03';

\echo == 当天进入精选的事实数（对照 40 卡配额）==
SELECT count(DISTINCT fact_id) AS facts_today FROM publications
WHERE selected AND visibility = 'public' AND fact_id IS NOT NULL
  AND sort_at >= current_date AND sort_at < current_date + 1;

\echo == 当天被 40 卡配额裁掉的精选事实数（进入精选但排不进当天前 40 卡）==
WITH ranked AS (
  SELECT gk, anchor, row_number() OVER (PARTITION BY beijing_day ORDER BY anchor DESC) AS rn
  FROM (
    SELECT 'f' || p.fact_id AS gk, sort_at AS anchor,
      to_char(sort_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') AS beijing_day
    FROM publications p WHERE p.selected AND p.visibility = 'public' AND p.fact_id IS NOT NULL
      AND sort_at >= current_date - interval '2 days'
    ORDER BY gk, anchor
  ) t
)
SELECT beijing_day, count(*) AS facts_of_day, count(*) FILTER (WHERE rn > 40) AS cut_by_cap
FROM (SELECT gk, anchor, rn, to_char(anchor AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') AS beijing_day FROM ranked) x
GROUP BY beijing_day ORDER BY beijing_day DESC LIMIT 3;

\echo == 持卡稿被判「转述」的卡（近 30 天；当事人帖和事实内唯一过线稿属正常，第三列应恒 0）==
SELECT count(*) AS cards,
       count(*) FILTER (WHERE fa.restates_others) AS restating_holders,
       count(*) FILTER (WHERE fa.restates_others AND NOT (s.tier = 'T1' OR s.tags && ARRAY['高管','官方号'])
                        AND EXISTS (SELECT 1 FROM fact_articles fa2 JOIN publications p2 ON p2.article_id = fa2.article_id
                                    WHERE fa2.fact_id = fa.fact_id AND fa2.role <> 'mention' AND p2.selected AND p2.visibility = 'public' AND p2.timeline_at < p.timeline_at)) AS restating_over_earlier_selected
FROM publications p JOIN fact_articles fa ON fa.article_id = p.article_id JOIN facts f ON f.id = fa.fact_id JOIN sources s ON s.id = p.source_id
WHERE p.seat AND p.selected AND p.visibility = 'public' AND f.created_at > now() - interval '30 days';

\echo == 当事人帖（高管/官方号微博）昨日入站评分分布（≥42 过线 / 30–41 差一点 / <30；供评分层豁免宽度的复盘）==
WITH party AS (
  SELECT id FROM sources WHERE id LIKE 'weibo-%' AND tags && ARRAY['高管','官方号']
  UNION SELECT 'weibopage-' || substr(id, 7) FROM sources WHERE id LIKE 'weibo-%' AND tags && ARRAY['高管','官方号']
)
SELECT count(*) FILTER (WHERE an.score >= 42) AS passed, count(*) FILTER (WHERE an.score >= 30 AND an.score < 42) AS near_miss,
       count(*) FILTER (WHERE an.score < 30) AS below_30, count(*) AS scored
FROM articles a JOIN LATERAL (SELECT score FROM analyses x WHERE x.article_id = a.id ORDER BY input_revision DESC, id DESC LIMIT 1) an ON true
WHERE a.source_id IN (SELECT id FROM party) AND a.discovered_at >= current_date - 1 AND a.discovered_at < current_date;

\echo -- 差一点（30–41）的当事人帖，逐条看有没有被挡掉的重要官宣（最多 15 条）
WITH party AS (
  SELECT id FROM sources WHERE id LIKE 'weibo-%' AND tags && ARRAY['高管','官方号']
  UNION SELECT 'weibopage-' || substr(id, 7) FROM sources WHERE id LIKE 'weibo-%' AND tags && ARRAY['高管','官方号']
)
SELECT s.name, an.score, left(coalesce(a.title, ''), 40)
FROM articles a JOIN LATERAL (SELECT score FROM analyses x WHERE x.article_id = a.id ORDER BY input_revision DESC, id DESC LIMIT 1) an ON true JOIN sources s ON s.id = a.source_id
WHERE a.source_id IN (SELECT id FROM party) AND a.discovered_at >= current_date - 1 AND a.discovered_at < current_date
  AND an.score >= 30 AND an.score < 42
ORDER BY an.score DESC LIMIT 15;
