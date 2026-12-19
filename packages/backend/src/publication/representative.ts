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
 * takes the card outright; else the latest account carrying sources nobody had before; else the
 * trusted-outlet track; and in the leftover track the account with the most followers holds it
 * (KOL/大V 替代小卡拉米，站长 2026-12-13), earliest first among equal or unknown followings. A later
 * report that merely restates the same public occasion (a call, a filing everyone quotes) never takes
 * it, however trusted its outlet.
 */
export function holdSeatRepresentative<T extends RepresentativeRow>(rows: T[]): T | null {
  if (rows.length === 0) return null;
  // 同秒并列（同账号一次扫描写的两帖）必须有一个确定的胜负，否则结算写库后下次读取
  // 行序一翻就「漂移」震荡（2026-12-13 fact 12335 实录）：时间并列时按 article_id 定序。
  // 部分读取层保留本名 article_id，部分用 id 别名。
  const byId = (a: T, b: T) => (a.article_id ?? a.id ?? "").localeCompare(b.article_id ?? b.id ?? "");
  const byTime = (a: T, b: T) => a.timeline_at.getTime() - b.timeline_at.getTime() || byId(a, b);
  const byTimeDesc = (a: T, b: T) => b.timeline_at.getTime() - a.timeline_at.getTime() || byId(a, b);
  // 当事人 = 官方一手源、owner 匹配的发言者，以及高管/官方号微博（独立源清单，站长 12-01 起的 102 个；
  // 跨主体的清单成员不算——12-05 余岳峰案，subjectMismatch 判负后落到媒体轨）。
  const party = rows.filter((r) => representativePriority(r) === 0).sort(byTime)[0];
  if (party) return party;
  const fuller = rows.filter((r) => representativePriority(r) === 1).sort(byTimeDesc)[0];
  if (fuller) return fuller;
  // 权威媒体的原创稿（非转述）压过普通来源的首报（站长 11-29：当事人 > 权威媒体 > 发布早）。
  const authority = rows.filter((r) => representativePriority(r) === 2).sort(byTime)[0];
  if (authority) return authority;
  // 兜底轨里分量大的账号拿卡：KOL、大V 替代小卡拉米（站长 2026-12-13）。量纲随渠道
  // （X 粉丝数、微博认证档 1/0），没有分量的（历史条目、普通媒体）排在有分量的后面，
  // 同分量按发布早；微博与媒体的先后不在这里——有媒体先报时微博稿已在折叠规则里
  // 让出（rules.ts seatCandidates）。
  const byFollowers = (a: T, b: T) => (b.author_followers ?? -1) - (a.author_followers ?? -1) || byTime(a, b);
  // 有非转述稿时，转述不能靠账号分量抢卡。全是转述时也不以粉丝数改变首报。
  const original = rows.filter((r) => !r.restates_others);
  return original.length ? original.sort(byFollowers)[0]! : [...rows].sort(byTime)[0]!;
}

export type RepresentativeRow = Partial<RepresentativeIdentity> & {
  id?: string;
  article_id?: string;
  source_id?: string | null;
  body_mode: "full" | "summary";
  score: number | null;
  timeline_at: Date;
};

