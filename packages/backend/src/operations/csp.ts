// The Content-Security-Policy reports visitors' browsers send (apps/api/src/routes/site.ts): one line each, in a
// file per Beijing day under dataDir/csp-reports/. The api's log line goes with its container at the next rebuild,
// and switching the policy from report-only to enforce rests on two clean weeks of these. A day's file takes about
// CSP_DAY_LIMIT_BYTES: the endpoint answers anyone, and a disk nearly full is a worse problem than a report not kept
// (the log line is there meanwhile). The daily retention removes the files after a month; backups leave them out.
import { appendFile, mkdir, readdir, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { beijingDate } from "@aihot/contracts/time";
import { config } from "../config.ts";

/** What one report keeps: the fields of its log line, nothing else from the request. */
export interface CspReport {
  directive?: string;
  blocked?: string;
  page?: string;
  host?: string;
  browser: string;
  os: string;
  source?: string;
  line?: number;
  disposition?: string;
  status?: number;
}

/** About six thousand reports a day. */
export const CSP_DAY_LIMIT_BYTES = 2 * 1024 * 1024;

const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

/** Adds one report to its Beijing day's file. False once that file has no room left for the line. */
export async function keepCspReport(report: CspReport, now = new Date()): Promise<boolean> {
  const dir = path.join(config.dataDir, "csp-reports");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `${beijingDate(now.getTime())}.jsonl`);
  const line = `${JSON.stringify({ at: now.toISOString(), ...report })}\n`;
  const size = await stat(file).then((info) => info.size, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return 0;
    throw error;
  });
  if (size + Buffer.byteLength(line) > CSP_DAY_LIMIT_BYTES) return false;
  await appendFile(file, line);
  return true;
}

/**
 * Removes the day files from before the last thirty Beijing days, today included, and counts the files removed.
 * One that cannot be removed does not keep the others: the error names it once the rest are done.
 */
export async function pruneCspReports(now = new Date()): Promise<number> {
  const dir = path.join(config.dataDir, "csp-reports");
  const oldest = beijingDate(now.getTime() - 29 * 86400_000);
  const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  let removed = 0;
  const left: string[] = [];
  for (const name of names) {
    const day = DAY_FILE.exec(name)?.[1];
    if (!day || day >= oldest) continue;
    try {
      await unlink(path.join(dir, name));
      removed += 1;
    } catch {
      left.push(name);
    }
  }
  if (left.length > 0) throw new Error(`Content-Security-Policy report files not removed: ${left.join(", ")}`);
  return removed;
}
