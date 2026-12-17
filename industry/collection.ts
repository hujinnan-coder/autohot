// Feeder lists Top Gear headlines and links only. The origin refuses server-side page reads.
export const HEADLINE_INDEXES = new Set(["web-topgear-uk"]);

// Keep these supplemental feeds on their publisher-supplied text, without paid page recovery.
export const FEED_ONLY_SOURCES = new Set(["rss-bevolt", "rss-flotauto", "rss-leblogauto"]);

// The official endpoint returns a persistent HTTP challenge from the production network.
export function refusalDelayMinutes(id: string, error: string): number | null {
  return id === "rss-largus" && error === "HTTP 403" ? 1440 : null;
}
