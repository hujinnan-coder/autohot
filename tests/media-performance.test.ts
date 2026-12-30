import { gate, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createServer } from "node:http";
import { mkdtemp, rm, mkdir, writeFile, readFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { setImmediate } from "node:timers/promises";
import path from "node:path";
import sharp from "sharp";
import type { ItemRow } from "@aihot/backend/publication/items";
import { POLICY, SITE } from "@aihot/site";

const dir = await mkdtemp(path.join(tmpdir(), "aihot-media-test-"));
process.env.AIHOT_DATA_DIR = dir;
process.env.ALLOW_PRIVATE_NETWORK_FETCH = "true";
process.env.MODEL_CALLS_ENABLED = "false";
const { produceImage } = await import("@aihot/backend/media/images");
const { renderOg, ogEtag, fallbackFontFiles, FALLBACK_FONTS, OG_TEMPLATE_VERSION } = await import("@aihot/backend/media/og");
const { posterEtag, renderPoster, POSTER_TEMPLATE_VERSION } = await import("@aihot/backend/media/poster");
const { extremeAspect, probeImageSize } = await import("@aihot/backend/media/probe");
const { toFeedItemSummary, xView } = await import("@aihot/backend/publication/items");
const { sql } = await import("@aihot/backend/db");
const started = gate(), release = gate();

let imageHits = 0;
let failureHits = 0;
let transientHits = 0;
let refusalHits = 0;
let animationHits = 0;
const png = await sharp({ create: { width: 800, height: 400, channels: 3, background: "#176b75" } }).png().toBuffer();
const separator = await sharp({ create: { width: 2920, height: 10, channels: 3, background: "#176b75" } }).png().toBuffer();
// A photo-like JPEG (gradients and soft shapes) that AVIF encodes in far fewer bytes at the same sharpness.
const photo = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1d3557"/><stop offset="0.5" stop-color="#e9c46a"/><stop offset="1" stop-color="#e76f51"/></linearGradient><radialGradient id="r"><stop offset="0" stop-color="#fff" stop-opacity="0.9"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient></defs><rect width="1600" height="900" fill="url(#g)"/><circle cx="480" cy="360" r="260" fill="url(#r)"/><circle cx="1180" cy="560" r="180" fill="#2a9d8f" opacity="0.7"/><rect x="760" y="140" width="320" height="200" rx="40" fill="#264653" opacity="0.6"/></svg>`)).jpeg({ quality: 95 }).toBuffer();
// Ten noisy 160×120 frames: a GIF that animated WebP clearly beats.
const frames = await sharp({ create: { width: 160, height: 1200, channels: 3, background: "#808080", noise: { type: "gaussian", mean: 128, sigma: 40 } } }).raw().toBuffer();
const animatedGif = await sharp(frames, { raw: { width: 160, height: 1200, channels: 3, pageHeight: 120 } }).gif({ loop: 0, delay: Array(10).fill(90) }).toBuffer();
const tinyGif = await sharp(Buffer.from([255, 0, 0, 0, 0, 255]), { raw: { width: 1, height: 2, channels: 3, pageHeight: 1 } }).gif({ loop: 2, delay: [80, 160] }).toBuffer();
// Inflate the two image descriptors only: metadata exceeds the decode budget without actually
// allocating hundreds of millions of pixels in this test (or on an HTTP request).
const overBudgetGif = Buffer.from(tinyGif);
const descriptor = Buffer.from([44, 0, 0, 0, 0, 1, 0, 1, 0]);
for (let at = overBudgetGif.indexOf(descriptor); at !== -1; at = overBudgetGif.indexOf(descriptor, at + 9)) {
  overBudgetGif.writeUInt16LE(11000, at + 5);
  overBudgetGif.writeUInt16LE(11000, at + 7);
}
const server = createServer(async (req, res) => {
  if (req.url === "/during-fetch") { started.open(); await release.promise; }
  if (req.url === "/separator.png") { res.writeHead(200, { "content-type": "image/png" }); return res.end(separator); }
  if (req.url === "/anim.gif") { animationHits++; res.writeHead(200, { "content-type": "image/gif" }); return res.end(animatedGif); }
  if (req.url === "/tiny.gif") { res.writeHead(200, { "content-type": "image/gif" }); return res.end(tinyGif); }
  if (req.url === "/feed.png") {
    const tiles = Array.from({ length: 36 }, (_, i) => `<circle cx="${20 + 40 * (i % 12)}" cy="${180 + Math.floor(i / 12) * 48}" r="16" fill="#247639"/>`).join("");
    const cover = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="480" height="480"><rect width="480" height="480" fill="#fff"/>${tiles}</svg>`)).removeAlpha().png().toBuffer();
    res.writeHead(200, { "content-type": "image/png" });
    return res.end(cover);
  }
  if (req.url === "/photo.jpg") { res.writeHead(200, { "content-type": "image/jpeg" }); return res.end(photo); }
  if (req.url === "/over-budget.gif") { res.writeHead(200, { "content-type": "image/gif" }); return res.end(overBudgetGif); }
  if (req.url === "/binary-image") { res.writeHead(200, { "content-type": "application/octet-stream" }); return res.end(png); }
  if (req.url === "/binary-alias") { res.writeHead(200, { "content-type": "binary/octet-stream" }); return res.end(png); }
  if (req.url === "/binary-alias-error") { res.writeHead(200, { "content-type": "binary/octet-stream" }); return res.end("<html>Not an image</html>"); }
  if (req.url === "/binary-error") { res.writeHead(200, { "content-type": "application/octet-stream" }); return res.end("<html>Image not found</html>"); }
  if (req.url === "/missing-image.png") { res.writeHead(404, { "content-type": "image/png" }); return res.end(png); }
  if (req.url === "/fail") { failureHits++; res.writeHead(502); return res.end(); }
  if (req.url === "/fail-clock") { res.writeHead(502); return res.end(); }
  if (req.url === "/transient") {
    if (++transientHits === 1) { res.writeHead(502); return res.end(); }
    res.writeHead(200, { "content-type": "image/png" });
    return res.end(png);
  }
  if (req.url === "/gone") { refusalHits++; res.writeHead(404); return res.end(); }
  if (req.url === "/refused") { refusalHits++; res.writeHead(403); return res.end(); }
  imageHits++;
  await new Promise((resolve) => setTimeout(resolve, 60));
  res.writeHead(200, { "content-type": "image/png" });
  res.end(png);
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

async function publishPictures(html: string) {
  const id = `picture-${tag()}`;
  await sql`INSERT INTO sources (id, name, kind, site_fulltext) VALUES (${id}, '汽车厂商', 'rss', true)`;
  await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at, body_html, language)
    VALUES (${id}, ${id}, ${id}, ${base}, '新款车型实拍', now(), now(), ${html}, 'en')`;
  await sql`INSERT INTO publications (article_id, source_id, title, url, channel, discovered_at, timeline_at, sort_at, eligible, body_mode)
    VALUES (${id}, ${id}, '新款车型实拍', ${base}, 'news', now(), now(), now(), true, 'full')`;
  return id;
}

// Transport and codec tests exercise signed links to displayed pictures.
const transport = await publishPictures(["feed.png", "http-image", "validated-image", "fail-clock", "gone", "refused", "anim.gif",
  "binary-image", "binary-error", "binary-alias", "binary-alias-error", "photo.jpg", "flat-image", "tiny.gif", "transient"]
  .map(path => `<img src="${base}/${path}">`).join(""));
after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const { closeDb } = await import("@aihot/backend/db");
  const { stopBoss } = await import("@aihot/backend/jobs/queue");
  await stopBoss();
  await closeDb();
  await rm(dir, { recursive: true, force: true });
});

test("image probing returns real pixels and rejects failed responses or non-images", async () => {
  assert.deepEqual(await probeImageSize(`${base}/binary-image`), { width: 800, height: 400 });
  assert.equal(await probeImageSize(`${base}/missing-image.png`), null);
  assert.equal(await probeImageSize(`${base}/binary-error`), null);

  const closed = createServer();
  await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const { port } = closed.address() as { port: number };
  await new Promise<void>((resolve) => closed.close(() => resolve()));
  assert.equal(await probeImageSize(`http://127.0.0.1:${port}/image.png`), null);
});

test("only known aspect ratios outside 0.6 through 2.8 are extreme", () => {
  assert.equal(extremeAspect({ width: 59, height: 100 }), true);
  assert.equal(extremeAspect({ width: 60, height: 100 }), false);
  assert.equal(extremeAspect({ width: 800, height: 400 }), false);
  assert.equal(extremeAspect({ width: 280, height: 100 }), false);
  assert.equal(extremeAspect({ width: 281, height: 100 }), true);
  assert.equal(extremeAspect({ height: 400 }), false);
  assert.equal(extremeAspect({ width: 800 }), false);
});

test("a worker can prepare the visible feed frame without fetching a missing original or changing the proxy image", async () => {
  const { proxiedImage } = await import("@aihot/backend/media/imgproxy");
  const { cachedCover, prepareInlineCover } = await import("@aihot/backend/media/images");
  const url = `${base}/feed.png`;
  const src = proxiedImage(url, "thumb")!;
  await prepareInlineCover(src);
  assert.equal(await cachedCover(src), null);
  const original = await produceImage(url, "thumb");
  await prepareInlineCover(src + "invalid");
  assert.equal(await cachedCover(src), null);
  await prepareInlineCover(src);
  const inline = await cachedCover(src);
  assert.ok(inline?.startsWith("data:image/avif;base64,"));
  const bytes = Buffer.from(inline!.split(",")[1]!, "base64");
  assert.ok(bytes.length < original.body.length);
  const { width, height } = await sharp(bytes).metadata();
  assert.deepEqual([width, height], [480, 320]);
  assert.deepEqual((await produceImage(url, "thumb")).body, original.body);
  assert.equal(await cachedCover(src + "invalid"), null);
});

test("feed covers skip extreme images and omit the cover when every image is extreme", () => {
  const now = new Date();
  const row: ItemRow = {
    id: "cover-fixture", title: "Cover fixture", original_title: null, summary: null, reason: null,
    category: null, tags: [], score: null, selected: true, channel: "news", source_id: "fixture",
    url: `${base}/article`, published_at: now, discovered_at: now, timeline_at: now,
    seat: true, visibility: "public", body_mode: "summary", indexable: true, fact_id: null,
    source_name: "Fixture", source_icon_url: null, source_mode: "editorial", x_post: null, x_article: null,
    author: null, language: null, story_public_id: null, story_title: null, zh_text: null, quoted_zh: null,
  };
  const extremes: NonNullable<ItemRow["media"]> = [
    { kind: "image", url: `${base}/portrait.png`, width: 100, height: 400 },
    { kind: "image", url: `${base}/separator.png`, width: 2920, height: 10 },
  ];
  const normal = { kind: "image", url: `${base}/image`, width: 800, height: 400 } as const;
  const { cover } = toFeedItemSummary({ ...row, media: [...extremes, normal] });
  assert.ok(cover);
  assert.equal(new URL(cover.url, base).searchParams.get("u"), normal.url);
  assert.equal(toFeedItemSummary({ ...row, media: extremes }).cover, undefined);
});

test("a slow burst leaves disk hits and cached failures available, and excess cold reads can recover", async () => {
  const { withColdImageSlot, ImageQueueFull } = await import("@aihot/backend/media/gate");
  const ready = `${base}/photo.jpg`;
  const missing = `${base}/missing-image.png`;
  const next = `${base}/binary-alias`;
  await produceImage(ready, "thumb");
  await assert.rejects(produceImage(missing, "thumb"), /404/);
  const release = gate();
  const holds = Array.from({ length: 70 }, () => withColdImageSlot(() => release.promise));
  try {
    await produceImage(ready, "thumb");
    await assert.rejects(produceImage(missing, "full"), /404/);
    await assert.rejects(produceImage(next, "thumb"), ImageQueueFull);
  } finally {
    release.open();
    await Promise.all(holds);
  }
  await produceImage(next, "thumb");
});

test("simultaneous modes share original bytes, preserve dimensions and use their disk caches", async () => {
  const [thumb, full, avatar, card] = await Promise.all([produceImage(`${base}/image`, "thumb"), produceImage(`${base}/image`, "full"), produceImage(`${base}/image`, "avatar"), produceImage(`${base}/image`, "card")]);
  assert.equal(imageHits, 1);
  assert.deepEqual(await Promise.all([thumb, full, avatar, card].map(async (image) => (await sharp(image.body).metadata()).width)), [720, 800, 96, 336]);
  assert.deepEqual(await produceImage(`${base}/image`, "thumb"), thumb);
  assert.equal(imageHits, 1);
});

test("failed originals are not retried for every mode", async () => {
  await assert.rejects(produceImage(`${base}/fail`, "thumb"));
  await assert.rejects(produceImage(`${base}/fail`, "full"));
  assert.equal(failureHits, 1);
});

// A previous encoder's disk entry must not bypass today's rendition rules, refetch the source,
// rasterize a compact vector, or expose a mismatched MIME while body/type files are replaced.
test("cached oversized SVGs use current renditions without downloading them again", async () => {
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080"><rect width="1920" height="1080" fill="#176b75"/><desc>${randomBytes(180000).toString("base64")}</desc></svg>`);
  const url = `${base}/cached-vector`;
  const key = createHash("sha256").update(`full|${url}`).digest("hex");
  const file = path.join(dir, "imgcache", key.slice(0, 2), key);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, svg);
  await writeFile(`${file}.type`, "image/svg+xml");
  const before = imageHits;
  const first = await produceImage(url, "full");
  assert.equal(first.type, "image/webp");
  const meta = await sharp(first.body).metadata();
  assert.deepEqual([meta.width, meta.height], [1600, 900]);
  assert.ok(first.body.length < svg.length / 10);
  assert.deepEqual(await produceImage(url, "full"), first);
  // Another serving process can read the old MIME alongside the new body, or the reverse.
  await writeFile(`${file}.type`, "image/svg+xml");
  assert.deepEqual(await produceImage(url, "full"), first);
  await writeFile(file, svg);
  await writeFile(`${file}.type`, "image/webp");
  assert.deepEqual(await produceImage(url, "full"), first);
  const smallUrl = `${base}/compact-vector`;
  const smallKey = createHash("sha256").update(`full|${smallUrl}`).digest("hex");
  const smallFile = path.join(dir, "imgcache", smallKey.slice(0, 2), smallKey);
  const compact = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><circle cx="10" cy="10" r="8"/></svg>');
  await mkdir(path.dirname(smallFile), { recursive: true });
  await writeFile(smallFile, compact);
  await writeFile(`${smallFile}.type`, "image/svg+xml");
  assert.deepEqual(await produceImage(smallUrl, "full"), { body: compact, type: "image/svg+xml" });
  assert.equal(imageHits, before);
});

// SVG can be much smaller over HTTP than its disk size, and its intrinsic display width is
// independent of a bitmap's pixel count. Neither may regress just to change the image format.
test("SVG preparation retains compact transfer and intrinsic display size", async () => {
  const { resizeImage } = await import("@aihot/backend/media/images");
  const compactTransfer = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080"><rect width="1920" height="1080" fill="#176b75"/><desc>${"compressible metadata ".repeat(10000)}</desc></svg>`);
  const smallDisplay = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="180" height="34"><rect width="180" height="34" fill="#176b75"/><desc>${randomBytes(180000).toString("base64")}</desc></svg>`);
  for (const [name, body] of [["compact-transfer", compactTransfer], ["small-display", smallDisplay]] as const) {
    assert.deepEqual(await resizeImage(body, "image/svg+xml", "full"), { body, type: "image/svg+xml" });
    const url = `${base}/${name}`;
    const key = createHash("sha256").update(`full|${url}`).digest("hex");
    const file = path.join(dir, "imgcache", key.slice(0, 2), key);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, body);
    await writeFile(`${file}.type`, "image/svg+xml");
    assert.deepEqual(await produceImage(url, "full"), { body, type: "image/svg+xml" });
    assert.equal(await readFile(`${file}.prepared`, "utf8"), "original");
    assert.deepEqual(await produceImage(url, "full"), { body, type: "image/svg+xml" });
  }
});

test("a retained large SVG still supplies the model's raster thumbnail", async () => {
  const { firstImagePart } = await import("@aihot/backend/editorial/input");
  const url = `${base}/model-vector`;
  const key = createHash("sha256").update(`thumb|${url}`).digest("hex");
  const file = path.join(dir, "imgcache", key.slice(0, 2), key);
  const body = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="180" height="34"><rect width="180" height="34" fill="#176b75"/><desc>${randomBytes(180000).toString("base64")}</desc></svg>`);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, body);
  await writeFile(`${file}.type`, "image/svg+xml");
  const before = imageHits;
  const part = await firstImagePart({ media: [{ kind: "image", url }] } as Parameters<typeof firstImagePart>[0]);
  assert.ok(part && part.type === "image_url");
  const data = (part as { type: "image_url"; image_url: { url: string } }).image_url.url;
  assert.match(data, /^data:image\/(jpeg|png|webp);base64,/);
  assert.equal((await sharp(Buffer.from(data.split(",")[1]!, "base64")).metadata()).width, 720);
  assert.equal(imageHits, before);
});

test("model inputs retain thin images within the provider's minimum dimensions", async () => {
  const { firstImagePart, loadArticleImageParts } = await import("@aihot/backend/editorial/input");
  const url = `${base}/separator.png`;
  const narrow = await sharp({ create: { width: 1, height: 80, channels: 3, background: "#176b75" } }).png().toBuffer();
  const loaded = await loadArticleImageParts([url, `data:image/png;base64,${narrow.toString("base64")}`, `${base}/image`]);
  assert.equal(loaded.parts.length, 3, "thin images must still be reviewed");
  assert.equal(loaded.unverifiedCount, 0);
  const first = await firstImagePart({ media: [{ kind: "image", url }] });
  assert.ok(first);
  const bodies = [...loaded.parts, first].map((part) => {
    assert.equal(part.type, "image_url");
    return Buffer.from((part as { image_url: { url: string } }).image_url.url.split(",")[1]!, "base64");
  });
  for (const body of bodies) {
    const meta = await sharp(body).metadata();
    assert.ok(meta.width! > 10 && meta.height! > 10, "the provider rejects either dimension at 10 or below");
  }
  assert.deepEqual(bodies[2], (await produceImage(`${base}/image`, "thumb")).body, "ordinary images retain their bytes");
});

test("site media exposes responsive previews and full lightboxes while RSS retains thumb images", () => {
  const row = { zh_text: null, x_post: { media: [{ url: "https://example.org/1.png" }, { url: "https://example.org/2.png", poster: "https://example.org/poster.png" }] } };
  assert.ok(xView(row, true)!.media.every((m) => m.url.includes("mode=card") && m.fullUrl?.includes("mode=full")));
  assert.ok(xView(row, true)!.media[1]!.poster!.includes("mode=card"));
  assert.ok(xView(row)!.media.every((m) => m.url.includes("mode=thumb") && m.fullUrl === undefined));
  const detail = xView(row, false, true)!.media;
  assert.ok(detail.every((m) => m.url.includes("mode=full") && m.srcSet?.includes("mode=thumb")));
  for (const media of detail.filter((m) => !m.poster)) {
    // Opening a picture already displayed at full resolution must reuse its browser cache entry.
    assert.equal(media.srcSet!.split(", ").at(-1), `${media.poster ?? media.url} 1600w`);
  }
  row.x_post.media[1]!.url = "javascript:invalid";
  const single = xView(row, true)!.media;
  assert.equal(single.length, 1);
  assert.ok(single[0]!.url.includes("mode=thumb"));
});

test("the image gate runs at most two tasks, in arrival order, and releases a failed task's slot", async () => {
  const { withImageSlot } = await import("@aihot/backend/media/gate");
  const second = gate();
  const failure = new Error("image task failed");
  const finished: number[] = [];
  let active = 0;
  let peak = 0;
  const jobs = Array.from({ length: 6 }, (_, index) => withImageSlot(async () => {
    active++;
    peak = Math.max(peak, active);
    try {
      if (index === 1) await second.promise;
      else await setImmediate();
      if (index === 0) throw failure;
    } finally {
      active--;
      finished.push(index);
    }
  }));

  await assert.rejects(jobs[0]!, failure);
  const activeAfterFailure = active;
  second.open();
  await Promise.all(jobs.slice(1));
  assert.ok(peak <= 2, `peak concurrency was ${peak}`);
  assert.deepEqual(finished, [0, 1, 2, 3, 4, 5]);
  assert.equal(activeAfterFailure, 2, "the next task starts while the second task still holds its slot");
});

test("concurrent cold OG and poster requests all succeed with identical cached bytes", async () => {
  const card = { kicker: SITE.name, title: "并发渲染验证", subtitle: "同一图片只生成一次" };
  const cards = await Promise.all(Array.from({ length: 3 }, () => renderOg(card)));
  for (const result of cards) assert.deepEqual(result, cards[0]);
  assert.equal((await sharp(cards[0]!.png).metadata()).width, 1200);
  const poster = { url: "https://example.com/items/test", kicker: SITE.name, title: "海报并发验证", summary: null, source: SITE.name, date: "2026-09-28", score: null };
  const posters = await Promise.all(Array.from({ length: 2 }, () => renderPoster(poster)));
  for (const result of posters) assert.deepEqual(result, posters[0]);
  const { width, height } = await sharp(posters[0]!.png).metadata();
  assert.deepEqual([width, height], [1080, 1920]);
});

test("poster line breaks preserve vehicle names, price ranges, units and punctuation", async () => {
  const { posterLines, fitPosterText } = await import("@aihot/backend/media/poster-text");
  for (const phrase of ["SU7 Ultra", "53.99万元至100.99万元", "53.99万元起", "CLTC 续航 800km", "101.7kWh", "2027年", "新能源车"]) {
    const rows = posterLines(`新车今日正式亮相，${phrase}，更多信息见正文。`, 600, 43, 5, 700);
    assert.ok(rows.some(row => row.includes(phrase)), rows.join("|"));
    assert.ok(rows.every(row => !/^[，。！？]/.test(row)));
  }
  const intro = "补贴标准已公布。";
  assert.equal(fitPosterText(intro + "详细条件尚未明确。", 500, 60, 40, 40).text, intro);
  assert.match(fitPosterText("没有句号".repeat(80), 600, 100, 36, 36).text, /…$/);
});

test("the fourth rank, report byline and recommendation each appear on their 9:16 poster", async () => {
  const base = { url: "https://example.com/hot", date: "2026-12-30", kicker: "汽车热点榜", hint: "查看详情" };
  const headlines = Array.from({ length: 3 }, (_, i) => ({ title: "汽车行业新动态 " + i, rank: i + 2, summary: null }));
  const hot = { ...base, title: "榜首", summary: "头条摘要", headlines, meta: "展示 4 个热点" };
  const timeline = ["第一家媒体", "另一家媒体"].map((source, i) => ({ source, title: "进展 " + i, date: base.date, time: "12:00" }));
  const story = { ...base, title: "事件", summary: null, meta: "2 篇报道", timeline };
  const item = { ...base, title: "新车上市", summary: "摘要", score: 78, source: "车企", reason: "具体车型和价格" };
  for (const [original, revised] of [
    [hot, { ...hot, headlines: headlines.with(2, { ...headlines[2], title: "第四名已更正" }) }],
    [story, { ...story, timeline: timeline.with(1, { ...timeline[1], source: "更正报道来源" }) }],
    [item, { ...item, reason: "更正后的推荐理由" }],
  ] as const) {
    const { png } = await renderPoster(original);
    const { width, height } = await sharp(png).metadata();
    assert.deepEqual([width, height], [1080, 1920]);
    assert.notDeepEqual(png, (await renderPoster(revised)).png);
  }
});

test("article posters show changes beyond the old summary cutoff", async () => {
  const poster = { url: "https://example.com/items/test", kicker: "精选", title: "平台更新", source: SITE.name, date: "2026-12-15", score: null };
  const intro = "本次更新的主要内容如下。".repeat(16);
  const first = await renderPoster({ ...poster, summary: intro + "今天开始。" });
  const revised = await renderPoster({ ...poster, summary: intro + "下周开始。" });
  assert.notDeepEqual(first.png, revised.png);
});

test("share images take added fonts only from <name>-400/-700.ttf beside Noto Sans SC", () => {
  const files = ["LICENSE", "noto-sans-sc-700.ttf", "noto-sans-kr-700.ttf", "noto-sans-sc-400.ttf", "noto-sans-kr-400.ttf", "extra.otf", "extra-500.ttf", "-400.ttf"];
  assert.deepEqual(fallbackFontFiles(files), ["noto-sans-kr-400.ttf", "noto-sans-kr-700.ttf"]);
  assert.deepEqual(fallbackFontFiles(["LICENSE", "noto-sans-sc-400.ttf", "noto-sans-sc-700.ttf"]), []);
});

test("without added fonts, share images and posters keep their cache keys", { skip: FALLBACK_FONTS.length > 0 }, () => {
  const card = { kicker: SITE.name, title: "缓存键不变", subtitle: null };
  assert.equal(ogEtag(card), createHash("sha256").update(OG_TEMPLATE_VERSION).update(JSON.stringify(card)).digest("hex").slice(0, 24));
  const poster = { url: "https://example.test/a", kicker: "精选", title: "缓存键不变", summary: null, source: "来源", date: "2026-11-01", score: null };
  assert.equal(posterEtag(poster), createHash("sha256").update(POSTER_TEMPLATE_VERSION).update(JSON.stringify(poster)).digest("hex").slice(0, 24));
});

// The SC subsets carry GB2312 and basic Latin only, so a German "TÜV SÜD" headline from SlashGear drew
// missing-glyph boxes (the pinyin ü was the one survivor). The added Noto Sans files must supply those
// outlines at both weights, and their names enter the share-image cache key so drawn-before images are
// redrawn with the letters instead of keeping the boxed bytes.
test("accented Latin in share images is drawn by the added fonts, at both weights, under new cache keys", async () => {
  const { h } = await import("@aihot/backend/media/og");
  const { REPO_ROOT } = await import("@aihot/backend/config");
  const satori = (await import("satori")).default;
  const dir = path.join(REPO_ROOT, "assets/og-fonts");
  const stack = async (weight: 400 | 700) => {
    const sc = { name: "Noto Sans SC", data: await readFile(path.join(dir, `noto-sans-sc-${weight}.ttf`)), weight, style: "normal" as const };
    const latin = { name: "noto-sans", data: await readFile(path.join(dir, `noto-sans-${weight}.ttf`)), weight, style: "normal" as const };
    return { scOnly: [sc], site: [sc, latin], latinOnly: [latin] };
  };
  const outlines = async (text: string, weight: 400 | 700, fonts: { name: string; data: Buffer; weight: 400 | 700; style: "normal" }[]) =>
    [...(await satori(h("div", { width: 300, height: 120, display: "flex", fontSize: 80, fontWeight: weight, color: "#ffffff", backgroundColor: "#000000", fontFamily: "Noto Sans SC" }, text) as never, { width: 300, height: 120, fonts: fonts as never })).matchAll(/<path[^>]* d="([^"]+)"/g)]
      .map((match) => match[1]!)
      .sort()
      .join("|");
  for (const weight of [400, 700] as const) {
    const { scOnly, site, latinOnly } = await stack(weight);
    for (const letter of ["Ü", "ß", "É"]) {
      const [alone, drawn, latin] = await Promise.all([outlines(letter, weight, scOnly), outlines(letter, weight, site), outlines(letter, weight, latinOnly)]);
      assert.notEqual(drawn, alone, `the SC subset alone has no ${letter} outline (weight ${weight})`);
      assert.equal(drawn, latin, `${letter} at weight ${weight} must come from the added font, not a missing-glyph box`);
    }
  }
  assert.ok(FALLBACK_FONTS.includes("noto-sans-400.ttf") && FALLBACK_FONTS.includes("noto-sans-700.ttf"), "the added Latin files are part of the font list");
  const card = { kicker: SITE.name, title: "TÜV SÜD 车辆检测报告", subtitle: null };
  assert.notEqual(ogEtag(card), createHash("sha256").update(OG_TEMPLATE_VERSION).update(JSON.stringify(card)).digest("hex").slice(0, 24), "cards drawn before the font was added render again");
});

test("successive responsive candidates reuse the completed original download", async () => {
  const before = imageHits;
  const url = `${base}/successive`;
  const small = await produceImage(url, "card");
  const large = await produceImage(url, "image-1200");
  const avatar = await produceImage(url, "avatar-48");
  assert.equal(imageHits - before, 1);
  assert.deepEqual(await Promise.all([small, large, avatar].map(async (image) => (await sharp(image.body).metadata()).width)), [336, 800, 48]);
});

test("responsive URLs and web body candidates retain exact signatures and stable expiry", async () => {
  const { proxiedImageSet, proxyBodyImages, verifyProxyRequest } = await import("@aihot/backend/media/imgproxy");
  const now = Date.parse("2026-09-28T08:00:00Z");
  const candidates = proxiedImageSet("https://example.org/image.png", "card", false, now)!;
  assert.equal(candidates, proxiedImageSet("https://example.org/image.png", "card", false, now + 1000));
  for (const candidate of candidates.split(", ")) {
    const [value, width] = candidate.split(" ");
    const u = new URL(value!, "http://localhost");
    assert.deepEqual([...u.searchParams.keys()].sort(), ["exp", "mode", "sig", "u"]);
    const query = Object.fromEntries(u.searchParams);
    assert.equal(verifyProxyRequest(query, now).ok, true);
    assert.equal(width, query.mode === "card" ? "336w" : "720w");
    assert.equal(verifyProxyRequest({ ...query, mode: "full" }, now).ok, false);
  }
  const html = '<p><img src="https://example.org/image.png?a=1&amp;b=2" width="800" height="400"></p>';
  assert.ok(!proxyBodyImages('<img src="https://example.org/small.png" width="160" height="80">').includes('srcset='));
  assert.ok(!proxyBodyImages('<img src="https://example.org/unknown.png">').includes('srcset='));
  const web = proxyBodyImages(html);
  assert.match(web, /srcset="[^"]+mode=thumb/);
  const tag = web.match(/<img\b[^>]+>/)![0];
  const bodySource = tag.match(/\bsrc="([^"]+)"/)![1];
  assert.equal(tag.match(/\bsrcset="([^"]+)"/)![1]!.split(", ").at(-1), `${bodySource} 1600w`);
  assert.match(web, /loading="lazy"/);
  assert.match(web, /width="800" height="400"/);
  assert.doesNotMatch(web, /sizes="auto\b/, "body images must use their loaded ratio even if publisher dimensions are wrong");
  assert.doesNotMatch(proxyBodyImages(html, true), /srcset=/);
});

test("image HTTP responses keep earlier URLs valid, reject tampering before fetching and do not vary on Accept", async () => {
  const { default: Fastify } = await import("fastify");
  const { registerMedia } = await import("../apps/api/src/routes/media.ts");
  const { signature } = await import("@aihot/backend/media/imgproxy");
  const app = Fastify();
  registerMedia(app);
  const url = `${base}/http-image`;
  const exp = String(Math.ceil(Date.now() / 1000) + 3600);
  const params = new URLSearchParams({ u: url, mode: "card", exp, sig: signature(url, "card", exp) });
  const before = imageHits;
  const invalidParams = new URLSearchParams(params);
  invalidParams.set("sig", "invalid");
  const invalid = await app.inject({ url: `/api/img-proxy?${invalidParams}` });
  assert.equal(invalid.statusCode, 403);
  assert.equal(imageHits, before);
  const first = await app.inject({ url: `/api/img-proxy?${params}`, headers: { accept: "image/avif" } });
  const second = await app.inject({ url: `/api/img-proxy?${params}`, headers: { accept: "image/webp" } });
  assert.equal(first.statusCode, 200);
  assert.equal(first.headers["content-type"], "image/webp");
  assert.deepEqual(first.rawPayload, second.rawPayload);
  // An address without a mode (signed before 2026-09-30, all expired by 2026-11-01) is no longer read.
  const modeless = new URLSearchParams({ u: url, exp, sig: signature(url, "default", exp) });
  assert.notEqual((await app.inject({ url: `/api/img-proxy?${modeless}` })).statusCode, 200);
  // URLs carry 16 hex digits; a wrong one is refused.
  const { proxiedImage } = await import("@aihot/backend/media/imgproxy");
  const short = proxiedImage(url, "card")!;
  assert.match(short, /&sig=[0-9a-f]{16}$/);
  assert.equal((await app.inject({ url: short })).statusCode, 200);
  assert.equal((await app.inject({ url: short.replace(/sig=(.)/, (_m, c: string) => `sig=${c === "0" ? "1" : "0"}`) })).statusCode, 403);
  const icon = `${base}/brand-avatar.jpg`;
  for (const mode of ["avatar", "avatar-48"] as const) {
    const avatar = await app.inject(proxiedImage(icon, mode)!);
    assert.equal(avatar.statusCode, 200);
    assert.match(String(avatar.headers["cache-control"]), /s-maxage=[1-9]/);
  }
  assert.equal((await app.inject(proxiedImage(icon, "thumb")!)).statusCode, 410, "avatar access never unlocks an article rendition");
  await app.close();
});

// Protocol failures to prevent: validators bypassing signature checks, unchanged bytes downloading
// again, old validators hiding an animation replacement, and failures outliving a short signature.
test("image validators save unchanged bytes only after signature verification", async () => {
  const { default: Fastify } = await import("fastify");
  const { registerMedia } = await import("../apps/api/src/routes/media.ts");
  const { signature } = await import("@aihot/backend/media/imgproxy");
  const app = Fastify();
  registerMedia(app);
  const url = `${base}/validated-image`;
  const exp = String(Math.ceil(Date.now() / 1000) + 3600);
  const params = new URLSearchParams({ u: url, mode: "card", exp, sig: signature(url, "card", exp) });
  try {
    const first = await app.inject({ url: `/api/img-proxy?${params}` });
    const etag = String(first.headers.etag);
    assert.match(etag, /^"[a-f0-9]+"$/, "image validators describe the actual representation with a strong tag");
    assert.equal(first.headers["x-img-proxy-sig"], "valid");
    const before = imageHits;
    for (const validator of [etag, `"different", W/${etag}`, "*"]) {
      const cached = await app.inject({ url: `/api/img-proxy?${params}`, headers: { "if-none-match": validator } });
      assert.equal(cached.statusCode, 304);
      assert.equal(cached.rawPayload.length, 0);
      assert.equal(cached.headers.etag, etag);
      assert.match(String(cached.headers["cache-control"]), /max-age=/);
    }
    const changed = await app.inject({ url: `/api/img-proxy?${params}`, headers: { "if-none-match": '"different"' } });
    assert.equal(changed.statusCode, 200);
    assert.deepEqual(changed.rawPayload, first.rawPayload);
    assert.equal(imageHits, before, "conditional reads keep using the prepared disk image");
    const bad = new URLSearchParams(params);
    bad.set("sig", "0".repeat(16));
    const expired = new URLSearchParams(params);
    expired.set("exp", String(Math.floor(Date.now() / 1000) - 1));
    expired.set("sig", signature(url, "card", expired.get("exp")!));
    for (const query of [bad, expired]) {
      const denied = await app.inject({ url: `/api/img-proxy?${query}`, headers: { "if-none-match": etag } });
      assert.equal(denied.statusCode, 403);
      assert.equal(denied.headers["cache-control"], "no-store");
      assert.equal(denied.headers.etag, undefined);
      assert.equal(denied.headers["x-img-proxy-sig"], query === expired ? "expired" : "invalid");
    }
    const head = await app.inject({ method: "HEAD", url: `/api/img-proxy?${params}`, headers: { "if-none-match": etag } });
    assert.equal(head.statusCode, 304, "a HEAD revalidates like a GET");
    assert.equal(head.headers.etag, etag);
    assert.equal(head.headers["x-accel-expires"], undefined);
    const missing = await app.inject({ url: "/api/img-proxy", headers: { "if-none-match": "*" } });
    assert.equal(missing.statusCode, 400, "a malformed query is the client's error");
    assert.equal(missing.headers["x-img-proxy-sig"], "invalid");
  } finally {
    await app.close();
  }
});

test("an image server's own errors are cached for at most a minute and never beyond the signature", async (t) => {
  const { default: Fastify } = await import("fastify");
  const { registerMedia } = await import("../apps/api/src/routes/media.ts");
  const { signature } = await import("@aihot/backend/media/imgproxy");
  const app = Fastify();
  registerMedia(app);
  try {
    for (const lifetime of [3600, 15]) {
      // Start with a fresh failure. The rendition test already cached /fail on the real clock.
      const url = `${base}/fail-clock`;
      const signedAt = Date.now();
      const exp = String(Math.floor(signedAt / 1000) + lifetime);
      const params = new URLSearchParams({ u: url, mode: "card", exp, sig: signature(url, "card", exp) });
      // A VM's wall clock steps back when it syncs with its host (on the CI VMs by as much as 0.4 s): this read runs a second behind the signing.
      const readAt = signedAt - 1000;
      t.mock.timers.enable({ apis: ["Date"], now: readAt });
      const failed = await app.inject({ url: `/api/img-proxy?${params}`, headers: { "if-none-match": "*" } });
      t.mock.timers.reset();
      assert.equal(failed.statusCode, 502);
      const cache = String(failed.headers["cache-control"]);
      const seconds = Number(/(?:^|[, ])max-age=(\d+)/.exec(cache)?.[1]);
      assert.equal(seconds, Math.min(60, Number(exp) - Math.floor(readAt / 1000)), cache);
      assert.match(cache, new RegExp(`s-maxage=${seconds}(?:,|$)`));
      assert.equal(failed.headers.etag, undefined);
    }
  } finally {
    await app.close();
  }
});

// 10-20..10-28 three images openai.com refused (403) were fetched about 1,400 times each and missing goodfire.com
// ones 4,352 times: a minute's failure is asked for again by every edge node, every minute readers open the page.
test("an image its server refuses or no longer has is not asked for again for hours", async (t) => {
  const { default: Fastify } = await import("fastify");
  const { registerMedia } = await import("../apps/api/src/routes/media.ts");
  const { signature } = await import("@aihot/backend/media/imgproxy");
  const app = Fastify();
  registerMedia(app);
  try {
    for (const url of [`${base}/gone`, `${base}/refused`]) {
      const exp = String(Math.floor(Date.now() / 1000) + 86400);
      const request = `/api/img-proxy?${new URLSearchParams({ u: url, mode: "card", exp, sig: signature(url, "card", exp) })}`;
      const hits = refusalHits;
      const failed = await app.inject({ url: request });
      assert.equal(failed.statusCode, 502);
      assert.match(String(failed.headers["cache-control"]), /(?:^|[, ])max-age=21600, s-maxage=21600$/);
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 2 * 3600_000 });
      assert.equal((await app.inject({ url: request })).statusCode, 502);
      t.mock.timers.reset();
      assert.equal(refusalHits, hits + 1, `${url} is fetched once within the hours its failure is kept`);
    }
  } finally {
    t.mock.timers.reset();
    await app.close();
  }
});

test("pending animations revalidate, then publish the prepared disk rendition without refetching", async (t) => {
  const { default: Fastify } = await import("fastify");
  const { registerMedia } = await import("../apps/api/src/routes/media.ts");
  const { signature } = await import("@aihot/backend/media/imgproxy");
  const { convertAnimated } = await import("@aihot/backend/media/images");
  const { getBoss, QUEUES } = await import("@aihot/backend/jobs/queue");
  const { sql } = await import("@aihot/backend/db");
  const app = Fastify();
  registerMedia(app);
  const url = `${base}/anim.gif`;
  const signedAt = Date.now();
  const exp = String(Math.ceil(signedAt / 1000) + 3600);
  const params = new URLSearchParams({ u: url, mode: "thumb", exp, sig: signature(url, "thumb", exp) });
  const first = await app.inject({ url: `/api/img-proxy?${params}` });
  assert.equal(first.statusCode, 200);
  assert.match(String(first.headers["cache-control"]), /no-cache/);
  assert.match(String(first.headers.etag), /^"[a-f0-9]+"$/);
  const again = await app.inject({ url: `/api/img-proxy?${params}` });
  assert.deepEqual(again.rawPayload, first.rawPayload);
  const fetched = animationHits;
  const boss = await getBoss();
  // Queued a minute ago: the fetch's `start_after <= now` holds even when the VM's clock steps back (on the CI VMs by as much as 0.4 s).
  await sql`UPDATE pgboss.job SET start_after = start_after - interval '1 minute' WHERE name = ${QUEUES.prepareMedia} AND state = 'created'`;
  const jobs = await boss.fetch<{ url: string; mode: string }>(QUEUES.prepareMedia);
  assert.equal(jobs.length, 1);
  const saved = await convertAnimated(jobs[0]!.data.url, jobs[0]!.data.mode);
  assert.ok(saved > 0);
  await boss.complete(QUEUES.prepareMedia, jobs[0]!.id);
  // A VM's wall clock steps back when it syncs with its host (on the CI VMs by as much as 0.4 s): this read runs a second behind the signing.
  const readAt = signedAt - 1000;
  t.mock.timers.enable({ apis: ["Date"], now: readAt });
  const prepared = await app.inject({ url: `/api/img-proxy?${params}`, headers: { "if-none-match": String(first.headers.etag) } });
  t.mock.timers.reset();
  assert.equal(prepared.statusCode, 200, "a cached original GIF must not hide the prepared WebP");
  assert.notEqual(prepared.headers.etag, first.headers.etag);
  assert.equal(prepared.headers["content-type"], "image/webp");
  assert.match(String(prepared.headers["cache-control"]), /no-cache/);
  assert.equal(animationHits, fetched);
  const unchanged = await produceImage(`${base}/tiny.gif`, "thumb");
  assert.equal(unchanged.pendingAnimation, true);
  assert.equal(await convertAnimated(`${base}/tiny.gif`, "thumb"), 0);
  const ready = await produceImage(`${base}/tiny.gif`, "thumb");
  assert.deepEqual(ready.body, tinyGif);
  assert.equal(ready.pendingAnimation, undefined);
  const unsupported = await produceImage(`${base}/over-budget.gif`, "thumb");
  assert.deepEqual(unsupported.body, overBudgetGif);
  assert.equal(unsupported.pendingAnimation, undefined);
  assert.equal(await convertAnimated(`${base}/over-budget.gif`, "thumb"), 0);
  await app.close();
});

test("binary-labelled real images work, but binary-labelled error pages still return 502", async () => {
  const { default: Fastify } = await import("fastify");
  const { registerMedia } = await import("../apps/api/src/routes/media.ts");
  const { proxiedImage } = await import("@aihot/backend/media/imgproxy");
  const app = Fastify();
  registerMedia(app);
  const image = await app.inject({ url: proxiedImage(`${base}/binary-image`, "card")! });
  assert.equal(image.statusCode, 200);
  assert.equal(image.headers["content-type"], "image/webp");
  assert.equal((await sharp(image.rawPayload).metadata()).width, 336);
  const error = await app.inject({ url: proxiedImage(`${base}/binary-error`, "card")! });
  assert.equal(error.statusCode, 502);
  // Arduino's CDN serves real JPEG/PNG bytes under this generic MIME alias. A 200 HTML error with
  // the same label must still fail; accepting the label alone would disguise an upstream failure.
  const alias = await app.inject({ url: proxiedImage(`${base}/binary-alias`, "card")! });
  assert.equal(alias.statusCode, 200);
  assert.equal((await sharp(alias.rawPayload).metadata()).width, 336);
  const aliasError = await app.inject({ url: proxiedImage(`${base}/binary-alias-error`, "card")! });
  assert.equal(aliasError.statusCode, 502);
  await app.close();
});

test("tracking pixels are omitted from old and new bodies without removing article illustrations", async () => {
  const { sanitizeBody } = await import("@aihot/backend/content/sanitize");
  const { proxyBodyImages } = await import("@aihot/backend/media/imgproxy");
  const html = '<p>Article</p><img src="https://ids4.ad.gt/api/v1/ip_match?id=example"><img src="https://secure.adnxs.com/getuid?x=1"><img src="https://example.org/pixel" width="1" height="1"><img src="https://example.org/chart.png" width="800" height="400">';
  for (const body of [sanitizeBody(html), proxyBodyImages(html)]) {
    assert.doesNotMatch(body, /ids4|adnxs|example.org\/pixel/);
    assert.equal((body.match(/<img\b/g) ?? []).length, 1);
    assert.match(decodeURIComponent(body), /example.org\/chart.png/);
  }
});

// Extracted Markdown can mislabel a video page as an image. New ingestion and previously saved
// bodies must both stop signing those pages; RSS, Markdown, responsive media and posters must agree.
// Real thumbnails/icons and existing video links or video elements must keep working.
test("video pages mislabeled as images are excluded across ingestion and public image outputs", async () => {
  const { sanitizeBody } = await import("@aihot/backend/content/sanitize");
  const { markdownBody, bodyToMarkdown } = await import("@aihot/backend/content/markdown");
  const { proxiedImage, proxiedImageSet, proxyBodyImages } = await import("@aihot/backend/media/imgproxy");
  const pages = [
    "https://www.youtube.com/watch?v=example&t=1",
    "https://youtube.com/shorts/example",
    "https://m.youtube.com/watch?v=example",
    "https://www.youtube.com/shorts/example",
  ];
  const pictures = [
    "https://www.youtube.com/s/desktop/example/favicon_32x32.png",
    "https://i.ytimg.com/vi/example/hqdefault.jpg",
    "https://example.org/watch.png",
    "https://youtube.com.example.org/watch?v=example",
  ];
  const stored = [...pages, ...pictures].map((url) => `<img src="${url.replaceAll("&", "&amp;")}" alt="Image" width="800" height="400">`).join("");
  const markdown = [...pages, ...pictures].map((url) => `![Image](${url})`).join("\n\n");
  for (const html of [sanitizeBody(stored), markdownBody(markdown, "https://example.org/post"), proxyBodyImages(stored), proxyBodyImages(stored, true)]) {
    assert.equal((html.match(/<img\b/g) ?? []).length, pictures.length, html);
    assert.doesNotMatch(decodeURIComponent(html), /https:\/\/(?:www\.|m\.)?youtube\.com\/(?:watch|shorts)/);
  }
  assert.equal((bodyToMarkdown(stored).match(/!\[/g) ?? []).length, pictures.length);
  for (const url of pages) {
    assert.equal(proxiedImage(url, "full"), null);
    assert.equal(proxiedImageSet(url, "body"), null);
    assert.equal(xView({ zh_text: null, x_post: { media: [{ url }] } }, true)!.media.length, 0);
  }
  for (const url of pictures) {
    assert.ok(proxiedImage(url, "full"));
    assert.ok(proxiedImageSet(url, "body"));
  }
  const video = `<a href="${pages[0]!.replaceAll("&", "&amp;")}">Watch video</a><video src="https://example.org/video.mp4" poster="${pictures[1]}"></video>`;
  for (const html of [sanitizeBody(video), proxyBodyImages(video), proxyBodyImages(video, true)]) {
    assert.match(html, /<a href="https:\/\/www\.youtube\.com\/watch/);
    assert.match(html, /<video src="https:\/\/example\.org\/video\.mp4"/);
    assert.match(decodeURIComponent(html), /i\.ytimg\.com\/vi\/example\/hqdefault\.jpg/);
  }
  assert.doesNotMatch(proxyBodyImages(`<video src="https://example.org/video.mp4" poster="${pages[1]}"></video>`), /poster=/);
});

// Failure modes of the AVIF variant: a browser that picked the AVIF source getting a broken image (a
// <picture> does not fall back to the img when its source fails), an AVIF less sharp than the image it
// replaces or not worth the switch, a variant usable without its rendition's signature, animations
// losing their own preparation, and AVIF reaching RSS readers or images without a responsive set.
test("an AVIF variant is signed as its rendition and serves that rendition until a sharper-or-equal, smaller AVIF is prepared", async () => {
  const { default: Fastify } = await import("fastify");
  const { registerMedia } = await import("../apps/api/src/routes/media.ts");
  const { signature } = await import("@aihot/backend/media/imgproxy");
  const { cachedCover, convertAvif } = await import("@aihot/backend/media/images");
  const { QUEUES } = await import("@aihot/backend/jobs/queue");
  const { sql } = await import("@aihot/backend/db");
  const app = Fastify();
  registerMedia(app);
  const url = `${base}/photo.jpg`;
  const exp = String(Math.ceil(Date.now() / 1000) + 3600);
  const sig = signature(url, "thumb", exp);
  const variant = `/api/img-proxy?${new URLSearchParams({ u: url, mode: "thumb-avif", exp, sig })}`;
  assert.equal((await app.inject({ url: `/api/img-proxy?${new URLSearchParams({ u: url, mode: "card-avif", exp, sig })}` })).statusCode, 403);
  assert.equal((await app.inject({ url: `/api/img-proxy?${new URLSearchParams({ u: url, mode: "avatar-avif", exp, sig: signature(url, "avatar", exp) })}` })).statusCode, 403,
    "only the renditions the pages offer as AVIF have a variant");
  const rendition = await app.inject({ url: `/api/img-proxy?${new URLSearchParams({ u: url, mode: "thumb", exp, sig })}` });
  assert.equal(rendition.headers["content-type"], "image/jpeg");
  const cover = variant.replace("mode=thumb-avif", "mode=thumb");
  assert.equal(await cachedCover(cover), "data:image/jpeg;base64," + rendition.rawPayload.toString("base64"));
  const waiting = await app.inject({ url: variant });
  assert.equal(waiting.statusCode, 200);
  assert.equal(waiting.headers["content-type"], "image/jpeg");
  assert.deepEqual(waiting.rawPayload, rendition.rawPayload);
  assert.match(String(waiting.headers["cache-control"]), /no-cache/);
  const queued = await sql<{ data: Record<string, string> }[]>`SELECT data FROM pgboss.job WHERE name = ${QUEUES.prepareMedia} AND state = 'created'`;
  assert.deepEqual(queued.map((j) => j.data).filter((d) => d.url === url), [{ url, mode: "thumb", format: "avif" }]);

  assert.ok(await convertAvif(url, "thumb") > 0);
  const prepared = await app.inject({ url: variant });
  assert.equal(prepared.headers["content-type"], "image/avif");
  assert.equal(await cachedCover(cover + "invalid"), null);
  const embedded = await cachedCover(cover);
  assert.equal(embedded, "data:image/avif;base64," + prepared.rawPayload.toString("base64"));
  assert.ok(prepared.rawPayload.length < rendition.rawPayload.length * 0.9);
  assert.match(String(prepared.headers["cache-control"]), /no-cache/);
  assert.notEqual(prepared.headers.etag, waiting.headers.etag);
  const [avif, jpeg] = await Promise.all([sharp(prepared.rawPayload).metadata(), sharp(rendition.rawPayload).metadata()]);
  assert.deepEqual([avif.width, avif.height], [jpeg.width, jpeg.height]);
  assert.equal(await convertAvif(url, "thumb"), 0, "a prepared variant is not encoded again");
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${transport}`;
  try {
    assert.equal(await cachedCover(cover), null, "a stale feed cannot embed a withdrawn disk rendition");
    const gone = await app.inject({ url: variant, headers: { "if-none-match": String(prepared.headers.etag) } });
    assert.equal(gone.statusCode, 410);
    assert.equal(gone.headers.etag, undefined);
  } finally {
    await sql`UPDATE publications SET visibility = 'public' WHERE article_id = ${transport}`;
  }

  // A flat image is already a few bytes as WebP: the variant keeps it, for good, without queueing again.
  const flat = `${base}/flat-image`;
  const flatVariant = `/api/img-proxy?${new URLSearchParams({ u: flat, mode: "card-avif", exp, sig: signature(flat, "card", exp) })}`;
  assert.equal(await convertAvif(flat, "card"), 0);
  const kept = await app.inject({ url: flatVariant });
  assert.equal(kept.headers["content-type"], "image/webp");
  assert.match(String(kept.headers["cache-control"]), /no-cache/);
  const requeued = await sql`SELECT 1 FROM pgboss.job WHERE name = ${QUEUES.prepareMedia} AND state = 'created' AND data->>'url' = ${flat}`;
  assert.equal(requeued.length, 0);

  // An animation's variant is the animation, prepared the way animations are.
  const gif = `${base}/tiny.gif`;
  const gifVariant = await app.inject({ url: `/api/img-proxy?${new URLSearchParams({ u: gif, mode: "thumb-avif", exp, sig: signature(gif, "thumb", exp) })}` });
  assert.deepEqual(gifVariant.rawPayload, tinyGif);
  assert.equal(await convertAvif(gif, "thumb"), 0);
  await app.close();
});

test("web body images offer their responsive set as AVIF variants first; RSS and images without a set are unchanged", async () => {
  const { proxyBodyImages, verifyProxyRequest } = await import("@aihot/backend/media/imgproxy");
  const { proxiedRenditions } = await import("@aihot/backend/media/prepare");
  const { avifCandidates } = await import("@aihot/contracts/site");
  const html = '<p><img src="https://example.org/wide.png" width="1200" height="600" alt="图"></p>';
  const web = proxyBodyImages(html);
  const picture = web.match(/<picture\b[^>]*><source type="image\/avif" ([^>]+)>(<img\b[^>]+>)<\/picture>/);
  assert.ok(picture, web);
  const attr = (tag: string, name: string) => tag.match(new RegExp(`\\b${name}="([^"]+)"`))?.[1]?.replaceAll("&amp;", "&");
  const imgSet = attr(picture[2]!, "srcset")!;
  assert.equal(attr(picture[1]!, "srcset"), avifCandidates(imgSet));
  assert.equal(attr(picture[1]!, "sizes"), attr(picture[2]!, "sizes"));
  for (const candidate of avifCandidates(imgSet).split(", ")) {
    const query = Object.fromEntries(new URL(candidate.split(" ")[0]!, "http://localhost").searchParams);
    assert.match(query.mode!, /-avif$/);
    assert.equal(verifyProxyRequest(query).ok, true);
  }
  // Preparing a new item's images reads these bodies: the variants are made from their renditions, never
  // encoded as renditions of their own (that wrote 1600 px JPEGs where the AVIF belongs).
  assert.deepEqual(proxiedRenditions([{ html: web }]).map((r) => r.mode).sort(), ["full", "image-1200", "thumb"]);
  assert.doesNotMatch(proxyBodyImages(html, true), /<picture|<source/);
  assert.doesNotMatch(proxyBodyImages('<img src="https://example.org/small.png" width="160" height="80">'), /<picture|<source/);
  // A publisher's own picture (cleaning keeps it and drops its sources) takes the source; pictures do not nest.
  const publisher = proxyBodyImages('<picture><img src="https://example.org/wide.png" width="1200" height="600"></picture>');
  assert.match(publisher, /^<picture><source type="image\/avif" [^>]+><img\b[^>]+><\/picture>$/);
});

test("a later rendition cannot restart the edge's minute of failure after the source recovers", async (t) => {
  const { default: Fastify } = await import("fastify");
  const { registerMedia } = await import("../apps/api/src/routes/media.ts");
  const { proxiedImage } = await import("@aihot/backend/media/imgproxy");
  const app = Fastify();
  registerMedia(app);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const url = `${base}/transient`;
    const thumb = proxiedImage(url, "thumb")!, full = proxiedImage(url, "full")!;
    assert.equal((await app.inject(thumb)).statusCode, 502);
    t.mock.timers.tick(59_000);
    const cached = await app.inject(full);
    assert.equal(cached.statusCode, 502);
    assert.equal(cached.headers["cache-control"], "public, max-age=1, s-maxage=1");
    assert.equal(transientHits, 1);
    t.mock.timers.tick(1_000);
    const healed = await app.inject(full);
    assert.equal(healed.statusCode, 200);
    assert.equal((await sharp(healed.rawPayload).metadata()).width, 800);
    assert.equal(transientHits, 2);
  } finally {
    await app.close();
  }
});

test("a manufacturer image survives one withdrawal, then concurrent last withdrawals deny every old link", async (t) => {
  const { default: Fastify } = await import("fastify");
  const { registerMedia } = await import("../apps/api/src/routes/media.ts");
  const { proxiedImage, proxyBodyImages } = await import("@aihot/backend/media/imgproxy");
  const app = Fastify();
  registerMedia(app);
  t.after(() => app.close());

  const shared = `${base}/manufacturer.jpg?car=SU7&view=front`;
  const cold = `${base}/manufacturer-unread.jpg`;
  const html = `<img src="${shared.replace("&", "&amp;")}"><img src="${cold}">`;
  const body = await publishPictures(html);
  const cover = await publishPictures("<p>厂家图</p>");
  await sql`UPDATE articles SET cover = ${sql.json({ url: shared })} WHERE id = ${cover}`;
  const gallery = await publishPictures("");
  await sql`UPDATE publications SET channel = 'weibo', body_mode = 'summary' WHERE article_id = ${gallery}`;
  await sql`UPDATE articles SET media = ${sql.json([{ kind: "image", url: shared }])} WHERE id = ${gallery}`;
  await publishPictures(`<a href="${shared}">原文</a><img width="1" height="1" src="${cold}">`);

  const thumb = proxiedImage(shared, "thumb")!;
  const full = proxyBodyImages(html).match(/src="([^"]+)"/)![1]!.replaceAll("&amp;", "&");
  const first = await app.inject(thumb);
  assert.equal(first.statusCode, 200);
  assert.match(String(first.headers["cache-control"]), /no-cache/);
  const headers = { "if-none-match": String(first.headers.etag) };
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${body}`;
  assert.equal((await app.inject({ url: thumb, headers })).statusCode, 304);
  assert.equal((await app.inject(full)).statusCode, 200);

  // Neither transaction sees the other's write. Checking the old URL after
  // both commits must still see the loss of the last reference.
  const ready = gate();
  let count = 0;
  await Promise.all([cover, gallery].map(id => sql.begin(async tx => {
    await tx`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${id}`;
    if (++count === 2) ready.open();
    await ready.promise;
  })));
  const hits = imageHits;
  for (const url of [thumb, thumb.replace("mode=thumb", "mode=thumb-avif"), full, proxiedImage(shared, "card")!, proxiedImage(cold, "full")!]) {
    for (const method of ["HEAD", "GET"] as const) {
      const denied = await app.inject({ method, url, headers });
      assert.equal(denied.statusCode, 410, url);
      assert.equal(denied.rawPayload.length, 0);
      assert.equal(denied.headers["cache-control"], "no-store");
      assert.equal(denied.headers.etag, undefined);
    }
  }
  assert.equal(imageHits, hits, "a valid but withdrawn cold URL never reaches the publisher");
  assert.equal((await app.inject(thumb + "bad")).statusCode, 403, "signature verification still comes first");
  await sql`UPDATE publications SET visibility = 'public' WHERE article_id = ${gallery}`;
  assert.deepEqual((await app.inject(thumb)).rawPayload, first.rawPayload);
  await sql`DELETE FROM articles WHERE id = ${gallery}`;
  assert.equal((await app.inject(thumb)).statusCode, 410);
  await sql`UPDATE publications SET visibility = 'public' WHERE article_id = ${cover}`;
  assert.equal((await app.inject(full)).statusCode, 200);
  await sql`UPDATE sources SET site_fulltext = false WHERE id = ${cover}`;
  assert.equal((await app.inject(full)).statusCode, 410);
  await sql`UPDATE publications SET selected = true, visible_after = now() - interval '1 minute' WHERE article_id = ${cover}`;
  assert.equal((await app.inject(thumb)).statusCode, 200, "selected cards still show a cover with summary-only body rights");
});

test("a withdrawal while a cold request is waiting prevents the response and a later disk hit", async (t) => {
  const { default: Fastify } = await import("fastify");
  const { registerMedia } = await import("../apps/api/src/routes/media.ts");
  const { proxiedImage } = await import("@aihot/backend/media/imgproxy");
  const app = Fastify();
  registerMedia(app);
  t.after(() => app.close());
  const url = `${base}/during-fetch`;
  const id = await publishPictures(`<img src="${url}">`);
  const link = proxiedImage(url, "full")!;
  const request = app.inject(link).then(response => response);
  try {
    await Promise.race([started.promise, request.then(res => assert.fail(`unexpected early response ${res.statusCode}`))]);
    await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${id}`;
  } finally {
    release.open();
  }
  const denied = await request;
  assert.equal(denied.statusCode, 410);
  assert.equal(denied.rawPayload.length, 0);
  assert.equal((await app.inject(link)).statusCode, 410);
});

test("current media follows corrections, licences, X video and release rules, with exact URL matches", async () => {
  const { publicMedia } = await import("@aihot/backend/publication/media");
  const prefix = `${base}/${"图".repeat(3000)}?model=`;
  const photo = prefix + "a";
  const other = prefix + "b";
  const poster = `${base}/poster.jpg`;
  const translated = `${base}/zh.jpg`;
  const video = "https://video.twimg.com/ext_tw_video/123/model.mp4?v=1&tag=4";
  const html = `<img src="${photo}"><video poster="${poster}"><source src="${video.replace("&", "&amp;")}"></video>`;
  const id = await publishPictures(html);
  await sql`INSERT INTO translations (article_id, lang, revision, body_html) VALUES (${id}, 'zh', 1, ${`<img src="${translated}">`})`;
  assert.equal(await publicMedia(photo, "full"), true);
  assert.equal(await publicMedia(other, "full"), false);
  assert.equal(await publicMedia(translated, "thumb"), true);
  assert.equal(await publicMedia(video, "x-video"), true);
  assert.equal(await publicMedia(poster, "thumb"), true);
  await sql`UPDATE articles SET revision = 2, body_html = '<p>更正</p>' WHERE id = ${id}`;
  assert.equal(await publicMedia(translated, "thumb"), false);
  assert.equal(await publicMedia(photo, "full"), false);
  assert.equal(await publicMedia(video, "x-video"), false);

  await sql`UPDATE articles SET x_article = ${sql.json({ html })},
    x_post = ${sql.json({ media: [{ kind: "video", url: video, poster }] })} WHERE id = ${id}`;
  await sql`UPDATE publications SET channel = 'x' WHERE article_id = ${id}`;
  assert.equal(await publicMedia(photo, "full"), true);
  await sql`UPDATE sources SET site_fulltext = false WHERE id = ${id}`;
  assert.equal(await publicMedia(photo, "full"), false);
  assert.equal(await publicMedia(poster, "thumb"), !POLICY.xPostIsFullText, "only a licensed post can still show its own poster");
  await sql`UPDATE publications SET suppress_original = true WHERE article_id = ${id}`;
  assert.equal(await publicMedia(poster, "thumb"), false);
  await sql`UPDATE publications SET suppress_original = false, selected = true,
    visible_after = now() + interval '1 hour' WHERE article_id = ${id}`;
  assert.equal(await publicMedia(poster, "thumb"), false);
  await sql`UPDATE publications SET selected = false, visibility = 'summary-only' WHERE article_id = ${id}`;
  assert.equal(await publicMedia(poster, "thumb"), false);
  await sql`UPDATE publications SET visibility = 'public' WHERE article_id = ${id}`;
  await sql`UPDATE sources SET participation_mode = 'hot_signal' WHERE id = ${id}`;
  assert.equal(await publicMedia(poster, "thumb"), false);
});

test("links on many pages neither hide a later public picture nor count as one", async () => {
  const { publicMedia } = await import("@aihot/backend/publication/media");
  const url = `${base}/reused`;
  for (let i = 0; i < 12; i++) await publishPictures(`<a href="${url}">更多图片</a>`);
  const visible = await publishPictures(`<img src="${url}">`);
  assert.equal(await publicMedia(url, "full"), true);
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${visible}`;
  assert.equal(await publicMedia(url, "full"), false);
  await sql`UPDATE articles SET body_html = ${`<img src="${url}">`} WHERE body_html = ${`<a href="${url}">更多图片</a>`}`;
  const readers = await Promise.all(Array.from({ length: 20 }, () => publicMedia(url, "full")));
  assert.ok(readers.every(Boolean));
});
