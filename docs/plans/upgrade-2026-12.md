# 2026-12 全站升级改造方案

基线：`3626116`（2026-12-03，autohot）。本文只写做什么、依据、怎么验；实施结果追加在文末「执行记录」。

## 0. 范围

这轮是清债、加固、补守卫和按需移植，不加新功能。五条原则：

1. 不动 `docs/autohot-requirements.md` §17 冻结的精选与席位规则；`publication/publish.ts`、`events/` 里只做带测试的行为修复，不为整洁改并发路径。
2. 不整体合并上游（试合并 81 个文件冲突），只移植逐项核实过「本站确有这个问题」的修复，一项一个提交。
3. 依赖只升有安全公告的和非内容链路的补丁；正文提取链路上的依赖这轮不升（见批 1 的「不升」表）。
4. 每项修复要么带测试，要么并进已有测试文件；拦下的错尽量变成守卫。
5. 每批独立可验、可单独上线；验收全部在干净工作树上按 CI 口径跑，不采信执行方的自述。

### 不做的事

| 项 | 原因 |
|---|---|
| 上游整体合并 | 81 个文件内容冲突，核心文件（publish/group/digest/stories/timeline）两边深度分叉，需要专门窗口并由站长决定 |
| `pg-boss` 12.34.0 → 12.40.1 | 12.35–12.40 六个版本各带一条启动时自动执行的结构迁移（含按队列分表），在生产队列上不盲升，留专项 |
| `postgres` 3 → 4 | 连接池与参数推断整体重写，单独开专项 |
| `satori`、`opentype.js` 2、`playwright`、MCP SDK 2.4 | 无安全公告；`satori` 换布局引擎会影响分享图排版；worker 用系统 Chromium，`playwright-core` 不跟着升 |
| `linkedom`、`sanitize-html`、`turndown`、`marked`、`entities` | 都在正文提取链路上，提取结果一变存量文章就会被判成新版本重评分（12-01 重复评分事故同因）；无安全公告，留到能用 `scripts/eval-extract.ts` 证明零差异时再升 |
| 给 `publications.suppress_original` 加数据库 CHECK | 应用层已保证；迁移上线前要先在生产核对 0 行违规，收益小、多一步部署风险 |
| 英文版 i18n、内存搜索索引、`content/readable.ts` 拆分 | 体量大或只是结构搬动，与本站定制摩擦大 |
| 引入 lint / format 工具 | 五万行代码的风格决策，需要单独讨论 |
| 早晚报邮件、销量榜、归组预算倾斜、当事人帖评分豁免 | 新功能或站长留到一周复盘的权衡项 |
| 生产告警出口 | 代码已具备（没配出口时返回 disabled），缺的是生产 `.env` 的 `FEISHU_ALERT_WEBHOOK_URL`，用哪个群由站长定 |

## 1. 依据

- **干净基线**（独立工作树，先构建前端再跑全量）：迁移安全检查通过、`typecheck` 通过、前端测试 78/78、后端全量 1335 条（1321 过、0 败、14 跳过）。
- **文档盘点**：上一轮整改（`docs/upgrade-plan.md` 31 项及其评估）在 11-23 已全部结清；仍开着的代码类尾巴并进了下面的批次，需要站长拍板的项不在这轮。
- **代码审计**：全库 0 个 TODO/FIXME、0 个 `@ts-ignore`、1 个 `as any`；所有出站请求都带超时；时区换算集中在 `packages/contracts/src/time.ts`；后台 39 个路由全部经鉴权与 CSRF。没有挡上线级的新发现。
- **上游差异**（`upstream/main` = `b86cd84`，领先 130 个提交）：本站确有、能单独摘出的修复见批 2、3、6；上游并没有修「received 回执卡死」，记忆里的这条是错的。
- **与顾问方案的互挑**：顾问方案的主干（缓存截止、登录限流、关注页 N+1、金标护栏、安全头、三个「积压拍板」）依据的是 11-23 已结清的旧评估，对方复核后认账；它「不铺新功能、把过去的修复补成失败态守卫」的原则已并入批 5。

## 2. 批次总览

| 批 | 内容 | 谁做 | 风险 |
|---|---|---|---|
| 1 | 依赖安全与同步 | 主控（机械活） | 低 |
| 2 | 上游安全与崩溃快修（5 项） | Codex 3 项、主控前端 1 项、后端 1 项 | 低 |
| 3 | 上游缺陷修复移植（6 项） | Codex | 低–中 |
| 4 | 本站已核实缺陷清零（5 项） | Codex | 中（两条并发路径） |
| 5 | 测试与守卫加固（5 项） | Codex | 低 |
| 6 | 正文清洗移植（单独部署） | Codex + 主控做对比 | 中（一次性重评分） |
| 7 | 运维与文档收口 | 主控 | 低 |

## 3. 各批细项

### 批 1｜依赖安全与同步

现状：`npm audit` 报 1 严重、1 高危、1 中危；锁文件里 `react-router` 已是 8.5.3（12-02 修了 SSR DoS 与原型污染两个高危），但主检出的 `node_modules` 是 11-24 安装的 8.4.0，本机开发与测试一直跑旧版。

| 包 | 现版本 → 目标 | 理由 |
|---|---|---|
| `nodemailer`（reader-accounts） | 9.1.1 → 10.6.3 | 2 High + 10 Moderate（地址解析 DoS 等）；新版仍有 CommonJS 入口并导出 `createTransport`，自带类型，要求 Node ≥ 20 |
| `fast-xml-parser` | 5.12.0 → 5.12.1 | Moderate（`XMLValidator` 二次回溯；本站未调用该函数） |
| `cross-spawn`（间接） | 7.0.6 → 7.1.2 | Critical（仅 Windows、仅开发依赖），刷新锁文件即可 |
| `react`、`react-dom`、`@types/react` | 19.3.0 → 19.3.1 / 19.3.3 | 补丁 |
| `fastify`（api、reader-accounts） | 5.12.7 → 5.12.8 | 补丁 |
| `zod`（4 处） | 4.6.6 → 4.6.7 | 补丁 |
| `sharp` | 0.35.5 → 0.35.6 | 补丁 |
| `@types/node`、`@types/sanitize-html` | 26.6.3 → 26.6.11、2.16.1 → 2.16.2 | 类型 |
| `tailwindcss`、`@tailwindcss/vite` | 4.3.3 → 4.3.5 | 补丁 |
| `isbot` | 5.2.2 → 5.2.5 | 补丁 |
| `vite` | 8.3.3 → 8.4.1 | 次版本 |
| `undici` | 8.12.3 → 8.14.0 | 次版本 |
| `postgres` | 3.4.9 → 3.4.10 | 补丁（修复查询构建失败后连接被破坏） |
| `playwright-core`（weibo-monitor） | `^1.61.1` → `1.61.1` | 只把范围符锁成精确版本，与根 `@playwright/test` 同版，不升级 |

改动：

- 邮件测试用的是注入的假传输，真实模块从没被测试加载过。加一条不联网的冒烟（走 `mailer.ts` 同一条 `createRequire` 路径 `require("nodemailer")`，用流式传输发一封），防跨大版本后 `ERR_REQUIRE_ESM` 之类只在运行时才暴露的错。`@types/nodemailer` 若无人引用则删除。
- 主检出在所有批次合入后、确认没有别的会话在跑测试时执行 `npm ci`，再重新构建前端。

验收：`npm audit` 生产依赖 0 条、全量无严重级与高危级；`typecheck`、`build -w @aihot/web`、`test:web`、全量 `npm test`；邮件冒烟通过；`npm ls react-router` 无 ELSPROBLEMS。

### 批 2｜上游安全与崩溃快修

每项一个提交，先核实本站代码确有该问题再动手。上游提交号供 `git show` 对照，不直接 cherry-pick。

| # | 改动 | 本站现状 | 上游 |
|---|---|---|---|
| 2a | 图片代理查询串含 `%00` 时返回 400 | `apps/api/src/routes/media.ts:20` 的 `looseQuery` 抛错变 500 | `91a1f49` 子集，测试在 `tests/query-nul.test.ts` |
| 2b | 推送限流读真实客户端 IP，`windows` 表加 5000 上限 | `apps/api/src/routes/ingest.ts:23-41` 用 `req.ip`（反代后所有客户端共用一个键）且 Map 无淘汰 | `91a1f49` 子集 |
| 2c | API 进程的 `trustProxy` 读 `TRUST_PROXY` | `apps/api/src/app.ts:41` 写死 `true`；compose 默认给 web 传 `true`，api 也要传 | 无（本站一致性修复） |
| 2d | 日报/周报/月报共用路由加 `key={kind}` | `apps/web/app/routes/report-latest.tsx:46`，切换刊型时状态串台报 500 | `2f3413b` |
| 2e | `lib/text.ts`：`isChineseText` 对长文按汉字占比判定（≥ 200 个字母时汉字占比 ≥ 10%），保留日韩文排除；HTML 注释按 `-->` 闭合并线性扫描 | 现在全文有一个汉字就算中文，英文页带「简体中文」切换链接就整篇跳过翻译；注释里含 `>` 会把注释后半截漏成正文，大量注释时 O(n²) | `42e990f`+`8261fc2`+`645e4db`、`205f144`+`ee232b9`+`30b2138`+`4897ab0`，测试在 `tests/text.standalone.test.ts` |

2e 只改 `packages/backend/src/lib/text.ts`（本站分叉后没动过这个文件，可对照上游整文件），不碰 `editorial/translate.ts`。

验收：`tests/query-nul.test.ts`、`tests/text.standalone.test.ts`、`tests/translate.test.ts`、`tests/mcp-host.standalone.test.ts` 不回归；`build -w @aihot/web && npm run test:web`（含刊型切换用例）；全量。

### 批 3｜上游缺陷修复移植

| # | 改动 | 本站现状 | 上游 |
|---|---|---|---|
| 3a | `sources/json-list.ts`：路径解析失败时报出停在哪层、该层键名和上游错误信息；路径停在 `null` 或标量时不崩溃 | `json-list.ts:171` 只抛「items path did not resolve to an array」 | `16c433f`+`1dcf1db`（两个要一起） |
| 3b | `events/merge.ts`：合并事件时扁平化已有的 `merged_into` 与 `story_aliases` 多跳链，同步迁移 `grouping_decisions`，清空被并入方的 `story_id` | `merge.ts:22-27` 不扁平化，人工合并两次后链上悬空 | `9cffdf6` 子集 |
| 3c | `publication/publish.ts`：人工覆写 `fields.tags` 时保留 `entity:` 实体标签 | `publish.ts:323` 直接用覆写值替换，实体标签丢失 | `529d3e3` 子集，测试在 `tests/admin-corrections.test.ts` |
| 3d | `reports/correct.ts`：周月报改栏时保留目标栏仍有效的导读 | `correct.ts:39` 把两栏导读都清空 | `1f746d6` |
| 3e | `editorial/input.ts`：宽或高 ≤ 10px 的图片用 `sharp` 补白边后再送视觉模型 | `input.ts:129,167` 原图直送，视觉模型拒收 | `7b446b1` |
| 3f | `sources/dates.ts`：日文 `時`/`分`、`午前`/`午後`，以及 `· 37分钟前` 这类以分隔符开头的相对日期 | `dates.ts:34-99` 不识别，日文时间退化为午夜 | `06d75c6`+`73ad1bb`+`8a346f4`+`85bb0ae` |

3f 是手工融合：保留本站的 `CHINESE_MONTH_DAY`（无年份中文月日）与 `dayFirst`（英式日/月/年）两处定制。

验收：`tests/sources.standalone.test.ts`、`tests/source-dates.standalone.test.ts`、`tests/events.test.ts`、`tests/admin-corrections.test.ts`、`tests/category-corrections.test.ts`、`tests/media-performance.test.ts`；全量。

### 批 4｜本站已核实缺陷清零

| # | 缺陷与证据 | 改动 | 最容易碰坏什么 |
|---|---|---|---|
| 4a | worker 没有跨进程互斥。`apps/worker/src/main.ts:21-23` 起来就直接 `closeInterruptedRuns()` 和 `getBoss()`；归组的 `localConcurrency: 1` 只是进程内串行，两个 worker 同库会并行建事件（11-21、11-22 真发生过） | 启动最前面在一条专用连接上取会话级 `pg_try_advisory_lock`（`max: 1` 的独立客户端，不从连接池 reserve）；取不到就每 5 秒重试并打一行日志，最多等 540 秒（约等于 compose 的 515 秒停止宽限期）后以非零码退出；关停时先放锁再关库。锁的会话一断、核对 10 秒没有答复、或核对发现本会话已不持有这把锁，都按失锁处理。worker 拒接新任务，快速排空后以 75 退出（见 §8 整改与复审修正） | 持锁连接上不要开事务；锁必须在 `closeInterruptedRuns()` 之前拿到；不能用连接池的 `reserve()` 持锁：后端会话结束后那个句柄没有断开事件可接，再发查询会抛未捕获的 `TypeError` |
| 4b | 首页时间线缓存没有「先回旧值再后台刷新」的窗口。`publication/timeline.ts:53` 的 `freshMs: 5000, maxStaleMs: 5000` | 已撤回（12-03 晚整改）。曾把 `maxStaleMs` 改 60000（与路由的 `Cache-Control` 同一口径）：旧的分组键与实时的代表、可见性和游标混读，可能短页、漏组、分页异常，路由层还给旧快照照发 60 秒缓存期限，读者侧的陈旧窗口叠加到近 120 秒。恢复 `maxStaleMs: 5000`，撤掉为它配的同页去重和测试拨钟 | 无 |
| 4c | 重试耗尽后停在 `received` 的回执既不恢复也不显示。`admin/runs.ts` 的问题清单只查 unknown / failed / stale-pending | 问题清单加「`received` 且收到已超过 30 分钟」一类；批量重排队本来就不带 `attemptTag`、会复用已收到的答案，不用改 | 别把在飞的正常 `received` 报出来（以收到时间为基准） |
| 4d | 微博短帖补到真链接后，精选账本里的链接副本不跟着变。`modules/weibo-monitor/backend/resolve-links.ts:110-113` 只调 `setPublicationUrl`（`publish.ts:484-486`，只改 `publications.url`），对外同步流与 MCP 拿到的还是博主主页 | 补链事务提交之后，对解析成功的条目走标准重发布路径（`publishArticle`），由它按常规顺序追加账本；另附一次性回填脚本处理存量 | 不在补链事务里加账本锁（12-03 在这条路上加锁成过环）；账本只追加不改历史行 |
| 4e | 关于页统计自己手写可见性条件。`site/stats.ts:31,34` 用 `p.visibility <> 'withdrawn'`（把未到展示时间的定时内容也计入），`:55` 的最新精选不看席位 | 查询挪进 `publication/`（如 `publication/stats.ts`），条目与采集数改用 `listedCondition`，最新精选加席位条件；`site/stats.ts` 只留缓存包装 | 关于页数字会小幅下降；`tests/backend-read-load.test.ts` 引用了 `loadSiteStats` |

验收：各带测试（4a 放进 `tests/queue-recovery.test.ts`：两次取锁第二次失败、释放后可再取；4b、4c、4e 各并进已有测试文件）；全量；**独立审查重点看 4a 与 4d**。

### 批 5｜测试与守卫加固

| # | 改动 | 依据 |
|---|---|---|
| 5a | `tests/topics.test.ts` 的两个顶层 `before()` 合并成一个（或让第二个等第一个的 promise） | 顶层 `before()` 是并发执行的（本机实验已复现），`:186` 建文章与 `:34` 插信源赛跑，输了报 `articles_source_id_fkey`，约 1/3 概率整文件挂。`analyze`/`collection`/`translate` 三个文件是同样写法但两个钩子间没有外键依赖，这轮不动 |
| 5b | `scripts/` 纳入 `npm run typecheck`（新增 `scripts/tsconfig.json`）；`industry`、`site` 两个包显式纳入 | 25 个脚本现在完全不查。同口径探测只有 5 处报错：三个没用的导入、`scripts/backfill-fact-sources.ts:107` 给 `logError` 多传一个被静默丢弃的上下文参数（生产跑过的回填脚本报错时看不到是哪个事实）、`nameplates.ts` 缺 `opentype.js` 的类型声明 |
| 5c | 回归守卫：`browserUa`（配置后 rss/web_list/json_list 的列表与详情请求换浏览器 UA）、图片尺寸探测与极端比例（`media/probe.ts`）、`loadSiteStats` | 前两者线上在用、测试目录零引用；关于页信源总数 11-28/11-29 连修两次 |
| 5d | 架构守卫补盲区：`tests/architecture.test.ts` 的 `PUBLIC_READS` 不再整目录放行 `site/`（4e 做完后）；「公开范围只写在 `scope.ts`」的检查扩到手写的 `visibility = 'public'` / `<> 'withdrawn'` | 现有违规要先清零；某一子项的既有违规超过 3 处就不收紧那一项，记进执行记录的欠账 |
| 5e | 清理上一轮规则迭代的残留：`publication/scope.ts:12-14` 的 `foldableSelectionCondition()`（恒真，4 处调用）、`holdSeatRepresentative` 从不读取的 `storyPress` 参数 | AGENTS.md：停用一个机制时同一改动删掉它的代码与测试 |

验收：全量；新守卫对已知违规先红、修后绿；`npm run typecheck` 含 scripts。

### 批 6｜正文清洗移植（单独提交、单独部署）

内容哈希算在清洗后的正文上（`content/materials.ts:170`），RSS、网页列表、公众号、X、详情页提取五条路都过 `sanitizeBody`。清洗规则一变，部署后首轮抓取里正文尾部带版权行或 WordPress 尾注的存量文章会被判成新版本：用本地库估算，带正文文章里约 3–7% 命中，生产上一次性约百篇量级的重评分与重归组。钱不多，但这批文章会进本就积压的归组队列，所以要单独部署、写明影响。

| # | 改动 | 上游 |
|---|---|---|
| 6a | `content/sanitize.ts`：中文页正文尾部版权声明行、「分享：」与相关阅读标题清理。**整包移植**首版和之后的 9 个边界修补——只摘首版会误删正常法务报道的结尾句、吃掉正文空格、删掉尾部配图 | `a608276` + `9e87382`、`bf39e76`、`8ec59c9`、`a2c41a5`、`96a1629`、`c1fab32`、`c6c4c57`、`1c65c0c`、`6080d6b`，另带 `4c6e9e1`（英文 Related 推荐卡） |
| 6b | `sources/rss.ts`：剥离 WordPress 尾注 `The post <标题> appeared first on <站点>.`，整包 7 个提交（本站有 8 家以上 WordPress 源） | `504da0f` + `6249115`、`4dcba71`、`7741878`、`7679d46`、`b17fbb7`、`b61982f`；`rss.ts` 本站有定制（`browserUa`），手工融合 |

验收：`scripts/eval-extract.ts save/run/diff` 对 30 页以上真实样本（易车、汽车之家、IT之家、36氪、界面、公众号等中文页）跑改前改后，差异只落在页尾版权与分享行；RSS 尾注用同一份订阅 XML 跑两版解析函数对比；`tests/sources.standalone.test.ts`；全量。

### 批 7｜运维与文档收口

- `docker-compose.yml`：`db`、`caddy`、`setup` 加日志轮转（与 api/worker/web 同一配置）；web 的健康检查从打首页 SSR 改为打经 web 转发的 `/api/health`（CI 就绪探测用的同一条）——首页时间线一慢，容器就被标成不健康（12-03 事故）。原计划里「api 传 `TRUST_PROXY`」随 2c 一起撤回（见执行记录）。
- `.env.example` 补上代码会读但示例里没有的变量：`API_HOST`、`API_PORT`、`WEB_HOST`、`WEB_PORT`，以及 `DAJIALA_BASE_URL`、`JINA_BASE_URL`、`SOCIALDATA_BASE_URL`（中转与测试覆盖用）。
- 文档：`docs/deploy.md` 的更新说明写本轮的上线步骤；`docs/autohot-requirements.md` §13.1 里已落地的「登录墙、邀请码审批」一条改为指向 `docs/readers.md`；`docs/model-routing.md` 关于两份同源克隆的那段已过时（只保留 `~/Desktop/autohot`）。

## 4. 实施方式

- 工作树：`~/.zcode/worktrees/upgrade-2026-12/autohot`，分支 `upgrade/2026-12`，从 `autohot` 的 `3626116` 拉出。Codex 只在这个工作树里写，不提交；主控审 diff、跑检查后按项提交。
- 每项一个提交，提交说明写现象、原因和验证方式，与仓库现有写法一致。
- 每批的验收（CI 口径，在干净工作树上）：

  ```bash
  export PATH="$HOME/.local/node/bin:/Applications/Postgres.app/Contents/Versions/latest/bin:$PATH"
  export DATABASE_URL=postgres://huxiaohu@127.0.0.1:5432/zcodeupgrade_ci   # 本轮自建库，不碰共享的 autohot_test
  npm run typecheck && npm run build -w @aihot/web && npm run test:web && npm test
  ```

  全部批次合入前再跑一次空库冒烟：起 api 与 web，`node scripts/smoke.ts --base http://127.0.0.1:3000` 与 `node scripts/mcp-check.ts http://127.0.0.1:3000/api/mcp`。
- 每批通过后：分支 rebase 到最新 `autohot`，`git merge --ff-only` 进主检出，推送 origin。只动本轮提交涉及的文件，不碰别的会话的未提交改动。
- 每批另派一次只读审查（不复用执行时的上下文）。挡上线级（安全、数据一致性、并发、丢数据、越权）的必须修，最多两轮，第三轮交人。
- 派 Codex 的任务卡按 `docs/remediation-protocol.md`：开头「先读协议与本文件对应批次」，只写路径与契约；沙箱连不上库，连库测试由主控在主机跑。

## 5. 上线说明（部署时看）

操作步骤与升级后可见的变化写在 `docs/deploy.md`「更新」一节最上面的「全站升级改造（2026 年 12 月 3 日）」。要点：

1. 没有新的数据库迁移。
2. 构建镜像前确认主检出已合入并推送；不用 Docker 的部署先 `npm ci`。
3. worker 启动先取单实例锁：按「先 `stop` 再 `up`」更新碰不到等待；直接 `up -d --build` 时新 worker 最多等旧 worker 540 秒。锁在一条专用连接上，不占连接池；`DATABASE_POOL_MAX` 仍要求至少为 2（设成 1 时启动直接报错），默认 10 不用改。失锁会拒接新任务，给在途任务 15 秒收尾，队列排空的硬截止为 45 秒。失锁触发停机时以 75 退出，由 compose 重启。正常信号停机成功时退出码仍为 0，若排空途中失锁则缩短硬截止并保留首因。
4. 部署后跑一次 `scripts/backfill-ledger-links.ts`：先干跑看数量和样例，再 `--apply`。
5. 正文清洗（6a）实测 89 个详情页零差异，上线不会带来一波重评分，不需要单独选窗口；订阅尾注清理（6b）没有合入，原因见执行记录。
6. 2c（api 按 `TRUST_PROXY` 决定是否信任代理头）经测试否决，没有合入，compose 与 `.env` 都不用为它改。

## 6. 风险

- **4a worker 失锁后仍可能并行写入**。锁的会话断开时即刻发现，每 5 秒也在专用会话内核对一次 `pg_locks`。核对最多等 10 秒，会话还在但不应答时最多 15 秒发现。失锁触发停机时给在途任务 15 秒收尾，这期间旧 worker 的归组任务仍可能写库，另一个 worker 可能已经接手。若失锁发生于信号排空中，已启动的 pg-boss 排空由缩短后的 45 秒硬截止兜底。持锁世代校验留待后续。失锁触发停机以 75 退出，数据库重启也会触发这条路径。
- **持锁的数据库后端被暂停**。锁要等后端恢复运行并处理连接断开才释放，这期间另一个 worker 会继续等锁，等满 540 秒后由 compose 重启再试。
- **worker 被强杀（SIGKILL、OOM）**。锁随数据库会话释放，在途任务走现有的过期和恢复流程。
- **4b 首页时间线的两层缓存**。每个筛选条件的分组结果在进程内缓存 5 秒，过期后的第一个请求等一次重算。缓存里的分组键与实时读出的卡片之间仍可能有 5 秒时间差，卡片在输出前按当前可见性复核。路由层响应的 `Cache-Control` 另设 60 秒，读者侧的缓存期限上限以这 60 秒为准。
- **4d**：标准重发布路径会顺带重算席位（幂等）。补链事务提交后重发布失败（进程被杀、数据库瞬断）时，这一条的账本链接要等下一次重发布或回填脚本；失败会记进任务结果，运行页看得到。审查提到的「席位结算与兄弟报道的并发重发布之间的死锁窗口」是引擎既有的取锁顺序，靠重试吸收，4d 没有引入新的顺序。
- **6a 正文清洗**：`eval-extract` 对比 89 个详情页零差异。样本之外的页面如果命中新加的清理模式（中文页尾版权行、「分享：」、相关阅读标题、英文 Related 推荐卡），只对重新抽取的正文生效，存量不动。审查指出两类构造性输入会被清掉：末段以「免责声明：」开头的实质内容，以及仅由带链接的 Related 小节构成的正文。这与上游是同一规则，这轮不改，重跑 `eval-extract` 对比时留意。
- **依赖升级**：`undici`、`sharp`、`postgres` 补丁都在出网与数据库的关键路径上，靠全量测试与冒烟兜底；出问题按包回退。
- **3b 合并链**：拉平用的是递归查询，`merged_into` 成环时会跑不完；入口已校验起点没有被合并，环不可能包含起点。

审查里按已知取舍留下的：事实合并与人工移稿交错时热度可能写到旧事件（上游 `left` 分支既有）；JSON 列表报错会把上游 `message`/`msg`/`error` 的前 120 字写进采集记录（后台可见）；推送限流沿用「API 信任 web 转发的地址头」这个设计前提；日文星期隔开日期与时刻时降为日精度（上游文档写明）；限流表超过 5000 个键时整体清空（与上游一致）。

## 7. 需要站长定的事（不阻塞开工）

- 什么时候部署。
- 上游是否在专门窗口做一次整体合并；`pg-boss` 与 `postgres` 4 的专项何时开。
- 6b 什么时候做：要先决定走哪条安全路径（部署前归一化存量文本与哈希，或让材料层把「只少了平台尾注」视为展示变化）。
- 生产告警发到哪个群：站长 12-03 晚已配好（告警群机器人），不再是待办。

## 8. 执行记录（2026-12-03）

分支 `upgrade/2026-12` 从 `autohot` 的 `3626116` 拉出，完成后变基到 `3880bea`（别的会话当天的 6 个提交，只有 `docs/autohot-requirements.md` 两边都改，在不同小节）。共 31 个提交，62 个文件（+2016/−951，锁文件占大半）。

| 批 | 结果 | 提交 |
|---|---|---|
| 0 方案 | 本文件 | 8148afc |
| 1 依赖 | 修掉 3 条安全公告，升级非内容链路依赖；`nodemailer` 跨大版本，补一条真实加载的冒烟 | 64193fa、0547417 |
| 2 快修 | 2a 图片代理 400、2b 推送限流键与窗口上限、2d 版式组件按刊型重建、2e 中文判定与注释清洗；2c 撤回 | bf50795、8429565、5e6227a、25fad97 |
| 7 运维 | compose 日志轮转与 web 健康检查、`.env.example`、两处过时说明、部署说明 | 1c27625、3a250d5、4161762、5044b7f |
| 6 清洗 | 6a 合入；6b 不合入 | e400228 |
| 3 上游缺陷 | 3a–3f 六项 | 30e5ae5、e0e7614、fbb3ed0、5344809、c02b2a4、b4998e5 |
| 4 本站缺陷 | 4a–4e 五项；门控测试随 4b 调整（034c7ff、e7402bc 的时间线部分已在整改中撤回） | acb91ba、034c7ff、08753ae、6df2787、4c30695、e7402bc |
| 5 守卫 | 5a–5e 五项 | 8060733、96530eb、4b27ec8、c304ba9、9cd810b |
| 审查修复 | 连接池上限守卫、时间线同页去重（后者随 60 秒窗口一起在整改中撤回） | cb124b6、5be7677 |

**验收**（变基到 `3880bea` 后，在独立工作树）：`npm run typecheck` 通过（含新纳入的 `scripts`、`industry`、`site`）；`npm run build -w @aihot/web` 通过；`npm run test:web` 78/78；`npm test` 1361 条（1347 过、0 败、14 跳过；基线 1335 条）。空库以生产模式起 api 与 web：`scripts/smoke.ts` 30 项全过，`scripts/mcp-check.ts` 通过。单实例锁实测：A 在跑时 B 等待，A 收到 SIGTERM 两秒内排空退出后 B 接着启动，B 也能正常退出。

**执行中改主意的**：

- 2c（api 按 `TRUST_PROXY` 决定信任代理头）撤回：登录墙 16 条测试失败（403）。API 只经 web 访问、由 web 决定访客地址再转发，是这个站的设计前提。
- 6b（订阅正文的 WordPress 尾注清理）不合入：行为正确，但实测 8 个源 171 条里 169 条正文会变，部署会触发约 170 条重评分与重归组（65 条在 48 小时内）。
- 3b 验收时撤掉一处：Codex 把被掏空的事实的 `story_id` 置 NULL，与上游相反（上游有意让它跟着报道落到幸存事件，召回靠它查旧决策）。起因是任务卡里一句有歧义的话。
- 4b 的取舍：时间线分组列表 5 秒后先回旧值再后台刷新，窗口到 60 秒（与路由层 `Cache-Control` 一致）。守的行为不变，`tests/selected-news-gate.test.ts` 改为拨钟越过 60 秒。（12-03 晚整改时撤回，见下。）
- 批二的任务卡里写了「只读参考」，派活脚本据此把 Codex 放进只读沙箱，它只能交回补丁；之后的任务卡避开这些触发词。
- 主控用仓库外的临时 tsconfig 试跑 `industry`、`site` 的类型检查，`extends` 没解析成功，编译器按默认选项把 9 个 `.ts` 编成了 `.js` 落在源码目录，已清掉。类型检查实验一律用仓库内的 tsconfig。

**独立审查**（Codex，只读，sol-xhigh，一轮）：报 9 条上线级、4 条应修。逐条核对后：

- 修了 2 条：`DATABASE_POOL_MAX=1` 时 worker 启动死等（`sql.reserve()` 占连接池名额，实测复现）→ 改为立刻报错；时间线旧分组键与实时卡片并列，可能让同一篇在同页出两张卡 → 同页按条目去重（去重是给 60 秒窗口打的补丁，已随窗口一起在整改中撤回）。
- 其余按已知取舍留下，理由见 §6。

**欠账**：

- `visibility = 'public'` 手写 11 处（`editorial/translate.ts` 2、`publication/publish.ts` 2、`publication/items.ts` 1、`operations/grouping.ts` 1、`events/group.ts` 2、`reports/edition.ts` 3），清完后把 `'public'` 加进架构守卫。
- 6b 的归一化脚本（见上）。
- `pg-boss` 12.35 起、`postgres` 4、上游整体合并，仍待站长定。

**整改（2026-12-03 晚，每项单独提交）**：

- **4a 失锁保护**。整改前从连接池 `reserve()` 一条连接持锁，后端会话被结束后没有任何事件可接：worker 继续跑，锁已经不在，第二个 worker 能起来。实测（postgres 3.4.10）：会话结束后再经那个独占句柄发查询，会在 `setImmediate` 回调里抛 `TypeError`（未捕获异常），池里别的查询已经重连也一样；只有正好进行中的那条查询以 `CONNECTION_CLOSED` 拒绝。所以改为专用连接持锁，连接关闭是事件，核对在锁的会话内做（行为与残留风险见 §6）。生产模式实测两个真实 worker 进程（`NODE_ENV=production`，采集与模型调用关闭，独立库）：正常交接 22 ms 排空、退出 0；`pg_terminate_backend` 终止持锁会话后同一刻记录失锁、13 ms 排空、退出 75，等待中的第二个 worker 在会话结束后才接手；连续 5 个 TERM/INT 只排空一次、退出 0；把持锁后端 `SIGSTOP` 后 15 秒按超时判定失锁、退出 75，后端恢复并结束会话后第二个 worker 才取到锁。自动化并进 `tests/queue-recovery.test.ts`（含两个真实 worker 进程的用例；`SIGSTOP` 的两条在数据库不在本机时跳过）。干净工作树上全量连跑 3 次都是 1368 条（1354 过、0 败、14 跳过）。
- **4b 时间线 60 秒窗口**：撤回 034c7ff（`maxStaleMs` 改 60000）、5be7677（同页按条目去重）和 e7402bc（门控测试拨钟 61 秒），`publication/timeline.ts` 恢复 `freshMs: 5000, maxStaleMs: 5000`，两个测试文件还原到本轮开始前的版本（逐字节一致）。之后别的提交对 `timeline.ts` 的改动（984e56c，外文源不进首页时间线）保留；输出前按当前可见性复核的那次读没有动；路由层的 `Cache-Control` 没有改。撤回的理由：60 秒内旧的分组键与实时的代表、可见性和游标混读，会带来一次请求的短页、日计数差一、翻页跨刷新时漏组，去重只是遮住其中一种表现；路由层给旧快照照发 60 秒缓存期限，读者侧的陈旧窗口叠加到近 120 秒。验收（独立工作树）：迁移安全检查、`npm run typecheck`、`npm run build -w @aihot/web`、`npm run test:web` 78/78、`npm test` 1367 条（1353 过、0 败、14 跳过；比撤回前少的 1 条就是删掉的 60 秒窗口用例）全部通过；空库以生产模式起 api 与 web（采集与模型调用关闭），`scripts/smoke.ts` 与 `scripts/mcp-check.ts` 通过；`/api/site/timeline` 仍带路由层原有的 `cache-control: public, max-age=60, s-maxage=60`。

**复审修正（2026-12-04）**

旧 worker 失锁后仍可能排空 470 秒，与接手的 worker 并行写库。pg-boss 的超时只限制等待在途任务的阶段，数据库不应答时前置停止和最后的失败标记、连接池关闭都可能卡住。失锁现在立即拒接业务任务，连已经发出取任务请求但还未进入 handler 的任务也拒绝。由失锁触发的排空给在途任务 15 秒收尾，正常信号停机仍给 470 秒。外层另加 30 秒设硬截止。信号排空中失锁会把硬截止缩到失锁后 45 秒以内，沿用第一次关停及其退出码。队列硬截止时记录日志，释放锁后直接退出。首因是失锁时，清理报错也以 75 退出。信号处理在取锁后立即注册，启动中收到信号会释放锁退出。

取锁与读取后端 PID 合为一条带超时的查询。释放时如果会话已断开，就直接关闭客户端，避免发解锁语句触发重连。进程回归用表锁卡住精选通知，覆盖先失锁和先收到 SIGTERM 两种顺序，以及后续 worker 接手并处理新通知。测试子进程关闭对外开关、移除备份配置，并登记强杀回收及带日志的退出截止时间。暂停后端的用例先核对宿主机上的进程名与当前测试库名，避免容器里的 PID 对错进程。

验收（独立工作树）：迁移安全检查、`npm run typecheck`、`npm run build -w @aihot/web`、`npm run test:web` 78/78、`npm test` 1369 条（1355 过、0 败、14 跳过；比整改后多的 2 条就是上面两条进程用例）全部通过。生产模式下两个真实 worker 进程实测（采集与模型调用关闭，独立库）：

- 正常交接、终止持锁会话、连续信号、暂停持锁后端四个场景与整改时一致：退出码分别是 0、75、0、75，第二个 worker 都在前一个的持锁会话结束后才接手。
- 一条通知任务被表锁卡住时终止持锁会话：worker 约 20 秒退出 75，没有等那条任务；它被记为失败（这条队列不重试）。第二个 worker 接手后把新任务做完。
- 同一条卡住的任务，先 SIGTERM 排空、再终止持锁会话：排空在失锁后约 45 秒被截断，记录 `queue drain cut off`，按首因以 0 退出，`worker stopping` 仍只有一行；那条任务留在 active，按现有的过期流程回收。第二个 worker 接手后把新任务做完。
- 暂停本库全部后端（数据库不应答）：约 15 秒按超时判定失锁；在途任务是 0 条时 pg-boss 的 `stop()` 仍不返回，约 45 秒处截断、退出 75。恢复后端后第二个 worker 约 1 秒接手。
