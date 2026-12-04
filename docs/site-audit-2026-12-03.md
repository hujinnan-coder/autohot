# 网站全面检查报告

- 基线：`7b68519`（2026-12-03），工作区有 `modules/weibo-monitor/backend/{scan,timeline}.ts`、`site/site.ts` 未提交改动，未纳入本次审计。
- 方法：4 路只读静态审计（可用性/导航/响应式、无障碍/SEO、性能/功能完整性、前端安全/代码规范）+ 对全部"高严重度"判定逐条实测复核。
- 测试基线：`npm run typecheck` ✅、`npm run test:web` ✅（83/83 通过，0 skip，Node v24.22.0）。
- 已按 AGENTS.md 的项目约束核对；凡注释里写明理由的设计决策，单列在文末，不计为缺陷。

## 总体判断

架构面是健康的：流式 SSR、统一的可见性谓词（撤回内容全出口一致消失）、后台 CSRF 完整、无外部脚本/iframe、`dangerouslySetInnerHTML` 仅 1 处真正暴露采集内容、web 无任何 `any`/`@ts-ignore`。

真正的问题集中在四块：**SEO 的重复 URL**、**移动端的 h1 与导航缺口**、**详情页的串行数据库往返**、以及**一批移动端可用性细节**。没有发现会导致数据损坏或可被直接利用的高危漏洞。

| 级别 | 数量 | 含义 |
|---|---|---|
| P0 | 4 | 影响搜索收录或核心功能缺失，建议本周修 |
| P1 | 14 | 明显影响性能、体验或代码规范，排进下一轮 |
| P2 | 16 | 打磨项，可批量顺手做 |
| 设计决策 | 3 | 注释里写明理由，不是缺陷，列出供你确认 |

---

## P0（4 项）

### P0-1 同一期报告有两个可索引 URL，canonical 各自为自身

- 位置：`apps/web/app/routes/report-latest.tsx:32-39`（canonical → `/daily`）与 `report-detail.tsx:40-47`（canonical → `/daily/{key}`）；两者都进了 `sitemap.ts:69/81`。weekly/monthly 同样。
- 问题：最新一期日报同时以 `/daily` 和 `/daily/2026-12-03` 对外，title 不同、canonical 不同、JSON-LD 不同——搜索引擎视为两个页面，权重互搏。
- 影响：报告是你最有持续收录价值的内容类型，最新期（流量最大的一期）排名被自我稀释。
- 修法（二选一，建议 A）：
  - A. `/daily` 301 到当期 `/daily/{key}`。`report-latest` 改 loader 里 `redirect()`；导航里"日报"入口仍写 `/daily`，读者无感。
  - B. 保留两址，但 detail 页在"自己就是最新期"时 canonical 指 `/daily`，`reportLd` 同步。改动更小但逻辑长期多一个分支。
- 验收：对最新期抓两个 URL 的 HTML，canonical 一致；sitemap 里同一期只出现一次。

### P0-2 首页与全部页的 h1 只在桌面渲染，移动端没有主标题

- 位置：`home.tsx:47-48`、`all.tsx:117-118`，h1 都包在 `<div className="hidden lg:block">` 内。
- 问题：`display:none` 的元素读屏跳过、搜索引擎按不可见处理。手机端（流量主体 + 移动优先索引）首页和搜索落地页没有 h1。
- 影响：移动索引缺最重要的页面主题信号；读屏用户按标题导航时无入口。
- 修法：把手机端 `FeedBar` 的标题位改成真正的 h1（视觉可不变），桌面那份保留；或把现有 h1 移出 `hidden` 容器、用 `sr-only lg:not-sr-only` 之类让两端各有一份可见/可读主标题。注意别变成同页两个 h1（见 P2 的 hot.tsx 重复问题）。
- 验收：375px 视口下 DOM 里有且仅有一个非 `display:none` 的 h1。

### P0-3 事件页报道时间线被截断后，其余报道全站无入口

- 位置：`story.tsx:373-377`：只渲染一句"显示最近 N 篇，共 M 篇报道"。
- 问题：超过时间线上限的事件，剩余报道在这个页面上没有任何办法打开；且切到"精选报道"筛选时这句文案仍在，N 与实际列表条数对不上。
- 影响：大事件（正是流量最高的事件）的早期报道对读者不可达，功能层面是缺的。
- 修法：给时间线加分页或"查看全部 M 篇"展开（数据已在 `storyReports`，改 loader 支持 `?page=`）；提示文案按当前筛选的实际可见条数渲染。
- 验收：构造 >上限的事件，能翻到最早一篇；精选筛选下不再显示"全部"口径的计数。

### P0-4 手机端后台没有退出登录入口

- 位置：`admin/layout.tsx:110-117`（账号名+退出仅在 `lg:flex` 的桌面 aside），`:121-137` 手机 sticky 顶栏只有 logo 和导航。
- 问题：<1024px 登录后台后无法退出，只能清 Cookie。
- 影响：手机/竖屏 iPad 管理时的基本功能缺失；共用设备上是安全隐患。
- 修法：手机顶栏右侧加账号菜单（含退出），复用桌面那个 `<form method="post" action="/api/auth/logout">`。
- 验收：768px 视口能找到并点通退出。

---

## P1（14 项）

### 性能（3 项）

**P1-1 文章详情一次首屏最多 8 次串行数据库往返。**
`detail.ts` 的 `related:125` → `group:172` → `seatHolders:187` → `firstDaily:200` → `mentionsIn:207` 彼此无依赖却顺序 `await`，`item.tsx:47` 的 loader 之后还串行 `loadFollowups`。慢库时叠加 `entry.server.tsx:10` 的 5s 流超时，可能截断 HTML。修法：无依赖项合 `Promise.all`（约 15-20 行），`loadFollowups` 与主体并行。这是全站最高 QPS 页面，收益最直接。

**P1-2 事件详情约 7 次串行往返。**
`stories.ts:147(why)` → `:153(latestHotRanking)` → `:157(heatSeries)` → `:159(sourceClocks)`，其中 why/ranking/heat 互不依赖。修法同上，`partial` 依赖 `behind` 留在后面（约 10 行）。

**P1-3 正文图缺尺寸导致 CLS。**
`cover.ts:137-140` 注入的封面 `<img>` 只在 og 声明了宽高时才带尺寸；`imgproxy.ts:100-104` 只在发布方自带 width 时给 srcset。转载正文图大量无 `width/height`，懒加载后页面跳动。修法：imgproxy 探测实际宽高回填，或对无尺寸图加固定 `aspect-ratio` 占位盒。

### 安全（1 项）

**P1-4 全站无 CSP。**
`server.ts:86-96` 已有 `X-Frame-Options`/`nosniff`/`Referrer-Policy`/`Permissions-Policy`（Caddy 另有 HSTS），但两边都没有 Content-Security-Policy。`ArticleBody.tsx:153` 是全站唯一渲染采集 HTML 的 sink，目前完全依赖入库时的 `sanitize.ts`（规则本身完备：script/iframe/form 整块丢弃、事件属性不放行、URL 仅 http/https）。入库清洗是单点，建议加一层 CSP 兜底：
`default-src 'self'; script-src 'self' 'nonce-<随机>'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'; img-src 'self' data:`，内联 boot script（`root.tsx:68-69`）用 nonce。修前先确认正文内联样式/图片代理路径不受影响。

### SEO（3 项）

**P1-5 纯 X 帖详情页没有 h1。**
`item.tsx:270/574`：`isPost` 时整页无主标题（`PhoneBar` 标题是 `span`）。修法：用作者名+正文首句生成 h1（视觉可 sr-only）。

**P1-6 英文内容无语言标注，`/original` 整页英文仍 `lang="zh-CN"`。**
`item.tsx:575/648/653` 的英文标题/原文/引用帖无 `lang`；`item-original.tsx` 整页继承 `root.tsx:60` 的 zh-CN。读屏按中文规则读英文。修法：按 `bodyLanguage` 给容器加 `lang="en"`；顺带 `/original` 的 canonical 目前指回中文页（`item-original.tsx:6`），如果希望原文参与排名，改自指并加 `hreflang` 互指——这一步是产品决策，不做也不报错。

**P1-7 分页索引策略不一致 + sitemap 集合页无 lastmod。`
`/all` 的 `page>1` noindex（`all.tsx:51`），`topic` 的 `page>1` 却 indexable 且自指 canonical（`topic.tsx:66`），但又不在 sitemap 里——可索引却拿不到内链权重。统一成一种。另外 `sitemap.ts:66-80` 里 `/`、`/all`、`/hot`、`/topics` 等集合页只有 revision 没有真实 lastmod（reports/stories 有），更新频率信号弱，建议补算。

### 可用性与无障碍（4 项）

**P1-8 Tabs 组件声明了 tab 角色但没有 tabs 交互。**
`ui/Tabs.tsx:80-111`：非链接模式用 `role="tablist"/"tab"`，但无 `aria-controls`/`tabpanel`、无方向键、每个 tab 都在 Tab 序列。读屏把它当标签页组件却无法按模式操作。修法：要么补全 tabs 模式（方向键 + roving tabindex），要么去掉角色改成 `aria-pressed` 按钮组（更省事，这些场景本就是"筛选"不是"标签页"）。

**P1-9 手机热榜与 `/hot` 不一致。**
`features/feed/HotTopics.tsx:49`：`i >= 3 ? "max-sm:hidden"`，≤640px 只显示前 3 条，第 4、5 名被隐藏。修法：手机也渲染 5 条，或卡内加"还有 2 条"展开。

**P1-10 更新日志页移动端没有任何筛选。**
`changelog.tsx:146/163`：类型筛选与月份跳转都是 `hidden side:block`（<1176px 隐藏）。手机上长列表只能从头滚。修法：移动端改成顶栏下拉或横向 chips。

**P1-11 内联链接只靠颜色区分 + 两处焦点不可见。**
`app.css:251` 全局 `a{text-decoration:none}`，正文内联链接（`item.tsx:594`、`about.tsx:160/164`）仅靠颜色，色觉障碍读者无法识别（WCAG 1.4.1）。另外 `about.tsx:254-259` 给非交互 `li` 加了 `tabIndex={0}` 且 `outline-none`（无意义 Tab 停靠 + 焦点几乎不可见），`ui/Controls.tsx:23` 的 Select 也只有边框变色。修法：非导航内联链接加下划线；去掉 li 的 tabIndex；交互控件统一 `focus-visible:ring-2`。

### 架构与规范（1 项）

**P1-12 两处公开接口绕过 publication 读取层 + web 测试违反项目自身规范。**
`site/contact.ts:28/36`、`site/stats.ts:28-43` 直接 `sql` 查库并经 `/api/site/contact`、`/api/site/stats` 公开输出，与 AGENTS.md"所有公开出口都从 publication 读"不符（虽是元数据不是内容，建议迁入或登记为例外）。
另外 `apps/web/tests/page-width.test.ts:104-120`、`article-outline.test.ts:26-31`、`navigation-performance.test.ts:259-289`、`timeline-unread.test.ts:162` 断言像素位置/CSS 类名，正是 AGENTS.md 明令禁止的脆弱测试，改样式就会无故变红。建议改断言可见性、角色或行为结果。

### 回归风险（随时间增长，建议提前处理）

**P1-13 日报归档一次渲染最多 400 期、无分页。**
`daily-archive.tsx:52` 全量 SSR（`reports.ts:445 INDEX_LIMIT=400`），`ReportNav.tsx:38` 侧栏同源 400 项。现在期数少没事，但每天 +1 期，一年后 HTML 体积和渲染成本会显性化。修法：按月分页或分组折叠懒渲染。同时 `daily-archive` 没有空态（0 期时只有"共 0 期"标题），顺手补。

**P1-14 首页时间线 5 秒缓存无陈旧兜底。**
`timeline.ts:56/62` 新鲜期/可陈旧期都只有 5s，冷请求仍要读全部 selected 行（约 2050 行）做 JS 分组；`factInfo:125` 还在 `Promise.all` 之外多一次串行。24e494f 那次 12 秒事故修掉的是逐行扫描，这里的放大风险随数据量仍在。修法：TTL 与页面 60s 对齐并加 stale 兜底；`factInfo` 并入上一轮并行（4 行）。

---

## P2（16 项，打磨清单）

| # | 位置 | 问题 | 修法 |
|---|---|---|---|
| 1 | `ui/Tabs.tsx:55-57`、`Controls.tsx:11/23/43`、`parts.tsx:97`、`Timeline.tsx:88` | 多个交互控件在 lg 断点缩到 26-36px，触屏设备（iPad 横屏、触屏本）低于 44px | 这些组件在 `touch:` 变体下统一回 `h-11`（Sidebar 已有先例） |
| 2 | `starred.tsx:114-121/159`、`ReadingGroup.tsx:72`、`feedback.tsx:282`、`Filters.tsx:190-200` | 导入/导出/取消收藏/展开来源/移除截图/清空搜索都是 17-32px 纯文本或小图标按钮 | 加 `min-h-11` 或 `-m-2 p-2` 扩大热区 |
| 3 | `Timeline.tsx:357-376` | "加载更多/重试"是 `h-9`，未像 Pagination 手机端 `h-11` | 默认 `h-11`、`lg:h-9` |
| 4 | `hot.tsx:264/289` | 榜单为空时头部仍写"讨论最多的 10 件事"，下方却是"暂时没有热点" | 0 条时不显示数量 |
| 5 | `all.tsx:31/161` | 第 50 页才提示"更早请用搜索"，之前无预告；`?page=999` 被静默钳到 50 且 URL 不重定向 | 接近上限提前提示；越界页 301 到第 50 页 |
| 6 | `app.css:614-618` | 条款页表格首列 `white-space:nowrap`，长英文（环境变量名/URL）在手机顶出视口 | 仅桌面 nowrap |
| 7 | `ReportPaper.tsx:503` 等 | 报刊版式依赖 `@container`，iOS 15.4-15.7 Safari 不支持，报头停在最窄档 | 补平行的 `@media` 规则（影响面小，可不做） |
| 8 | `site/site.ts:131` + `shell/nav.ts:70` | `/agent`（MCP/RSS/API 接入说明）被 NAV.hidden 过滤，全站仅条款页一处链接，接近孤儿页 | 放回"更多/我的"，或明确不公开 |
| 9 | `app.css:199-207` | 排名色 `--rank-3 #96702e` 等对白底约 4.3:1，用于 11.5-16px 小字，不达 AA 4.5:1 | 加深或加粗 |
| 10 | `Sidebar.tsx:135/139` | 备案号/驱动文字 9.5px 且 nowrap | ≥11px 并允许换行 |
| 11 | `feedback.tsx:299/305` | 文件输入无 label/aria-label；错误与字段无 `aria-describedby` 关联 | 补关联 |
| 12 | `root.tsx` 全局 | 全站无 `<footer>` 地标（仅两个页面各自有） | 补 contentinfo |
| 13 | `admin-login.tsx:51-66` | 密码框 `h-10`，原生 post 无 pending 态，弱网连点重复提交 | `h-11` + 提交后禁用 |
| 14 | `lib/format.ts:42-48` | 相对时间用 `Math.round`，2h30m 显示"3 小时前"、90s 显示"2 分钟前" | 分钟/小时改 `Math.floor` |
| 15 | `all.tsx:39` | `cachedPage(60,{data})` 未传 upstream，丢弃 API 的 `X-Accel-Expires` 截止（当前恰好同值，属隐患） | 传 upstream |
| 16 | 死代码与可选 SEO 增强 | `lib/clicks.ts` 无引用、`icons.tsx:22 IconChart` 未使用；OG 缺 `og:image:alt`/`twitter:site`；report/hot 缺 BreadcrumbList；首页 WebSite 无 SearchAction | 删死代码；SEO 增强按需 |

---

## 设计决策（注释写明理由，不是缺陷，供你确认是否仍符合意图）

1. **thin 判定只算原文不算译文**（`items.ts:183-195`）：注释写明"so a translation arriving later does not flip the decision"。副作用是英文短推+完整中文译文的页面被 googlebot noindex，译文的 SEO 价值被放弃。如果希望译文参与排名，这个决策值得重议。
2. **同事件 ≥2 篇报道时原文页让位事件页**（`detail.ts:197-204`，`STORY_INDEX_MIN_REPORTS=2`）：注释写明"the event page stands for them in search"，且仅对 googlebot。长篇原创报道也可能因此被 Google 排除而事件页更薄。属于 SEO 策略选择，建议拿几篇实际被排除的原创稿验证一下利弊。
3. **`/all` 最多 2000 条**（`pool.ts:18-19`，50 页×40）：更早内容靠搜索/主题/日报归档兜底，是明确的产品限制。

## 确认无问题的面（不必再查）

- 撤回内容：统一谓词 `scope.ts:22-45`，详情/RSS/sitemap/热榜/日报/品牌页/搜索/OG 一致消失。
- 后台 CSRF：非 GET 强制 `x-csrf-token`，前端 25 个写端点统一封装带 token，无裸 fetch；密钥不下发前端。
- XSS 面：`dangerouslySetInnerHTML` 全量 6+1 处，真正暴露采集内容的只有 `ArticleBody.tsx:153`，入库 sanitize 规则完备；24 处 `target="_blank"` 全部带 `noopener`。
- 架构红线：web 只经 HTTP 读 api，web 无后端依赖、无 db/密钥 import；web 源码 0 个 `any`/`@ts-ignore`；路由命名一致；生产源码 0 个 TODO/FIXME。
- 时间显示：固定 +08:00 计算，与服务器 TZ 无关；相对时间渲染点均带 `suppressHydrationWarning`；无 Safari 非 ISO 日期解析。
- 渐进增强：`prefers-reduced-motion` 全局处理；弹层均 Escape 关闭 + 焦点圈定；`:has()`/`dvh`/`interpolate-size` 均有 `@supports` 或兜底。
- 图片：统一走签名 imgproxy；分享图 1200×630 带 ETag；系统字体栈无外链字体阻塞；highlight.js 动态懒加载。
- 测试基线：typecheck ✅、web 测试 83/83 ✅。

## 建议的修复顺序

1. **P0-1（重复 URL）+ P0-2（移动端 h1）**：都是 SEO 收录问题，改动小、收益立刻，且互不影响可并行。
2. **P0-3（事件页截断）+ P0-4（后台退出）**：功能缺失，各约半天。
3. **P1-1 + P1-2（详情页并行化）**：同一类改法，一次做完两个页面，约 20-30 行。
4. **P1-4（CSP）**：需要先在报告模式（`Content-Security-Policy-Report-Only`）跑几天观察，别直接强制。
5. 其余 P1 排一轮，P2 攒一批顺手做。
