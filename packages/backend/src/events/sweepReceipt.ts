import { ReceiptUnknownError } from "../providers/receipts.ts";

// A sweep can continue with independent pairs. An unknown verdict grants no permission
// to retire or merge, and its receipt must keep blocking another paid attempt.
export function deferUnknown(receiptIds: number[]) {
  return (error: unknown): null => {
    if (!(error instanceof ReceiptUnknownError)) throw error;
    receiptIds.push(error.receiptId);
    return null;
  };
}
