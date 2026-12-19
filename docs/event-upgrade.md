# AutoHot 事件与精选整改记录

2026 年 12 月 16 日。对照基线为 `c2494517`，执行过程中新增的 `65b65c90` 修改了重汽采集与测试，未修改此处的事件读取和换卡逻辑。核查范围包含自动归组、新稿与修订稿、席位结算、首页与热点、日报取稿、事件与文章页、海报、Markdown、v1、RSS、Agent 和 MCP。所有试验均在本地合成数据或进程内模拟站点进行，未读取线上内容、付费调用或修改历史记录。

## 关键结论与代码依据

### P0 代表稿与断档边界

原有新稿查询漏掉账号分量、来源名及渠道。新旧两边均从公开投影取值，用 `CANDIDATE_COLUMNS` 及 `cardHolder` 处理微博让位、当事方、信息更完整的报道、权威媒体与普通来源。普通来源中，已标明转述的报道不能靠粉丝数抢走非转述报道的席位。同分量或分量未知按时间、稿件编号稳定排序。当事人发言及同一网址的修订保留既有规则。

基线 `packages/backend/src/events/group.ts` 第 525–528 行

```ts
      const [mine] = await sql<{ source_tier: string; publisher_role: string | null; owner_entity_id: string | null; fact_subject: string | null }[]>`
        SELECT s.tier AS source_tier, s.config->>'publisherRole' AS publisher_role, s.owner_entity_id,
          (SELECT subject FROM facts WHERE id = ${ownFact}) AS fact_subject
        FROM publications p JOIN sources s ON s.id = p.source_id WHERE p.article_id = ${reader.articleId}`;
```

工作区 `packages/backend/src/publication/seats.ts` 第 17–20 行

```ts
export const CANDIDATE_COLUMNS = sql`p.article_id, p.source_id, p.channel, p.body_mode, p.score, p.timeline_at, ${REPRESENTATIVE_COLUMNS},
  CASE WHEN p.channel = 'weibo' THEN ${storyPress} ELSE false END AS "storyPress"`;
export const SEAT_COLUMNS = sql`${CANDIDATE_COLUMNS}, p.selected, p.seat,
  (p.selected AND p.visibility = 'public' AND ${ownFactEvidenceCondition()}) AS holds`;
```

`events/cards.ts` 和 `events/group.ts` 读取发布后的标题、摘要、分类与精选候选标志。编辑选择与原帖文案遵循发布投影。正文仍供身份和出处判断，`industry/prompts/group-batch.md` 明确只有读者可见的增量可以计入。遇到卡片标题与摘要逐字相同的重复输入，归组额外拦截模型只凭正文声称的增量。语义相近但用词不同的情况仍依赖现有模型判断，本轮只验证本地桩的输入和决策流程，不推断真实查准率。

工作区 `packages/backend/src/events/cards.ts` 第 44–47 行

```ts
    SELECT p.source_id, s.name AS source, (s.tier = 'T1') AS first_party, p.title, p.summary, p.category,
      p.timeline_at, p.published_at, a.publication_time, a.url
    FROM publications p JOIN articles a ON a.id = p.article_id JOIN sources s ON s.id = p.source_id
    WHERE p.article_id = ${articleId} AND p.visibility = 'public' AND p.selection_candidate AND s.participation_mode = 'editorial'`;
```

原判断使用严格大于四天。现将恰好 96 小时纳入断档，稿件保持公开并继续作为事件证据，后续报道按最近一条较早报道计算。显式历史导入及缺失发布时间维持既有分支。**后续决定 2A、3B（2026-12-16）**。人工恢复仍受断档限制，时间判断仅使用[事件页当前公开证据](grouping.md#事件断档与精选)。新回归覆盖撤下唯一前序、撤下中间稿、未到开放时间、恢复及非精选公开稿。

基线 `packages/backend/src/publication/publish.ts` 第 355–358 行

```ts
        AND a.id <> ${articleId} AND a.published_at < ${article.published_at}`;
    const prevPub = prev?.max ?? null;
    staleStory = prevPub !== null && article.published_at.getTime() - prevPub.getTime() > 4 * 86400_000;
  }
```

工作区 `packages/backend/src/publication/publish.ts` 第 355–358 行

```ts
        AND a.id <> ${articleId} AND a.published_at < ${article.published_at}`;
    const prevPub = prev?.max ?? null;
    staleStory = prevPub !== null && article.published_at.getTime() - prevPub.getTime() >= 96 * 3600_000;
  }
```

微博补链可只改变 URL 而不改变修订号。现在归组加锁、落库和失败回写同时检查修订号与 URL，避免旧占位链接的任务覆盖补链后的新判断。自动任务不覆盖人工归属。

### P0 来源和时间、P2 阅读体验

此前事件导出把某项事实的最早时间配到了后来的代表稿来源上。现在最早报道和代表报道分别指向自己的文章与时间。后发普通代表稿标注为“代表报道”。无可信发布时间时，网站时间线与读者 Markdown 标明收录时间。事实来源对照展示最早一篇、首条官方来源及已有证据支持的补充，转述另行标记。没有明确证据时不推断信源独立性。下载、Agent 与 MCP 的文字提示说明 AI 整理及核实需要，保持既有全文授权边界。

基线 `packages/backend/src/publication/markdown.ts` 第 54–57 行

```ts
  if (story.developments.length > 1 || story.developments.some((d) => d.chain.length)) {
    blocks.push("## 事件进展", story.developments.map((d) =>
      `- ${stamp(d.firstReportAt)} · ${link(d.title, itemUrl(d.representative.id))} · ${text(d.representative.source.name)}`).join("\n"));
  }
```

工作区 `packages/backend/src/publication/markdown.ts` 第 58–61 行

```ts
      const rep = d.representative;
      const first = d.chain.find(r => r.id === d.firstReportId);
      const earliest = first ? `  \n  ${first.undated ? "最早收录" : "最早报道"} · ${stamp(first.publishedAt)} · ${link(first.source.name, itemUrl(first.id))}` : "";
      return `- ${link(d.title, itemUrl(rep.id))} · 代表报道 · ${text(rep.source.name)} · ${rep.undated ? "收录于 " : ""}${stamp(rep.publishedAt)}${earliest}`;
```

`apps/web/app/lib/local-state.ts` 通过现有存储封装记录最近 100 个事件编号、访问时间和实际展示的最新进展时间，站点不接收本地访问列表。该数量是本次采用的本机容量上限。事件概览提供“关于上次阅读提示”和清除入口。使用当前可见报道的收录或精选放行时间区分新增事实与官方、补充来源的新进展，普通转述不单独触发进展提示。存储受限时保留阅读能力。没有独立的历史首次可见时间账本，旧稿重新入选、跨设备或设备时钟差异可能影响标记。

管理员在人工修正中主动填写的重大事实说明独立保存在 `editorial_overrides.fields.publicCorrections`。服务端记录时间，接口仅映射 `at` 与 `note`。普通改字不生成记录，下架、仅摘要与需压制原文的稿件不显示该说明。文章详情、事件报道时间线及相应读者 Markdown 使用同一说明。管理员需只写已核实、允许公开的更正事实，系统不会自动检查自由文本中的个人信息，也不会从旧文或审计原因反推说明。

工作区 `packages/backend/src/admin/content.ts` 第 314–318 行

```ts
  // Only a deliberate public note becomes reader-facing. Never infer a correction from the
  // audit reason, an editor's name, previous copy or an ordinary spelling edit.
  const note = z.string().trim().min(1).max(240).optional().parse(input.publicCorrection);
  const published = await sql.begin(async (tx) => {
    const before = await overrideRow(id, tx);
```

### P1 大事件读取

原详情先将所有可公开稿件的标题、摘要及其他字段加载到应用，再做筛选与分页。现由 `publication/story-content.ts` 在数据库中按主报道、普通报道、提及的优先顺序去重，按条件统计并限制当前页，站内每页最多 100 篇，v1 最新 50 篇。事实进展单独选择候选，再取展示所需文案。主题统计在数据库中聚合，已生成综述只校验实际用过的输入。完整 Markdown 导出单独读取全量时间线，跳过热度曲线、榜单、主题等无关字段。

基线 `packages/backend/src/publication/stories.ts` 第 216–219 行

```ts
  const selectedReports = reports.filter((r) => r.selected);
  const { order, filter, page: requestedPage } = view === "export" ? DEFAULT_TIMELINE : view;
  const matchingReports = filter === "selected" ? selectedReports : reports;
  const total = matchingReports.length;
```

工作区 `packages/backend/src/publication/story-content.ts` 第 98–102 行

```ts
      ${timeline ? sql`ARRAY(SELECT id FROM m WHERE evidence AND official ORDER BY at DESC, id LIMIT 12)` : sql`ARRAY[]::text[]`} AS official,
      ARRAY(SELECT id FROM m WHERE ${!selected} OR selected ORDER BY ${orderBy}
        LIMIT ${pageSize} OFFSET least(${Math.min(offset, 2147483647)}::int,
          greatest(0, ((${selected ? sql`c.selected` : sql`c.reports`} - 1) / ${TIMELINE_PAGE_SIZE}::int) * ${TIMELINE_PAGE_SIZE}::int))) AS page_ids
    FROM counts c JOIN stories st ON st.id = ${storyId} WHERE c.first_at IS NOT NULL AND st.merged_into IS NULL`;
```

海报通常先读取最近三个事实及首个事实，去掉与导读或已选标题重复的文案，最多展示两条。如遇连续重复或无摘要，按需扩大候选窗口。普通横图不取事实进展。两者均不读热度时序和主题目录。仅合并同一页面或图片的在途请求，后续请求仍核验当前内容，以免更新或下架后继续给出过期的 304。数据库仍需遍历可见成员做统计，含大量独立事实、官方稿或重要补充的事件会取回更多展示行。

工作区 `packages/backend/src/publication/stories.ts` 第 64–68 行

```ts
export const loadStoryForImage = shared(({ storyId, poster }: { storyId: number; poster: boolean }) => `${storyId}:${poster}`,
  async ({ storyId, poster }) => {
    const now = new Date();
    let limit = 3;
    const [initial, texts, ranking] = await Promise.all([
```

## 隔离验证

测试库位于本机临时 PostgreSQL 实例的回环端口 56482，Node 24.22.3。测试框架为每个数据库测试文件复制专用数据库和临时数据目录，业务样本使用独立编号。模型使用测试桩，浏览器访问随机回环端口的模拟 API。下列命令在已安装依赖的隔离副本中复现，测试库名必须以 `_test` 或 `_ci` 结尾。

```sh
export DATABASE_URL=postgres://127.0.0.1:56482/content_test
npm run typecheck
node --test-global-setup=tests/databases.ts --import ./tests/databases.ts --test \
  tests/news-value.test.ts tests/content-freshness.test.ts tests/content-publication.test.ts \
  tests/grouping-reliability.test.ts tests/events.test.ts tests/hot.test.ts tests/agent-public.test.ts \
  tests/publication.test.ts tests/topics.test.ts tests/topic-membership.test.ts tests/topics-withdrawal.test.ts \
  tests/seats.test.ts tests/independent-selected.test.ts tests/timeline-group-scope.test.ts
npm run build -w @aihot/web
node --test apps/web/tests/local-state.test.ts
node --test --test-name-pattern='story paging' apps/web/tests/item-copy.test.ts
node --test-global-setup=tests/databases.ts --import ./tests/databases.ts --test tests/bench/story-read.ts
```

- 类型检查和前端构建成功。14 组服务端专项测试最终运行 250 项全部通过，含双向换卡、同秒排序、转述、原帖、编辑覆盖、96 小时及前后 1 秒、复燃、历史导入、无日期、撤稿与恢复、跨页导出、代表稿时间、重复海报标题和更正隐私。
- 本地存储 9 项通过。Playwright 的 Chromium 1366 × 812 和 WebKit 375 × 812 各通过一次翻页、聚焦、后退、再访提示与清除流程。该项只使用模拟数据，未在真实手机或微信内验证。
- 基线只复制同一份 `tests/bench/story-read.ts`，其余代码来自原提交。基线和整改版分别运行在独立进程和测试库，夹具均为单个合成来源、五个事实、每个事实一篇精选稿、每篇约 300 字摘要，无已保存综述或热度历史。每组首个请求记录一次冷读，接着依次运行 20 次热读及 20 次附带 ETag 的条件请求。这里的冷读指新事件的首次请求，未清空操作系统或数据库共享缓存。首组还含进程初始化和数据库类型元数据查询。
- 表中每项为基线 → 整改后。耗时单位毫秒，冷读仅一次，热读与条件请求取实测 P50/P95。SQL 次数和返回行数按每次请求计，由客户端查询和行转换回调记录，不代表物理扫描页数。正文大小按 HTTP 响应字节计，不含头。每组条件请求均为 20/20 次 304 命中，响应体 0 字节。串行试验未单独采样图片等待队列，也未测量真实网络延迟或生产 P75。

| 页面及篇数 | 冷读 | 热读 P50/P95 | 条件 P50/P95 | 热读 SQL 次数 | 热读返回行 | 热读字节 |
|---|---:|---:|---:|---:|---:|---:|
| 详情100 | 21.63 → 18.04 | 3.27/5.13 → 4.87/6.99 | 2.59/3.11 → 3.47/4.8 | 12 → 12 | 211 → 111 | 121468 → 122094 |
| 海报100 | 256.4 → 268.65 | 4.01/4.39 → 3.52/4 | 2.08/2.56 → 1.88/2.52 | 12 → 6 | 211 → 11 | 157131 → 158244 |
| 详情500 | 8.59 → 8.29 | 8.83/10.1 → 8.28/9.12 | 8.43/9.57 → 8.56/11.79 | 12 → 12 | 1012 → 117 | 121485 → 122115 |
| 海报500 | 215.82 → 252.63 | 8.72/9.44 → 4.53/7.96 | 7.02/7.83 → 2.74/3.24 | 12 → 6 | 1012 → 11 | 157495 → 158985 |
| 详情1000 | 16.25 → 15.4 | 15.69/18.08 → 15.78/17.7 | 16.17/18.77 → 14.92/17.73 | 12 → 12 | 2013 → 118 | 121603 → 122239 |
| 海报1000 | 216.65 → 216.44 | 16.86/18.96 → 6.49/7.96 | 15.61/16.82 → 4.65/6.19 | 12 → 6 | 2013 → 11 | 158076 → 158551 |

进程累计峰值 RSS 从 747,232 KiB 降至 579,056 KiB，覆盖同一轮全部请求及图片渲染。千篇事件海报明显减少读取量，热读 P50 从 16.86 降至 6.49 毫秒。详情的千篇热读中位耗时基本持平，百篇事件详情热读从 3.27 升至 4.87 毫秒，五百篇海报冷读从 215.82 升至 252.63 毫秒。只凭一次冷读不能判断稳定回退。建议后续在多来源、多主题、已有综述的脱敏样本中继续对照，重点检查小事件的固定 SQL 开销与图片首次渲染。没有为了减少查询次数而跳过撤稿和更正校验。

## 数据影响与回滚

本子范围无新增迁移、外部调用、付费步骤或批量数据回填。新增站内字段主要是事实的最早报道编号、可见时间、代表稿类型、来源证据标记和显式更正记录。发布时先使读取接口支持新字段，再切换网页。新正文或卡片的选择会影响后续发布，旧卡片不在本次操作中批量重算。

回滚时应成套恢复本范围的 API、Worker 与网页，保留其他并行改动和微博补链的接口配套。回滚后旧页面忽略新增字段，本机访问记录可由读者清除，数据库中的公开更正说明保留。若出现不准确的公开说明，先通过现有管理员可见性流程限制该稿件并检查各公开出口，再由编辑复核。是否补发或修订历史内容、是否调整断档政策需另行决定。
