# 多 Agent 整改协议

> 给出方案的 WorkBuddy、实施的 Codex 和验收方（ZCode 会话）共用的规矩。
> 每轮提示词开头写一句"先读 `docs/remediation-protocol.md`"即可，不必在提示词里重复这些内容。
> 来源：2026-11-22 四轮整改的实战记录。规则只写做什么、不做什么；为什么在提交说明和记忆里。

## 1. 不变量（任何方案与改动都不得违反）

1. `apps/web` 只经 HTTP 读 `apps/api`，不连库、不调模型。
2. 所有公开出口（网页、RSS、API v1、MCP、Agent Markdown、模块自有的 `/api/site/*`）共用 `packages/backend/src/publication/` 读取层；模块不自己写公开读取 SQL。
3. 付费调用只走 `providers/receipts.ts`；测试不触发真实付费，CI 无密钥；安全阀只在显式 `true` 时打开。
4. 行业判断写在 `industry/`，不硬编码进 `packages/`、`apps/`。
5. 迁移：`0055` 起每文件一条可在线执行的语句；索引用 `CONCURRENTLY IF NOT EXISTS`；已发布迁移不改；大批回填走独立脚本。
6. 框架不导入 `modules/*`：模块的对外能力经自己的 `server.ts` 插口注册。
7. 加锁、重试、兼容层、兜底、新开关：先要有"真实发生过或平台语义决定会发生"的证据。

## 2. 出方案的一方：证据格式

- 每条事实断言附**代码原文片段（3–5 行）**，不只有行号。行号会漂，片段可以 grep 核对。
- **承重断言单独标注**（"X 机制支持 Y""函数 Z 已导出"这类整个方案建立在它上面的判断），定稿前必须自己用 grep 或小实验验证。
- 依赖线上数据的项：先给只读测量 SQL，拿到数字再写方案；数字不支持就写"不做"。
- 每条新测试写明**隔离机制**（数据 tag / 独立库 / 独立子进程 / 显式清理）。没写隔离的测试视为方案不完整。
- 验收尽量给**可执行命令或 SQL**，不写散文。

## 3. 验收方核对方案：严重度分级

核对结论只分两档，汇报按此格式：

| 级别 | 含义 | 处理 |
|---|---|---|
| **🔴 致命** | 机制不存在 / 违反 §1 不变量 / 破坏既有语义 / 方案依赖的表列、函数、返回值与实际不符 | 必须修订方案后才能派活 |
| **🟡 建议** | 行号漂移、措辞、边界未覆盖、可简化 | 随实施提示词带走，不阻塞 |

只有 🔴 进"需修订"清单。🟡 合并成一段"实施提醒"。

## 4. 派活：成本门槛

- **小活不派**：几十行的改动、修测试断言、改一个常量或文案、需要与页面来回对接口的功能——验收方自己做。
- **派 Codex 的条件**：接口或方案已定死、与页面无来回、成块的后端/测试/配置，且预计超过半小时手工量。
- 派活提示词只写：全局规则（不 commit、Node PATH、沙箱不连库、不许碰的文件）+ 已拍板的决策 + 对方案的修正。方案细节引用文档，不复述。
- Codex 交回后必做：审 diff → **先 `npm run build -w @aihot/web`（涉及 web 时）** → 主机跑 typecheck、相关测试；大改跑全量。

## 5. 被拦下的错：尽量变成测试

验收方每拦下一个"照抄必错"的问题，问一句：**这能不能变成一条测试或结构约束？**

1. 能机械判断的 → 写成守卫测试或架构测试，报错信息写清该怎么改。
2. 能改接口/类型/目录让错写法写不出来的 → 改结构。
3. 都做不到 → 才写进本文件的已知坑。

加新守卫时，已有的违规记为欠账只许减少，新代码一处不许有；文字规则被检查完全守住的就删掉文字。

## 6. 已知坑（都是实际踩过的）

**后端语义**
- `later` 级告警只进 09:00 摘要（`sendDigest`），不即时发送；新 finding 必须按级别选对通道。
- `Finding` 的 `impact/heals/action/detail` 全是可选字段；`formatAlert` 只渲染前三个，`detail` 只进摘要。
- `service_prices.per_request` 自迁移 `0212`（2026-12-04）起存在：`0051` 以没人用删过，月度硬上限加回来，存按次计费服务的单次上界（大于 0、最多 6 位小数，或空）；`cost` 列：模型调用留空由单价估算，Jina/SocialData/大家拉存调用方或供应商给的数额（`cost_basis` 区分 actual 与 estimated）。
- 月度金额硬上限（`settings` 的 `cost.hardCap`，默认关）：`providers/receipts.ts` 发送前按 `CostBound` 预留（`receipt_attempts.reserved_cny`，金额在 SQL numeric 里算、向上取到百万分之一元）、回执后结算（`settled_cny`，按量计价的不超过预留；按次计价的按调用方记录的费用，可能高于单次上界）；月度判断一律在 `cost:hardCap` 事务锁内、用数据库时钟和 numeric 比较；结果未知、5xx、408 与过滤截断保持预留，只有 4xx（408 除外）/未发出退回，唯一的例外是直连 Reader 时它所在平台自己报错的读取（网关 503、应用平台的通用 500 页，`providers/jina.ts` 认回答原文后经 `assertAccepted` 担保，依据是 Jina 官网「失败的请求不扣 token」；这条依据没有覆盖到「回答在发出的那一刻丢失」的情形，见该文件注释）；人工放行选「未计费」才退；不花钱的调用（`FREE`）不参与月度比较；开启时（`admin/costs.ts`）把本月已花记为期初（`cost.hardCap.opening`），并给在途与未知的旧请求按回执里保存的 `costBound` 补预留。
- BLOCK 内容默认投影 withdrawn，但管理员的收录决策（`seo_indexed_at`）与 `override.visibility` 同级优先。
- 归组必须串行：`stories`/`facts` 无唯一约束，`localConcurrency: 1` 是唯一保护。
- 日报窗口边界是出刊时间 07:00，不是午夜。
- `work()` 包装未启用 `perJobResults`，handler 返回值不会进 job output。

**测试**
- `apps/web` 的 SSR 子进程跑 `build/server/index.js`：改前端后必须先 build 再 `test:web`，否则测的是旧包。
- 全量测试前 `DROP DATABASE autohot_test` 重建；子集测试的残留会让告警类全表断言假失败。
- `.data/` 不进 git：依赖它的测试在 CI 必然跳过，要给 smoke fixture。
- 告警类测试共用当日额度：单条测试单独跑过、整文件跑挂，先查是不是别的用例消耗了额度。

**配置**
- `TRUST_PROXY`：经反代必须 `true`（否则所有访客共用一个限流键）；裸本机直连保持 `false`。compose 默认 `true`，`.env` 显式值会覆盖。
- `TRUST_PROXY=true` 时，网页只向连接来自 `TRUSTED_PROXIES`（地址或网段；不写只有本机回环，compose 默认回环加私有网段）或带着 `ORIGIN_PULL_SECRET` 的请求读 `X-Forwarded-For`，其余连接按连接另一端算访客。反代不在本机回环、又不是用本仓库 compose 起的，把反代地址写进 `TRUSTED_PROXIES`。
- CDN 直接回源到网页端口的部署，来源限制照常要有：安全组限回源网段并把网段写进 `TRUSTED_PROXIES`，或 `ORIGIN_PULL_SECRET`（网页只回应 `X-Origin-Pull` 的值与密钥一致的请求，别名域名的 301 除外；CDN 回源请求头里同时把 `X-Forwarded-For` 设成 `client_ip`）。回退到不按连接地址认代理的旧版本之前，先把 `TRUST_PROXY` 改回 `false` 并重建网页容器。步骤与核对见 `docs/deploy.md`「Web 端口谁能连」。
- 新环境变量写进 `.env.example`；改配置字段含义时示例配置同步改。

**工具**
- Codex 沙箱连不上本机 Postgres，也监听不了本地端口；连库和起服务的测试留主机跑。
- 派 Codex 的命令要带 `PATH="$HOME/.local/node/bin:$PATH"`（默认 node 22 太旧），结尾 `< /dev/null` 必须有。
- `npm test` 需要显式 `DATABASE_URL`，且库名以 `_test` 或 `_ci` 结尾。
- **重启 worker/api 前先跑迁移**（`node --env-file=.env scripts/migrate.ts`）：服务从工作区直跑 .ts，新代码可能引用新列。2026-11-23 事故：另一会话 21:36 重启 worker 未跑迁移，新 digest.ts 查 `report_hashes` 缺列，3 小时失败 112 个综述任务（已补迁移并重入队恢复）。
