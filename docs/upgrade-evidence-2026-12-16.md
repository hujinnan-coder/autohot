# AutoHot 升级复审的源码依据

对应[总报告](upgrade-audit-2026-12-16.md)。取自 2026 年 12 月 16 日工作区，HEAD 为 `65b65c90`。链接指向相对文件和起始行。换版本后请按函数或代码原文复核。其余修复前后的片段及行为测试在各专项记录中。

## P0-01 归组的 URL、版本与并行编辑校验

[packages/backend/src/events/group.ts 第 377–380 行](../packages/backend/src/events/group.ts#L377)

```ts
  const [current] = await tx`SELECT 1 FROM articles WHERE id = ${articleId} AND url = ${input.url} AND revision = ${input.revision} FOR UPDATE`;
  if (!current) return false;
  // Admin edits take the same article lock. Read the override in a new statement after a possible wait.
  const [edit] = await tx`SELECT ${editVersion(articleId)} AS version`;
```

## P0-01 同一份发布时间在不同文字出口的语义

[packages/backend/src/publication/agent.ts 第 141–144 行](../packages/backend/src/publication/agent.ts#L141)

```ts
    "",
    `${s.status === "active" ? "持续更新" : "历史事件"} · ${s.reportCount} 篇报道 · ${s.sourceCount} 个信源 · ${s.firstReportUndated ? "最早收录" : "首次报道"} ${stamp(s.firstReportAt)}（北京时间）`,
    `事件页：${s.links.aihot}`,
  ], data, [
```

## P0-02 原有月度线和实际准入余量

[site/models.ts 第 12–15 行](../site/models.ts#L12)

```ts
export function spendLimits(cap: number) {
  const auxiliary = Math.min(cap, SPEND_PLAN.coreOnly);
  const collection = Math.min(cap, SPEND_PLAN.emergency);
  return { auxiliary, collection, coreReserve: cap - collection };
```

## P0-02 判断已提交时只完成必要发布

[packages/backend/src/jobs/content.ts 第 214–217 行](../packages/backend/src/jobs/content.ts#L214)

```ts
  if (!row) return { state: "missing" };
  if (row.committed) return publishCommitted(articleId, row.revision, opts.attemptTag);
  // A revision, manual evaluation or retry has its own queue time and supersedes the old job.
  if (opts.deferredUntil !== undefined && row.processing_queued_at?.getTime() !== opts.deferredUntil) return { state: "stale" };
```

## P0-03 每次尝试记录调用对象

[packages/backend/src/providers/receipts.ts 第 797–800 行](../packages/backend/src/providers/receipts.ts#L797)

```ts
async function startAttempt(tx: Db, receiptId: number, attempt: number, req: ReceiptRequest, reserved: number | null): Promise<number> {
  const [row] = await tx<{ id: number }[]>`
    INSERT INTO receipt_attempts (receipt_id, attempt, service, model, status, reserved_cny, subject)
    VALUES (${receiptId}, ${attempt}, ${req.service}, ${req.model ?? null}, 'pending', ${reserved}, ${req.subject ?? ""})
```

## P0-04 补链待办的唯一性

[modules/weibo-monitor/migrations/0220_weibo_link_pending.sql 第 3–6 行](../modules/weibo-monitor/migrations/0220_weibo_link_pending.sql#L3)

```sql
  article_id text PRIMARY KEY REFERENCES articles (id) ON DELETE CASCADE,
  revision integer NOT NULL,
  source_id text NOT NULL,
  mid text UNIQUE NOT NULL,
```

## P0-05 站内许可与 X 长文当前授权

[packages/backend/src/publication/items.ts 第 66–69 行](../packages/backend/src/publication/items.ts#L66)

```ts
  CASE WHEN s.site_fulltext THEN p.body_mode ELSE 'summary' END AS body_mode, p.suppress_original, p.indexable, p.fact_id, s.name AS source_name, s.icon_url AS source_icon_url,
  s.participation_mode AS source_mode,
  CASE WHEN NOT p.suppress_original THEN a.x_post END AS x_post,
  CASE WHEN s.site_fulltext AND p.body_mode = 'full' AND NOT p.suppress_original THEN a.x_article - 'html' END AS x_article,
```

## P0-05 短帖译文不读长文内容

[packages/backend/src/publication/items.ts 第 73–76 行](../packages/backend/src/publication/items.ts#L73)

```ts
  CASE WHEN p.channel = 'x' AND NOT p.suppress_original
    AND coalesce(a.x_article->>'text', '') = '' AND coalesce(a.x_article->>'html', '') = ''
    THEN tr.body_text END AS zh_text,
  CASE WHEN NOT p.suppress_original THEN qt.text_zh END AS quoted_zh`;
```

## P0-05 RSS 再分发复核

[packages/backend/src/publication/feeds.ts 第 163–166 行](../packages/backend/src/publication/feeds.ts#L163)

```ts
    SELECT p.article_id AS id, p.title, p.summary, p.url, p.category, p.published_at, s.name AS source_name
      ${includeContent ? sql`, p.channel, (p.syndicate AND s.site_fulltext AND s.syndicate_fulltext) AS syndicate, a.language, a.x_post, a.x_article,
        CASE WHEN p.channel = 'x' THEN tr.body_text END AS zh_text, qt.text_zh AS quoted_zh,
        a.body_text, a.body_html, a.cover, tr.body_html AS tr_html, tr.complete AS tr_complete` : sql``}
```

## P0-05 撤稿时不复述标题

[packages/backend/src/publication/reports.ts 第 225–228 行](../packages/backend/src/publication/reports.ts#L225)

```ts
    // A title may reproduce an entire short post. Keep the slot without redistributing its text.
    return {
      itemId: id, title: "内容不可用", summary: null, sourceName: "", sourceUrl: "", sourceIconUrl: null,
      firstParty: false, publishedAt: null, available: false,
```

## P0-05 二维码不承诺译文

[packages/backend/src/publication/og.ts 第 75–78 行](../packages/backend/src/publication/og.ts#L75)

```ts
  // A translation may be partial, stale or absent. Only promise what this public page can show.
  const hint = !summaryOnly && row.has_body ? "查看正文与原文链接" : row.summary ? "查看摘要与原文链接" : "查看报道来源";
  return { id: row.id, hint, title: row.title, summary: row.summary, reason: row.reason, category: summaryOnly ? null : row.category, selected: !summaryOnly && row.selected,
    score: summaryOnly || row.score === null ? null : Math.round(Number(row.score)), timelineAt: row.timeline_at.toISOString(),
```

## P1-01 只读核对脚本

[scripts/source-drift.ts 第 5–8 行](../scripts/source-drift.ts#L5)

```ts
try {
  console.log(JSON.stringify(await checkSourceDrift(), null, 2));
} finally {
  await closeDb();
```

## P1-02 余额观察与告警

[packages/backend/src/operations/alerts.ts 第 618–621 行](../packages/backend/src/operations/alerts.ts#L618)

```ts
async function providerRunwayFindings(_now: number, open: AlertState, unverified: Set<string>): Promise<Finding[]> {
  const runway = balancesEnabled() ? await balanceRunway(7) : [];
  const keyOf = (entry: typeof runway[number]) => `${RUNWAY_PREFIX}${entry.accounts.join(",")}`;
  // An in-flight SocialData request can temporarily hide the estimate. Require a reliable
```

## P1-03 入模仅用处理后的文本

[packages/backend/src/operations/feedback.ts 第 250–253 行](../packages/backend/src/operations/feedback.ts#L250)

```ts
    system: NOISE_SYSTEM,
    user: JSON.stringify({ content: redactContacts(fb.content), has_screenshot: fb.screenshot_key !== null, source_page: sourcePage }),
    schema: z.object({ noise: z.boolean() }),
    temperature: 0,
```

## P1-03 会话失效返回登录并保留业务地址

[apps/web/app/lib/admin.server.ts 第 20–23 行](../apps/web/app/lib/admin.server.ts#L20)

```ts
    if (gray) throw data({ message: "not_found" }, { status: 404 });
    const url = new URL(request.url);
    throw redirectDocument(`/api/auth/login?${new URLSearchParams({ return: readerPageTarget(url) })}`, { headers: GRAY_HEADERS });
  }
```

## P1-03 同页切换与重新进入分开处理

[apps/web/app/routes/agent.tsx 第 80–83 行](../apps/web/app/routes/agent.tsx#L80)

```tsx
export const shouldRevalidate: ShouldRevalidateFunction = ({ currentUrl, nextUrl, defaultShouldRevalidate, formMethod }) => {
  if (formMethod || currentUrl.pathname !== nextUrl.pathname || currentUrl.search === nextUrl.search) return defaultShouldRevalidate;
  const withoutTab = (url: URL) => {
    const params = new URLSearchParams(url.search);
```

## P1-04 整数限制与首页请求

[apps/api/src/routes/site.ts 第 164–167 行](../apps/api/src/routes/site.ts#L164)

```ts
    const size = Number(q.limit);
    const limit = Number.isInteger(size) && size > 0 ? Math.min(size, 40) : 20;
    const unfiltered = filters.channel === "all" && !filters.category && !filters.tag && !q.cursor;
    if (unfiltered) {
```

## P1-04 备用响应容量与过期处理

[packages/backend/src/lib/cache.ts 第 99–102 行](../packages/backend/src/lib/cache.ts#L99)

```ts
        for (const [id, kept] of last) {
          if (at - kept.at <= opts.maxAgeMs && last.size < opts.maxKeys) break;
          last.delete(id);
        }
```

## P1-04 每个事实只传一次补充链

[packages/backend/src/publication/story-content.ts 第 141–144 行](../packages/backend/src/publication/story-content.ts#L141)

```ts
      -- A long chain belongs to the fact. Send it only once, regardless of the number of candidates.
      ${poster ? sql`NULL` : sql`CASE WHEN row_number() OVER (PARTITION BY t.fact_id) = 1 THEN t.chain END`} AS chain
    FROM candidates c JOIN targets t ON c.fact_id = t.fact_id JOIN facts f ON f.id = t.fact_id
    JOIN sources s ON s.id = c.source_id JOIN publications p ON p.article_id = c.article_id
```

## P1-04 冷读取和转码各自的限制

[packages/backend/src/media/gate.ts 第 24–27 行](../packages/backend/src/media/gate.ts#L24)

```ts
export const withImageSlot = slots(2);
// 64 simultaneous cold reads held up to 52 complete originals behind those two slots.
// Allow four more transfers to overlap conversion. Cache hits and duplicate reads never queue here.
// Accommodate the measured 64-request burst, with backpressure for a stalled upstream.
```

## P1-05 手机直接打开时的返回目标

[apps/web/app/components/shell/PhoneBar.tsx 第 73–76 行](../apps/web/app/components/shell/PhoneBar.tsx#L73)

```tsx
  // Direct visits to public tools must not end at the administrator sign-in.
  const { to, label } = parent.to === "/more" ? { to: "/", label: "精选" } : parent;
  const navigate = useNavigate();
  const { key } = useLocation();
```

## P1-05 旧渠道链接清理无效分页

[apps/web/app/routes/all.tsx 第 28–31 行](../apps/web/app/routes/all.tsx#L28)

```tsx
  if (url.searchParams.get("channel") === "firstParty") {
    for (const key of ["channel", "page", "cursor"]) url.searchParams.delete(key);
    throw redirect(`/all${url.search}`);
  }
```

## P1-05 同一份图片用于预览与分享

[apps/web/app/features/item/PosterSheet.tsx 第 31–34 行](../apps/web/app/features/item/PosterSheet.tsx#L31)

```tsx
      const file = new File([await response.blob()], filename, { type: "image/png" });
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(file);
      setImage({ file, src: url });
```

## P1-05 取消和权限错误分开反馈

[apps/web/app/features/item/PosterSheet.tsx 第 57–60 行](../apps/web/app/features/item/PosterSheet.tsx#L57)

```tsx
      const name = error instanceof Error ? error.name : "";
      if (name === "AbortError") return;
      setMessage(name === "NotAllowedError" ? "没有分享权限，请保存图片后分享" : "分享失败，请保存图片后分享");
    }
```

## P1-06 先算当前维度分母再截榜单

[modules/traffic/backend/read.ts 第 58–61 行](../modules/traffic/backend/read.ts#L58)

```ts
    SELECT key, sum(sum(uv)) OVER ()::float8 AS total, sum(pv)::int AS pv, sum(uv)::int AS uv, sum(sessions)::int AS sessions, 0::int AS bounced, 0::float8 AS duration_ms,
           coalesce(sum(dwell_ms), 0)::float8 AS dwell_ms, 0::int AS dwell_n, coalesce(sum(outbound), 0)::int AS outbound
    FROM analytics_daily WHERE dim = ${dim} AND day >= ${from} AND day <= ${to} GROUP BY key
    ORDER BY sum(${sql.unsafe(by)}) DESC, key ${dim === "region" ? sql`` : sql`LIMIT 12`}`;
```

## P1-06 失败后重新保留未提交的后缀

[modules/traffic/backend/collect.ts 第 341–344 行](../modules/traffic/backend/collect.ts#L341)

```ts
      for (const row of rows.slice(i)) {
        const kept = apiHits.get(apiKey(row));
        if (kept) kept.hits += row.hits;
        else apiHits.set(apiKey(row), row);
```

## P1-06 无后续流量也能重新调度

[modules/traffic/backend/collect.ts 第 290–293 行](../modules/traffic/backend/collect.ts#L290)

```ts
      // Failed rows were returned, or the timer for fresh counts fired during this write.
      // A quiet site may have no next request to start another timer.
      if (apiHits.size) scheduleApiFlush();
    }
```

## P2-01 金标保存标签和账号类别输入

[modules/labeling/backend/marks.ts 第 164–167 行](../modules/labeling/backend/marks.ts#L164)

```ts
    const sourceFacts = {
      sourceKind: a.source.kind, sourceTier: a.source.tier, firstParty: a.source.firstParty, language: row.language,
      tags: a.source.tags, selectionClass: a.source.selectionClass, fetchesBody: a.source.fetchesBody,
    };
```

## P2-02 外文账号决策归属行业配置

[industry/selection.ts 第 87–90 行](../industry/selection.ts#L87)

```ts
/** 保持现行执行范围：带「外文」标签的 X 账号照常评分，所有事项都不自动入选。仅限国内事项的提议尚待确认。 */
export function excludeAutoSelection(source: SelectionSource): boolean {
  return source.kind === "x_search" && !!source.tags?.includes(FOREIGN_SOURCE_TAG);
}
```

## P2-03 记录时间和实际已见进展

[apps/web/app/lib/local-state.ts 第 375–378 行](../apps/web/app/lib/local-state.ts#L375)

```ts
  // A cached page may be older than another tab's page. Never advance past unseen changes or rewind.
  const seen = Math.max(previous ?? 0, Math.min(now, displayed));
  const next = [[id, now, seen], ...visits.filter(([key]) => key !== id)].slice(0, 100);
  return { previous, saved: writeRaw(KEYS.storyVisits, JSON.stringify(next)) };
```

## P2-03 公开更正读取边界

[packages/backend/src/publication/detail.ts 第 57–60 行](../packages/backend/src/publication/detail.ts#L57)

```ts
      CASE WHEN p.visibility = 'public' AND NOT p.suppress_original THEN
        (SELECT o.fields->'publicCorrections' FROM editorial_overrides o WHERE o.article_id = p.article_id)
      END AS corrections, CASE WHEN s.site_fulltext AND p.body_mode = 'full' THEN a.x_article->>'html' END AS x_article_html,
      a.body_html, a.body_text, a.body_status, a.cover, tr.body_html AS tr_html, tr.complete AS tr_complete,
```

## P2-03 仅在本机匹配当前可用内容

[modules/following/web.tsx 第 12–15 行](../modules/following/web.tsx#L12)

```tsx
  const paths = new Set(followed.map(slug => `/topics/${slug}`));
  const matches = report.sections.flatMap(section => section.items).filter(item =>
    item.available && item.itemId && linkMentions([item.title, item.summary], report.mentions, Infinity)
      .some(runs => runs.some(run => typeof run !== "string" && paths.has(run.href))));
```

## P1-05 收藏导入与重复选择

[apps/web/app/routes/starred.tsx 第 125–129 行](../apps/web/app/routes/starred.tsx#L125)

```tsx
          <input ref={fileRef} type="file" accept="application/json,.json" hidden aria-label="选择收藏备份文件" onChange={(e) => {
            const file = e.currentTarget.files?.[0];
            e.currentTarget.value = "";
            void doImport(file);
          }} />
```

## 工作区路径清单

共 164 个相关路径。包含本文与专项文档，含 1 个退役脚本。共享的需求文档只改动退役说明，另外两条既有运营记录不计入本轮成果。未列入其他会话的探针、周报和工具目录。

```text
README.en.md
README.md
apps/api/src/routes/media.ts
apps/api/src/routes/og.ts
apps/api/src/routes/site.ts
apps/web/app/components/shell/PhoneBar.tsx
apps/web/app/features/feed/Filters.tsx
apps/web/app/features/item/PosterSheet.tsx
apps/web/app/features/report/Nameplate.tsx
apps/web/app/features/report/ReportLayout.tsx
apps/web/app/features/report/ReportNav.tsx
apps/web/app/features/report/ReportPaper.tsx
apps/web/app/features/search/SearchOverlay.tsx
apps/web/app/features/share/ShareActions.tsx
apps/web/app/lib/admin.server.ts
apps/web/app/lib/local-state.ts
apps/web/app/lib/reader-wall.server.ts
apps/web/app/lib/reader-wall.ts
apps/web/app/lib/seo.ts
apps/web/app/modules.ts
apps/web/app/routes/admin/content-item.tsx
apps/web/app/routes/admin/costs.tsx
apps/web/app/routes/admin/runs.tsx
apps/web/app/routes/agent.tsx
apps/web/app/routes/all.tsx
apps/web/app/routes/home.tsx
apps/web/app/routes/item.tsx
apps/web/app/routes/more.tsx
apps/web/app/routes/starred.tsx
apps/web/app/routes/story.tsx
apps/web/tests/cache.test.ts
apps/web/tests/item-copy.test.ts
apps/web/tests/local-state.test.ts
apps/web/tests/navigation-performance.test.ts
apps/web/tests/reader-wall-policy.test.ts
apps/web/tests/reader-wall.test.ts
apps/worker/src/main.ts
database/migrations/0220_receipt_attempt_subject.sql
database/migrations/0221_article_processing_wait.sql
database/migrations/0222_article_processing_wait_idx.sql
docs/architecture.md
docs/autohot-requirements.md
docs/budget-operations.md
docs/deploy.md
docs/event-upgrade.md
docs/selection.md
docs/source-quality-upgrade.md
docs/source-rights.md
docs/sources.md
docs/traffic.md
docs/upgrade-audit-2026-12-16.md
docs/upgrade-evidence-2026-12-16.md
industry/prompts/group-batch.md
industry/selection.ts
industry/sources.json
modules/following/web.tsx
modules/labeling/backend/marks.ts
modules/labeling/tests/labeling.test.ts
modules/labeling/types.ts
modules/labeling/web/labeling.tsx
modules/traffic/backend/collect.ts
modules/traffic/backend/read.ts
modules/traffic/tests/traffic.test.ts
modules/traffic/types.ts
modules/traffic/web/admin.tsx
modules/traffic/web/charts.tsx
modules/traffic/web/china-map.tsx
modules/weibo-monitor/backend/resolve-links.ts
modules/weibo-monitor/backend/scan.ts
modules/weibo-monitor/backend/timeline.ts
modules/weibo-monitor/migrations/0220_weibo_link_pending.sql
modules/weibo-monitor/tests/weibo-monitor.standalone.test.ts
packages/backend/src/admin/content.ts
packages/backend/src/admin/costs.ts
packages/backend/src/admin/runs.ts
packages/backend/src/content/extract.ts
packages/backend/src/content/materials.ts
packages/backend/src/editorial/analyze.ts
packages/backend/src/editorial/input.ts
packages/backend/src/events/cards.ts
packages/backend/src/events/group.ts
packages/backend/src/events/hot.ts
packages/backend/src/events/merge.ts
packages/backend/src/events/recall.ts
packages/backend/src/events/relate.ts
packages/backend/src/jobs/content.ts
packages/backend/src/jobs/events.ts
packages/backend/src/jobs/queue.ts
packages/backend/src/lib/cache.ts
packages/backend/src/lib/privacy.ts
packages/backend/src/media/gate.ts
packages/backend/src/media/images.ts
packages/backend/src/media/poster.ts
packages/backend/src/operations/alerts.ts
packages/backend/src/operations/balances.ts
packages/backend/src/operations/feedback.ts
packages/backend/src/operations/source-drift.ts
packages/backend/src/operations/spend-pace.ts
packages/backend/src/operations/watch.ts
packages/backend/src/providers/receipts.ts
packages/backend/src/publication/agent.ts
packages/backend/src/publication/detail.ts
packages/backend/src/publication/feeds.ts
packages/backend/src/publication/followups.ts
packages/backend/src/publication/items.ts
packages/backend/src/publication/markdown.ts
packages/backend/src/publication/og.ts
packages/backend/src/publication/publish.ts
packages/backend/src/publication/reports.ts
packages/backend/src/publication/representative.ts
packages/backend/src/publication/scope.ts
packages/backend/src/publication/seats.ts
packages/backend/src/publication/stories.ts
packages/backend/src/publication/story-content.ts
packages/backend/src/publication/story-evidence.ts
packages/backend/src/publication/story-text.ts
packages/backend/src/publication/topics.ts
packages/backend/src/reports/edition.ts
packages/backend/src/sources/collect.ts
packages/backend/src/sources/config-keys.ts
packages/backend/src/sources/drift.ts
packages/backend/src/sources/filters.ts
packages/backend/src/sources/json-list.ts
packages/backend/src/sources/mp.ts
packages/contracts/src/admin.ts
packages/contracts/src/http-policy.ts
packages/contracts/src/site.ts
scripts/eval-selection-core.ts
scripts/eval-selection.ts
scripts/rescore-non-auto-nodes.ts
scripts/source-drift.ts
scripts/source-rights.ts
site/models.ts
site/site.ts
tests/admin-balances.test.ts
tests/admin-ops.test.ts
tests/agent-wake.test.ts
tests/alerts.test.ts
tests/analyze.test.ts
tests/article-cover.test.ts
tests/bench/story-read.ts
tests/collection.test.ts
tests/content-freshness.test.ts
tests/content-publication.test.ts
tests/discovery-cache.test.ts
tests/discovery-focus.test.ts
tests/error-page-extraction.test.ts
tests/extraction-consistency.test.ts
tests/feedback.test.ts
tests/grouping-reliability.test.ts
tests/media-performance.test.ts
tests/news-value.test.ts
tests/processing-recovery.test.ts
tests/public-cache.test.ts
tests/publication.test.ts
tests/queue-recovery.test.ts
tests/readpath-performance.test.ts
tests/receipts.test.ts
tests/report-outlets.test.ts
tests/seats.test.ts
tests/source-rules.test.ts
tests/sources.standalone.test.ts
tests/translate.test.ts
tests/watchdog.test.ts
```
