// A source's T1 label and its authority to speak for an event are separate inputs. The seat goes to
// the party involved first, then to a trusted outlet, then to whoever reported first (站长 2026-11-29).
import { sql } from "../db.ts";
import { entityIdentity, subjectMismatch } from "../editorial/vocabulary.ts";
import { SELECTION } from "@aihot/industry/selection";
import { isIndependentSelectedSource } from "./rules.ts";

export interface RepresentativeIdentity {
  source_tier: string;
  publisher_role: string | null;
  owner_entity_id: string | null;
  fact_subject: string | null;
  source_name?: string | null;
  /** The report carries sources the fact's earlier reports lacked (fact_articles.fuller_source). */
  fuller_source?: boolean | null;
  /** The report only passes on other parties' sources (fact_articles.restates_others). */
  restates_others?: boolean | null;
}

/** Joins: `p` publications, `s` sources, `f` the report's own fact (its membership row is read in a subquery). */
export const REPRESENTATIVE_COLUMNS = sql`s.tier AS source_tier, s.config->>'publisherRole' AS publisher_role,
  s.owner_entity_id, s.name AS source_name, f.subject AS fact_subject,
  (SELECT own_fa.fuller_source FROM fact_articles own_fa WHERE own_fa.fact_id = p.fact_id AND own_fa.article_id = p.article_id) AS fuller_source,
  (SELECT own_fa.restates_others FROM fact_articles own_fa WHERE own_fa.fact_id = p.fact_id AND own_fa.article_id = p.article_id) AS restates_others`;

/** The party behind the news itself: an official first-hand source, or the owner the fact is about.
 *  当事人监控清单（tags=高管/官方号的微博源，站长维护）里的帖子也是当事人表态：个人官宣/回应
 *  与公司官宣同轨（12-04 赵长江案：个人不在公司实体词典，rank 0 判不出，官宣被转发帖压着）。
 *  清单成员要过跨主体校验（vocabulary 的 subjectMismatch）：神龙高管讲特斯拉 FSD（12-05 余岳峰案，
 *  蹭流量帖）不算特斯拉事件的当事人——主体可判且源名/owner 都不指向它时判负。 */
function speaksForEvent(row: Partial<RepresentativeIdentity> & { source_id?: string | null }): boolean {
  if (row.source_tier === "T1") return true;
  if (row.source_id && isIndependentSelectedSource(row.source_id) && !subjectMismatch(row)) return true;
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
  // A report judged both fuller and restating is read as restating (2026-12-08: a 50-point Weibo post took a
  // card from four 58–60 point reports): the flags are kept across regroupings, so both can be set.
  if (row.fuller_source && !row.restates_others) return 1;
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
  // 当事人 = 官方一手源、owner 匹配的发言者，以及高管/官方号微博（独立源清单，站长 12-01 起的 102 个；
  // 跨主体的清单成员不算——12-05 余岳峰案，subjectMismatch 判负后落到媒体轨）。
  const party = rows.filter((r) => representativePriority(r) === 0 || (isIndependentSelectedSource(r.source_id!) && !subjectMismatch(r))).sort(byTime)[0];
  if (party) return party;
  const fuller = rows.filter((r) => representativePriority(r) === 1).sort((a, b) => b.timeline_at.getTime() - a.timeline_at.getTime())[0];
  if (fuller) return fuller;
  // 权威媒体的原创稿（非转述）压过普通来源的首报（站长 11-29：当事人 > 权威媒体 > 发布早）。
  const authority = rows.filter((r) => representativePriority(r) === 2).sort(byTime)[0];
  if (authority) return authority;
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

