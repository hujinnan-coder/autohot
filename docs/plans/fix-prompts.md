# 网站整改执行提示词（三批）

来源：`docs/site-audit-2026-12-03.md`（基线 `7b68519`）。每条任务书写明了现状位置、改动要求、验收标准和禁止事项，行号均已实测。
用法：**每批整段复制**给一个执行会话；批内顺序即建议执行顺序。标了「需先确认」的条目，执行者应先向你问清再动手，不要自行拍板。

---

## 执行记录（2026-12-04）

站长确认后做了第一批的任务 1、2、4，各一个提交，没有迁移和新的环境变量：

- **任务 1（报告重复地址）**：`/daily`、`/weekly`、`/monthly` 三个入口在有报告时 301 到当期地址，没有报告时仍是空态页；站点地图不再列这三个入口。曾有人担心 301 会被缓存成旧期次——不成立：`apps/web/server.ts` 的 `pageResponse` 对所有非 200 的页面响应强制 `private, no-store`，站内导航用的 `.data` 请求同样；本地起服务用 curl 实测过。代价：点「日报」标签多一次不缓存的跳转；断网时点它不再返回缓存的当期页（入口本身不再有页面数据）。
- **任务 2（手机端 h1）**：首页与 `/all` 改成同一个 h1 在所有宽度都在 DOM 里，手机上 `sr-only`、桌面 `lg:not-sr-only`（本站 `lg` 是 700px）。`page-width.test.ts` 在 13 个宽度、两种引擎上断言每页恰好一个可见的 h1。
- **任务 4（手机后台退出）**：没有侧栏的宽度（700px 以下）顶栏右端加账号菜单（复用 `components/ui/Menu.tsx`），显示账号名和「退出登录」表单。
- **任务 3（事件页截断）没做**：本地库 1653 个事件里只有 1 个超过 100 篇，等真有大事件再补。

第二批里有两处过时，派发前先改：

- **任务 5 前半作废**：热榜手机只显示前 3 条是 `HotTopics.tsx` 注释写明的有意设计（让信息流从第一屏开始），要改需先问站长。
- **任务 7 缩一半**：`site/stats.ts` 已在 `4c30695` 迁入 publication 层，只剩 `site/contact.ts`（二维码设置与头像地址，属元数据）要不要登记为例外。

---

## 公共约束（已包含在每批提示词里，无需单独发）

- 前端（`apps/web`）只通过 HTTP 读 `apps/api`；公开出口都从 `packages/backend/src/publication/` 读。
- 读者打开页面不触发模型调用；付费请求都走 `providers/receipts.ts`。
- 测试并入已有文件，复现问题的用例不新开文件；不断言 CSS 类名、像素位置或浏览器自身行为。
- 改完至少跑：`npm run typecheck`、`npm run test:web`，以及受影响的后端测试子集。
- `git add` 指定路径，不用 `-A`；不改 `industry/sources.json`、不改迁移历史文件、不引入新依赖。
- 不顺手改评分门槛、不改与本任务无关的文件。

---

## 第一批：P0 四项（搜索收录 + 功能缺失）

```text
你在 /Users/huxiaohu/Desktop/autohot 仓库执行网站整改。这是 React Router 7 SSR + Fastify + PostgreSQL 的行业热点站，Node 24 直接跑 TS。基线 7b68519。只做下面四项，按顺序，每项独立提交（git add 指定路径）。

硬约束：web 只经 HTTP 读 api；测试并入已有文件、不断言 CSS 类名/像素；改完跑 npm run typecheck 和 npm run test:web（当前 83/83 全绿，不允许变红）；不引入新依赖；不改无关文件。

【任务 1】消除报告页的重复可索引 URL
现状：最新一期日报同时以 /daily 和 /daily/{key} 对外。report-latest.tsx:32-39 的 canonical 指 /daily，report-detail.tsx:40-47 的 canonical 指 /daily/{key}，两者都进了 packages/backend/src/publication/sitemap.ts:69/81。weekly/monthly 同构（KIND_PATH 映射）。
问题：同一期内容两个 URL、两套 title/canonical/JSON-LD，搜索权重互搏。
做法（方案 A，已拍板方向，若你发现更简实现可提出再改）：/daily、/weekly、/monthly 这三个"最新期"路由在 loader 里 301 redirect 到当期 /{kind}/{key}；没有已发布期时保持现有空态页（不跳转）。report-latest.tsx 的页面组件与 meta 随之删除冗余，保留空态分支。reportLd 的调用点同步检查，确保不再输出 /daily 的 JSON-LD。导航里"日报"等入口仍写 /daily（读者无感，301 由服务端完成）。
验收：curl -sI /daily 返回 301 且 Location 指向当期 key；/daily/{当期key} 200 且 canonical 自指；sitemap.xml 里同一期只出现一次；空库时 /daily 返回 200 空态而非 404/301 死循环。
注意：report-latest 与 report-detail 共用 ReportLayout/ReportPaper，别动这两个组件本身。

【任务 2】首页与全部页补移动端 h1
现状：home.tsx:47-48 与 all.tsx:117-118 的 h1 都包在 <div className="hidden lg:block"> 内，移动端 DOM 里没有可见/可读的 h1。手机端标题由 FeedBar 渲染（非 h1）。
做法：让手机端也有且仅有一个 h1。推荐：FeedBar 的标题位改成 h1（视觉样式不变），桌面那份保留；注意 hot.tsx:288 与 PhoneBar.tsx:61 已存在"同页两个 h1"的问题，不要复制这个模式——最终每页 DOM 里只能有一个非 display:none 的 h1，另一处如保留需降级为 p/span。/all 带搜索词时 h1 用 `搜索"{q}"`。
验收：375px 与 1280px 视口各取首页、/all、/all?q=xx 的 HTML，各恰好一个非 hidden 的 h1；桌面视觉无变化。

【任务 3】事件页报道时间线补全量入口
现状：story.tsx:373-377 只显示"显示最近 N 篇，共 M 篇报道"，超过时间线上限的报道无任何入口；且切到"精选报道"筛选时这句仍在，N 与列表实际条数不符。
做法：给事件页时间线加分页（loader 支持 ?page=，沿现有 publications 查询的游标/LIMIT 模式），页底加分页器；截断提示只在"全部报道"筛选下出现，且计数与当前筛选一致。不要做成前端一次性拉全量。
验收：构造超过上限的事件（或拿现有大事件），能逐页翻到最早一篇；精选筛选下不再出现全量口径的提示；URL 带 page 参数可直接分享。

【任务 4】手机端后台补退出登录
现状：admin/layout.tsx:110-117 的账号名与退出登录仅在 lg:flex 的桌面 aside；:121-137 的手机 sticky 顶栏只有 logo 和导航。
做法：手机顶栏右侧加账号菜单（含退出），复用桌面那个 <form method="post" action="/api/auth/logout">；触控目标 ≥44px。
验收：768px 视口能找到并点通退出，退出后回登录页；桌面布局不变。

完成后报告：每项改了哪些文件、测试输出、以及任务 1 的两个 curl 实测结果。
```

---

## 第二批：P1 重点（性能并行化 + 安全 + 规范）

```text
你在 /Users/huxiaohu/Desktop/autohot 仓库执行第二批整改。基线：第一批已完成后的 HEAD。只做下列各项，每项独立提交。

硬约束同前：web 只经 HTTP 读 api；公开出口都走 packages/backend/src/publication/；测试并入已有文件、不断言 CSS 类名/像素；改完跑 npm run typecheck、npm run test:web 及受影响的后端测试子集；不引入新依赖。

【任务 1】详情页数据库查询并行化（约 30 行，收益最直接）
- packages/backend/src/publication/detail.ts：related(:125)、group(:172)、seatHolders(:187)、firstDaily(:200)、mentionsIn(:207) 五处彼此无依赖却顺序 await，合并为 Promise.all；item.tsx:47 的 loader 里 loadFollowups 与详情主体并行。注意 seatHolders 只需 row+now，group 依赖 row.fact_id（无 fact_id 时跳过），保持原有空值语义。
- packages/backend/src/publication/stories.ts：why(:147)、latestHotRanking(:153)、heatSeries(:157)、sourceClocks(:159) 中前三者与 clocks 互不依赖，合 Promise.all；:160 的 partial 依赖 behind，留在其后。
- packages/backend/src/publication/timeline.ts:125 的 factInfo 只依赖 factIds，并入 :115 的 Promise.all（约 4 行）。
验收：行为完全不变（这是纯重构），相关测试 content-publication.test.ts、mentions.test.ts、timeline-day-counts.test.ts 全绿；可用 EXPLAIN 或日志计时对比前后往返次数（详情页 6→2 个批次）。

【任务 2】以 Report-Only 模式引入 CSP
现状：apps/web/server.ts:86-96 已下发 X-Frame-Options/nosniff/Referrer-Policy/Permissions-Policy，无 CSP。全站唯一渲染采集 HTML 的 sink 是 features/item/ArticleBody.tsx:153（入库时已经 sanitize.ts 白名单清洗）。
做法：加 Content-Security-Policy-Report-Only（不要直接强制），指令：default-src 'self'; script-src 'self' 'nonce-<每请求随机>'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'; img-src 'self' data:。root.tsx:68-69 的两处内联 boot script 加 nonce 并通过 loader 传入。report-uri 先不配（或配到后端一个仅记录日志的端点，你选更简单的）。
观察点：正文图片代理 /api/img-proxy、highlight.js 动态 import、视频源是否在 default-src 'self' 下被误拦——把会误拦的资源列入白名单并说明理由。
验收：页面功能无回归；响应头带 Report-Only；把观察期发现的违规项列成清单交回，不自行转为强制。

【任务 3】X 帖详情页 h1 + 英文内容 lang 标注
- item.tsx:270/574：isPost（纯 X 推文）时整页无 h1，用作者名+正文首句生成一个 h1（可 sr-only）。
- item.tsx:575/648/653 的英文标题/原文/引用帖容器，按 bodyLanguage 加 lang="en"；item-original.tsx 整页英文时在根容器标 lang="en"。
注意：item-original.tsx:6 的 canonical 目前指回中文页，这是有意设计，不要改；hreflang 不做。
验收：X 帖页有且仅有一个 h1；英文容器带正确 lang。

【任务 4】Tabs 组件角色修正
现状：components/ui/Tabs.tsx:80-111 非链接模式声明 role="tablist"/"tab"，但无 aria-controls/tabpanel、无方向键、每个 tab 都在 Tab 序列，读屏被误导。
做法：这些场景是"筛选"不是"标签页"——去掉 tablist/tab 角色，改为普通按钮组 + aria-pressed（不改视觉）。item.tsx:633、story.tsx:348 等调用点逐一核对。
验收：读屏工具不再把它读成标签页；点击行为不变。

【任务 5】手机热榜与 /hot 对齐 + 更新日志移动筛选
- features/feed/HotTopics.tsx:49 的 i >= 3 ? "max-sm:hidden" 使手机只显示前 3 条：改为手机也渲染 5 条（或加"还有 2 条"展开，你选改动小的）。
- changelog.tsx:146/163 的类型筛选与月份跳转在 <1176px 隐藏：移动端补一个顶栏下拉或横向 chips。
验收：375px 下热榜与 /hot 一致；手机上能按类型筛选、按月份跳转。

【任务 6】内联链接下划线 + 焦点可见性
- app.css:251 全局 a{text-decoration:none}：仅对正文/内容区的内联链接恢复下划线（item.tsx:594、about.tsx:160/164 等），导航与按钮式链接保持不变。
- about.tsx:254-259：非交互 li 去掉 tabIndex={0} 与 outline-none。
- components/ui/Controls.tsx:23 的 Select：补 focus-visible:ring-2。
验收：键盘 Tab 全程有可见焦点；正文链接不再只靠颜色区分。

【任务 7】publication 读取层例外登记 + 脆弱测试修正
- packages/backend/src/site/contact.ts:28/36 与 site/stats.ts:28-43 直查库并公开输出：迁入 publication/ 读取层；若确属非内容元数据，则在文件头注释与 docs/architecture.md 里登记为例外（二选一，说明你选的理由）。
- apps/web/tests/page-width.test.ts:104-120、article-outline.test.ts:26-31、navigation-performance.test.ts:259-289、timeline-unread.test.ts:162：这些断言像素位置/CSS 类名，违反 AGENTS.md 测试规范。改断言可见性、无障碍角色或行为结果，保持原有测试意图（防横向溢出、大纲可见、复制按钮工作、未读样式存在）。
验收：npm run test:web 全绿；新断言不再引用具体像素值与工具类名。

完成后报告：每项改动文件清单、测试输出、任务 2 的 CSP 违规观察清单。
```

---

## 第三批：P2 打磨（可攒一批一次做）

```text
你在 /Users/huxiaohu/Desktop/autohot 仓库做一批小规模体验打磨。每项都很小，按文件就近合并提交（不超过 4 个提交）。硬约束同前；纯样式改动不写新测试，但不要弄坏现有测试。

1. 触控目标：ui/Tabs.tsx:55-57、Controls.tsx:11/23/43、parts.tsx:97、Timeline.tsx:88 的交互控件在触屏（touch: 变体）下统一回 h-11（Sidebar 已有先例）；starred.tsx:114-121/159、ReadingGroup.tsx:72、feedback.tsx:282、Filters.tsx:190-200 的小按钮加 min-h-11 或 -m-2 p-2 热区；Timeline.tsx:357-376 的"加载更多/重试"改默认 h-11、lg:h-9。
2. hot.tsx:264/289：榜单为空时头部不写"讨论最多的 10 件事"，数量仅在非空时显示。
3. all.tsx:31/161：页号接近 50 上限时提前提示"更早内容请用搜索"；?page=999 等越界请求 301 到第 50 页（不要静默钳制）。
4. app.css:614-618：条款页表格首列 white-space:nowrap 改为仅桌面生效。
5. 导航：/agent 目前在 NAV.hidden（site/site.ts:131）里、全站仅条款页一处链接——需先确认：把它放回"更多/我的"，还是明确不公开？确认后执行。
6. 对比度：app.css:199-207 的 --rank-3 等排名色加深到小字 AA（4.5:1）；Sidebar.tsx:135/139 的 9.5px 文字提到 ≥11px 并允许换行。
7. feedback.tsx:299/305：文件输入补 label/aria-label；错误提示与字段用 aria-describedby 关联。
8. admin-login.tsx:51-66：密码框 h-11，提交后禁用按钮防重复提交。
9. lib/format.ts:42-48：相对时间的分钟/小时改 Math.floor（2h30m 显示"2 小时前"）。
10. all.tsx:39：cachedPage(60,{data}) 补传 upstream，与其他路由一致。
11. 死代码：删除无引用的 lib/clicks.ts 与 icons.tsx:22 的 IconChart（先全仓 grep 确认无引用再删）。
12. daily-archive.tsx：补空态（0 期时显示 EmptyState"还没有发布日报"）。
13. 可选 SEO 增强（做了就单独提交）：OG 补 og:image:alt；report/hot 页补 BreadcrumbList；sitemap 集合页（sitemap.ts:66-80）补真实 lastmod。

完成后报告：每项一句话说明 + 测试输出；第 5 项的确认结果单独说明。
```

---

## 暂不派发的三项（设计决策，需要你确认后再写任务书）

1. **thin 判定是否纳入译文长度**（`items.ts:183-195`）：现设计有意不算译文（避免索引抖动），代价是英文短推+完整中文译文页被 googlebot noindex。若你希望译文参与排名，我再写改动任务书。
2. **同事件 ≥2 篇报道时原文页让位事件页**（`detail.ts:197-204`）：现设计仅对 googlebot。若发现原创长文被误伤，再议。
3. **日报归档 400 期分页**（`daily-archive.tsx:52`）：现在期数少不急，期数过 200 时提醒我写任务书。
