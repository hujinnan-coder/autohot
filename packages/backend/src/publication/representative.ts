// A source's T1 label and its authority to speak for an event are separate inputs. The seat goes to
// the party involved first, then to a trusted outlet, then — among what remains — to the account with
// the most followers, earliest first among equals (站长 2026-11-29、2026-12-13).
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
  /** 账号分量（X 的粉丝数 / 微博的认证档位 1·0），采集时快照；普通媒体与历史条目为空。 */
  author_followers?: number | null;
  /** The report carries sources the fact's earlier reports lacked (fact_articles.fuller_source). */
  fuller_source?: boolean | null;
  /** The report only passes on other parties' sources (fact_articles.restates_others). */
  restates_others?: boolean | null;
}

/** Joins: `p` publications, `s` sources, `f` the report's own fact (its membership row is read in a subquery). */
export const REPRESENTATIVE_COLUMNS = sql`s.tier AS source_tier, s.config->>'publisherRole' AS publisher_role,
  s.owner_entity_id, s.name AS source_name, f.subject AS fact_subject, p.author_followers,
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
  if (row.publisher_role !== "organization" && row.publisher_role !== "person") return false;
  const owner = entityIdentity(row.owner_entity_id);
  if (!owner) return false;
  const subjects = row.fact_subject?.split(/[,，、;；+＋&＆/]/u).map((subject) => entityIdentity(subject)) ?? [];
  return subjects.includes(owner) && subjects.every(Boolean);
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

/** 同档里只有信源更全的稿件取最新。普通稿优先原创，原创间才比账号分量，全是转述时保留首报。 */
function winsTie(a: RepresentativeRow, b: RepresentativeRow, priority: number): boolean {
  if (priority === 3) {
    if (!!a.restates_others !== !!b.restates_others) return !a.restates_others;
    const followers = (a.author_followers ?? -1) - (b.author_followers ?? -1);
    if (!a.restates_others && followers) return followers > 0;
  }
  const time = a.timeline_at.getTime() - b.timeline_at.getTime();
  if (time) return priority === 1 ? time > 0 : time < 0;
  // 同秒按文章编号定序，避免结算与读取因返回行序不同而选出不同的代表。
  return (a.article_id ?? a.id ?? "").localeCompare(b.article_id ?? b.id ?? "") < 0;
}

/** 每篇报道只判一次优先级，按当事人、信源更全、权威媒体、普通稿的顺序选代表。 */
export function holdSeatRepresentative<T extends RepresentativeRow>(rows: T[]): T | null {
  if (rows.length < 2) return rows[0] ?? null;
  let best = rows[0]!;
  let bestPriority = representativePriority(best);
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i]!;
    const priority = representativePriority(row);
    if (priority < bestPriority || (priority === bestPriority && winsTie(row, best, priority))) {
      best = row;
      bestPriority = priority;
    }
  }
  return best;
}

export type RepresentativeRow = Partial<RepresentativeIdentity> & {
  id?: string;
  article_id?: string;
  source_id?: string | null;
  body_mode: "full" | "summary";
  score: number | null;
  timeline_at: Date;
};

