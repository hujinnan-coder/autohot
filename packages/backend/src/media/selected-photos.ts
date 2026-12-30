// Run after selection, never on a page view. A failed match leaves the source link intact.
import { audit } from "../audit.ts";
import { updatePresentation } from "../content/materials.ts";
import { sanitizeBody } from "../content/sanitize.ts";
import { sql } from "../db.ts";
import { guardedFetch } from "../lib/http-fetch.ts";
import { editorialPolicy } from "../modules.ts";
import { galleryReferences, illustratedBody, matchPhotos, pressCandidates, pressIndex } from "./press-photos.ts";
import { recordUpstream, upstreamAllowed } from "./upstream.ts";

export async function matchSelectedPhotos(id: string) {
  if (process.env.COLLECT_ENABLED !== "true" || editorialPolicy().reviewAnalysis) return false;
  const eligible = sql`FROM articles a JOIN publications p ON p.article_id=a.id JOIN sources s ON s.id=a.source_id
    WHERE a.id=${id} AND a.source_id='rss-topspeed' AND s.enabled AND s.site_fulltext AND p.selected
      AND p.visibility='public' AND NOT p.suppress_original AND p.body_mode='full' AND NOT p.syndicate
      AND a.title ~* '(Mercedes|AMG|Maybach)' AND a.revision=p.revision AND a.body_status='ok' AND NOT a.backfill
      AND a.discovered_at > now()-interval '1 day'
      AND NOT EXISTS (SELECT 1 FROM editorial_overrides o WHERE o.article_id=a.id)
      AND NOT EXISTS (SELECT 1 FROM translations t WHERE t.article_id=a.id AND t.lang='zh' AND t.origin='source')`;
  const [a] = await sql<{url:string; body_html:string; revision:number}[]>`SELECT a.url,a.body_html,a.revision ${eligible}`;
  if (!a?.body_html?.includes("View original gallery (") || !/^https:\/\/www\.topspeed\.com\/[a-z0-9-]+\/$/.test(a.url)
      || /<(?:img|picture|video)\b/i.test(a.body_html)) return false;

  const deadline = Date.now() + 90_000;
  async function read(url: string, image = false) {
    const remaining = deadline - Date.now();
    if (remaining <= 0 || (image && !upstreamAllowed().ok)) throw new Error("Press photo comparison budget exhausted");
    const res = await guardedFetch(url, { redirectPolicy: "same-origin", timeoutMs: Math.min(remaining, 15_000), maxBytes: 4 * 1024 * 1024 });
    if (image) recordUpstream(res.body.length);
    if (res.status !== 200 || res.url !== url || !(res.headers.get("content-type") ?? "").startsWith(image ? "image/" : "text/html")) {
      throw new Error("Unexpected press photo response");
    }
    return res;
  }
  const refs = galleryReferences((await read(a.url)).text(), a.url);
  if (!refs.cover || !refs.groups.length || refs.groups.length !== a.body_html.split("View original gallery (").length - 1 || !Number.isFinite(refs.timestamp)) return false;
  const images = [refs.cover, ...refs.groups.flatMap(g => g.images)];
  if (images.length > 25 || new Set(images).size !== images.length) return false;
  const frames = pressCandidates((await read(pressIndex)).text(), refs.timestamp);
  if (frames.length < images.length) return false;
  const matches = await matchPhotos(images, frames, async url => (await read(url, true)).body);
  const illustrated = illustratedBody(a.body_html, refs, matches);
  if (!illustrated) return false;
  const html = sanitizeBody(illustrated, a.url);
  return sql.begin(async tx => {
    const [current] = await tx`SELECT a.id ${eligible} AND a.revision=${a.revision} AND a.url=${a.url}
      AND a.body_html=${a.body_html} FOR UPDATE OF a,p FOR SHARE OF s`;
    if (!current) return false;
    if (await updatePresentation(tx, id, { html }) !== "updated") throw new Error("Press photo update requires review");
    await audit("system", "content.pressPhotos", "content:" + id, "按署名、日期和画面匹配奔驰美国新闻照",
      { revision: a.revision, bodyHtml: a.body_html }, { revision: a.revision, photos: [...matches.values()] }, { db: tx });
    return true;
  });
}
