// Web list pages: HTML with selectors, Markdown through Jina Reader, and dated changelog sections.
import { HEADLINE_INDEXES } from "@aihot/industry/collection";
import * as cheerio from "cheerio";
import { marked } from "marked";
import { BROWSER_UA, guardedFetch, languageHeaders, requireOk } from "../lib/http-fetch.ts";
import { contentDocument, UnavailablePageError } from "../lib/page-content.ts";
import { fetchFreePage, fetchListing } from "./listing-fetch.ts";
import { identityKeyForUrl, normalizeUrl } from "../lib/url.ts";
import { collapseWhitespace, stripTags } from "../lib/text.ts";
import { isSignInRedirect, isSignInUrl, pagePublicationDate, pageRules, readableDocument, type ExtractedBody } from "../content/extract.ts";
import { sanitizeBody } from "../content/sanitize.ts";
import { articleCover } from "../content/cover.ts";
import { JINA_PREFIX, jinaRead } from "../providers/jina.ts";
import { articleUtcOffset, readPublicationDate, readRelativeDate, type PublicationDate } from "./dates.ts";
import { getPath } from "./json-list.ts";
import { FetchError, type Candidate, type SourceRow } from "./types.ts";


/** A date rule names one element; unrelated tooltips must not hide its visible publication date. */
function elementDate(el: ReturnType<cheerio.CheerioAPI>, utcOffset?: string, dayFirst = false): PublicationDate {
  for (const value of [el.attr("datetime"), el.attr("content"), el.attr("title"), el.text()]) {
    const date = readPublicationDate(value, utcOffset, dayFirst);
    if (date.publishedAt) return date;
  }
  return readRelativeDate(el.text(), new Date(), utcOffset);
}

/** Prefix rules ignore the scheme: a Jina listing of an http:// address links its posts over http. */
const overHttps = (url: string) => url.replace(/^http:\/\//i, "https://");

export function allowed(url: string, source: SourceRow): boolean {
  const allow: string[] = (source.config.allowUrlPrefixes ?? []).map(overHttps);
  const deny: string[] = (source.config.denyUrlPrefixes ?? []).map(overHttps);
  const target = overHttps(url);
  if (deny.some((p) => target.startsWith(p))) return false;
  return allow.length === 0 || allow.some((p) => target.startsWith(p));
}

/** Query keys that page or filter a listing. Other keys name a post (WordPress /?p=123). */
const LISTING_PARAMS = /^(page|paged|cat|category|categories|tag|tags|label|labels|author|authors)$/i;

/** A link back to the listing page itself (skip links, in-page anchors such as #paper, #blog, ?page=2). */
function listingItself(url: string, listing: string): boolean {
  const bare = (s: string) => {
    const x = new URL(s);
    const query = new URL(normalizeUrl(s) ?? s).searchParams;
    for (const key of [...query.keys()]) if (LISTING_PARAMS.test(key)) query.delete(key);
    return `${x.host}${x.pathname.replace(/\/$/, "")}?${query}`;
  };
  return bare(url) === bare(listing);
}

/**
 * Navigation a listing links to but that is no post: the listing itself, sign-in and registration
 * pages, year archives, and taxonomy, author and pagination pages.
 */
function navigationLink(url: string, listing: string): boolean {
  if (listingItself(url, listing) || isSignInUrl(url)) return true;
  const u = new URL(url);
  return /\/(label|labels|tag|tags|category|categories|author|authors|page)(\/|$)/i.test(u.pathname) || /\/(19|20)\d{2}(\/\d{1,2})?\/?$/.test(u.pathname);
}

/** Absolute http(s) URL; a link to the listing's own https site keeps https. */
function absolute(href: string | undefined, base: string): string | null {
  if (!href) return null;
  try {
    const u = new URL(href, base);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const b = new URL(base);
    if (u.protocol === "http:" && b.protocol === "https:" && u.host === b.host) u.protocol = "https:";
    return u.toString();
  } catch {
    return null;
  }
}

async function fetchListingText(source: SourceRow): Promise<{ text: string; viaJina: boolean; base: string }> {
  const url = String(source.config.url ?? "");
  if (!url) throw new FetchError("url missing");
  if (url.startsWith(JINA_PREFIX)) {
    const target = url.slice(JINA_PREFIX.length);
    // A listing parsed with selectors asks Jina for the rendered HTML (a site our resolver cannot reach
    // still gets its dates and titles from the markup); otherwise Jina's Markdown.
    const format = source.config.parseMode === "html" ? "html" : undefined;
    const page = await jinaRead(target, { purpose: "source_listing", subject: `source:${source.id}`, cacheToleranceSeconds: source.config.cacheToleranceSeconds, format, perRead: true });
    return { text: page.markdown, viaJina: true, base: source.config.baseUrl ?? target };
  }
  const headers: Record<string, string> = { accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8", ...languageHeaders(source.config.acceptLanguage) };
  // A site may content-negotiate badly: 12365auto answers its own JSON API (an escaped copy of the page) to any
  // Accept that offers application/json, and the HTML parser then finds nothing. Such a source names its accept.
  if (source.config.accept) headers.accept = source.config.accept;
  if (source.config.browserUa) headers["user-agent"] = BROWSER_UA;
  // A CDN may keep a listing's compressed copy for days while the plain one stays current (`uncompressedListing`).
  if (source.config.uncompressedListing === true) headers["accept-encoding"] = "identity";
  const res = requireOk(await fetchListing(url, { headers, timeoutMs: 25_000 }));
  return { text: res.text(), viaJina: false, base: source.config.baseUrl ?? res.url };
}

function htmlAtPath(text: string, path: string): string {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new FetchError(`htmlPath "${path}": response is not JSON`);
  }
  const html = getPath(data, path);
  if (typeof html !== "string") throw new FetchError(`htmlPath "${path}" did not resolve to a string`);
  return html;
}

/** A listing title that is no headline: a label that swallowed its summary, or a call to action. */
export const isCallToActionTitle = (title: string) => /^(read more|read the blog|learn more|continue reading|more|阅读全文|阅读更多|查看详情|了解更多)$/i.test(title.trim());
export const needsTitle = (title: string) => title.length > 100 || isCallToActionTitle(title);

/** Image destinations may contain balanced parentheses, including inside a linked card. */
function withoutImages(md: string): string {
  let text = "", copiedAt = 0;
  for (const match of md.matchAll(/!\[[^\]]*\]\(/g)) {
    if (match.index < copiedAt) continue;
    let depth = 1, end = match.index + match[0].length;
    for (; end < md.length && depth; end++) {
      if (md[end] === "\\") end++;
      else if (md[end] === "(") depth++;
      else if (md[end] === ")") depth--;
    }
    if (depth) continue;
    text += md.slice(copiedAt, match.index);
    copiedAt = end;
  }
  return text + md.slice(copiedAt);
}

export function fromMarkdown(md: string, base: string, source: SourceRow): Candidate[] {
  const seen = new Map<string, Candidate>();
  const out: Candidate[] = [];
  const listing = String(source.config.url ?? base).replace(JINA_PREFIX, "");
  // Card links wrap an image and the text, [![alt](img) ##### Title …](url "Title"): images go first so the
  // link text is plain; a bare image link is then left without a title and skipped, as are nav-length labels.
  const text = withoutImages(md);
  // Listings whose teasers link other articles in their prose ("capping a [chaotic three weeks](…)")
  // take only links that begin their line, after heading, list, quote or emphasis marks and image links.
  const startsLine = (at: number) =>
    /^[\s>#*+_|-]*(?:\d+[.)]\s*)?[\s*_]*$/.test(text.slice(text.lastIndexOf("\n", at - 1) + 1, at).replace(/\[\]\([^)]*\)/g, ""));
  for (const m of text.matchAll(/\[([^\]]{6,1000})\]\((https?:\/\/[^)\s]+|\/[^)\s]*)(?:\s+"([^"]*)")?\)/g)) {
    const url = absolute(m[2], base);
    if (!url || !allowed(url, source)) continue;
    const section = source.config.preserveUrlFragment === true && new URL(url).hash.length > 1 && listingItself(url, listing);
    if (!section && navigationLink(url, listing)) continue;
    if (source.config.linksStartLine === true && !startsLine(m.index!)) continue;
    const label = collapseWhitespace(m[1]!.replace(/[*_`#]/g, ""));
    // A title attribute the card text already contains is the clean title, without dates and blurbs.
    const attr = collapseWhitespace(m[3] ?? "");
    const title = attr.length >= 6 && label.includes(attr) ? attr : label;
    if (title.length < 6) continue;
    const previous = seen.get(url);
    if (previous) {
      if (needsTitle(previous.title) && !needsTitle(title)) previous.title = title;
      continue;
    }
    const candidate = { url, title };
    seen.set(url, candidate);
    out.push(candidate);
  }
  return out;
}

export function fromHtml(html: string, base: string, source: SourceRow): Candidate[] {
  const c = source.config;
  const $ = cheerio.load(html);
  const out: Candidate[] = [];
  const seen = new Set<string>();
  const listing = String(c.url ?? base).replace(JINA_PREFIX, "");
  // Sections of the listing page are posts only for sources that keep fragments as identity.
  const sectionsArePosts = c.preserveUrlFragment === true;
  // Daily editions change directory with each issue. Only trust a same-origin document base.
  const edition = absolute($("base[href]").first().attr("href"), base);
  if (!c.baseUrl && edition && new URL(edition).origin === new URL(base).origin) base = edition;
  const itemSel: string | undefined = c.itemSelector;
  const nodes = itemSel ? $(itemSel).toArray() : $("a[href]").toArray();
  for (const node of nodes) {
    const el = $(node);
    if (c.itemFilterSelector && !el.is(c.itemFilterSelector)) continue;
    const linkEl = c.linkSelector ? (el.is(c.linkSelector) ? el : el.find(c.linkSelector).first()) : el.is("a") ? el : el.find("a[href]").first();
    const url = absolute(linkEl.attr("href"), base);
    if (!url || seen.has(url) || !allowed(url, source)) continue;
    // A card or a nav link to the site's sign-in form is no post.
    if (isSignInUrl(url)) continue;
    if (!sectionsArePosts && listingItself(url, listing)) continue;
    const titleEl = c.titleSelector ? (el.is(c.titleSelector) ? el : el.find(c.titleSelector).first()) : linkEl;
    // Whitespace-only card text (a picture-only link) is no title: fall through to the link's title attribute.
    const title = collapseWhitespace(titleEl.text()) || collapseWhitespace(linkEl.attr("title") ?? "");
    if (!title) continue;
    let date: PublicationDate = { publishedAt: null, publicationTime: null };
    if (c.publishedAtSelector) {
      const dateEl = el.find(c.publishedAtSelector).first();
      date = elementDate(dateEl, c.publishedAtUtcOffset, c.publishedAtDayFirst === true);
    }
    if (!date.publishedAt && c.publishedAtRegex) {
      const m = new RegExp(c.publishedAtRegex).exec($.html(el));
      date = readPublicationDate(m?.[1], c.publishedAtUtcOffset, c.publishedAtDayFirst === true);
    }
    const candidate: Candidate = { url, title, ...date };
    if (c.listSummarySelector) {
      const card = c.listSummaryDropSelector ? el.clone() : el;
      if (c.listSummaryDropSelector) card.find(c.listSummaryDropSelector).remove();
      const summaryEl = card.is(c.listSummarySelector) ? card : card.find(c.listSummarySelector).first();
      const summary = collapseWhitespace(summaryEl.attr("content") ?? summaryEl.text());
      if (summary && summary !== title) candidate.excerpt = summary;
    }
    seen.add(url);
    out.push(candidate);
  }
  applyPageDataTimes(out, html, source.config);
  return out;
}

/**
 * Page-embedded JSON (Nuxt/SSR) carries the exact publish time while the card DOM renders only a date
 * (易车作者页：列表卡片是「2026-12-04」，页面数据里是 publishTimestamp）。Entries pair a content URL with
 * a publishTimestamp through a short window in the decoded text; the URL's tail names the article, the
 * same tail a candidate's own URL ends with. Turning on `publishedAtPageData` overrides the listing's
 * date-only time for candidates the map hits; it never invents one for a miss.
 */
export function applyPageDataTimes(out: Candidate[], html: string, c: SourceRow["config"]): void {
  if (c.publishedAtPageData !== true || !out.length) return;
  // Decode only the escaped runs: a mixed page (raw markup plus URL-encoded JSON blobs) has bare "%"
  // characters that a whole-string decode would throw on.
  const text = html.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => { try { return decodeURIComponent(run); } catch { return run; } });
  const tsRe = /\\?"publishTimestamp\\?":\s*(\d{13})/g;
  const anchors = [...text.matchAll(tsRe)];
  if (!anchors.length) return;
  const urlRe = /\\?"(?:newsUrl|mLinkUrl|contentUrl)\\?":\s*\\?"([^"]{5,160}?\.html?)\\?"/;
  const map = new Map<string, number>();
  for (let i = 0; i < anchors.length; i++) {
    // One entry per timestamp; the entry's own URL follows within the segment, before the next timestamp.
    const end = i + 1 < anchors.length ? anchors[i + 1]!.index! : Math.min(text.length, anchors[i]!.index! + 60_000);
    const url = urlRe.exec(text.slice(anchors[i]!.index!, end));
    if (!url) continue;
    const tail = url[1]!.replace(/\\/g, "").split("/").pop()!.replace(/\.html?$/, "");
    if (tail) map.set(tail, Number(anchors[i][1]!));
  }
  if (!map.size) return;
  for (const candidate of out) {
    const tail = candidate.url.split("/").pop()?.replace(/\.html?$/, "");
    const ts = tail ? map.get(tail) : undefined;
    if (ts === undefined) continue;
    // The listing's own date can be off by hours (date-only fills midnight): page data is the reading of record.
    const at = new Date(ts);
    if (candidate.publishedAt?.getTime() !== at.getTime()) {
      candidate.publishedAt = at;
      candidate.publicationTime = undefined;
    }
  }
}

/** A changelog heading that is only a date, bare or after a short label: "时间: 2026-09-10", "时间：2024-05-17". */
const DATE_HEADING = /^(?:[^\d:：]{1,12}[:：])?\s*(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/;

/** The day a date heading names, at midnight in the source's offset (Date.parse would read "时间: …" in the host's zone). */
function headingDate(title: string, utcOffset = "+08:00"): PublicationDate | undefined {
  const m = DATE_HEADING.exec(title);
  if (!m) return undefined;
  return readPublicationDate(`${m[1]}/${m[2]}/${m[3]}`, utcOffset);
}

/** Intercom renders each date heading and paragraph in sibling blocks, with persistent heading IDs. */
function fromIntercomChangelog(html: string, base: string, source: SourceRow): Candidate[] {
  const $ = cheerio.load(html);
  const out: Candidate[] = [];
  $("article .intercom-interblocks-subheading3:has(h3[id]), article .intercom-interblocks-subheading:has(h2[id])").each((_i, node) => {
    const block = $(node);
    const heading = block.find("h2[id], h3[id]").first();
    const date = readPublicationDate(heading.text(), source.config.publishedAtUtcOffset ?? "+00:00");
    if (!date.publishedAt) return;
    const parts: string[] = [];
    const titles: string[] = [];
    let next = block.next();
    while (next.length && !next.find("h2, h3").length) {
      parts.push($.html(next));
      const paragraph = next.find("p").first();
      const text = collapseWhitespace(paragraph.text());
      if (text && paragraph.children().length === 1 && paragraph.children().first().is("b, strong") && text === collapseWhitespace(paragraph.children().first().text())) titles.push(text);
      next = next.next();
    }
    const bodyHtml = sanitizeBody(parts.join(""), base);
    const bodyText = stripTags(bodyHtml);
    if (!bodyText.trim()) return;
    const url = new URL(base);
    url.hash = heading.attr("id")!;
    if (!allowed(url.toString(), source)) return;
    out.push({
      url: url.toString(), identityKey: identityKeyForUrl(url.toString(), { keepFragment: true })!,
      title: titles.join(" · ") || collapseWhitespace(heading.text()), ...date,
      bodyHtml, bodyText, bodyStatus: "ok",
    });
  });
  return out;
}

function fromDocusaurusChangelog(html: string, base: string, source: SourceRow): Candidate[] {
  const $ = cheerio.load(html);
  const out: Candidate[] = [];
  const offset = source.config.publishedAtUtcOffset;
  // A date heading is no update itself: it dates the updates under it, up to the next h2.
  let sectionDate: PublicationDate | null = null;
  $("article h2[id], article h3[id], .markdown h2[id], .markdown h3[id]").each((_i, h) => {
    const head = $(h);
    const id = head.attr("id")!;
    const title = collapseWhitespace(head.text().replace(/​/g, "").replace(/#$/, ""));
    const date = headingDate(title, offset);
    if (date !== undefined) {
      sectionDate = date;
      return;
    }
    if (head.is("h2")) sectionDate = null;
    const parts: string[] = [];
    let n = head.next();
    while (n.length && !n.is("h2, h3")) {
      parts.push($.html(n));
      n = n.next();
    }
    const bodyHtml = sanitizeBody(parts.join(""), base);
    const url = `${base.replace(/#.*$/, "")}#${id}`;
    if (!allowed(url.replace(/#.*$/, ""), source)) return;
    out.push({
      url,
      identityKey: `url:${url}`,
      title,
      ...[readPublicationDate(title, offset), sectionDate, readPublicationDate(stripTags(bodyHtml).slice(0, 80), offset)].find(d => d?.publishedAt),
      bodyHtml,
      bodyText: stripTags(bodyHtml),
      bodyStatus: "ok",
    });
  });
  return out;
}

/** Markdown documentation keeps section addresses in explicit {% id="…" %} heading annotations. */
function fromMarkdownChangelog(markdown: string, base: string, source: SourceRow): Candidate[] {
  const tokens = marked.lexer(markdown);
  const out: Candidate[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const heading = tokens[i]!;
    if (heading.type !== "heading" || heading.depth !== 2) continue;
    const anchor = /\s+\{%\s*id="([\w-]+)"\s*%\}\s*$/.exec(heading.text);
    if (!anchor) continue;
    const title = heading.text.slice(0, anchor.index).trim();
    let end = i + 1;
    while (end < tokens.length) {
      const next = tokens[end]!;
      if (next.type === "heading" && next.depth <= 2) break;
      end++;
    }
    const url = `${base.replace(/#.*$/, "")}#${anchor[1]}`;
    if (!allowed(url, source)) continue;
    const bodyHtml = sanitizeBody(marked.parser(tokens.slice(i + 1, end), { async: false }), base);
    out.push({ url, title, ...readPublicationDate(title, source.config.publishedAtUtcOffset), bodyHtml, bodyText: stripTags(bodyHtml), bodyStatus: "ok" });
  }
  return out;
}

async function fetchScript(url: string): Promise<string> {
  return requireOk(await guardedFetch(url, { timeoutMs: 25_000 }), url).text();
}

/** A double-quoted string literal in minified script. */
const SCRIPT_STRING = String.raw`"(?:[^"\\]|\\.)*"`;
function scriptString(literal: string): string {
  try {
    return JSON.parse(literal.replace(/\\x([0-9a-f]{2})/gi, "\\u00$1").replace(/\\'/g, "'"));
  } catch {
    return literal.slice(1, -1);
  }
}

/**
 * mimo.xiaomi.com (config.adapter "mimo_home"). The homepage's post rows navigate by script: its HTML has
 * their titles but no links, so the generic parse found only the menu (MiMo Desktop, 简体中文, #paper).
 * The rows are a prop of the homepage's own chunk, `sectionTitle:"Blog", … blogs:[{title:"…",
 * link:"/blog/…", desc:"…"}, …]`; the site's route table names the chunks of path "/" and the runtime's
 * chunk map their files, both in the scripts the homepage loads. A homepage that no longer looks like
 * this fails the fetch instead of falling back to the menu.
 */
async function fromMimoHome(html: string, base: string, source: SourceRow): Promise<Candidate[]> {
  let routeChunks: string[] = [];
  let chunkFile: ((id: string) => string | null) | null = null;
  // Entry scripts come last; the libraries loaded before them hold neither table.
  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/gi)].map((m) => absolute(m[1], base)).filter((u) => u !== null);
  for (const src of scripts.reverse()) {
    if (routeChunks.length && chunkFile) break;
    const js = await fetchScript(src);
    const route = /\{path:"\/",[^{}]*\}/.exec(js)?.[0];
    if (route) routeChunks = [...route.matchAll(/\.e\("([^"]+)"\)/g)].map((m) => m[1]!);
    const map = /"(static\/js\/async\/)"\+\w+\+"\."\+\(?\{([^}]*)\}\)?\[\w+\]\+"\.js"/.exec(js);
    const publicPath = /\b\w+\.p="([^"]*)"/.exec(js)?.[1];
    if (map && publicPath !== undefined) {
      const names = new Map([...map[2]!.matchAll(/"?(\w+)"?:"(\w+)"/g)].map((m) => [m[1]!, m[2]!]));
      const root = new URL(publicPath, src);
      chunkFile = (id) => (names.has(id) ? new URL(`${map[1]}${id}.${names.get(id)}.js`, root).toString() : null);
    }
  }
  if (!routeChunks.length || !chunkFile) throw new FetchError("mimo_home: no route table or chunk map in the homepage scripts");
  const listing = String(source.config.url ?? base);
  // The page's own chunk is the last one its route loads.
  for (const id of routeChunks.reverse()) {
    const file = chunkFile(id);
    if (!file) continue;
    const js = await fetchScript(file);
    const at = js.indexOf('sectionTitle:"Blog"');
    if (at < 0) continue;
    const next = js.indexOf("sectionTitle:", at + 1);
    const section = js.slice(at, next < 0 ? undefined : next);
    const out: Candidate[] = [];
    for (const [row] of section.matchAll(new RegExp(String.raw`\{(?:[^{}"]|${SCRIPT_STRING})*\}`, "g"))) {
      const field = (name: string) => {
        const m = new RegExp(String.raw`\b${name}:(${SCRIPT_STRING})`).exec(row);
        return m ? collapseWhitespace(scriptString(m[1]!)) : "";
      };
      const url = absolute(field("link"), base);
      const title = field("title");
      if (!url || !title || out.some((c) => c.url === url) || !allowed(url, source) || listingItself(url, listing)) continue;
      const desc = field("desc");
      out.push({ url, title, excerpt: desc && desc !== title ? desc : null });
    }
    return out;
  }
  throw new FetchError("mimo_home: no Blog list in the homepage's chunks");
}

// 中证网按日切分公司要闻。只读索引里的同目录数据文件，不执行网页脚本。
async function csCompany(guide: string, base: string): Promise<Candidate[]> {
  const index = /PAGE_INDEX_MAP\s*=\s*(\{.*\})/.exec(guide);
  if (!index) throw new FetchError("missing company news index");
  const files = JSON.parse(index[1]!);
  const out: Candidate[] = [];
  for (const key of ["1", "2", "3"]) {
    const name = files[key];
    if (!name && key !== "1") break;
    if (typeof name !== "string" || !/^mi4_sub_articles_\d{8}\.js$/.test(name)) throw new FetchError("invalid company news file");
    const script = await fetchScript(new URL(name, base).href);
    const data = /MI4_PAGE_ARTICLE\s*=\s*(\[.*\])/.exec(script);
    if (!data) throw new FetchError("missing company news list");
    for (const row of JSON.parse(data[1]!)) {
      if (!["中国证券报", "中国证券报·中证网"].includes(row.miOrigin) || row.external_link) continue;
      if (!row.title || !row.url) continue;
      out.push({ title: row.title, url: row.url, ...readPublicationDate(row.pub_date, "+08:00") });
    }
  }
  return out;
}

export async function fetchWebList(source: SourceRow): Promise<Candidate[]> {
  const { text: raw, viaJina, base } = await fetchListingText(source);
  const mode = source.config.adapter ?? source.config.parseMode ?? (viaJina ? "markdown" : "html");
  const htmlPath = source.config.htmlPath;
  let text = mode === "html" && typeof htmlPath === "string" ? htmlAtPath(raw, htmlPath) : raw;
  if (mode === "html" && source.config.unwrapCdata === true) text = text.replaceAll("<![CDATA[", "").replaceAll("]]>", "");
  if (!viaJina && mode !== "cs_company") contentDocument(text);
  let out: Candidate[];
  if (mode === "cs_company") out = await csCompany(text, base);
  else if (mode === "mimo_home") out = await fromMimoHome(text, base, source);
  else if (mode === "markdown") out = fromMarkdown(text, base, source);
  else if (mode === "docusaurus_changelog") out = fromDocusaurusChangelog(text, base, source);
  else if (mode === "markdown_changelog") out = fromMarkdownChangelog(text, base, source);
  else if (mode === "intercom_changelog") out = fromIntercomChangelog(text, base, source);
  else out = fromHtml(text, base, source);
  if (HEADLINE_INDEXES.has(source.id)) {
    // A review may be indexed under both an old model slug and its replacement.
    const titles = new Set<string>();
    out = out.filter(item => {
      if (!item.publishedAt || titles.has(item.title)) return false;
      titles.add(item.title);
      item.bodyStatus = "unconfirmed";
      item.raw = { indexUrl: source.config.url, indexedAt: item.publishedAt.toISOString() };
      return true;
    });
  }
  // A populated section may have no in-house reporting this time.
  if (!out.length && mode === "html" && source.config.itemFilterSelector && cheerio.load(text)(source.config.itemSelector).length) return [];
  if (out.length === 0) throw new FetchError(`no items matched (${mode})`);
  return out;
}

export interface DetailNeed {
  date: boolean;
  title: boolean;
  summary: boolean;
  /** Reuse HTML already needed for metadata; never fetch a page just for this hint. */
  body?: boolean;
}

/**
 * What a listing's detail pages add (config.detail): the date, title and summary its rules find. Each
 * rule reads the rendering it was written for. For a listing read through Jina, regexes match Jina's
 * text ("Published Time: …", "# Heading"), so that paid rendering is bought only when such a rule is
 * needed; selectors and page metadata read the page's own HTML.
 */
export async function fetchDetail(url: string, source: SourceRow, need: DetailNeed): Promise<PublicationDate & { excluded?: true; title: string | null; summary: string | null; body: ExtractedBody | null }> {
  const d = source.config.detail ?? {};
  const offset = articleUtcOffset(source.config);
  const jinaListing = String(source.config.url ?? "").startsWith(JINA_PREFIX);
  const dateInJina = need.date && jinaListing && !!d.publishedAtRegex;
  const titleInJina = need.title && jinaListing && !!d.titleRegex;
  // A rule that reads markup (a tag or attribute regex) needs the rendered HTML, like a Jina listing does;
  // plain-text rules match the HTML too, so one format serves both.
  const jina = dateInJina || titleInJina ? (await jinaRead(url, { purpose: "source_detail", subject: `source:${source.id}`, format: "html" })).raw : null;
  let html: string | null = null;
  let page: { document: ReturnType<typeof contentDocument>; url: string; whole: boolean } | null = null;
  if ((need.date && !dateInJina) || (need.title && !titleInJina) || need.summary || d.requiredSelector) {
    // The rules read a page's head and byline. A page past the size limit (a long paper with inline
    // figures) is read up to it rather than failing on every run; a body cut there is not kept.
    const rewrite = source.config.itemUrlPrefixRewrite;
    const readUrl = d.useListingUrl && rewrite?.to && url.startsWith(rewrite.to)
      ? rewrite.from + url.slice(rewrite.to.length) : url;
    // These two sites repeatedly drop connections to otherwise available articles.
    // Other sources keep their existing one-read budget and retry on the next listing.
    const read = source.id === "web-saic-official-news" || source.id === "web-news18a-dujia" ? fetchFreePage : guardedFetch;
    // An article page is asked for as HTML: cpcaauto answers a read that names no Accept with 403.
    const res = requireOk(await read(readUrl, { headers: { accept: "text/html,application/xhtml+xml,*/*;q=0.8", ...languageHeaders(source.config.acceptLanguage), ...(source.config.browserUa ? { "user-agent": BROWSER_UA } : {}) }, timeoutMs: 20_000, truncate: true }), "detail");
    // A sign-in form is no detail page: its title, date and text are not the post's.
    if (isSignInRedirect(url, res.url)) throw new UnavailablePageError("redirected to a sign-in form");
    html = res.text();
    page = { document: contentDocument(html), url: res.url, whole: !res.truncated && /html/.test(res.headers.get("content-type") ?? "") };
  }
  const $ = html === null ? null : cheerio.load(html);
  if (d.requiredSelector && !$?.(d.requiredSelector).length) {
    return { excluded: true, publishedAt: null, publicationTime: null, title: null, summary: null, body: null };
  }

  let date: PublicationDate = { publishedAt: null, publicationTime: null };
  if (need.date) {
    // The source's rule first. An authoritative rule is the only source of the date: when its byline is
    // missing, no other timestamp on the page (an update time, a related post) stands in for it.
    const dateText = dateInJina ? jina : html;
    if ($ && !dateInJina && d.publishedAtSelector) date = elementDate($(d.publishedAtSelector).first(), offset, d.publishedAtDayFirst === true);
    if (!date.publishedAt && d.publishedAtRegex && dateText !== null) date = readPublicationDate(new RegExp(d.publishedAtRegex).exec(dateText)?.[1], offset, d.publishedAtDayFirst === true);
    const authoritative = d.publishedAtAuthoritative === true && !!(d.publishedAtSelector || d.publishedAtRegex);
    if (!date.publishedAt && page && !authoritative) date = pagePublicationDate(page.document, offset);
  }

  let title: string | null = null;
  if (need.title) {
    const titleText = titleInJina ? jina : html;
    if (d.titleRegex && titleText !== null) title = collapseWhitespace(new RegExp(d.titleRegex, "m").exec(titleText)?.[1] ?? "") || null;
    else if (d.titleSelector && $) title = collapseWhitespace($(d.titleSelector).first().text()) || null;
  }

  let summary: string | null = null;
  if (need.summary && $) {
    const el = $(d.summarySelector).first();
    summary = collapseWhitespace(el.attr("content") ?? el.text()) || null;
  }

  // The body last, from the same document: Readability changes what it reads.
  let body: ExtractedBody | null = null;
  if (need.body && page?.whole && !d.bodyUrlSuffix) {
    try { body = readableDocument(page.document, page.url, pageRules(source.config)); }
    catch { /* A failed extraction must not discard the detail metadata. */ }
    // Outside it: a failure of the store while checking the cover fails the read, which is retried.
    if (body) body = { ...body, cover: await articleCover(body.cover ?? null, url, page.url) };
  }
  return { ...date, title, summary, body };
}
