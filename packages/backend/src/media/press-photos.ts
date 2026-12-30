// Compare a credited editorial crop with a dated newsroom contact sheet.
// The comparison uses only pixels, never sequence numbers or model names.
import { load } from "cheerio";
import sharp from "sharp";
import { luma, ssim, type Luma } from "./similarity.ts";

export const pressIndex = "https://media.mbusa.com/all-photos";
export type Frame = { src: string; page: string; number: string; credit?: string; album?: string };
type SetOfPhotos = { link: string; heading: string; images: string[] };
type ImageReader = (src: string) => Promise<Buffer>;

export function galleryReferences(html: string, url: string, credit = /^Mercedes-Benz(?: USA)?$/i) {
  const $ = load(html);
  const timestamp = Date.parse($('meta[property="article:published_time"]').attr("content") ?? "");
  const groups: SetOfPhotos[] = [];
  const source = (figure: ReturnType<typeof $>) => {
    if (!credit.test(figure.find(".body-img-caption, .item-img-caption").text().trim())) return null;
    const src = figure.find("img").first().attr("src");
    return src && /^https:\/\/static\d+\.topspeedimages\.com\/wordpress\/wp-content\/uploads\//.test(src) ? src : null;
  };
  const cover = source($("article .heading_image figure").first());
  $("article .article-body [data-article-gallery]").each((_, el) => {
    const heading = $(el).parent().prev("h2[id],h3[id],h4[id]").attr("id");
    const id = $(el).attr("data-gallery-id");
    if (!heading || !id) return;
    const figures = $(el).find("[id]").filter((_, node) => node.attribs.id === id).find(".gallery-main-img figure");
    const images = figures.toArray().map(node => source($(node)));
    if (!images.length || images.length > 8 || !images.every((s): s is string => !!s) || new Set(images).size !== images.length) return;
    const link = new URL(url);
    link.hash = heading;
    groups.push({ link: link.href, heading: $(el).parent().prev().text().trim().replace(/\s+/g, " "), images });
  });
  if (groups.length !== $("article .article-body [data-article-gallery]").length) groups.length = 0;
  return { timestamp, cover, groups };
}

export function pressCandidates(html: string, timestamp: number): Frame[] {
  const $ = load(html);
  const frames = new Map<string, Frame>();
  $('img[alt^="Pre Media "]').each((_, el) => {
    const card = $(el).parent().parent();
    const page = card.find("a[href]").first().attr("href") ?? "";
    const src = $(el).attr("src") ?? "";
    const number = /^Pre Media (\d{2}C\d{4} \d{3})$/.exec($(el).attr("alt") ?? "")?.[1];
    const day = Date.parse((/[A-Za-z]+ \d{1,2}, \d{4}/.exec(card.text())?.[0] ?? "") + " UTC");
    if (!number || !(day <= timestamp + 86400000 && timestamp - day <= 4 * 86400000)) return;
    if (!/^https:\/\/media\.mbusa\.com\/media\/[a-f0-9-]{36}\/pre-media-/.test(page)
      || !page.endsWith(number.toLowerCase().replace(" ", "-"))
      || !/^https:\/\/media\.mbusa\.com\/storage\/media\/thumbnails\/[A-Za-z0-9]+_thumb\.jpg$/.test(src)) return;
    frames.set(src, { src, page, number });
  });
  return [...frames.values()];
}

async function fingerprint(bytes: Buffer) {
  const image = sharp(bytes, { limitInputPixels: 20_000_000 });
  const meta = await image.metadata();
  if (!meta.width || !meta.height || meta.width < 320 || meta.height < 180) throw new Error("Invalid preview");
  // Crop before the final reduction. Rounding a 959px original straight to
  // 54px shifts the centre by up to half a pixel against its 16:9 rendition.
  const crop = await image.rotate().resize(384, 216, { fastShrinkOnLoad: false }).png().toBuffer();
  return luma(sharp(crop).resize(96, 54));
}

export async function matchPhotos(inputs: string[], frames: Frame[], read: ImageReader) {
  const matches = new Map<string, Frame>();
  if (!inputs.length || !frames.length || inputs.length > 25 || frames.length > 48) return matches;
  const queue = [...new Set([...inputs, ...frames.map(f => f.src)])];
  const samples = new Map<string, Luma>();
  const worker = async () => {
    while (queue.length) {
      const src = queue.shift()!;
      samples.set(src, await fingerprint(await read(src)));
    }
  };
  // An incomplete comparison can make a near duplicate look unique.
  const done = await Promise.allSettled([worker(), worker()]);
  if (done.some(r => r.status === "rejected")) return matches;
  for (const src of inputs) {
    const sample = samples.get(src)!;
    const mean = sample.values.reduce((sum, v) => sum + v, 0) / sample.values.length;
    if (sample.values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / sample.values.length < 100) continue;
    const ranked = frames.map(frame => ({ frame, score: ssim(sample, samples.get(frame.src)!) ?? 0 }))
      .sort((a, b) => b.score - a.score);
    const best = ranked[0]!;
    if (best.score >= 0.94 && best.score - (ranked[1]?.score ?? 0) >= 0.08) matches.set(src, best.frame);
  }
  return matches;
}

/** Only decorate the exact heading and counted source link the extractor kept.
 * The original link remains a text block so the stored translation can be reused. */
export function illustratedBody(html: string, refs: ReturnType<typeof galleryReferences>, matches: Map<string, Frame>) {
  const $ = load(html, null, false);
  if ($("img,video,picture").length || !refs.cover || !matches.has(refs.cover)) return null;
  const used = new Set<string>();
  const picture = (frame: Frame) => {
    const label = (frame.credit ?? "Mercedes-Benz USA") + " · " + frame.number;
    return $("<picture>").append($("<img>").attr({ src: frame.src, title: label, alt: label, ...(frame.album ? {} : { width: "1024", height: "768" }) }));
  };
  const credit = (frame: Frame) => $("<a>").attr("href", frame.page).text(frame.credit ?? "Mercedes-Benz USA");
  const cover = matches.get(refs.cover)!;
  const batch = (frame: Frame) => frame.album ?? frame.number.split(" ")[0];
  used.add(cover.src);
  for (const group of refs.groups) {
    const link = $("a").filter((_, node) => $(node).attr("href") === group.link);
    const line = link.parent("p");
    const heading = line.prev("h2,h3,h4");
    const count = /^View original gallery \((\d+) photos?\)$/.exec(link.text());
    if (link.length !== 1 || !heading.length || !count || Number(count[1]) !== group.images.length
        || line.text() !== link.text() || heading.text().trim().replace(/\s+/g, " ") !== group.heading) return null;
    const figure = $("<figure>");
    for (const src of group.images) {
      const frame = matches.get(src);
      if (!frame || used.has(frame.src) || batch(frame) !== batch(cover) || frame.credit !== cover.credit) return null;
      used.add(frame.src);
      figure.append(picture(frame));
    }
    const caption = $("<figcaption>").append(credit(matches.get(group.images[0]!)!), line.clone());
    line.replaceWith(figure.append(caption));
  }
  if (used.size === 1 && (!cover.album || html.includes("View original gallery ("))) return null;
  $.root().prepend($("<figure>").append(picture(cover), credit(cover)));
  return $.html();
}
