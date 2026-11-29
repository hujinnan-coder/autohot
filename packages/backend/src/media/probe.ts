// Probe an image's real pixel size: covers and card art get cropped to fixed frames, so an extreme
// aspect ratio (phone screenshots, parameter tables stitched into one wide picture) reads as a broken
// image even though every pixel is there. Collectors store the probed size on the media entry, and the
// public cover pickers skip ratios they know are extreme.
import sharp from "sharp";
import { guardedFetch, requireOk } from "../lib/http-fetch.ts";

const TIMEOUT_MS = 6_000;
const MAX_BYTES = 3 * 1024 * 1024;
// 微博图床对浏览器与爬虫 UA 全 403、裸工具 UA 放行（与 images.ts 的头像抓取同一条规则）。
const sinaimg = (url: string) => /\.sinaimg\.cn$/.test(new URL(url).hostname);

export interface ProbedSize {
  width: number;
  height: number;
}

/** Real pixel size of an image URL, or null when it cannot be fetched or parsed in time. */
export async function probeImageSize(url: string): Promise<ProbedSize | null> {
  try {
    const isSinaimg = sinaimg(url);
    const res = requireOk(await guardedFetch(url, {
      timeoutMs: TIMEOUT_MS,
      maxBytes: MAX_BYTES,
      truncate: true,
      ...(isSinaimg ? { headers: { "user-agent": "curl/8" }, route: "direct" as const } : {}),
    }), "image probe");
    const meta = await sharp(res.body).metadata();
    if (!meta.width || !meta.height) return null;
    return { width: meta.width, height: meta.height };
  } catch {
    return null;
  }
}

/** A known size whose aspect ratio is too extreme for a cover frame (portrait shots, wide strips). */
export function extremeAspect(size: { width?: number | null; height?: number | null }): boolean {
  if (!size.width || !size.height) return false;
  const ratio = size.width / size.height;
  return ratio < 0.6 || ratio > 2.8;
}
