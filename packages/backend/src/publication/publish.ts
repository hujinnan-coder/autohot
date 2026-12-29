// Publishing: derive the public projection of one article from its material, the latest judgement,
// manual overrides and grouping, then record selected-set changes in the sync ledger.
// Rebuilding only re-reads stored results; it never calls a model.
import { toPublicApiCategory } from "@aihot/contracts/taxonomy";
import { excludeAutoSelection } from "@aihot/industry/selection";
import { POLICY, SITE } from "@aihot/site";
import { one, sql, type Tx } from "../db.ts";
import { sha256, stableJson } from "../lib/ids.ts";
import { collapseWhitespace, isChineseText } from "../lib/text.ts";
import { isWeiboPlaceholderUrl } from "../lib/url.ts";
import type { XPostData } from "../content/materials.ts";
import { originalPostCopy } from "../content/posts.ts";
import { itemUrl, readerWeiboLink } from "./links.ts";
import { SEAT_COLUMNS, seatsOf, type SeatRow } from "./seats.ts";
import { enqueue, QUEUES, shutdownSignal } from "../jobs/queue.ts";
import { editorialPolicy, emit } from "../modules.ts";
import {
  bodyModeOf, channelOf, displayTags, isIndependentSelectedSource, isIndexable, isPoolEligible, isSelectable, mayRedistribute, publicSourceName, type SourceFacts,
} from "./rules.ts";
import { evidenceCondition, latestCompositeCondition, storyReportCondition } from "./scope.ts";

interface ArticleRow {
  id: string;
  revision: number;
  source_id: string;
  url: string;
  title: string;
  author_followers: number | null;
  language: string | null;
  published_at: Date | null;
  discovered_at: Date;
  timeline_at: Date;
  backfill: boolean;
  body_status: string;
  body_text: string | null;
  x_post: XPostData | null;
  x_article: { text?: string } | null;
  grouped_at: Date | null;
  grouping_status: "pending" | "complete" | "failed";
  selection_adds_value: boolean | null;
}

interface AnalysisRow {
  id: number;
  input_revision: number;
  relevance: string | null;
  category: string | null;
  tags: string[];
  subjects: string[];
  title_zh: string | null;
  summary_zh: string | null;
  reason_zh: string | null;
  score: number | null;
  selected: boolean | null;
  output: { suppressOriginal?: boolean; withdrawn?: boolean } | null;
}

interface OverrideRow {
  fields: Record<string, unknown>;
  visibility: string | null;
}

interface PublicationRow {
  analysis_id: number | null;
  imported_selection_at: Date | null;
  article_id: string;
  source_id: string;
  first_party: boolean;
  revision: number;
  visibility: string;
  eligible: boolean;
  selected: boolean;
  selection_candidate: boolean;
  title: string;
  original_title: string | null;
  summary: string | null;
  reason: string | null;
  category: string | null;
  tags: string[];
  score: number | null;
  body_mode: string;
  suppress_original: boolean;
  syndicate: boolean;
  url: string;
  channel: string;
  published_at: Date | null;
  discovered_at: Date;
  timeline_at: Date;
  sort_at: Date;
  backfill: boolean;
  story_id: number | null;
  fact_id: number | null;
  selected_ready_at: Date | null;
  visible_after: Date | null;
  indexable: boolean;
  seo_indexed_at: Date | null;
  seo_excluded_at: Date | null;
}

export interface V1ItemPayload {
  id: string;
  title: string;
  originalTitle: string | null;
  summary: string | null;
  source: { name: string };
  links: { aihot: string; original: string };
  publishedAt: string | null;
  discoveredAt: string;
  category: string | null;
  score: number | null;
  selected: boolean;
  reason: string | null;
  attribution: { name: string; url: string };
}

export interface PublishOptions {
  now?: Date;
  /** Historical import: the item was already public, so it is released at its discovery time. */
  releasedAt?: Date | null;
  /** Trusted historical importer only. A release time alone carries no selection decision. */
  historicalSelection?: true;
  /** A cleared manual selection must qualify for automatic selection again. */
  clearedManualSelection?: true;
  /**
   * A caller republishing many reports of one fact in its own transaction defers their seat settling: each
   * fact and its changed articles go into the batch, settled once before committing
   * (`DeferredSeats.settle`). The seat rule reads every report of the fact either way, and nothing between
   * the writes is visible, so one pass at the end writes what a pass after each report would have.
   */
  deferSeats?: DeferredSeats;
}

export interface PublishResult {
  gapAfter?: string;
  articleId: string;
  changed: boolean;
  /** First prepared content or selection only adds to its detail; corrections also change what lists show. */
  changeKind: "detail" | "content";
  selected: boolean;
  visibility: string;
  ledger: "upsert" | "remove" | null;
  /** Something that was public is now shown less (withdrawn, out of the pool or selection, full text revoked). */
  reduced: boolean;
}

function pickString(override: unknown, fallback: string | null): string | null {
  return typeof override === "string" && override.trim() !== "" ? override.trim() : fallback;
}

function round1(n: number | null): number | null {
  return n === null || n === undefined ? null : Math.round(Number(n) * 10) / 10;
}

export function v1Payload(p: {
  articleId: string; title: string; originalTitle: string | null; summary: string | null; sourceName: string; url: string;
  publishedAt: Date | null; discoveredAt: Date; category: string | null; score: number | null; selected: boolean; reason: string | null;
}): V1ItemPayload {
  const aihot = itemUrl(p.articleId);
  return {
    id: p.articleId,
    title: p.title,
    originalTitle: p.originalTitle,
    summary: p.summary,
    source: { name: p.sourceName },
    links: { aihot, original: readerWeiboLink(p.url) },
    publishedAt: p.publishedAt ? p.publishedAt.toISOString() : null,
    discoveredAt: p.discoveredAt.toISOString(),
    category: toPublicApiCategory(p.category),
    score: p.score === null ? null : Math.round(p.score),
    selected: p.selected,
    reason: p.selected ? p.reason : null,
    attribution: { name: SITE.name, url: aihot },
  };
}

/** Allocates the next ledger sequence under a transaction lock so sequence order equals commit order. */
async function appendLedger(tx: Tx, articleId: string, op: "upsert" | "remove", payload: V1ItemPayload | null, now: Date): Promise<number> {
  await tx`SELECT pg_advisory_xact_lock(hashtext('selected_ledger'))`;
  const { next } = one(await tx<{ next: number }[]>`SELECT coalesce(max(seq), 0) + 1 AS next FROM selected_ledger`);
  await tx`INSERT INTO selected_ledger (seq, article_id, op, changed_at, payload)
           VALUES (${next}, ${articleId}, ${op}, ${now}, ${payload ? tx.json(payload as never) : null})`;
  return next;
}

/**
 * Seats are per fact, never per story: a launch, a later evaluation and a fix are separate news, each with
 * its own card in its own place; the story page tells how they connect.
 * Ordinary reports share one selected seat per fact: among the fact's selected public reports,
 * the representative (first-party, full text, higher score, earliest) takes it, and a
 * change of representative removes the old one and adds the new one.
 * The website folds the same reports into reading groups instead. An article outside any fact keeps
 * its own seat, as does each selected article from an independent source. On Weibo, only the latest
 * selected report per account also keeps its seat, so launch-day updates from the same account can fold —
 * but once a non-Weibo report of the fact holds the seat, Weibo retellings fold with the rest.
 * Keep each publication's selected position aligned with its own timeline time.
 * The rule itself is publication/seats.ts, which the dry run and the daily check read too.
 * Returns the ledger change of `self` when this settling made one. Fact membership is unaffected.
 */
async function settleSeats(tx: Tx, factId: number | null, self: string | null, now: Date, pending?: ReadonlySet<string>): Promise<"upsert" | "remove" | null> {
  if (factId === null) {
    if (self) await tx`UPDATE publications SET seat = true WHERE article_id = ${self} AND NOT seat`;
    return null;
  }
  const members = await tx<Array<SeatRow & { sort_at: Date }>>`
    SELECT p.sort_at, ${SEAT_COLUMNS}
    FROM publications p JOIN sources s ON s.id = p.source_id JOIN facts f ON f.id = p.fact_id WHERE p.fact_id = ${factId}`;
  // 独立源（当事方高管/官方号）参与持卡竞争：当事人帖就是卡面（三轨道最权威轨），
  // 不再「beside 组卡并排」。落选的当事人帖与普通转述一样折进事实。
  // 先折叠（seats.ts cardHolder：微博让给先报的媒体），再选三轨道持卡人。不折叠的话，一个事实唯一的
  // 持卡行是晚到的微博帖时它会当选，哪怕媒体早已报过这件事（12-04 李楠说道 FSD 案）。
  const seats = seatsOf(members);
  let own: "upsert" | "remove" | null = null;
  for (const m of members) {
    const sortAt = m.timeline_at;
    if (sortAt.getTime() !== m.sort_at.getTime()) {
      await tx`UPDATE publications SET sort_at = ${sortAt}, revision = revision + 1, updated_at = now() WHERE article_id = ${m.article_id}`;
    }
    const seat = seats.get(m)!;
    if (seat !== m.seat) await tx`UPDATE publications SET seat = ${seat} WHERE article_id = ${m.article_id}`;
    else if (!pending?.has(m.article_id)) continue;
    const change = await syncLedger(tx, m.article_id, now);
    if (m.article_id === self) own = change;
  }
  return own;
}

/** The transaction holds the affected facts' locks. A newly grouped article starts with seat=true,
 * so syncing before the final choice would write an upsert and a removal for a seat it never held. */
export class DeferredSeats {
  private readonly facts = new Set<number>();
  private readonly articles = new Set<string>();

  add(facts: number[], articleId: string) {
    for (const fact of facts) this.facts.add(fact);
    this.articles.add(articleId);
  }

  async settle(tx: Tx, checkBudget?: () => void) {
    // There may be no next report to check the deadline after the last write.
    checkBudget?.();
    const now = new Date();
    for (const fact of [...this.facts].sort((a, b) => a - b)) {
      await settleSeats(tx, fact, null, now, this.articles);
      checkBudget?.();
    }
  }
}

/** Brings one article's place in the selected sync ledger in line with its publication. */
async function syncLedger(tx: Tx, articleId: string, now: Date): Promise<"upsert" | "remove" | null> {
  const [p] = await tx<Array<{ selected: boolean; visibility: string; seat: boolean; suppress_original: boolean; title: string; original_title: string | null; summary: string | null;
    url: string; published_at: Date | null; discovered_at: Date; category: string | null; score: string | number | null; reason: string | null;
    source_name: string }>>`
    SELECT p.selected, p.visibility, p.seat, p.suppress_original, p.title, p.original_title, p.summary, p.url, p.published_at, p.discovered_at, p.category,
           p.score, p.reason, s.name AS source_name
    FROM publications p JOIN sources s ON s.id = p.source_id WHERE p.article_id = ${articleId}`;
  if (!p) return null;
  const [state] = await tx<{ in_set: boolean; payload_hash: string | null }[]>`SELECT in_set, payload_hash FROM selected_state WHERE article_id = ${articleId}`;
  if (p.selected && p.visibility === "public" && p.seat) {
    const payload = v1Payload({
      articleId, title: p.title, originalTitle: p.original_title, summary: p.summary, sourceName: p.source_name, url: p.url,
      publishedAt: p.published_at, discoveredAt: p.discovered_at, category: p.category, score: p.score === null ? null : Number(p.score), selected: true, reason: p.reason,
    });
    const payloadHash = sha256(stableJson(payload));
    if (state?.in_set && state.payload_hash === payloadHash) return null;
    const seq = await appendLedger(tx, articleId, "upsert", payload, now);
    if (p.suppress_original) {
      await tx`UPDATE selected_ledger SET payload = ${tx.json(payload as never)} WHERE article_id = ${articleId} AND op = 'upsert' AND seq < ${seq}`;
    }
    await tx`INSERT INTO selected_state (article_id, in_set, payload_hash, last_seq) VALUES (${articleId}, true, ${payloadHash}, ${seq})
             ON CONFLICT (article_id) DO UPDATE SET in_set = true, payload_hash = EXCLUDED.payload_hash, last_seq = EXCLUDED.last_seq`;
    return "upsert";
  }
  if (!state?.in_set) return null;
  const seq = await appendLedger(tx, articleId, "remove", null, now);
  await tx`UPDATE selected_state SET in_set = false, payload_hash = NULL, last_seq = ${seq} WHERE article_id = ${articleId}`;
  return "remove";
}

export async function publishArticle(articleId: string, options: Omit<PublishOptions, "deferSeats"> = {}): Promise<PublishResult | null> {
  return sql.begin((tx) => republishTx(tx, articleId, options));
}

/** publishArticle inside the caller's transaction: the write behind it and every exit commit together. */
export async function republishTx(tx: Tx, articleId: string, options: PublishOptions = {}): Promise<PublishResult | null> {
  await tx`SELECT 1 FROM articles WHERE id = ${articleId} FOR UPDATE`;
  const [previous] = await tx<{ story_id: number | null }[]>`SELECT story_id FROM publications WHERE article_id = ${articleId}`;
  const result = await publishArticleTx(tx, articleId, options);
  // Body and translation writes announce their own changes; an unchanged projection needs no purge.
  if (previous && result?.changed) await emit("articleChanged", {
    id: articleId, reason: "republication", kind: result.changeKind, reduced: result.reduced, previousStoryIds: previous.story_id === null ? [] : [previous.story_id],
  }, tx);
  return result;
}

export async function publishArticleTx(tx: Tx, articleId: string, options: PublishOptions = {}): Promise<PublishResult | null> {
  const [article] = await tx<ArticleRow[]>`
    SELECT id, revision, source_id, url, title, author_followers, language, published_at, discovered_at, timeline_at, backfill, body_status,
           body_text, x_post, x_article, grouped_at, grouping_status, selection_adds_value
    FROM articles WHERE id = ${articleId} FOR UPDATE`;
  if (!article) return null;
  // Explicit imports carry an already-public editorial decision, not a new pending judgement.
  if (options.releasedAt && article.grouping_status === "pending") {
    await tx`UPDATE articles SET grouping_status = 'complete', grouped_at = coalesce(grouped_at, ${options.releasedAt}) WHERE id = ${articleId}`;
    article.grouping_status = "complete";
  }
  const [source] = await tx<(SourceFacts & { tags: string[] })[]>`
    SELECT id, name, kind, tags, tier, participation_mode, site_fulltext, syndicate_fulltext FROM sources WHERE id = ${article.source_id}`;
  if (!source) return null;
  const [analysis] = await tx<AnalysisRow[]>`
    SELECT id, input_revision, relevance, category, tags, subjects, title_zh, summary_zh, reason_zh, score, selected, output
    FROM analyses WHERE article_id = ${articleId} ORDER BY input_revision DESC, id DESC LIMIT 1`;
  const [override] = await tx<OverrideRow[]>`SELECT fields, visibility FROM editorial_overrides WHERE article_id = ${articleId}`;
  const [membership] = await tx<{ fact_id: number; story_id: number | null }[]>`
    SELECT fa.fact_id, f.story_id FROM fact_articles fa JOIN facts f ON f.id = fa.fact_id
    LEFT JOIN stories s ON s.id = f.story_id
    WHERE fa.article_id = ${articleId} AND NOT ${latestCompositeCondition(sql`${articleId}`)} AND fa.role IN ('primary', 'report') AND (s.id IS NULL OR s.merged_into IS NULL)
    ORDER BY (fa.role = 'primary') DESC, fa.created_at LIMIT 1`;
  const [previous] = await tx<PublicationRow[]>`SELECT * FROM publications WHERE article_id = ${articleId}`;
  const hasXPost = !!article.x_post;
  const channel = channelOf(source.id, source.kind, hasXPost);
  // The seats of this article's facts (before and after) — plus sibling facts with selected Weibo posts
  // in affected stories when a non-Weibo report enters or leaves — are settled in this transaction: take
  // the facts' locks first, in a fixed order, so two reports never settle the same fact at once.
  const storyIds = [...new Set([previous?.story_id, membership?.story_id].filter((x): x is number => typeof x === "number"))];
  const siblingWeiboFacts = (channel !== "weibo" || (previous && previous.channel !== "weibo")) && storyIds.length
    ? (await tx<{ fact_id: number }[]>`
        SELECT DISTINCT p.fact_id
        FROM publications p JOIN facts f ON f.id = p.fact_id
        WHERE f.story_id IN ${tx(storyIds)} AND p.fact_id IS NOT NULL AND p.selected AND p.channel = 'weibo'`)
        .map((r) => r.fact_id)
    : [];
  const seatFacts = [...new Set([previous?.fact_id, membership?.fact_id, ...siblingWeiboFacts].filter((x): x is number => typeof x === "number"))].sort((a, b) => a - b);
  for (const fact of seatFacts) await tx`SELECT pg_advisory_xact_lock(hashtext(${`seat:${fact}`}))`;
  // Reports wait for in-flight publication transactions before taking their candidate snapshot.
  // Stamp releases after all lock waits, which can cross an edition's cutoff.
  await tx`SELECT pg_advisory_xact_lock_shared(hashtext('report_candidates'))`;
  // Source policy may have changed during either lock wait. Hold a shared row
  // lock through the commit so an automatic X selection and a tag edit serialize.
  if (source.kind === "x_search" || hasXPost) {
    const [current] = await tx<(SourceFacts & { tags: string[] })[]>`
      SELECT id, name, kind, tags, tier, participation_mode, site_fulltext, syndicate_fulltext
      FROM sources WHERE id = ${article.source_id} FOR SHARE`;
    if (!current) return null;
    Object.assign(source, current);
  }
  const now = options.now ?? new Date();

  const f = override?.fields ?? {};
  // While an editorial policy reviews material, an unanalysed revision withholds its new raw text and media
  // until that revision's own analysis commits; any vetted copy from the prior revision remains available.
  const awaitingReview = Boolean(editorialPolicy().reviewAnalysis)
    && source.participation_mode === "editorial"
    && (!analysis || analysis.input_revision < article.revision);
  const suppressOriginal = awaitingReview || (typeof f.suppressOriginal === "boolean" ? f.suppressOriginal : analysis?.output?.suppressOriginal === true);
  const withdrawnByAnalysis = analysis?.output?.withdrawn === true;
  const isChineseTitle = isChineseText(article.title, article.language);
  // An X post carries its Chinese in the summary and translation; without a Chinese title its own
  // text is the title, where an article would still be a half-finished card.
  const zhTitle = analysis?.title_zh?.trim() ? analysis.title_zh : null;
  // X's source title is the first line of the post. In strict mode it cannot
  // substitute for editorial copy, even while the body is licensed on site.
  const strictPost = channel === "x" && POLICY.xPostIsFullText;
  const postCopy = suppressOriginal ? null : originalPostCopy(article.x_post, article.url, article.x_article);
  const original = strictPost ? null : postCopy;
  const title = pickString(f.title, original?.title ?? zhTitle ?? (!suppressOriginal && !strictPost && (isChineseTitle || article.x_post) ? collapseWhitespace(article.title) : null));
  const summary = pickString(f.summary, original ? original.summary : analysis?.summary_zh ?? null);
  const category = pickString(f.category, analysis?.category ?? null);
  const entityTags = (analysis?.subjects ?? []).map((s) => `entity:${s}`);
  const tags = Array.isArray(f.tags)
    ? [...new Set([...(f.tags as string[]), ...((f.tags as string[]).some((t) => t.startsWith("entity:")) ? [] : entityTags)])]
    : [...new Set([...(analysis?.tags ?? []), ...entityTags])];
  const score = f.score === null || typeof f.score === "number" ? f.score : analysis?.score ?? null;
  const relevance = typeof f.relevance === "string" ? (f.relevance as string) : analysis?.relevance ?? null;
  // A candidate may wait for grouping while the source changes. Do not retrospectively
  // revoke an existing seat or a documented import simply because a tag was added.
  const imported = previous?.imported_selection_at ?? (options.historicalSelection && options.releasedAt && (!previous || previous.selected) ? options.releasedAt : null);
  const keepImport = !!imported && f.selected === undefined && (!previous ||
    (previous.selected && previous.analysis_id === analysis?.id));
  const autoBlocked = (!previous?.selected || options.clearedManualSelection) && !keepImport && excludeAutoSelection(source);
  const judgedSelected = typeof f.selected === "boolean" ? f.selected : autoBlocked ? false : analysis?.selected ?? null;
  // Material from an isolated source reaches no public surface at all: not even a detail page.
  // A blocked item goes too, unless an editor's index decision keeps the archive readable: like
  // override.visibility, a human curation outranks the model's relevance verdict.
  const visibility = source.participation_mode === "isolated" || (strictPost && !title)
    ? "withdrawn"
    : (override?.visibility
        ?? (withdrawnByAnalysis || (relevance === "block" && !previous?.seo_indexed_at) || (suppressOriginal && !title)
              ? "withdrawn" : "public"));

  // An undated archive has a readable detail page, but its discovery is not a news timestamp.
  // Explicit imports can retain an editorial decision already published elsewhere.
  const eligible = isPoolEligible({ participationMode: source.participation_mode, relevance, title, summary, originalPost: !!postCopy })
    && (!article.backfill || article.published_at !== null || !!options.releasedAt);
  // A Weibo post still on its profile placeholder opens the author's page, not the post: it cannot enter 精选,
  // whatever the judgement or an editorial override says. Judged on the article's current url, so the
  // republication after weibo-monitor resolves the link uses the stored judgement.
  const selectionCandidate = !isWeiboPlaceholderUrl(article.url) && isSelectable(eligible, judgedSelected, source.tier);
  // 事件断档：距事件页上一条公开证据 ≥4 天的迟到稿不再进精选，人工恢复也一样。复盘与翻旧账不算今日
  // 热点（站长 2026-12-14 点名：一财智驾险深度稿在事件首报 6 天后凭「最全」轨拿卡）。报道仍挂
  // 事件页作证据；事件真重燃时连续报道自然重新进窗。4 天按 60 天精选分布定：98% 的精选稿距
  // 事件上一条报道不到 2 天，间隔 ≥4 天的只有 0.7%。历史导入维持其已确认的公开决策。
  let staleStory = false;
  let gapAfter: string | undefined;
  if (selectionCandidate && !keepImport && membership?.story_id != null && article.published_at != null) {
    const [prev] = await tx<{ max: Date | null }[]>`
      SELECT max(p.published_at) AS max
      FROM fact_articles fa
      JOIN facts f ON f.id = fa.fact_id
      JOIN publications p ON p.article_id = fa.article_id
      JOIN sources s ON s.id = p.source_id
      WHERE f.story_id = ${membership.story_id} AND ${storyReportCondition(now)} AND ${evidenceCondition()}
        AND p.article_id <> ${articleId} AND p.published_at < ${article.published_at}`;
    const prevPub = prev?.max ?? null;
    staleStory = prevPub !== null && article.published_at.getTime() - prevPub.getTime() >= 96 * 3600_000;
    if (prevPub && staleStory) gapAfter = prevPub.toISOString();
  }
  // 迟到复述：同一事实已有公开精选，且本条晚于最早精选 ≥12 小时、只是转述他人信源（无新增信源），
  // 不再进精选，也不占首页卡片（站长 2026-12-28 点名：比亚迪天神之眼C 26h 后的 GN 桥接空壳稿、
  // 东风日产 NX7 大定 44h 后的转述稿顶掉当事方官微与首报）。当事方与独立监控源的表态不受此限；
  // 有新增信源（fuller_source）或距首报 <12h 的跟进照常准入。历史导入与人工显式编辑覆盖除外。
  let lateRestatement = false;
  if (selectionCandidate && !keepImport && f.selected === undefined && membership?.fact_id != null
      && article.published_at != null && source.tier !== "T1" && !isIndependentSelectedSource(source.id)) {
    const [own] = await tx<{ restates_others: boolean | null; fuller_source: boolean | null }[]>`
      SELECT restates_others, fuller_source FROM fact_articles
      WHERE fact_id = ${membership.fact_id} AND article_id = ${articleId}`;
    if (own?.restates_others === true && own?.fuller_source !== true) {
      const [covered] = await tx<{ first_pub: Date | null }[]>`
        SELECT min(p.published_at) AS first_pub FROM publications p
        WHERE p.fact_id = ${membership.fact_id} AND p.selected AND p.visibility = 'public'
          AND p.article_id <> ${articleId}`;
      lateRestatement = covered?.first_pub != null
        && article.published_at.getTime() - covered.first_pub.getTime() >= 12 * 3600_000;
    }
  }
  // Scoring nominates a report; a completed identity/value decision admits it to selection.
  // Nothing releases a candidate without one: a timeout, a missing or invalid answer is no evidence the
  // report is new, so it waits (readable in the pool) rather than risk a repeat in the selection and its push.
  // Backfill archives are swept out of selection by scripts/selection-audit.ts (2026-12-28: 21 dated
  // first-import / stale-on-discovery items entered selection in three days); historical imports keep
  // their confirmed public decision here.
  const admittedToSelection = selectionCandidate && article.grouping_status === "complete" && !staleStory && !lateRestatement
    && (f.selected === true || article.selection_adds_value !== false);
  const reason = admittedToSelection ? pickString(f.reason, original ? null : analysis?.reason_zh ?? null) : null;
  const hasBody = !!article.body_text || !!article.x_post?.text || !!article.x_post?.media?.length || !!article.x_post?.quoted?.text;
  const bodyMode = suppressOriginal ? "summary" : bodyModeOf(source, article.body_status, hasBody);
  const syndicate = suppressOriginal ? false : mayRedistribute(source, bodyMode);
  const originalTitle = suppressOriginal || strictPost || (isChineseTitle && title === collapseWhitespace(article.title)) ? null : collapseWhitespace(article.title);

  // Waiting candidates are readable in the pool, with no selected seat, sync entry or push.
  // Completion stamps the actual release after lock waits, including across report cutoffs.
  const selectedReadyAt = previous?.selected_ready_at ?? (selectionCandidate ? options.releasedAt ?? now : null);
  const visibleAfter = admittedToSelection ? (previous?.selected && previous.visible_after ? previous.visible_after : options.releasedAt ?? now) : null;

  const indexable = isIndexable({
    visibility, sourceMode: source.participation_mode, hasSummary: !!summary, selected: admittedToSelection, seoIndexedAt: previous?.seo_indexed_at ?? null, seoExcludedAt: previous?.seo_excluded_at ?? null,
  });
  const searchText = collapseWhitespace(
    [title, originalTitle, summary, publicSourceName(source.name), ...displayTags(tags), ...(analysis?.subjects ?? [])].filter(Boolean).join(" "),
  ).toLowerCase();

  // Every publication is positioned at its own trusted timeline time.
  const sortAt = article.timeline_at;

  const next = {
    source_id: source.id, first_party: source.tier === "T1",
    visibility, eligible, selected: admittedToSelection, selection_candidate: selectionCandidate, title: title ?? (suppressOriginal || strictPost ? "" : collapseWhitespace(article.title)), original_title: originalTitle, summary, reason,
    category, tags, score: round1(score), body_mode: bodyMode, suppress_original: suppressOriginal, story_id: membership?.story_id ?? null, fact_id: membership?.fact_id ?? null,
    indexable, url: article.url, channel, syndicate, published_at: article.published_at, discovered_at: article.discovered_at,
    timeline_at: article.timeline_at, backfill: article.backfill, sort_at: sortAt, visible_after: visibleAfter,
  };
  const before = previous ? { ...previous, tags: [...previous.tags].sort(), score: previous.score === null ? null : Number(previous.score) } : null;
  const after = { ...next, tags: [...next.tags].sort() };
  const changedFields = (Object.keys(after) as Array<keyof typeof after>).filter((key) => !before || stableJson(after[key]) !== stableJson(before[key]));
  const changed = changedFields.length > 0;
  const admissionFields = new Set<keyof typeof after>(["selected", "reason", "indexable", "story_id", "fact_id", "sort_at", "visible_after"]);
  const admission = previous && !previous.selected && admittedToSelection
    && (previous.story_id === null || previous.story_id === next.story_id)
    && (previous.fact_id === null || previous.fact_id === next.fact_id)
    && changedFields.every((key) => admissionFields.has(key));
  const firstAnalysisFields = new Set<keyof typeof after>([...admissionFields, "eligible", "selection_candidate", "title", "original_title", "summary", "category", "tags", "score"]);
  const firstAnalysis = previous && !previous.eligible && !previous.summary && previous.visibility === "public" && visibility === "public" && eligible
    && (previous.story_id === null || previous.story_id === next.story_id)
    && (previous.fact_id === null || previous.fact_id === next.fact_id)
    && changedFields.every((key) => firstAnalysisFields.has(key));
  // A first event link is new metadata, like the first judgement or selection: a detail change.
  // Established identities and corrected text change what lists show.
  const firstIdentity = previous && !previous.selected && previous.fact_id === null && previous.story_id === null
    && previous.visibility === "public" && visibility === "public" && eligible && next.story_id !== null
    && changedFields.every((key) => admissionFields.has(key));
  const initial = (admission || firstAnalysis || firstIdentity) && !(await tx`SELECT 1 FROM selected_state WHERE article_id = ${articleId}`).length;
  const changeKind = initial ? "detail" : "content";
  const revision = previous ? previous.revision + (changed ? 1 : 0) : 1;

  await tx`
    INSERT INTO publications (article_id, analysis_id, revision, visibility, eligible, selected, selection_candidate, title, original_title, summary,
      reason, category, tags, score, source_id, channel, first_party, url, author_followers, published_at, discovered_at, timeline_at, backfill,
      selected_ready_at, visible_after, body_mode, suppress_original, syndicate, indexable, story_id, fact_id, search_text, sort_at, imported_selection_at, updated_at)
    VALUES (${articleId}, ${analysis?.id ?? null}, ${revision}, ${visibility}, ${eligible}, ${admittedToSelection}, ${selectionCandidate}, ${next.title},
      ${originalTitle}, ${summary}, ${reason}, ${category}, ${tags}, ${next.score}, ${source.id}, ${channel}, ${source.tier === "T1"},
      ${article.url}, ${article.author_followers}, ${article.published_at}, ${article.discovered_at}, ${article.timeline_at}, ${article.backfill},
      ${selectedReadyAt}, ${visibleAfter}, ${bodyMode}, ${suppressOriginal}, ${syndicate}, ${indexable}, ${next.story_id}, ${next.fact_id}, ${searchText}, ${sortAt}, ${admittedToSelection && keepImport ? imported : null}, now())
    ON CONFLICT (article_id) DO UPDATE SET
      imported_selection_at = EXCLUDED.imported_selection_at,
      analysis_id = EXCLUDED.analysis_id, revision = EXCLUDED.revision, visibility = EXCLUDED.visibility,
      eligible = EXCLUDED.eligible, selected = EXCLUDED.selected, selection_candidate = EXCLUDED.selection_candidate, title = EXCLUDED.title, original_title = EXCLUDED.original_title,
      summary = EXCLUDED.summary, reason = EXCLUDED.reason, category = EXCLUDED.category, tags = EXCLUDED.tags,
      score = EXCLUDED.score, source_id = EXCLUDED.source_id, channel = EXCLUDED.channel, first_party = EXCLUDED.first_party,
      url = EXCLUDED.url, author_followers = EXCLUDED.author_followers, published_at = EXCLUDED.published_at, discovered_at = EXCLUDED.discovered_at,
      timeline_at = EXCLUDED.timeline_at, backfill = EXCLUDED.backfill, selected_ready_at = EXCLUDED.selected_ready_at,
      visible_after = EXCLUDED.visible_after, body_mode = EXCLUDED.body_mode, suppress_original = EXCLUDED.suppress_original, syndicate = EXCLUDED.syndicate,
      indexable = EXCLUDED.indexable, story_id = EXCLUDED.story_id, fact_id = EXCLUDED.fact_id,
      search_text = EXCLUDED.search_text, sort_at = EXCLUDED.sort_at, updated_at = now()
    WHERE (publications.imported_selection_at, publications.analysis_id, publications.revision, publications.visibility, publications.eligible,
        publications.selected, publications.selection_candidate, publications.title, publications.original_title, publications.summary,
        publications.reason, publications.category, publications.tags, publications.score,
        publications.source_id, publications.channel, publications.first_party, publications.url, publications.author_followers,
        publications.published_at, publications.discovered_at, publications.timeline_at, publications.backfill,
        publications.selected_ready_at, publications.visible_after, publications.body_mode, publications.suppress_original, publications.syndicate,
        publications.indexable, publications.story_id, publications.fact_id, publications.search_text,
        publications.sort_at)
      IS DISTINCT FROM (EXCLUDED.imported_selection_at, EXCLUDED.analysis_id, EXCLUDED.revision, EXCLUDED.visibility, EXCLUDED.eligible,
        EXCLUDED.selected, EXCLUDED.selection_candidate, EXCLUDED.title, EXCLUDED.original_title, EXCLUDED.summary,
        EXCLUDED.reason, EXCLUDED.category, EXCLUDED.tags, EXCLUDED.score,
        EXCLUDED.source_id, EXCLUDED.channel, EXCLUDED.first_party, EXCLUDED.url, EXCLUDED.author_followers,
        EXCLUDED.published_at, EXCLUDED.discovered_at, EXCLUDED.timeline_at, EXCLUDED.backfill,
        EXCLUDED.selected_ready_at, EXCLUDED.visible_after, EXCLUDED.body_mode, EXCLUDED.suppress_original, EXCLUDED.syndicate,
        EXCLUDED.indexable, EXCLUDED.story_id, EXCLUDED.fact_id, EXCLUDED.search_text,
        EXCLUDED.sort_at)`;

  // The pool search row follows eligibility; its body part only covers full text the site may show.
  if (eligible) {
    const body = bodyMode === "full" ? (article.body_text ?? "").slice(0, 12000).toLowerCase() : "";
    await tx`INSERT INTO pool_search (article_id, direct, body) VALUES (${articleId}, ${searchText}, ${body})
             ON CONFLICT (article_id) DO UPDATE SET direct = EXCLUDED.direct, body = EXCLUDED.body
             WHERE pool_search.direct IS DISTINCT FROM EXCLUDED.direct OR pool_search.body IS DISTINCT FROM EXCLUDED.body`;
  } else {
    await tx`DELETE FROM pool_search WHERE article_id = ${articleId}`;
  }

  // Content-group push: once, for an item that arrives live and becomes selected (never for imports,
  // backfill or stale-on-discovery material).
  if (admittedToSelection && !previous?.selected && !options.releasedAt && !article.backfill && visibility === "public") {
    await enqueue(QUEUES.notifySelected, { articleId }, { singletonKey: `selected:${articleId}`, startAfter: new Date(now.getTime() + 5_000) }, tx);
    // Prepare its images alongside the newly confirmed selection.
    if (!suppressOriginal) await enqueue(QUEUES.prepareMedia, { articleId }, { singletonKey: `media:${articleId}` }, tx);
  }

  // Grouping asks for the digest of the story a report joins. A report that becomes selected with no
  // grouping after it (an editor's choice, a source published again) leaves that unasked, and its story may
  // have been written none, one report outside the selection being told by its own summary (events/digest.ts).
  // The story has no digest, so this is a rewrite due now: it goes under the key such a rewrite shares in
  // grouping's wake (jobs/events.ts), not behind one an earlier digest of the story may have left waiting.
  if (admittedToSelection && !previous?.selected && next.story_id !== null
      && (await tx`SELECT 1 FROM stories WHERE id = ${next.story_id} AND merged_into IS NULL AND digest IS NULL`).length) {
    await enqueue(QUEUES.digest, { storyId: next.story_id }, { singletonKey: `story:${next.story_id}`, startAfter: 60 }, tx);
  }

  // Seats of the fact this article reports (plus any fact it left and sibling Weibo facts in the
  // affected stories when press coverage changed), then its place in the sync ledger.
  let ledger: PublishResult["ledger"] = null;
  const ownFact = membership?.fact_id ?? null;
  if (options.deferSeats && ownFact !== null) {
    options.deferSeats.add(seatFacts, articleId);
  } else {
    ledger = await settleSeats(tx, ownFact, articleId, now);
    for (const fact of seatFacts) {
      if (fact !== ownFact) await settleSeats(tx, fact, null, now);
    }
    ledger = (await syncLedger(tx, articleId, now)) ?? ledger;
  }

  const wasPublic = !!previous && previous.visibility !== "withdrawn" && previous.eligible;
  const reduced =
    wasPublic &&
    (visibility === "withdrawn" || !eligible ||
      (previous!.visibility === "public" && visibility !== "public") ||
      (previous!.selected && !admittedToSelection) ||
      (previous!.body_mode === "full" && bodyMode !== "full") ||
      (!previous!.suppress_original && suppressOriginal));
  return { articleId, changed, changeKind, selected: admittedToSelection, visibility, ledger, reduced, ...(gapAfter && { gapAfter }) };
}

/**
 * An editor's search-index decision: marking indexes the page; unmarking excludes it, so a
 * selected page is not indexed again automatically. The decision and projection commit with the audit.
 */
export async function setSeoDecision(tx: Tx, articleId: string, indexed: boolean): Promise<PublishResult | null> {
  await tx`UPDATE publications SET seo_indexed_at = CASE WHEN ${indexed} THEN coalesce(seo_indexed_at, now()) ELSE NULL END,
              seo_excluded_at = CASE WHEN ${indexed} THEN NULL ELSE now() END WHERE article_id = ${articleId}`;
  return publishArticleTx(tx, articleId);
}

/**
 * Re-derives every published article of one source (after its participation, licences, tier or name
 * changed) without calling models. Runs in the worker; progress goes to the callback.
 */
export async function republishSource(sourceId: string, onProgress?: (done: number, total: number) => Promise<void>): Promise<{ total: number; changed: number; reduced: number }> {
  const { total } = one(await sql<{ total: number }[]>`SELECT count(*)::int AS total FROM publications WHERE source_id = ${sourceId}`);
  let after = "";
  let done = 0;
  let changed = 0;
  let reduced = 0;
  for (;;) {
    const batch = await sql<{ article_id: string }[]>`
      SELECT article_id FROM publications WHERE source_id = ${sourceId} AND article_id > ${after} ORDER BY article_id LIMIT 500`;
    if (batch.length === 0) break;
    for (const { article_id } of batch) {
      // Stopping mid-way is safe: the job is retried after the restart and re-derives from the start.
      if (shutdownSignal.signal.aborted) throw new Error("worker is stopping; republish resumes after restart");
      // The source job refreshes all its exits once when the batch is complete.
      const r = await sql.begin(tx => publishArticleTx(tx, article_id));
      if (r?.changed) changed += 1;
      if (r?.reduced) reduced += 1;
    }
    done += batch.length;
    after = batch[batch.length - 1]!.article_id;
    await onProgress?.(done, total);
  }
  return { total, changed, reduced };
}

/** One-time repair of stored timeline and sort dates while publication writers are paused for the cutover. */
export async function rebuildPublicationTimeline(): Promise<{ articles: number; publications: number }> {
  return sql.begin(async (tx) => {
    const articles = await tx`UPDATE articles SET timeline_at = coalesce(published_at, discovered_at)
      WHERE timeline_at IS DISTINCT FROM coalesce(published_at, discovered_at)`;
    const publications = await tx`
      UPDATE publications SET timeline_at = coalesce(published_at, discovered_at),
        sort_at = coalesce(published_at, discovered_at),
        revision = revision + 1, updated_at = now()
      WHERE timeline_at IS DISTINCT FROM coalesce(published_at, discovered_at)
        OR sort_at IS DISTINCT FROM coalesce(published_at, discovered_at)`;
    return { articles: articles.count, publications: publications.count };
  });
}
