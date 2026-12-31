import type { HotBoardRow, HotResponse } from "@aihot/contracts/site";

// Use the ranking's own six-hour signals. A new listing alone does not tell us
// when the story broke, and discussion can pick up without a new fact.
export function watchReason(row: HotBoardRow): string | null {
  if (row.badges.includes("new")) return "近 6 小时首次报道";
  if (row.badges.includes("surge")) return "近 6 小时讨论集中";
  if (row.trend === "up" && row.trendPct !== null && row.trendPct > 0) return "近 6 小时热度上升";
  return null;
}

/** First take one story for each reason, then fill vacancies in heat order. */
export function watchPicks(hot: HotResponse): HotBoardRow[] {
  if (!hot.computedAt) return [];
  const ids = new Set<string>();
  const titles = new Set<string>();
  const reasons = new Set<string>();
  const picks: HotBoardRow[] = [];
  const remaining: HotBoardRow[] = [];
  for (const row of [...hot.entries, ...(hot.more ?? [])]) {
    const reason = watchReason(row);
    if (!reason || row.sourceCount < 2) continue;
    const { publicId, title } = row.story;
    const key = title.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
    if (!key || ids.has(publicId) || titles.has(key)) continue;
    ids.add(publicId);
    titles.add(key);
    if (reasons.has(reason)) remaining.push(row);
    else picks.push(row);
    reasons.add(reason);
    if (picks.length === 3) break;
  }
  return picks.concat(remaining).slice(0, 3).sort((a, b) => a.rank - b.rank);
}
