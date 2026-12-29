// The relation between a report and candidate facts: prompts, schemas, candidate
// descriptions and the pure decision rules. group.ts does the reading and writing around them.
//
// A judgement is one of four relations. SAME_OCCURRENCE: the same real-world happening (one launch
// with its models, prices and details; the same ruling, report, incident or interview from any outlet).
// SAME_STORY: a direct development of that happening (teaser and launch, launch and a review or a
// third-party listing, an incident and the response). UNRELATED: a different happening, even for the
// same product or company. ROUNDUP: one side is a multi-topic digest. Asking for one of these relations
// with both reports fully described is what makes the judge usable: a yes/no question with
// "prefer no" refused half of the true merges (measured on labelled pairs).
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { describePublicationTime } from "../sources/dates.ts";
import { promptText, promptVersion } from "../editorial/prompts.ts";

export const RELATE_PROMPT_VERSION = promptVersion("group-pair", "group-signal");
export const BATCH_PROMPT_VERSION = promptVersion("group-batch");

/**
 * Saved original evidence per report, shared by rendering and selected-background retrieval. Long analyses
 * put their conclusions last (one of 10,597 characters lost them at the former 6,000); longer text is still cut.
 */
export const GROUP_BODY_CHARS = 10_000;

export const RELATIONS = ["SAME_OCCURRENCE", "SAME_STORY", "UNRELATED", "ROUNDUP"] as const;
export type Relation = (typeof RELATIONS)[number];

export interface ReportView {
  title: string;
  source: string;
  firstParty: boolean;
  at: Date | null;
  publicationTime?: string | null;
  summary: string | null;
  /** Saved source evidence for the current value judgement; identity candidates stay concise. */
  sourceText?: string | null;
  category?: string | null;
  scope?: "single" | "composite" | "unknown";
  frame?: { subject?: string | null; action?: string | null; object?: string | null; occurredAt?: string | null } | null;
}

/** A previously selected report, with its stored source evidence; it has no candidate fact id. */
export interface ReadingContext { report: ReportView; sourceText: string | null }

export interface HeadlineHit {
  title: string;
  lead: string | null;
  rank: number;
  promoted: boolean;
}

export interface CandidateView {
  headline?: HeadlineHit;
  factId: number;
  storyId: number;
  factTitle: string;
  /** Reports already attached to the fact. */
  members: number;
  /** The fact that started its story: developments attach only here (no chaining through developments). */
  storyRoot: boolean;
  /** Recall similarity with the query (cosine of the two embeddings, or the lexical fallback's overlap). */
  score: number;
  report: ReportView;
  /** A fuller sibling report of the fact (press/official with a concrete summary), shown for identity
   *  when the primary/earliest report is a short teaser or vague leak. Never prior reader coverage. */
  contextReport?: ReportView | null;
  /** Only a report already visible in 精选 counts as coverage the reader has seen. */
  selected?: boolean;
  selectedReport?: ReportView | null;
}

export interface SelectionValue {
  addsValue: boolean;
  /** An explicit editorial exclusion independent of prior selected coverage. */
  noIndependentFinding?: boolean;
  reason: string;
  fullerSource?: boolean;
  /** The report's sources are someone else's ("据 XX 报道", a post it restates) with nothing confirmed on its own. */
  restatesOthers?: boolean;
}

export interface Verdict {
  relation: Relation;
  confidence: number;
  note: string;
}

/**
 * The relation prompts (industry/prompts/group-*.md): a new report against candidate facts with its
 * reading value, a pair, a signal post.
 */
export const BATCH_SYSTEM = promptText("group-batch");
export const PAIR_SYSTEM = promptText("group-pair");
export const SIGNAL_SYSTEM = promptText("group-signal");

const RelationSchema = z.enum(RELATIONS);

export const BatchSchema = z.object({
  query: z.string().max(400).catch(""),
  decisions: z
    .array(z.object({ id: z.string().regex(/^C[1-9]\d*$/), relation: RelationSchema, confidence: z.number().min(0).max(1), note: z.string().max(400).catch("") })),
  selection: z.object({
    addsValue: z.boolean(),
    noIndependentFinding: z.boolean().optional(),
    reason: z.string().trim().min(1).max(400),
    // The report carries sources the selected coverage lacks (more parties confirmed, documents
    // obtained): a fuller account of the same news, not a repeat of it. Absent or false folds as before.
    fullerSource: z.boolean().optional().catch(false),
    // The report only passes on another party's sources and confirmed nothing itself: a trusted outlet
    // doing so speaks with the original source's authority, not its own. Absent or false is the default.
    restatesOthers: z.boolean().optional().catch(false),
  }),
});

export function batchSchemaFor(count: number) {
  return BatchSchema.refine(value => completeDecisions(value.decisions, count), "Every candidate requires exactly one decision");
}

export const PairSchema = z.object({
  a: z.string().max(400).catch(""),
  b: z.string().max(400).catch(""),
  relation: RelationSchema,
  difference: z.string().max(400).catch(""),
  confidence: z.number().min(0).max(1),
});

/**
 * Where a report about to open a card belongs (industry/prompts/group-card.md, read after the relation
 * rules): A is a card the reader has already seen, B the report. 站长 2026-12-20：一件事一张卡，同一件事
 * 的各个阶段分开，每个阶段一张卡.
 */
export const SLOTS = ["ABOUT_CARD", "NEXT_STAGE", "SEPARATE"] as const;
export type Slot = (typeof SLOTS)[number];
export const CARD_SYSTEM = `${PAIR_SYSTEM}\n\n${promptText("group-card")}`;
export const CARD_PROMPT_VERSION = promptVersion("group-pair", "group-card");
// slot 先收成字符串再归一：复核模型偶尔写进别的值，用枚举会让整次调用作废
export const CardPairSchema = PairSchema.extend({ slot: z.string().max(40).catch(""), stance: z.boolean().catch(false) });

/** The slot a model wrote, or null when it is none of the three. */
export function normalizeSlot(slot: string): Slot | null {
  const s = slot.trim().toUpperCase().replace(/[\s-]+/g, "_");
  if ((SLOTS as readonly string[]).includes(s)) return s as Slot;
  if (s.includes("ABOUT") || s.includes("JOIN")) return "ABOUT_CARD";
  if (s.includes("NEXT") || s.includes("STAGE")) return "NEXT_STAGE";
  if (s.includes("SEPARATE")) return "SEPARATE";
  return null;
}

/**
 * Two models' answers about the same card, read the same way round. Both must see the next stage, and the
 * review as surely as a merge (its 0.75 was the unsure answer on the one pair of the reference cards where
 * that would have retired a launch): a wrong NEXT_STAGE retires a card that is still news. One says about
 * the card and one the next stage, it is about the card (neither answer would add a card). Any other
 * answer, or one the model did not give, opens a card.
 */
export function cardSlot(first: Slot | null, second: Slot | null, secondConfidence = 1): Slot {
  if (first === null || second === null) return "SEPARATE";
  if (first === "NEXT_STAGE" && second === "NEXT_STAGE") return secondConfidence >= TIE_MIN_CONFIDENCE ? "NEXT_STAGE" : "ABOUT_CARD";
  if (first === "SEPARATE" || second === "SEPARATE") return "SEPARATE";
  return "ABOUT_CARD";
}

/** Whether a party's statement on the industry, a rival or its own strategy joins a card that already is the same party's (industry/prompts/group-stance-fold.md). */
export const STANCE_FOLD_SYSTEM = promptText("group-stance-fold");
export const STANCE_FOLD_PROMPT_VERSION = promptVersion("group-stance-fold");
export const StanceFoldSchema = z.object({
  a: z.string().max(400).catch(""), b: z.string().max(400).catch(""), fold: z.boolean().catch(false),
  disclosure: z.string().max(200).catch(""), confidence: z.number().min(0).max(1),
});

export const SignalSchema = z.object({
  decisions: z.array(z.object({ id: z.string().regex(/^C[1-9]\d*$/), relation: RelationSchema, confidence: z.number().min(0).max(1) })),
});

export function describeReport(r: ReportView, label: string, extra = "", summaryLimit = 360): string {
  const f = r.frame;
  return [
    `【${label}】${extra}`,
    `标题：${r.title}`,
    `来源：${r.source}${r.firstParty ? "（当事方/官方）" : ""}｜发布时间：${describePublicationTime(r.at, r.publicationTime)}`,
    `摘要：${(r.summary ?? "").slice(0, summaryLimit) || "（无）"}`,
    r.category ? `分类：${r.category}` : null,
    r.scope && r.scope !== "unknown" ? `资料范围：${r.scope === "composite" ? "多个独立发生的综合稿" : "单一具体发生或议题"}` : null,
    f && (f.subject || f.action || f.object)
      ? `事实要素：主体=${f.subject || "?"}；动作=${f.action || "?"}；对象=${f.object || "?"}；日期=${f.occurredAt || "未知"}`
      : null,
    r.sourceText ? `【原文证据】\n${r.sourceText.slice(0, GROUP_BODY_CHARS)}\n【原文证据结束】` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

export const candidateKey = (index: number) => `C${index + 1}`;

function selectedCoverage(c: CandidateView, index: number): string {
  if (!c.selected || !c.selectedReport) return "【尚无公开精选】";
  // The frame belongs to the fact. Compare the reports before truncating summaries or formatting dates.
  const { frame: _frame, ...report } = c.report;
  if (isDeepStrictEqual(report, c.selectedReport)) {
    return `【已公开精选】\n同 ${candidateKey(index)} 代表报道。`;
  }
  return describeReport(c.selectedReport, "已公开精选");
}

export function headlineClue(c: CandidateView): string | null {
  const h = c.headline;
  if (!h || h.title === c.report.title) return null;
  const lead = h.lead && !c.report.summary?.startsWith(h.lead) ? "｜摘要节选：" + h.lead : "";
  return `组内相近标题（仅作线索）：${h.title.slice(0, 100)}${lead}`;
}

export function batchUser(query: ReportView, cands: CandidateView[], queryLabel = "新报道", reading: ReadingContext[] = []): string {
  const sameCopy = (a: ReportView | null | undefined, b: ReportView | null | undefined) =>
    !!a && !!b && a.title === b.title && (a.summary ?? "") === (b.summary ?? "");
  const list = cands
    .map((c, i) => [
      describeReport(c.report, `候选 ${candidateKey(i)}`, `（该事实已有 ${c.members} 篇报道；事实标题：${c.factTitle}）`),
      c.contextReport && !sameCopy(c.contextReport, c.report) && !sameCopy(c.contextReport, c.selectedReport)
        ? describeReport(c.contextReport, `候选 ${candidateKey(i)} 补充报道`, "（同一事实的另一篇报道，用于核对具体编号、细节与车型归属）") : null,
      headlineClue(c),
      queryLabel === "新报道" ? selectedCoverage(c, i) : null,
    ].filter(Boolean).join("\n"))
    .join("\n\n");
  const background = reading.map(({ report, sourceText }, i) => [
    describeReport(report, `已公开精选阅读背景 R${i + 1}`, "", 2000),
    sourceText ? `【该已选报道的原文证据】\n${sourceText.slice(0, GROUP_BODY_CHARS)}\n【原文证据结束】` : null,
  ].filter(Boolean).join("\n")).join("\n\n");
  // Related reports often share the same long reading background. Keep it cacheable without
  // changing the order of the evidence, candidate identifiers or the query's source text.
  return `${background ? `${background}\n\n` : ""}${describeReport(query, queryLabel)}\n\n${list}\n\n${queryLabel}与每个候选的关系是什么？${background ? "同时比较所有已公开精选内容，判断新增价值；无事实候选时 decisions=[]。" : ""}`;
}

export function pairUser(a: ReportView, b: ReportView): string {
  return `${describeReport(a, "报道 A")}\n\n${describeReport(b, "报道 B")}\n\n这两篇报道是什么关系？`;
}

/** An identity answer must address every supplied candidate exactly once. */
export function completeDecisions(decisions: Array<{ id: string }>, count: number): boolean {
  const ids = new Set(decisions.map(d => d.id));
  return decisions.length === count && ids.size === count && Array.from({ length: count }, (_, i) => candidateKey(i)).every(id => ids.has(id));
}

/** Verdicts by fact id; missing answers are failures, never assertions of unrelatedness. */
export function verdictsByFact(decisions: Array<{ id: string; relation: Relation; confidence: number; note?: string }>, cands: CandidateView[]): Map<number, Verdict> {
  if (!completeDecisions(decisions, cands.length)) throw new Error("Identity answer must cover every candidate exactly once");
  const out = new Map<number, Verdict>();
  for (const d of decisions) {
    const n = Number(String(d.id).trim().replace(/^C/i, ""));
    const c = Number.isInteger(n) ? cands[n - 1] : undefined;
    if (c && !out.has(c.factId)) out.set(c.factId, { relation: d.relation, confidence: d.confidence, note: d.note ?? "" });
  }
  return out;
}

/** Candidates the model calls the same occurrence, most confident first (recall similarity breaks ties). */
export function sameOccurrence(cands: CandidateView[], verdicts: Map<number, Verdict>): CandidateView[] {
  return cands
    .filter((c) => verdicts.get(c.factId)?.relation === "SAME_OCCURRENCE")
    .sort((a, b) => (verdicts.get(b.factId)!.confidence - verdicts.get(a.factId)!.confidence) || (b.score - a.score));
}

/** The story a development joins: the most similar candidate that is its story's root occurrence. */
export function storyForDevelopment(cands: CandidateView[], verdicts: Map<number, Verdict>): CandidateView | null {
  return cands.filter((c) => c.storyRoot && verdicts.get(c.factId)?.relation === "SAME_STORY").sort((a, b) => b.score - a.score)[0] ?? null;
}

/** A discussion post counts for a fact it reports, or one it clearly reacts to. */
export function signalTarget(cands: CandidateView[], verdicts: Map<number, Verdict>, minReactionConfidence = 0.8): CandidateView | null {
  return (
    sameOccurrence(cands, verdicts)[0] ??
    cands
      .filter((c) => verdicts.get(c.factId)?.relation === "SAME_STORY" && verdicts.get(c.factId)!.confidence >= minReactionConfidence)
      .sort((a, b) => b.score - a.score)[0] ??
    null
  );
}

/** How sure a relation must be before a report counts as evidence that two stories are one. */
export const TIE_MIN_CONFIDENCE = 0.8;

/** The relations that tie a report to a candidate: the same occurrence, or a direct development of it. */
export const TIE_RELATIONS: Relation[] = ["SAME_OCCURRENCE", "SAME_STORY"];

/** A report is firmly tied to a candidate it calls the same occurrence or a direct development of (in SQL: related.ts firmTie). */
export function firmlyTied(relation: string | undefined, confidence: number | undefined, minConfidence = TIE_MIN_CONFIDENCE): boolean {
  return TIE_RELATIONS.includes(relation as Relation) && (confidence ?? 0) >= minConfidence;
}

/**
 * The review model's bar for merging two stories. It reports 0.75 for most developments it agrees
 * with: on the reference pairs story-level precision is 0.944 and recall 0.962 at
 * 0.75, against 0.964 and 0.896 at 0.8, and on 170 real root pairs the extra merges read as right.
 */
export const STORY_REVIEW_MIN_CONFIDENCE = 0.75;

/** The text a report is embedded with: title and the start of the summary, the same on both sides of a comparison. */
export function reportText(title: string, summary: string | null | undefined): string {
  return `${title}。${(summary ?? "").slice(0, 300)}`;
}

/** The text a discussion post is embedded with: its title and the start of its body. */
export const signalText = (a: { title: string; body_text: string | null }) => reportText(a.title, a.body_text?.slice(0, 300) ?? null);

function bigrams(text: string): Set<string> {
  const chars = [...text.replace(/\s+/g, "")];
  const pairs = new Set<string>();
  for (let i = 0; i < chars.length; i++) {
    // As before, collect two UTF-16 units after stepping by code point, including at the end.
    const pair = chars[i]! + (chars[i + 1] ?? "");
    if (pair.length === 2) pairs.add(pair);
  }
  return pairs;
}

/** Without embeddings, compare a whole recall pool against one set of query bigrams. */
export function lexicalSimilarityTo(query: string) {
  const wanted = bigrams(query);
  return (text: string): number => {
    const found = bigrams(text);
    const size = Math.min(wanted.size, found.size);
    if (!size) return 0;
    let shared = 0;
    for (const pair of found) if (wanted.has(pair)) shared++;
    return shared / size;
  };
}
