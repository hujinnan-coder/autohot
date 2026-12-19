# 微博补链、采集巡检与精选评测验收记录

2026-12-16。以 `415f6987` 为基线复核 `dc0e9b39`、`c2494517` 及工作期间增加的 `65b65c90`。前两项涉及分享、主题与热榜，最近一项已修正重汽列表日期、详情日期与可验证短讯正文。保留上述变更和已有工作区内容。下列测试均在临时副本运行，未接触生产库、真实信源、模型服务、消息服务、历史金标或凭证。

| 编号 | 原因与处理 | 状态 |
| --- | --- | --- |
| P0-04 | 原创候选没有随可用集合扣减，转发链接可能取自正文，修改链接与重发分两次提交。现按当前版本核实唯一匹配，持久保存待办，原子更新公开结果与必要的归组任务。 | 已修复并验证 |
| P1-01 | 巡检只比存在和启用，合并栏目后默认不排序，标题子串可误伤技术报道。现有字段差异、采集质量、跨栏目回填、标签过滤及本地复现。实际配置差异与线上过滤效果尚无授权核对。 | 已修复待环境验证 |
| P2-01 | 标注缺信源标签等输入，评测遗漏规则排除。新增首次快照、复核筛选与分组指标。保留现有阈值，外文 X 维持全部不自动精选，未重评历史记录。 | 部分解决 |

## P0-04 补链和恢复

基线 `modules/weibo-monitor/backend/resolve-links.ts:157–160,167–170,176–180,191–195`。原创用另一个数组，文章只取前 60 字。重复命中时下标可能是 -1。补链后的重发在另一个事务中失败，已是真链接的记录就不会再被扫描到。

```ts
if (updated.count) {
  // 发布过的条目，读者看到的地址随事务一起改；还没发布的只改条目地址，第一次发布留给分析。
  if (await setPublicationUrl(tx, article.article_id, url)) publishedIds.push(article.article_id);
  available.splice(available.indexOf(post), 1);
  resolvedIds.push(article.article_id);
```

现有 `modules/weibo-monitor/backend/timeline.ts:92–101,120–122` 分开读取本帖与被转帖的“全文”控件。解析接口卡片时排除明确不属于该 UID 的内容。原文与历史 mid 相矛盾、同文同刻无法消歧、多个条目命中同一 mid 时保留待确认。无法取得真链接的微博仍受原有精选准入限制。

`modules/weibo-monitor/backend/resolve-links.ts:212–247` 在锁定信源及按 id 排序的条目后重读正文，核查版本和已占用的 URL、身份键。所有候选使用同一集合。

```ts
const post = repost
  ? matchRepost(repost, body.replace(/\s+/g, ""), posts)
  : matchMblog(stripTags(body) || stripTags(article.title), posts, article.published_at ?? article.timeline_at);
if (post && !used.has(statusUrl(post.mid))) matches.set(post.mid, matches.has(post.mid) ? null : article);
```

`modules/weibo-monitor/migrations/0220_weibo_link_pending.sql` 只建一张空表，主键为条目，mid 唯一。短暂可见的首屏匹配先入表，释放信源锁再逐项处理。已发布条目在单个事务中校验版本和信源，更新地址、发布投影及其同步副作用，必要时重入现有归组队列。未发布的仅更新地址。保留人工归属、明确的历史导入和失败待处理状态。旧归组判断在 URL 或版本变化后失效。取消或失败会回滚当前条目，保留待办。`modules/weibo-monitor/server.ts:15–19` 原每小时 17 分及 47 分的任务先恢复待办，再抓新链接。

`modules/weibo-monitor/backend/resolve-links.ts:186–190`

```ts
  await republishTx(tx, articleId);
  if (needed.count) await enqueue(QUEUES.group, { articleId }, { singletonKey: articleId }, tx);
}
signal.throwIfAborted();
return true;
```

复审发现真链接重扫可能新建条目。现由 `modules/weibo-monitor/backend/scan.ts:111–120` 避让已认领的 mid，并在 `packages/backend/src/content/materials.ts:214–221` 复用已补链记录的身份键。旧占位地址仍能认回原条目。

本地证据见 `tests/seats.test.ts:187–379`、`tests/grouping-reliability.test.ts:393–433`、`modules/weibo-monitor/tests/weibo-monitor.standalone.test.ts`。同前缀的甲帖修复前误配 701，修复后甲为 702、乙为 701。同文同刻的歧义项保留占位。转发中的正文引用曾误取 12，现不取。相似转发与矛盾历史 mid 的三条夹具现正确补两条，保留一条。并发两作者竞争同一 mid 共成功一次。归组前、中、后补链三种顺序都只排一项归组任务，最终并入同一个事实，精选变更账本没有重复卡。通过测试库触发器强制发布失败，两项地址均回滚，取消恢复不会消费任务，修改版本后恢复仅更新仍匹配的一项，重复恢复为零。另经 v1 快照和增量验证真实地址。

## P1-01 只读漂移与采集

保留 `scripts/seed.ts:25–37` 的 `ON CONFLICT (id) DO NOTHING`。日程 `apps/worker/src/schedules.ts:60` 每日 09:30 调用 `packages/backend/src/operations/source-drift.ts:10–22`。只读命令 `node scripts/source-drift.ts` 使用相同查询，输出差异与质量，不写任务记录。仅输出白名单配置名称，未知键合并为 other，headers 和 bodyJson 不展开。最近一次有配置的管理审计与当前值相符时，单列此次真正修改的字段。缺审计、手工 SQL 或后续修改都不能推断为站长授权，仍需逐项复核。

### 存量信源复核

按清单默认分级 T2 核对数据库 tier。最近一次改分级和最近一次改采集配置分别核实，避免其中一项掩盖另一项。分级会影响入选门槛和推送资格，需核对审批记录及历史内容，禁止整批覆盖。采集间隔会由 adaptIntervals 动态调整，应单独检查实际等待时间。

两侧均启用时，巡检用行业规则 excludeAutoSelection 判断标签或采集类型变更的影响。autoSelection 为 unexpectedlyAllowed 表示库中少了自动精选限制，unexpectedlyBlocked 表示库中多了限制。停用源仍报告标签差异。日常提醒的前 12 项优先显示放宽的自动精选限制、全文权限、参与方式和启停差异，完整清单用只读命令查看。普通差异告警后首次发现自动精选限制失效或全文权限变化，将优先提示站长，静默时段仍然生效。同一类风险持续存在时保持原来的每日提醒间隔。

处理时先核对环境和最近编辑，备份本次要改的字段，再通过后台按版本更新。复查审计、待处理队列和历史精选。清单停用只停止后续自动采集，历史稿和转载许可分别审核。重复运行 seed 不会替换已入库源的配置。

`packages/backend/src/operations/source-drift.ts` 监控已启用 T1 及 `site/site.ts:230` 中额外关注的源。最近已结束一次采集的状态和耗时、最后成功时间单列。近 24 小时按发现时间统计新增，含发布时间且正文或摘要非空计为可用。正文完整率为状态 ok 且正文非空数除以需正文的条目数，分母为零时留空。缺发布时间和来源声称时间超出既有容差单列。测试两条样本得到 2000 毫秒、可用 1、正文完整率 0.5、缺时间 1、未来时间 1。这些量仅检验统计口径。

`packages/backend/src/sources/collect.ts:82–85` 修复原来只有显式指定排序才按时间回填的问题。`sources/json-list.ts:186–198,258–259` 维持顺序请求，以及任一栏目失败整轮报错，将外部文号限定在栏目内。栏目与条目原始链接都必须可区分。

```ts
// 多栏目先合并按原文时间稳定排序，再去重、限首次回填数。显式指定保留栏目顺序时沿用配置。
if (source.config.sortByPublishedAt ?? (source.kind === "json_list" && source.config.sectionIds?.length > 1)) {
  candidates.sort((a, b) => (b.publishedAt?.getTime() ?? -Infinity) - (a.publishedAt?.getTime() ?? -Infinity));
}
```

| 核查对象 | 证据与结果 |
| --- | --- |
| 国家金融监督管理总局 `web-nfra-news` | 清单第 2537 行起为 16 栏目，详情含 docId 和 itemId。`tests/collection.test.ts:762` 用 16 个本地栏目、同文号及限量 3，原首批为 1、2、3，现为 16、15、14。第 9 项失败时入库 0、游标不变、失败数 1。恢复从头读取，连续三次新增 3、13、0，版本均为 1。 |
| 汽标委 `web-catarc-consultations` | 第 41306 行起。使用实际配置和本地假地址，验证 POST 分页、data.list、毫秒时间和详情前缀过滤。 |
| 中华网汽车 `web-china-auto` | 第 15406 行起。用清单选择器验证移动列表改写到桌面原文链接，本地模拟移动详情验证中文发布时间。 |
| 重汽 `web-sinotruk-official-news` | 第 4068 行起。保留并行提交 65b65c90 的列表日期和详情 PubDate 规则，夹具验证旧日期没有盖过列表发布日期。 |
| Rapporteur `rss-rapporteur` | 第 1617 行改用独立栏目标签。原标题子串 VOLTAGE 误伤 high-voltage，现 3 条技术标题保留，3 条明确栏目标题过滤。库中原配置需另行审核同步。 |

验收见 `tests/sources.standalone.test.ts`、`tests/source-rules.test.ts`、`tests/extraction-consistency.test.ts`。未向真实网站请求。

## P2-01 金标与评测

基线 `modules/labeling/backend/marks.ts:131–135` 只有类型、分级、一手、语言，且正文和摘要混存。现 `modules/labeling/backend/marks.ts:135–171` 在同一快照读取当前版本的分析和线上输入，记录来源、时间精度、作者、正文与摘要、帖子和引用，仅保存媒体类型。重标只调整人工判断、价值、备注和操作信息。保留首次材料和评分引用，旧标注没有原评分引用时不混入新模型判断。明确撤销后再标才会重新取样。

```ts
const sourceFacts = {
  sourceKind: a.source.kind, sourceTier: a.source.tier, firstParty: a.source.firstParty, language: row.language,
  tags: a.source.tags, selectionClass: a.source.selectionClass, fetchesBody: a.source.fetchesBody,
};
```

`scripts/eval-selection-core.ts:53–76,111–113,122–131` 重建输入，按来源、内容类型、事件标签分组，另报历史标签缺失与覆盖率。复核队列见 `modules/labeling/backend/marks.ts:80–91`。临界包括均分到线或两次跨线，可能漏选包括人工判该选或至少一次过线、模型未选，冲突包括分数与规则、人工与自动判断不一致。盲标仍不显示分数。

```ts
falsePositiveRate: m.fp + m.tn ? round(m.fp / (m.fp + m.tn)) : null,
falseDiscoveryRate: m.fp + m.tp ? round(m.fp / (m.fp + m.tp)) : null,
falseNegativeRate: m.fn + m.tp ? round(m.fn / (m.fn + m.tp)) : null,
```

基线 `packages/backend/src/editorial/analyze.ts:660–663` 注释提到国内事项，实际判断未区分地域。

```ts
// 「外文」标签的 X 账号（海外分析师与媒体的个人号）对国内事项的报道照常评分、进事件页与
// 首页时间线，但不判精选——精选里国内事项由国内权威媒体的报道承载（站长 2026-12-13）。
// 放在复核之后：复核不能恢复它；国内媒体的报道不受影响。
if (input.source.kind === "x_search" && input.source.tags?.includes("外文")) out.selected = false;
```

保留线上执行范围，`industry/selection.ts:77–90` 的类别和规则被线上、评测共用，`scripts/eval-selection.ts:68–72,133` 的正式评估与扫描都应用排除。首页及热点的展示规则是另一层。四类账号经导出、重载、生成提示词后与当前线上相同。CLI 独立进程模拟三件同分样本，外文 X 报国内与海外都不入选，国内 X 同文过线入选。报告衡量单稿预筛、分数和来源规则，不含写作、去重、人工发布、席位与页面范围。没有真实标签时不推算线上准确率，更未将历史 93% / 84% / 70% 当成本次实测。

**站长确认 1A（2026-12-16）**。外文 X 报道国内及海外事项均不自动入选，采集和评分保留。后续可按两类样本分别评估海外独家漏选情况。真实样本导出和付费评估需另行授权。

## 本地验证、发布与回滚

Node.js 24.22.3，临时 PostgreSQL 回环库，每文件独立副本，临时数据目录，本地模型与 HTTP 桩。主探针为下列命令，全部 227 项通过，失败、取消、跳过均为 0。故障注入用例会输出预期错误日志。另在副本分别运行 `node_modules/.bin/tsc -p` 加 `packages/backend`、`modules`、`tests`、`scripts`、`site`、`industry`，全部退出 0。迁移检查 `node scripts/check-migrations.ts --base HEAD` 输出 `migration history and online safety checked`。未做线上性能或节省测量。

```sh
node --test-global-setup=tests/databases.ts --import ./tests/databases.ts --test --test-timeout=60000 tests/seats.test.ts tests/grouping-reliability.test.ts modules/weibo-monitor/tests/weibo-monitor.standalone.test.ts tests/collection.test.ts tests/sources.standalone.test.ts tests/source-rules.test.ts modules/labeling/tests/labeling.test.ts tests/analyze.test.ts tests/selectbench-consistency.test.ts tests/extraction-consistency.test.ts tests/article-components.standalone.test.ts tests/ingest.test.ts
```

授权后先用只读角色运行信源检查命令，核对管理员差异、最近失败和质量。需改已有信源时保存当前版本并通过既有管理员版本校验按字段应用，复查差异和下一轮采集。不要整份覆盖或把 seed 当作同步。旧版 worker 不认识新增字段，先上线支持该字段的版本，再调整已入库源。回退时先还原本次变更的字段。

含微博模块的部署先按迁移约定建待办表，再切换 worker 与 API。监控积压和投影不一致，确认原 17/47 分任务运行。回滚前暂停补链并确认待办情况，保留新表和金标快照。旧版缺少中断恢复与争用保护，未决项须交由修正版本继续处理。无需回填、删除、重发历史稿或改变真实开关。对已存在的历史错配不自动合并。样例只读查询只输出计数，需在获准环境运行，第二条仅适用于新迁移后。

```sql
BEGIN READ ONLY;
SELECT count(*) AS duplicate_mids FROM (
  SELECT substring(url FROM '/status/([0-9]+)') AS mid
  FROM articles WHERE url ~ '^https://m[.]weibo[.]cn/status/[0-9]+([?#/]|$)'
  GROUP BY 1 HAVING count(*) > 1
) d;
SELECT count(*) AS pending, min(created_at) AS oldest FROM weibo_link_pending;
SELECT count(*) AS stale_projection
FROM articles a JOIN publications p ON p.article_id = a.id
WHERE a.source_id LIKE 'weibopage-%' AND a.url IS DISTINCT FROM p.url;
SELECT count(*) AS marks, count(*) FILTER (WHERE NOT (source_facts ? 'tags')) AS missing_tags
FROM labeling_marks;
ROLLBACK;
```
