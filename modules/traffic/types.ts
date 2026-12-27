// What the back office reads about the site's traffic (/api/admin/traffic/*). The api and the page's loader
// both type against this file; amounts are counts, times are milliseconds, days are Beijing dates (YYYY-MM-DD).

/** Page views (pv), readers (uv: one reader counted once a day), visits, the visits that saw one page (bounced)
 *  and the time those visits took. */
export interface TrafficTotals {
  pv: number;
  uv: number;
  sessions: number;
  bounced: number;
  durationMs: number;
}

/** One thing counted (a page, a device, a place…): `key` as it is counted, `label` as the back office shows it. */
export interface TrafficRow extends TrafficTotals {
  key: string;
  label: string;
  /** The page's reading time: the sum over the page views that reported one, and how many did. */
  dwellMs: number;
  dwellN: number;
  /** Follows of an original link from this page. */
  outbound: number;
}

export interface TrafficSeriesPoint extends TrafficTotals {
  day: string;
}

export interface TrafficOverview {
  from: string;
  to: string;
  days: number;
  totals: TrafficTotals;
  previous: TrafficTotals;
  /** The range's and the range before it: page views that reported time on the page. A reader's page almost
   *  always does and a program's next to never, so a fetcher loading pages cannot inflate it. */
  read: { current: number; previous: number };
  /** How the range's page views were opened: documents, moves inside the site, reloads. */
  opens: { load: number; spa: number; reload: number };
  series: TrafficSeriesPoint[];
  /** The last day of the range by Beijing hour. */
  hours: Array<{ hour: number; pv: number; uv: number }>;
  /** The last hour by minute, read from the reports themselves. */
  minutes: Array<{ at: string; pv: number; uv: number }>;
  /** Readers with a page view in the last five and the last fifteen minutes. */
  active: { five: number; fifteen: number };
  /** The range's most read pages, where its visits came from and what was searched: each day's counts summed. */
  top: TrafficRow[];
  sources: TrafficRow[];
  search: TrafficRow[];
  /** Where the range's readers are, as their network addresses were read when they reported: provinces, cities and
   *  carriers, most readers first. A place not known reads as unknown; the readers are each day's, summed. */
  places: { totals: { regions: number; cities: number; networks: number }; regions: TrafficRow[]; cities: TrafficRow[]; networks: TrafficRow[] };
  /** The first day ever counted: before it there is nothing to compare with. */
  firstDay: string | null;
  /** When the day's counts were last made. */
  updated: string;
  /** When this was read: the last hour is drawn back from here. */
  now: string;
}

export interface TrafficPages {
  date: string;
  types: TrafficRow[];
  pages: TrafficRow[];
  /** The original links readers followed, most followed first. */
  outbound: TrafficRow[];
  /** The page whose readers are asked about by where they came from, if any. */
  page: string | null;
  /** Where the readers of `page` came from. */
  refs: TrafficRow[];
  /** The day's page views: what each page's count is a share of. */
  total: number;
}

export interface TrafficSources {
  date: string;
  /** Where visits came from, read off each visit's first page. */
  groups: TrafficRow[];
  /** Where page views came from, each page on its own: a move inside the site is a source here. Only views are added up. */
  views: TrafficRow[];
  hosts: TrafficRow[];
  entries: TrafficRow[];
  /** What readers searched for on the site. */
  search: TrafficRow[];
}

export interface TrafficAudience {
  date: string;
  devices: TrafficRow[];
  browsers: TrafficRow[];
  versions: TrafficRow[];
  systems: TrafficRow[];
  apps: TrafficRow[];
  languages: TrafficRow[];
  screens: TrafficRow[];
  countries: TrafficRow[];
  regions: TrafficRow[];
  cities: TrafficRow[];
  /** The carriers and clouds the readers' networks belong to. */
  networks: TrafficRow[];
}

export interface TrafficBrowsers {
  from: string;
  to: string;
  updated: string;
  /** Only days with counts for the site, including today while it grows. */
  days: string[];
  browsers: Array<{
    key: string; label: string; pv: number; uv: number;
    daily: Array<{ day: string; pv: number; uv: number }>;
  }>;
  /** Updating a browser does not change the visitor id, so only views are additive across versions. */
  versions: Array<{ key: string; label: string; browser: string; pv: number }>;
  apps: Array<{ key: string; label: string; pv: number }>;
  /** Readers with page views or engagement in the last 15 minutes, independent of the selected range. */
  active: Array<{ key: string; label: string; uv: number }>;
}

export interface McpUsage {
  accounted: number;
  unclassified: number;
  rows: Array<{ operation: string; outcome: string; tool: string; channel: string; signal: string; hits: number }>;
  landings: Array<{ channel: string; signal: string; pv: number; first: number; engaged: number; outbound: number }>;
  /** Executions at disconnect. No HTTP response delivered, never included in accounted. */
  interrupted?: McpUsage["rows"];
  /** Per landing, independent of the first reader-day attribution. Absent from older API builds. */
  visits?: Array<{ channel: string; signal: string; filtered: boolean; arrivals: number; tenSeconds: number; continued: number; outbound: number }>;
  landingDays: number;
  days: number;
}

export interface TrafficApi {
  mcp?: McpUsage;
  from: string;
  to: string;
  hits: number;
  exits: TrafficRow[];
  clients: TrafficRow[];
  statuses: TrafficRow[];
  /** Beijing today, this API process only, independent of the range. */
  mcpToday?: Array<{ operation: string; status: string; hits: number }>;
  /** Image 502 and 503 counts already included in 5xx. Older hours only have the combined count. */
  mediaErrors: { failed: number; busy: number };
  /** An exit's address: the API's `/api/v1/items/*`, one feed… */
  paths: Array<TrafficRow & { exit: string; exitLabel: string }>;
  /** What the programs, feed readers and AI products read, by exit: `client` is already what the back office shows. */
  byExit: Array<{ exit: string; exitLabel: string; client: string; hits: number }>;
  series: Array<{ at: string; hits: number }>;
}

export interface TrafficStatus {
  accepted: number;
  waiting: number;
  refused: Record<string, number>;
  /** User agents turned away that are not known crawlers, most recent first: a browser that should count but does not shows here. */
  strangers: Array<{ userAgent: string; reports: number }>;
  /** The first day ever counted. */
  firstDay: string | null;
  geo: boolean;
  rawDays: number;
}
