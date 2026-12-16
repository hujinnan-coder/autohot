// Jina Reader (r.jina.ai): browser-rendered page text. Both the free and paid tiers use the egress
// proxy, receipts, and the per-minute/hour/day budget (any zero stops it); only the paid tier (an API
// key) is charged, so only it counts against the cost hard cap.
import { randomUUID } from "node:crypto";
import { credential } from "../config.ts";
import { guardedFetch } from "../lib/http-fetch.ts";
import { assertPageContent, contentDocument, UnavailablePageError } from "../lib/page-content.ts";
import { assertAccepted, FREE, paidRequest, PER_REQUEST } from "./receipts.ts";

/** A source address read through Jina: this prefix, then the page's own address. */
export const JINA_PREFIX = "https://r.jina.ai/";

/** Jina's answer starts with header lines (Title, URL Source, Published Time); the page follows this line. */
const CONTENT = "\nMarkdown Content:\n";

/**
 * The failures of the platform Reader runs on, each saying the application never answered: its gateway's 503
 * (no response headers from the application) and the generic 500 page of the application platform.
 */
const PLATFORM_FAILURE = new Map<number, RegExp>([
  [503, /^upstream connect error or disconnect\/reset before headers/],
  [500, /^<html><head>\s*<meta http-equiv="content-type" content="text\/html;charset=utf-8">\s*<title>500 Server Error<\/title>/],
]);

/**
 * Whether a failed read is known not to have been charged. Only an answer of Reader's own platform, received
 * from Reader itself, says so. Reader bills the tokens of what a request returns and states that a failed
 * request is not charged (jina.ai/reader), and its code sets a charge only once a page is formatted and its
 * answer is on its way. Behind a relay nobody can tell which hop failed; an error the application composed
 * itself (an error in JSON, "internal server error") may follow a charge; a 502, a 504 or a 408 may be a
 * relay's view of a read that did run. All of those keep the reservation. What this cannot tell apart is
 * a read that had just finished and reported its use when its answer was lost: that one is released too,
 * for the price of one read.
 */
const readerNotBilled = (direct: boolean, status: number, body: string) =>
  direct && (PLATFORM_FAILURE.get(status)?.test(body) ?? false);

/**
 * Reads a page through Jina: `raw` is the whole answer, `markdown` the page after its header lines.
 * The receipt key is the target URL plus the day, so a same-day retry of an article's body or detail
 * reuses it. A listing is read afresh on every fetch (`perRead`): with the day key every later fetch saw
 * the morning's page. Each such read has a receipt of its own, so after one whose outcome is unknown the
 * next fetch pays for a new read instead of waiting on it. A caller that reads on rounds of its own keys the
 * read by its `round`: a retry of the round reuses it, the next round reads afresh.
 */
export async function jinaRead(
  targetUrl: string,
  opts: {
    purpose: string;
    subject: string;
    format?: "markdown" | "html";
    cacheToleranceSeconds?: number;
    perRead?: boolean;
    round?: string;
    removeSelector?: string;
    waitForSelector?: string;
    renderTimeoutSeconds?: number;
  },
): Promise<{ markdown: string; raw: string; receiptId: number }> {
  const key = credential("collectors", "JINA_API_KEY");
  const relay = credential("collectors", "JINA_BASE_URL");
  const base = (relay ?? "https://r.jina.ai").replace(/\/$/, "");
  // A listing whose freshness matters (xAI news) caps how old Jina's cached rendering may be.
  const tolerance: Record<string, string> = Number.isInteger(opts.cacheToleranceSeconds) && opts.cacheToleranceSeconds! >= 0 ? { "x-cache-tolerance": String(opts.cacheToleranceSeconds) } : {};
  const remove: Record<string, string> = opts.removeSelector ? { "x-remove-selector": opts.removeSelector } : {};
  const wait: Record<string, string> = opts.waitForSelector ? { "x-wait-for-selector": opts.waitForSelector } : {};
  const renderTimeout = opts.renderTimeoutSeconds ?? 0;
  const timeout: Record<string, string> = Number.isInteger(renderTimeout) && renderTimeout > 0 ? { "x-timeout": String(renderTimeout) } : {};
  const day = new Date().toISOString().slice(0, 10);
  // A per-read listing is keyed by an ID of its own, not the clock: two reads can see the same clock reading.
  const read = opts.round ? { round: opts.round } : opts.perRead ? { read: randomUUID() } : {};
  const receipt = await paidRequest(
    { service: "jina", model: null, purpose: opts.purpose, subject: opts.subject, identity: { url: targetUrl, day, format: opts.format ?? "markdown", ...read, ...remove, ...wait, ...timeout }, requestSummary: { url: targetUrl }, costBound: key ? PER_REQUEST : FREE },
    async () => {
      const res = await guardedFetch(`${base}/${targetUrl}`, {
        headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), "x-return-format": opts.format ?? "markdown", accept: "text/plain", ...tolerance, ...remove, ...wait, ...timeout },
        // Leave time for the request and response around Jina's own rendering deadline.
        timeoutMs: timeout["x-timeout"] ? Math.max(60_000, renderTimeout * 1000 + 5_000) : 60_000,
        maxBytes: 6 * 1024 * 1024,
      });
      const text = res.text();
      assertAccepted("jina", res.status, text, readerNotBilled(relay === null, res.status, text));
      // Billed in tokens; estimated at about ¥0.36 per million. Without the usage header nothing is guessed.
      const tokens = Number(res.headers.get("x-usage-tokens")) || null;
      const cost = key && tokens ? { amount: (tokens / 1e6) * 0.36, currency: "CNY", basis: "estimated" as const } : null;
      return { response: { text: text.slice(0, 2_000_000), status: res.status }, requestId: res.headers.get("x-request-id"), usage: { bytes: res.body.length, tokens }, cost };
    },
  );
  const raw = String((receipt.response as { text?: string })?.text ?? "");
  const at = raw.indexOf(CONTENT);
  const markdown = (at < 0 ? raw : raw.slice(at + CONTENT.length)).trim();
  // The renderer can bill the read even when the target failed. Validate after saving its receipt,
  // and only read protocol warnings before Markdown Content (an article may quote the same words).
  if (opts.format === "html") contentDocument(raw);
  else {
    const header = at < 0 ? "" : raw.slice(0, at);
    const failure = /^Warning:.*(?:Target URL returned error [45]\d\d\b|requiring CAPTCHA).*$/im.exec(header);
    if (failure) throw new UnavailablePageError(failure[0]);
    assertPageContent(/^Title:\s*(.*)$/im.exec(header)?.[1] ?? "", markdown);
  }
  return { markdown, raw, receiptId: receipt.receiptId };
}
