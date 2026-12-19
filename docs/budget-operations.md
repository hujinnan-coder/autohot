# 费用控制、回执和停机恢复

2026-12-16 在隔离副本复核。比较 `415f6987` 至 `65b65c90`，本范围中原有改动集中于 `packages/backend/src/content/extract.ts` 的日期和可验证短讯逻辑，保留该改动。本次没有改真实预算、计费单价、行业门槛、线上记录或服务开关。以下金额都是配置推导或本地用例。

## 复审结果和定位

下表的后端路径以 `packages/backend/src/` 为根。行号仅供本次定位，函数名可用于后续检索。

| 项目 | 根因与影响 | 修复位置和验证结果 |
| --- | --- | --- |
| P0-02 正文暂缓 | 付费补抓拒发被当成空正文，X 长文拒发还会用掉最后一次技术重试 | `content/extract.ts` 的 `extractFromUrl`、`jobs/content.ts` 的 `waitForCapacity`。实测从 `unconfirmed` 改回待取的 `pending`，两次原有技术失败保持为 2。恢复后两轮扫描只买一次需要的 X 正文。已修复并验证 |
| P0-02 中断补偿 | 同一版本正文已写入、任务尚未交接时中断，会一直重复提取。分析已提交、投影尚未发布时中断，旧精选可能保留 | `content/extract.ts` 第 899 行、`editorial/analyze.ts` 的分析提交事务、`jobs/content.ts` 第 165–222 行。普通页面、X 同文和无可用正文的三种中断各从零分析任务恢复到一个。重评已拦截的旧精选从零补发任务恢复到一个，错误标签不发布，连续重放不新增判断或计费。已修复并验证 |
| P0-02 主动暂停 | 信源任务把硬上限拒发计为技术失败，旧的归组和综述作业可能耗尽普通重试 | `sources/collect.ts`、`sources/mp.ts` 记录 `skipped`，`jobs/events.ts` 第 19–62 行按拒发窗口延迟。运行页分列手工停用、预算暂缓、供应商暂停、技术故障。已修复并验证 |
| P0-02 分层额度 | 原策略受硬上限截断，查新可能用完最后一元，设置页没有解释实际边界 | 站长已确认 5C。`site/models.ts` 中的 `spendLimits` 由付费准入、调度及后台成本页共用。输入金额时预览，保存仍走原有审计。真实预算与历史账本未变更 |
| P0-03 一次性脚本 | `65b65c90:scripts/rescore-non-auto-nodes.ts` 第 52、57、59–67 行，默认及预演也做分析，并由分析是否入选推断撤选结果 | 该批复核已结项，删除入口。没有批量预览或执行命令，也没有再次判定 49 条人工复核历史。后续单稿纠错用后台审计命令和正式队列，按公开投影核实。已修复并验证 |
| P0-03 回执归属 | 同一逻辑键的付费重购可换文章，先前的成本和恢复只认首位购买者，内容页还会展示下一次购买的金额 | `providers/receipts.ts` 第 799、839、855 行、`admin/content.ts` 第 207–221 行、`admin/costs.ts`、`admin/runs.ts`、`operations/alerts.ts` 的 Jina 月度统计。实测首购 3 元，复用文章由错误显示 3 元变为无新增金额，后续 4 元重购不改变旧记录。新买家未知结果仅唤醒当前版本。已修复并验证 |
| P1-02 退出与心跳 | 单独限制队列耗时，末尾写停机标志、释放锁、关池可能阻塞。首次无心跳没有计时起点，夜间恢复可能被下一次故障吞并 | `apps/worker/src/main.ts` 第 71–137 行、`operations/watch.ts` 第 39 行。独立子进程阻塞停机心跳，失锁约 55.5 秒退出，返回 75。模拟首次停机、夜间恢复再故障、晨间依次补发、失败重送。已修复并验证 |
| P1-02 运行视图 | 新装站点没有队列表，运行页直接读取会报错。手工余额未扣快照后消耗 | `admin/runs.ts` 第 24–30、55–102 行和 `operations/balances.ts` 第 92–110、233–278 行。只读检测 `pgboss.job` 和 `pgboss.schedule`，缺表时明确显示尚未初始化，队列数量为未知，其他错误继续抛出。余额估算不全显示未知。已修复并验证 |

### 月度保护线

2026-12-17 站长指定 AutoHot 全站月度硬上限为 **1500 元**。在每个部署环境的后台「成本 → 月度硬上限」保存，保留已核实的美元汇率，回读 `cost.hardCap.monthlyCNY` 确认为 1500。软预算和调用频率不变。已结算与在途合计达到 1462.50 元后，付费查新及辅助任务暂停，最后 37.50 元只供核心任务使用。调低上限不清零当月账本。下表其他金额仅为对照测试。

`operations/spend-pace.ts` 以北京日计算，日目标取 60 元和月度硬上限除以当月天数的较小值，月目标取 1860 元与当月目标之和的较小值。给定足够硬上限，28、29、30、31 天分别对应 1680、1740、1800、1860 元。软预算只提醒。节奏预测包含在途预留，生产的分钟采样只用于调度。实际付费逐笔在原有事务锁中核算已有结算、有效预留、期初、核对过的差额及本次上界。等于上限可以发送，超出拒发，未定价或美元缺汇率也会拒发。

| 硬上限（元） | 辅助调用总占用上限 | 付费查新总占用上限 | 仅核心任务可用区间宽度 |
| ---: | ---: | ---: | ---: |
| **1500** | **1462.50** | **1462.50** | **37.50** |
| 1800 | 1755 | 1755 | 45 |
| 1950 | 1900 | 1901.25 | 48.75 |
| 2000 | 1900 | 1950 | 50 |
| 3000 | 1900 | 1950 | 1050 |

**2026-12-16 站长确认 5C。** 原来 1800、1950 元两个硬上限下，付费查新均可耗尽全月额度。现有硬上限时，至少保留最后 2.5% 给评分、归组、日报等核心任务。付费查新线取硬上限的 97.5% 与 1950 元中较小者，按回执账本精度向下取到百万分之一元。辅助线取查新线和 1900 元中较小者。未设置硬上限时分层保护不生效。免费调用不占用金额，付费请求仍需通过既有回执、频率和费用检查。

各层都看全站累计占用，表内金额不能相加。公众号付费列表与新发现稿件的正文都受查新线约束。已入库公众号文章在本轮列表中的限次正文重试仍按原有核心任务口径执行，共用旧回执身份。通用正文补采、翻译等辅助处理受辅助线约束。若本月已占用 1790 元，再把硬上限调至 1800 元，核心任务实际只剩 10 元。已结算与在途款项不会因改变策略而退回。低预算的调度按查新线平摊到当月每一天比较，不会只因设置了预留就在月初暂停普通综述。总运行目标仍按原来的日、月目标计算。

**上线前复核。** 在获批的只读副本中按北京时间归月，按尝试发起时间依次叠加期初、已核对差额、在途预留和结算变化。逐笔比较旧保护线与新保护线，列出首次出现差异的时间、受影响的付费信源数量、暂停时长及月底尚待处理的核心任务。无法还原结算时点的尝试要单列估计范围。不要把未发送的预留额当成节省金额。本轮只用合成金额和本地桩，未读取真实账单或更改线上额度。

`providers/deepseek-pricing.ts` 与结算逻辑按请求发起的北京时间识别 2026、2027 年已配置的节假日、调休和错峰时段。仅对直连指定官方域名、没有服务商实际账单的适用调用折算。未核实的年份沿用峰值估算，不凭周末推定优惠。续年应先取得并记录供应商生效日期、适用模型和时段，再核对当年节假日及调休，分年份维护并重跑 `tests/receipts.test.ts`、`tests/admin-costs.test.ts`、`tests/processing-recovery.test.ts`。2026-12-17 对照 [DeepSeek 定价](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/) 和 [2027 年放假安排](https://www.forestry.gov.cn/lyj/1/szxx/20261105/695102.html) 补齐下一年。调休上班的周末继续按工作日保守估算，按实际账单复核差异。日历修正不计作节省。

## 恢复操作

1. 先看后台「运行」的队列初始化、心跳、最近成功、上次恢复、重点信源、暂缓原因、最早记录和下一次检查。来源仅有最近拒发记录，部分归组任务没有可靠起点，页面显示可证实的时间或未知。运行页以最近 24 小时发现的编辑稿统计积压。人工覆盖排除在分析差异提示外，分析未选但仍公开入选属于待核对样本，不能据此自动撤稿。
2. 在「成本」核实本月结算、占用、硬上限和单价。金额暂缓按拒发窗口复查，月度和优先级拒发通常为一小时，预留释放或北京月切换后下一轮重新判定。缺单价或汇率需经授权补齐。未知结果保持占用，只有确认未收费才释放相应额度，已有备用接管的主回执不可重复释放。
3. 正文无可用内容、供应商暂不可用、普通请求错误和预算暂缓分开处理。预算暂缓保留已有技术失败计数。按文章版本、待办步骤、人工批次和撤稿状态复查。普通扫漏保留最新 450 和最旧 50 条，另从已到期的暂缓任务中按人工纠错、实时重点源或已精选稿、发现时间取 27 条，并为最早待处理的保留 3 条。队列并发上限为正文 4、分析 6、归组 1。首轮历史稿仅在已知下一时段更便宜时分散延迟。
4. 单稿复查用「内容」中的实际公开结果、分析版本及人工覆盖核对。重评带独立批次，可能产生新费用。正文清理后相同请求也可能重购。保存过的合法空响应仍可复用。账单以逐次流水为准。对迁移前已被清理且没有原本购买者记录的重购，无法无损反推实际归属，不做推断性回填。
5. 手工 SocialData 快照以录入时间为起点，扣除之后同服务的真实调用流水。即使快照早于图表窗口也会扣除。币种不一致或有未明确计费的流水时余额和天数为未知。日均按所选窗口有调用的北京日计算，运行页按七天，结果只作估算。站外共用账户消耗和充值需要重新核实快照。
6. 进程正常退出总上限 510 秒，含 470 秒队列排空、30 秒额外等待和 10 秒尾部余量，短于 Compose 的 515 秒宽限期。失锁时总上限缩短到 55 秒，先启动的停机路径保留原先异常退出码。超时日志标明阶段，排查未完成任务后依照回执状态恢复。首次无心跳从第一次观察起计时，超过 30 分钟告警。两个进程同时停止时仍需外部存活监控。

## 发布、回滚与观测

先按仓库迁移命令执行以下三个独立在线迁移，再部署匹配的后端、Worker 和管理前端。检查并发索引有效，避免旧 Worker 与新恢复作业并存。

- `0220_receipt_attempt_subject.sql` 给 `receipt_attempts` 增可空文本。旧值为空时回退逻辑回执归属，新调用明确无归属时用空串区分。
- `0221_article_processing_wait.sql` 给 `articles` 增可空 JSONB，记录等待原因、步骤、版本、起点和已提交待发布的判断。两列均不重写历史数据。
- `0222_article_processing_wait_idx.sql` 仅对有暂缓标记的稿件并发建部分索引，使已完成分析的待发布记录不必只依赖旧的 new/failed 索引。

`packages/contracts/src/admin.ts` 新增队列初始化、健康指标、快照来源、可空估算、回执清理状态和逐次币种字段。管理后台通过原 API 读取。观察记录保存在 `watchdog.observed.api` 和 `watchdog.observed.worker`，与已发送通知状态分开。公开投影补发使用已有事务和缓存失效通知。没有重刷全站缓存或批量改写历史稿。

若需回滚，先暂停新版 Worker 接单并排空，确认待发布判断、暂缓任务、未知回执及队列里的 `resumeRevision` 作业。旧版不认识这些保护字段，不能让旧 Worker 直接消费。优先从新版完成必要的补发，或保持付费与采集关闭后修复前滚。回退应用时保留增量列、索引、账本和观察记录，两端管理契约配套回退。勿清空队列、回执、预留或通过重新跑旧脚本修复。

可在已获批准的隔离副本对照下列只读统计。若要估算查询代价，应在接近实际规模的副本上用 `EXPLAIN (ANALYZE, BUFFERS)` 观察扫描行数、缓冲读取和运行页刷新压力。本次没有生产查询计划或费用下降实测，未验证真实账单、外部通知投递及线上切换。

```sql
SELECT processing_wait->>'step' AS step, processing_wait->>'window' AS reason,
       processing_state, count(*) AS pending, min(processing_retry_at) AS next_check
FROM articles WHERE processing_wait IS NOT NULL GROUP BY 1, 2, 3;

SELECT status, count(*) AS attempts, sum(reserved_cny) FILTER (WHERE settled_cny IS NULL) AS reserved,
       sum(settled_cny) AS settled
FROM receipt_attempts
WHERE origin = 'live'
  AND started_at >= date_trunc('month', now() AT TIME ZONE 'Asia/Shanghai') AT TIME ZONE 'Asia/Shanghai'
GROUP BY status;
```

第二条只统计本月流水。后台硬上限口径还会计入期初和已核定的差额。

## 本地验证记录

5C 的纯函数核对使用 Node.js 24.22.3，对 1,250,005 组合成金额逐项比较新分层函数与整数算式。金额覆盖微元、分及 2000 元上下的边界，查新与辅助额度均符合目标。付费准入和并发测试见 `tests/receipts.test.ts`，公众号新稿和已有稿重试的区分见 `tests/dajiala.test.ts`。下表为批准 5C 前的历史回归记录。

Node.js 24.22.3，回环 PostgreSQL 端口 56482，每个数据库测试文件单独克隆。所有外部依赖用本地桩。各轮有重叠，不能把总数相加。以下列出 Node 测试参数，每个简称展开为 `tests/<简称>.test.ts`，筛选项经 `--test-name-pattern` 用正则或连接。前缀为 `node --test-global-setup=tests/databases.ts --import ./tests/databases.ts --test`。前后两轮表示在修复前后分别运行。

| 轮次 | 文件参数和筛选条件 | 通过/失败/跳过 | 说明 |
| --- | --- | --- | --- |
| budgetpre | extraction-consistency | 11/1/0 | 复现预算被写成未确认 |
| budgetv1 | extraction-consistency,error-page-extraction,processing-recovery,receipts,x-article,analyze | 115/0/0 | 修复后首次回归 |
| budgetv2 | queue-recovery,admin-balances,alerts,x-shards,source-health,dajiala,receipts,admin-costs | 157/0/0 | 含失锁和数据库阻塞，179.60 秒 |
| budgetv3 | watchdog,agent-wake,extraction-consistency,processing-recovery,admin-balances,error-page-extraction,grouping-reliability | 93/1/0 | 共享回执用例暴露运行页 SQL 别名错用 |
| budgetv4 | 同上，加 admin-ops | 102/0/0 | 同时修复历史未知回执无编号兼容 |
| budgetv5 | processing-recovery,admin-ops,model-failover,delivery-resolution,alerts,extraction-consistency,grouping-reliability,receipt-shutdown,collection-detail-budget,source-health,receipts | 169/0/0 | 付费与恢复 |
| budgetv6 | grouping-reliability,admin-ops,processing-recovery,admin-balances,watchdog,extraction-consistency,receipts,model-failover,x-shards,collection-detail-budget | 137/0/0 | 采集、投影和归组 |
| budgetv7 | admin-ops,alerts,processing-recovery,admin-costs,admin-balances | 78/0/0 | 人工覆盖及 Jina 重购 |
| budget7b、7c | processing-recovery，筛选 a pruned receipt charges | 各 0/1/0 | 第一次夹具使用无效分析来源，改为 model 后复现跨文章重复展示 3 元 |
| budgetv8 | processing-recovery,admin-ops | 19/0/0 | 内容链逐次费用 |
| budgetv9 | processing-recovery,admin-ops,extraction-consistency,reports,report-recovery,analyze,admin-costs,grouping-reliability,content-freshness | 129/0/0 | 混合业务 |
| budgetv10 | admin-ops,processing-recovery,admin-costs,receipts,watchdog,alerts,admin-balances,extraction-consistency,grouping-reliability,report-recovery,daily-report-alerts,daily-highlights,report-candidates | 208/0/0 | 首次未初始化队列 |
| budgetv11 | processing-recovery | 8/2/0，取消 1 | 本地向量桩覆盖分析桩地址，后续门闩未触发，中止后统一分流 |
| budgetv11b、11c | processing-recovery，筛选 a paused report | 各 0/1/0 | 第二隔离副本先缺嵌套依赖，补齐后发现夹具标为历史回填，改回实时稿 |
| budgetv12、12b | processing-recovery,extraction-consistency，筛选 a committed re-evaluation、a paused report、recovery sweeps advance | 1/4/0 → 4/1/0 | 三种正文路径改前失败，补正文后通过。独立用例初始化测试队列后，再次确认已拦截结果没有补发任务 |
| budgetv13 | processing-recovery,extraction-consistency,grouping-reliability,analyze,admin-ops,admin-costs,content-freshness | 114/4/0，取消 1 | 同时在改的人工归组竞态四例未通过，日报夹具遗留精选记录影响历史稿，未完成时中止 |
| budgetv13b | 同 12b，另筛选 a paused evaluation | 6/0/0 | 两类中断和完整日报链路均已通过 |
| budgetv13c、14 | processing-recovery | 12/0/0，取消 1 → 13/0/0 | 隔离清理本用例生成的稿件及对应测试作业，历史稿无额外调用 |
| budgetv15、16 | 见下方完整命令 | 323/19/0 → 342/0/0 | 新增限额测试服务名未匹配原有清理前缀，改名纳入既有清理范围，原命令重跑 37.58 秒 |

最后一轮按下列命令在已配置临时测试库、禁用外发、提供本地桩的副本运行。零取消。前后两次均保留原有低余额、并发预留和整月结算断言。

```sh
node --test-global-setup=tests/databases.ts --import ./tests/databases.ts --test \
  tests/processing-recovery.test.ts \
  tests/extraction-consistency.test.ts \
  tests/admin-ops.test.ts \
  tests/receipts.test.ts \
  tests/admin-balances.test.ts \
  tests/admin-costs.test.ts \
  tests/watchdog.test.ts \
  tests/alerts.test.ts \
  tests/analyze.test.ts \
  tests/grouping-reliability.test.ts \
  tests/error-page-extraction.test.ts \
  tests/x-article.test.ts \
  tests/x-shards.test.ts \
  tests/source-health.test.ts \
  tests/agent-wake.test.ts \
  tests/report-recovery.test.ts \
  tests/report-candidates.test.ts \
  tests/daily-report-alerts.test.ts \
  tests/daily-highlights.test.ts \
  tests/model-failover.test.ts \
  tests/collection-detail-budget.test.ts \
  tests/receipt-shutdown.test.ts
```

`npm run typecheck` 全工作区通过。使用 `scripts/migration-safety.ts` 的 `migrationPlan` 检查三个新文件均通过，隔离库已执行迁移。浏览器矩阵、全量测试及跨模块复核以本次总报告为准。上述结果不能外推为生产性能或付费节约比例。

### 预发布核对与变更顺序

运行 `node scripts/cost-health.ts 1500`。只读事务按实际设置给出 activeCapCNY、activeLimits、activeRemainingCNY 和美元汇率是否已配置。参数仅用于对照。last7Days、last30Days 是连续 7、30 个 24 小时窗口，按北京时间日期与服务拆分，outside_ledger 为未记预留的次数，不应按免费计。recordedReplay 按本月请求开始和结算时间重建预留与结算差额的累计占用，同一时刻净额合并。有期初、差额抵扣、缺记录或时间异常时不推断触线时间。该回放不能替代账单对账或还原未发出的请求。

首次启用和已有硬上限共用同一事务锁，锁只保护准入与账本更新，网络请求在提交后执行。变更前停止旧消费者、等在途回执落账，核对未计价项与期初。迁移至 0228 后先启动新 API，再启动新 worker。队列里的人工重组依据当前修订的持久标记，旧修订消息直接跳过。升级前已排队但没有标记的人工请求要按审计逐笔核对，必要时由编辑在新版本重新发起。退回旧消费者前先隔离这些任务。
