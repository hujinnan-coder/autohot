// Coarse, aggregate search/AI crawler hit counters reported by the web server once a minute.
// Only fixed bot labels and integer counts are stored (no IP, user agent string, query or URL), in
// settings under one JSON key, keeping the last 30 Beijing days. Read with SQL to track crawl growth.
import { beijingDate, addDays } from "@aihot/contracts/time";
import { sql } from "../db.ts";

const KEY = "seo.bot-crawls";
const KEEP_DAYS = 30;

export const KNOWN_BOTS = [
  "Googlebot", "GoogleOther", "Baiduspider", "bingbot", "Bytespider", "SogouSpider", "360Spider",
  "YandexBot", "DuckDuckBot", "Applebot", "GPTBot", "OAI-SearchBot", "ChatGPT-User", "ClaudeBot",
  "Claude-SearchBot", "Claude-User", "PerplexityBot", "Perplexity-User", "CCBot", "Amazonbot", "MetaExternal", "AhrefsBot", "SemrushBot",
] as const;

const BOT_SET = new Set<string>(KNOWN_BOTS);
export interface BotCountDelta { hits: number; sitemap: number; md: number }
type BotCrawlStore = Record<string, Record<string, BotCountDelta>>;

export async function recordBotCrawls(input: unknown): Promise<{ accepted: number }> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { accepted: 0 };
  const clean: Record<string, BotCountDelta> = {};
  for (const [bot, raw] of Object.entries(input as Record<string, unknown>).slice(0, 64)) {
    if (!BOT_SET.has(bot) || !raw || typeof raw !== "object") continue;
    const v = raw as Record<string, unknown>;
    const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x > 0 ? Math.min(20_000, Math.floor(x)) : 0);
    const hits = num(v.hits);
    if (!hits) continue;
    clean[bot] = { hits, sitemap: num(v.sitemap), md: num(v.md) };
  }
  const bots = Object.keys(clean);
  if (!bots.length) return { accepted: 0 };

  const today = beijingDate(new Date());
  await sql.begin(async (tx) => {
    const [row] = await tx<{ value: BotCrawlStore | null }[]>`SELECT value FROM settings WHERE key = ${KEY} FOR UPDATE`;
    const store: BotCrawlStore = row?.value && typeof row.value === "object" ? { ...row.value } : {};
    const dayEntry: Record<string, BotCountDelta> = { ...(store[today] ?? {}) };
    for (const bot of bots) {
      const prev = dayEntry[bot] ?? { hits: 0, sitemap: 0, md: 0 };
      const d = clean[bot]!;
      dayEntry[bot] = { hits: prev.hits + d.hits, sitemap: prev.sitemap + d.sitemap, md: prev.md + d.md };
    }
    store[today] = dayEntry;
    const minDay = addDays(today, -KEEP_DAYS);
    const pruned: BotCrawlStore = {};
    for (const [day, entry] of Object.entries(store)) if (day >= minDay) pruned[day] = entry;
    await tx`INSERT INTO settings (key, value, updated_by)
      VALUES (${KEY}, ${tx.json(pruned as never)}, 'web-bots')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = 'web-bots'`;
  });
  return { accepted: bots.length };
}
