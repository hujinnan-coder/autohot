// Normalize article photo sets before Readability discards carousels. Only use the
// publisher's HTML. No page scripts, extra HTTP requests or model calls.
import { parseHTML } from "linkedom";
import { isNonArticleImage } from "../lib/image-url.ts";
import { collapseWhitespace, stripTags } from "../lib/text.ts";

type Doc = ReturnType<typeof parseHTML>["document"];
type El = NonNullable<ReturnType<Doc["querySelector"]>>;
type Photo = { url: string; alt: string; credit: string; number?: string; license?: string; source?: string };

const WIDGET = "[data-article-gallery][data-gallery-id], .page-item--gallery, .wp-block-gallery, .swiper, .carousel, [aria-roledescription='carousel'], .photo-gallery, .image-gallery";
const EXCLUDE = "aside, nav, footer, [hidden], [inert], .related, .promo, .advertisement, .author, .avatar, .thumbnails, .gallery-thumbnails, .slick-cloned, .swiper-slide-duplicate, .gallery-lightbox";
const text = (el?: El | null) => collapseWhitespace(el?.textContent ?? "");
function hidden(el: El) {
  for (let node: El | null = el; node; node = node.parentElement) {
    if (node.hasAttribute("hidden") || node.getAttribute("aria-hidden") === "true"
        || /(?:display:\s*none|visibility:\s*hidden)/i.test(node.getAttribute("style") ?? "")) return true;
  }
  return false;
}

function photoUrl(img: El, page: URL) {
  const raw = img.getAttribute("data-src") || img.getAttribute("data-original") || img.getAttribute("data-lazy-src") || img.getAttribute("src");
  const u = raw && URL.parse(raw, page);
  if (!u || !/^https?:$/.test(u.protocol) || u.username || u.password || isNonArticleImage(u.href)) return null;
  if (/\/(?:avatars?|authors?|icons?|logos?|tracking)\//i.test(u.pathname.replace(/%2f/gi, "/"))) return null;
  const w = Number(img.getAttribute("width")), h = Number(img.getAttribute("height"));
  if (w > 0 && h > 0 && Math.max(w, h) < 120) return null;
  return u;
}

// The release and the photo have independent rights. Match the media id AND
// file number to the first-party lightbox before using its per-photo grant.
function newsroomPhoto(img: El, url: URL): Photo | null {
  if (!["https://uploads.audi.com", "https://uploads.audi-mediacenter.com"].includes(url.origin)) return null;
  const file = /^\/system\/production\/media\/(\d+)\/images\/[a-f0-9]+\/(A\d+)_web_\d+\.(?:jpe?g|png)$/i.exec(url.pathname);
  const raw = img.closest("[lightbox-item]")?.getAttribute("up-data");
  if (!file || !raw) return null;
  try {
    const data = JSON.parse(raw);
    if (String(data?.id) !== file[1] || typeof data.descriptionHtml !== "string") return null;
    const details = parseHTML(data.descriptionHtml).document.querySelector(".lightbox-description-body--details");
    const grant = /^Image No:\s*(A\d+)\s*·\s*Copyright:\s*(.{1,120}?)\s+Rights:\s*Use for editorial purposes free of charge$/i.exec(stripTags(details?.innerHTML ?? ""));
    if (!grant || grant[1] !== file[2]) return null;
    const alt = img.getAttribute("alt") || (typeof data.altText === "string" ? data.altText : "");
    // Prefer the publisher's web size, but only for the same asset.
    const candidate = typeof data.imageSrcset === "string" && data.imageSrcset.split(",")
      .map((item: string) => item.trim().split(/\s+/)[0])
      .find((src: string) => src === url.href.replace(/_web_\d+\./, "_web_1440."));
    return { url: candidate || url.href, alt, credit: grant[2]!, number: grant[1] };
  } catch { return null; }
}

function creditedPhoto(img: El, url: URL): Photo | null {
  const figure = img.closest("figure");
  const license = figure?.querySelector('a[rel~="license"]')?.getAttribute("href");
  const credit = text(figure?.querySelector('[itemprop="creditText"], [rel~="author"], .photo-credit, .body-img-caption, .credit'));
  // A brand name on a third-party CDN is not an official photo address.
  const original = URL.parse(img.closest("a")?.getAttribute("href") ?? "");
  const press = [original, url].find(u => u?.origin === "https://media.mbusa.com" && !u.username && !u.password
    && /^\/storage\/media\/thumbnails\/[a-zA-Z0-9]+_thumb\.jpg$/.test(u.pathname));
  const source = figure?.querySelector('a[href^="https://media.mbusa.com/media/"], a[href^="https://media.mbusa.com/news/"]')?.getAttribute("href");
  if (press && source && /^Mercedes-Benz(?: USA)?$/i.test(credit)) {
    return { url: press.href, source, credit: "Mercedes-Benz USA", alt: img.getAttribute("alt") ?? "" };
  }
  if (license && /^https:\/\/creativecommons\.org\/(?:licenses\/by\/4\.0|publicdomain\/zero\/1\.0)\/?$/.test(license) && credit && credit.length <= 120) {
    return { url: url.href, alt: img.getAttribute("alt") ?? "", credit, license };
  }
  return null;
}

function link(doc: Doc, href: string, label: string) {
  const a = doc.createElement("a");
  a.setAttribute("href", href);
  a.textContent = label;
  return a;
}

function galleryFigure(doc: Doc, photos: Photo[], target: URL) {
  const figure = doc.createElement("figure");
  const caption = doc.createElement("figcaption");
  for (const photo of photos) {
    const picture = doc.createElement("picture");
    const img = doc.createElement("img");
    img.setAttribute("src", photo.url);
    img.setAttribute("alt", photo.alt);
    img.setAttribute("title", [photo.credit, photo.number].filter(Boolean).join(" · "));
    picture.append(img);
    figure.append(picture);
  }
  const credits = [...new Set(photos.map(p => p.credit))];
  caption.append(link(doc, photos[0]?.source ?? target.href, credits.join(" / ")));
  if (photos[0]?.source) caption.append(" · ", link(doc, target.href, target.hostname));
  const license = photos[0]?.license;
  if (license) caption.append(" · ", link(doc, license, license.includes("/zero/") ? "CC0" : "CC BY 4.0"));
  figure.append(caption);
  return figure;
}

export function normalizeGalleries(doc: Doc, url: string) {
  const page = URL.parse(url);
  if (!page || !/^https?:$/.test(page.protocol)) return;
  const used = new Set<string>();
  const newsroom = ["https://www.audi.com", "https://www.audi-mediacenter.com"].includes(page.origin) && page.pathname.startsWith("/en/media-releases/");
  if (newsroom) {
    for (const el of doc.querySelectorAll(".page-item--registration, .page-item--contacts, .page-item--action-bar, .page-item--teaser")) el.remove();
    for (const el of doc.querySelectorAll(".page-item--headline")) if (text(el) === "You might also be interested in") el.remove();
    // A lead or a photo interleaved with the text may be repeated in the closing album.
    for (const img of doc.querySelectorAll("main .page-item--flex [lightbox-item] img")) {
      if (hidden(img) || img.closest(EXCLUDE)) continue;
      const src = photoUrl(img, page);
      const photo = src && newsroomPhoto(img, src);
      if (!photo) continue;
      img.closest("[lightbox-item]")!.replaceWith(galleryFigure(doc, [photo], page));
      used.add(photo.url);
    }
  }
  for (const gallery of doc.querySelectorAll(WIDGET)) {
    if (!gallery.isConnected || gallery.closest(EXCLUDE) || hidden(gallery)) continue;
    const id = gallery.getAttribute("data-gallery-id");
    const main = id ? doc.getElementById(id) : gallery;
    if (!main || !gallery.contains(main) || hidden(main)) continue;
    if (!id && (gallery.querySelector(WIDGET) || gallery.querySelector("article, h2, h3, video, iframe"))) continue;
    const wrapper = gallery.parentElement;
    const box = id && wrapper?.localName === "div" && wrapper.children.length === 1 && !hidden(wrapper) ? wrapper : gallery;
    const heading = box.previousElementSibling;
    const target = new URL(page);
    if (heading?.matches("h2[id], h3[id], h4[id]") && heading.id) target.hash = heading.id;
    const found = new Map<string, Photo | null>();
    for (const img of main.querySelectorAll(id ? "figure img" : "img")) {
      if (img.closest(EXCLUDE) || img.closest('a[href*="/author/"]') || hidden(img)) continue;
      const src = photoUrl(img, page);
      if (!src) continue;
      const photo = newsroom ? newsroomPhoto(img, src) : creditedPhoto(img, src);
      const key = photo?.url ?? src.href;
      if (!found.has(key)) found.set(key, photo);
    }
    if (!found.size) continue;
    const official = newsroom && gallery.matches(".page-item--gallery");
    const approved = [...found.values()].filter((p): p is Photo => !!p);
    // Leave unrelated inline figures and mixed-content sliders to the ordinary reader.
    if (!id && !official && (approved.length !== found.size || gallery.querySelector("p:not(figcaption p), .slide-title"))) continue;
    if (!id && !official) {
      // A descriptive caption is itself part of the article, not just a credit.
      const copy = gallery.cloneNode(true) as El;
      for (const node of copy.querySelectorAll('button, [rel~="license"], [rel~="author"], [itemprop="creditText"], .photo-credit, .body-img-caption, .credit, [hidden], .slick-cloned, .swiper-slide-duplicate')) node.remove();
      if (text(copy)) continue;
    }
    const photos = approved.filter(p => {
      if (used.has(p.url)) return false;
      used.add(p.url);
      return true;
    });
    const parts: El[] = [];
    for (let i = 0; i < photos.length;) {
      const first = photos[i]!;
      let end = i + 1;
      while (end < photos.length && end - i < 8 && photos[end]!.license === first.license && photos[end]!.source === first.source) end++;
      parts.push(galleryFigure(doc, photos.slice(i, end), target));
      i = end;
    }
    if (approved.length < found.size) {
      const line = doc.createElement("p");
      line.append(link(doc, target.href, `View original gallery (${found.size} ${found.size === 1 ? "photo" : "photos"})`));
      parts.push(line);
    }
    // The gallery can be a separate layout row. Keep it beside the last paragraph
    // of the preceding row so that the reader does not discard an image-only sibling.
    if (official) {
      let previous = box.closest(".page-row")?.previousElementSibling;
      while (previous?.matches(".page-row-spacer")) previous = previous.previousElementSibling;
      const end = previous?.matches(".page-row") && [...previous.querySelectorAll(".text-block p")].at(-1);
      if (end && !hidden(end)) {
        end.after(...parts);
        box.remove();
        continue;
      }
    }
    box.replaceWith(...parts);
  }
}

export function feedGalleries(html: string, url: string): string {
  if (!/data-article-gallery|page-item--gallery|wp-block-gallery|swiper|carousel|photo-gallery|image-gallery/i.test(html)) return html;
  const doc = parseHTML("<html><body></body></html>").document;
  doc.body.innerHTML = html;
  normalizeGalleries(doc, url);
  return doc.body.innerHTML;
}
