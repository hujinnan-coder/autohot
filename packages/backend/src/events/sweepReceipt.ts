import { shutdownSignal } from "../lib/shutdown.ts";
import { ReceiptUnknownError } from "../providers/receipts.ts";

// A sweep can continue with independent pairs. An unknown verdict grants no permission
// to retire or merge, and its receipt must keep blocking another paid attempt.
export function deferUnknown(receiptIds: number[], pass = { lostAnswer: false }) {
  return (error: unknown): null => {
    if (!(error instanceof ReceiptUnknownError)) throw error;
    shutdownSignal.signal.throwIfAborted();
    // Only newly lost responses have a cause. On the second one in this job, surface the
    // outage instead of spending on more pairs. Old unknowns still cost nothing to skip.
    if (error.cause !== undefined) {
      if (pass.lostAnswer) throw error;
      pass.lostAnswer = true;
    }
    receiptIds.push(error.receiptId);
    return null;
  };
}
