import assert from "node:assert/strict";
import { test } from "node:test";
import { isNonArticleImage } from "../packages/backend/src/lib/image-url.ts";
import { sanitizeBody } from "../packages/backend/src/content/sanitize.ts";
import { load } from "cheerio";
import { articleImages, proxiedImage, proxyBodyImages } from "../packages/backend/src/media/imgproxy.ts";

test("YouTube embed, /v/, and youtu.be pages are not article images", () => {
  assert.equal(isNonArticleImage("https://www.youtube.com/embed/dQw4w9WgXcQ"), true);
  assert.equal(isNonArticleImage("https://www.youtube.com/v/dQw4w9WgXcQ"), true);
  assert.equal(isNonArticleImage("https://youtu.be/dQw4w9WgXcQ"), true);
});

test("Vimeo watch and player pages are not article images", () => {
  assert.equal(isNonArticleImage("https://vimeo.com/123456789"), true);
  assert.equal(isNonArticleImage("https://player.vimeo.com/video/123456789"), true);
});

test("inline images retain image MIME types and reject documents across ingestion and reads", () => {
  const base = "https://example.org/article";
  for (const src of ["data:text/html,probe", "data:application/javascript,probe", "data:,probe", "data:image/png"]) {
    assert.equal(isNonArticleImage(src), true, src);
    assert.equal(proxiedImage(src, "full"), null, src);
    assert.equal(proxyBodyImages(`<p>Before<img src="${src}">After</p>`), "<p>BeforeAfter</p>");
    for (const attr of ["src", "data-src", "data-original"]) {
      const cleaned = sanitizeBody(`<p>Before</p><p><img ${attr}="${src}"></p><p>After</p>`, base);
      assert.equal(cleaned, "<p>Before</p><p>After</p>", `${attr}: ${src}`);
      assert.equal(sanitizeBody(cleaned, base), cleaned);
    }
  }
  for (const src of ["data:image/png;base64,AAAA", "data:image/jpeg;base64,AAAA", "data:image/svg+xml,%3Csvg%3E%3C/svg%3E", "https://example.org/image.png"]) {
    assert.equal(isNonArticleImage(src), false, src);
    const cleaned = sanitizeBody(`<p><img data-src="${src}" alt="Chart"></p>`, base);
    assert.ok(cleaned.includes(`src="${src}"`), src);
    assert.equal(sanitizeBody(cleaned, base), cleaned);
  }
});

test("site QR codes, promos and logos are not article images", () => {
  const base = "https://finance.sina.com.cn/roll/2026-12-30/doc-example.shtml";
  const sinaQr = "https://n.sinaimg.cn/finance/72219a70/20180103/_thumb_23666.png";
  const sinaPromo = "https://n.sinaimg.cn/finance/transform/260/w880h180/20180326/zi4T-fysqfnf9377213.png";
  const photo = "https://n.sinaimg.cn/finance/20261230/horizon-chip.jpg";
  assert.equal(isNonArticleImage(sinaQr), true);
  assert.equal(isNonArticleImage(sinaPromo), true);
  assert.equal(isNonArticleImage("https://example.org/qr/app.png"), true);
  assert.equal(isNonArticleImage("https://example.org/images/logo.png"), true);
  assert.equal(isNonArticleImage(photo), false);
  assert.equal(isNonArticleImage(photo, undefined, undefined, "新浪财经公众号"), true);
  assert.equal(isNonArticleImage(photo, "80", "80"), false);
  assert.equal(isNonArticleImage(photo, "1", "1"), true);
  assert.equal(isNonArticleImage(photo, "800", "450"), false);
  assert.equal(proxiedImage(sinaQr, "full"), null);
  const cleaned = sanitizeBody(
    `<p>正文</p><p><img src="${sinaQr}" alt="新浪财经公众号"></p><p><img src="${photo}" alt="地平线芯片"></p>`, base);
  assert.ok(!cleaned.includes(sinaQr));
  assert.ok(cleaned.includes(photo));
});

test("reader image labels use source context, preserve explicit alt and escape fallback titles", () => {
  const src = 'src="https://example.com/photo.jpg"';
  const html = `<figure><img ${src} width="800" title="旧"><figcaption>车身 <b>尺寸</b></figcaption></figure>
    <img ${src} title="内饰"><a href="/"><img ${src}>参数</a><img ${src} alt="原文">
    <img ${src} alt=""><img ${src} width="1"><a href="/"><img ${src}></a><img ${src}>`;
  const title = '车" onerror="x & <script><h2>标题</h2>';
  const body = articleImages(html, title);
  assert.ok(!body.includes("<h2>"));
  const $ = load(body);
  assert.deepEqual($("img").toArray().map(el => $(el).attr("alt")),
    ["车身 尺寸", "内饰", "参数", "原文", "", "", `《${title}》配图 7`, `《${title}》配图 8`]);
  assert.equal($("script, [onerror]").length, 0);
  assert.equal($("img").first().attr("width"), "800");
  assert.equal($("a img").length, 2);
  assert.equal(load(proxyBodyImages(html, true))("img:not([alt])").length, 6);
});
