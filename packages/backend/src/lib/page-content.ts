// HTTP 200 can be a publisher's error page, including behind a paid browser renderer.
import { parseHTML } from "linkedom";
import { collapseWhitespace, stripTags } from "./text.ts";

export class UnavailablePageError extends Error {
  constructor(reason: string) { super(`Unavailable page: ${reason}`); }
}

/** Match page-level error labels and observed interstitial templates, never keywords in prose. */
export function assertPageContent(title: string, text: string): void {
  const label = collapseWhitespace(title).split(/\s+[|—–-]\s+/)[0]!;
  if (/^(?:(?:error\s*)?(?:401|403|404|410|429|500|502|503|504)(?:\s*:?\s*(?:page )?(?:not found|forbidden|unauthorized|gone|too many requests|internal server error|bad gateway|service unavailable|gateway time-?out))?|(?:page )?not found|access denied|just a moment\.{0,3}|attention required!?|security verification)$/i.test(label)) {
    throw new UnavailablePageError(title);
  }
  const lead = collapseWhitespace(text);
  if (/^(?:[\w.-]+\s+)?Performing security verification This website uses a security service to protect against malicious bots\./i.test(lead)
    || /^We couldn't find the page you were looking for\. This is either because:/i.test(lead)) {
    throw new UnavailablePageError("error or security interstitial instead of content");
  }
  // A paywalled page whose article is invisible gives Readability its accessibility links; that
  // "body" changes with the page chrome on every fetch (FT), so it is no body at all. The shell is
  // a run of skip links at the very top; prose merely mentions one or two of them.
  const skipLinks = lead.slice(0, 160).match(/Accessibility help|Skip to (?:navigation|main content|content|footer)/gi);
  if (skipLinks && skipLinks.length >= 3) {
    throw new UnavailablePageError("accessibility navigation instead of content");
  }
}

/** Enough of the page's opening text for the interstitial templates above. */
const LEAD_CHARS = 1000;

type PageNode = { nodeType: number; nodeValue: string | null; localName?: string; childNodes: ArrayLike<PageNode> };

/** The text a page opens with, read from its tree: element boundaries separate words; scripts and styles are no text. */
function leadText(node: PageNode, out: string[] = [], length = { chars: 0 }): string {
  for (const child of Array.from(node.childNodes)) {
    if (length.chars >= LEAD_CHARS) break;
    if (child.nodeType === 3) {
      out.push(child.nodeValue ?? "");
      length.chars += child.nodeValue?.length ?? 0;
    } else if (child.nodeType === 1 && !["script", "style", "noscript", "template"].includes(child.localName ?? "")) {
      out.push(" ");
      leadText(child, out, length);
      out.push(" ");
    }
  }
  return out.join("");
}

/** The page, parsed once, after its title, main heading and opening text passed the boundary check. */
export function contentDocument(html: string) {
  const { document } = parseHTML(html);
  const body = document.querySelector("body");
  assertPageContent(document.querySelector("title")?.textContent ?? "", body ? leadText(body as unknown as PageNode) : stripTags(html));
  assertPageContent(document.querySelector("h1")?.textContent ?? "", "");
  return document;
}
