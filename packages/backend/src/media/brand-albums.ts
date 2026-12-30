// A model name only selects a contact sheet. Image identity still requires a
// unique visual match, and every photo must come from the same official album.
import { load } from "cheerio";
import { galleryReferences, matchPhotos, type Frame } from "./press-photos.ts";
import { isReleaseBrand, releaseBrands, releasePages, releasePhotos } from "./release-albums.ts";

const brands = {
  ...releaseBrands,
  Honda: { origin: "https://hondanews.com", index: "/en-US/honda-automobiles", credit: /^Honda(?: USA)?$/i },
  Acura: { origin: "https://acuranews.com", index: "/en-US", credit: /^Acura(?: USA)?$/i },
  Kia: { origin: "https://www.kiamedia.com", index: "/us/en", credit: /^Kia(?: America)?$/i },
  Toyota: { origin: "https://media.toyota.co.uk", index: "/vehicles/", credit: /^Toyota(?: Motor Corporation| UK)?$/i },
  Lexus: { origin: "https://media.lexus.co.uk", index: "/vehicles/", credit: /^Lexus(?: UK)?$/i },
  Audi: { origin: "https://www.audi.com", index: "/en/images/album", credit: /^Audi(?: AG)?$/i },
  Volkswagen: { origin: "https://www.volkswagen-newsroom.com", index: "/en/images/albums", credit: /^(?:Volkswagen(?: AG)?|VW)$/i },
};
type Brand = keyof typeof brands;
type Read = (url: string, image?: boolean) => Promise<Buffer>;
const words = (s: string): string[] => s.toLowerCase().match(/[a-z0-9]+/g) ?? [];

function links(html: string, origin: string, path: RegExp, hint: string) {
  const $ = load(html);
  const tokens = words(hint);
  const choices = new Map<string, number>();
  $("a[href]").each((_, el) => {
    const url = URL.parse(el.attribs.href!, origin);
    if (!url || url.origin !== origin || url.href !== origin + url.pathname || !path.test(url.pathname)) return;
    const slug = words(url.pathname.split("/").filter(Boolean).slice(url.pathname.includes("/models/") ? -2 : -1).join(" "));
    const relevant = slug.filter(w => w.length > 1 && !/^\d+$/.test(w) && !["honda", "acura", "kia", "audi", "id", "suv", "new", "all", "sport", "current", "hybrid", "electric", "the", "spec"].includes(w));
    const score = relevant.filter(w => tokens.includes(w)).length;
    if (score) choices.set(url.href, score * 10 + slug.filter(w => tokens.includes(w)).length);
  });
  return [...choices].sort((a, b) => b[1] - a[1]).map(([page]) => page);
}

export function albumPhotos(brand: Brand, album: string, html: string): Frame[] {
  if (isReleaseBrand(brand)) return releasePhotos(brand, album, html);
  const $ = load(html);
  const photos = new Map<string, Frame>();
  const origin = brands[brand].origin;
  if (!album.startsWith(origin + "/")) return [];
  if (brand === "Toyota" || brand === "Lexus") {
    $("script,style").remove();
    if (!$("body").text().replace(/\s+/g, " ").includes("Images are copyright free for editorial purposes only")) return [];
    const prefix = origin + "/wp-content/uploads/sites/" + (brand === "Toyota" ? "5" : "3") + "/";
    $(".gallery-item[data-src] > img[src]").each((_, el) => {
      const src = el.attribs.src!;
      const file = /^(\d{4}\/\d{2}\/([\w-]+))-(\d+)x(\d+)\.jpg$/i.exec(src.slice(prefix.length));
      if (!src.startsWith(prefix) || !file || Number(file[3]) < 640 || Number(file[4]) < 360) return;
      const parent = $(el).parent().attr("data-src");
      if (parent !== prefix + file[1] + "-scaled.jpg" && parent !== prefix + file[1] + ".jpg") return;
      photos.set(src, { src, album, page: album, number: file[2]!, credit: brand + " UK" });
    });
  } else if (brand === "Honda" || brand === "Acura") {
    const prefix = brands[brand].index + "/photos/photo-";
    $("a[href] img[srcset]").each((_, el) => {
      const path = $(el).closest("a").attr("href")!.split("?")[0]!;
      if (!path.startsWith(prefix) || !/^[a-f0-9]{32}-[a-z0-9_-]+$/i.test(path.slice(prefix.length))) return;
      const src = el.attribs.srcset!.split(",").map(s => s.trim().split(/\s+/)[0]!).find(s =>
        /^https:\/\/wieck-honda-production\.s3\.amazonaws\.com\/photos\/[a-f0-9]{40}\/preview-928x522\.jpg$/.test(s));
      if (!src || el.attribs.src !== src.replace("preview-928x522", "thumbnail-364x204")) return;
      photos.set(src, { src, album, page: origin + path, number: path.slice(prefix.length, prefix.length + 8), credit: brand });
    });
  } else if (brand === "Kia") {
    $("script,style").remove();
    if (!$("body").text().replace(/\s+/g, " ").includes("Images on this website are for editorial use only.")) return [];
    $('.listitem .stub[data-type="1"]').each((_, el) => {
      const { "data-src": src, "data-url": page, "data-mediaid": id } = el.attribs;
      if (!id || !/^\d+$/.test(id) || !src || !page || !page.startsWith("/us/en/media/photos/" + id + "/")
          || !/^[a-z0-9-]+$/.test(page.split("/").at(-1)!) || page.split("/").length !== 7
          || !src.startsWith("/image/low/" + id + "/") || !/^\/image\/low\/\d+\/1\/2\?v=\d+$/.test(src)) return;
      photos.set(src, { src: origin + src, album, page: origin + page, number: id, credit: "Kia America" });
    });
  } else if (brand === "Audi") {
    $("a[lightbox-item][up-data]").each((_, el) => {
      const path = el.attribs.href ?? "";
      if (!/^\/en\/images\/detail\/[a-z0-9-]+-\d+$/.test(path)) return;
      const data = JSON.parse(el.attribs["up-data"]!);
      if (!path.endsWith("-" + data.id) || typeof data.descriptionHtml !== "string" || typeof data.imageSrcset !== "string") return;
      const details = load(data.descriptionHtml)(".lightbox-description-body--details").text().trim().replace(/\s+/g, " ");
      const number = /^Image No: (A\d+) · Copyright: AUDI AG Rights: Use for editorial purposes free of charge$/.exec(details)?.[1];
      if (!number) return;
      const prefix = "https://uploads.audi.com/system/production/media/" + data.id + "/images/";
      const src = data.imageSrcset.split(",").map((s: string) => s.trim().split(/\s+/)[0]).find((s: string) =>
        s.startsWith(prefix) && /^[a-f0-9]{40}\/A\d+_web_1440\.jpg\?\d+$/.test(s.slice(prefix.length)) && s.includes("/" + number + "_"));
      if (src) photos.set(src, { src, album, page: origin + path, number, credit: "AUDI AG" });
    });
  } else {
    $("[lightbox-item-data]").each((_, el) => {
      const src = $(el).find("img").first().attr("src") ?? "";
      const path = $(el).find('a[href^="/en/images/detail/"]').first().attr("href") ?? "";
      const file = /^https:\/\/uploads\.vw-mms\.de\/system\/production\/images\/vwn\/(\d{3})\/(\d{3})\/(?:images|images_file_en)\/[a-f0-9]{40}\/(DB[A-Z0-9]+)_web_1600\.jpg\?\d+$/.exec(src);
      if (!file || !/^\/en\/images\/detail\/[a-z0-9-]+-\d+$/.test(path) || !path.endsWith("-" + Number(file[1]! + file[2]!))) return;
      photos.set(src, { src, album, page: origin + path, number: file[3]!, credit: "Volkswagen AG" });
    });
  }
  return [...photos.values()];
}

function volkswagenRights(frame: Frame, html: string) {
  const $ = load(html);
  $("script,style").remove();
  return $("img").toArray().some(e => e.attribs.src === frame.src) && $("body").text().replace(/\s+/g, " ")
    .includes("Image No: " + frame.number + " Copyright: Volkswagen AG Rights: Use for editorial purposes free of charge");
}

export async function matchBrandAlbum(html: string, url: string, title: string, count: number, read: Read) {
  const $ = load(html);
  const cover = $("article .heading_image figure").first();
  const byline = cover.find(".body-img-caption, .item-img-caption").text().trim();
  const brand = (Object.keys(brands) as Brand[]).find(b => brands[b].credit.test(byline));
  if (!brand || !words(title).some(w => w === brand.toLowerCase() || (brand === "Volkswagen" && w === "vw"))) return;
  const refs = galleryReferences(html, url, brands[brand].credit);
  if (!refs.cover || refs.groups.length !== count || $("article .article-body [data-article-gallery]").length !== count) return;
  const inputs = [refs.cover, ...refs.groups.flatMap(g => g.images)];
  if (inputs.length > 25 || new Set(inputs).size !== inputs.length) return;
  const { origin, index } = brands[brand];
  const hint = title + " " + (cover.find("img").first().attr("alt") ?? "") + " " + new URL(refs.cover).pathname.split("/").pop();
  const directory = (await read(origin + index)).toString();
  let albums: string[];
  if (isReleaseBrand(brand)) {
    albums = await releasePages(brand, directory, hint, read);
  } else if (brand === "Toyota" || brand === "Lexus") {
    const model = links(directory, origin, /^\/images\/model\/[a-z0-9-]+\/?$/, hint)[0];
    if (!model) return;
    albums = links((await read(model)).toString(), origin, /^\/images\/[a-z0-9-]+\/$/, hint);
  } else if (brand === "Honda" || brand === "Acura") {
    const channel = links(directory, origin, /^\/en-US\/(?:honda-automobiles\/)?channels\/[a-z0-9-]+$/, hint)[0];
    if (!channel || !channel.startsWith(origin + index + "/channels/")) return;
    const terms = load((await read(origin + "/en-US/licenses/default")).toString());
    terms("script,style").remove();
    if (!terms("body").text().replace(/\s+/g, " ").includes("photo and video assets on this website are for editorial use only.")) return;
    albums = [channel + "?selectedTabId=" + channel.split("/").pop() + "-photos"];
  } else if (brand === "Kia") {
    albums = links(directory, origin, /^\/us\/en\/models\/[a-z0-9-]+\/20\d{2}$/, hint).slice(0, 1).map(page => page + "/photos");
  } else {
    albums = links(directory, origin, /^\/en\/images\/albums?\/[a-z0-9-]+-\d+$/, hint);
  }
  const frames: Frame[] = [];
  for (const page of albums.slice(0, 4)) {
    const photos = albumPhotos(brand, page, (await read(page)).toString());
    if (photos.length >= inputs.length && frames.length + photos.length <= 48) frames.push(...photos);
    if (frames.length >= 36) break;
  }
  const matches = await matchPhotos(inputs, frames, src => read(src, true));
  if (matches.size !== inputs.length || new Set([...matches.values()].map(f => f.album)).size !== 1) return;
  if (brand === "Volkswagen") {
    for (const frame of matches.values()) if (!volkswagenRights(frame, (await read(frame.page)).toString())) return;
  }
  return { refs, matches };
}
