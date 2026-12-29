// JSON sources: plain JSON APIs, JSON embedded in HTML (script tags, window variables).
import { credential } from "../config.ts";
import { languageHeaders, requireOk } from "../lib/http-fetch.ts";
import { JINA_PREFIX, jinaRead } from "../providers/jina.ts";
import { fetchListing } from "./listing-fetch.ts";
import { collapseWhitespace, stripTags } from "../lib/text.ts";
import { normalizeUrl } from "../lib/url.ts";
import { readPublicationDate, type PublicationDate } from "./dates.ts";
import { FetchError, type Candidate, type SourceRow } from "./types.ts";

export function getPath(obj: unknown, path: string): unknown {
  if (!path) return obj;
  let cur: unknown = obj;
  for (const seg of path.split(".")) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur) && /^\d+$/.test(seg)) cur = cur[Number(seg)];
    else if (typeof cur === "object") cur = (cur as Record<string, unknown>)[seg];
    else return undefined;
  }
  return cur;
}

function firstString(obj: unknown, paths: string[] | undefined): string | null {
  for (const p of paths ?? []) {
    const v = getPath(obj, p);
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number") return String(v);
  }
  return null;
}

/** "{path}" → encoded value, "{raw:path}" → raw value. Returns null when a referenced value is missing. */
export function renderTemplate(template: string, item: unknown): string | null {
  let missing = false;
  const out = template.replace(/\{(raw:)?([^}]+)\}/g, (_m, raw: string | undefined, path: string) => {
    const v = getPath(item, path);
    const text = typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : "";
    // An unpaired surrogate would make encodeURIComponent abort the entire listing.
    if (!text.trim() || !text.isWellFormed()) {
      missing = true;
      return "";
    }
    return raw ? text : encodeURIComponent(text).replace(/%2F/g, "/");
  });
  return missing ? null : out;
}

function articleUrl(template: string | undefined, item: unknown, rewrite?: { from: string; to: string }): string | null {
  const url = template && renderTemplate(template, item);
  if (!url) return null;
  // Prefix rules in admitListing run on the listed address. Only the rewritten
  // destination needs to be HTTP(S), e.g. when a feed lists at:// identifiers.
  const target = rewrite?.from && rewrite.to && url.startsWith(rewrite.from)
    ? rewrite.to + url.slice(rewrite.from.length) : url;
  return normalizeUrl(target) ? url : null;
}

/** Calendar days and exact epoch/ISO times preserve the source's stated precision. */
export function toDate(v: unknown, unit: string | undefined, utcOffset: string | undefined): PublicationDate {
  const unknown = { publishedAt: null, publicationTime: null };
  if (typeof v !== "string" && typeof v !== "number") return unknown;
  const text = String(v).trim();
  if (!text) return unknown;
  if (unit === "epoch_ms" || unit === "epoch_s") {
    const date = new Date(Number(text) * (unit === "epoch_s" ? 1000 : 1));
    return Number.isFinite(date.getTime()) ? { publishedAt: date, publicationTime: date.toISOString() } : unknown;
  }
  if (unit === "yyyymmdd") {
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(text);
    return m ? readPublicationDate(`${m[1]}-${m[2]}-${m[3]}`, utcOffset) : unknown;
  }
  return readPublicationDate(text, utcOffset);
}

function findKey(obj: unknown, key: string, depth = 0): unknown {
  if (depth > 12 || obj === null || typeof obj !== "object") return undefined;
  if (!Array.isArray(obj) && key in (obj as Record<string, unknown>)) {
    const v = (obj as Record<string, unknown>)[key];
    if (Array.isArray(v)) return v;
  }
  for (const v of Object.values(obj as Record<string, unknown>)) {
    const found = findKey(v, key, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Where the object or array literal starting at `start` ends (exclusive), skipping brackets inside strings; -1 when it does not. */
function literalEnd(text: string, start: number): number {
  let depth = 0, inStr: string | null = null, esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'") inStr = ch;
    else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function embeddedJson(html: string, source: SourceRow): unknown {
  const mode = source.config.mode;
  if (mode === "html_window_var") {
    const name = String(source.config.windowVar);
    const re = new RegExp(`(?:window\\.)?${name.replace(/[$]/g, "\\$")}\\s*=\\s*`);
    const m = re.exec(html);
    if (!m) throw new FetchError(`window.${name} not found`);
    const start = m.index + m[0].length;
    const end = literalEnd(html, start);
    if (end > 0) return JSON.parse(html.slice(start, end));
    throw new FetchError(`window.${name} not terminated`);
  }
  // html_json_key: scan JSON script blocks (e.g. __NEXT_DATA__) for the key.
  const key = String(source.config.jsonKey);
  for (const m of html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)) {
    const body = m[1]!.trim();
    // Flight payloads carry the key escaped inside a string (\"items\").
    if (!body.includes(`"${key}"`) && !body.includes(`\\"${key}\\"`)) continue;
    const candidates = [body, body.replace(/^[^{[]*/, "").replace(/;?\s*$/, "")];
    for (const c of candidates) {
      try {
        const parsed = JSON.parse(c);
        const found = findKey(parsed, key);
        if (found) return { [key]: found };
      } catch {
        // Next.js flight payloads: self.__next_f.push([1,"..."])
      }
    }
    const flight = /"((?:[^"\\]|\\.)*)"\]\)\s*$/.exec(body);
    if (flight) {
      try {
        const decoded = JSON.parse(`"${flight[1]}"`) as string;
        // The key's own array, up to its matching bracket: its items may hold arrays of their own.
        const at = new RegExp(`"${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\s*:\\s*\\[`).exec(decoded);
        const start = at ? at.index + at[0].length - 1 : -1;
        const end = start < 0 ? -1 : literalEnd(decoded, start);
        if (end > 0) return { [key]: JSON.parse(decoded.slice(start, end)) };
      } catch {
        // keep scanning
      }
    }
  }
  throw new FetchError(`embedded key ${key} not found`);
}

/** The keys an operator needs at the layer where a path stopped. */
function keyList(obj: unknown): string {
  return Object.keys(obj as object).slice(0, 8).join(", ") || "none";
}

/** The deepest layer a path still reached: a wrong path and a field the upstream moved differ exactly here. */
function stoppedAt(data: unknown, path: string): string {
  let cur: unknown = data;
  let at = "(root)";
  for (const seg of path.split(".")) {
    if (cur === null || typeof cur !== "object") break;
    const next = Array.isArray(cur) && /^\d+$/.test(seg) ? cur[Number(seg)] : (cur as Record<string, unknown>)[seg];
    if (next === undefined) return `${at} (keys: ${keyList(cur)})`;
    cur = next;
    at = at === "(root)" ? seg : `${at}.${seg}`;
  }
  // A layer that is null or a scalar has no keys to list: failure envelopes often answer "data": null.
  return cur !== null && typeof cur === "object" ? `${at} (keys: ${keyList(cur)})` : `${at} (${cur === null ? "null" : `a ${typeof cur}`})`;
}

/** Failure envelopes answer 200 with the reason in a string field; a body without one still shows its keys. */
function upstreamReason(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  for (const key of ["message", "msg", "error"]) {
    const v = (data as Record<string, unknown>)[key];
    if (typeof v === "string" && v.trim()) return collapseWhitespace(v).slice(0, 120);
  }
  return null;
}

/** What an items path found instead of an array, where it stopped, and what the API itself said. */
function notAnArray(data: unknown, items: unknown, path: string | undefined): string {
  const found = items === undefined ? `nothing at ${stoppedAt(data, path ?? "")}`
    : items === null ? "null"
    : typeof items === "object" ? `an object with keys ${keyList(items)}`
    : `a ${typeof items}`;
  const reason = upstreamReason(data);
  return `items path ${path ?? "(root)"} did not resolve to an array: found ${found}${reason ? `; upstream said: ${reason}` : ""}`;
}

export async function fetchJsonList(source: SourceRow): Promise<Candidate[]> {
  const { sectionIds, url, urlTemplate } = source.config;
  if (!sectionIds) return fetchPage(source);
  // A section number titles the list and forms part of each article URL, but is absent
  // from the rows. Keep the shared source identity and read one section at a time.
  const candidates: Candidate[] = [];
  for (const id of sectionIds) {
    const config = { ...source.config, url: url.replaceAll("{section}", String(id)),
      urlTemplate: urlTemplate?.replaceAll("{section}", String(id)),
      urlTemplateFallback: source.config.urlTemplateFallback?.replaceAll("{section}", String(id)) };
    candidates.push(...await fetchPage({ ...source, config }, id));
  }
  return candidates;
}

async function fetchPage(source: SourceRow, section?: number): Promise<Candidate[]> {
  const c = source.config;
  const url = String(c.url ?? "");
  const headers: Record<string, string> = { accept: "application/json, text/html;q=0.9", ...languageHeaders(c.acceptLanguage), ...(c.headers ?? {}) };
  if (/^https:\/\/api\.github\.com\//.test(url)) {
    const token = credential("collectors", "GITHUB_TOKEN");
    if (token) headers.authorization = `Bearer ${token}`;
  }
  const embedded = c.mode === "html_json_key" || c.mode === "html_window_var";
  // Two request bodies: JSON, or the form a search page's own request posts (field by field).
  const body = c.bodyJson ? { headers: { ...headers, "content-type": "application/json" }, text: JSON.stringify(c.bodyJson) }
    : c.bodyForm ? { headers: { ...headers, "content-type": "application/x-www-form-urlencoded; charset=UTF-8" },
      text: new URLSearchParams(Object.entries(c.bodyForm).map(([field, v]) => [field, String(v)])).toString() }
    : { headers, text: undefined };
  // A page that blocks our addresses can be read through Jina's rendered HTML, which keeps its scripts.
  const text = embedded && url.startsWith(JINA_PREFIX)
    ? (await jinaRead(url.slice(JINA_PREFIX.length), { purpose: "source_listing", subject: `source:${source.id}`, format: "html", perRead: true })).markdown
    : requireOk(await fetchListing(url, {
      redirectPolicy: "same-origin",
      method: c.method ?? "GET",
      headers: body.headers,
      body: body.text,
      timeoutMs: 25_000,
    })).text();
  let data: unknown;
  if (embedded) data = embeddedJson(text, source);
  else {
    let payload = text;
    if (c.jsonpCallback) {
      // Only decode the named callback's JSON argument. Never evaluate the script.
      const call = text.trim().replace(/;$/, "").trimEnd();
      const prefix = c.jsonpCallback + "(";
      if (!call.startsWith(prefix) || !call.endsWith(")")) throw new FetchError("unexpected JSONP callback");
      payload = call.slice(prefix.length, -1);
    }
    try {
      data = JSON.parse(payload);
    } catch {
      throw new FetchError("response is not JSON");
    }
  }
  const itemsPath = c.itemsPath || c.jsonKey || undefined;
  let items = itemsPath ? getPath(data, itemsPath) : data;
  if (c.itemsObjectValues && items && typeof items === "object" && !Array.isArray(items)) items = Object.values(items);
  if (!Array.isArray(items)) throw new FetchError(notAnArray(data, items, itemsPath));

  const out: Candidate[] = [];
  for (const item of items) {
    if (c.requireBoolean && getPath(item, c.requireBoolean.path) !== c.requireBoolean.equals) continue;
    if (c.minNumeric) {
      const value = getPath(item, c.minNumeric.path);
      if (typeof value !== "number" && !(typeof value === "string" && value.trim())) continue;
      const score = Number(value);
      if (!Number.isFinite(score) || !(score >= Number(c.minNumeric.min))) continue;
    }
    // A row that names no company takes it from another field; a row missing that field keeps its own title.
    const title = (c.titleTemplate && renderTemplate(c.titleTemplate, item)) || firstString(item, c.titlePaths);
    const linkedUrl = articleUrl(c.urlTemplate, item, c.itemUrlPrefixRewrite);
    const url = linkedUrl ?? articleUrl(c.urlTemplateFallback, item, c.itemUrlPrefixRewrite);
    if (!title || !url) continue;
    const externalId = c.externalIdPath ? getPath(item, c.externalIdPath) : null;
    const summary = firstString(item, c.summaryPaths);
    const summaryIsBody = !c.detail?.bodyUrlSuffix && c.summaryIsBody === true && !!summary;
    const date = toDate(getPath(item, c.publishedAtPath), c.publishedAtUnit, c.publishedAtUtcOffset);
    // 账号分量：路径读到数字就当粉丝数用（X），读到布尔按认证档换算（微博列表没有粉丝数，
    // 只有 userinfo.verified：true=1、false=0），读不到保持 null（排序时垫底）。
    const followersRaw = c.authorFollowersPath ? getPath(item, c.authorFollowersPath) : null;
    const followers = typeof followersRaw === "number" && Number.isInteger(followersRaw) && followersRaw >= 0 ? followersRaw
      : typeof followersRaw === "string" && /^\d+$/.test(followersRaw.trim()) ? Number(followersRaw)
      : followersRaw === true ? 1 : followersRaw === false ? 0 : null;
    out.push({
      url,
      title: collapseWhitespace(stripTags(title)),
      author: firstString(item, c.authorPaths),
      authorFollowers: followers,
      ...date,
      ...(!linkedUrl && c.publishedAtForFallbackUrl === true && date.publishedAt ? { listingDatesOriginal: true } : {}),
      excerpt: summary ? collapseWhitespace(stripTags(summary)).slice(0, 2000) : null,
      bodyText: summaryIsBody ? stripTags(summary!) : null,
      bodyStatus: summaryIsBody ? "ok" : "pending",
      // 同一文号可在不同栏目重复。保存时就限定作用域，后续按 externalId 复用身份时也保持独立。
      raw: { externalId: section !== undefined && (typeof externalId === "number" || typeof externalId === "string" && externalId)
        ? `${section}:${externalId}` : externalId ?? null },
    });
  }
  if (items.length > 0 && out.length === 0 && !c.requireBoolean && !c.minNumeric) throw new FetchError("no items mapped (check title/url paths)");
  return out;
}
