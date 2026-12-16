// In-doubt work. A stopped process leaves "pending" receipts and deliveries: they become
// "unknown" and are never re-sent on their own. Except for timeouts, unknown receipts are released once after
// half an hour without checking the provider's bill, so a lost answer costs at most one repeat; one that
// turns unknown again waits for an authorized manual release with the actual billing state and a note. A released
// receipt lets its request call again, and an article that stopped on it goes back to processing. What such
// a receipt reserved against the cost hard cap stays spent, unless the operator found it was not billed.
// A primary already handed to a backup is retained for billing; only the backup may need recovery.
import { z } from "zod";
import { audit, Conflict } from "../audit.ts";
import { sql, type Tx } from "../db.ts";
import { resumeAfterRelease } from "../jobs/content.ts";
import { sweepUngrouped } from "../jobs/events.ts";
import { retryReleasedReceiptJobs } from "../jobs/queue.ts";
import { closeInterruptedRuns } from "../jobs/runs.ts";
import { markStaleDeliveries } from "../notify/deliver.ts";
import { archiveUnknownReceipt, awaitingRelease, markStalePendingReceipts, releaseUnknownReceipt } from "../providers/receipts.ts";

const AUTO_RELEASE_AFTER_MS = 30 * 60_000;
export const AUTO_RELEASE_NOTE = "自动放行：结果未知超过 30 分钟，未核对是否计费";

async function release(id: number, error: string, actor: string, note: string, billed: boolean | null, expectedAttempts?: number) {
  return sql.begin(async (tx) => {
    if (expectedAttempts !== undefined) {
      const [same] = await tx`SELECT 1 FROM receipts r WHERE id = ${id} AND attempts = ${expectedAttempts}
        AND NOT (${timedOut()}) FOR UPDATE`;
      if (!same) return null;
    }
    const receipt = await releaseUnknownReceipt(tx, id, error, billed);
    if (!receipt) return null;
    const requeued = await resumeAfterRelease(receipt, tx);
    await audit(actor, "receipt.release", `receipt:${id}`, note, { status: "unknown" }, { status: "failed", billed, requeued }, { db: tx });
    return { id, status: "failed", subject: receipt.subject, purpose: receipt.purpose, requeued };
  });
}

const archiveInput = z.object({
  attempts: z.number().int().nonnegative(),
  billed: z.boolean().nullable(),
  note: z.string().trim().min(1).max(2000),
}).strict();

/** A billing review only. In particular it must never write receipt.release: the job sweep watches that action. */
export async function archiveReceipt(id: number, input: unknown, actor: string, transaction?: Tx) {
  z.number().int().positive().parse(id);
  const { attempts, billed, note } = archiveInput.parse(input);
  const archive = async (tx: Tx) => {
    const receipt = await archiveUnknownReceipt(tx, id, attempts);
    if (!receipt) throw new Conflict("回执已变化、已归档或已由备用服务接手，请刷新后核对");
    // Reject the change (including the archive marker) if it would strand outstanding work.
    const article = /^article:([^@:#]+)/.exec(receipt.subject ?? "")?.[1] ?? null;
    const [blocked] = await tx`
      SELECT 1 WHERE EXISTS (SELECT 1 FROM articles WHERE grouping_receipt_id = ${id} AND grouping_status <> 'complete')
         OR EXISTS (SELECT 1 FROM articles WHERE id = ${article} AND processing_state IN ('new','failed'))
         OR EXISTS (SELECT 1 FROM pgboss.job WHERE state = 'failed' AND output->>'receiptId' = ${String(id)})`;
    if (blocked) throw new Conflict("仍有关联内容或失败任务等待处理，不能仅归档");
    const result = { id, ...receipt, attempts, status: "unknown", billed, archived: true, requeued: false };
    await audit(actor, "receipt.archive", `receipt:${id}`, note, { status: "unknown", attempts, archived: false }, result, { db: tx });
    return result;
  };
  return transaction ? archive(transaction) : sql.begin(archive);
}

/** Record verified billing, or explicitly unknown billing for an authorized manual recovery. */
export async function releaseReceipt(id: number, input: { billed: boolean | null; note: string }, actor: string) {
  if (!input.note?.trim()) throw new Error("note is required");
  if (input.billed !== null && typeof input.billed !== "boolean") throw new Error("billed must be true, false or null");
  const [row] = await sql<{ status: string }[]>`SELECT status FROM receipts WHERE id = ${id}`;
  if (!row) return null;
  if (row.status !== "unknown") throw new Conflict("只有结果未知的回执需要人工核对");
  const error = input.billed === null ? `人工放行：计费未知，按授权恢复。${input.note}`
    : `人工核对：${input.billed ? "供应商已计费但结果未取回" : "供应商未计费"}。${input.note}`;
  const result = await release(id, error, actor, input.note, input.billed);
  if (!result) throw new Conflict("回执已变化、已归档或已由备用服务接手，不能放行");
  return result;
}

// A timeout is not permission to buy the answer again. Only retire a finished, empty
// listing round or an optional article step whose downstream processing is complete.
const timedOut = () => sql`coalesce(r.error, '') ~* '(timeout|timed[ -]?out|超时)'`;

async function archiveTimeouts(cutoff: Date) {
  const candidates = await sql<{ id: number; attempts: number; purpose: string }[]>`
    SELECT r.id, r.attempts, r.purpose FROM receipts r
    JOIN receipt_attempts a ON a.receipt_id = r.id AND a.attempt = r.attempts
    WHERE ${awaitingRelease(sql`r`)} AND r.updated_at < ${cutoff} AND ${timedOut()}
      AND a.status = 'unknown' AND a.finished_at IS NOT NULL
      AND (
        (r.service = 'jina' AND r.purpose = 'source_listing' AND EXISTS (
          SELECT 1 FROM fetch_runs f
          WHERE f.source_id = CASE WHEN r.subject LIKE 'source:%' THEN substr(r.subject, 8)
                                   WHEN r.subject ~ '^weibo:[0-9]+$' THEN 'weibopage-' || substr(r.subject, 7) END
            AND f.started_at <= a.started_at AND f.finished_at >= a.finished_at
            AND f.status = 'failed' AND f.new_count = 0 AND f.found_count = 0))
        OR ((r.service, r.purpose) IN (('jina','body_fallback'), ('embedding','embedding'))
            AND r.subject ~ '^article:[a-zA-Z0-9_-]+(@[0-9]+)?$'
            AND EXISTS (SELECT 1 FROM articles art WHERE art.id = split_part(substr(r.subject, 9), '@', 1)
                        AND art.processing_state IN ('analyzed','skipped') AND art.grouping_status = 'complete'))
      )
    ORDER BY r.id LIMIT 200`;
  let archived = 0;
  for (const r of candidates) {
    try {
      await sql.begin(async tx => {
        const listing = r.purpose === "source_listing";
        const note = listing ? "该轮列表采集失败，未产生条目" : "关联文章处理和归组已完成";
        const result = await archiveReceipt(r.id, {
          attempts: r.attempts, billed: null, note: `超时自动归档。${note}，计费未知，不放行、不重试。`,
        }, "ops.recover", tx);
        if (!listing) {
          const article = result.subject?.slice("article:".length).split("@")[0];
          const [done] = await tx`SELECT 1 FROM articles WHERE id = ${article ?? null}
            AND processing_state IN ('analyzed','skipped') AND grouping_status = 'complete' FOR SHARE`;
          if (!done) throw new Conflict("文章仍在处理");
        }
        const [job] = await tx`SELECT 1 FROM pgboss.job WHERE state IN ('created','active','retry')
          AND output->>'receiptId' = ${String(r.id)} LIMIT 1`;
        if (job) throw new Conflict("关联任务尚未结束");
      });
      archived++;
    } catch (error) {
      // A manual action or blocked job leaves this receipt out of the automatic sweep.
      if (!(error instanceof Conflict)) throw error;
    }
  }
  return archived;
}

/**
 * Other unknown receipts older than half an hour are released without checking the bill. A request
 * released this way once and unknown again stays for the admin (the alerts' follow-ups list it).
 * Primaries continued by a backup are not awaiting release: that would revive their old request.
 */
export async function autoReleaseUnknownReceipts(now = Date.now()) {
  const cutoff = new Date(now - AUTO_RELEASE_AFTER_MS);
  const archived = await archiveTimeouts(cutoff);
  const rows = await sql<{ id: number; attempts: number }[]>`
    SELECT r.id, r.attempts FROM receipts r
    WHERE ${awaitingRelease(sql`r`)} AND r.updated_at < ${cutoff} AND NOT (${timedOut()})
      AND NOT EXISTS (SELECT 1 FROM receipt_attempts a WHERE a.receipt_id = r.id AND a.error LIKE ${AUTO_RELEASE_NOTE + "%"})
    ORDER BY r.id LIMIT 200`;
  let released = 0;
  let requeued = 0;
  for (const r of rows) {
    const done = await release(r.id, AUTO_RELEASE_NOTE, "ops.recover", "结果未知，自动放行一次", null, r.attempts);
    if (done) released += 1;
    if (done?.requeued) requeued += 1;
  }
  return { released, requeued, archived };
}

/** ops.recover, every 10 minutes. */
export async function recoverStaleWork() {
  return { runs: await closeInterruptedRuns(), receipts: await markStalePendingReceipts(), released: await autoReleaseUnknownReceipts(), jobs: await retryReleasedReceiptJobs(), grouping: await sweepUngrouped(), deliveries: await markStaleDeliveries() };
}
