import { currencyCopy, needsOfferReview, offerScope, offerDeadlines } from "@aihot/industry/quantity-evidence";
import { describePublicationTime } from "../sources/dates.ts";
import { complaintContext, prepareComplaint } from "./complaints.ts";
import { priceCopy } from "@aihot/industry/price-copy";
// analyzeArticle: the judging and writing steps, each with its own prompt from the industry pack
// (industry/prompts/):
// Without material (only a title) or a displayable original post, the item waits for a new material
// revision before any step.
//   1. prefilter: does the material belong to this industry at all (wide recall). Only BLOCK stops an
//      item; a BLOCK on an original post without text counts as UNKNOWN;
//   2. score: a score against the source's threshold (tier and class, industry/selection.ts) nominates a candidate,
//      a second one near either line it decides and their mean then;
//   3. structure: category, tags, subjects and the current news fact, beside scoring;
//   4. writing, once the structure is in: the Chinese title, summary and reason by the content
//      understanding for selected and near-selected items, by the cheaper title/summary prompts for the rest;
//      copy that uses a word the site keeps from readers (industry/wording.ts) goes back once to change only those.
// Material with only a title or a feed summary has its article page fetched before it is judged.
import { z } from "zod";
import { CATEGORY_KEYS } from "@aihot/contracts/taxonomy";
import { CATEGORIES } from "@aihot/industry/taxonomy";
import { reportFocus } from "@aihot/industry/report-focus";
import { authorityClass, excludeAutoSelection, SCORE_EXCLUSION, SELECTION } from "@aihot/industry/selection";
import { ITEM_COPY } from "@aihot/site";
import { sql } from "../db.ts";
import { editorialPolicy } from "../modules.ts";
import { chatJson, MODELS, type ContentPart } from "../providers/llm.ts";
import { completeReceipt, failedReceiptId, failureKind, providerContentRefused } from "../providers/receipts.ts";
import { collapseWhitespace } from "../lib/text.ts";
import { shortHash } from "../lib/ids.ts";
import { modelFor, modelRoute, modelSupportsVision } from "./models.ts";
import { buildMaterial, firstImagePart, loadAnalyzeInput, loadArticleImageParts, type AnalyzeInputArticle } from "./input.ts";
import { pageFetchable } from "../content/extract.ts";
import { syncArticleEventCopyTx } from "../events/group.ts";
import { shutdownSignal } from "../jobs/queue.ts";
import {
  buildArticlePrompt, buildLongTweetPrompt, buildShortTweetPrompt, finalizeCopy, isShortTweetInput, looksZh, MAX_BODY_CHARS, missingEvidence,
  needsShortTweetTranslation, parseTranslateOutput, PREFILTER_SYSTEM, prefilterUser, translateInputOf, UNDERSTAND_SYSTEM, understandUser,
  type IdentityGuard,
} from "./writing.ts";
import { CATEGORY_GUIDE, CATEGORY_TAGS, ENTITIES, ENTITY_TAGS, ITEM_TYPES, normalizeTags, TOPIC_TAGS } from "./vocabulary.ts";
import { promptText, promptVersion } from "./prompts.ts";
import { originalPostCopy } from "../content/posts.ts";
import { wordingProblems } from "./wording.ts";
import { detailFactsHash, verifiedDetailFacts, reviewLines, reviewedDetails } from "./detail-facts.ts";

export { buildMaterial, loadAnalyzeInput, type AnalyzeInputArticle };

export const PROMPT_VERSIONS = {
  prefilter: promptVersion("prefilter"),
  score: promptVersion("selection-score"),
  understand: promptVersion("understand"),
  summarize: promptVersion("summarize-article", "summarize-article-empty", "summarize-short-post", "summarize-short-post-quoted", "summarize-long-post", "summarize-long-post-quoted", "identity-context"),
  structure: promptVersion("structure"),
  details: promptVersion("verify-details"),
  wording: promptVersion("mend-wording"),
} as const;
/** Every step's prompt, as stored on each judgement. */
export const SELECTION_PROMPT_VERSION = [PROMPT_VERSIONS.prefilter, PROMPT_VERSIONS.score].join("+");
export const ANALYZE_PROMPT_VERSION = Object.values(PROMPT_VERSIONS).join("+");

// Scoring

/**
 * The threshold on the mean score for a source (industry/selection.ts): its tier's, raised to its
 * class's floor; a class never lowers it. Selected when the mean reaches it. Tiers without a
 * threshold are not scored for 精选.
 */
export function selectionThreshold(source: { tier: string; selectionClass?: string | null }): number | null {
  const tier = SELECTION.thresholds[source.tier];
  if (tier === undefined) return null;
  return Math.max(tier, (source.selectionClass && SELECTION.classes[source.selectionClass]?.threshold) || 0);
}

/** Unselected items above this mean are written like selected ones. */
export const UNDERSTAND_FLOOR = SELECTION.understandFloor;

/** Whether the article is of the group still scored twice wherever its first score lands (industry/selection.ts). */
export function inScoreControl(articleId: string): boolean {
  return parseInt(shortHash(articleId, 8), 16) % SELECTION.resampleControl === 0;
}

/**
 * Whether the first score needs a second one. A score decides against two lines: the source's threshold
 * selects, the understand floor chooses the writing step. Clear of both by more than the pack's margin
 * it decides alone; within it, a second, independent score follows and the mean decides (the same score
 * twice in a row varies by several points, and nearly all of the decisions the mean changes lie there).
 * The control group is scored twice regardless, so that stays measurable on live traffic.
 */
export function secondScoreNeeded(first: number, threshold: number, articleId: string): boolean {
  return Math.abs(first - threshold) <= SELECTION.resampleMargin || Math.abs(first - UNDERSTAND_FLOOR) <= SELECTION.resampleMargin
    || inScoreControl(articleId);
}

/** Call parameters of the score step, unless the model sets its own (the site's preset, `scoreCall`). */
const scoreCall = (model: string) => MODELS[model]?.scoreCall ?? { temperature: 0.2, maxTokens: 1024, timeoutMs: 120_000 };

/** The score prompt: the industry's taste (industry/prompts/selection-score.md). */
export const SCORE_SYSTEM = promptText("selection-score");

export const ScoreSchema = z.object({
  attentionScore: z.union([z.number(), z.string().trim().regex(/^\d+(?:\.0+)?$/).transform(Number)])
    .pipe(z.number().int().min(0).max(100)),
  exclusion: z.literal(SCORE_EXCLUSION).optional(),
});

const SCORE_TIME = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
});

/** The score input's time: Beijing time, ISO 8601 with +08:00 (the form the prompt was tuned on). */
export function scoreInputTime(at: Date): string {
  const ms = at.getTime() % 1000;
  return `${SCORE_TIME.format(at).replace(" ", "T")}${ms ? `.${String(ms).padStart(3, "0")}` : ""}+08:00`;
}

/**
 * The score input: account class without a source name, the publication time, the
 * original title (items are scored before any Chinese copy exists) and the whole body.
 */
export function buildScoreInput(a: AnalyzeInputArticle): string {
  let body: string;
  if (a.xPost) {
    const quoted = a.xPost.quoted?.text ? `\n\n[引用 ${a.xPost.quoted.handle ? `@${a.xPost.quoted.handle}` : "原推文"}]：${a.xPost.quoted.text}` : "";
    body = `${String(a.xPost.text ?? "").trim()}${quoted}`.trim();
  } else {
    body = (a.bodyText ?? a.excerpt ?? "").trim();
  }
  if (!body) body = a.title;
  const at = a.publishedAt;
  return [
    "请按系统规则评估以下单篇材料所代表的事件。严格按系统规定输出分数及适用的例外标记。",
    `【发布时间（北京时间）】\n${at ? a.publicationTime === undefined || a.publicationTime?.includes("T") ? scoreInputTime(at) : describePublicationTime(at, a.publicationTime) : "未知（收录时间不代表发布时间）"}`,
    `【账号类别】\n${authorityClass(a.source)}`,
    `【标题】\n${a.title.trim()}`,
    `【完整正文】\n${body.length > MAX_BODY_CHARS ? body.slice(0, MAX_BODY_CHARS) : body}`,
    ...(a.scoreContext ? [a.scoreContext] : []),
  ].join("\n\n");
}

// Step outputs

const PrefilterSchema = z.object({
  label: z.preprocess((v) => String(v ?? "").trim().toUpperCase(), z.enum(["PASS", "BLOCK", "UNKNOWN"])),
  reason: z.string().max(200).catch(""),
});

const FactSchema = z
  .object({
    title: z.string().max(80),
    subject: z.string().max(80).nullable().optional(),
    action: z.string().max(80).nullable().optional(),
    object: z.string().max(160).nullable().optional(),
    occurredAt: z.string().nullable().optional(),
    evidence: z.string().trim().max(600).nullable().catch(null),
    conditions: z.array(z.object({
      // Older reusable receipts may also contain a paraphrase. New extraction only copies evidence.
      text: z.string().trim().min(1).max(200).optional().catch(undefined),
      quote: z.string().trim().min(1).max(400),
    }).nullable().catch(null)).catch([]),
  })
  .nullable();

export const StructureSchema = z.object({
  scope: z.enum(["single", "composite", "unknown"]),
  scopeQuotes: z.array(z.string().trim().min(4).max(80)).length(2).optional().catch(undefined),
  category: z.enum(CATEGORY_KEYS).nullable().catch(null),
  tags: z.array(z.string()).max(12).catch([]),
  subjects: z.array(z.string()).max(6).catch([]),
  fact: FactSchema,
});

export const DETAIL_SYSTEM = promptText("verify-details");
const anchor = z.string().trim().min(2).max(36);
const ReviewedSchema = z.object({ facts: z.array(z.object({
  first: z.number().int(), last: z.number().int(), complete: z.boolean(),
  anchors: z.array(z.tuple([anchor, anchor])).min(2).max(8),
  text: z.string().trim().min(8).max(56).catch(""),
  alternate: z.string().trim().min(8).max(56).optional().catch(undefined),
  clause: z.string().trim().min(8).max(360).optional().catch(undefined),
}).nullable().catch(null)).max(5).catch([]) });

const DetailSchema = z.array(z.object({
  text: z.string().trim().min(8).max(56),
  alternate: z.string().trim().min(8).max(56).optional().catch(undefined),
  quote: z.string().trim().min(8).max(240),
}).nullable().catch(null)).catch([]);

const UnderstandSchema = z.object({
  itemType: z.enum(ITEM_TYPES),
  authorRole: z.enum(["principal", "observer", "relayer"]).catch("relayer"),
  // The understanding prompt asks for tags; the public ones come from the structure step.
  tags: z.array(z.string()).max(12).catch([]),
  editorialJudgment: z.string().max(400).catch(""),
  titleZh: z.string().trim().min(1).max(200),
  summaryZh: z.string().trim().min(1).max(4000),
  detailFacts: DetailSchema,
});

const SummarizeSchema = z.object({ titleZh: z.string(), summaryZh: z.string(), bodyZh: z.string(), detailFacts: DetailSchema });

// Keep evidence out of every fallback used by the plain-text title/summary parser.
function parseArticleOutput(text: string) {
  const marker = /(?:^|\s)(?:\*\*)?detail[_ ]?facts(?:\*\*)?\s*[:：]?/i.exec(text);
  if (!marker) return parseTranslateOutput(text.split(/\s*\[?\s*\{\s*"(?:quote|text|alternate)"/, 1)[0]!);
  const copy = parseTranslateOutput(text.slice(0, marker.index));
  try {
    return { ...copy, detailFacts: JSON.parse(text.slice(marker.index + marker[0].length).trim()) };
  } catch {
    return copy;
  }
}

const ZH_COUNT = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十", "十一", "十二"];

/** The structure step owns the public category and tags, as well as grouping evidence (filled from the pack's vocabulary). */
export const STRUCTURE_SYSTEM = promptText("structure", {
  categoryCount: ZH_COUNT[CATEGORIES.length] ?? String(CATEGORIES.length),
  categoryGuide: CATEGORY_GUIDE,
  categoryTags: CATEGORY_TAGS.join("、"),
  topicTags: TOPIC_TAGS.join("、"),
  entityTags: ENTITY_TAGS.join("、"),
  entities: Object.entries(ENTITIES).map(([id, e]) => `${id}（${e.aliases.slice(0, 3).join("/")}）`).join("，"),
});

/** Keep only quotes present both in the original material and in the text the structure model saw. */
export function normalizeStructure(data: z.infer<typeof StructureSchema>, a: AnalyzeInputArticle) {
  const visible = collapseWhitespace(buildMaterial(a));
  const originals = (a.xPost
    ? [String(a.xPost.text ?? a.title), String(a.xPost.quoted?.text ?? "")]
    : [a.bodyText ?? a.excerpt ?? ""]).map(collapseWhitespace);
  // A title is not the unseen contents of a video/article, regardless of the model's confidence.
  const scope = originals.some(Boolean) ? data.scope : "unknown";
  const grounded = (quote: string | null | undefined) => {
    const text = collapseWhitespace(quote ?? "");
    return text && visible.includes(text) && originals.some((original) => original.includes(text)) ? text : null;
  };
  const [one, two] = data.scopeQuotes?.map(grounded) ?? [];
  // Evidence for a roundup must come from separate passages, not a headline and its translation.
  const separate = scope === "composite" && one && two && one !== two && originals.some(text => {
    const i = text.indexOf(one), j = text.indexOf(two);
    return i >= 0 && j >= 0 && (i + one.length <= j || j + two.length <= i);
  });
  const fact = !originals.some(Boolean) || scope === "composite" || !data.fact ? null : {
    ...data.fact,
    evidence: grounded(data.fact.evidence),
    conditions: data.fact.conditions.flatMap((c) => {
      if (!c) return [];
      const quote = grounded(c.quote);
      return quote ? [{ text: c.text ?? quote, quote }] : [];
    }).slice(0, 4),
  };
  return {
    category: data.category, tags: normalizeTags(data.tags),
    subjects: [...new Set(data.subjects.map((s) => s.trim().toLowerCase()).filter((s) => s in ENTITIES))],
    scope, fact,
    ...(separate ? { separate: true } : {}),
  };
}

export interface AnalysisRun {
  /** Absent when there is nothing to judge yet: only a title, and no displayable original post. */
  prefilter: { label: "PASS" | "BLOCK" | "UNKNOWN"; reason: string; model: string; receiptId: number; reused: boolean } | null;
  /**
   * The independent score calls and the source's threshold they are held against; absent when the material
   * is not scored. `refused`: the model's content filter declined it, so it is not selected.
   */
  scores: { model: string; threshold: number; /** One score, or two when the first asked for another (secondScoreNeeded). */ values: number[]; receiptIds: number[]; reused: boolean; refused?: boolean; exclusion?: typeof SCORE_EXCLUSION } | null;
  /** The reader-facing copy: `understand` (selected, near-selected), `summarize`, `verbatim` (a Chinese short post), `none`. */
  writing: {
    kind: "understand" | "summarize" | "verbatim" | "none";
    model: string | null;
    titleZh: string;
    summaryZh: string;
    reasonZh: string | null;
    itemType?: string;
    authorRole?: string;
    detailCandidates?: z.infer<typeof UnderstandSchema>["detailFacts"];
    identityGuard?: IdentityGuard;
    understandRefused?: boolean;
    receiptIds: number[];
    reused: boolean;
  } | null;
  structure: (ReturnType<typeof normalizeStructure> & { model: string; receiptId: number; reused: boolean }) | null;
}

/** Only a title or a feed summary, and a page to fetch: the article is judged on the page. */
export function waitsForPage(a: AnalyzeInputArticle): boolean {
  return a.bodyStatus === "pending" && !a.bodyText && !a.xPost && pageFetchable(a.url, a.source.kind);
}

/** `scorePair`: both scores whatever the first one says. An evaluation sweeps other thresholds over the same scores. */
type StepOpts = { workload?: "auxiliary"; attemptTag?: string; scoreModel?: string; scorePair?: boolean };
type ReceiptObserver = (receiptId: number) => void;

/** A stopping worker finishes the stage it is in, never starts the next. */
const checkAnalysisRunning = () => shutdownSignal.signal.throwIfAborted();

const subjectOf = (a: AnalyzeInputArticle) => `article:${a.id}@${a.revision}`;
const tagged = (attemptTag: string | undefined, step: string) => [attemptTag, step].filter(Boolean).join(":") || undefined;

async function runPrefilter(a: AnalyzeInputArticle, opts: StepOpts): Promise<NonNullable<AnalysisRun["prefilter"]>> {
  const model = await modelFor("prefilter");
  checkAnalysisRunning();
  const res = await chatJson({
    model,
    purpose: "prefilter_article", workload: opts.workload,
    subject: subjectOf(a),
    promptVersion: PROMPT_VERSIONS.prefilter,
    system: PREFILTER_SYSTEM,
    user: prefilterUser(a),
    schema: PrefilterSchema,
    temperature: 0,
    maxTokens: 512,
    attemptTag: opts.attemptTag,
  });
  // A BLOCK without text to back it (an original post that is only media or a link) counts as UNKNOWN (which goes on).
  const label = res.data.label === "BLOCK" && missingEvidence(a) ? "UNKNOWN" : res.data.label;
  return { label, reason: res.data.reason, model: res.model, receiptId: res.receiptId, reused: res.reused };
}

/** The production prefilter step, exposed separately so SelectBench can preserve partial receipt evidence. */
export async function runSelectionPrefilter(
  a: AnalyzeInputArticle,
  opts: StepOpts = {},
  onReceipt?: ReceiptObserver,
): Promise<NonNullable<AnalysisRun["prefilter"]>> {
  try {
    const result = await runPrefilter(a, opts);
    onReceipt?.(result.receiptId);
    return result;
  } catch (error) {
    const receiptId = failedReceiptId(error);
    if (receiptId !== null) onReceipt?.(receiptId);
    throw error;
  }
}

async function runScores(
  a: AnalyzeInputArticle,
  threshold: number,
  opts: StepOpts,
  onReceipt?: ReceiptObserver,
): Promise<NonNullable<AnalysisRun["scores"]>> {
  const model = opts.scoreModel ?? (await modelFor("score"));
  const call = scoreCall(model);
  const input = buildScoreInput(a);
  const values: number[] = [];
  let exclusion: typeof SCORE_EXCLUSION | undefined;
  const receiptIds: number[] = [];
  let reused = true;
  // One call unless the first score asks for another (secondScoreNeeded); it follows right after, reusing
  // the provider's cached prompt.
  let calls = 1;
  for (let i = 0; i < calls; i++) {
    checkAnalysisRunning();
    try {
      const res = await chatJson({
        model, purpose: "score_article", workload: opts.workload, subject: subjectOf(a), promptVersion: PROMPT_VERSIONS.score, system: SCORE_SYSTEM, user: input,
        schema: ScoreSchema, temperature: call.temperature, maxTokens: call.maxTokens, timeoutMs: call.timeoutMs,
        // Each call is its own paid request; an explicit re-evaluation gets new ones.
        attemptTag: tagged(opts.attemptTag, `score-${i + 1}`),
      });
      onReceipt?.(res.receiptId);
      values.push(res.data.attentionScore);
      if (i === 0 && (opts.scorePair || secondScoreNeeded(res.data.attentionScore, threshold, a.id))) calls = 2;
      exclusion ??= res.data.exclusion;
      receiptIds.push(res.receiptId);
      reused &&= res.reused;
    } catch (error) {
      const receiptId = failedReceiptId(error);
      if (receiptId !== null) onReceipt?.(receiptId);
      // The model's content filter declines the material (Zhipu 1301): not scored, so not selected.
      if (providerContentRefused(error)) return { model, threshold, values, receiptIds, reused: false, refused: true };
      throw error;
    }
  }
  return { model, threshold, values, receiptIds, reused, ...(exclusion && { exclusion }) };
}

/** The production score step; its threshold stays case-specific even when an evaluator shares model output. */
export async function runSelectionScores(
  a: AnalyzeInputArticle,
  opts: StepOpts = {},
  onReceipt?: ReceiptObserver,
): Promise<AnalysisRun["scores"]> {
  const threshold = selectionThreshold(a.source);
  return threshold === null ? null : runScores(a, threshold, opts, onReceipt);
}

export async function runStructure(a: AnalyzeInputArticle, opts: StepOpts = {}): Promise<NonNullable<AnalysisRun["structure"]>> {
  const model = await modelFor("structure");
  checkAnalysisRunning();
  const res = await chatJson({
    model,
    purpose: "structure_article",
    subject: subjectOf(a),
    promptVersion: PROMPT_VERSIONS.structure,
    system: STRUCTURE_SYSTEM,
    user: buildMaterial(a),
    schema: StructureSchema,
    temperature: 0.2,
    maxTokens: 1200,
    attemptTag: tagged(opts.attemptTag, "structure"),
  });
  return { ...normalizeStructure(res.data, a), model: res.model, receiptId: res.receiptId, reused: res.reused };
}

/** Content understanding grounded in the original; null on a content-filter refusal. */
export async function runUnderstand(a: AnalyzeInputArticle, opts: StepOpts = {}): Promise<AnalysisRun["writing"]> {
  const model = await modelFor("understand");
  const text = understandUser(a);
  const call = (image: ContentPart | null) => {
    checkAnalysisRunning();
    return chatJson({
      model, purpose: "understand_article", subject: subjectOf(a), promptVersion: PROMPT_VERSIONS.understand, system: UNDERSTAND_SYSTEM,
      user: image ? [{ type: "text", text }, image] : text, schema: UnderstandSchema, temperature: 0.2, maxTokens: 16_384,
      timeoutMs: 180_000, attemptTag: tagged(opts.attemptTag, "understand"),
    });
  };
  // Image input is opt-in: an unspecified capability must not become a paid provider probe.
  const image = modelSupportsVision(model) ? await firstImagePart(a) : null;
  let res: Awaited<ReturnType<typeof call>>;
  try {
    res = await call(image);
  } catch (error) {
    if (providerContentRefused(error)) return null;
    // The model refused the image (download, format): the text is written without it.
    if (!image || failureKind(error) !== "refused") throw error;
    try {
      res = await call(null);
    } catch (retryError) {
      if (providerContentRefused(retryError)) return null;
      throw retryError;
    }
  }
  const d = res.data;
  const copy = finalizeCopy(translateInputOf(a), { titleZh: d.titleZh, summaryZh: d.summaryZh });
  return {
    kind: "understand", model: res.model, titleZh: copy.titleZh, summaryZh: copy.summaryZh, reasonZh: d.editorialJudgment.trim() || null,
    ...(d.detailFacts.length && copy.identityGuard.outcome === "pass" ? { detailCandidates: d.detailFacts } : {}),
    itemType: d.itemType, authorRole: d.authorRole, identityGuard: copy.identityGuard, receiptIds: [res.receiptId], reused: res.reused,
  };
}

export const MEND_SYSTEM = promptText("mend-wording", { reasonLabel: ITEM_COPY.reasonLabel });
const MendSchema = z.object({ titleZh: z.string().trim().min(1), summaryZh: z.string().trim().min(1), reasonZh: z.string().trim().nullable().catch(null) });

/**
 * Written copy that uses a word the site keeps from its readers (industry/wording.ts) goes back once, those words
 * named, to change only them: a site's writing prompts can ask the same, but a model keeps drifting back to the
 * words it uses most. The mended copy keeps the
 * identity guard and is used only when it leaves fewer such words and the same numbers.
 */
async function mendWording(a: AnalyzeInputArticle, w: NonNullable<AnalysisRun["writing"]>, opts: StepOpts): Promise<NonNullable<AnalysisRun["writing"]>> {
  // A copy missing its title or summary waits for a whole one (normalizeAnalysis): nothing to mend, and no text to
  // let a model without the material fill in.
  if ((w.kind !== "understand" && w.kind !== "summarize") || !w.titleZh || !w.summaryZh) return w;
  const problems = wordingProblems(w);
  if (!problems.length) return w;
  const t = translateInputOf(a);
  checkAnalysisRunning();
  let res;
  try {
    res = await chatJson({
      model: await modelFor("wording"), purpose: "mend_wording", subject: subjectOf(a), promptVersion: PROMPT_VERSIONS.wording, system: MEND_SYSTEM,
      user: [
        `来源：${t.sourceName ?? "（未注明）"}`, `原题：${t.title}`,
        `中文稿：\n${JSON.stringify({ titleZh: w.titleZh, summaryZh: w.summaryZh, reasonZh: w.reasonZh })}`,
        `问题：\n${problems.map((p) => `- ${p}`).join("\n")}`,
      ].join("\n\n"),
      schema: MendSchema, temperature: 0.1, maxTokens: 2048, attemptTag: tagged(opts.attemptTag, "wording"),
    });
  } catch (error) {
    // An answer that is not the copy asked for, or a refusal the same request would meet again (each provider words
    // its own), leaves the first copy: a mend that cannot be had must not hold the item back. Its receipt stays failed
    // (seen on the runs page, and asked again the next time the item is analysed); a busy provider is tried again later.
    if (editorialPolicy().reviewAnalysis && providerContentRefused(error)) throw error;
    const kind = failureKind(error);
    if (kind === "unusable" || kind === "refused") return w;
    throw error;
  }
  const copy = finalizeCopy(t, { titleZh: res.data.titleZh, summaryZh: res.data.summaryZh });
  const mended = { titleZh: copy.titleZh, summaryZh: copy.summaryZh, reasonZh: w.reasonZh === null ? null : res.data.reasonZh || w.reasonZh };
  const paid = { receiptIds: [...w.receiptIds, res.receiptId], reused: w.reused && res.reused };
  // A guard that emptied the title or summary (a company the input does not name), a number changed or dropped, or
  // no fewer such words: the first copy stands.
  const numbers = (c: { titleZh: string; summaryZh: string; reasonZh: string | null }) => (`${c.titleZh} ${c.summaryZh} ${c.reasonZh ?? ""}`.match(/\d+(?:[.,]\d+)*/g) ?? []).sort().join(" ");
  if (!mended.titleZh || !mended.summaryZh || numbers(mended) !== numbers(w) || wordingProblems(mended).length >= problems.length) return { ...w, ...paid };
  return { ...w, ...mended, identityGuard: copy.identityGuard ?? w.identityGuard, ...paid };
}

/** The title/summary prompts (articles, long and short posts). */
async function runSummarize(a: AnalyzeInputArticle, opts: StepOpts): Promise<NonNullable<AnalysisRun["writing"]>> {
  const t = translateInputOf(a);
  const isX = t.sourceKind === "x_search";
  const short = isShortTweetInput(t);
  const main = collapseWhitespace(t.mainText || t.title);
  const plain = { reasonZh: null, receiptIds: [] as number[], reused: true };
  // A short post already in Chinese is its own copy, and too little text is not written up from a title.
  if (short && !needsShortTweetTranslation(main)) return { kind: "verbatim", model: null, titleZh: main, summaryZh: main, ...plain };
  if (!short && t.text.trim().length < 20) return { kind: "none", model: null, titleZh: looksZh(t.title) ? t.title : "", summaryZh: "", ...plain };
  const route = await modelRoute("summarize");
  checkAnalysisRunning();
  const res = await chatJson({
    ...route,
    purpose: "summarize_article",
    subject: subjectOf(a),
    promptVersion: PROMPT_VERSIONS.summarize,
    system: "",
    user: short ? buildShortTweetPrompt(t) : isX ? buildLongTweetPrompt(t) : buildArticlePrompt(t),
    schema: SummarizeSchema,
    json: false,
    parse: short || isX ? parseTranslateOutput : parseArticleOutput,
    temperature: 0.2,
    maxTokens: 2048,
    attemptTag: tagged(opts.attemptTag, "summarize"),
  });
  const p = res.data;
  const draft = short
    ? { titleZh: p.titleZh || (looksZh(main) ? main : ""), summaryZh: p.bodyZh || p.summaryZh }
    : isX
      ? { titleZh: p.titleZh, summaryZh: p.summaryZh || p.bodyZh }
      : { titleZh: p.titleZh || (looksZh(t.title) ? t.title : ""), summaryZh: p.summaryZh };
  const copy = finalizeCopy(t, draft);
  return { kind: "summarize", model: res.model,
    ...(p.detailFacts.length && copy.identityGuard.outcome === "pass" ? { detailCandidates: p.detailFacts } : {}),
    titleZh: copy.titleZh, summaryZh: copy.summaryZh, reasonZh: null, identityGuard: copy.identityGuard, receiptIds: [res.receiptId], reused: res.reused };
}

/** Only a title, and no displayable original post: nothing to judge until a material revision arrives. */
export function awaitsMaterial(a: AnalyzeInputArticle): boolean {
  return missingEvidence(a) && !originalPostCopy(a.xPost, a.url);
}

/** The scores' sum; null when the scoring was refused or left no score. */
function scoreSum(scores: AnalysisRun["scores"]): number | null {
  return scores && !scores.refused && scores.values.length > 0 ? scores.values.reduce((total, v) => total + v, 0) : null;
}

/** The score shown: the scores' mean, floored (it never decides a half point on its own). */
export function shownScore(scores: AnalysisRun["scores"]): number | null {
  const sum = scoreSum(scores);
  return sum === null ? null : Math.floor(sum / scores!.values.length);
}

/**
 * The selection rule on the scores: their mean reaches the source's threshold (or `threshold`, when an
 * evaluation sweeps it). The item must also pass relevance (normalizeAnalysis).
 */
export function scoresSelect(scores: AnalysisRun["scores"], threshold = scores?.threshold ?? null): boolean {
  const sum = scoreSum(scores);
  return !scores?.exclusion && sum !== null && threshold !== null && sum >= threshold * scores!.values.length;
}

/** Runs the steps on the material as it is (or reuses their receipts) without writing business results. */
export async function runAnalysis(a: AnalyzeInputArticle, opts: StepOpts = {}): Promise<AnalysisRun> {
  checkAnalysisRunning();
  // Missing article text waits for a later revision, before any paid step; displayable original posts keep their judgement.
  if (awaitsMaterial(a)) return { prefilter: null, scores: null, writing: null, structure: null };
  const prefilter = await runSelectionPrefilter(a, opts);
  if (prefilter.label === "BLOCK") return { prefilter, scores: null, writing: null, structure: null };
  const original = originalPostCopy(a.xPost, a.url);
  const failClosedRefusal = Boolean(editorialPolicy().reviewAnalysis);
  // The structure step needs nothing from the scores: it runs beside them.
  const structure = runStructure(a, opts).then((value) => ({ value }), (error: unknown) => ({ error }));
  try {
    let scores: AnalysisRun["scores"];
    try {
      scores = await runSelectionScores(a, opts);
    } catch (scoreError) {
      if (failClosedRefusal) {
        const s = await structure;
        if ("error" in s && providerContentRefused(s.error)) throw s.error;
      }
      throw scoreError;
    }
    const s = await structure;
    if (failClosedRefusal && scores?.refused) {
      return { prefilter, scores, writing: null, structure: "error" in s ? null : s.value };
    }
    if ("error" in s) throw s.error;
    const sum = scoreSum(scores);
    const near = scoresSelect(scores) || (sum !== null && sum > UNDERSTAND_FLOOR * scores!.values.length);
    // Writing checks the material itself and is never handed the structure's fact: given those
    // extracted conclusions, it rewrote copy that had been right.
    const understood = !original && near ? await runUnderstand(a, opts) : undefined;
    if (failClosedRefusal && understood === null) {
      return {
        prefilter,
        scores,
        writing: { kind: "none", model: null, titleZh: "", summaryZh: "", reasonZh: null, understandRefused: true, receiptIds: [], reused: false },
        structure: s.value,
      };
    }
    const baseWriting: NonNullable<AnalysisRun["writing"]> = original
      ? { kind: "verbatim", model: null, titleZh: original.title, summaryZh: original.summary ?? "", reasonZh: null, receiptIds: [], reused: true }
      : await mendWording(a, understood ?? (await runSummarize(a, opts)), opts);
    const writing = understood === null ? { ...baseWriting, understandRefused: true } : baseWriting;
    return { prefilter, scores, writing, structure: s.value };
  } finally {
    // A score/writing error or deploy must not let the job finish while a paid structure request
    // still owns a response. It settles and stores its receipt before shutdown can close the DB.
    await structure;
  }
}

/** One judgement from the steps: the selection rule, the reader-facing copy and the structure. */
export function normalizeAnalysis(run: AnalysisRun, input?: AnalyzeInputArticle) {
  const label = run.prefilter?.label;
  const titleZh = collapseWhitespace(run.writing?.titleZh ?? "");
  const summaryZh = (run.writing?.summaryZh ?? "").trim();
  // Original posts can consist entirely of media. Model-written copy still needs a title and summary.
  const relevance = label === "BLOCK" ? "block" : !run.writing || !titleZh || (!summaryZh && run.writing.kind !== "verbatim") ? "unknown" : "pass";
  const values = run.scores && !run.scores.refused ? run.scores.values : null;
  const score = shownScore(run.scores);
  const threshold = run.scores?.threshold ?? null;
  const analysisRecommended = relevance === "pass" && scoresSelect(run.scores);
  let scope = run.structure?.scope ?? "unknown";
  if (input && scope === "composite" && !run.structure?.separate && !input.xPost?.quoted) {
    const original = input.xPost ? String(input.xPost.text ?? "") : input.bodyText ?? input.excerpt ?? "";
    if (reportFocus(titleZh, summaryZh, original)) scope = "single";
  }
  const subjects = run.structure?.subjects ?? [];
  const tags = [...(run.structure?.tags ?? [])];
  for (const s of subjects) {
    const display = ENTITIES[s]?.displayTag;
    if (display && !tags.includes(display)) tags.push(display);
  }
  return {
    relevance,
    selected: analysisRecommended,
    score,
    scores: values,
    scoreModel: run.scores?.model ?? null,
    scoreRefused: run.scores?.refused ?? false,
    understandRefused: run.writing?.understandRefused ?? false,
    threshold,
    category: run.structure?.category ?? null,
    tags,
    subjects,
    titleZh,
    summaryZh,
    reasonZh: run.writing?.reasonZh ?? null,
    scope,
    fact: run.structure?.fact ?? null,
    suppressOriginal: false,
    withdrawn: false,
  };
}

export interface AnalyzeResult {
  analysisId: number | null;
  stale: boolean;
  /** The article page is to be fetched first; nothing was committed. */
  needsBody?: boolean;
  output: ReturnType<typeof normalizeAnalysis> | null;
  receiptIds: number[];
  reused: boolean;
}

/**
 * Analyses the current revision and commits the judgement. A result computed for an older revision
 * is kept for traceability but never overwrites a newer input (stale = true).
 */
export async function analyzeArticle(articleId: string, opts: StepOpts & { expectedRevision?: number } = {}): Promise<AnalyzeResult | null> {
  const input = await loadAnalyzeInput(articleId);
  if (!input) return null;
  if (opts.expectedRevision !== undefined && input.revision !== opts.expectedRevision) {
    return { analysisId: null, stale: true, output: null, receiptIds: [], reused: true };
  }
  // Its page first; extraction queues the analysis again (normally the queue already routed it there).
  if (waitsForPage(input)) return { analysisId: null, stale: false, needsBody: true, output: null, receiptIds: [], reused: true };
  const reviewer = editorialPolicy().reviewAnalysis;
  const complaint = await prepareComplaint(input, !opts.attemptTag && !opts.workload && !opts.scoreModel);
  const duplicate = complaint?.mode === "duplicate";
  if (complaint) input.scoreContext = complaintContext(complaint);
  let stepRefused = false;
  let run: AnalysisRun;
  try {
    run = duplicate ? { prefilter: null, scores: null, writing: null, structure: null }
      : await runAnalysis(input, opts);
  } catch (error) {
    if (!reviewer || !providerContentRefused(error)) throw error;
    stepRefused = true;
    run = { prefilter: null, scores: null, writing: null, structure: null };
  }
  const out = normalizeAnalysis(run, input);
  if (duplicate) {
    out.withdrawn = true;
    out.reasonZh = `7天内同车型同故障第${complaint.count}单，已保留原始投诉并纳入合并统计，已有逐条评分的样本。`;
  }
  const contentRefused = stepRefused || out.scoreRefused || out.understandRefused;
  let reviewMeta: Record<string, unknown> | undefined;
  let reviewReceipts: number[] = [];
  let reviewReused = true;
  if (reviewer && !duplicate) {
    const imageUrls = input.imageUrls ?? [];
    const reviewed = await reviewer({
      articleId,
      revision: input.revision,
      attemptTag: opts.attemptTag,
      title: input.title,
      url: input.url,
      excerpt: input.excerpt ?? "",
      bodyText: input.fullBodyText ?? input.bodyText ?? "",
      xPostText: input.rawXPostText ?? String(input.xPost?.text ?? ""),
      xQuotedText: input.rawXQuotedText ?? String(input.xPost?.quoted?.text ?? ""),
      xArticleText: input.xArticleText ?? "",
      imageCount: imageUrls.length,
      loadImages: () => loadArticleImageParts(imageUrls),
      relevance: out.relevance as "pass" | "block" | "unknown",
      selected: out.selected,
      score: out.score,
      titleZh: out.titleZh || null,
      summaryZh: out.summaryZh || null,
      reasonZh: out.reasonZh,
      fact: out.fact,
      contentRefused,
    });
    if (reviewed) {
      if (reviewed.relevance !== undefined) out.relevance = reviewed.relevance;
      if (reviewed.selected !== undefined) out.selected = reviewed.selected;
      if (reviewed.score !== undefined) out.score = reviewed.score;
      if (reviewed.titleZh !== undefined) out.titleZh = collapseWhitespace(reviewed.titleZh ?? "");
      if (reviewed.summaryZh !== undefined) out.summaryZh = (reviewed.summaryZh ?? "").trim();
      if (reviewed.reasonZh !== undefined) out.reasonZh = reviewed.reasonZh;
      if (reviewed.fact !== undefined) out.fact = reviewed.fact;
      if (reviewed.suppressOriginal !== undefined) out.suppressOriginal = reviewed.suppressOriginal;
      if (reviewed.withdrawn !== undefined) out.withdrawn = reviewed.withdrawn;
      reviewMeta = reviewed.review;
      reviewReceipts = reviewed.receiptIds ?? [];
      reviewReused = reviewed.reused ?? (reviewReceipts.length === 0);
    }
  }
  // The same source restriction applies after review and in selection evaluation.
  if (run.scores?.exclusion || excludeAutoSelection(input.source)) out.selected = false;
  const receiptIds = [
    ...(run.prefilter ? [run.prefilter.receiptId] : []), ...(run.scores?.receiptIds ?? []), ...(run.writing?.receiptIds ?? []),
    ...(run.structure ? [run.structure.receiptId] : []), ...reviewReceipts,
  ];
  const w = run.writing;
  const price = w?.kind === "understand" && !out.suppressOriginal && !out.withdrawn && !reviewMeta
    ? priceCopy(input.title + " " + (input.bodyText ?? input.excerpt ?? "").slice(0, 480),
      out.titleZh, out.summaryZh, w.authorRole, w.itemType, input.source.tags)
    : undefined;
  if (price) {
    out.titleZh = price.title;
    out.summaryZh = price.summary;
  }
  // 与改词、报价校正后的最终文案比对。已有审核接口只覆盖标题、摘要和推荐理由。
  const eligibleDetails = w && (w.kind === "understand" || w.kind === "summarize") && w.identityGuard?.outcome === "pass" && !w.understandRefused && !complaint && !reviewer && !contentRefused && !out.suppressOriginal && !out.withdrawn
    && out.relevance === "pass" && out.scope === "single" && w.itemType !== "marketing_buzz";
  const body = eligibleDetails && input.bodyStatus === "ok" && !input.xPost && !/weibo\.(?:cn|com)|12365auto\.com\/zlts/.test(input.url) ? input.bodyText?.slice(0, MAX_BODY_CHARS) ?? "" : "";
  if (body) {
    const correct = currencyCopy(body);
    out.titleZh = correct(out.titleZh);
    out.summaryZh = correct(out.summaryZh);
    if (out.reasonZh) out.reasonZh = correct(out.reasonZh);
    const scope = offerScope(body, out.summaryZh);
    const deadlines = offerDeadlines(body, out.summaryZh);
    if (deadlines.length) out.summaryZh += " " + deadlines.join("");
    if (scope && !out.summaryZh.includes(scope)) {
      out.summaryZh += " " + scope;
    }
  }
  const commercial = needsOfferReview(body, out.titleZh + out.summaryZh);
  const drafts = w?.detailCandidates?.filter(d => d !== null) ?? [];
  let detailFacts = eligibleDetails ? verifiedDetailFacts(input, out, drafts) : [];
  const pending = drafts.filter(d => !detailFacts.includes(d.text) && !(d.alternate && detailFacts.includes(d.alternate)));
  const incomplete = !detailFacts.length || pending.some(d => /客户|供货|供应|合资|合作|产能|工厂|customer|partner|supply|joint venture/i.test(d.quote));
  const unexplored = !drafts.length && body.length >= 500 && !/投诉|疑似|网传|传闻/.test(out.titleZh)
    && /\d+(?:[.,]\d+)?\s*(?:%|公里|亿元|万台|万辆|kwh|km|nm|kw|mph|mm|kg|hp|ps)|供应商|供应链|合同|技术路线|生产线|工厂|合作伙伴|factory|supplier|production|battery|charging/i.test(body);
  const lines = body && eligibleDetails && (commercial || unexplored || (detailFacts.length < 3 && incomplete && pending.length)) ? reviewLines(input) : [];
  if (lines.length) {
    checkAnalysisRunning();
    try {
      const result = await chatJson({
        ...await modelRoute("summarize"), purpose: "verify_details", workload: "auxiliary", subject: subjectOf(input),
        promptVersion: PROMPT_VERSIONS.details, system: DETAIL_SYSTEM, schema: ReviewedSchema,
        user: JSON.stringify({
          copy: [out.titleZh, out.summaryZh, out.reasonZh, ...detailFacts], drafts: pending.slice(0, 3).map(d => d.text),
          lines: lines.map((line, i) => [i + 1, line]),
        }),
        temperature: 0, maxTokens: 1200, timeoutMs: 20000, attemptTag: tagged(opts.attemptTag, "details"),
      });
      receiptIds.push(result.receiptId);
      reviewReused &&= result.reused;
      const copy = { ...out, summaryZh: [out.summaryZh, ...detailFacts].join("\n") };
      const additions = reviewedDetails(input, copy, lines, result.data.facts);
      detailFacts = (commercial ? [...additions, ...detailFacts] : [...detailFacts, ...additions]).slice(0, 3);
    } catch (error) {
      checkAnalysisRunning();
      // 复核是可选步骤。预算不足、供应商不可用或输出不合格时不发表未经核实的补充。
      if (failureKind(error) === "other") throw error;
      const id = failedReceiptId(error);
      if (id) receiptIds.push(id);
      reviewReused = false;
    }
  }
  const detail = {
    ...(complaint ? { complaint } : {}),
    ...(detailFacts.length ? { detailFacts, detailFactsHash: detailFactsHash(input, detailFacts) } : {}),
    ...(price ? { priceKind: price.kind } : {}),
    prefilter: run.prefilter && { label: run.prefilter.label, reason: run.prefilter.reason },
    ...(run.scores?.exclusion && { scoreExclusion: run.scores.exclusion }),
    scores: out.scores, scoreModel: out.scoreModel, threshold: out.threshold, ...(out.scoreRefused ? { scoreRefused: true } : {}),
    ...(out.understandRefused ? { understandRefused: true } : {}),
    ...(stepRefused ? { stepRefused: true } : {}),
    ...(w ? { writer: w.kind, writerModel: w.model, itemType: w.itemType ?? null, authorRole: w.authorRole ?? null } : {}),
    ...(w?.identityGuard?.outcome === "fallback" ? { identityGuard: w.identityGuard } : {}),
    scope: out.scope, fact: out.fact,
    ...(run.structure?.scope === "composite" ? { scopeCheck: out.scope === "single" ? "focus" : run.structure.separate ? "quotes" : "retained" } : {}),
    ...(out.suppressOriginal ? { suppressOriginal: true } : {}),
    ...(out.withdrawn ? { withdrawn: true } : {}),
    ...(reviewMeta ? { review: reviewMeta } : {}),
  };
  const committed = await sql.begin(async (tx) => {
    const [current] = await tx<{ revision: number; processing_attempt_tag: string | null }[]>`
      SELECT revision, processing_attempt_tag FROM articles WHERE id = ${articleId} FOR UPDATE`;
    // Readers may still use the last verdict while the next revision is pending.
    // Settle superseded calls without installing their verdict over a re-evaluation.
    for (const id of receiptIds) await completeReceipt(tx, id);
    if (!current || current.processing_attempt_tag !== (opts.attemptTag ?? null)) {
      return { analysisId: null, stale: true };
    }
    const stale = current.revision !== input.revision;
    const [row] = await tx<{ id: number }[]>`
      INSERT INTO analyses (article_id, input_revision, origin, model, prompt_version, receipt_ids, relevance, category, tags,
        subjects, title_zh, summary_zh, reason_zh, score, selected, output)
      VALUES (${articleId}, ${input.revision}, ${duplicate ? "rule" : "model"}, ${w?.model ?? run.prefilter?.model ?? null}, ${ANALYZE_PROMPT_VERSION}, ${receiptIds},
        ${out.relevance}, ${out.category}, ${out.tags}, ${out.subjects}, ${out.titleZh}, ${out.summaryZh}, ${out.reasonZh},
        ${out.score}, ${out.selected}, ${tx.json(detail as never)})
      RETURNING id`;
    if (!stale) {
      // A resumed job may stop after committing the score and before updating the public projection.
      // Save the exact decision in the same transaction so the next attempt needs no model calls.
      await tx`UPDATE articles SET processing_state = ${out.relevance === "block" ? "blocked" : "analyzed"}, processing_error = NULL,
        processing_wait = CASE WHEN processing_wait->>'step' = 'analyze' AND processing_attempt_tag IS NOT DISTINCT FROM ${opts.attemptTag ?? null}
          THEN processing_wait || ${tx.json({ analysisId: row!.id, attemptTag: opts.attemptTag ?? null })}
          ELSE processing_wait END WHERE id = ${articleId}`;
      await syncArticleEventCopyTx(tx, articleId);
    }
    return { analysisId: row!.id, stale };
  });
  const reused = (run.prefilter?.reused ?? true) && (run.scores?.reused ?? true) && (w?.reused ?? true) && (run.structure?.reused ?? true) && reviewReused;
  return { analysisId: committed.analysisId, stale: committed.stale, output: out, receiptIds, reused };
}
