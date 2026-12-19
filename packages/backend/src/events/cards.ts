// One piece of news, one card. A card is what a reader sees; everything else in grouping is a guess at
// which reports belong together, made once, as they arrive, against a fact's first report. So the
// moment a report is about to open a new card, it is compared directly with the cards around it, as a
// reader sees them. When both models see the same occurrence the report does not open one: it joins
// the fact of that card, or, having no fact to join (history, a composite) or facing a card with none,
// stays readable in 全部动态. On a month of real cards the pair prompt that already decides merges
// found such repeats at precision 0.93 and recall 0.88 from this similarity up; most of them were
// history and composites, which no other step ever compared with a card.
import { modelRoute } from "../editorial/models.ts";
import { sql, type Tx } from "../db.ts";
import { isWeiboPlaceholderUrl } from "../lib/url.ts";
import { chatJson } from "../providers/llm.ts";
import { completeReceipt } from "../providers/receipts.ts";
import { republishTx } from "../publication/publish.ts";
import { echoesOfIndependent, independentOfEcho, independentSelectedSources, isIndependentSelectedSource } from "../publication/rules.ts";
import { seatedCondition } from "../publication/scope.ts";
import { factCards, recallCards, type CardRow } from "./recall.ts";
import { CANDIDATE_COLUMNS, cardHolder, type SeatRow } from "../publication/seats.ts";
import { PAIR_SYSTEM, PairSchema, RELATE_PROMPT_VERSION, STORY_REVIEW_MIN_CONFIDENCE, TIE_MIN_CONFIDENCE, pairUser, reportText, type ReportView } from "./relate.ts";

/** Below this, two reports of one piece of news are rare and analyses of one filing common. */
const CARD_MIN_COSINE = 0.78;
const CARD_TOP = 5;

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

/** The review model reads the pair the other way round. */
async function sameNews(reader: Reader, card: CardRow): Promise<boolean> {
  const subject = `article:${reader.articleId}:card:${card.article_id}`;
  const shown: ReportView = { title: card.title, source: card.source, firstParty: card.firstParty, at: card.at, publicationTime: card.publicationTime, summary: card.summary };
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

const recall = (reader: Reader, ownFact: number | null, sources: { skip?: string[]; only?: string[] }) =>
  recallCards(reader.articleId, reader.text, reader.at, ownFact, sources, CARD_MIN_COSINE, CARD_TOP);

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

/**
 * The card already telling this report's news, or null. An independent source keeps its own card
 * beside the fact's, so ordinary reports do not compare with it. Asked before anything is written: a
 * failed call leaves the report waiting, not a duplicate out.
 */
export async function seenOnCard(reader: Reader, ownFact: number | null): Promise<CardRow | null> {
  return firstSame(reader, await recall(reader, ownFact, { skip: independentSelectedSources() }));
}

/**
 * The card of the author's own article telling this post's news, whatever fact the two share. Grouping
 * already putting them in one fact settles it without a comparison (反馈 2723: the comparison missed
 * a pair grouping had joined, and both cards went out).
 */
export async function ownArticleOnCard(reader: Reader, ownFact: number | null): Promise<CardRow | null> {
  const article = independentOfEcho(reader.sourceId);
  if (!article) return null;
  const [same] = ownFact === null ? [] : await factCards(reader.articleId, ownFact, [article]);
  return same ?? firstSame(reader, await recall(reader, null, { only: [article] }));
}

/** The cards an independent source's article replaces: its author's posts telling the same news, in its fact or found by comparison. */
export async function echoesOnCard(reader: Reader, ownFact: number | null): Promise<CardRow[]> {
  const only = echoesOfIndependent(reader.sourceId);
  if (!only.length) return [];
  const echoes = ownFact === null ? [] : await factCards(reader.articleId, ownFact, only);
  for (const card of await recall(reader, null, { only })) {
    if (!echoes.some((echo) => echo.article_id === card.article_id) && await sameNews(reader, card)) echoes.push(card);
  }
  return echoes;
}

/** A card gives way to the one telling its news: it stays readable in 全部动态. */
export async function retireCardTx(tx: Tx, articleId: string, title: string): Promise<void> {
  await tx`UPDATE articles SET selection_adds_value = false, selection_value_reason = ${alreadyOnCard(title)} WHERE id = ${articleId}`;
  await republishTx(tx, articleId);
}

/** Whether a report folds under the card: an independent card keeps its place beside the fact's. */
export const foldsUnder = (card: CardRow): card is CardRow & { fact_id: number; story_id: number } =>
  card.fact_id !== null && card.story_id !== null && !isIndependentSelectedSource(card.source_id);
