// One piece of news, one card (站长 2026-12-20：一件事一张卡；同一件事的各个阶段分开，每个阶段一张卡；
// 产品自己的价格、技术、配置不论谁说的都属于产品所在的卡；老板的一次受访、一场讲话是一张卡).
// Grouping judges every report once, as it arrives, against a fact's first report, so the moment a report
// is about to open a card it is compared with the cards readers already see, as a reader sees them: the
// cards of its own event line first, whatever their similarity, then the cards most like it. Two models
// read each pair the same way round, A the card and B the report. About the card, the report joins that
// card's fact and the seat rule settles who faces it, the party involved first; the next stage, the report
// opens a card and the card it moved past retires; anything else, the report opens a card of its own. A
// statement by a party is also read against the cards of the days before it, for the same party's earlier
// statement. On a month of real cards the pair prompt that already decides merges found such repeats at
// precision 0.93 and recall 0.88 from this similarity up; most of them were history and composites,
// which no other step ever compared with a card.
import { modelRoute } from "../editorial/models.ts";
import { compareOccurrence } from "@aihot/industry/topic-occurrences";
import { sql, type Db, type Tx } from "../db.ts";
import { isWeiboPlaceholderUrl } from "../lib/url.ts";
import { chatJson } from "../providers/llm.ts";
import { completeReceipt } from "../providers/receipts.ts";
import { republishTx, type PublishOptions } from "../publication/publish.ts";
import { echoesOfIndependent, independentOfEcho } from "../publication/rules.ts";
import { ownFactEvidenceCondition, seatedCondition } from "../publication/scope.ts";
import { CANDIDATE_COLUMNS, cardHolder, type SeatRow } from "../publication/seats.ts";
import { factCards, lineCards, recallCards, stanceCards, type CardLine, type CardRow } from "./recall.ts";
import {
  CARD_PROMPT_VERSION, CARD_SYSTEM, CardPairSchema, PAIR_SYSTEM, PairSchema, RELATE_PROMPT_VERSION, STANCE_FOLD_PROMPT_VERSION, STANCE_FOLD_SYSTEM,
  StanceFoldSchema, STORY_REVIEW_MIN_CONFIDENCE, TIE_MIN_CONFIDENCE, cardSlot, describeReport, normalizeSlot, pairUser, reportText,
  type ReportView, type Slot,
} from "./relate.ts";

/** Below this, two reports of one piece of news are rare and analyses of one filing common. */
// 0.75 (was 0.78): cross-angle retellings of one patent/filing (e.g. "华为WIPO专利公布" vs "尊界SUV专利图曝光")
// embedded at 0.75-0.773 on 12-29 and never even faced the judge. CARD_TOP=5 and compareOccurrence still bound cost.
const CARD_MIN_COSINE = 0.75;
const CARD_TOP = 5;
/**
 * The same party's earlier statement shares its speaker, not its topic, so its bar is far below the
 * same-news recall: of the 229 cards of 12-16 to 12-21, 97% had a card at least this like in the 72 hours
 * before them, and one boss's statements ranked first and fourth.
 */
const STANCE_MIN_COSINE = 0.5;
const STANCE_CARD_TOP = 4;
/**
 * Nearly every card has one this like nearby, so only a report that reads as a statement is looked for
 * the same party's earlier one: a verb of speaking in its title, or a title that opens with its speaker.
 */
const STANCE_WORDS = /回应|喊话|表示|谈到|谈及|谈|透露|呼吁|承诺|直言|坦言|批评|反驳|表态|专访|对话|演讲|发文|炮轰|预测|认为|指出|强调|建议|否认|宣称|声称|称|吐槽|警告/u;
const STANCE_SPEAKER = /^[\u4e00-\u9fa5A-Za-z0-9·．.]{2,16}[：:]/u;
export const looksLikeStance = (title: string) => STANCE_WORDS.test(title) || STANCE_SPEAKER.test(title);

export interface Reader {
  articleId: string;
  sourceId: string;
  /** Title, source, time and summary only: what the reader sees, on both sides of the comparison. */
  view: ReportView;
  text: string;
  at: Date;
}

/**
 * A report as it would reach readers, or null when it will not: only one scoring nominated and no
 * editor took out can open a card, so only it pays for the comparison. A Weibo post still on its profile
 * placeholder is not shown either: publication keeps it out of 精选 until its own link is resolved.
 */
export async function readerOf(articleId: string): Promise<Reader | null> {
  const [row] = await sql<{
    source_id: string; source: string; first_party: boolean; title: string; summary: string | null; category: string | null;
    timeline_at: Date; published_at: Date | null; publication_time: string | null; url: string;
  }[]>`
    SELECT p.source_id, s.name AS source, (s.tier = 'T1') AS first_party, p.title, p.summary, p.category,
      p.timeline_at, p.published_at, a.publication_time, a.url
    FROM publications p JOIN articles a ON a.id = p.article_id JOIN sources s ON s.id = p.source_id
    WHERE p.article_id = ${articleId} AND p.visibility = 'public' AND p.selection_candidate AND s.participation_mode = 'editorial'`;
  if (!row || isWeiboPlaceholderUrl(row.url)) return null;
  return {
    articleId, sourceId: row.source_id, text: reportText(row.title, row.summary), at: row.timeline_at,
    view: { title: row.title, source: row.source, firstParty: row.first_party, at: row.published_at, publicationTime: row.publication_time,
      summary: row.summary, category: row.category },
  };
}

/** Why a report stays out of 精选: the title is what the reader has already seen. */
export const alreadyOnCard = (title: string) => `读者已在精选看过同一条新闻：${title}`;
/** Why the reports of a card leave 精选 when the event has moved on: the title is the card that tells the next stage. */
export const stagePassed = (title: string) => `这件事已进入下一阶段「${title}」，上一阶段的卡片到此为止`;

/**
 * What a reader sees of a card or a report, the same on both sides of every comparison. No category and no
 * frame: a pair read here by grouping and again by the sweep is then the same request, and the second read is free.
 */
const viewOf = (r: { title: string; source: string; firstParty: boolean; at: Date | null; publicationTime?: string | null; summary: string | null }): ReportView =>
  ({ title: r.title, source: r.source, firstParty: r.firstParty, at: r.at, publicationTime: r.publicationTime, summary: r.summary });

/** The review model reads the pair the other way round. */
async function sameNews(reader: Reader, card: CardRow): Promise<boolean> {
  if (compareOccurrence(reader.view)(card) === "different") return false;
  const subject = `article:${reader.articleId}:card:${card.article_id}`;
  const shown = viewOf(card);
  const first = await chatJson({
    ...await modelRoute("group"), purpose: "group_card", subject, promptVersion: RELATE_PROMPT_VERSION,
    system: PAIR_SYSTEM, user: pairUser(shown, reader.view), schema: PairSchema, temperature: 0, maxTokens: 400,
  });
  await completeReceipt(sql, first.receiptId);
  if (first.data.relation !== "SAME_OCCURRENCE" || first.data.confidence < TIE_MIN_CONFIDENCE) return false;
  const second = await chatJson({
    ...await modelRoute("groupReview"), purpose: "group_card_review", subject, promptVersion: RELATE_PROMPT_VERSION,
    system: PAIR_SYSTEM, user: pairUser(reader.view, shown), schema: PairSchema, temperature: 0, maxTokens: 400,
  });
  await completeReceipt(sql, second.receiptId);
  return second.data.relation === "SAME_OCCURRENCE" && second.data.confidence >= STORY_REVIEW_MIN_CONFIDENCE;
}

const recall = (reader: Reader, sources: { only?: string[] }) => recallCards(reader.articleId, reader.text, reader.at, null, sources, CARD_MIN_COSINE, CARD_TOP);

async function firstSame(reader: Reader, cards: CardRow[]): Promise<CardRow | null> {
  for (const card of cards) if (await sameNews(reader, card)) return card;
  return null;
}

/** The card of a fact its other reports fold under, with the identity its holder speaks for (or null when it has none). */
export async function factCard(factId: number, queryId: string) {
  const rows = await sql<Omit<SeatRow, "holds" | "seat">[]>`
    SELECT ${CANDIDATE_COLUMNS} FROM publications p JOIN sources s ON s.id = p.source_id JOIN facts f ON f.id = p.fact_id
    WHERE p.fact_id = ${factId} AND p.article_id <> ${queryId} AND ${seatedCondition(new Date())}`;
  return cardHolder(rows);
}

/** The card of the author's own article telling this post's news, whatever fact the two share. Grouping
 *  already putting them in one fact settles it without a comparison (反馈 2723: the comparison missed
 *  a pair grouping had joined, and both cards went out).
 */
export async function ownArticleOnCard(reader: Reader, ownFact: number | null): Promise<CardRow | null> {
  const article = independentOfEcho(reader.sourceId);
  if (!article) return null;
  const [same] = ownFact === null ? [] : await factCards(reader.articleId, ownFact, [article]);
  return same ?? firstSame(reader, await recall(reader, { only: [article] }));
}

/** The cards an independent source's article replaces: its author's posts telling the same news, in its fact or found by comparison. */
export async function echoesOnCard(reader: Reader, ownFact: number | null): Promise<CardRow[]> {
  const only = echoesOfIndependent(reader.sourceId);
  if (!only.length) return [];
  const echoes = ownFact === null ? [] : await factCards(reader.articleId, ownFact, only);
  for (const card of await recall(reader, { only })) {
    if (!echoes.some((echo) => echo.article_id === card.article_id) && await sameNews(reader, card)) echoes.push(card);
  }
  return echoes;
}

/** A card's report as its reader saw it, to be read against another card (the card sweep). */
export const readerOfCard = (card: CardRow): Reader => ({
  articleId: card.article_id, sourceId: card.source_id, view: viewOf(card), text: reportText(card.title, card.summary), at: card.at ?? new Date(),
});

export interface Meeting {
  card: CardRow;
  /** ABOUT_CARD：并进这张卡。NEXT_STAGE：开新卡，这张卡随之过期。 */
  slot: Exclude<Slot, "SEPARATE">;
}

/**
 * Where a report stands to a card readers have already seen: about that card, the next stage of what it
 * tells, or another piece of news. Both models read the pair the same way round, A the card and B the
 * report: the next stage is a direction.
 */
export async function facing(reader: Reader, card: CardRow): Promise<Slot> {
  if (compareOccurrence(reader.view)(card) === "different") return "SEPARATE";
  const subject = `article:${reader.articleId}:card:${card.article_id}`;
  const user = pairUser(viewOf(card), viewOf(reader.view));
  const read = async (route: "group" | "groupReview", purpose: string) => {
    const res = await chatJson({
      ...await modelRoute(route), purpose, subject, promptVersion: CARD_PROMPT_VERSION,
      system: CARD_SYSTEM, user, schema: CardPairSchema, temperature: 0, maxTokens: 600,
    });
    await completeReceipt(sql, res.receiptId);
    return { slot: normalizeSlot(res.data.slot), confidence: res.data.confidence };
  };
  const first = await read("group", "group_card");
  // 另一件事不看复核怎么说都是另一件事，不再付第二次。
  if (first.slot === null || first.slot === "SEPARATE") return "SEPARATE";
  const second = await read("groupReview", "group_card_review");
  return cardSlot(first.slot, second.slot, second.confidence);
}

/**
 * The card this report is about, or the one whose stage it advances: null when the cards around it all
 * tell other news. Its own line's cards come first, newest first, then the cards most like it; the first
 * that is not another piece of news decides. Nothing is written here: a failed call leaves the report
 * waiting, not a duplicate out.
 */
export async function meetsCard(reader: Reader, ownFact: number | null, line: CardLine | null): Promise<Meeting | null> {
  const cards = new Map<string, CardRow>();
  for (const card of line ? await lineCards(reader.articleId, line, ownFact, reader.at) : []) cards.set(card.article_id, card);
  for (const card of await recallCards(reader.articleId, reader.text, reader.at, ownFact, {}, CARD_MIN_COSINE, CARD_TOP)) {
    if (!cards.has(card.article_id)) cards.set(card.article_id, card);
  }
  for (const card of cards.values()) {
    const slot = await facing(reader, card);
    if (slot !== "SEPARATE") return { card, slot };
  }
  return null;
}

/**
 * Whether the report joins a card that already is the same party's statement: one interview, one card,
 * whatever it talks about, unless the new statement discloses something that is news of its own
 * (站长 2026-12-20：李斌透露要收购英伟达这种量级的才单独成卡). Both models must say it joins.
 */
async function stanceFolds(reader: Reader, card: CardRow): Promise<boolean> {
  if (compareOccurrence(reader.view)(card) === "different") return false;
  const subject = `article:${reader.articleId}:stance:${card.article_id}`;
  const user = `${describeReport(viewOf(card), "报道 A")}\n\n${describeReport(viewOf(reader.view), "报道 B")}\n\n报道 B 是否并进报道 A 这张卡？`;
  const read = async (route: "group" | "groupReview", purpose: string) => {
    const res = await chatJson({
      ...await modelRoute(route), purpose, subject, promptVersion: STANCE_FOLD_PROMPT_VERSION,
      system: STANCE_FOLD_SYSTEM, user, schema: StanceFoldSchema, temperature: 0, maxTokens: 400,
    });
    await completeReceipt(sql, res.receiptId);
    return res.data.fold;
  };
  const first = await read("group", "group_card");
  return first && await read("groupReview", "group_card_review");
}

/**
 * The card of the same party's earlier statement that this statement joins, or null. Only a report that
 * reads as a statement is asked (looksLikeStance); a card the relation judge called other news is still
 * read, since two statements of one party are one card though their topics differ.
 */
export async function stanceCard(reader: Reader, ownFact: number | null): Promise<CardRow | null> {
  if (!looksLikeStance(reader.view.title)) return null;
  for (const card of await stanceCards(reader.articleId, reader.text, reader.at, ownFact, STANCE_MIN_COSINE, STANCE_CARD_TOP)) {
    if (await stanceFolds(reader, card)) return card;
  }
  return null;
}

/**
 * The selected public reports that can hold a fact's card and may leave 精选 by a ruling: a card retires by
 * all of them going, since retiring the holder alone hands the seat to the next one. A report an editor
 * selected stays whatever a ruling says (publish.ts), so it is not listed.
 */
export async function cardReports(factId: number, db: Db = sql): Promise<string[]> {
  return (await db<{ article_id: string }[]>`
    SELECT p.article_id FROM publications p WHERE p.fact_id = ${factId} AND p.selected AND p.visibility = 'public' AND ${ownFactEvidenceCondition()}
      AND NOT EXISTS (SELECT 1 FROM editorial_overrides o WHERE o.article_id = p.article_id AND o.fields->>'selected' = 'true')`)
    .map((r) => r.article_id);
}

/** A card gives way, to the report telling the same news or to the next stage: it stays readable in 全部动态. */
export async function retireCardTx(tx: Tx, articleId: string, reason: string, options?: Pick<PublishOptions, "deferSeats">): Promise<void> {
  await tx`UPDATE articles SET selection_adds_value = false, selection_value_reason = ${reason} WHERE id = ${articleId}`;
  await republishTx(tx, articleId, options);
}

/** Whether a report folds under the card: a card with a fact in a live story takes it, an independent source's as any other. */
export const foldsUnder = (card: CardRow): card is CardRow & { fact_id: number; story_id: number } =>
  card.fact_id !== null && card.story_id !== null;
