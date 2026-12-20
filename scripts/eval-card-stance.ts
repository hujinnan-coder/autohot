// Evaluates the statement judge of events/cards.ts on a user-supplied gold set of statement pairs: A a card
// that already is a party's statement, B a new statement. The production system prompt, schema and
// two-model rule are used (both must say it joins). Which cards are offered is the code's part — only a
// report that reads as a statement is asked, and only the cards of the 72 hours before it.
// Gold: fold = B joins A's card.
// Usage: MODEL_CALLS_ENABLED=true node --env-file=.env scripts/eval-card-stance.ts --pairs .data/stance-gold.jsonl [--concurrency 2] [--out result.json]
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { REPO_ROOT } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";
import { modelFor } from "@aihot/backend/editorial/models";
import { STANCE_FOLD_PROMPT_VERSION, STANCE_FOLD_SYSTEM, StanceFoldSchema, describeReport, type ReportView } from "@aihot/backend/events/relate";
import { chatJson } from "@aihot/backend/providers/llm";
import { completeReceipt } from "@aihot/backend/providers/receipts";
import { pmap, positiveInt } from "./eval-tools.ts";

const { values } = parseArgs({ options: { pairs: { type: "string" }, concurrency: { type: "string", default: "2" }, out: { type: "string" } } });
const concurrency = positiveInt(values.concurrency!, "concurrency");

const Report = z.object({
  title: z.string(), source: z.string(), firstParty: z.boolean().optional(), publishedAt: z.string().nullable(), summary: z.string().nullable(),
  frame: z.object({ subject: z.string().nullable(), action: z.string().nullable(), object: z.string().nullable(), occurredAt: z.string().nullable() }).nullable(),
});
const Row = z.object({ caseId: z.string(), fold: z.boolean(), note: z.string().optional(), a: Report, b: Report });
const rows = readFileSync(path.resolve(REPO_ROOT, values.pairs!), "utf8").trim().split("\n").map((line) => Row.parse(JSON.parse(line)));
const toView = (r: z.infer<typeof Report>): ReportView => ({
  title: r.title, source: r.source, firstParty: r.firstParty === true, at: r.publishedAt ? new Date(r.publishedAt) : null, summary: r.summary, frame: r.frame ?? null,
});
const judge = await modelFor("group"), review = await modelFor("groupReview");

const results = await pmap(rows, concurrency, async (row) => {
  const user = `${describeReport(toView(row.a), "报道 A")}\n\n${describeReport(toView(row.b), "报道 B")}\n\n报道 B 是否并进报道 A 这张卡？`;
  const out: Record<string, unknown> = { caseId: row.caseId, fold: row.fold, note: row.note ?? "" };
  try {
    const read = async (model: string, who: string) => {
      const res = await chatJson({ model, purpose: "eval_relation_pair", subject: `stance-gold:${row.caseId}:${who}`, promptVersion: STANCE_FOLD_PROMPT_VERSION,
        system: STANCE_FOLD_SYSTEM, user, schema: StanceFoldSchema, temperature: 0, maxTokens: 300 });
      await completeReceipt(sql, res.receiptId);
      return res.data;
    };
    const [first, second] = [await read(judge, "judge"), await read(review, "review")];
    out.judge = first.fold; out.review = second.fold;
    out.disclosure = [first.disclosure.slice(0, 80), second.disclosure.slice(0, 80)];
  } catch (error) {
    out.error = String(error).slice(0, 300);
  }
  console.log(JSON.stringify(out));
  return out;
});
type R = { caseId: string; fold: boolean; error?: string; judge?: boolean; review?: boolean };
const rate = (pick: (r: R) => boolean | undefined) => {
  const picked = (results as R[]).filter((r) => !r.error && pick(r) !== undefined);
  const wrong = (fold: boolean) => picked.filter((r) => pick(r) === fold && r.fold !== fold).map((r) => r.caseId);
  return { n: picked.length, accuracy: +((picked.length - wrong(true).length - wrong(false).length) / Math.max(1, picked.length)).toFixed(3), wrongFold: wrong(true), missedFold: wrong(false) };
};
const summary = {
  pairs: rows.length, errors: (results as R[]).filter((r) => r.error).length, judge, review, prompt: STANCE_FOLD_PROMPT_VERSION,
  // 生产规则（cards.ts stanceFolds）：两个都判并才并，否则另开
  production: rate((r) => r.judge === r.review ? r.judge : false),
  judgeOnly: rate((r) => r.judge), reviewOnly: rate((r) => r.review),
};
console.log("\n== 汇总 ==\n" + JSON.stringify(summary, null, 2));
const outPath = values.out ?? path.resolve(REPO_ROOT, values.pairs!).replace(/\.jsonl$/, ".result.json");
writeFileSync(outPath, JSON.stringify({ summary, results }, null, 2));
console.log("写好 " + outPath);
await closeDb();
process.exit(0);
