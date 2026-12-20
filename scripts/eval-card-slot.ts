// Evaluates the card judge of events/cards.ts on a user-supplied gold set of card pairs: A a card readers
// have seen, B a report about to open one. The production system prompt, schema and two-model rule are
// used, so any edit to the wording shows here before it reaches grouping; receipts make re-runs reusable.
// Gold: slot = ABOUT_CARD (B is about the card) / NEXT_STAGE (B is the next stage of what the card tells)
// / SEPARATE (another piece of news); accept = every answer counted right where the line is thin;
// stance = B is a party's statement on the industry, a rival or its own strategy.
// Usage: MODEL_CALLS_ENABLED=true node --env-file=.env scripts/eval-card-slot.ts --gold .data/card-gold.jsonl [--concurrency 2] [--out result.json]
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { REPO_ROOT } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";
import { modelFor } from "@aihot/backend/editorial/models";
import { CARD_PROMPT_VERSION, CARD_SYSTEM, CardPairSchema, PAIR_SYSTEM, RELATE_PROMPT_VERSION, PairSchema, STORY_REVIEW_MIN_CONFIDENCE, TIE_MIN_CONFIDENCE, cardSlot, normalizeSlot, pairUser, type Relation, type ReportView, type Slot } from "@aihot/backend/events/relate";
import { chatJson } from "@aihot/backend/providers/llm";
import { completeReceipt } from "@aihot/backend/providers/receipts";
import { pmap, positiveInt } from "./eval-tools.ts";

const { values } = parseArgs({ options: { gold: { type: "string" }, concurrency: { type: "string", default: "2" }, out: { type: "string" } } });
const concurrency = positiveInt(values.concurrency!, "concurrency");

const Report = z.object({
  title: z.string(), source: z.string(), firstParty: z.boolean().optional(), publishedAt: z.string().nullable(), summary: z.string().nullable(),
  frame: z.object({ subject: z.string().nullable(), action: z.string().nullable(), object: z.string().nullable(), occurredAt: z.string().nullable() }).nullable(),
});
const SLOTS = ["ABOUT_CARD", "NEXT_STAGE", "SEPARATE"] as const satisfies readonly Slot[];
const Row = z.object({ caseId: z.string(), slot: z.enum(SLOTS), accept: z.array(z.enum(SLOTS)).optional(), stance: z.boolean().optional(), note: z.string().optional(), a: Report, b: Report });
const rows = readFileSync(path.resolve(REPO_ROOT, values.gold!), "utf8").trim().split("\n").map((line) => Row.parse(JSON.parse(line)));

const toView = (r: z.infer<typeof Report>): ReportView => ({
  title: r.title, source: r.source, firstParty: r.firstParty === true, at: r.publishedAt ? new Date(r.publishedAt) : null, summary: r.summary, frame: r.frame ?? null,
});
const judge = await modelFor("group"), review = await modelFor("groupReview");

async function ask<T extends z.ZodType>(opts: { model: string; system: string; user: string; schema: T; subject: string; promptVersion: string }) {
  const res = await chatJson({ ...opts, temperature: 0, maxTokens: 600, purpose: "eval_relation_pair" });
  await completeReceipt(sql, res.receiptId);
  return res.data;
}

interface Result {
  caseId: string; slot: Slot; accept: Slot[]; stance: boolean; note: string; error?: string;
  /** The relation the production pair judge gives the pair, both models included: today's rule for comparison. */
  prodFold?: boolean; judge?: Slot | null; review?: Slot | null; conf?: number[]; stanceJudge?: boolean; stanceReview?: boolean;
}
const results = await pmap(rows, concurrency, async (row): Promise<Result> => {
  const a = toView(row.a), b = toView(row.b);
  // The card judge reads A as the card and B as the report; the relation judge reads the pair both ways round.
  const user = pairUser(a, b);
  const out: Result = { caseId: row.caseId, slot: row.slot, accept: row.accept ?? [row.slot], stance: row.stance === true, note: row.note ?? "" };
  try {
    const same = (x: { relation: Relation; confidence: number }, min: number) => x.relation === "SAME_OCCURRENCE" && x.confidence >= min;
    const first = await ask({ model: judge, system: PAIR_SYSTEM, user, schema: PairSchema, subject: `card-gold:${row.caseId}:prod:first`, promptVersion: RELATE_PROMPT_VERSION });
    const second = await ask({ model: review, system: PAIR_SYSTEM, user: pairUser(b, a), schema: PairSchema, subject: `card-gold:${row.caseId}:prod:second`, promptVersion: RELATE_PROMPT_VERSION });
    out.prodFold = same(first, TIE_MIN_CONFIDENCE) && same(second, STORY_REVIEW_MIN_CONFIDENCE);
    const [s1, s2] = await Promise.all([
      ask({ model: judge, system: CARD_SYSTEM, user, schema: CardPairSchema, subject: `card-gold:${row.caseId}:card:judge`, promptVersion: CARD_PROMPT_VERSION }),
      ask({ model: review, system: CARD_SYSTEM, user, schema: CardPairSchema, subject: `card-gold:${row.caseId}:card:review`, promptVersion: CARD_PROMPT_VERSION }),
    ]);
    out.judge = normalizeSlot(s1.slot); out.review = normalizeSlot(s2.slot);
    out.stanceJudge = s1.stance; out.stanceReview = s2.stance;
    out.conf = [s1.confidence, s2.confidence];
  } catch (error) {
    out.error = String(error).slice(0, 300);
  }
  console.log(JSON.stringify(out));
  return out;
});

const ok = (r: Result) => !r.error;
/** What a reader gets: 并进这张卡 / 开新卡并让这张过期 / 开新卡. */
const outcome = (slot: Slot | null, r: Result): "ok" | "wrongExpire" | "wrongFold" | "missedFold" | "invalid" => {
  if (slot === null) return "invalid";
  if (slot === "NEXT_STAGE") return r.accept.includes("NEXT_STAGE") ? "ok" : "wrongExpire";
  if (slot === "ABOUT_CARD") return r.accept.includes("ABOUT_CARD") ? "ok" : "wrongFold";
  return r.accept.length === 1 && r.slot === "ABOUT_CARD" ? "missedFold" : "ok";
};
const tally = (pick: (r: Result) => Slot | null | undefined) => {
  const counts = { n: 0, ok: 0, wrongExpire: 0, wrongFold: 0, missedFold: 0, invalid: 0 } as Record<string, number>;
  const wrong: Record<string, string[]> = {};
  for (const r of results) {
    if (!ok(r)) continue;
    const slot = pick(r);
    if (slot === undefined) continue;
    const o = outcome(slot, r);
    counts.n++; counts[o]++;
    if (o !== "ok") (wrong[o] ??= []).push(`${r.caseId}(${slot ?? "invalid"})`);
  }
  return { ...counts, acceptable: +(counts.ok! / Math.max(1, counts.n)).toFixed(3), wrong };
};
const stance = (pick: (r: Result) => boolean | undefined) => {
  const ans = results.filter((r) => ok(r) && pick(r) !== undefined);
  return { n: ans.length, accuracy: +(ans.filter((r) => pick(r) === r.stance).length / Math.max(1, ans.length)).toFixed(3) };
};
const plain = (r: Result) => r.stance ? undefined : r;
const summary = {
  pairs: rows.length, errors: results.filter((r) => r.error).length, judge, review, prompt: CARD_PROMPT_VERSION,
  // 生产规则（relate.ts cardSlot）：两个模型同一方向各答一遍
  production: tally((r) => plain(r) && r.judge !== undefined && r.review !== undefined ? cardSlot(r.judge, r.review, r.conf?.[1]) : undefined),
  judgeOnly: tally((r) => plain(r) ? r.judge : undefined),
  reviewOnly: tally((r) => plain(r) ? r.review : undefined),
  // 现行规则（两次 SAME_OCCURRENCE 才折）作对照
  today: tally((r) => plain(r) ? (r.prodFold ? "ABOUT_CARD" : "SEPARATE") : undefined),
  stanceJudge: stance((r) => r.stanceJudge), stanceReview: stance((r) => r.stanceReview),
};
console.log("\n== 汇总 ==\n" + JSON.stringify(summary, null, 2));
const outPath = values.out ?? path.resolve(REPO_ROOT, values.gold!).replace(/\.jsonl$/, ".slot-result.json");
writeFileSync(outPath, JSON.stringify({ summary, results }, null, 2));
console.log("写好 " + outPath);
await closeDb();
process.exit(0);
