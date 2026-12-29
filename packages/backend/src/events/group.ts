// Event grouping. A report attaches to a fact, the same real-world occurrence, and
// facts hang on a story, an occurrence with its direct developments. Recall (recall.ts): the same
// title-and-summary embedding on both sides over the reports of the last 14 days (shared bigrams
// without an embedding key), plus the same URL and the X post a post replies to or quotes.
// Identity: one four-way relation judgement over the candidate
// facts with their representative reports fully described (relate.ts); a merge that is not obvious
// from similarity is confirmed by a second vendor before it is written; a development attaches only
// to the fact that started its story, so stories do not grow by chaining. Manual corrections
// (corrections.ts) are never overwritten; a revision keeps its membership unless an editor asks for a regroup or its
// structure identifies it as composite. Composite material only mentions facts, never starts or
// joins a fact/story and never supplies a root or bridge. When a
// report is firmly tied to two stories, their roots are compared directly and the stories merge
// when both models see one story (consolidate.ts); stories that stay apart though reports keep tying
// them list each other as related (linkRelatedStories). A story a regrouped report leaves without
// reports merges into where it went, so its address keeps working. A discussion post is recalled by
// reports and by the posts already attached to a fact; one that found no story gets another look,
// while it still counts for heat, whenever a fact close to it gains evidence (rematchSignals). History
// (isHistorical) founds no event. A report about to open a card is compared with the cards readers
// already see (cards.ts). Runs serially (queue concurrency 1).
import { modelFor, modelRoute } from "../editorial/models.ts";
import { compareOccurrence } from "@aihot/industry/topic-occurrences";
import { beijingDate, beijingMidnight } from "@aihot/contracts/time";
import { sql, type Db, type Tx } from "../db.ts";
import { audit } from "../audit.ts";
import { newShortId, newUuid } from "../lib/ids.ts";
import { chatJson } from "../providers/llm.ts";
import { asAuxiliary, completeReceipt, failedReceiptId, failureKind } from "../providers/receipts.ts";
import { embeddingsAvailable } from "../providers/embeddings.ts";
import { isHistorical, newsCondition } from "../content/materials.ts";
import { enqueue, QUEUES, shutdownSignal } from "../jobs/queue.ts";
import { groupingPriority } from "../jobs/priority.ts";
import { editorialPolicy } from "../modules.ts";
import { publishArticleTx, republishTx, DeferredSeats } from "../publication/publish.ts";
import { isIndependentSelectedSource } from "../publication/rules.ts";
import { CANDIDATE_COLUMNS, cardHolder, type SeatRow } from "../publication/seats.ts";
import { groupingEvidenceCondition, latestCompositeCondition } from "../publication/scope.ts";
import { alreadyOnCard, cardReports, echoesOnCard, factCard, foldsUnder, meetsCard, ownArticleOnCard, readerOf, stagePassed, stanceCard, retireCardTx } from "./cards.ts";
import { consolidate, liveStory, type Consolidation } from "./consolidate.ts";
import { mergeFactInto, mergeStoryInto } from "./merge.ts";
import { bestPerFact, candidateViews, cosine32, judgedCandidates, leadingCandidates, RECALL_DAYS, recallFacts, recallFactsByPosts, recallSelectedBackground, relatedPosts, vectorsFor, type CardLine, type Recalled, type CardRow } from "./recall.ts";
import {
  BATCH_SYSTEM, BATCH_PROMPT_VERSION, batchSchemaFor, PAIR_SYSTEM, PairSchema, RELATE_PROMPT_VERSION, SIGNAL_SYSTEM, SignalSchema, TIE_MIN_CONFIDENCE,
  batchUser, completeDecisions, headlineClue, firmlyTied, pairUser, reportText, sameOccurrence, signalTarget, signalText, storyForDevelopment, verdictsByFact,
  type CandidateView, type ReadingContext, type Relation, type ReportView, type SelectionValue, type Verdict,
} from "./relate.ts";

const RECALL_MIN_COSINE = 0.6;
const RECALL_TOP_FACTS = 10;
/** A recalled fact this unlike the report (by cosine) is not judged against it: hardly any such candidate turns out to match, and each costs the judge a reading. */
const CANDIDATE_MIN_COSINE = 0.63;
/** A report outside the selection only counts toward an event, so it is asked about this many of the facts it recalled. */
const UNSELECTED_TOP_CANDIDATES = 5;
const MAX_STORY_SELECTED_FACTS = 3;
/** How far back the cards of a story count toward that limit (cards.ts meetsCard has compared the rest). */
const STORY_CARD_HOURS = 72;
/** A merge with a candidate less similar than this is confirmed by the review model before it is written. */
const CONFIRM_BELOW_COSINE = 0.85;
/**
 * How far back grouping looks for discussion posts: a post is matched against the posts attached over
 * the last two days, and the unattached ones of the last two days are asked again when a fact gains
 * evidence. Not the heat window (hot.ts HEAT_WINDOW_HOURS): a post past that window no longer counts
 * for heat but is still evidence on its event's page.
 */
const SIGNAL_LOOKBACK_HOURS = 48;
/** Discussion posts are judged only against clear candidates, and attach without a call when nearly identical to a report. */
const SIGNAL_MIN_COSINE = 0.72;
const SIGNAL_AUTO_COSINE = 0.92;
/**
 * A post this close to a post already attached to a fact is judged against that fact (never attached
 * without the judge). Posts about one happening paraphrase each other more closely than its reports;
 * below this, the judge's yes was wrong or doubtful far more often.
 */
const SIGNAL_PEER_MIN_COSINE = 0.78;
const SIGNAL_TOP_FACTS = 4;

interface ArticleRow {
  id: string;
  revision: number;
  edit_version: number;
  title: string;
  url: string;
  published_at: Date | null;
  publication_time: string | null;
  discovered_at: Date;
  grouped_at: Date | null;
  body_text: string | null;
  x_post: { tweetId?: string; replyTo?: string | null; quoted?: { url?: string } | null } | null;
  source_id: string;
  source_name: string;
  signal_group_id: string | null;
  first_party: boolean;
  participation_mode: string;
  backfill: boolean;
}

/**
 * The participant as recorded when the signal was written. Heat reads the participant from the current
 * source (events/hot.ts currentSignals), so a later change of group or owner reaches it at once.
 */
function participantKey(source: { id: string; signal_group_id: string | null }): string {
  return source.signal_group_id ? `group:${source.signal_group_id}` : `source:${source.id}`;
}

// Judgement

const NO_SELECTED_COVERAGE: SelectionValue = { addsValue: true, reason: "没有已公开精选的相关报道" };

async function judgeBatch(articleId: string, query: ReportView, cands: CandidateView[], reading: ReadingContext[]): Promise<{ verdicts: Map<number, Verdict>; selection: SelectionValue; receiptId: number }> {
  const res = await chatJson({
    ...await modelRoute("group"), purpose: "group_article", subject: `article:${articleId}`, promptVersion: BATCH_PROMPT_VERSION,
    system: BATCH_SYSTEM, user: batchUser(query, cands, "新报道", reading), schema: batchSchemaFor(cands.length), temperature: 0, maxTokens: 400 + 120 * cands.length,
  });
  const compared = cands.some(c => c.selected) || reading.length;
  // Verbatim repeats have no visible increment, even if the judge found an interview in the
  // body. Keep the identity verdict and first-party track independent of this check.
  const repeated = (r: ReportView) => r.title.trim() === query.title.trim() && (r.summary ?? "").trim() === (query.summary ?? "").trim();
  const duplicate = cands.some(c => c.selected && c.selectedReport && repeated(c.selectedReport)) || reading.some(r => repeated(r.report));
  return {
    verdicts: verdictsByFact(res.data.decisions, cands),
    selection: res.data.selection.noIndependentFinding ? { ...res.data.selection, addsValue: false }
      : duplicate ? { addsValue: false, reason: "已公开精选的标题和摘要完全相同", restatesOthers: true }
      : compared ? res.data.selection : NO_SELECTED_COVERAGE,
    receiptId: res.receiptId,
  };
}

/** The review model reads both reports on their own; a merge stands only when it agrees. */
async function confirmMerge(articleId: string, query: ReportView, cand: CandidateView): Promise<{ relation: Relation; receiptId: number }> {
  const res = await chatJson({
    model: await modelFor("groupReview"), purpose: "group_review", subject: `article:${articleId}:fact:${cand.factId}`, promptVersion: RELATE_PROMPT_VERSION,
    system: PAIR_SYSTEM, user: pairUser(query, cand.report), schema: PairSchema, temperature: 0, maxTokens: 400,
  });
  return { relation: res.data.relation, receiptId: res.receiptId };
}

async function judgeSignal(articleId: string, query: ReportView, cands: CandidateView[]): Promise<{ verdicts: Map<number, Verdict>; receiptId: number }> {
  const res = await chatJson({
    ...await modelRoute("group"), purpose: "group_signal", subject: `article:${articleId}`, promptVersion: RELATE_PROMPT_VERSION,
    system: SIGNAL_SYSTEM, user: batchUser(query, cands, "帖子"), schema: SignalSchema.refine(value => completeDecisions(value.decisions, cands.length), "Every candidate requires exactly one decision"), temperature: 0, maxTokens: 150 + 60 * cands.length,
  });
  return { verdicts: verdictsByFact(res.data.decisions, cands), receiptId: res.receiptId };
}

// Writes

async function createStory(db: Db, title: string, at: Date): Promise<number> {
  const cleanTitle = editorialPolicy().sanitizeEventCopy
    ? editorialPolicy().sanitizeEventCopy!({ title }).title.slice(0, 120)
    : title;
  const [row] = await db<{ id: number }[]>`
    INSERT INTO stories (public_id, title, first_report_at, latest_at, origin)
    VALUES (${newUuid()}, ${cleanTitle}, ${at}, ${at}, 'model') RETURNING id`;
  return row!.id;
}

async function createFact(db: Db, storyId: number, title: string, frame: Record<string, any> | null, at: Date): Promise<number> {
  let occurred = typeof frame?.occurredAt === "string" && /^\d{4}-\d{2}-\d{2}$/.test(frame.occurredAt) ? beijingMidnight(frame.occurredAt) : null;
  if (occurred && (!Number.isFinite(+occurred) || beijingDate(occurred) !== frame!.occurredAt)) occurred = null;
  const rawConditions = Array.isArray(frame?.conditions) ? frame.conditions.map((c: { text?: string }) => c.text).filter(Boolean).join("；") || null : null;
  const cleaned = editorialPolicy().sanitizeEventCopy
    ? editorialPolicy().sanitizeEventCopy!({
        title,
        conditions: rawConditions,
        subject: frame?.subject ?? null,
        action: frame?.action ?? null,
        object: frame?.object ?? null,
      })
    : { title, conditions: rawConditions, subject: frame?.subject ?? null, action: frame?.action ?? null, object: frame?.object ?? null };
  const [row] = await db<{ id: number }[]>`
    INSERT INTO facts (public_id, story_id, title, subject, action, object, conditions, occurred_at, created_at)
    VALUES (${`f${newShortId(8)}`}, ${storyId}, ${cleaned.title.slice(0, 60)}, ${cleaned.subject}, ${cleaned.action}, ${cleaned.object}, ${cleaned.conditions}, ${occurred}, ${at})
    RETURNING id`;
  return row!.id;
}

/**
 * Reconciles stored fact/story titles, conditions and raw evidence quotes after an article's
 * analysis, suppression state, visibility or manual override changes.
 */
export async function syncArticleEventCopyTx(tx: Db, articleId: string): Promise<void> {
  const sanitizer = editorialPolicy().sanitizeEventCopy;
  if (!sanitizer) return;
  const [article] = await tx<{ id: string; revision: number; title: string; participation_mode: string }[]>`
    SELECT a.id, a.revision, a.title, s.participation_mode
    FROM articles a JOIN sources s ON s.id = a.source_id WHERE a.id = ${articleId}`;
  if (!article) return;
  const [analysis] = await tx<{ input_revision: number; relevance: string | null; title_zh: string | null; output: Record<string, any> | null }[]>`
    SELECT input_revision, relevance, title_zh, output FROM analyses WHERE article_id = ${articleId} ORDER BY input_revision DESC, id DESC LIMIT 1`;
  const [pub] = await tx<{ visibility: string; suppress_original: boolean; title: string }[]>`
    SELECT visibility, suppress_original, title FROM publications WHERE article_id = ${articleId}`;
  const [override] = await tx<{ fields: Record<string, unknown>; visibility: string | null }[]>`
    SELECT fields, visibility FROM editorial_overrides WHERE article_id = ${articleId}`;

  const memberships = await tx<{
    fact_id: number; role: string; evidence: string | null;
    fact_title: string; subject: string | null; action: string | null; object: string | null; conditions: string | null;
    story_id: number | null; story_title: string | null; story_origin: string | null;
  }[]>`
    SELECT fa.fact_id, fa.role, fa.evidence,
           f.title AS fact_title, f.subject, f.action, f.object, f.conditions,
           st.id AS story_id, st.title AS story_title, st.origin AS story_origin
    FROM fact_articles fa JOIN facts f ON f.id = fa.fact_id
    LEFT JOIN stories st ON st.id = f.story_id AND st.merged_into IS NULL
    WHERE fa.article_id = ${articleId}`;
  if (!memberships.length) return;

  const f = override?.fields ?? {};
  const awaitingReview = Boolean(editorialPolicy().reviewAnalysis)
    && article.participation_mode === "editorial"
    && (!analysis || analysis.input_revision < article.revision);
  const suppressOriginal = awaitingReview
    || (typeof f.suppressOriginal === "boolean" ? f.suppressOriginal : analysis ? analysis.output?.suppressOriginal === true : pub?.suppress_original === true)
    || override?.visibility === "summary-only";
  const withdrawn = override?.visibility === "withdrawn"
    || (!override?.visibility && (analysis ? analysis.output?.withdrawn === true : pub?.visibility === "withdrawn"));

  const dirtyStories = new Set<number>();
  if (suppressOriginal || withdrawn) {
    const cleared = await tx`UPDATE fact_articles SET evidence = NULL WHERE article_id = ${articleId} AND evidence IS NOT NULL RETURNING fact_id`;
    if (cleared.length) {
      for (const m of memberships) if (m.story_id !== null) dirtyStories.add(Number(m.story_id));
    }
  }

  const overrideTitle = typeof f.title === "string" && f.title.trim() ? f.title.trim() : null;
  const ownCleanTitle = overrideTitle ?? (!awaitingReview && analysis?.title_zh?.trim() ? analysis.title_zh.trim() : pub && !withdrawn && pub.title.trim() ? pub.title.trim() : null);
  const frame = !awaitingReview ? ((analysis?.output?.fact ?? null) as Record<string, any> | null) : null;
  const ownFactCandidate = !withdrawn ? String(overrideTitle || frame?.title || ownCleanTitle || "").trim().slice(0, 60) : "";

  const seenFacts = new Set<number>();
  for (const m of memberships) {
    const factId = Number(m.fact_id);
    if (m.role !== "primary" && m.role !== "report") continue;
    if (seenFacts.has(factId)) continue;
    seenFacts.add(factId);

    const peers = await tx<{ title: string; suppress_original: boolean }[]>`
      SELECT p.title, p.suppress_original
      FROM fact_articles fa2 JOIN publications p ON p.article_id = fa2.article_id
      WHERE fa2.fact_id = ${factId} AND fa2.role IN ('primary', 'report') AND fa2.article_id <> ${articleId}
        AND p.visibility = 'public'
      ORDER BY (fa2.role = 'primary') DESC, p.first_party DESC, coalesce(p.score, 0) DESC`;
    const soleActive = !withdrawn && peers.length === 0;
    const fallbackFactTitle = ownFactCandidate || peers[0]?.title?.slice(0, 60) || "";
    const targetFactTitle = soleActive && ownFactCandidate ? ownFactCandidate : m.fact_title;
    const rawConditions = soleActive && !suppressOriginal && Array.isArray(frame?.conditions)
      ? frame.conditions.map((c: { text?: string }) => c.text).filter(Boolean).join("；") || null
      : (suppressOriginal || withdrawn) && peers.every((p) => p.suppress_original)
        ? null
        : m.conditions;
    const cleaned = sanitizer({
      title: targetFactTitle,
      fallbackTitle: fallbackFactTitle,
      conditions: rawConditions,
      subject: soleActive && frame ? (frame.subject ?? null) : m.subject,
      action: soleActive && frame ? (frame.action ?? null) : m.action,
      object: soleActive && frame ? (frame.object ?? null) : m.object,
    });
    if (
      cleaned.title !== m.fact_title
      || cleaned.conditions !== m.conditions
      || cleaned.subject !== m.subject
      || cleaned.action !== m.action
      || cleaned.object !== m.object
    ) {
      await tx`
        UPDATE facts
        SET title = ${cleaned.title.slice(0, 60)},
            conditions = ${cleaned.conditions},
            subject = ${cleaned.subject},
            action = ${cleaned.action},
            object = ${cleaned.object}
        WHERE id = ${factId}`;
      if (m.story_id !== null) dirtyStories.add(Number(m.story_id));
    }
  }

  const seenStories = new Set<number>();
  for (const m of memberships) {
    if (m.story_id === null || m.story_title === null) continue;
    const storyId = Number(m.story_id);
    if (seenStories.has(storyId)) continue;
    seenStories.add(storyId);

    const storyPeers = await tx<{ title: string }[]>`
      SELECT p.title
      FROM facts f JOIN fact_articles fa2 ON fa2.fact_id = f.id JOIN publications p ON p.article_id = fa2.article_id
      WHERE f.story_id = ${storyId} AND fa2.role IN ('primary', 'report') AND fa2.article_id <> ${articleId}
        AND p.visibility = 'public'
      ORDER BY coalesce(p.published_at, p.discovered_at) DESC LIMIT 1`;
    const soleStoryReport = !withdrawn && storyPeers.length === 0 && (m.role === "primary" || m.role === "report");
    const fallbackStoryTitle = (!withdrawn && (ownFactCandidate || ownCleanTitle) ? (ownFactCandidate || ownCleanTitle!) : storyPeers[0]?.title) || "";
    const desiredStoryTitle = m.story_origin !== "manual" && soleStoryReport && (ownFactCandidate || ownCleanTitle)
      ? (ownFactCandidate || ownCleanTitle!).slice(0, 120)
      : m.story_title;
    const cleanedStory = sanitizer({
      title: desiredStoryTitle,
      fallbackTitle: fallbackStoryTitle.slice(0, 120),
    });
    if (cleanedStory.title !== m.story_title) {
      await tx`UPDATE stories SET title = ${cleanedStory.title.slice(0, 120)}, updated_at = now() WHERE id = ${storyId}`;
      dirtyStories.add(storyId);
    }
  }

  for (const storyId of dirtyStories) {
    await enqueue(QUEUES.digest, { storyId }, { singletonKey: `story:${storyId}` }, tx);
  }
}

export async function recordSignal(db: Tx, storyId: number, articleId: string, source: { id: string; signal_group_id: string | null }, kind: "editorial" | "signal", observedAt: Date) {
  // All callers write in a transaction: lock the story before inserting evidence, so a concurrent
  // merge either carries this row with it or makes this decision retry against the surviving story.
  const updated = await db`UPDATE stories SET latest_at = GREATEST(coalesce(latest_at, ${observedAt}), ${observedAt}),
              first_report_at = LEAST(coalesce(first_report_at, ${observedAt}), ${observedAt}), updated_at = now()
            WHERE id = ${storyId} AND merged_into IS NULL`;
  if (!updated.count) throw new Error("Grouping target changed; retry against the current story");
  await db`
    INSERT INTO story_signals (story_id, article_id, participant_key, source_id, kind, observed_at)
    VALUES (${storyId}, ${articleId}, ${participantKey(source)}, ${source.id}, ${kind}, ${observedAt})
    ON CONFLICT (story_id, article_id) DO NOTHING`;
}

type DecisionCandidate = { id: number; score: number; relation?: Relation; confidence?: number; evidence?: "same" | "different";
  headline?: { rank: number; promoted: boolean; shown: boolean; joined: boolean };
};

async function recordDecision(db: Db, articleId: string, factId: number | null, storyId: number | null, verdict: string, candidates: DecisionCandidate[], receiptId: number | null) {
  await db`INSERT INTO grouping_decisions (article_id, fact_id, story_id, verdict, candidates, receipt_id)
           VALUES (${articleId}, ${factId}, ${storyId}, ${verdict}, ${db.json(candidates as never)}, ${receiptId})`;
}

/** A manual membership, or "keep standalone": either wins over any model decision. */
async function manualDecision(db: Db, articleId: string): Promise<{ factId: number | undefined } | null> {
  const [manual] = await db<{ fact_id: number }[]>`SELECT fact_id FROM fact_articles WHERE article_id = ${articleId} AND manual LIMIT 1`;
  if (manual) return { factId: manual.fact_id };
  const [standalone] = await db`SELECT 1 FROM grouping_overrides WHERE article_id = ${articleId}`;
  return standalone ? { factId: undefined } : null;
}

/** The automatic membership a report already has (a revision keeps it), with the standing finding that it restates others. */
async function currentMembership(articleId: string): Promise<{ factId: number; storyId: number; restates: boolean } | null> {
  const [row] = await sql<{ fact_id: number; story_id: number; restates_others: boolean }[]>`
    SELECT fa.fact_id, f.story_id, fa.restates_others FROM fact_articles fa JOIN facts f ON f.id = fa.fact_id JOIN stories st ON st.id = f.story_id
    WHERE fa.article_id = ${articleId} AND fa.role IN ('primary', 'report') AND st.merged_into IS NULL
    ORDER BY (fa.role = 'primary') DESC, fa.created_at LIMIT 1`;
  return row ? { factId: Number(row.fact_id), storyId: Number(row.story_id), restates: row.restates_others === true } : null;
}

/**
 * A clean slate (an editor's regroup, a composite, material too thin for an identity): automatic
 * memberships and heat evidence go, manual ones stay. Returns the stories the report was a report
 * of. The caller holds the article's row lock.
 */
export async function resetAutomatic(tx: Tx, articleId: string): Promise<number[]> {
  if (await manualDecision(tx, articleId)) return [];
  const left = await tx<{ story_id: number }[]>`
    SELECT DISTINCT f.story_id FROM fact_articles fa JOIN facts f ON f.id = fa.fact_id
    WHERE fa.article_id = ${articleId} AND NOT fa.manual AND fa.role IN ('primary', 'report') AND f.story_id IS NOT NULL`;
  await tx`DELETE FROM fact_articles WHERE article_id = ${articleId} AND NOT manual`;
  await tx`DELETE FROM story_signals WHERE article_id = ${articleId}`;
  return left.map((r) => Number(r.story_id));
}

/**
 * Stories the report sat in before (its earlier decisions) that hold no report now keep their
 * address: each merges into the report's story, so its public id redirects there.
 */
async function redirectEmptiedStories(articleId: string, storyId: number): Promise<number[]> {
  const emptied = await sql<{ id: number }[]>`
    SELECT st.id FROM stories st
    WHERE st.id IN (SELECT d.story_id FROM grouping_decisions d WHERE d.article_id = ${articleId})
      AND st.id <> ${storyId} AND st.merged_into IS NULL
      AND NOT EXISTS (SELECT 1 FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id WHERE f.story_id = st.id AND fa.role IN ('primary', 'report'))`;
  const redirected: number[] = [];
  for (const { id } of emptied) {
    if (await mergeStoryInto(Number(id), storyId, `报道已全部移走，旧地址跳到报道所在事件（最后一篇 ${articleId}）`, "grouping")) redirected.push(Number(id));
  }
  return redirected;
}

class GroupingSupersededError extends Error {}

// Resolving a Weibo URL and editing the public copy both change what the judge reads without
// revising the underlying material. Never apply a late answer or error to the replacement.
type GroupInput = Pick<ArticleRow, "revision" | "url" | "edit_version">;
const editVersion = (id: string) => sql`coalesce((SELECT version FROM editorial_overrides WHERE article_id = ${id}), 0)`;

async function lockMatchingInput(tx: Tx, articleId: string, input: GroupInput) {
  const [current] = await tx`SELECT 1 FROM articles WHERE id = ${articleId} AND url = ${input.url} AND revision = ${input.revision} FOR UPDATE`;
  if (!current) return false;
  // Admin edits take the same article lock. Read the override in a new statement after a possible wait.
  const [edit] = await tx`SELECT ${editVersion(articleId)} AS version`;
  return edit?.version === input.edit_version;
}

async function lockCurrentRevision(tx: Tx, articleId: string, input: GroupInput) {
  if (!await lockMatchingInput(tx, articleId, input)) throw new GroupingSupersededError("Grouping input changed before commit");
}

/** Callers supplying a transaction have locked and verified the input before writing the decision. */
async function markGrouped(articleId: string, input: GroupInput, selection?: SelectionValue, db?: Tx): Promise<void> {
  if (!db) return sql.begin(async tx => {
    await lockCurrentRevision(tx, articleId, input);
    await markGrouped(articleId, input, selection, tx);
  });
  const done = await db`UPDATE articles SET grouped_at = coalesce(grouped_at, now()), grouping_status = 'complete', regroup_revision = NULL, grouping_receipt_id = NULL, grouping_error = NULL,
    selection_adds_value = CASE WHEN ${!!selection} THEN ${selection?.addsValue ?? null} ELSE selection_adds_value END,
    selection_value_reason = CASE WHEN ${!!selection} THEN ${selection?.reason ?? null} ELSE selection_value_reason END
    WHERE id = ${articleId} AND revision = ${input.revision} AND url = ${input.url}`;
  if (!done.count) throw new GroupingSupersededError("Grouping input changed; the replacement revision has its own analysis");
}

// Entry

export interface GroupResult {
  /** The running job may predate a pending request for a manual regroup. */
  regrouped?: true;
  verdict:
    | "same-fact" | "same-card" | "same-url" | "new-fact-in-story" | "new-story" | "roundup" | "kept" | "standalone" | "manual" | "skipped"
    | "signal" | "signal-native" | "signal-unmatched" | "historical";
  factId?: number;
  storyId?: number;
  /** Stories compared because this report tied them together (see consolidate). */
  consolidated?: Consolidation[];
  consolidationError?: string;
  /** The fact this report had joined, merged into the fact of the card telling the same news (cards.ts). */
  absorbed?: { from: number; moved: number } | null;
  /** Cards of the author's other account that gave way to this article (cards.ts). */
  retired?: string[];
  /** Stories left without reports when this report moved: merged into its story, their public ids redirect. */
  redirected?: number[];
  /** Unattached discussion posts close to this new evidence of a fact, grouped again (rematchSignals). */
  rematched?: number;
  /** Earlier discussion posts replying to or quoting this post, grouped again (reclaimWaiting). */
  reclaimed?: number;
  /** A stage opened (cards.ts): the lines the card sweep settles at once, so the teasers of the stage
   * this ends leave now instead of at the next quarter past. */
  settleLines?: string[];
  reclaimError?: string;
  rematchError?: string;
}

export interface GroupOptions {
  /** Discussion evidence only (hot_signal sources): attach to a story, never create one. */
  signalOnly?: boolean;
  /** An editor asked for this decision again (requestRegroup): a discussion post's answered facts are offered again. */
  regroup?: boolean;
  /** Queue deliveries must still correspond to the persisted request. */
  queuedRegroup?: boolean;
  resumeRevision?: number;
}

type CardReplacement = { ids: string[]; title: string };
/** The card of the stage a report moved past: its fact, and the title of the report that tells the next stage. */
type PassedStage = { fact: number; title: string };

/** How long the commit that shows a report and retires the cards before it may run (2026-12-26: it ran 24 minutes). */
const SHOW_COMMIT_BUDGET_MS = 240_000;

/** The commit that shows a report ran past `SHOW_COMMIT_BUDGET_MS`: it rolled back whole, nothing of it remains. */
class ShowBudgetExceeded extends Error {
  constructor(articleId: string, budgetMs: number) {
    super(`showing report ${articleId} and retiring the cards before it ran past its ${budgetMs} ms budget and was rolled back`);
  }
}

/** The reports a report retires once it is shown: those it replaces by name, and every report that can hold the card of the stage it moved past. */
const retiredBy = async (db: Db, replaces: CardReplacement | undefined, stage: PassedStage | undefined): Promise<string[]> =>
  [...(replaces?.ids ?? []), ...(stage ? await cardReports(stage.fact, db) : [])];

async function publishGroupingTx(tx: Tx, articleId: string, replaces?: CardReplacement, stage?: PassedStage): Promise<string[] | undefined> {
  // Every report republished here settles the seats of its fact, and that reads all of the fact's reports:
  // a stage of a 225-report line (ET5T, 2026-12-26) settled them once per retired report and ran for
  // ten minutes on every attempt, past its job's lease, while fetching waited on the rows. The seats are
  // deferred to one pass per fact at the end, and past its budget the commit gives up whole.
  const deferred = new DeferredSeats();
  const deadline = Date.now() + SHOW_COMMIT_BUDGET_MS;
  const checkBudget = () => {
    if (Date.now() > deadline) throw new ShowBudgetExceeded(articleId, SHOW_COMMIT_BUDGET_MS);
  };
  const shown = await republishTx(tx, articleId, { deferSeats: deferred });
  // A report retires earlier cards only in the commit that shows it.
  if (!shown?.selected || shown.visibility !== "public") { await deferred.settle(tx, checkBudget); return; }
  const retired = [...(replaces?.ids ?? [])];
  const retire = async (id: string, reason: string) => {
    checkBudget();
    await retireCardTx(tx, id, reason, { deferSeats: deferred });
  };
  if (replaces) for (const id of replaces.ids) await retire(id, alreadyOnCard(replaces.title));
  if (stage) {
    const reason = stagePassed(stage.title);
    const ids = await cardReports(stage.fact, tx);
    for (const id of ids) await retire(id, reason);
    // 过期让已入选的报道成批离开精选，是自动动作里唯一的一种：留一条记录，后台审计里看得到是哪张卡带出来的。
    await audit("grouping", "content.expire-card", `fact:${stage.fact}`, reason, null, { card: stage.title, retired: ids }, { db: tx });
    retired.push(...ids);
  }
  await deferred.settle(tx, checkBudget);
  return retired.length ? retired : undefined;
}

export async function groupArticle(articleId: string, opts: GroupOptions = {}): Promise<GroupResult> {
  const input = await sql.begin(async tx => {
    const [current] = await tx<{ revision: number; regroup_revision: number | null; url: string; backfill: boolean; reevaluation: boolean; grouping_status: string; selection_adds_value: boolean | null }[]>`
      SELECT revision, regroup_revision, url, backfill, processing_attempt_tag IS NOT NULL AS reevaluation, grouping_status, selection_adds_value FROM articles WHERE id = ${articleId} FOR UPDATE`;
    if (!current || (opts.resumeRevision !== undefined && current.revision !== opts.resumeRevision)
      || (opts.queuedRegroup && current.regroup_revision !== current.revision)) return null;
    const [edit] = await tx<{ edit_version: number; manual: boolean }[]>`UPDATE articles SET grouping_status = 'pending', grouped_at = NULL,
      regroup_revision = CASE WHEN ${!!opts.regroup} THEN revision ELSE regroup_revision END,
      grouping_error = NULL, grouping_receipt_id = NULL WHERE id = ${articleId}
      RETURNING ${editVersion(articleId)} AS edit_version, regroup_revision IS NOT DISTINCT FROM revision AS manual`;
    // An unfinished decision (new material, a failure, an explicit regroup) must withdraw its old public
    // seat in this transaction. Ordinary repeats of a completed identity reuse it immediately without
    // a transient withdrawal.
    if (current.grouping_status !== 'complete') await publishArticleTx(tx, articleId);
    return { ...current, edit_version: edit!.edit_version, manual: edit!.manual };
  });
  if (!input) return { verdict: "skipped" };
  try {
    const run = () => decide(articleId, { ...opts, regroup: input.manual }, input, input.grouping_status !== 'complete' && input.selection_adds_value === null, input.selection_adds_value);
    const { replaces, stage, ...result } = await (input.backfill || input.reevaluation || input.manual ? asAuxiliary(run) : run());
    if (result.verdict !== "new-fact-in-story") {
      const retired = await sql.begin(async tx => {
        const ids = [articleId, ...await retiredBy(tx, replaces, stage)];
        if (replaces || stage) await tx`SELECT id FROM articles WHERE id = ANY(${ids}) ORDER BY id FOR UPDATE`;
        await lockCurrentRevision(tx, articleId, input);
        await markGrouped(articleId, input, undefined, tx);
        return publishGroupingTx(tx, articleId, replaces, stage);
      });
      if (retired) result.retired = retired;
    }
    // Only a story digest needs the recovered intent. Keep standalone/manual results unchanged.
    return input.manual && result.storyId ? { ...result, regrouped: true } : result;
  } catch (error) {
    // A late failed model call must not undo an editor's completed decision, or a fact already
    // committed before an optional downstream operation failed. Shutdown, budget waits and an unbilled
    // provider outage (every route rejected the request as retryable) leave work pending for the repair sweep.
    if (error instanceof GroupingSupersededError) throw error;
    const kind = failureKind(error);
    const waiting = shutdownSignal.signal.aborted || kind === "budget" || kind === "outage";
    await sql.begin(async tx => {
      if (!await lockMatchingInput(tx, articleId, input)) return;
      await tx`UPDATE articles SET grouping_status = ${waiting ? 'pending' : 'failed'},
        grouped_at = NULL, grouping_receipt_id = ${failedReceiptId(error)}, grouping_error = ${String(error).slice(0, 2000)}
        WHERE id = ${articleId} AND grouping_status <> 'complete'`;
      await republishTx(tx, articleId);
    });
    throw error;
  }
}

/** An analysis that says the material cannot establish what the current news is: grouping confirms no fact for it. */
export const unsupportedMaterial = (output: Record<string, any> | null | undefined): boolean => output?.scope === "unknown" && !output.fact;

/** What the judge found about a report's sources stays with its value judgement through every later ruling on the same fact. */
const findings = (s: SelectionValue): Pick<SelectionValue, "fullerSource" | "restatesOthers"> => ({
  ...(s.fullerSource ? { fullerSource: true } : {}), ...(s.restatesOthers ? { restatesOthers: true } : {}),
});

async function decide(articleId: string, opts: GroupOptions, input: GroupInput, recheckSelection: boolean, addedValue: boolean | null): Promise<GroupResult & { replaces?: CardReplacement; stage?: PassedStage }> {
  const [a] = await sql<ArticleRow[]>`
    SELECT a.id, a.revision, ${editVersion(articleId)} AS edit_version, a.title, a.url, a.published_at, a.publication_time, a.discovered_at, a.grouped_at, a.body_text, a.x_post, a.backfill,
           s.id AS source_id, s.name AS source_name, s.signal_group_id, (s.tier = 'T1') AS first_party, s.participation_mode
    FROM articles a JOIN sources s ON s.id = a.source_id WHERE a.id = ${articleId}`;
  if (a && (a.revision !== input.revision || a.url !== input.url || a.edit_version !== input.edit_version)) throw new GroupingSupersededError("Grouping input changed before it was read");
  if (!a) return { verdict: "skipped" };
  const observedAt = a.published_at ?? a.discovered_at;
  const source = { id: a.source_id, signal_group_id: a.signal_group_id };

  // Manual decisions win over any model decision: a manual membership, or "keep standalone".
  const manual = await manualDecision(sql, articleId);
  if (manual) {
    await markGrouped(articleId, a, { addsValue: true, reason: "人工确认的归属" });
    return { verdict: "manual", factId: manual.factId };
  }
  // publishArticleTx has projected the current material, including an editor's choices and original
  // post copy. Never fill a deliberately empty card summary from the analysis or the body.
  const [an] = await sql<{ input_revision: number; relevance: string | null; title: string; summary: string | null; category: string | null; output: Record<string, any> | null; composite: boolean; selection_candidate: boolean; edited_title: boolean; suppress_original: boolean }[]>`
    SELECT an.input_revision, coalesce(o.fields->>'relevance', an.relevance) AS relevance,
      p.title, p.summary, p.category, p.suppress_original, an.output, p.selection_candidate,
      (o.fields->>'title') IS NOT NULL AS edited_title, ${latestCompositeCondition(sql`${articleId}`)} AS composite
    FROM analyses an JOIN publications p ON p.article_id = an.article_id
    LEFT JOIN editorial_overrides o ON o.article_id = an.article_id
    WHERE an.article_id = ${articleId} ORDER BY an.input_revision DESC, an.id DESC LIMIT 1`;
  if (an && an.input_revision !== a.revision && a.participation_mode === "editorial") {
    throw new GroupingSupersededError("Current material revision is still waiting for analysis");
  }
  const composite = an?.composite === true;
  const unsupported = unsupportedMaterial(an?.output);
  const historical = isHistorical(a);
  const left = composite || unsupported || historical
    ? await sql.begin(async (tx) => { await lockCurrentRevision(tx, articleId, a); return resetAutomatic(tx, articleId); })
    : [];

  const reader = a.participation_mode === "editorial" ? await readerOf(articleId) : null;
  const independent = isIndependentSelectedSource(a.source_id);
  let replaces: CardReplacement | undefined;
  let stage: PassedStage | undefined;
  /**
   * A report about to be shown faces the cards readers already see, before anything is written: a failed
   * call leaves it waiting, not a duplicate out (cards.ts). The cards of its own event line are passed in
   * as `line` once its relation has told where it hangs. About one of them, it joins that card (`into`),
   * whoever it comes from: a product's price, technology or configuration is that card's news whether the
   * party or the press tells it, and the seat rule settles who faces the card. The next stage, it opens a
   * card of its own and the card it moved past retires once this one is shown (`stage`). A statement joins
   * the same party's earlier one. Anything else opens a card, and the value judgement decides whether it
   * is one. An article finds the posts it replaces; a post gives way to its author's article.
   */
  const faceCards = async (selection: SelectionValue, ownFact: number | null = null, verdict?: GroupResult["verdict"], line: CardLine | null = null):
    Promise<{ selection: SelectionValue; into?: CardRow; stage?: CardRow }> => {
    if (!reader || !selection.addsValue) return { selection };
    // The party's own post is the source itself, not a retelling of one: earlier press coverage does not
    // out-vote it, and inside a fact it has joined there is no competition for the card — the seat gives
    // it the card (the most-authority track) even when the press got there first.
    const party: SelectionValue = { addsValue: true, reason: "当事方发布或确认，这是信源本身" };
    if (independent) {
      const echoes = await echoesOnCard(reader, ownFact);
      if (echoes.length) replaces = { ids: echoes.map((echo) => echo.article_id), title: reader.view.title };
    } else {
      const article = await ownArticleOnCard(reader, ownFact);
      if (article) return { selection: { addsValue: false, reason: alreadyOnCard(article.title), ...findings(selection) } };
      const seated = ownFact ? await factCard(ownFact, articleId) : null;
      if (seated) {
        // One ruling for who holds the card: the new report and the seated one go through the same
        // cardHolder the seat itself is settled with. The report takes the card only when
        // it wins there (fuller sources, or the party itself); otherwise it folds into the fact —
        // 更替语义（站长 12-02）：被替换的卡撤出精选，晚到的转述也只留在事实的「另外 N 家报道」里。
        // The report being judged has no fact yet (membership is written after this ruling), so its
        // identity is read off the publications/sources rows alone and the fact's subject comes from
        // the fact it is about to join — an INNER JOIN on its own fact_id would always drop it here.
        const [mine] = await sql<Omit<SeatRow, "holds" | "seat">[]>`
          SELECT ${CANDIDATE_COLUMNS}
          FROM publications p JOIN sources s ON s.id = p.source_id JOIN facts f ON f.id = ${ownFact}
          WHERE p.article_id = ${reader.articleId}`;
        if (mine) {
          const mineRow = { ...mine, fuller_source: mine.fuller_source || selection.fullerSource === true,
            restates_others: mine.restates_others || selection.restatesOthers === true };
          // 同一篇的修订版（same-url）直接替换旧版——版本更新，不是轨道竞争。
          if (verdict === "same-url") {
            replaces = { ids: [seated.article_id], title: reader.view.title };
            return { selection };
          }
          const winner = cardHolder([seated, mineRow]);
          if (winner && winner.article_id === reader.articleId) {
            replaces = { ids: [seated.article_id], title: reader.view.title };
            return { selection };
          }
        }
        return { selection: { addsValue: false, reason: `同一新闻已有卡，本篇无新信源、非当事方，折叠进事实（卡：${seated.article_id}）`, ...findings(selection) } };
      }
    }
    const met = await meetsCard(reader, ownFact, line);
    if (met) {
      if (met.slot === "NEXT_STAGE") return foldsUnder(met.card) ? { selection: independent ? party : selection, stage: met.card } : { selection };
      // Another fact's card is some other report's: new sources may retire it, a retelling may not, whatever
      // brought the report here (a same-url copy included — its exemption is for its own stale copy above).
      if (!independent && foldsUnder(met.card) && selection.fullerSource && !selection.restatesOthers) {
        replaces = { ids: [met.card.article_id], title: reader.view.title };
        // No `into`: the report joins the fact on its own relation below, and the card it out-sources
        // retires once this one is shown. Folding here would mark it a plain candidate of that card.
        return { selection };
      }
      const faced: SelectionValue = independent ? party : { addsValue: false, reason: alreadyOnCard(met.card.title), ...findings(selection) };
      return foldsUnder(met.card) ? { selection: faced, into: met.card } : { selection: faced };
    }
    const stance = await stanceCard(reader, ownFact);
    if (stance && foldsUnder(stance)) {
      return { selection: independent ? party : { addsValue: false, reason: `同一当事方的又一次表态，归进已有的表态卡：${stance.title}`, ...findings(selection) }, into: stance };
    }
    return { selection: independent ? party : selection };
  };

  // History founds no event and adds no heat (isHistorical); a regroup takes it out of any it joined.
  // It comes back at its own date, next to the card that told it when it was news.
  if (historical) {
    const faced = await faceCards({ addsValue: true, reason: "历史资料按原文时间归档" });
    await markGrouped(articleId, a, faced.selection);
    return { verdict: "historical", replaces };
  }

  if (opts.signalOnly || a.participation_mode !== "editorial") return groupSignal(a, source, observedAt, opts.regroup === true);

  // Explicitly insufficient material supplies no event identity. A missing (older) scope is separate.
  if (unsupported) {
    await markGrouped(articleId, a, { addsValue: false, reason: "材料不足以确认当前消息" });
    return { verdict: "standalone" };
  }

  const kept = await currentMembership(articleId);
  // A material revision clears its value decision, but keeps its established membership. Reuse
  // that identity after judging the replacement material below; ordinary repeats and confirmed
  // nulls from before the value check keep their existing value without buying another judgement.
  if (kept && !recheckSelection) {
    // A retry after the commit below failed still owes the article's replacement; the answers are saved.
    if (independent) await faceCards({ addsValue: addedValue !== false, reason: "" }, kept.factId);
    await sql.begin(async (tx) => {
      await lockCurrentRevision(tx, articleId, a);
      await markGrouped(articleId, a, undefined, tx);
      await syncArticleEventCopyTx(tx, articleId);
    });
    return { verdict: "kept", factId: kept.factId, storyId: kept.storyId, replaces };
  }

  const frame = (an?.output?.fact ?? null) as Record<string, any> | null;
  if (!an || an.relevance !== "pass") {
    await markGrouped(articleId, a, { addsValue: false, reason: "未通过内容分析" });
    return { verdict: "standalone" };
  }
  const title = an.title;
  const query: ReportView = {
    title, source: a.source_name, firstParty: a.first_party, at: a.published_at, publicationTime: a.publication_time, summary: an.summary, category: an.category,
    scope: composite ? "composite" : an.output?.scope === "single" ? "single" : "unknown",
    frame: frame ? { subject: frame.subject, action: frame.action, object: frame.object, occurredAt: frame.occurredAt } : null,
  };
  const newTitle = String(an.edited_title ? title : frame?.title || title).slice(0, 60);

  const { sameUrl, referenced } = await relatedPosts(a);
  // The URL settles identity, but an unseen fact still needs its first reading-value decision.
  const selectedSameUrl = sameUrl && !composite && !kept && (await candidateViews([{
    factId: sameUrl.fact_id, storyId: sameUrl.story_id, factTitle: sameUrl.fact_title, score: 1,
  }]))[0]?.selected === true;
  const text = reportText(title, an.summary);
  // Every fact recalled at the recall floor keeps its place in front of the reading context, as before; only
  // the more similar ones are judged. One left out here must not return as coverage the report is measured against.
  const views = await candidateViews(selectedSameUrl ? [] : await recallFacts(articleId,
    text, RECALL_MIN_COSINE, RECALL_TOP_FACTS, [...referenced, ...(sameUrl ? [sameUrl] : [])],
    composite || kept || sameUrl ? undefined : { title, floor: CANDIDATE_MIN_COSINE }));
  // A revision keeps its fact, and that fact's selected report is what lets the revision take its card. The
  // facts its own address and the posts it answers point at are asked whatever their similarity.
  const always = [...(kept ? [kept.factId] : []), ...[...referenced, ...(sameUrl ? [sameUrl] : [])].map((r) => r.fact_id)];
  const judged = judgedCandidates(views, CANDIDATE_MIN_COSINE, always);
  const compare = compareOccurrence(query);
  const evidence = new Map(judged.map(c => [c.factId, composite || kept || sameUrl ? undefined : compare(c.report)]));
  // A report outside the selection only counts toward an event, so it is asked about the most similar of these.
  // Candidate status includes editorial overrides. Admission and the seat are settled after grouping.
  // A composite needs all candidates because the mentions are its entire contribution.
  const leaders = composite || an.selection_candidate ? judged : leadingCandidates(judged, UNSELECTED_TOP_CANDIDATES, always);
  // Reserve a place for corroborated matches without raising the batch size or changing the cosine.
  const cands = [...leaders];
  const close = judged.find(c => c.headline);
  // Conflicting milestones must not prime the judge, even when already in the leaders.
  if (close && evidence.get(close.factId) === "different") delete close.headline;
  if (close?.headline && !cands.includes(close)) {
    const slot = cands.findLastIndex(c => !always.includes(c.factId) && !evidence.get(c.factId));
    if (slot >= 0) cands[slot] = close;
  }
  for (const candidate of judged) {
    if (evidence.get(candidate.factId) !== "same" || cands.includes(candidate)) continue;
    const replace = cands.filter(c => !always.includes(c.factId) && evidence.get(c.factId) !== "same")
      .sort((a, b) => a.score - b.score)[0];
    if (replace) cands[cands.indexOf(replace)] = candidate;
  }
  const reading = selectedSameUrl ? [] : await recallSelectedBackground(articleId, text, RECALL_MIN_COSINE, views.map((c) => c.factId));
  let verdicts = new Map<number, Verdict>();
  let selection = NO_SELECTED_COVERAGE;
  const receipts: number[] = [];
  if (cands.length || reading.length) {
    const judged = await judgeBatch(articleId, { ...query, sourceText: an.suppress_original ? null : a.body_text }, cands, reading);
    verdicts = judged.verdicts;
    selection = judged.selection;
    receipts.push(judged.receiptId);
  }
  if (composite) {
    selection = (await faceCards(selection)).selection;
    // Use the existing batch judgement only to find mentions. Even a mistaken SAME_OCCURRENCE
    // answer cannot give a composite a primary/report membership or trigger consolidation.
    const receiptId = receipts[0] ?? null;
    const late = await sql.begin(async (tx) => {
      await lockCurrentRevision(tx, articleId, a);
      const manual = await manualDecision(tx, articleId);
      if (manual) {
        if (receiptId !== null) await completeReceipt(tx, receiptId);
        return manual;
      }
      for (const c of cands) {
        const v = verdicts.get(c.factId);
        if (v && v.relation !== "UNRELATED" && v.confidence >= TIE_MIN_CONFIDENCE) {
          await tx`INSERT INTO fact_articles (fact_id, article_id, role, created_at) VALUES (${c.factId}, ${articleId}, 'mention', ${observedAt})
                   ON CONFLICT (fact_id, article_id) DO NOTHING`;
        }
      }
      await recordDecision(tx, articleId, null, null, "roundup", cands.map((c) => ({ id: c.factId, score: c.score, ...verdicts.get(c.factId) })), receiptId);
      await markGrouped(articleId, a, selection, tx);
      if (receiptId !== null) await completeReceipt(tx, receiptId);
      return null;
    });
    // A newly identified composite may have supplied an older digest. Rebuild its former stories
    // from their remaining reports, without redirecting an emptied story into an unrelated one.
    for (const id of left) await enqueue(QUEUES.digest, { storyId: id }, { singletonKey: `story:${id}` });
    return late ? { verdict: "manual", factId: late.factId } : { verdict: "roundup", replaces };
  }
  if (kept) {
    // A sibling already selected for this same fact still permits representative replacement. Of the judge's
    // findings only the retelling one is carried — what the membership row holds and what it says now
    // (判过一次就保留) — since that is the one the seat settles by with certainty: a fuller-source claim
    // read here would let a late Weibo revision win the card and still fold when the seats are settled,
    // its fact left without one. It counts whether or not the revision recalled its own fact.
    const restates = kept.restates || selection.restatesOthers === true;
    selection = !selection.noIndependentFinding && cands.some((c) => c.factId === kept.factId && c.selected)
      ? { addsValue: true, reason: "同一新闻的代表报道候选" }
      : { addsValue: selection.addsValue, reason: selection.reason };
    if (restates) selection = { ...selection, restatesOthers: true };
    // A revision keeps its fact, so it does not fold: it faces the cards again and can only stay out.
    selection = (await faceCards(selection, kept.factId)).selection;
    const late = await sql.begin(async tx => {
      await lockCurrentRevision(tx, articleId, a);
      const manual = await manualDecision(tx, articleId);
      await markGrouped(articleId, a, manual ? { addsValue: true, reason: "人工确认的归属" } : selection, tx);
      if (!manual) {
        await recordDecision(tx, articleId, kept.factId, kept.storyId, "kept",
          cands.map((c) => ({ id: c.factId, score: c.score, ...verdicts.get(c.factId) })), receipts[0] ?? null);
        // What this judgement found about the report's sources is added to the membership row, so the seat
        // is settled by what the ruling read. By article, not by fact: the row may have moved to another
        // fact while the model was answering (a story merge, an editor's placement).
        if (selection.restatesOthers) await tx`UPDATE fact_articles SET restates_others = true
          WHERE article_id = ${articleId} AND role IN ('primary', 'report')`;
      }
      await syncArticleEventCopyTx(tx, articleId);
      for (const receiptId of receipts) await completeReceipt(tx, receiptId);
      return manual;
    });
    return late ? { verdict: "manual", factId: late.factId } : { verdict: "kept", factId: kept.factId, storyId: kept.storyId, replaces };
  }
  let verdict: GroupResult["verdict"] = "new-story";
  let factId: number | null = null;
  let storyId: number | null = null;

  if (sameUrl) {
    verdict = "same-url";
    factId = sameUrl.fact_id;
    storyId = sameUrl.story_id;
  } else {
    if (cands.length) {
      const matches = sameOccurrence(cands, verdicts).filter(c => evidence.get(c.factId) !== "different");
      const supported = (c: CandidateView) => evidence.get(c.factId) === "same" && verdicts.get(c.factId)!.confidence >= TIE_MIN_CONFIDENCE;
      for (const pick of matches.sort((a, b) => Number(supported(b)) - Number(supported(a)))) {
        if (supported(pick) || pick.score >= CONFIRM_BELOW_COSINE) {
          factId = pick.factId;
          break;
        }
        const review = await confirmMerge(articleId, query, pick);
        receipts.push(review.receiptId);
        if (review.relation === "SAME_OCCURRENCE") {
          factId = pick.factId;
          break;
        }
        if (review.relation === "SAME_STORY" && pick.storyRoot) {
          storyId = pick.storyId;
          break;
        }
      }
      if (factId) {
        verdict = "same-fact";
        storyId = cands.find((c) => c.factId === factId)!.storyId;
      } else if (storyId) {
        verdict = "new-fact-in-story";
      } else {
        const dev = storyForDevelopment(cands, verdicts);
        if (dev) {
          verdict = "new-fact-in-story";
          storyId = dev.storyId;
        }
      }
    }
  }

  const decisionCandidates: DecisionCandidate[] = cands.map((c) => ({
    headline: c.headline && {
      rank: c.headline.rank,
      promoted: c.headline.promoted || (!leaders.includes(c) && evidence.get(c.factId) !== "same"),
      shown: !!headlineClue(c), joined: false,
    },
    evidence: evidence.get(c.factId),
    id: c.factId, score: Math.round(c.score * 1000) / 1000, relation: verdicts.get(c.factId)?.relation, confidence: verdicts.get(c.factId)?.confidence,
  }));
  if (sameUrl) decisionCandidates.push({ id: sameUrl.fact_id, score: 1, relation: "SAME_OCCURRENCE", confidence: 1 });
  // Only a fact already shown in selected has a representative slot to replace. A duplicate of
  // an unselected fact must retain the value judgement, including a prior low-increment rejection.
  if (!selection.noIndependentFinding && (verdict === "same-fact" || verdict === "same-url") && (selectedSameUrl || cands.some(c => c.factId === factId && c.selected))) {
    // The judge's fuller-source finding survives: it decides below whether the new report takes the card, and
    // so does a finding that it restates others.
    // A same-url report is the same story's own revision — it always may take the card from the stale copy.
    selection = { addsValue: true, reason: "同一新闻的代表报道候选", ...findings(selection),
      ...(selection.fullerSource || verdict === "same-url" ? { fullerSource: true } : {}) };
  }

  // About to open a card: the news may already be on one, whatever the candidates above were called.
  // The fact it joined then holds that same news: one happening that grew two facts. Merged before
  // this report's own decision, so a failed merge leaves the report waiting and its retry finds it.
  let absorbed: GroupResult["absorbed"];
  // The cards of its own line: the story it joins or develops, and that story's product.
  const line: CardLine | null = storyId === null ? null
    : { storyId, productKey: (await sql<{ product_key: string | null }[]>`SELECT product_key FROM stories WHERE id = ${storyId}`)[0]?.product_key ?? null };
  const faced = await faceCards(selection, factId, verdict, line);
  // A different report can hold the seat. It cannot reintroduce a fact ruled out by its primary.
  if (faced.into?.fact_id && evidence.get(faced.into.fact_id) === "different") {
    delete faced.into;
    faced.selection = selection;
  }
  // 下一阶段：本篇开自己的卡；上一阶段那张卡里的精选报道在本篇公开的同一笔事务里撤出（publishGroupingTx）。
  if (faced.stage && foldsUnder(faced.stage)) stage = { fact: faced.stage.fact_id, title: reader!.view.title };
  if (faced.into && foldsUnder(faced.into)) {
    const card = faced.into;
    if (factId) {
      const from: number = factId;
      const merged = await mergeFactInto(from, card.fact_id, `同一条新闻，并入读者已看到的卡片（报道 ${articleId}）`, "grouping",
        { articleId, verify: tx => lockCurrentRevision(tx, articleId, input) });
      absorbed = merged && { from, moved: merged.moved };
    }
    factId = card.fact_id;
    storyId = card.story_id;
    verdict = "same-card";
    // A report judged a retelling joins the card's fact and stays out of 精选, as one folded under its own
    // fact's card does: a candidate here is still settled by the seat rule, which folds an ordinary Weibo
    // card under any press report of its fact (站长 2026-12-02：转述他人信源的永远不换卡).
    selection = selection.restatesOthers ? faced.selection : { addsValue: true, reason: "同一新闻的代表报道候选", ...findings(selection) };
    decisionCandidates.push({ id: card.fact_id, score: Math.round(card.score * 1000) / 1000, relation: "SAME_OCCURRENCE", confidence: 1 });
  } else selection = faced.selection;

  // Written under the article's row lock after reading the manual state again: a detach or other
  // manual decision made while the model was answering wins (detachFromFact takes the same lock).
  const addsFactToStory = verdict === "new-fact-in-story";
  const written = await sql.begin(async (tx) => {
    if (addsFactToStory && (replaces || stage)) {
      // Take all article locks before the story lock, in the same order as a story merge.
      const ids = [articleId, ...await retiredBy(tx, replaces, stage)];
      await tx`SELECT id FROM articles WHERE id = ANY(${ids}) ORDER BY id FOR UPDATE`;
    }
    await lockCurrentRevision(tx, articleId, a);
    const late = await manualDecision(tx, articleId);
    if (late) {
      await markGrouped(articleId, a, { addsValue: true, reason: "人工确认的归属" }, tx);
      for (const id of receipts) await completeReceipt(tx, id);
      return { manual: late, factId: null, storyId: null };
    }
    if (storyId !== null) {
      const [current] = await tx`SELECT id FROM stories WHERE id = ${storyId} AND merged_into IS NULL FOR UPDATE`;
      if (!current) throw new Error("Grouping target changed; retry against the current story");
      // 一条事件线三天里最多三张卡，任何来源都算。给这条线送去新卡的才数：新事实，或给一个还没有卡的事实送去第一张
      // （这样的卡是事后才出现的，以前不计数）；并进已有卡的不数。本篇若让上一阶段的卡过期，那张不再占位。
      const stageFact = stage?.fact ?? null;
      const held = factId === null ? null : (await tx`SELECT 1 FROM publications WHERE fact_id = ${factId} AND selected AND visibility = 'public' AND seat LIMIT 1`)[0];
      if (!held) {
        const [seats] = await tx<{ n: number }[]>`
          SELECT count(DISTINCT fact_id)::int AS n FROM publications
          WHERE story_id = ${storyId} AND fact_id IS DISTINCT FROM ${stageFact}::bigint AND selected AND visibility = 'public' AND seat
            AND timeline_at > now() - make_interval(hours => ${STORY_CARD_HOURS})`;
        if (seats!.n >= MAX_STORY_SELECTED_FACTS) {
          selection = { addsValue: false, reason: `该事件 72 小时内已有 ${seats!.n} 张卡，本篇不另开卡，进事实的报道列表` };
        }
      }
    }
    const story = storyId ?? (await createStory(tx, newTitle, observedAt));
    const fact = factId ?? (await createFact(tx, story, newTitle, frame, observedAt));
    const [hasPrimary] = await tx<{ n: number }[]>`SELECT count(*) AS n FROM fact_articles WHERE fact_id = ${fact} AND role = 'primary'`;
    const role = a.first_party && Number(hasPrimary?.n ?? 0) === 0 ? "primary" : "report";
    const suppressEvidence = an.suppress_original;
    const evidence = suppressEvidence
      ? null
      : [frame?.evidence, ...(Array.isArray(frame?.conditions) ? frame.conditions.map((c: { quote?: string }) => c.quote) : [])].filter((x): x is string => typeof x === "string" && !!x).join("\n") || null;
    // The fuller-source finding outlives the decision: the fact's representative is read again whenever
    // the fact changes (a card retired, a later report), and this report must keep its claim.
    const joined = verdict === "same-fact" || verdict === "same-url" || verdict === "same-card";
    const fuller = joined && selection.fullerSource === true, restates = joined && selection.restatesOthers === true;
    await tx`INSERT INTO fact_articles (fact_id, article_id, role, evidence, fuller_source, restates_others, created_at)
      VALUES (${fact}, ${articleId}, ${role}, ${evidence}, ${fuller}, ${restates}, ${observedAt})
      ON CONFLICT (fact_id, article_id) DO UPDATE SET fuller_source = fact_articles.fuller_source OR EXCLUDED.fuller_source,
        restates_others = fact_articles.restates_others OR EXCLUDED.restates_others`;
    await recordSignal(tx, story, articleId, source, "editorial", observedAt);
    // A later fact.merge rewrites the decision target but leaves the candidate snapshot intact.
    for (const c of decisionCandidates) if (c.headline) c.headline.joined = joined && c.id === fact;
    await recordDecision(tx, articleId, fact, story, verdict, decisionCandidates, receipts[0] ?? null);
    await markGrouped(articleId, a, selection, tx);
    for (const id of receipts) await completeReceipt(tx, id);
    // The next grouping under this story's lock must see the seat this decision actually took.
    const retired = addsFactToStory ? await publishGroupingTx(tx, articleId, replaces, stage) : undefined;
    return { manual: null, factId: fact, storyId: story, retired };
  });
  if (written.manual) return { verdict: "manual", factId: written.manual.factId };
  // 一条发展线在开新阶段时当场结清：这张阶段卡之外、这条线上没比过的卡（上一阶段的预热卡）由 events.cards
  // 立刻读一遍并撤出，而不是等到下个 :27。
  const settleLines = stage && line ? [`story:${line.storyId}`, ...(line.productKey ? [`product:${line.productKey}`] : [])] : undefined;
  const result: GroupResult & { replaces?: CardReplacement; stage?: PassedStage; settleLines?: string[] } = { verdict, factId: written.factId!, storyId: written.storyId!, replaces, stage, ...(settleLines ? { settleLines } : {}), ...(absorbed === undefined ? {} : { absorbed }) };
  if (written.retired) result.retired = written.retired;

  // Other stories this report is firmly tied to: one story may have grown two roots. Best effort:
  // the report's own decision is written; a failed comparison is reported in the job's result.
  const tied = new Set<number>([written.storyId!]);
  const bridgeFactIds = new Set<number>([written.factId!]);
  for (const c of cands) if (firmlyTied(verdicts.get(c.factId)?.relation, verdicts.get(c.factId)?.confidence)) {
    tied.add(c.storyId);
    bridgeFactIds.add(c.factId);
  }
  if (tied.size > 1) {
    try {
      result.consolidated = await consolidate([...tied], { bridgeFactIds: [...bridgeFactIds] });
      result.storyId = (await liveStory(written.storyId!)) ?? written.storyId!;
    } catch (error) {
      result.consolidationError = String(error).slice(0, 300);
    }
  }
  const redirected = await redirectEmptiedStories(articleId, result.storyId!);
  if (redirected.length) result.redirected = redirected;
  // Discussion posts that reply to or quote this post and came first now have its story, whichever
  // fact it joined (the posts waiting on an original wake when the original arrives).
  if (a.x_post?.tweetId) {
    try {
      result.reclaimed = await reclaimWaiting(a.x_post.tweetId);
    } catch (error) {
      result.reclaimError = String(error).slice(0, 300);
    }
  }
  // The fact, new or not, may now be what earlier discussion posts were about in other words.
  await rematch(result, articleId, reportText(title, an.summary), written.factId!, SIGNAL_MIN_COSINE);
  return result;
}

/** How long a discussion post waits for the post it replies to or quotes. */
const WAIT_HOURS = 48;

/** Discussion posts attached to no story now: no heat evidence, latest decision found nothing (a post a person placed or detached is left alone). */
const unattachedSignal = sql`
  s.participation_mode = 'hot_signal' AND a.processing_state = 'skipped' AND ${newsCondition}
  AND NOT EXISTS (SELECT 1 FROM story_signals ss WHERE ss.article_id = a.id)
  AND coalesce((SELECT d.verdict FROM grouping_decisions d WHERE d.article_id = a.id ORDER BY d.id DESC LIMIT 1), 'signal-unmatched') = 'signal-unmatched'
  AND NOT EXISTS (SELECT 1 FROM grouping_overrides o WHERE o.article_id = a.id)`;

/**
 * The facts the judge already answered for while leaving discussion post `article` unattached: it is
 * not asked about them again (an attachment it made stays open to an editor's regroup).
 */
const answeredFacts = (article: ReturnType<typeof sql>) => sql`ARRAY(
  SELECT (c->>'id')::bigint FROM grouping_decisions j CROSS JOIN LATERAL jsonb_array_elements(j.candidates) c
  WHERE j.article_id = ${article} AND j.verdict = 'signal-unmatched')`;

/**
 * A reaction often comes before the post it quotes is collected (Dan Shipper's "SONNET 5.5 IS OUT!"
 * a minute before Anthropic's post). When the original joins a fact, the recent unattached posts that
 * reply to or quote it are grouped again; groupSignal then attaches them through the reference.
 */
async function reclaimWaiting(tweetId: string): Promise<number> {
  const posts = await sql<{ id: string }[]>`
    SELECT a.id FROM articles a JOIN sources s ON s.id = a.source_id
    WHERE a.discovered_at > now() - make_interval(hours => ${WAIT_HOURS}) AND ${unattachedSignal}
      AND (a.x_post->>'replyTo' = ${tweetId} OR substring(a.x_post->'quoted'->>'url' from '/status/([0-9]+)') = ${tweetId})`;
  for (const p of posts) await enqueue(QUEUES.group, { articleId: p.id, signalOnly: true }, { singletonKey: p.id, priority: groupingPriority({ signal: true, historical: false }) });
  return posts.length;
}

/**
 * Discussion posts often come before what ties them to a fact: the first report (Techmeme, reactions),
 * or a report or post that puts the news in their words. Whenever a fact gains evidence (a report
 * founds or joins it, a post attaches to it), the unattached posts of the last two days are grouped
 * again, each judged the usual way against all candidates. A post the judge
 * already answered for this fact is left as it is.
 */
async function rematchSignals(articleId: string, queryText: string, factId: number, minScore: number): Promise<number> {
  if (!embeddingsAvailable()) return 0;
  const mine = (await vectorsFor([{ id: articleId, text: queryText }])).get(articleId);
  if (!mine) return 0;
  const posts = await sql<{ id: string; title: string; body_text: string | null }[]>`
    SELECT a.id, a.title, left(a.body_text, 300) AS body_text FROM articles a JOIN sources s ON s.id = a.source_id
    WHERE a.discovered_at > now() - make_interval(hours => ${SIGNAL_LOOKBACK_HOURS})
      AND coalesce(a.published_at, a.discovered_at) > now() - make_interval(hours => ${SIGNAL_LOOKBACK_HOURS}) AND ${unattachedSignal}
      AND NOT ${factId}::bigint = ANY(${answeredFacts(sql`a.id`)})`;
  const vectors = await vectorsFor(posts.map((p) => ({ id: p.id, text: signalText(p) })));
  let close = 0;
  for (const p of posts) {
    const v = vectors.get(p.id);
    if (!v || cosine32(mine, v) < minScore) continue;
    // A post still waiting in the queue keeps that job (same key): it will meet the new evidence anyway.
    await enqueue(QUEUES.group, { articleId: p.id, signalOnly: true }, { singletonKey: p.id, priority: groupingPriority({ signal: true, historical: false }) });
    close += 1;
  }
  return close;
}

/** Best effort: the decision that brought the evidence is written; a failed look is reported in the job's result. */
async function rematch(result: GroupResult, articleId: string, text: string, factId: number, minScore: number): Promise<void> {
  try {
    result.rematched = await rematchSignals(articleId, text, factId, minScore);
  } catch (error) {
    result.rematchError = String(error).slice(0, 300);
  }
}

/**
 * Discussion evidence (hot_signal sources): the post the item replies to or quotes decides first;
 * otherwise clear candidates, recalled by reports and by the posts already attached, are judged, and a
 * nearly identical report attaches without a call.
 */
async function groupSignal(a: ArticleRow, source: { id: string; signal_group_id: string | null }, observedAt: Date, regroup: boolean): Promise<GroupResult> {
  const text = signalText(a);
  // Discussion evidence obeys the same article lock and last-minute manual check as reports. The
  // evidence and decision commit together, and the decision replaces the post's earlier evidence.
  // Finding nothing only withdraws evidence from a story recall can still reach: once a story's
  // reports have left the recall window, a late re-evaluation cannot meet it again.
  const write = async (target: { factId: number; storyId: number } | null, verdict: "signal" | "signal-native" | "signal-unmatched", candidates: DecisionCandidate[], receiptId: number | null = null): Promise<GroupResult> => {
    const result: GroupResult = await sql.begin(async (tx) => {
      await lockCurrentRevision(tx, a.id, a);
      const manual = await manualDecision(tx, a.id);
      if (!manual) {
        await tx`DELETE FROM story_signals ss WHERE ss.article_id = ${a.id} AND (${target !== null} OR EXISTS (
                   SELECT 1 FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN articles r ON r.id = fa.article_id
                   WHERE f.story_id = ss.story_id AND fa.role IN ('primary', 'report') AND ${groupingEvidenceCondition(sql`r.id`)}
                     AND r.discovered_at > now() - make_interval(days => ${RECALL_DAYS})))`;
        if (target) await recordSignal(tx, target.storyId, a.id, source, "signal", observedAt);
        await recordDecision(tx, a.id, target?.factId ?? null, target?.storyId ?? null, verdict, candidates, receiptId);
      }
      if (receiptId !== null) await completeReceipt(tx, receiptId);
      return manual ? { verdict: "manual", factId: manual.factId } : { verdict, ...(target ? { storyId: target.storyId } : {}) };
    });
    // The posts that came first and say what this one says may now be about its fact too.
    if (target && result.verdict !== "manual") await rematch(result, a.id, text, target.factId, SIGNAL_PEER_MIN_COSINE);
    return result;
  };
  const { referenced } = await relatedPosts(a);
  if (referenced.length) {
    const target = referenced[0]!;
    return write({ factId: target.fact_id, storyId: target.story_id }, "signal-native", [{ id: target.fact_id, score: 1, relation: "SAME_STORY", confidence: 1 }]);
  }
  // Without embeddings nothing was compared: the earlier evidence stands.
  if (!embeddingsAvailable()) return { verdict: "signal-unmatched" };
  const asCandidates = (recalled: Recalled[], verdicts?: Map<number, Verdict>): DecisionCandidate[] =>
    recalled.map((r) => ({ id: r.factId, score: Math.round(r.score * 1000) / 1000, relation: verdicts?.get(r.factId)?.relation, confidence: verdicts?.get(r.factId)?.confidence }));
  // The facts of the story the post counts for are judged again: an earlier "no" to one of them must
  // not withdraw an attachment made since.
  const answered = new Set(regroup ? [] : (await sql<{ id: number }[]>`
    SELECT unnest(${answeredFacts(sql`${a.id}`)}) AS id
    EXCEPT SELECT f.id FROM facts f JOIN story_signals ss ON ss.story_id = f.story_id WHERE ss.article_id = ${a.id}`).map((r) => r.id));
  const open = (recalled: Recalled[]) => recalled.filter((r) => !answered.has(r.factId));
  const byReports = open(await recallFacts(a.id, text, SIGNAL_MIN_COSINE, Infinity));
  if (byReports[0] && byReports[0].score >= SIGNAL_AUTO_COSINE) {
    return write(byReports[0], "signal", asCandidates(byReports.slice(0, SIGNAL_TOP_FACTS)));
  }
  const byPosts = open(await recallFactsByPosts(a.id, text, SIGNAL_PEER_MIN_COSINE, SIGNAL_LOOKBACK_HOURS));
  const recalled = bestPerFact([...byReports, ...byPosts], SIGNAL_TOP_FACTS);
  if (recalled.length === 0) {
    // Recorded, so a post that found nothing is told apart from one never decided.
    return write(null, "signal-unmatched", []);
  }
  const cands = await candidateViews(recalled);
  if (cands.length === 0) return write(null, "signal-unmatched", []);
  const query: ReportView = { title: a.title, source: a.source_name, firstParty: false, at: a.published_at, publicationTime: a.publication_time, summary: a.body_text?.slice(0, 300) ?? null };
  const { verdicts, receiptId } = await judgeSignal(a.id, query, cands);
  const target = signalTarget(cands, verdicts);
  return write(target, target ? "signal" : "signal-unmatched", asCandidates(recalled, verdicts), receiptId);
}
