import type { AdminNavCounts } from "@aihot/contracts/admin";
import { MODULES } from "@aihot/site/modules";
import { sql } from "../db.ts";
import { awaitingRelease } from "../providers/receipts.ts";

/** Items waiting for the admin, on the navigation. */
export async function navCounts(): Promise<AdminNavCounts> {
  const applications = MODULES.some((module) => module.name === "reader-accounts")
    ? sql`, (SELECT count(*)::int FROM reader_applications WHERE status = 'pending') AS "readerApplications"`
    : sql``;
  const [c] = await sql<AdminNavCounts[]>`
    SELECT (SELECT count(*)::int FROM feedback WHERE status = 'new') AS feedback,
           (SELECT count(*)::int FROM sources WHERE enabled AND health = 'failing') AS sources,
           (SELECT count(*)::int FROM receipts WHERE ${awaitingRelease()}) + (SELECT count(*)::int FROM deliveries WHERE status = 'unknown') AS runs
           ${applications}`;
  return c!;
}
