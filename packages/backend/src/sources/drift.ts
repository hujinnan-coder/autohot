// The database's sources against the manifest (industry/sources.json). Seed only adds, so a source retired or
// switched off in the manifest keeps collecting until its row is changed by hand (2026-11-30: one went on for
// two days and 175 of its reprints reached 精选). Pure: the day's comparison and its test read the same rule.
import { isDeepStrictEqual } from "node:util";
import { excludeAutoSelection } from "@aihot/industry/selection";
import { configFieldName } from "./config-keys.ts";

export type DriftKind = "dbOnManifestMissing" | "dbOnManifestOff" | "manifestOnDbMissing" | "manifestOnDbOff" | "configMismatch";

export interface SourceDrift {
  manifest: number;
  database: number;
  problems: { kind: DriftKind; id: string; name: string | null; fields?: string[]; adminEdits?: string[];
    autoSelection?: "unexpectedlyAllowed" | "unexpectedlyBlocked" }[];
}

/** One side as the comparison reads it: a row of `sources`, or an entry of the manifest. */
export interface DriftSide {
  id: string;
  name?: string | null;
  kind?: string;
  tier?: string;
  enabled: boolean;
  tags?: string[];
  participation_mode?: string;
  site_fulltext?: boolean;
  syndicate_fulltext?: boolean;
  config?: unknown;
  adminBefore?: { config?: unknown; kind?: string; tier?: string } | null;
}

function fieldsOf(row: DriftSide, target: Partial<DriftSide>): string[] {
  const changed = new Set<string>();
  if (target.kind && row.kind !== target.kind) changed.add("kind");
  for (const field of ["tier", "participation_mode", "site_fulltext", "syndicate_fulltext"] as const) {
    if (target[field] !== undefined && row[field] !== target[field]) changed.add(field);
  }
  if (target.tags && !isDeepStrictEqual([...(row.tags ?? [])].sort(), [...target.tags].sort())) changed.add("tags");
  if (target.config === undefined || isDeepStrictEqual(row.config, target.config)) return [...changed];
  const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
  if (!object(row.config) || !object(target.config)) return [...changed, "config"];
  for (const key of new Set([...Object.keys(row.config), ...Object.keys(target.config)])) {
    const a = row.config[key], b = target.config[key];
    if (isDeepStrictEqual(a, b)) continue;
    if (object(a) && object(b)) {
      for (const sub of new Set([...Object.keys(a), ...Object.keys(b)])) {
        if (!isDeepStrictEqual(a[sub], b[sub])) changed.add(configFieldName(key, sub));
      }
    } else changed.add(configFieldName(key));
  }
  return [...changed].sort();
}

export function sourceDriftOf(database: readonly DriftSide[], manifest: readonly DriftSide[]): SourceDrift {
  const rows = new Map(database.map((row) => [row.id, row]));
  // Read as seed reads it: of two entries with one id, the first is the one.
  const entries = new Map<string, DriftSide>();
  for (const entry of manifest) if (!entries.has(entry.id)) entries.set(entry.id, entry);
  const problems: SourceDrift["problems"] = [];
  const of = (kind: DriftKind, id: string) => ({ kind, id, name: rows.get(id)?.name ?? entries.get(id)?.name ?? null });
  for (const [id, row] of rows) {
    const entry = entries.get(id);
    if (!entry) {
      // Readers a module keeps for an outside site (kind external) live in the database alone: not drift.
      if (row.enabled && row.kind !== "external") problems.push(of("dbOnManifestMissing", id));
    } else {
      if (row.enabled && !entry.enabled) problems.push(of("dbOnManifestOff", id));
      const fields = fieldsOf(row, entry);
      if (!fields.length) continue;
      // 仅标出最近一次管理操作真正改变、且当前值仍吻合的字段。清单可能随后修改过，不能直接消警。
      const adminEdits = row.adminBefore ? fieldsOf(row, row.adminBefore).filter(key => fields.includes(key)) : [];
      const problem: SourceDrift["problems"][number] = { ...of("configMismatch", id), fields };
      if (adminEdits.length) problem.adminEdits = adminEdits;
      if (row.enabled && entry.enabled && row.kind && entry.kind) {
        const blocked = excludeAutoSelection({ kind: row.kind, tags: row.tags });
        if (blocked !== excludeAutoSelection({ kind: entry.kind, tags: entry.tags })) {
          problem.autoSelection = blocked ? "unexpectedlyBlocked" : "unexpectedlyAllowed";
        }
      }
      problems.push(problem);
    }
  }
  for (const entry of entries.values()) {
    if (!entry.enabled) continue;
    const row = rows.get(entry.id);
    if (!row) problems.push(of("manifestOnDbMissing", entry.id));
    else if (!row.enabled) problems.push(of("manifestOnDbOff", entry.id));
  }
  problems.sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
  return { manifest: entries.size, database: database.length, problems };
}
