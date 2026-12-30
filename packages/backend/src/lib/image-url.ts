// Reject non-content images at ingestion and public reads: extracted bodies can mislabel tracking
// endpoints and video pages as illustrations. Site chrome (QR codes, app promos, wordmarks, avatars)
// is not article illustration either, so a feed that re-reports one cannot make it a story cover.
import { readFileSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "../config.ts";
import { isVideoPageUrl } from "./video-url.ts";

const TRACKING_HOSTS = new Set([
  "ids4.ad.gt", "ids.ad.gt", "secure.adnxs.com", "sync.1rx.io", "ssum-sec.casalemedia.com",
  "sync.smartadserver.com", "token.rubiconproject.com", "image2.pubmatic.com", "sync.go.sonobi.com", "onetag-sys.com",
]);

const CHROME_LABEL = /(二维码|扫码|小程序码|公众号|关注我们|下载\s*APP|APP\s*下载|QR\s*code|scan\s*(?:to|this|the)|follow\s+us)/i;
const CHROME_PATH = /(?:^|[/\-_])(?:qrcode|qr_code|qr|ewm|erweima|weixingongzhonghao|wxqr|weixin|wechat|gravatar)(?:[/\-_.]|$)/i;
const CHROME_FILE = /^(?:logo|avatar|gravatar|qr|qrcode|qr_code|ewm|weixin|wechat|icon|menu-button|uparrow)(?:[-_][a-z0-9]+)?\.(?:png|jpe?g|gif|svg|webp)$/i;

/** Exact site chrome URLs from site/chrome-images.json, matched without query strings. */
let chromeUrls: Set<string> | null = null;
function knownChromeUrls(): Set<string> {
  if (chromeUrls) return chromeUrls;
  try {
    const list: unknown = JSON.parse(readFileSync(path.join(REPO_ROOT, "site/chrome-images.json"), "utf8"));
    chromeUrls = new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : []);
  } catch {
    chromeUrls = new Set();
  }
  return chromeUrls;
}

export function isNonArticleImage(src: string, width?: string, height?: string, label?: string): boolean {
  if (/^data:/i.test(src) && !/^data:image\/[a-z0-9.+-]+[;,]/i.test(src)) return true;
  if (width !== undefined && height !== undefined && Number(width) <= 1 && Number(height) <= 1) return true;
  if (label && CHROME_LABEL.test(label)) return true;
  try {
    const u = new URL(src);
    if (TRACKING_HOSTS.has(u.hostname)) return true;
    const known = knownChromeUrls();
    if (known.has(src) || known.has(src.split("?")[0]!)) return true;
    if (!/^data:/i.test(src)) {
      const pathname = u.pathname.replace(/%2f/gi, "/");
      const file = pathname.split("/").pop() ?? "";
      if (pathname.toLowerCase().includes("/avatar/") || CHROME_PATH.test(pathname) || CHROME_FILE.test(file)) return true;
    }
  } catch {
    // Relative references may still be resolved against the article. Broken HTTP URLs cannot be signed.
    return /^https?:\/\//i.test(src);
  }
  // A video page is HTML, never image bytes. The same hosts also serve real icons and thumbnails, and
  // video links and video elements are outside this image-only exclusion.
  return isVideoPageUrl(src);
}
