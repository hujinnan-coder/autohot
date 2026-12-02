// A source's T1 label and its authority to speak for an event are separate inputs. The seat goes to
// the party involved first, then to a trusted outlet, then to whoever reported first (站长 2026-11-29).
import { sql } from "../db.ts";
import { entityIdentity } from "../editorial/vocabulary.ts";
import { SELECTION } from "@aihot/industry/selection";
import { isIndependentSelectedSource } from "./rules.ts";

export interface RepresentativeIdentity {
  source_tier: string;
  publisher_role: string | null;
  owner_entity_id: string | null;
  fact_subject: string | null;
  /** The report carries sources the fact's earlier reports lacked (fact_articles.fuller_source). */
  fuller_source?: boolean | null;
  /** The report only passes on other parties' sources (fact_articles.restates_others). */
  restates_others?: boolean | null;
}

/** Joins: `p` publications, `s` sources, `f` the report's own fact (its membership row is read in a subquery). */
export const REPRESENTATIVE_COLUMNS = sql`s.tier AS source_tier, s.config->>'publisherRole' AS publisher_role,
  s.owner_entity_id, f.subject AS fact_subject,
  (SELECT own_fa.fuller_source FROM fact_articles own_fa WHERE own_fa.fact_id = p.fact_id AND own_fa.article_id = p.article_id) AS fuller_source,
  (SELECT own_fa.restates_others FROM fact_articles own_fa WHERE own_fa.fact_id = p.fact_id AND own_fa.article_id = p.article_id) AS restates_others`;

/** The party behind the news itself: an official first-hand source, or the owner the fact is about. */
function speaksForEvent(row: Partial<RepresentativeIdentity>): boolean {
  if (row.source_tier === "T1") return true;
  const owner = entityIdentity(row.owner_entity_id);
  const subjects = row.fact_subject?.split(/[,，、;；+＋&＆/]/u).map((subject) => entityIdentity(subject)) ?? [];
  if (!owner || subjects.some((subject) => !subject) || !subjects.includes(owner)) return false;
  return row.publisher_role === "organization" || row.publisher_role === "person";
}

/**
 * 当事人 > 最全（掌握了此前报道没有的信源）> 权威媒体 > 其他。最全压过权威名单：权威媒体转述别人的
 * 信源不算全，不在名单里的媒体拿到独家信源才算（站长 2026-12-02：爆料、求证、官宣三条轨道）。
 */
export function representativePriority(row: Partial<RepresentativeIdentity> & { source_id?: string | null }): number {
  if (speaksForEvent(row)) return 0;
  if (row.fuller_source) return 1;
  // A trusted outlet passing on someone else's sources speaks with that source's authority, not its own.
  if (row.source_id && !row.restates_others && (SELECTION.authoritySources as readonly string[]).includes(row.source_id)) return 2;
  return 3;
}

/** Whether the report stands for the party involved or for a trusted account of the news (not an ordinary report). */
export const speaksWithAuthority = (row: Partial<RepresentativeIdentity> & { source_id?: string | null }): boolean => representativePriority(row) < 3;

/**
 * The report that holds a fact's card — the three tracks (站长 2026-12-02): the party itself speaking
 * takes the card outright; else the latest account carrying sources nobody had before; else whoever
 * reported the news first holds it as the newest track. A later report that merely restates the same
 * public occasion (a call, a filing everyone quotes) never takes it, however trusted its outlet.
 */
export function holdSeatRepresentative<T extends RepresentativeRow>(rows: T[]): T | null {
  if (rows.length === 0) return null;
  const byTime = (a: T, b: T) => a.timeline_at.getTime() - b.timeline_at.getTime();
  // 当事人 = 官方一手源、owner 匹配的发言者，以及高管/官方号微博（独立源清单，站长 12-01 起的 102 个）。
  const party = rows.filter((r) => representativePriority(r) === 0 || isIndependentSelectedSource(r.source_id!)).sort(byTime)[0];
  if (party) return party;
  const fuller = rows.filter((r) => r.fuller_source).sort((a, b) => b.timeline_at.getTime() - a.timeline_at.getTime())[0];
  if (fuller) return fuller;
  return [...rows].sort(byTime)[0]!;
}

export type RepresentativeRow = Partial<RepresentativeIdentity> & {
  id?: string;
  article_id?: string;
  source_id?: string | null;
  body_mode: "full" | "summary";
  score: number | null;
  timeline_at: Date;
};

/** 占位标准（站长 2026-11-29、12-02 定）：当事人 > 最全 > 权威媒体 > 发布早；同级再比全文、分数。 */
export function pickRepresentative<T extends RepresentativeRow>(rows: T[]): T {
  return [...rows].sort((a, b) => representativePriority(a) - representativePriority(b)
    || a.timeline_at.getTime() - b.timeline_at.getTime()
    || Number(b.body_mode === "full") - Number(a.body_mode === "full")
    || Number(b.score ?? 0) - Number(a.score ?? 0)
    || (a.article_id ?? a.id ?? "").localeCompare(b.article_id ?? b.id ?? ""))[0]!;
}
