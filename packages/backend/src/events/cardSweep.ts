// The card sweep (cards.sweep, hourly): what grouping does as each report arrives, read again over the
// cards that are already on screen. A launch burst opened several cards for one happening before a
// report ever faced its line's cards (12-19: one ET5T launch as ten cards), and a fact gains its card
// later when a report of it is selected after the fact was joined — a path that compares nothing. Every
// event line with two cards or more in the last CARD_DAYS days — a story, and the stories of one product
// — has its cards read pairwise, by when their facts began, a later one against each earlier one, by the
// judge of cards.ts. A card that
// tells what another card tells gives way to it; a card the event has moved past gives way to the next
// stage. Nothing is merged: a card gives way by its selected reports leaving 精选 one article at a time,
// because moving the reports of a busy fact holds its locks for minutes (12-20). Pairs that have not
// changed cost nothing (receipts), so an hourly run pays only where a line actually moved.
import { deferUnknown } from "./sweepReceipt.ts";
import { audit } from "../audit.ts";
import { sql } from "../db.ts";
import { representativePriority } from "../publication/representative.ts";
import { CANDIDATE_COLUMNS, type SeatRow } from "../publication/seats.ts";
import { alreadyOnCard, cardReports, facing, readerOfCard, retireCardTx, stagePassed } from "./cards.ts";
import { CARD_DAYS, recentCards, type SweptCard } from "./recall.ts";
import type { Slot } from "./relate.ts";

/** How many pairs a sweep reads of one line, and of one run; the rest is read at the next hour. Sixteen
 * lets one run settle a launch burst whole — the stage card against every card it moved past. */
const LINE_PAIRS = 16;
const RUN_PAIRS = 60;

export interface CardSweepResult {
  /** `story:<id>`, or `product:<key>` for the stories of one product. */
  line: string;
  slot: Slot;
  /** fold: one card told what the other does. expire: the event moved past the older card. */
  action: "fold" | "expire" | "kept";
  newer: string;
  older: string;
  /** When the two facts began, the later card first. */
  began: [Date, Date];
  /** The card that gives way: the earlier one when the event moved past it, otherwise as foldOf settles it. */
  away: "newer" | "older" | null;
  /** The reports that left 精选, or that would in a run without `apply`. */
  retired: string[];
  /** Why a pair was read and nothing done (both cards stay). */
  note?: string;
}

/** What stands behind a card: whether the party involved holds it, and how many selected reports its fact
 * carries now. The card's own depth, not what the fact gathered over its life — a cardless stretch keeps
 * pulling reports into the fact (12-21: one LS9 fact took in a 119-report licence story after its card had
 * been retired), and that pile must not outweigh another card's two. */
async function standing(card: SweptCard): Promise<{ party: boolean; reports: number }> {
  const [row] = await sql<(Omit<SeatRow, "holds" | "seat"> & { reports: number })[]>`
    SELECT ${CANDIDATE_COLUMNS}, (SELECT count(*)::int AS reports FROM publications q WHERE q.fact_id = p.fact_id AND q.selected AND q.visibility = 'public') AS reports
    FROM publications p JOIN sources s ON s.id = p.source_id JOIN facts f ON f.id = p.fact_id
    WHERE p.article_id = ${card.article_id}`;
  return { party: !!row && representativePriority(row) === 0, reports: Number(row?.reports ?? 0) };
}

/**
 * How two cards telling one thing settle, the way grouping settles a report that arrives after its card:
 * the fact that began first keeps its card and the later one gives way. Two things turn that round, each
 * something grouping does too. The party's own card is the one readers follow — it takes another card's
 * face; two of the party's own both stay, a party's report never leaving 精选 by a ruling. A later fact that
 * has gathered more reports than the earlier one is where the reports went: a one-report roundup of a
 * 28-report conclusion gives way to it, not the other way round. The seat rule told across two facts
 * answers none of this (12-21: it would have retired an ET5T launch for a report of the boss defending the car).
 */
async function foldOf(older: SweptCard, newer: SweptCard): Promise<{ away: SweptCard; stays: SweptCard } | null> {
  const [first, second] = await Promise.all([standing(older), standing(newer)]);
  if (second.party) return first.party ? null : { away: older, stays: newer };
  if (first.party || second.reports <= first.reports) return { away: newer, stays: older };
  return { away: older, stays: newer };
}

/** One report leaves 精选 on its own, under its row lock: the card it held passes to the next candidate of its fact, or to nobody. */
async function retire(articleId: string, reason: string, action: string, after: Record<string, unknown>): Promise<void> {
  await sql.begin(async (tx) => {
    const [before] = await tx<{ selection_adds_value: boolean | null }[]>`SELECT selection_adds_value FROM articles WHERE id = ${articleId} FOR UPDATE`;
    await retireCardTx(tx, articleId, reason);
    await audit("grouping", action, `content:${articleId}`, reason, { addsValue: before?.selection_adds_value ?? null }, after, { db: tx });
  });
}

/** The card of a fact gives way: every report of the fact that can hold it leaves 精选 (`apply`), and the audit says which card it gave way to. */
async function giveWay(card: SweptCard, kept: SweptCard, action: "fold" | "expire", apply: boolean): Promise<string[]> {
  const ids = await cardReports(card.fact_id!);
  const reason = action === "expire" ? stagePassed(kept.title) : alreadyOnCard(kept.title);
  if (apply) for (const id of ids) await retire(id, reason, action === "expire" ? "content.expire-card" : "content.retire-card", { card: kept.title, kind: action });
  return ids;
}

/**
 * The sweep. Without `apply` nothing is written: the decisions are returned for a look first (scripts/sweep-cards.ts).
 * `line` reads one event line only (`story:<id>` or `product:<key>`).
 */
export async function sweepCards(opts: { apply?: boolean; line?: string; lines?: string[] } = {}): Promise<{ lines: number; pairs: number; folded: number; expired: number; blockedReceipts: number[]; results: CardSweepResult[] }> {
  const wanted = opts.lines ?? (opts.line ? [opts.line] : null);
  const lines = new Map<string, SweptCard[]>();
  for (const card of await recentCards(CARD_DAYS)) {
    for (const line of [`story:${card.story_id}`, ...(card.product_key ? [`product:${card.product_key}`] : [])]) {
      if (wanted && !wanted.includes(line)) continue;
      lines.set(line, [...(lines.get(line) ?? []), card]);
    }
  }
  const blockedReceipts: number[] = [];
  const skipUnknown = deferUnknown(blockedReceipts);
  const results: CardSweepResult[] = [];
  const read = new Set<string>();
  // A fact whose card gave way in this run is left out of the pairs still to be read.
  const gone = new Set<number>();
  let pairs = 0, folded = 0, expired = 0;
  for (const [line, cards] of lines) {
    if (cards.length < 2) continue;
    let inLine = 0;
    for (let i = 0; i < cards.length - 1 && inLine < LINE_PAIRS && pairs < RUN_PAIRS; i++) {
      for (let j = i + 1; j < cards.length && inLine < LINE_PAIRS && pairs < RUN_PAIRS; j++) {
        const newer = cards[i]!, older = cards[j]!;
        if (gone.has(newer.fact_id!) || gone.has(older.fact_id!) || read.has(`${newer.fact_id}:${older.fact_id}`)) continue;
        read.add(`${newer.fact_id}:${older.fact_id}`);
        const slot = await facing(readerOfCard(newer), older).catch(skipUnknown);
        pairs++; inLine++;
        if (slot === null) continue;
        const result: CardSweepResult = { line, slot, action: "kept", newer: newer.title, older: older.title, began: [newer.fact_began, older.fact_began], away: null, retired: [] };
        if (slot === "NEXT_STAGE") {
          result.action = "expire";
          result.away = "older";
          result.retired = await giveWay(older, newer, "expire", opts.apply === true);
          gone.add(older.fact_id!);
          expired++;
        } else if (slot === "ABOUT_CARD") {
          const fold = await foldOf(older, newer);
          if (!fold) {
            result.note = "两张都是当事方自己的卡，都留着";
            results.push(result);
            continue;
          }
          result.action = "fold";
          result.away = fold.away === newer ? "newer" : "older";
          // Whichever card gives way, the reason names the card that stays.
          result.retired = await giveWay(fold.away, fold.stays, "fold", opts.apply === true);
          gone.add(fold.away.fact_id!);
          folded++;
        }
        if (result.action !== "kept" || result.note) results.push(result);
      }
    }
    if (pairs >= RUN_PAIRS) break;
  }
  return { lines: [...lines.values()].filter((cards) => cards.length >= 2).length, pairs, folded, expired, blockedReceipts, results };
}
