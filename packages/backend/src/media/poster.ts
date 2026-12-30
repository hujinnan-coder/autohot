// Phone share posters (9:16 PNG). Same font pipeline as the share cards; the QR code opens
// the article, event, ranking or issue on the site.
import { createHash } from "node:crypto";
import { renderSVG } from "uqr";
import { ITEM_COPY, SITE } from "@aihot/site";
import { beijingWeekday } from "@aihot/contracts/time";
import { brandMark, clamp, FALLBACK_FONTS, h, nameMark, renderPng, SITE_HOST, type Node } from "./og.ts";
import { fitPosterText, posterLines } from "./poster-text.ts";

export const POSTER_TEMPLATE_VERSION = "poster-2026-12-30.1";
const BOARD_DAILY_TEMPLATE_VERSION = "poster-2026-12-16.1";
const WIDTH = 1080;
const HEIGHT = 1920;

export type PosterHeadline = { title: string; summary: string | null };
type Base = { url: string; kicker: string; date: string; hint?: string };
type ArticlePoster = Base & PosterHeadline & { source: string; score: number | null; reason?: string | null };
type StoryPoster = Base & PosterHeadline & {
  meta: string; timeline: Array<{ date: string; time: string; title: string; source: string }>;
};
type BoardPoster = Base & PosterHeadline & { meta: string; headlines: Array<PosterHeadline & { rank: number }> };
type DailyPoster = Base & PosterHeadline & { issueNumber: number; hint: string; headlines: PosterHeadline[] };
export type Poster = DailyPoster | ArticlePoster | BoardPoster | StoryPoster;

const INK = "#0e191b";
const ACCENT = "#176b75";
const textStyle = (lines: number) => ({ display: "block", wordBreak: "break-word", lineClamp: lines });

/** The dated issue has its own masthead. Leave the QR's quiet zone and the footer intact even with five long stories. */
async function dailyTree(p: DailyPoster, qr: string): Promise<Node> {
  const lines = p.headlines ?? [];
  const full = lines.length === 4;
  const sparse = lines.length < 2;
  const mint = "#92ecdc";
  const lead = h("div", {
    display: "flex", flexDirection: "column", justifyContent: "center", backgroundColor: "#103e45", color: "#ffffff",
    padding: "32px 64px", flexGrow: 1, backgroundImage: "linear-gradient(115deg, #112e35, #13575f)",
  }, [
    h("div", { display: "flex", alignItems: "center", color: mint, fontWeight: 700, fontSize: 29 }, [
      h("div", { width: 36, height: 6, backgroundColor: mint, marginRight: 17 }),
      h("span", {}, lines.length ? "01   头条" : "本期导读"),
    ]),
    h("div", { ...textStyle(sparse ? 5 : 3), marginTop: 14, fontSize: sparse ? 62 : 54, fontWeight: 700, lineHeight: 1.26 }, clamp(p.title, 120)),
    p.summary ? h("div", { ...textStyle(sparse ? 7 : full ? 3 : 4), marginTop: 18, fontSize: sparse ? 40 : 34, lineHeight: 1.42, color: "#dfefec" }, clamp(p.summary, 500)) : null,
  ].filter(Boolean));
  return h("div", {
    width: WIDTH, height: HEIGHT, display: "flex", flexDirection: "column",
    fontFamily: "Noto Sans SC", color: INK, backgroundColor: "#ffffff",
  }, [
    h("div", { display: "flex", flexDirection: "column", padding: "42px 64px 30px" }, [
      h("div", { display: "flex", alignItems: "center", justifyContent: "space-between" }, [
        (await brandMark("wordmark.svg", 50)) ?? nameMark(46, INK, ACCENT),
        h("div", { display: "flex", fontSize: 30, color: "#506064" }, `第 ${p.issueNumber} 期`),
      ]),
      h("div", { display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 15 }, [
        h("div", { display: "flex", fontSize: 72, fontWeight: 700, lineHeight: 1.1, letterSpacing: 2 }, p.kicker),
        h("div", { display: "flex", fontSize: 36, fontWeight: 700, color: ACCENT }, `${p.date.replaceAll("-", ".")}  ${beijingWeekday(p.date)}`),
      ]),
    ]),
    lead,
    ...lines.map(({ title, summary }, i) => h("div", {
      display: "flex", flexDirection: "column", justifyContent: "center", flexGrow: 1, margin: "0 64px", padding: "11px 0",
      ...(i ? { borderTop: "2px solid #d8e4e3" } : {}),
    }, h("div", { display: "flex", alignItems: "flex-start" }, [
      h("div", { display: "flex", fontSize: 38, lineHeight: 1.27, fontWeight: 700, width: 80, color: ACCENT }, String(i + 2).padStart(2, "0")),
      h("div", { display: "flex", flexDirection: "column", flex: 1 }, [
        h("div", { ...textStyle(2), fontSize: full ? 40 : 44, fontWeight: 700, lineHeight: 1.27 }, clamp(title, 100)),
        summary ? h("div", { ...textStyle(full ? 2 : 3), marginTop: 8, fontSize: full ? 32 : 34, lineHeight: 1.36, color: "#47595e" }, clamp(summary, 400)) : null,
      ].filter(Boolean)),
    ]))),
    h("div", { display: "flex", alignItems: "center", padding: "22px 64px", backgroundColor: "#eaf4f2" }, [
      h("div", { display: "flex", flexDirection: "column", flex: 1 }, [
        h("div", { display: "flex", fontSize: 42, fontWeight: 700, color: INK }, "长按识别，阅读本期日报"),
        h("div", { display: "flex", marginTop: 10, fontSize: 32, color: "#47595e" }, p.hint),
        h("div", { display: "flex", marginTop: 22, fontSize: 30, fontWeight: 700, color: ACCENT }, `${SITE_HOST} · 含 AI 生成内容`),
      ]),
      h("div", { display: "flex", padding: 32, backgroundColor: "#ffffff" }, [
        h("img", { width: 196, height: 196 }, undefined, { src: qr, width: 196, height: 196 }),
      ]),
    ]),
  ]);
}

const LEFT = 72;
const COL = WIDTH - LEFT * 2;
const PAPER = "#fbfbf8";
const MUTED = "#485e61";
const LINE = "#d5e1df";
const MINT = "#e6f3f0";
const CONTENT_END = 1560;
type Block = ReturnType<typeof fitPosterText>;

function box(left: number, top: number, width: number, height: number, color: string, radius = 0) {
  return h("div", { display: "flex", position: "absolute", left, top, width, height, backgroundColor: color, borderRadius: radius });
}

function label(value: string, x: number, y: number, size: number, color = INK, bold = false, line = Math.round(size * 1.3), right = false) {
  return h("div", {
    display: "flex", position: "absolute", ...(right ? { right: x } : { left: x }), top: Math.round(y),
    fontSize: size, fontWeight: bold ? 700 : 400, color, whiteSpace: "pre", lineHeight: line / size,
  }, value);
}

function block(b: Block, x: number, y: number, color = INK, bold = false) {
  return label(b.text, x, y, b.size, color, bold, b.leading);
}

function section(name: string, right: string) {
  return [
    box(LEFT, 197, 7, 35, ACCENT),
    label(posterLines(name, 505, 36, 1, 700)[0], LEFT + 24, 190, 36, ACCENT, true),
    label(posterLines(right, 398, 32, 1)[0] ?? "", LEFT, 193, 32, MUTED, false, 42, true),
  ];
}

function articleBody(p: ArticlePoster) {
  const nodes = section(p.kicker, p.score === null ? "" : `精选 · ${Math.round(p.score)} 分`);
  const reason = p.reason && p.reason !== p.summary ? p.reason : null;
  const note = reason && fitPosterText(reason, COL - 80, 222, 38, 34);
  const end = 1450 - (note ? note.height + 184 : 0);
  const title = fitPosterText(p.title, COL, 400, 86, 56, 700);
  const summary = p.summary && p.summary !== p.title && fitPosterText(p.summary, COL, end - 300 - title.height - 50, 47, 36);
  const top = 300 + Math.round((end - 300 - title.height - (summary ? summary.height + 50 : 0)) * 0.36);
  nodes.push(block(title, LEFT, top, INK, true));
  if (summary) nodes.push(block(summary, LEFT, top + title.height + 50, MUTED));
  if (note) {
    nodes.push(
      box(LEFT, end + 36, COL, note.height + 138, MINT, 20),
      label(ITEM_COPY.reasonLabel, LEFT + 40, end + 66, 34, ACCENT, true),
      block(note, LEFT + 40, end + 136),
    );
  }
  nodes.push(label(posterLines(`来源：${p.source}`, COL, 32, 1)[0], LEFT, 1510, 32, MUTED));
  return nodes;
}

async function boardTree(p: BoardPoster, qr: string): Promise<Node> {
  const headlines = p.headlines.slice(0, 3);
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
      ]),
      h("div", { ...textStyle(titleLines), textWrap: len <= 30 ? "balance" : "wrap", marginTop: 22, fontSize: titleSize, fontWeight: 700, lineHeight: 1.3, color: INK }, title),
      summary ? h("div", { ...textStyle(summaryLines), marginTop: compact ? 20 : 28, fontSize: summarySize, lineHeight: compact ? 1.5 : 1.6, color: "#3a484c" }, summary) : null,
      ...headlines.flatMap(({ title, rank, summary }) => [
        h("div", { flex: 1 }),
        h("div", { display: "flex", alignItems: "flex-start", marginTop: compact ? 20 : 32, paddingTop: compact ? 18 : 24, borderTop: "2px solid rgba(23,107,117,0.15)" }, [
          h("div", { display: "flex", width: 70, fontSize: 36, fontWeight: 700, lineHeight: 1.4, color: ACCENT }, String(rank).padStart(2, "0")),
          h("div", { display: "flex", flexDirection: "column", flex: 1 }, [
            h("div", { ...textStyle(2), fontSize: 38, fontWeight: 700, lineHeight: 1.3, color: INK }, clamp(title, 100)),
            summary ? h("div", { ...textStyle(detailLines), marginTop: 8, fontSize: compact ? 34 : 36, lineHeight: 1.45, color: "#47595e" }, clamp(summary, 400)) : null,
          ].filter(Boolean)),
        ].filter(Boolean)),
      ]),
      h("div", { ...textStyle(1), marginTop: 26, fontSize: 30, color: "#66757a" }, clamp(p.meta, 48)),
      h("div", { flex: 1.5, minHeight: 28 }),
      h(
        "div",
        { display: "flex", alignItems: "center", padding: "28px 40px", borderRadius: 32, backgroundColor: "#ffffff", boxShadow: "0 1px 2px rgba(14,25,27,0.06), 0 12px 32px rgba(14,25,27,0.07)" },
        [
          h("img", { width: 208, height: 208 }, undefined, { src: qr, width: 208, height: 208 }),
          h("div", { display: "flex", flexDirection: "column", marginLeft: 44, flex: 1 }, [
            h("div", { display: "flex", fontSize: 40, fontWeight: 700, color: INK }, "长按识别二维码"),
            h("div", { display: "flex", marginTop: 14, fontSize: 30, lineHeight: 1.5, color: "#66757a" }, p.hint ?? "查看报道来源"),
            h("div", { display: "flex", marginTop: 22, fontSize: 28, color: ACCENT }, `${SITE_HOST} · 含 AI 生成内容`),
          ]),
        ],
      ),
      h("div", { display: "flex", justifyContent: "center", marginTop: 28, fontSize: 28, color: "#7a898e" }, `${SITE.name} · ${SITE.tagline}`),
    ].filter(Boolean),
  );
}

function storyBody(p: StoryPoster) {
  const nodes = section(p.kicker, p.meta);
  const timeline = p.timeline.length >= 2;
  const title = fitPosterText(p.title, COL, timeline ? 310 : 424, 78, 54, 700);
  const width = COL - 206;
  const points = timeline ? p.timeline.map(report => {
    const head = fitPosterText(report.title, width, 112, 42, 36, 700);
    return { ...report, head, height: head.height + 58 };
  }) : [];
  const pointHeight = points.reduce((sum, p) => sum + p.height, 0);
  const available = CONTENT_END - 288 - title.height - 40;
  const bodySpace = timeline ? Math.min(330, available - pointHeight - 126 - 32 * points.length) : available;
  const summary = p.summary && p.summary !== p.title && !points.some(point => point.title === p.summary)
    && fitPosterText(p.summary, COL, bodySpace, timeline ? 42 : 48, 36);
  const top = timeline ? 288 : 288 + Math.round((available - (summary ? summary.height : 0)) * 0.34);
  nodes.push(block(title, LEFT, top, INK, true));
  let y = top + title.height + 40;
  if (summary) {
    nodes.push(block(summary, LEFT, y, MUTED));
    y += summary.height;
  }
  if (!timeline) return nodes;

  const gap = Math.min(105, Math.floor((CONTENT_END - y - pointHeight - 126) / points.length));
  y += Math.min(94, Math.floor((CONTENT_END - y - pointHeight - 82 - gap * points.length)));
  nodes.push(
    box(LEFT, y, COL, 2, LINE),
    label("关键报道时间线", LEFT, y + 30, 36, ACCENT, true),
    label("北京时间", LEFT, y + 34, 30, MUTED, false, 40, true),
  );
  y += 82 + gap;
  const multiYear = points[0].date.slice(0, 4) !== points.at(-1)!.date.slice(0, 4);
  for (const [i, point] of points.entries()) {
    const last = i === points.length - 1;
    const center = y + Math.round(point.head.leading / 2);
    if (!last) nodes.push(box(LEFT + 10, center, 3, point.height + gap, "#b0ceca"));
    nodes.push(
      box(LEFT, center - 11, 22, 22, ACCENT, 11),
      label(multiYear ? point.date : point.date.slice(5), LEFT + 40, y, multiYear ? 26 : 35, ACCENT, true, point.head.leading),
      label(point.time, LEFT + 40, y + point.head.leading + 8, 29, MUTED),
      block(point.head, LEFT + 206, y, INK, true),
      label(posterLines(point.source, width, 30, 1)[0], LEFT + 206, y + point.head.height + 12, 30, MUTED),
    );
    if (!last) nodes.push(box(LEFT + 5, center - 6, 12, 12, PAPER, 6));
    y += point.height + gap;
  }
  return nodes;
}

async function tree(p: Poster): Promise<Node> {
  const classic = "headlines" in p;
  const qr = `data:image/svg+xml;base64,${Buffer.from(renderSVG(p.url, { border: classic ? 0 : 4, ecc: "M", blackColor: INK, whiteColor: "#ffffff" })).toString("base64")}`;
  if (classic) return "issueNumber" in p ? dailyTree(p, qr) : boardTree(p, qr);
  const body = "timeline" in p ? storyBody(p) : articleBody(p);
  return h("div", {
    width: WIDTH, height: HEIGHT, display: "flex", fontFamily: "Noto Sans SC", color: INK, backgroundColor: PAPER,
  }, [
    h("div", { display: "flex", position: "absolute", left: LEFT, top: 58 }, [
      (await brandMark("wordmark.svg", 46)) ?? nameMark(44, INK, ACCENT),
    ]),
    label(p.date, LEFT, 60, 31, MUTED, false, 44, true),
    box(LEFT, 150, COL, 2, LINE),
    ...body,
    box(0, 1620, WIDTH, 300, MINT),
    label("长按识别二维码", LEFT, 1680, 43, INK, true),
    label(posterLines(p.hint ?? "查看报道来源", 660, 34, 1)[0], LEFT, 1755, 34, MUTED),
    label(`${posterLines(SITE_HOST, 410, 30, 1, 700)[0]} · 含 AI 生成内容`, LEFT, 1824, 30, ACCENT, true),
    h("img", { position: "absolute", top: 1646, right: LEFT, width: 248, height: 248 }, undefined, { src: qr, width: 248, height: 248 }),
  ]);
}

export function posterEtag(p: Poster): string {
  const version = "headlines" in p ? BOARD_DAILY_TEMPLATE_VERSION : POSTER_TEMPLATE_VERSION;
  return createHash("sha256").update(version).update(FALLBACK_FONTS.join()).update(JSON.stringify(p)).digest("hex").slice(0, 24);
}

/** PNG bytes for a poster, from the disk cache when this exact poster was rendered before. */
export async function renderPoster(p: Poster): Promise<{ png: Buffer; etag: string }> {
  const etag = posterEtag(p);
  return { png: await renderPng(`poster-${etag}`, { width: WIDTH, height: HEIGHT }, () => tree(p)), etag };
}
