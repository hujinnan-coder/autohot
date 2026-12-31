import type { HotBoardRow } from "@aihot/contracts/site";
import { cached } from "../lib/cache.ts";
import { escapeXml } from "../lib/text.ts";
import { boardRows, latestHotRanking } from "./hot.ts";
import { siteUrl } from "./links.ts";

type Signal = Pick<HotBoardRow, "trend" | "trendPct" | "badges" | "sourceCount"> & { title: string };

// The first eligible pick makes the watch tab indexable. Subsequent deduplication
// and presentation order cannot remove it.
export function boardPaths(rows: Signal[]): string[] {
  const up = (r: Signal) => r.trend === "up" && r.trendPct !== null;
  const fresh = (r: Signal) => r.badges.includes("new");
  const watch = rows.some(r => r.sourceCount >= 2 && r.title.trim() &&
    (fresh(r) || r.badges.includes("surge") || (up(r) && r.trendPct! > 0)));
  return [...(watch ? ["/hot?tab=watch"] : []), ...(rows.some(up) ? ["/hot?tab=rising"] : []),
    ...(rows.some(fresh) ? ["/hot?tab=new"] : [])];
}

// The worker snapshot outlives the public board. Read only public signals,
// without fetching images, participants or sparklines.
const boards = cached(async () => {
  const ranking = await latestHotRanking();
  if (!ranking) return [];
  const more = await boardRows(ranking);
  return boardPaths([...ranking.entries, ...more.map(r => ({ ...r, title: r.story.title }))]);
}, { freshMs: 30_000, maxStaleMs: 30_000 });

export async function pagesWithBoards(xml: string): Promise<string> {
  if (!xml.includes(`<loc>${escapeXml(siteUrl("/hot"))}</loc>`)) return xml;
  const paths = await boards.get();
  const entries = paths.map(path => `<url><loc>${escapeXml(siteUrl(path))}</loc><changefreq>hourly</changefreq></url>`);
  return xml.replace("</urlset>", entries.join("") + "</urlset>");
}
