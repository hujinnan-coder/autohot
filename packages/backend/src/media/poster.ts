// Phone share posters (9:16 PNG). Same font pipeline as the share cards; the QR code opens
// the article, event, ranking or issue on the site.
import { createHash } from "node:crypto";
import { renderSVG } from "uqr";
import { SITE } from "@aihot/site";
import { brandMark, clamp, FALLBACK_FONTS, h, nameMark, renderPng, SITE_HOST, type Node } from "./og.ts";

export const POSTER_TEMPLATE_VERSION = "poster-2026-12-15.2";
const WIDTH = 1080;
const HEIGHT = 1920;

export type PosterHeadline = { title: string; rank?: number; summary: string | null };

export type Poster = {
  url: string;
  kicker: string;
  title: string;
  summary: string | null;
  headlines?: PosterHeadline[];
  date: string;
} & (
  | { source: string; score: number | null }
  | { meta: string | null; hint: string }
);

const INK = "#0e191b";
const ACCENT = "#176b75";
const textStyle = (lines: number) => ({ display: "block", wordBreak: "break-word", lineClamp: lines });

async function tree(p: Poster): Promise<Node> {
  const article = "source" in p;
  const headlines = p.headlines?.slice(0, 3) ?? [];
  const meta = article ? `来源：${p.source}` : p.meta;
  const title = clamp(p.title, 72);
  const len = [...title].length;
  // Budget by rendered lines, including mixed Chinese/Latin text, leaving the QR panel clear.
  const compact = headlines.length >= 2;
  const titleSize = compact || len > 48 ? 56 : len > 30 ? 62 : 72;
  const titleLines = compact ? 3 : len > 48 ? 5 : 4;
  const summary = p.summary ? clamp(p.summary, 1000) : null;
  const shortSummary = !compact && summary && [...summary].length <= 120;
  const summarySize = compact ? 36 : shortSummary ? 46 : 38;
  const summaryLines = shortSummary ? 7 : [13, 8, 6, 4][headlines.length]!;
  const detailLines = headlines.length === 3 ? 2 : 3;
  const qr = `data:image/svg+xml;base64,${Buffer.from(renderSVG(p.url, { border: 0, ecc: "M", blackColor: INK, whiteColor: "#ffffff" })).toString("base64")}`;
  return h(
    "div",
    {
      width: WIDTH,
      height: HEIGHT,
      display: "flex",
      flexDirection: "column",
      padding: "68px 88px 56px",
      fontFamily: "Noto Sans SC",
      color: INK,
      backgroundColor: "#f5f6f5",
      backgroundImage: "radial-gradient(circle at 100% 0%, rgba(23,107,117,0.16), rgba(245,246,245,0) 52%), radial-gradient(circle at 0% 100%, rgba(44,226,232,0.10), rgba(245,246,245,0) 45%)",
    },
    [
      h("div", { display: "flex", alignItems: "center", justifyContent: "space-between" }, [
        (await brandMark("wordmark.svg", 56)) ?? nameMark(50, INK, ACCENT),
        h("div", { display: "flex", fontSize: 30, color: "#66757a" }, p.date),
      ]),
      h("div", { flex: 1 }),
      h("div", { display: "flex", alignItems: "center", marginTop: 42 }, [
        h("div", { width: 12, height: 12, borderRadius: 999, backgroundColor: ACCENT, marginRight: 16 }),
        h("div", { display: "flex", fontSize: 30, fontWeight: 700, color: ACCENT, letterSpacing: 1 }, clamp(p.kicker, 20)),
        article && p.score !== null
          ? h("div", { display: "flex", marginLeft: 20, padding: "4px 16px", borderRadius: 999, backgroundColor: "rgba(23,107,117,0.09)", fontSize: 26, color: "#0f5a63" }, `精选 · ${Math.round(p.score)} 分`)
          : null,
      ].filter(Boolean)),
      h("div", { ...textStyle(titleLines), textWrap: len <= 30 ? "balance" : "wrap", marginTop: 22, fontSize: titleSize, fontWeight: 700, lineHeight: 1.3, color: INK }, title),
      summary ? h("div", { ...textStyle(summaryLines), marginTop: compact ? 20 : 28, fontSize: summarySize, lineHeight: compact ? 1.5 : 1.6, color: "#3a484c" }, summary) : null,
      ...headlines.flatMap(({ title, rank, summary }) => [
        h("div", { flex: 1 }),
        h("div", { display: "flex", alignItems: "flex-start", marginTop: compact ? 20 : 32, paddingTop: compact ? 18 : 24, borderTop: "2px solid rgba(23,107,117,0.15)" }, [
          rank ? h("div", { display: "flex", width: 70, fontSize: 36, fontWeight: 700, lineHeight: 1.4, color: ACCENT }, String(rank).padStart(2, "0")) : null,
          h("div", { display: "flex", flexDirection: "column", flex: 1 }, [
            h("div", { ...textStyle(2), fontSize: 38, fontWeight: 700, lineHeight: 1.3, color: article ? ACCENT : INK }, clamp(title, 100)),
            summary ? h("div", { ...textStyle(detailLines), marginTop: 8, fontSize: compact ? 34 : 36, lineHeight: 1.45, color: "#47595e" }, clamp(summary, 400)) : null,
          ].filter(Boolean)),
        ].filter(Boolean)),
      ]),
      meta ? h("div", { ...textStyle(1), marginTop: 26, fontSize: 30, color: "#66757a" }, clamp(meta, 48)) : null,
      h("div", { flex: 1.5, minHeight: 28 }),
      h(
        "div",
        { display: "flex", alignItems: "center", padding: "28px 40px", borderRadius: 32, backgroundColor: "#ffffff", boxShadow: "0 1px 2px rgba(14,25,27,0.06), 0 12px 32px rgba(14,25,27,0.07)" },
        [
          h("img", { width: 208, height: 208 }, undefined, { src: qr, width: 208, height: 208 }),
          h("div", { display: "flex", flexDirection: "column", marginLeft: 44, flex: 1 }, [
            h("div", { display: "flex", fontSize: 40, fontWeight: 700, color: INK }, "长按识别二维码"),
            h("div", { display: "flex", marginTop: 14, fontSize: 30, lineHeight: 1.5, color: "#66757a" }, article ? "阅读全文、中文译文与原文链接" : p.hint),
            h("div", { display: "flex", marginTop: 22, fontSize: 28, color: ACCENT }, SITE_HOST),
          ]),
        ],
      ),
      h("div", { display: "flex", justifyContent: "center", marginTop: 28, fontSize: 28, color: "#7a898e" }, `${SITE.name} · ${SITE.tagline}`),
    ].filter(Boolean),
  );
}

export function posterEtag(p: Poster): string {
  return createHash("sha256").update(POSTER_TEMPLATE_VERSION).update(FALLBACK_FONTS.join()).update(JSON.stringify(p)).digest("hex").slice(0, 24);
}

/** PNG bytes for a poster, from the disk cache when this exact poster was rendered before. */
export async function renderPoster(p: Poster): Promise<{ png: Buffer; etag: string }> {
  const etag = posterEtag(p);
  return { png: await renderPng(`poster-${etag}`, { width: WIDTH, height: HEIGHT }, () => tree(p)), etag };
}
