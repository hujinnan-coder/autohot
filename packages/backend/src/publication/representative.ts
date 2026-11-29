// A source's T1 label and its authority to speak for an event are separate inputs. The seat goes to
// the party involved first, then to a trusted outlet, then to whoever reported first (站长 2026-11-29).
import { sql } from "../db.ts";
import { entityIdentity } from "../editorial/vocabulary.ts";
import { SELECTION } from "@aihot/industry/selection";

export interface RepresentativeIdentity {
  source_tier: string;
  publisher_role: string | null;
  owner_entity_id: string | null;
  fact_subject: string | null;
}

export const REPRESENTATIVE_COLUMNS = sql`s.tier AS source_tier, s.config->>'publisherRole' AS publisher_role,
  s.owner_entity_id, f.subject AS fact_subject`;

/** The party behind the news itself: an official first-hand source, or the owner the fact is about. */
function speaksForEvent(row: Partial<RepresentativeIdentity>): boolean {
  if (row.source_tier === "T1") return true;
  const owner = entityIdentity(row.owner_entity_id);
  const subjects = row.fact_subject?.split(/[,，、;；+＋&＆/]/u).map((subject) => entityIdentity(subject)) ?? [];
  if (!owner || subjects.some((subject) => !subject) || !subjects.includes(owner)) return false;
  return row.publisher_role === "organization" || row.publisher_role === "person";
}

export function representativePriority(row: Partial<RepresentativeIdentity> & { source_id?: string | null }): number {
  if (speaksForEvent(row)) return 0;
  if (row.source_id && (SELECTION.authoritySources as readonly string[]).includes(row.source_id)) return 1;
  return 2;
}

export type RepresentativeRow = Partial<RepresentativeIdentity> & {
  id?: string;
  article_id?: string;
  source_id?: string | null;
  body_mode: "full" | "summary";
  score: number | null;
  timeline_at: Date;
};

/** 占位三标准（站长 2026-11-29 定）：当事人/源发者 > 权威媒体 > 发布早；同级再比全文、分数。 */
export function pickRepresentative<T extends RepresentativeRow>(rows: T[]): T {
  return [...rows].sort((a, b) => representativePriority(a) - representativePriority(b)
    || a.timeline_at.getTime() - b.timeline_at.getTime()
    || Number(b.body_mode === "full") - Number(a.body_mode === "full")
    || Number(b.score ?? 0) - Number(a.score ?? 0)
    || (a.article_id ?? a.id ?? "").localeCompare(b.article_id ?? b.id ?? ""))[0]!;
}
