// One fact's seats: the rule publish.ts settles publications.seat by, and the report it gives the card to
// on the home timeline, written once. The settling, the dry run of scripts/reseat-all.ts and the daily
// check (operations/selection-health.ts) read the same functions, so none of them can fall behind the
// other (the dry run once elected a late Weibo post the settling had folded, and listed it as a drift).
import { sql } from "../db.ts";
import { holdSeatRepresentative, REPRESENTATIVE_COLUMNS, type RepresentativeIdentity, type RepresentativeRow } from "./representative.ts";
import { isIndependentSelectedSource, latestWeiboBySource, seatCandidates } from "./rules.ts";
import { ownFactEvidenceCondition } from "./scope.ts";

// `p` (a publication) came after the press had reported: a public, eligible non-Weibo reading of its fact —
// or of its fact's story, alias `f` — is older than it. Two probes, each on an index: written as one
// condition ORed across the join, the planner could only read every earlier public report once per row
// (2026-12-26: a 190-post Weibo fact took seconds a settle, and grouping outran its lease).
const storyPress = sql`(EXISTS (SELECT 1 FROM publications p2
  WHERE p2.fact_id = f.id AND p2.visibility = 'public' AND p2.eligible AND p2.channel <> 'weibo' AND p2.timeline_at < p.timeline_at)
  OR EXISTS (SELECT 1 FROM publications p2 JOIN facts f2 ON f2.id = p2.fact_id
  WHERE f2.story_id = f.story_id AND p2.visibility = 'public' AND p2.eligible AND p2.channel <> 'weibo' AND p2.timeline_at < p.timeline_at))`;

/** What the seat rule reads of a publication. Joins: `p` publications, `s` sources, `f` the report's own fact. */
export const CANDIDATE_COLUMNS = sql`p.article_id, p.source_id, p.channel, p.score, p.timeline_at, ${REPRESENTATIVE_COLUMNS},
  CASE WHEN p.channel = 'weibo' THEN ${storyPress} ELSE false END AS "storyPress"`;
export const SEAT_COLUMNS = sql`${CANDIDATE_COLUMNS}, p.seat,
  (p.selected AND p.visibility = 'public' AND ${ownFactEvidenceCondition()}) AS holds`;

export interface SeatRow extends RepresentativeIdentity {
  article_id: string;
  source_id: string;
  channel: string;
  score: number | null;
  timeline_at: Date;
  seat: boolean;
  /** Selected, public and still evidence of its fact: a report the fact's card can go to. */
  holds: boolean;
  /** The press reported the story earlier than this report. */
  storyPress: boolean;
}

/**
 * The report holding a fact's card among its selected reports: Weibo folds first (rules.ts seatCandidates —
 * it yields to the press that reported the story earlier), then the three-track representative of those
 * still standing. Null when every report folds: the fact has no card.
 */
export function cardHolder<T extends RepresentativeRow & { channel: string; source_id: string; storyPress?: boolean }>(reports: T[]): T | null {
  const eligible = seatCandidates(reports);
  return eligible.length ? holdSeatRepresentative(eligible) : null;
}

/**
 * The seat each of a fact's publications holds by the current rule. A report outside the selected set
 * holds one as well (no seated read lists it); among the selected public reports the card holder takes
 * the fact's seat, and a Weibo account keeps one for its latest post only while nothing folds it.
 */
export function seatsOf<T extends SeatRow>(rows: readonly T[]): Map<T, boolean> {
  const holders = rows.filter((r) => r.holds);
  const holder = cardHolder(holders);
  const latest = latestWeiboBySource(holders.filter((r) => r.channel === "weibo"));
  const sameFactPress = holders.some((r) => r.channel !== "weibo");
  return new Map(rows.map((r) => [r, !r.holds || r.article_id === holder?.article_id
    || (r.channel === "weibo" ? latest.get(r.source_id) === r && !sameFactPress && !r.storyPress && !isIndependentSelectedSource(r.source_id) : false)]));
}

/** The publications of a fact whose seat is not what the rule gives them now: what scripts/reseat-all.ts lists and settles again. */
export function seatDrift<T extends SeatRow>(rows: readonly T[]): T[] {
  const seats = seatsOf(rows);
  return rows.filter((row) => seats.get(row) !== row.seat);
}
