// The database's sources against the manifest (industry/sources.json). Seed only adds, so a source retired or
// switched off in the manifest keeps collecting until its row is changed by hand (2026-11-30: one went on for
// two days and 175 of its reprints reached 精选). Pure: the day's comparison and its test read the same rule.
export type DriftKind = "dbOnManifestMissing" | "dbOnManifestOff" | "manifestOnDbMissing" | "manifestOnDbOff";

export interface SourceDrift {
  manifest: number;
  database: number;
  problems: { kind: DriftKind; id: string; name: string | null }[];
}

/** One side as the comparison reads it: a row of `sources`, or an entry of the manifest. */
export interface DriftSide {
  id: string;
  name?: string | null;
  kind?: string;
  enabled: boolean;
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
    } else if (row.enabled && !entry.enabled) problems.push(of("dbOnManifestOff", id));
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
