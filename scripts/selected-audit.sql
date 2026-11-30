-- 精选查漏审计（配合每日 09:10 门槛观察使用）：生产库 docker cp 进 aihot-db-1 后
-- psql -U aihot -d aihot -f 执行。每段命中 0 行为正常；非零命中逐条人工核（参考下方判读）。
-- ① 转载标注扫描：近 7 天精选正文带「据国内媒体/来源：」的条目（按源聚合）。
--    判读：企业署名（来源：地平线/零跑/企业供图）、自署名（来源：汽车商业评论）、
--    外媒编译（据彭博社/金融时报，站长裁定正常评）都是合法形态；
--    只有「据新浪/每经/界面等国内媒体报道」的整篇转述才是问题——逐条看正文定夺。
SELECT s.name AS src, count(*) AS n
FROM publications p JOIN articles a ON a.id=p.article_id JOIN sources s ON s.id=a.source_id
WHERE p.selected AND a.timeline_at > now() - interval '7 days'
  AND (a.body_text ~ '来源[:：]|据新浪|据澎湃|据界面|据财联社|据每经|据第一财经|据网通社|据汽车之家|据易车|据网易|综合报道')
GROUP BY 1 ORDER BY n DESC;
-- ② 转述体漏网：近 24h 新评入选且正文点名国内媒体的条目（逐条人工核正文本体）。
SELECT s.name AS src, an.score, left(a.title, 36) AS title
FROM analyses an JOIN articles a ON a.id=an.article_id JOIN sources s ON s.id=a.source_id
WHERE an.created_at > now() - interval '24 hours' AND an.selected
  AND a.body_text ~ '据新浪|据澎湃|据界面|据财联社|据每经|据第一财经|据盖世|据网通社'
ORDER BY an.created_at DESC;
-- ③ 汇集体裁实效：近 24h 新评的盘点/汇总/周报类（selected 应为 false，若为 true 是压制失效样本）。
SELECT s.name AS src, an.score, an.selected, left(a.title, 36) AS title
FROM analyses an JOIN articles a ON a.id=an.article_id JOIN sources s ON s.id=a.source_id
WHERE an.created_at > now() - interval '24 hours' AND an.score IS NOT NULL
  AND (a.title ~ '一周新车盘点|探馆汇总|月度回顾|申报盘点|品牌周志|一周志|周报|早报')
ORDER BY an.created_at DESC LIMIT 10;
-- ④ AI 生成署名扫描：近 7 天精选正文带 AI 署名式样（第一电动「AI同学」教训；
--    注意「AI生成路书/影像」是车机功能描述、「埃安AION」是品牌名，均属误命中）。
SELECT s.name AS src, a.author, left(a.title, 36) AS title,
  substring(a.body_text from '.{0,20}(本文由AI|AI同学|AI快讯|由AI生成|AI编辑).{0,30}') AS hit
FROM publications p JOIN articles a ON a.id=p.article_id JOIN sources s ON s.id=a.source_id
WHERE p.selected AND a.timeline_at > now() - interval '7 days'
  AND a.body_text ~ '本文由AI|AI同学|AI快讯|由AI生成|AI编辑'
LIMIT 5;
-- ⑤ EXCLUDE_MP 源漏进精选的兜底闸（应为 0；非 0 说明投影链路有洞）。
SELECT s.name AS src, count(*) FROM publications p JOIN articles a ON a.id=p.article_id
JOIN sources s ON s.id=a.source_id
WHERE p.selected AND s.tier = 'EXCLUDE_MP' AND a.timeline_at > now() - interval '7 days'
GROUP BY 1;
