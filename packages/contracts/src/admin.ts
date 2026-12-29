// Admin API (/api/admin/*): what each back-office endpoint returns, shared by the api's admin
// functions and the admin pages. Only administrators reach it; it changes with the admin UI and is
// never a public contract. Rows mirror their SQL columns (snake_case); timestamps are ISO strings.

/** Where signing in leads when the visitor was not headed anywhere. Only a site with admin pages has a sign-in. */
export const SIGN_IN_HOME = "/admin";

/**
 * A path on this site to go to after signing in; anything else (other hosts, protocol-relative, schemes) is
 * SIGN_IN_HOME. So is a path too long for a Location header: a reverse proxy's default response header buffer
 * is a few kilobytes, and an overflowing response is an error page.
 */
export function safeReturn(target: string): string {
  try {
    // A proxy's login redirect may pass the whole original URL; only its path and query count.
    const path = /^https?:\/\//i.test(target) ? ((u) => `${u.pathname}${u.search}`)(new URL(target)) : target;
    // The URL parser drops tabs and newlines and reads a backslash as a slash, as browsers do.
    const u = new URL(path, "http://return.invalid");
    const kept = `${u.pathname}${u.search}`;
    // Check what is returned, not only what came in: resolved dot segments can leave "//" in front.
    const here = (p: string) => new URL(p, "http://return.invalid").host === "return.invalid";
    return path.startsWith("/") && here(path) && here(kept) && kept.length <= 2000 ? kept : SIGN_IN_HOME;
  } catch {
    return SIGN_IN_HOME;
  }
}

declare const iso: unique symbol;

/** An ISO 8601 time in a JSON body. The pages read it as a string; the api may produce it from a Date. */
export type Timestamp = string & { readonly [iso]: true };

/**
 * What the api may hand to JSON.stringify for a body of type T: a Date or an ISO string where the body
 * carries a Timestamp, everything else exactly as declared. Backend functions return `BeforeJson<AdminX>`;
 * the pages read `AdminX`.
 */
export type BeforeJson<T> = T extends Timestamp ? string | Date : T extends readonly (infer U)[] ? BeforeJson<U>[] : T extends object ? { [K in keyof T]: BeforeJson<T[K]> } : T;

export interface AdminMe {
  name: string;
  csrf: string;
  dev: boolean;
}

export interface AdminPresentationRefresh {
  revision: number;
  version: string;
  ready: boolean;
  applied: boolean;
  changed: boolean;
  reason: string | null;
  images: { before: number; after: number };
  links: { before: number; after: number };
  translation: "absent" | "reused" | "source" | "blocked";
}

export interface AdminRerun {
  step: "extract" | "analyze" | "group" | "presentation";
  preview?: boolean;
  version?: string;
}

/** Items waiting for the admin, shown on the navigation. */
export type AdminNavCounts = Partial<Record<"feedback" | "sources" | "runs" | "readerApplications", number>>;

export interface AdminStoryTarget {
  title: string;
  reportCount: number;
}

/** One manual change (audit_log), as a history list shows it. */
export interface AdminAuditEntry {
  created_at: Timestamp;
  actor: string;
  action: string;
  reason: string | null;
  before: unknown;
  after: unknown;
}

export interface AdminAuditRow extends AdminAuditEntry {
  id: number;
  subject: string | null;
}

export interface AdminAudit {
  page: number;
  rows: AdminAuditRow[];
}

// Sources

/** Ordinary collectors may replace one another while retaining a source's identity and history. */
export const REPLACEABLE_SOURCE_KINDS = ["rss", "web_list", "json_list"] as const;
export type ReplaceableSourceKind = typeof REPLACEABLE_SOURCE_KINDS[number];
export const canPreviewSource = (kind: string) => kind === "x_search" || REPLACEABLE_SOURCE_KINDS.some(k => k === kind);

export interface AdminSourceUpdate {
  patch: Partial<Pick<AdminSource, "name" | "enabled" | "interval_minutes" | "tier" | "selection_class" | "participation_mode" | "signal_group_id" | "owner_entity_id" | "site_fulltext" | "syndicate_fulltext" | "tags" | "uses">> & (
    { kind?: never; config?: Record<string, unknown> } | { kind: ReplaceableSourceKind; config: Record<string, unknown> }
  );
  version: string;
  /** Original values of edited fields. Collector activity also changes updated_at. */
  previous?: Partial<AdminSource>;
  reason?: string;
}

export interface AdminSourceRow {
  id: string;
  name: string;
  kind: string;
  tier: string;
  selection_class: string | null;
  participation_mode: string;
  uses: string[];
  enabled: boolean;
  health: string;
  fail_count: number;
  interval_minutes: number;
  last_ok_at: Timestamp | null;
  last_fetch_at: Timestamp | null;
  last_error: string | null;
  first_party: boolean;
  next_fetch_at: Timestamp | null;
  items_7d: number;
  selected_30d: number;
}

export interface InitialSourceScope {
  version: string;
  choices: { id: string; name: string; limit: number | null }[];
  restorable: number;
}

export interface AdminSources {
  preview?: { collecting: boolean; models: boolean; pending: number; articles: number; monthlyCNY: number | null; scope?: InitialSourceScope };
  page: number;
  rows: AdminSourceRow[];
  totals: { total: number; enabled: number; failing: number; degraded: number };
  /** The uses the installed modules declare, by name: what the admin calls each. */
  useLabels: Record<string, string>;
}

export interface AdminSource {
  id: string;
  name: string;
  kind: string;
  config: Record<string, unknown>;
  tags: string[];
  owner_entity_id: string | null;
  tier: string;
  /** A class of the industry pack's selection rules (industry/selection.ts): raises the tier's threshold. */
  selection_class: string | null;
  participation_mode: string;
  /** Uses besides the news pipeline, each declared by an installed module. */
  uses: string[];
  signal_group_id: string | null;
  interval_minutes: number;
  site_fulltext: boolean;
  syndicate_fulltext: boolean;
  enabled: boolean;
  health: string;
  fail_count: number;
  last_fetch_at: Timestamp | null;
  last_ok_at: Timestamp | null;
  last_error: string | null;
  cursor: Record<string, unknown> | null;
  next_fetch_at: Timestamp | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface AdminSourceDetail {
  source: AdminSource;
  runs: Array<{
    id: number; started_at: Timestamp; finished_at: Timestamp | null; status: string; found_count: number | null; new_count: number | null; error: string | null;
    detail: { pages?: number; backlog?: number; dropped?: number } | null;
  }>;
  items: Array<{ id: string; title: string; url: string; discovered_at: Timestamp; published_at: Timestamp | null; processing_state: string; selected: boolean | null; visibility: string | null; title_zh: string | null }>;
  stats: { total: number; last7d: number; selected: number };
  history: AdminAuditEntry[];
  /** Progress of the re-derivation queued after the last change of licences, tier or participation. */
  republish: Record<string, unknown> | null;
  /** The uses the installed modules declare, by name: what the admin calls each. */
  useLabels: Record<string, string>;
}

/** Creating a source: refused as a duplicate of an existing one, or created. */
export type AdminSourceCreated =
  | { created: false; duplicate: { id: string; name: string } }
  | { created: true; source: AdminSource };

/** A fetch without storing: what a draft or an existing source would collect now. */
export interface AdminSourcePreview {
  ms: number;
  count: number;
  items: Array<{ title: string; url: string; publishedAt: Timestamp | null; excerpt: string }>;
}

// Content and events

export interface AdminContentRow {
  id: string;
  title: string;
  url: string;
  source: string;
  discovered_at: Timestamp;
  processing_state: string;
  visibility: string | null;
  selected: boolean | null;
  score: number | null;
}

export interface AdminContentSearch {
  rows: AdminContentRow[];
}

export interface AdminFigureIssue {
  field: string;
  kind: string;
  reason: string;
  copy: string;
  original: string | null;
}

export const GAP_LABELS = ["待核实", "确有漏报", "重复报道", "传闻", "不宜收录"] as const;
export type GapLabel = typeof GAP_LABELS[number];
export interface DailyGapReview {
  editions: string[];
  date: string | null;
  items: Array<{
    story: string;
    title: string;
    participants: number;
    reports: Array<{ id: string; title: string; source: string }>;
    focus: string | null;
    label: GapLabel;
    version: number;
  }>;
}

export interface AdminFigureReview {
  checked: number;
  items: Array<{ id: string; title: string; source: string; issues: AdminFigureIssue[] }>;
}

/** The publications row of an item, as the publish step wrote it. */
export interface AdminPublication {
  article_id: string;
  analysis_id: number | null;
  revision: number;
  visibility: string;
  eligible: boolean;
  selected: boolean;
  seat: boolean;
  title: string;
  original_title: string | null;
  summary: string | null;
  reason: string | null;
  category: string | null;
  tags: string[];
  score: number | null;
  source_id: string;
  channel: string;
  first_party: boolean;
  url: string;
  published_at: Timestamp | null;
  discovered_at: Timestamp;
  timeline_at: Timestamp;
  sort_at: Timestamp | null;
  backfill: boolean;
  selected_ready_at: Timestamp | null;
  visible_after: Timestamp | null;
  body_mode: string;
  suppress_original: boolean;
  syndicate: boolean;
  indexable: boolean;
  seo_indexed_at: Timestamp | null;
  seo_excluded_at: Timestamp | null;
  story_id: number | null;
  fact_id: number | null;
  updated_at: Timestamp;
}

/** An item's whole chain: source → discoveries → revisions → judgements → publication → grouping → deliveries. */
export interface AdminMergeStory {
  id: number;
  title: string;
  publicId: string;
  reports: number;
  merged: boolean;
}

export interface AdminMergeOptions {
  from: AdminMergeStory | null;
  matches: AdminMergeStory[];
}

export interface AdminContentChain {
  figureIssues: AdminFigureIssue[];
  article: {
    id: string; source_id: string; url: string; identity_key: string; title: string; author: string | null; language: string | null;
    published_at: Timestamp | null; published_at_claim: string | null; discovered_at: Timestamp; timeline_at: Timestamp; backfill: boolean;
    body_status: string; revision: number; processing_state: string; processing_error: string | null; grouped_at: Timestamp | null; body_chars: number | null;
    source_name: string; source_kind: string; tier: string; participation_mode: string; site_fulltext: boolean; syndicate_fulltext: boolean;
  };
  discoveries: Array<{ source_id: string; via: string; discovered_at: Timestamp }>;
  revisions: Array<{ revision: number; title: string; content_hash: string | null; created_at: Timestamp }>;
  analyses: Array<{
    id: number; origin: string; model: string | null; prompt_version: string | null; input_revision: number; relevance: string | null; category: string | null;
    score: number | null; selected: boolean | null; title_zh: string | null; reason_zh: string | null; created_at: Timestamp;
    receipts: Array<{ id: number; status: string; bodiesPruned: boolean; service: string; model: string | null; cost: number | null; currency: string | null; at: Timestamp }>;
  }>;
  publication: AdminPublication | null;
  override: { fields: Record<string, unknown>; visibility: string | null; reason: string | null; version: number; updated_by: string; updated_at: Timestamp } | null;
  ledger: Array<{ seq: number; op: string; changed_at: Timestamp }>;
  membership: Array<{ fact_id: number; role: string; manual: boolean; fact_public_id: string; fact_title: string; story_id: number | null; story_public_id: string | null; story_title: string | null }>;
  decisions: Array<{ verdict: string; fact_id: number | null; story_id: number | null; receipt_id: number | null; candidates: unknown; created_at: Timestamp }>;
  deliveries: Array<{ target_key: string; dedupe_key: string; status: string; attempts: number; response: string | null; created_at: Timestamp; sent_at: Timestamp | null }>;
  history: AdminAuditEntry[];
}

// Feedback

export interface AdminFeedbackRow {
  id: number;
  content: string;
  email: string | null;
  page_url: string | null;
  /** local (viewable here until forwarded), feishu (in the internal chat), gone (could not be forwarded), or null. */
  screenshot: "local" | "feishu" | "gone" | null;
  /** Start of the current retention period. Legacy and open feedback are not scheduled. */
  closed_at: Timestamp | null;
  source_hash: string;
  status: string;
  /** bug, suggestion, question or other; null until handled. */
  kind: string | null;
  /** For a suggestion, the idea it asks for (the name its pool entry goes by). */
  idea: string | null;
  note: string | null;
  forwarded_at: Timestamp | null;
  forward_error: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
  banned: boolean;
  email_banned: boolean;
  from_source: number;
}

export interface AdminFeedback {
  page: number;
  rows: AdminFeedbackRow[];
  /** All feedback by status, and the handled ones by kind. */
  counts: Record<string, number>;
  kinds: Record<string, number>;
  /** The suggestion pool, most asked first: how many senders asked for each idea, spam left out. */
  ideas: Array<{ idea: string; people: number }>;
  bans: Array<{ source_hash: string; reason: string | null; created_by: string | null; created_at: Timestamp; expires_at: Timestamp | null }>;
}

// Runs

export interface AdminReceiptIssue {
  id: number;
  bodies_pruned: boolean;
  service: string;
  model: string | null;
  purpose: string;
  subject: string | null;
  status: string;
  attempts: number;
  error: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface AdminDeliveryIssue {
  id: number;
  target_key: string;
  subject_kind: string;
  subject_id: string;
  status: string;
  attempts: number;
  response: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface AdminRuns {
  queueReady: boolean;
  checkedAt: Timestamp;
  disk: { used: number; total: number; warning: boolean } | null;
  processes: Array<{ role: string; pid: number; host: string; release: string; startedAt: Timestamp; at: Timestamp; alive: boolean }>;
  jobs: Array<{ job: string; started_at: Timestamp; finished_at: Timestamp | null; status: string; error: string | null; failed_24h: number; runs_24h: number; last_ok: Timestamp | null }>;
  timeline: Array<{ id: number; job: string; started_at: Timestamp; finished_at: Timestamp | null; status: string; error: string | null }>;
  queues: Array<{ name: string; state: string; n: number; oldest: Timestamp }>;
  failedJobs: Array<{ name: string; failed: number; last: Timestamp | null; last_output: string | null }>;
  grouping: {
    waiting: number;
    needsAttention: number;
    items: Array<{ articleId: string; title: string; since: Timestamp; failed: boolean; recovery: "automatic" | "receipt" | "manual"; receiptId: number | null; error: string | null }>;
  };
  lagging: Array<{
    id: string; name: string; kind: string; health: string; fail_count: number; last_ok_at: Timestamp | null; last_fetch_at: Timestamp | null;
    next_fetch_at: Timestamp | null; interval_minutes: number; last_error: string | null;
  }>;
  receipts: { counts: Record<string, number>; issues: AdminReceiptIssue[] };
  health: {
    sources: { enabled: number; healthy: number; disabled: number; paused: number; provider: number };
    important: Array<{ id: string; name: string; last_ok_at: Timestamp | null }>;
    waits: Array<{ step: string; reason: string; tasks: number; sources: number; since: Timestamp | null; retry: Timestamp | null }>;
    pipeline: { unconfirmed: number; analysis: number; grouping: number; publication: number; differences: number; example: string | null };
    daily: { end: Timestamp; judged: number };
    recoveries: Array<{ role: string; at: Timestamp }>;
    runway: AdminCosts["runway"];
  };
  deliveries: AdminDeliveryIssue[];
  errors: Array<{ error: string; n: number; last: Timestamp; example: string }>;
  retrying: { count: number; next: Timestamp | null };
  ingest: Array<{ client: string; kind: string; status: string; error: string | null; summary: unknown; created_at: Timestamp }>;
}

// Settings

export interface AdminNotifyTarget {
  key: string;
  purpose: string;
  kind: string;
  enabled: boolean;
  enabled_at: Timestamp | null;
  config_ref: string | null;
  note: string | null;
  updated_at: Timestamp;
  deliveries_7d: number;
  last_sent_at: Timestamp | null;
}

export interface AdminBudget {
  service: string;
  per_minute: number;
  per_hour: number;
  per_day: number;
  note: string | null;
  updated_at: Timestamp;
  used_day: number;
  used_hour: number;
}

export interface AdminSettings {
  contact: { wechatQr: string | null; feishuQr: string | null };
  targets: AdminNotifyTarget[];
  budgets: AdminBudget[];
}

// Models and evaluation

export interface AdminModelUsage {
  purpose: string;
  model: string | null;
  promptVersion: string | null;
  calls: number;
  ok: number;
  failed: number;
  unknown: number;
  p50: number | null;
  p95: number | null;
  tokensIn: number;
  tokensOut: number;
  actualCost: number | null;
  currency: string | null;
  estimate: { amount: number; currency: string } | null;
}

export interface AdminModels {
  days: number;
  capabilities: Array<{ key: string; label: string; env: string; defaultModel: string; vision: boolean; current: { model: string; source: "admin" | "env" | "default"; invalid?: string }; fallback: { model: string; primaryPaused: boolean; backupPaused: boolean; nextProbeAt: string | null } | null; usage: AdminModelUsage[] }>;
  choices: Array<{ key: string; service: string; vision: boolean }>;
  history: Array<{ at: Timestamp; actor: string; subject: string; reason: string | null; before: { model: string; source: string } | null; after: { model: string; source: string } | null }>;
  benches: Array<{ id: string; label: string; sample_size: number; prompt_version: string | null; models: string[]; created_at: Timestamp }>;
}

export interface AdminCosts {
  days: number;
  localServices: string[];
  rows: Array<{
    service: string;
    model: string | null;
    purpose: string;
    calls: number;
    retried: number;
    tokensIn: number;
    tokensOut: number;
    actualCost: number | null;
    recordedCost: number | null;
    wasteCost: number | null;
    failedCost: number | null;
    currency: string | null;
    estimate: { amount: number; currency: string } | null;
  }>;
  topSubjects: Array<{
    subject: string;
    calls: number;
    /** Total spend in the reported currency, including any estimate in that currency. */
    cost: number | null;
    currency: string | null;
    estimate: { amount: number; currency: string } | null;
  }>;
  prices: Array<{
    service: string;
    model: string;
    currency: string;
    inputPerMtok: number | null;
    cachedPerMtok: number | null;
    outputPerMtok: number | null;
    /** The most one request of a per-request service can cost; the cost hard cap reserves it before sending. Kept to the millionth of a yuan, and above zero. */
    perRequest: number | null;
  }>;
  budget: {
    monthlyCNY: number | null;
    monthlyUSD: number | null;
    alertBalance: number | null;
    monthSpend: Record<string, number>;
    forecast: Record<string, number>;
  };
  /**
   * The monthly cost hard cap: what every paid service together may cost in one Beijing calendar month.
   * A paid request reserves the most it can cost before it is sent and is settled to what it did cost.
   */
  hardCap: {
    /** Null: no cap, paid requests go as before. */
    monthlyCNY: number | null;
    /** CNY per USD as saved; a call priced in USD is refused while it is null. */
    usdCny: number | null;
    /** What the month had cost before the cap was switched on, counted as spent from then; 0 while no cap is set. */
    openingCNY: number;
    /** Calls of that earlier spend whose tokens no price covered: they could not be put in a figure and are not in openingCNY. */
    openingUnpriced: number;
    /** Supplier reconciliation included in the settled amount. Never deducted from reservations. */
    creditCNY: number;
    pace: { dailyCNY: number; forecastCNY: number; targetCNY: number;
      mode: "normal" | "conserve" | "tight" | "core" | "emergency" } | null;
    /** Settled this month, including opening spend and verified pricing adjustments. */
    settledCNY: number;
    /**
     * Reserved this month and not settled yet: in flight, or of an unknown outcome, which stays reserved
     * until the operator finds it was not billed. 0 while no cap is set.
     */
    reservedCNY: number;
    /** This month's refusals by the cap; null when there are none this month. */
    refused: {
      month: string;
      refusals: number;
      firstAt: string;
      lastAt: string;
      /** By reason: month (the allowance is spent), unpriced (no bound or price), rate (USD without a rate). */
      reasons: Record<string, number>;
      services: Record<string, number>;
    } | null;
    /** Services and models called in the last 24 hours that the cap would refuse as priced now. */
    blockers: Array<{ service: string; model: string | null; reason: "unpriced" | "rate" }>;
  };
  platform: Array<{
    service: string;
    account: string;
    currency: string;
    balance: number;
    granted: number | null;
    toppedUp: number | null;
    isAvailable: boolean;
    fetchedAt: Timestamp;
    spendWindow: { days: number; amount: number } | null;
    sinceFirst: number;
    samples: number;
  }>;
  daily: Array<{ day: string; calls: number; spend: Array<{ amount: number; currency: string }> }>;
  monthly: Array<{ month: string; spend: Array<{ amount: number; currency: string }> }>;
  outputs: { selectedArticles: number; reports: number; pipelineCost: Record<string, number> };
  runway: Array<{
    accounts: string[];
    currency: string;
    balance: number | null;
    manual?: { amount: number; at: string };
    dailySpend: number | null;
    daysLeft: number | null;
  }>;
  budgets: Array<{ service: string; perDay: number; used24h: number }>;
}

export interface AdminSelectBenchRun {
  id: string;
  label: string;
  split: string | null;
  sample_size: number;
  prompt_version: string | null;
  models: string[];
  summary: Record<string, Record<string, number>>;
  created_at: Timestamp;
}

export interface AdminSelectBenchRuns {
  runs: Array<AdminSelectBenchRun & { imported_by: string | null; cases: number }>;
}

export interface AdminSelectBenchDecision {
  decision: "select" | "reject" | null;
  score: number | null;
  relevance: string | null;
  category: string | null;
  reason: string | null;
  error: string | null;
  receiptId: number | null;
}

export interface AdminSelectBenchCases {
  run: AdminSelectBenchRun;
  rows: Array<{ case_id: string; title: string; stratum: string | null; gold: "select" | "reject" | "either"; by_model: Record<string, AdminSelectBenchDecision> }>;
  strata: Array<{ stratum: string | null; n: number }>;
}
