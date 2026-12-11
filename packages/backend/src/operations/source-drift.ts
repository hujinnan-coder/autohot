// The day's comparison of the database's sources with the manifest (sources/drift.ts), kept with the runs as
// ops.source-drift: it no longer depends on an operator's machine being awake at half past nine (2026-12-07 to
// 12-11: five days without one). The alert layer reports what it finds. Reads only.
import { readFileSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "../config.ts";
import { sql } from "../db.ts";
import { sourceDriftOf, type SourceDrift } from "../sources/drift.ts";

export async function checkSourceDrift(): Promise<SourceDrift> {
  const database = await sql<{ id: string; name: string | null; kind: string; enabled: boolean }[]>`SELECT id, name, kind, enabled FROM sources`;
  const { sources } = JSON.parse(readFileSync(path.join(REPO_ROOT, "industry/sources.json"), "utf8")) as { sources: { id: string; name?: string; enabled?: boolean }[] };
  // An entry without `enabled` is on.
  return sourceDriftOf(database, sources.map((entry) => ({ id: entry.id, name: entry.name, enabled: entry.enabled !== false })));
}
