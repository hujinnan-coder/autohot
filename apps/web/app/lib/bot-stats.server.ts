// Aggregate, non-identifying search/AI crawler hit counter. Classifies known bot User-Agent labels in
// memory and flushes totals to the api at most once per minute (the timer is unref'd so it never keeps a
// process or test open). Never blocks or delays a request, and never sends IP addresses or full UAs.

const BOT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/OAI-SearchBot/i, "OAI-SearchBot"],
  [/ChatGPT-User/i, "ChatGPT-User"],
  [/GPTBot/i, "GPTBot"],
  [/Perplexity-User/i, "Perplexity-User"],
  [/PerplexityBot/i, "PerplexityBot"],
  [/Claude-SearchBot/i, "Claude-SearchBot"],
  [/Claude-User/i, "Claude-User"],
  [/ClaudeBot|Claude-Web/i, "ClaudeBot"],
  [/Bytespider/i, "Bytespider"],
  [/Baiduspider/i, "Baiduspider"],
  [/GoogleOther/i, "GoogleOther"],
  [/Googlebot/i, "Googlebot"],
  [/bingbot|BingPreview/i, "bingbot"],
  [/Sogou/i, "SogouSpider"],
  [/360Spider|HaosouSpider/i, "360Spider"],
  [/YandexBot/i, "YandexBot"],
  [/DuckDuckBot/i, "DuckDuckBot"],
  [/Applebot/i, "Applebot"],
  [/CCBot/i, "CCBot"],
  [/Amazonbot/i, "Amazonbot"],
  [/Meta-ExternalAgent|facebookexternalhit/i, "MetaExternal"],
  [/AhrefsBot/i, "AhrefsBot"],
  [/SemrushBot/i, "SemrushBot"],
];

type Bucket = { hits: number; sitemap: number; md: number };
let pending: Record<string, Bucket> = {};
let pendingHits = 0;
let timer: ReturnType<typeof setInterval> | null = null;
let flushing = false;

async function flush(): Promise<void> {
  if (flushing || pendingHits === 0) return;
  flushing = true;
  const snapshot = pending;
  pending = {};
  pendingHits = 0;
  try {
    const base = (process.env.API_BASE_URL || "http://127.0.0.1:3001").replace(/\/+$/, "");
    // Not under /api/, which the web server proxies for visitors: this path only works from inside.
    const res = await fetch(`${base}/internal/bot-crawls`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(snapshot),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`bot stats api ${res.status}`);
    await res.arrayBuffer().catch(() => {});
  } catch {
    // Keep unsent counts for the next minute, bounded so a long api outage never grows memory.
    for (const [bot, b] of Object.entries(snapshot)) {
      const prev = pending[bot] ?? { hits: 0, sitemap: 0, md: 0 };
      pending[bot] = { hits: Math.min(50_000, prev.hits + b.hits), sitemap: prev.sitemap + b.sitemap, md: prev.md + b.md };
      pendingHits += b.hits;
    }
    if (pendingHits > 200_000) { pending = {}; pendingHits = 0; }
  } finally {
    flushing = false;
  }
}

/** Count one request (call after origin-pull authentication so direct-IP impostors are excluded). */
export function trackBotRequest(method: string | undefined, pathname: string, userAgent: string | undefined): void {
  if (method !== "GET" && method !== "HEAD" || !userAgent) return;
  for (const [pattern, bot] of BOT_PATTERNS) {
    if (!pattern.test(userAgent)) continue;
    if (pendingHits > 200_000) return;
    const b = pending[bot] ?? { hits: 0, sitemap: 0, md: 0 };
    b.hits += 1;
    if (pathname.includes("sitemap")) b.sitemap += 1;
    if (pathname.startsWith("/md/") || pathname.endsWith(".md")) b.md += 1;
    pending[bot] = b;
    pendingHits += 1;
    break;
  }
  if (!timer) {
    timer = setInterval(() => { void flush(); }, 60_000);
    timer.unref();
  }
}
