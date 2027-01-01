# 给 Agent 的说明

这是 autohot，一个汽车行业热点站的独立应用（2026-11 从 AIHOT 框架分叉而来；2026-12-27 起站长定不再当框架维护，也不往上游提改动）：采集信源、用模型筛选和写作、归组事件、出日报周报月报，并通过网站、RSS、公开 API、Agent Markdown 和 MCP 对外提供。先读 README，再按任务读 `docs/` 里对应的文档。

## 本站自己的东西在哪

`docs/customize.md` 是上游的改造指南，找文件时仍可参考。这个站自己的东西在 `site/`：站名文案（`site.ts`）、每一步的模型（`models.ts`）、品牌与 Logo（`brand/`）、条款页（`pages/`）、发布在网站根目录的固定文件（`public/`，替换占位符后发布）、更新日志（`changelog.json`）。行业知识在 `industry/`：分类标签（`taxonomy.ts`）、主题（`topics.json`）、示范信源（`sources.json`）、提示词（`prompts/`）、门槛（`selection.ts`）。本站已经在 `apps/` 和 `packages/` 里做了大量自己的改动，需要时直接改；只有这个站要的独立功能，做成模块放进 `modules/`（`docs/architecture.md` 的“模块”）。

这些事要问使用者本人，不要替他决定：站名；要盯哪些信源；什么消息重要、什么是噪声；分类怎么分；条款和隐私说明的内容（`site/pages/` 是模板，上线前需要他本人确认）。

改评分标准时保留原有结构（内容类型、五个维度加权、噪声压制、安全边界），替换的是“什么算重要”“什么算噪声”的例子。门槛要用使用者标注的样本重新校准（`docs/selection.md`），不要凭感觉改数字。

## 运行与检查

- Node.js 24 直接运行 TypeScript，后端没有构建步骤。npm workspaces：`apps/*`、`packages/*`、`industry`、`site`、`modules/*`。
- 本机运行和 Docker 见 `docs/deploy.md`。
- 改完至少跑：
  ```bash
  npm run typecheck
  DATABASE_URL=postgres://127.0.0.1:5432/<名字>_test npm test   # 名字必须以 _test 或 _ci 结尾；没有会自动建好并迁移，账号要能建库
  npm run build -w @aihot/web && npm run test:web
  node scripts/smoke.ts --base http://localhost:3000             # 站点跑起来以后
  ```
- `tests/` 里部分测试用的是示例行业的分类、标签和公司，改了 `industry/taxonomy.ts` 后把这些例子换成新行业的对应项。
- 日常小改的快速回归（约一分钟）够用：`npm run typecheck` + `tests/analyze.test.ts` 等相关子集 + `npm run test:web`；全量 `npm test` 留给大改或合并前。

## 加信源的固定流程

探测可用 RSS/列表 → **抽样 3–5 篇详情页核对内容属性**：原创/转载标记（门户频道常是自媒体平台聚合，如搜狐号、凤凰号，列表层看不出来，要看文章页的作者与来源）；同一事实是否与已有信源构成供稿重复（如网通社供稿多家门户）→ 追加 `industry/sources.json` → seed 入库 → 核对 `fetch_runs` 与 `articles` 的条数、时间、摘要。抽样不合格就不入库：接入后再撤下要白付采集、评分和重发布的成本。

批量加源一天不超过 10 个，或把 `initialBackfillLimit`（新源首次回填条数）降到 5：一次性几十个源 × 10 条存量会撑爆当天的评分、精选和日报，当日运营数据全部失真。

## 撤信源与改已入库源

seed 只增不改（`ON CONFLICT DO NOTHING`）：部署时跑的 seed 只补新源，撤源、改 config、停用都不会从 `industry/sources.json` 同步到库——清单是账，库才是生效的地方。

- 撤源不删清单条目：改成 `enabled: false` 带理由留在清单，同时停用本地库和生产库的 `sources` 行（停用即时生效，不用重启 worker）。只删清单条目，库里那行还开着会一直采下去（2026-11-30 和讯汽车：清单删了两天没人发现，175 条转载进了精选）。
- 连历史内容一起清：`\copy` 备份该源 articles → 删 articles（级联清 analyses、publications、story_signals、fact_articles 等 12 张表）→ 删无支撑的 fact/story（story_aliases 无级联要先删，merged_into 指向待删的先置 NULL）→ 清悬空 embeddings（`kind='article' AND ref_id NOT IN (SELECT id FROM articles)`）。已发布上页面的先走编辑覆盖 withdrawn 下架。
- 改已入库源的 config：seed 不覆盖，手动 UPDATE（postgres.js 的 `sql.json()`；`JSON.stringify` 直拼会双重编码）。
- 撤完双向核对：库里 enabled 的源（weibo 系除外，它们只存在于库）必须都在清单里且 enabled，清单里 enabled 的也必须在库里。每日 09:30 巡检会报四类漂移（库开清单无、清单开库无、清单开库停、清单退役库仍开），出现即按上面补操作。

## 多会话共用这个检出时的规矩

- 日常 Web、API 发布和回滚（含自动化）只用 ssh autohot-publish，按 docs/deploy.md 提交候选引用并执行已核准的一次性发布单。禁止使用 root 凭据补救拒绝或冲突。autohot-server 仅供独立管理员审核、维护及紧急管理。 管理员应急发布也必须使用 autohot-release。先核对实际镜像和完整 Compose 链。禁止从旧目录直接重建、停服或改写运行标签。锁冲突或基线变化时停止并重新核对。Worker、数据库维护另行持 /root/myhot/.release.lock，不能捎带重建其他服务。 详见 docs/deploy.md。
- 购车计算器已永久下线。生产发布和回滚都要从各服务当前运行的镜像 ID 和完整 Compose 文件链开始核对，禁止复用未经核验的旧快照或旧构建目录。切换前在服务器执行 `/root/myhot/deploy/check-image.sh <候选镜像ID> …`，任一失败就停止切换，重新构建。保留生产 Compose 的 `retired-check` 和启动检查，不能用旧镜像自带的冒烟脚本代替。切换后用当前仓库的 `scripts/smoke.ts` 验证旧路由及三份旧 JS 均为 404。
- 改 `industry/sources.json` 前先读一遍当前文件（别的会话可能刚加过条目，id 和末尾都在变），追加而不是重写；加完核对 id 无重复。
- 重启 api/worker/web 前 `lsof -nP -iTCP:<端口> -sTCP:LISTEN` 确认进程归属，kill 旧的再起新的，起完看日志没有 `EADDRINUSE`、curl 验证内容是新的——进程悄悄崩掉时旧进程会一直服务旧代码。
- 各自提交自己负责的文件，`git add` 指定路径，不用 `-A`：进行中的半成品（新模块、迁移、测试）不捎带进别人的提交；数据库迁移尤其如此，一旦提交发布就不可改。

## 要守住的规则

- 前端（`apps/web`）只通过 HTTP 读 `apps/api`，数据库、模型调用和密钥只在后端。
- 所有公开出口都从 `packages/backend/src/publication/` 这一个读取层读，新增公开出口也一样。
- 读者打开页面不触发模型调用；模型只在 worker 的任务里调用。
- 付费请求都经过回执（`providers/receipts.ts`）和预算熔断，不要绕开。
- 安全阀只有设成 `true` 才打开。开发时保持关闭：`COLLECT_ENABLED`、`MODEL_CALLS_ENABLED`、`FEISHU_*_ENABLED`、`DINGTALK_CONTENT_PUSH_ENABLED`、`INDEXNOW_SUBMIT_ENABLED`、`BAIDU_PUSH_ENABLED`。测试里推送一直关着，采集和模型调用只连本地假服务，不访问任何外部服务。
- 信源默认只展示摘要和原文链接（`site_fulltext` 关）；只有来源明确允许时才打开全文。
- 公开内容匿名，管理员和访客看到的一样；后台只允许管理员。
- 停用或替换一个功能、机制时，同一个改动删掉它的代码、测试、文档和存下的状态（库表与列、定时任务、settings、环境变量和 `.env.example` 里的项）；会删掉使用者已有数据的，在 `docs/deploy.md` 的更新说明里写明。加锁、重试、兼容旧格式、开关和兜底，先要有证据：真实部署里发生过，或平台的语义决定它会发生。
- 数据库迁移放在 `database/migrations/`（只属于某个模块的表放在它的 `migrations/`），按完整文件名排序执行和记账；编号相同的不同文件分别执行，新增迁移使用新的文件名，已经发布的迁移不改。从 `0055` 起，每个文件只放一条允许在线执行的语句，PR 会检查；索引使用 `CONCURRENTLY IF NOT EXISTS`，大批数据回填不放进发布迁移。约束验证和破坏性变更先按 [迁移约定](docs/architecture.md#数据库迁移) 设计，不能修改历史文件或关闭检查绕过。
- 不要提交 `.env`、密钥和 `.data/`。
- 不要使用 AIHOT 的名字和 Logo。

## 写代码

匹配周围代码的写法、命名和注释密度。选能清楚解决问题的简单方案，只定义正在使用的抽象。验证改动涉及的重要行为，不为简单的样式改动写测试。

## 上游 AIHOT 的评审规矩（留存）

本仓库不往 `KKKKhazix/AIHOT` 提改动。下面是上游评审里最常被退回或返工的情况，其中「先找现有的」「测试只证明你想到的情况」「测试守行为，不守写法」「改全」四条在本仓库照常适用：

- **只收对所有站都成立的改进。** 新开关、新的配置入口和新功能再小也算产品行为，先开 Issue 讲清场景。你们站自己的规定、数字和例子留在自己的 `industry/`、`site/`，不写进共享的提示词模板、注释和测试。
- **先找现有的。** 加函数、插口或配置前先搜一遍：模块发自己的文件用 `apps/api/src/routes/static.ts` 的 `sendFile`，接中转站填 `LLM_BASE_URL`。
- **测试只证明你想到的情况。** 动了采集、日期、正文清洗、精选或归组的，拿一批公开的真实订阅和网页跑改动前后，在 PR 里写有多少条结果变了、变的是否都对。中文网页的时间常不带时区，按信源时区读（默认 `+08:00`），上面的 “CST” 一般指北京时间；测试结果不能取决于运行机器的时区。
- **测试守行为，不守写法。** 复现问题的测试并进这个功能已有的测试文件，不为一次修复新开文件；不断言私有常量、CSS 类名、像素位置或浏览器自己的行为，不把重构前的输出钉成永久测试。合并前会按这个标准删减测试。
- **这几类文件不收外部 PR 的修改：** 依赖与锁文件（版本升级由 dependabot 提）、`AGENTS.md`、`CLAUDE.md`、`CONTRIBUTING.md`、`SECURITY.md` 和 `.agents/`、`.claude/` 下的规则、二进制文件（测试要的样本请用代码生成）。需要改的先开 Issue 说明，由维护者来改。
- **改全。** 新的环境变量写进 `.env.example`，新的站点配置写进 `site/`；改了配置字段的意思，示例配置跟着改，让已部署的站升级后行为不变；改一个读者看到的名字或入口，出现它的地方一起改。新增或更改导航配置时，分别核对默认配置与非默认配置的电脑侧栏、手机底栏、返回和“我的”入口，入口变少时的标签布局也要在浏览器里看。
