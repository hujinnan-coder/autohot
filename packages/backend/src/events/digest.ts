// Story digest: rewritten incrementally as reports arrive; contradictions with earlier reporting are
// stated explicitly. Latest progress is bound to a current public report, not generated independently.
import { z } from "zod";
import { modelFor } from "../editorial/models.ts";
import { beijingAt, beijingDate, beijingTime } from "@aihot/contracts/time";
import { sql } from "../db.ts";
import { editorialPolicy } from "../modules.ts";
import { chatJson } from "../providers/llm.ts";
import { completeReceipt } from "../providers/receipts.ts";
import { spendPace } from "../operations/spend-pace.ts";
import { REPRESENTATIVE_COLUMNS, speaksWithAuthority, type RepresentativeIdentity } from "../publication/representative.ts";
import { PICK_FLOOR } from "../reports/edition.ts";
import { digestFactEvidence, digestInputsHash, digestReportHash, digestReports, type DigestReport } from "../publication/story-evidence.ts";
import { promptText, promptVersion } from "../editorial/prompts.ts";

export const DIGEST_PROMPT_VERSION = promptVersion("story-digest");

export const DIGEST_SYSTEM = promptText("story-digest");

export const DigestSchema = z.object({
  title: z.string().max(120).catch(""),
  digest: z.string().min(10).max(2000),
  productKey: z.string().max(60).nullable().catch(null),
  majorNode: z.boolean().nullable().catch(null),
});

/** Sampling of every digest request. */
export const DIGEST_SAMPLING = { temperature: 0.3, maxTokens: 1200 };

/** Oldest first; reports from the same moment keep the order digestReports returned them in. */
export const byReportTime = (a: { at: Date }, b: { at: Date }) => a.at.getTime() - b.at.getTime();

const RECENT_REPORTS = 40;
const EXTRA_CONDITION_REPORTS = 4;

// Only a quote checked against this report by normalizeStructure can keep it in the window.
// facts.conditions is shared by all reports of a fact and can predate a correction.
function conditionKeys(r: Omit<DigestReport, "story_id" | "selected">): string[] {
  return digestFactEvidence(r).extractedConditions.flatMap(({ quote }) => {
    const key = quote.normalize("NFKC").replace(/\s+/g, "").replace(/[。!！,，;；]+$/, "")
      .replace(/截止至|截止到|截至到|截止/g, "截至");
    return key ? [r.fact_id + ":" + key] : [];
  });
}

/** Keep recent, first-party and per-fact reports, plus missing conditions with their own attribution. */
export function digestSelection<T extends Omit<DigestReport, "story_id" | "selected">>(reports: T[]): T[] {
  if (reports.length <= RECENT_REPORTS) return reports;
  const byFact = new Map(reports.map(r => [r.fact_id, r.id]));
  const picked = new Set([...reports.slice(-RECENT_REPORTS).map(r => r.id), ...byFact.values()]);
  for (const r of reports) if (r.first_party) picked.add(r.id);
  const covered = new Set(reports.filter(r => picked.has(r.id)).flatMap(conditionKeys));
  // Prioritise dated limits, then the earliest source. Send the whole row so that a deadline
  // for one offer never becomes a free-floating condition on a later price.
  const early = reports.filter(r => !picked.has(r.id)).map(r => {
    const keys = conditionKeys(r);
    return { id: r.id, keys, dated: keys.some(k => /截至|有效期|到期|\d月\d{1,2}日|\d{4}[-/]\d{1,2}[-/]\d/.test(k)) };
  });
  let remaining = EXTRA_CONDITION_REPORTS;
  for (const { id, keys } of early.sort((a, b) => Number(b.dated) - Number(a.dated))) {
    if (!keys.some(k => !covered.has(k))) continue;
    picked.add(id);
    for (const key of keys) covered.add(key);
    if (--remaining === 0) break;
  }
  return reports.filter(r => picked.has(r.id));
}

/** A single unselected report already has its own summary on the story page. */
function digestEarned(selection: Pick<DigestReport, "selected">[], rewrite: boolean): boolean {
  return rewrite || selection.length > 1 || selection.some(r => r.selected);
}

// Both the hot list and the daily deduplicate by the product and major node extracted by the
// digest call. Protect the daily's two paths outside the selection (picks and missed facts), plus
// the last published hot list while the next ranking catches up with a change of selection.
async function neededForEditionOrHot(storyId: number, reports: DigestReport[]): Promise<boolean> {
  if (reports.some(r => r.selected || r.first_party) || !reports.some(r => r.summary?.trim())) return true;
  const rows = await sql<Array<RepresentativeIdentity & { source_id: string; score: number | null; hot: boolean }>>`
    SELECT p.source_id, p.score, ${REPRESENTATIVE_COLUMNS},
      (SELECT entries @> ${sql.json([{ storyId }])} FROM hot_rankings WHERE published ORDER BY computed_at DESC LIMIT 1) AS hot
    FROM publications p JOIN sources s ON s.id = p.source_id LEFT JOIN facts f ON f.id = p.fact_id
    WHERE p.article_id = ANY(${reports.map(r => r.id)}::text[])`;
  return rows.some(r => r.hot || (r.score !== null && r.score >= PICK_FLOOR) || speaksWithAuthority(r));
}

/**
 * Less prominent stories open with the representative report's excerpt. Wait for a new fact,
 * three reports for the first digest, or a doubling of coverage thereafter. Under pressure only
 * new facts qualify, then only priority stories. The next report or promotion rechecks the story.
 */
export function routineDigestTime(storyId: number, reports: Pick<DigestReport, "id" | "fact_id">[], saved: string[],
  pace: { conserve: boolean; tight: boolean; peak: boolean }, now: Date): "skip" | "write" | Date {
  if (pace.tight) return "skip";
  const known = new Set(saved);
  const priorFacts = new Set(reports.filter(r => known.has(r.id)).map(r => r.fact_id));
  const newFact = new Set(reports.map(r => r.fact_id)).size > Math.max(1, priorFacts.size);
  if (!newFact && (pace.conserve || reports.length < Math.max(3, 2 * saved.length))) return "skip";
  const time = beijingTime(now);
  if (pace.peak && ((time >= "09:00" && time < "12:00") || (time >= "14:00" && time < "18:00"))) {
    // Spread the deferred calls over the first quarter hour instead of hitting the minute limit.
    return new Date(+beijingAt(beijingDate(now), time < "12:00" ? "12:00" : "18:00") + (storyId % 900) * 1000);
  }
  return "write";
}

// The stored fingerprint retains the full provenance. In the model input, avoid repeating the
// exact same quotes within a report. A different attribution, condition or translation stays.
function reportEvidence(report: Omit<DigestReport, "story_id" | "selected">, frames: Map<number, string>) {
  const { subject, action, object, conditions, evidence, extractedConditions, extractedEvidence } = digestFactEvidence(report);
  const quotes = extractedConditions.map(c => c.quote);
  const combined = [extractedEvidence, ...quotes].filter(Boolean).join("\n");
  // Only the fact fields can refer back to an earlier row. Every source keeps its own
  // quotations, extracted conditions and limitations, even when the wording is identical.
  const frame = {
    subject: subject || undefined, action: action || undefined, object: object || undefined,
    归组背景: conditions && conditions !== extractedConditions.map(c => c.text).join("；") ? conditions : undefined,
  };
  const key = JSON.stringify([frame, conditions]);
  const same = frames.get(report.fact_id) === key;
  if (!frames.has(report.fact_id)) frames.set(report.fact_id, key);
  return JSON.stringify({
    ...(same && (subject || action || object || frame.归组背景) ? { 事实要素: "同该事实首条" } : frame),
    evidence: evidence && evidence !== combined && evidence !== extractedEvidence ? evidence : undefined,
    extractedEvidence: extractedEvidence || undefined,
    extractedConditions: extractedConditions.length ? extractedConditions.map(c => c.text === c.quote ? { quote: c.quote } : c) : undefined,
  });
}

/**
 * The digest request's input, from one story's reports in byReportTime order. The evaluation
 * (scripts/eval-story-digests.ts) sends this, the system prompt and the sampling above as they are.
 */
export function buildStoryDigestInput(story: { title: string; digest: string | null }, reports: Omit<DigestReport, "story_id" | "selected">[], opts: { corrected: boolean; knownArticleIds?: string[]; changedIds?: string[] }) {
  const known = new Set(opts.knownArticleIds ?? []);
  const changed = new Set(opts.changedIds ?? []);
  const recentIds = new Set(reports.slice(-RECENT_REPORTS).map(r => r.id));
  const frames = new Map<number, string>();
  const lines = digestSelection(reports).map((r) => {
    const label = `${changed.has(r.id) ? "【已更正】" : ""}${recentIds.has(r.id) ? "" : "【早期】"}${opts.corrected ? (r.first_party ? "【一手】" : "") : (known.has(r.id) ? "" : "【新】")}`;
    return `${label}报道 ${r.id}｜事实 ${r.fact_id}｜${beijingDate(r.at)} ${beijingTime(r.at)}｜${r.source_name}${!opts.corrected && r.first_party ? "（一手）" : ""}｜${r.title}｜${r.summary ?? ""}\n条件与证据：${reportEvidence(r, frames)}`;
  });
  // The title and previous digest change with each rewrite. Keep stable evidence first for prefix caching.
  return opts.corrected
    ? `事件当前标题：${story.title}\n\n标【已更正】的报道，其当前内容与此前综述所依据的不同；请以它们现在的内容为准，不要沿用以前版本的说法。其余报道用于补足背景。\n报道（按时间）：\n${lines.join("\n")}`
    : `报道（按时间，标【新】的是上一版之后的新报道）：\n${lines.join("\n")}\n\n事件当前标题：${story.title}${story.digest ? `\n上一版综述：${story.digest}` : ""}`;
}

/**
 * A story's digest from its current reports. `rewrite` (rewriteStoryDigest) writes it again from the reports
 * as they are now with the current prompt, as after a correction: a new wording otherwise reaches a story
 * only when its reports change.
 */
export async function composeStoryDigest(storyId: number, opts: { rewrite?: boolean; automatic?: boolean } = {}): Promise<{ updated: boolean; version?: number; deferUntil?: Date }> {
  const [story] = await sql<{ id: number; title: string; digest: string | null; version: number; origin: string }[]>`
    SELECT id, title, digest, version, origin FROM stories WHERE id = ${storyId} AND merged_into IS NULL`;
  if (!story) return { updated: false };
  const reports = await digestReports(sql, [storyId]);
  if (reports.length === 0) {
    const cleared = await sql`UPDATE stories SET digest = NULL, digest_updated_at = NULL, updated_at = now()
      WHERE id = ${storyId} AND version = ${story.version} AND merged_into IS NULL AND digest IS NOT NULL`;
    return { updated: cleared.count > 0 };
  }
  reports.sort(byReportTime);
  const selection = digestSelection(reports);
  const ids = selection.map((r) => r.id).sort();
  // What this version is written from: the reports and what they currently say (corrections included).
  const inputsHash = digestInputsHash(selection);
  const [last] = await sql<{ article_ids: string[]; inputs_hash: string | null; digest: string; receipt_id: number | null; report_hashes: Record<string, string> | null }[]>`
    SELECT article_ids, inputs_hash, digest, receipt_id, report_hashes FROM story_digests WHERE story_id = ${storyId} ORDER BY version DESC LIMIT 1`;
  // Legacy versions of stories over 40 reports are rewritten once to establish their actual inputs,
  // including when the new selection happens to contain all the reports.
  const legacyLongStory = !!last && !last.report_hashes && reports.length > RECENT_REPORTS;
  const reportHashes = Object.fromEntries(selection.map(r => [r.id, digestReportHash(r)]));
  const lastHashes = last?.report_hashes;
  const changedIds = lastHashes ? ids.filter(id => Object.hasOwn(lastHashes, id) && lastHashes[id] !== reportHashes[id]) : [];
  const sameReports = !!last && JSON.stringify([...last.article_ids].sort()) === JSON.stringify(ids);
  if (!opts.rewrite && !legacyLongStory && story.digest !== null && sameReports && last!.inputs_hash === inputsHash) return { updated: false };
  // Same reports, different content: an editor corrected one. A report gone from the story (withdrawn,
  // or regrouped elsewhere) likewise. Rewrite from the reports as they are now, without the previous
  // digest, so a corrected or withdrawn fact does not survive as "earlier reports said".
  const dropped = !!last && last.article_ids.some((id) => !ids.includes(id));
  const corrected = opts.rewrite === true || legacyLongStory || changedIds.length > 0 || sameReports || dropped;
  const reused = !opts.rewrite && !legacyLongStory && last?.inputs_hash === inputsHash;
  // A report falling out of the 40 most recent reports is not a correction. Hold back only
  // rewrites whose previous inputs still stand, even when one of those reports has aged out.
  const saved = new Set(last?.article_ids);
  const essential = opts.automatic && !opts.rewrite && !reused && await neededForEditionOrHot(storyId, reports);
  if (opts.automatic && !opts.rewrite && !reused && !legacyLongStory && story.origin !== "manual" && reports.length > 1
      && (!last ? story.digest === null : (story.digest === last.digest && last.inputs_hash === digestInputsHash(reports.filter(r => saved.has(r.id)))))
      && !essential) {
    const when = routineDigestTime(storyId, selection, last?.article_ids ?? [], await spendPace(), new Date());
    if (when === "skip") return { updated: false };
    if (when !== "write") return { updated: false, deferUntil: when };
  }
  const user = buildStoryDigestInput(story, reports, { corrected, knownArticleIds: last?.article_ids, changedIds });
  const latest = reports[reports.length - 1]!.title;
  const fallbackDigest = reports
    .slice(-5)
    .map((r) => r.summary?.trim() || r.title.trim())
    .filter(Boolean)
    .join(" ")
    .slice(0, 2000) || latest;
  // A withdrawal clears the public projection but retains its history. Restoring exactly the same
  // evidence reuses that digest through the normal version/input checks, without another model call.
  // One report that was not selected does not make an event read as one: its page opens with that report's
  // own summary (publication/stories.ts). Its digest waits for a second report or a selected one. An
  // editor's rewrite is written as asked, and one already paid for is set back. What is kept of an earlier
  // digest is one readers no longer see, its evidence having changed: it is cleared, so that the day a
  // selected report joins, the digest is asked for again.
  if (!reused && !digestEarned(selection, opts.rewrite === true)) {
    const cleared = await sql`UPDATE stories SET digest = NULL, digest_updated_at = NULL, updated_at = now()
      WHERE id = ${storyId} AND version = ${story.version} AND merged_into IS NULL AND digest IS NOT NULL`;
    return { updated: cleared.count > 0 };
  }
  const res = reused ? { data: { title: "", digest: last!.digest }, receiptId: last!.receipt_id } : await chatJson({
    model: await modelFor("digest"), purpose: "story_digest", workload: essential ? "essential_digest" : "auxiliary", subject: `story:${storyId}@${ids.length}`, promptVersion: DIGEST_PROMPT_VERSION,
    system: DIGEST_SYSTEM, user, schema: DigestSchema, ...DIGEST_SAMPLING,
  });
  const reviewed = editorialPolicy().reviewStoryDigest
    ? await editorialPolicy().reviewStoryDigest!({
        storyId,
        title: res.data.title || story.title,
        digest: res.data.digest,
        fallbackTitle: latest,
        fallbackDigest,
      })
    : null;
  const nextTitle = reviewed ? (res.data.title ? reviewed.title : (reviewed.title !== story.title ? reviewed.title : "")) : res.data.title;
  const nextDigest = reviewed ? reviewed.digest : res.data.digest;
  const allReceipts = [
    ...(res.receiptId !== null ? [res.receiptId] : []),
    ...(reviewed?.receiptIds ?? []),
  ];
  const version = story.version + 1;
  const updated = await sql.begin(async (tx) => {
    const [current] = await tx<{ version: number; merged_into: number | null }[]>`
      SELECT version, merged_into FROM stories WHERE id = ${storyId} FOR UPDATE`;
    // Report corrections, withdrawals and membership changes do not necessarily bump the story
    // version. Compare the same input identity again after the model returns.
    const nowSelection = digestSelection((await digestReports(tx, [storyId])).sort(byReportTime));
    if (!current || current.version !== story.version || current.merged_into !== null
        || (!reused && !digestEarned(nowSelection, opts.rewrite === true)) || digestInputsHash(nowSelection) !== inputsHash) {
      // A paid response remains reusable even when an editor or another digest won the race.
      for (const rid of new Set(allReceipts)) await completeReceipt(tx, rid);
      return false;
    }
    await tx`INSERT INTO story_digests (story_id, version, digest, receipt_id, article_ids, inputs_hash, report_hashes)
             VALUES (${storyId}, ${version}, ${nextDigest}, ${res.receiptId}, ${ids}, ${inputsHash}, ${tx.json(reportHashes)})`;
    // 模型对车型拿不准时给 null：保留已有的车型与节点判定，不让重写抹掉回填的结果。
    const product = "productKey" in res.data
      ? tx`product_key = coalesce(${res.data.productKey}, product_key), major_node = coalesce(${res.data.majorNode}, major_node),`
      : tx``;
    await tx`UPDATE stories SET digest = ${nextDigest}, digest_updated_at = now(),
               title = CASE WHEN origin = 'manual' OR ${nextTitle} = '' THEN title ELSE ${nextTitle} END,
               ${product} version = ${version}, updated_at = now()
             WHERE id = ${storyId}`;
    for (const rid of new Set(allReceipts)) await completeReceipt(tx, rid);
    return true;
  });
  return updated ? { updated: true, version } : { updated: false };
}
