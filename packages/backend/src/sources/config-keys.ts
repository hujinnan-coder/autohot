// The config keys each kind of source implements. Anything else is refused: a key a collector does not
// know would otherwise fall back silently to the generic parse (menus and sentence fragments as
// articles, dates never found).
import type { SourceRow } from "./types.ts";

// Rules applied in collect.ts to every kind read through collectSource.
const PUBLISHER = ["publisherRole", "publisherUrlPrefixes", "publisherRequiresDiscovery"];
const COLLECTED = [...PUBLISHER, "_aihot", "titleIncludes", "allowUrlPrefixes", "denyUrlPrefixes", "ingestNoiseFilter", "itemUrlPrefixRewrite", "sortByPublishedAt", "detail", "fetchPublicContent", "publishedAfter", "acceptLanguage", "browserUa", "accept"];

const KEYS: Record<SourceRow["kind"], string[]> = {
  rss: [...COLLECTED, "feedUrl", "summaryIsBody", "preserveUrlFragment", "allowCategories", "denyCategories", "publishedAtUtcOffset"],
  web_list: [
    ...COLLECTED, "url", "baseUrl", "parseMode", "htmlPath", "unwrapCdata", "uncompressedListing", "adapter", "cacheToleranceSeconds", "linksStartLine", "preserveUrlFragment",
    "itemSelector", "linkSelector", "titleSelector", "publishedAtSelector", "publishedAtRegex", "publishedAtUtcOffset", "publishedAtDayFirst", "publishedAtPageData",
    "itemFilterSelector", "listSummarySelector", "listSummaryDropSelector", "maxListingIntervalMinutes", "minListingIntervalMinutes",
  ],
  json_list: [
    ...COLLECTED, "url", "sectionIds", "jsonpCallback", "mode", "method", "headers", "bodyJson", "bodyForm", "jsonKey", "windowVar", "itemsPath", "itemsObjectValues",
    "titlePaths", "titleTemplate", "summaryPaths", "summaryIsBody", "authorPaths", "authorFollowersPath", "publishedAtPath", "publishedAtUnit", "publishedAtUtcOffset", "externalIdPath",
    "urlTemplate", "urlTemplateFallback", "publishedAtForFallbackUrl", "requireBoolean", "minNumeric",
  ],
  // X accounts are mostly read in shards, which apply only these.
  x_search: [...PUBLISHER, "_aihot", "ingestNoiseFilter", "itemUrlPrefixRewrite", "query", "searchType"],
  mp_account: [...PUBLISHER, "wxid", "ghid", "nickname", "ingestNoiseFilter"],
  external: [...PUBLISHER],
};

// Objects with fixed keys (headers, bodyJson and bodyForm are request data, free-form).
const NESTED: Record<string, string[]> = {
  _aihot: ["initialBackfillLimit", "initialBackfillMonths"],
  ingestNoiseFilter: ["dropMarkers", "dropMarkersTitleOnly", "dropColumnLabels", "keepIfMatches"],
  itemUrlPrefixRewrite: ["from", "to"],
  requireBoolean: ["path", "equals"],
  minNumeric: ["path", "min"],
  detail: [
    "maxFetches", "requiredSelector", "publishedAtSelector", "publishedAtRegex", "publishedAtUtcOffset", "publishedAtDayFirst", "publishedAtAuthoritative", "upgradeDatePrecision",
    "titleSelector", "titleRegex", "titleAuthoritative", "summarySelector", "preserve", "bodyUrlSuffix", "useListingUrl",
  ],
};

/** Only implemented field names can appear in reports. Free-form header names and request data stay private. */
export function configFieldName(key: string, sub?: string): string {
  if (!Object.values(KEYS).some(names => names.includes(key))) return "other";
  return sub && Object.hasOwn(NESTED, key) && NESTED[key]!.includes(sub) ? `${key}.${sub}` : key;
}

/** Article widgets to preserve (PreserveRule in content/extract.ts): { selector, as: "pre" | "table" }, a code block's `code` and `caption` parts. */
const preserveRules = (value: unknown) => Array.isArray(value) && value.every((rule) => {
  if (!rule || typeof rule !== "object") return false;
  const selector = (key: string) => typeof rule[key] === "string" && rule[key].trim() !== "";
  const parts = rule.as === "pre" ? ["code", "caption"] : rule.as === "table" ? [] : null;
  return parts !== null && selector("selector") && Object.keys(rule).every((key) => key === "selector" || key === "as" || parts.includes(key) && selector(key));
});

const VALUES: Record<string, string[]> = {
  publisherRole: ["organization", "person"],
  adapter: ["mimo_home", "cs_company"],
  parseMode: ["html", "markdown", "docusaurus_changelog", "markdown_changelog", "intercom_changelog"],
};

// An Accept-Language value: language ranges with optional weights, e.g. "en-US,en;q=0.9".
const LANGUAGE_RANGE = String.raw`(?:[A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})*|\*)(?:;q=(?:0(?:\.\d{1,3})?|1(?:\.0{1,3})?))?`;
const ACCEPT_LANGUAGE = new RegExp(`^${LANGUAGE_RANGE}(?: *, *${LANGUAGE_RANGE})*$`);

function utcInstant(value: unknown): boolean {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === (value.includes(".") ? value : value.replace(/Z$/, ".000Z"));
}

/** The config entries a source of this kind would ignore or cannot run, e.g. ["adapter=site_cards", "detail.titleFoo"]. */
export function unsupportedConfig(kind: SourceRow["kind"], config: Record<string, unknown>): string[] {
  const allowed = new Set(KEYS[kind] ?? []);
  const out: string[] = [];
  for (const [key, value] of Object.entries(config ?? {})) {
    if (!allowed.has(key)) out.push(key);
    else if (key === "publisherRequiresDiscovery" && (typeof value !== "boolean"
      || value && (!Array.isArray(config.publisherUrlPrefixes) || config.publisherUrlPrefixes.length === 0))) out.push(key);
    else if (key === "publishedAfter" && !utcInstant(value)) out.push(key);
    else if (key === "titleIncludes" && (!Array.isArray(value) || !value.length || !value.every(v => typeof v === "string" && v.trim()))) out.push(key);
    else if (key === "jsonpCallback" && (typeof value !== "string" || !/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(value) || config.mode)) out.push(key);
    else if (key === "bodyForm" && (!value || typeof value !== "object" || Array.isArray(value)
      || !Object.values(value).every(v => typeof v === "string" || typeof v === "number" || typeof v === "boolean") || config.bodyJson)) out.push(key);
    else if (key === "titleTemplate" && (typeof value !== "string" || !/\{[^}]+\}/.test(value))) out.push(key);
    else if (key === "sectionIds" && (!Array.isArray(value) || !value.length || value.length > 20
      || !value.every(n => Number.isSafeInteger(n) && n > 0) || new Set(value).size !== value.length
      || !String(config.url).includes("{section}") || config.mode || config.bodyJson || config.bodyForm || config.method && config.method !== "GET")) out.push(key);
    else if (key === "maxListingIntervalMinutes" && (typeof value !== "number" || !Number.isInteger(value)
      || value < 60 || value > 1440 || !String(config.url).startsWith("https://r.jina.ai/"))) out.push(key);
    else if (key === "minListingIntervalMinutes" && (typeof value !== "number" || !Number.isInteger(value)
      || value < 15 || value > 1440)) out.push(key);
    else if (key === "htmlPath" && (typeof value !== "string" || !value.trim())) out.push(key);
    else if (key === "authorFollowersPath" && (typeof value !== "string" || !value.trim())) out.push(key);
    else if (key === "unwrapCdata" && typeof value !== "boolean") out.push(key);
    else if (key === "publishedAtForFallbackUrl" && (typeof value !== "boolean"
      || value && (!config.urlTemplate || !config.urlTemplateFallback || !config.publishedAtPath))) out.push(key);
    else if (key === "acceptLanguage" && (typeof value !== "string" || !ACCEPT_LANGUAGE.test(value))) out.push(key);
    else if (key === "accept" && (typeof value !== "string" || !value.includes("text/html"))) out.push(key);
    else if (key === "publisherUrlPrefixes" && (!Array.isArray(value) || !value.every((v) => {
      if (typeof v !== "string") return false;
      try { const u = new URL(v); return /^https?:$/.test(u.protocol) && !u.username && !u.password && !u.search && !u.hash; } catch { return false; }
    }))) out.push(key);
    else if (VALUES[key] && !VALUES[key]!.includes(String(value))) out.push(`${key}=${String(value)}`);
    else if (NESTED[key] && value && typeof value === "object") {
      for (const sub of Object.keys(value)) if (!NESTED[key]!.includes(sub)) out.push(`${key}.${sub}`);
      if (key === "ingestNoiseFilter" && "dropColumnLabels" in value && (!Array.isArray(value.dropColumnLabels)
        || !value.dropColumnLabels.every(label => typeof label === "string" && label.trim()))) out.push("ingestNoiseFilter.dropColumnLabels");
      if (key === "detail" && "requiredSelector" in value && (typeof value.requiredSelector !== "string" || !value.requiredSelector.trim()
        || !("maxFetches" in value) || !Number.isSafeInteger(value.maxFetches) || Number(value.maxFetches) < 1)) out.push("detail.requiredSelector");
      if (key === "detail" && "useListingUrl" in value && (typeof value.useListingUrl !== "boolean"
        || value.useListingUrl && !config.itemUrlPrefixRewrite)) out.push("detail.useListingUrl");
      if (key === "detail" && "preserve" in value && !preserveRules((value as { preserve: unknown }).preserve)) out.push("detail.preserve");
    }
  }
  return out;
}

export class UnsupportedConfig extends Error {
  readonly statusCode = 400;
}

/** Refuses a config with entries its kind does not implement (admin create, edit and preview). */
export function assertSupportedConfig(kind: SourceRow["kind"], config: Record<string, unknown>): void {
  const bad = unsupportedConfig(kind, config);
  if (bad.length) throw new UnsupportedConfig(`不支持的配置项：${bad.join("、")}`);
}
