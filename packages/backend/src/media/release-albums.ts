// These newsrooms publish photos inside individual releases. Only compare
// photos explicitly listed by the newsroom, never related-story thumbnails.
import { load } from "cheerio";
import type { Frame } from "./press-photos.ts";

const hyundai = "https://www.hyundai.news";
const bmw = "https://newsroom.bmwgroup.com";
const ford = "https://www.fromtheroad.ford.com";
const nissan = "https://global.nissannews.com";
const porsche = "https://newsroom.porsche.com";
export const releaseBrands = {
  Hyundai: { origin: hyundai, index: "/uk/en.html", credit: /^Hyundai(?: Motor (?:Company|UK Ltd))?$/i },
  BMW: { origin: bmw, index: "/global/?h=1&t=product", credit: /^BMW(?: Group| AG| M| Motorrad)?$/i },
  MINI: { origin: bmw, index: "/global/?h=1&t=mini", credit: /^MINI(?: USA)?$/i },
  Ford: { origin: ford, index: "/us/en/vehicles", credit: /^Ford(?: Motor Company| Performance)?$/i },
  Lincoln: { origin: ford, index: "/us/en/vehicles", credit: /^Lincoln(?: Motor Company)?$/i },
  Nissan: { origin: nissan, index: "/en", credit: /^Nissan(?: Motor Co\., Ltd\.)?$/i },
  Porsche: { origin: porsche, index: "/en/products.html", credit: /^Porsche(?: AG)?$/i },
} as const;
type Brand = keyof typeof releaseBrands;
export function isReleaseBrand(brand: string): brand is Brand {
  return Object.hasOwn(releaseBrands, brand);
}

function bodyText(html: string) {
  const $ = load(html);
  $("script,style").remove();
  return $("body").text().replace(/\s+/g, " ");
}

const paths = {
  [hyundai]: /^\/uk\/models\/[a-z-]+\/[a-z0-9-]+\/images\.html$/,
  [bmw]: /^\/global\/[a-z0-9-]+\/$/,
  [ford]: /^\/us\/en\/articles\/20\d{2}\/[a-z0-9-]+$/,
  [nissan]: /^\/en\/releases\/[a-z0-9_-]+$/,
  [porsche]: /^\/en\/20\d{2}\/products\/[a-z0-9-]+-\d+\.html$/,
};

export async function releasePages(brand: Brand, directory: string, hint: string, read: (url: string) => Promise<Buffer>) {
  const { origin } = releaseBrands[brand];
  const tokens = new Set(hint.toLowerCase().match(/[a-z0-9]+/g));
  if (origin === hyundai) {
    const terms = bodyText((await read(hyundai + "/uk/terms-of-use.html")).toString());
    if (!terms.includes("exclusively to be used for editorial purposes.") || !terms.includes("Hyundai Motor UK Ltd")) return [];
    const $ = load(directory);
    const models = $("a[href]").toArray().map(e => e.attribs.href!)
      .filter(path => /^\/uk\/models\/[a-z-]+\/[a-z0-9-]+\.html$/.test(path))
      .filter(path => path.split("/").at(-1)!.slice(0, -5).split("-").every(t => tokens.has(t)))
      .sort((a, b) => b.split("/").at(-1)!.length - a.split("/").at(-1)!.length);
    const model = models[0];
    if (!model) return [];
    const album = model.replace(/\.html$/, "/images.html");
    const modelPage = load((await read(origin + model)).toString());
    return modelPage(`a[href="${album}"]`).length ? [origin + album] : [];
  }
  if (origin === bmw) {
    if (!bodyText((await read(bmw + "/global/legal-notice/")).toString()).includes("The material made available here must be used for press purposes exclusively.")) return [];
  } else if (origin === nissan) {
    if (!bodyText((await read(nissan + "/en/pages/terms-of-use")).toString()).includes('("Nissan\'s Creative Assets") – are for editorial use only.')) return [];
  } else if (origin === porsche) {
    const model = ["911", "718", "taycan", "macan", "cayenne", "panamera"].find(m => tokens.has(m));
    const path = "/en/products/" + model + ".html";
    if (model && load(directory)(`a[href="${path}"]`).length) directory = (await read(origin + path)).toString();
  }
  const pages = new Map<string, number>();
  const $ = load(directory);
  $("a[href]").each((_, el) => {
    const url = URL.parse(el.attribs.href!, origin);
    if (!url || url.href !== origin + url.pathname) return;
    const path = origin === ford ? url.pathname.replace(/\.html$/, "") : url.pathname;
    if (!paths[origin]!.test(path)) return;
    const slug = path.replace(/\.html$/, "").split("/").filter(Boolean).at(-1)!;
    const terms = new Set(slug.split(/[-_]/));
    if (origin === bmw && !terms.has(brand.toLowerCase())) return;
    if (origin === ford && terms.has("lincoln") !== (brand === "Lincoln")) return;
    const hits = [...terms].filter(t => tokens.has(t) && t.length > 1 && !/^(?:20\d\d|bmw|mini|ford|lincoln|porsche|nissan|the|new|and|for|from|with|its|all|of|in|on|to|suv|electric|hybrid|jpg)$/.test(t));
    if (hits.length) pages.set(origin + path, hits.length);
  });
  return [...pages].sort((a, b) => b[1] - a[1]).slice(0, origin === ford ? 1 : 2).map(([url]) => url);
}

export function releasePhotos(brand: Brand, page: string, html: string): Frame[] {
  const { origin } = releaseBrands[brand];
  const url = URL.parse(page);
  if (!url || page !== origin + url.pathname || !paths[origin]!.test(url.pathname)) return [];
  const $ = load(html);
  if ($('link[rel="canonical"]').attr("href") !== page) return [];
  const frames = new Map<string, Frame>();
  function add(src: string, number: string, credit: string, source = page) {
    frames.set(src, { src, album: page, page: source, number, credit });
  }
  if (origin === hyundai) {
    $(".compImageCollection").each((i, section) => {
      const images = $(section).find(".compImageCollection__imagesListItem img");
      if (images.length + frames.size > 48) return;
      images.each((_, e) => {
        const small = e.attribs.src ?? "";
        const name = /^https:\/\/dmassets\.hyundai\.com\/is\/image\/hyundaiautoever\/(hyundai-[a-z0-9-]+):Image%20Video%20Collection%20Item%20Mobile\?wid=663&hei=441$/i.exec(small)?.[1];
        const src = small.replace("wid=663&hei=441", "wid=1326&hei=882");
        if (!name || !e.attribs.srcset?.split(",").some(item => item.trim() === src + " 2x")) return;
        frames.set(src, { src, album: page + "#" + i, page, number: name, credit: "Hyundai Motor UK Ltd" });
      });
    });
  } else if (origin === bmw) {
    $('a[data-uuid][data-confidential="false"]').each((_, e) => {
      const src = e.attribs.href ?? "";
      const file = /^https:\/\/content\.presspage\.com\/uploads\/3228\/([0-9a-f-]{36})\/800_(DI\d{2}_\d+)\.jpg\?\d+$/.exec(src);
      if (!file || file[1] !== e.attribs["data-uuid"]
          || src.replace("/800_DI", "/DI") !== e.attribs["data-sourcepath"]) return;
      const asset = bmw + "/global/asset/" + file[1] + "/" + file[2];
      if (asset === e.attribs["data-sharepath"]) add(src, file[2], brand === "MINI" ? "MINI · BMW Group" : "BMW Group", asset);
    });
  } else if (origin === ford) {
    if (!bodyText(html).includes("Images, video and audio from this web site are provided for the purpose of editorial use only.")) return [];
    $("picture img[src]").each((_, e) => {
      if ($(e).closest("a").length) return;
      const path = e.attribs.src!;
      const name = /^\/content\/dam\/fordmediasite\/us\/en\/(?:library|articles)\/20\d{2}\/[a-z0-9-]+\/([\w -]+)\.(?:jpe?g|webp|png)$/i.exec(path)?.[1];
      if (!name) return;
      const rendition = path + "/_jcr_content/renditions/cq5dam.web.1280.1280.jpeg";
      const src = html.includes('"defaultSrcLowRes":"' + rendition + '"') ? rendition : path;
      if (src === path && Number(e.attribs.width) * Number(e.attribs.height) > 20_000_000) return;
      add(new URL(src, origin).href, name, brand === "Lincoln" ? "Lincoln · Ford Motor Company" : "Ford Motor Company");
    });
  } else if (origin === porsche) {
    if (!bodyText(html).includes("intended exclusively for use by journalists as a source for their own media reporting")) return [];
    $(".comp-slider-article img, .lightbox-gallery img").each((_, e) => {
      const src = e.attribs.src ?? "";
      const id = /^https:\/\/porschepictures\.flowcenter\.de\/pmdb\/thumbnail\.cgi\?id=(\d+)&w=1440&h=812&crop=1&public=1&cs=[a-f0-9]{16}$/.exec(src)?.[1];
      if (id && e.attribs["data-src"] === src && e.attribs.alt?.endsWith(", Porsche AG")) add(src, id, "Porsche AG");
    });
  } else {
    const hero = $('meta[property="og:image"]').attr("content") ?? "";
    const id = /^https:\/\/wieck-nissanao-production\.s3\.amazonaws\.com\/photos\/([a-f0-9]{40})\/thumbnail-720x404\.jpg$/.exec(hero)?.[1];
    if (id) add(hero, id.slice(0, 10), "Nissan Motor Co., Ltd.");
    $(".standard-release__container img[src]").each((_, e) => {
      if ($(e).closest(".related-item, .release-item, aside, nav, footer").length) return;
      const src = e.attribs.src!;
      const key = /^https:\/\/wieck-nissanao-production\.s3\.us-west-1\.amazonaws\.com\/releaseInlineImages\/([a-f0-9]{40})$/.exec(src)?.[1];
      if (key && e.attribs.alt?.trim()) add(src, key.slice(0, 10), "Nissan Motor Co., Ltd.");
    });
  }
  return [...frames.values()];
}
