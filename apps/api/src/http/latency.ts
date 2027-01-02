// Only registered route templates. Never retain a URL, id, query, IP or request header.
const routes = new Set([
  "/api/site/timeline", "/api/site/story-hubs/recent", "/api/site/stories/:publicId",
  "/api/site/story-hubs/neighbors/:publicId", "/api/site/topics", "/api/site/topics/:slug",
  "/api/site/topics/:slug/reports", "/api/site/topics/:slug/events", "/api/site/story-hubs/topic/:slug",
]);

export function latencyWindow() {
  const data = new Map<string, { bins: Map<number, number>; count: number; errors: number; slow: number; maxMs: number }>();
  return {
    record(route: string | undefined, ms: number, status: number) {
      if (!route || !routes.has(route) || !Number.isFinite(ms) || ms < 0) return;
      const row = data.get(route) ?? { bins: new Map<number, number>(), count: 0, errors: 0, slow: 0, maxMs: 0 };
      // Bound memory even for extremely slow routes. Max is always uncapped.
      const bin = Math.min(60_000, Math.round(ms));
      row.bins.set(bin, (row.bins.get(bin) ?? 0) + 1);
      row.count++;
      if (status >= 500) row.errors++;
      if (ms >= 1000) row.slow++;
      row.maxMs = Math.max(row.maxMs, Math.round(ms));
      data.set(route, row);
    },
    drain() {
      const result = Array.from(data, ([route, { bins, count, errors, slow, maxMs }]) => {
        const sorted = Array.from(bins).sort(([a], [b]) => a - b);
        function percentile(p: number) {
          let left = Math.ceil(count * p / 100);
          for (const [ms, n] of sorted) if ((left -= n) <= 0) return ms;
          return maxMs;
        }
        return { route, count, errors, slow, p50: percentile(50), p95: percentile(95), p99: percentile(99), maxMs };
      });
      data.clear();
      return result;
    },
  };
}
